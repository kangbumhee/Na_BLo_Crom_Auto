const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { chromium } = require("./playwright-provider");

const TITLE_STOPWORDS = new Set([
  "기자",
  "단독",
  "공개",
  "반응",
  "근황",
  "화제",
  "인터뷰",
  "사진",
  "영상",
  "기사",
  "속보",
  "오늘",
  "어제",
  "이번",
  "현장",
  "공식"
]);

class CrawlerService {
  constructor({ projectRoot, onLog }) {
    this.projectRoot = projectRoot;
    this.onLog = onLog || (() => {});
    this.usedSourceUrls = new Set();
    this.usedTitles = new Set();
    this.imageBaseDir = path.join(projectRoot, "storage", "images");
  }

  setImageBaseDir(nextDir) {
    this.imageBaseDir = nextDir || path.join(this.projectRoot, "storage", "images");
  }

  async crawlCandidate(candidate, options = {}) {
    if (!candidate?.url || !candidate?.title || !candidate?.category) {
      return null;
    }

    const sourceUrl = normalizeNaverBlogMobileUrl(candidate.url);
    const allowDuplicate = Boolean(options.allowDuplicate);
    const imageNamespace = String(options.imageNamespace || "").trim();
    if (!allowDuplicate && (this.usedSourceUrls.has(sourceUrl) || this.usedTitles.has(candidate.title))) {
      this.onLog(`[${candidate.category}] 중복 기사 제외: ${candidate.title}`);
      return null;
    }

    this.onLog(`[${candidate.category}] 기사 요청: ${candidate.url}`);
    const html = await fetchHtml(sourceUrl);
    if (!html) {
      this.onLog(`[${candidate.category}] 기사 HTML을 가져오지 못했습니다.`);
      return null;
    }

    let title = extractMeta(html, "og:title") || candidate.title;
    const description = extractMeta(html, "og:description") || "";
    let content = extractArticleText(html, description);
    let blogDomAssets = null;
    let structuredDomAssets = null;

    if (isNaverBlogPostUrl(sourceUrl)) {
      blogDomAssets = await extractNaverBlogPostAssetsWithPlaywright(sourceUrl, this.onLog, candidate.category);
      if (blogDomAssets?.title) {
        title = blogDomAssets.title;
      }
      if (blogDomAssets?.content && blogDomAssets.content.length >= 80) {
        content = blogDomAssets.content;
      }
    } else {
      structuredDomAssets = await extractStructuredArticleAssetsWithPlaywright(
          sourceUrl,
        this.onLog,
        candidate.category
      );
      this.onLog(
        `[${candidate.category}] structured assets: title=${structuredDomAssets?.title ? "Y" : "N"}, content=${String(structuredDomAssets?.content || "").length}, images=${structuredDomAssets?.imageUrls?.length || 0}`
      );
      if (structuredDomAssets?.title) {
        title = structuredDomAssets.title;
      }
      if (structuredDomAssets?.content && structuredDomAssets.content.length >= 80) {
        content = structuredDomAssets.content;
      }
    }

    if (content.length < 120) {
      this.onLog(`[${candidate.category}] 본문이 너무 짧아 제외합니다. ${content.length}자`);
      return null;
    }

    let imageUrls = [];
    if (blogDomAssets?.imageUrls?.length) {
      imageUrls = dedupeUrlList(blogDomAssets.imageUrls);
      this.onLog(`[${candidate.category}] 본문 블로그 이미지 우선 사용: ${imageUrls.length}건`);
    } else if (structuredDomAssets?.imageUrls?.length) {
      imageUrls = dedupeUrlList(structuredDomAssets.imageUrls);
      this.onLog(`[${candidate.category}] 본문 기사 이미지 우선 사용: ${imageUrls.length}건`);
    } else {
      imageUrls = extractImageUrls(html);
      this.onLog(`[${candidate.category}] HTML fallback 이미지 후보 사용: ${imageUrls.length}건`);
    }
    this.onLog(`[${candidate.category}] 기사 본문 이미지 후보 ${imageUrls.length}건`);

    if (!imageUrls.length) {
      imageUrls = await extractArticleImageUrlsWithPlaywright(sourceUrl, this.onLog, candidate.category);
      this.onLog(`[${candidate.category}] 렌더링 후 기사 이미지 후보 ${imageUrls.length}건`);
    }

    const directImageUrls = dedupeUrlList(
      isNaverBlogPostUrl(sourceUrl)
        ? blogDomAssets?.imageUrls || []
        : structuredDomAssets?.imageUrls || []
    );
    imageUrls = directImageUrls;
    if (imageUrls[0]) {
      this.onLog(`[${candidate.category}] first direct image: ${imageUrls[0]}`);
    }
    this.onLog(`[${candidate.category}] 최종 본문 이미지 사용: ${imageUrls.length}건`);

    const imageKeyword = imageNamespace ? `${title} ${imageNamespace}` : title;
    const images = await saveImages({
      imageBaseDir: this.imageBaseDir,
      category: candidate.category,
      keyword: imageKeyword,
      imageUrls,
      onLog: this.onLog,
      reset: true,
      allowThumbnailHost: isNaverBlogPostUrl(sourceUrl),
      refererUrl: sourceUrl
    });

    if (!imageUrls.length || !images.length) {
      this.onLog(`[${candidate.category}] 저장 가능한 기사 이미지가 없어 제외합니다.`);
      return null;
    }

    if (!allowDuplicate) {
      this.usedSourceUrls.add(sourceUrl);
      this.usedTitles.add(title);
    }

    return {
      title,
      content,
      category: candidate.category,
      images,
      sourceUrls: [sourceUrl],
      imageKeywords: this.buildTopicKeywords({ title, content })
    };
  }

  async previewCandidate(candidate) {
    if (!candidate?.url || !candidate?.title || !candidate?.category) {
      return null;
    }

    const previewUrl = normalizeNaverBlogMobileUrl(candidate.url);
    const html = await fetchHtml(previewUrl);
    if (!html) {
      return {
        title: candidate.title,
        excerpt: "",
        url: previewUrl
      };
    }

    const title = extractMeta(html, "og:title") || candidate.title;
    const description = extractMeta(html, "og:description") || "";
    const content = extractArticleText(html, description);

    return {
      title,
      url: previewUrl,
      excerpt: String(content || "").replace(/\s+/g, " ").trim().slice(0, 200),
      suggestedKeywords: this.buildTopicKeywords({ title, content })
    };
  }

  buildTopicKeywords(article) {
    const title = normalizeTitleForKeywords(article?.title || "");
    const content = normalizeTitleForKeywords(article?.content || "");
    const source = `${title} ${title} ${content}`.trim();
    if (!source) {
      return [];
    }

    const tokens = source
      .split(/\s+/)
      .map((token) => token.trim())
      .filter(Boolean)
      .filter((token) => token.length >= 2 && token.length <= 20)
      .filter((token) => !TITLE_STOPWORDS.has(token));

    const counts = new Map();
    for (const token of tokens) {
      counts.set(token, (counts.get(token) || 0) + 1);
    }

    return Array.from(counts.entries())
      .sort((left, right) => {
        if (right[1] !== left[1]) {
          return right[1] - left[1];
        }
        return right[0].length - left[0].length;
      })
      .slice(0, 3)
      .map(([token]) => token);
  }

  buildSearchQuery(article) {
    const keywords = this.deriveImageKeywords(article);
    return keywords
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(" ")
      .trim();
  }

  deriveImageKeywords(article) {
    const manualKeywords = Array.isArray(article?.manualImageKeywords)
      ? article.manualImageKeywords.map((item) => String(item || "").trim()).filter(Boolean)
      : [];

    if (manualKeywords.length) {
      return manualKeywords;
    }

    return [];
  }

  async enrichArticleImages(article, _articlePool, minImages = 5) {
    if (!article) {
      return article;
    }

    const currentImages = Array.isArray(article.images) ? [...article.images] : [];
    const keywords = this.deriveImageKeywords(article);
    const query = this.buildSearchQuery({ ...article, manualImageKeywords: keywords });
    this.onLog(`[${article.category}] 원본 글 이미지 확보: ${currentImages.length}장`);
    this.onLog(
      `[${article.category}] 추가 이미지 키워드: ${keywords.length ? keywords.join(", ") : "없음"}`
    );

    this.onLog(
      `[${article.category}] 이미지 보강 키워드: ${keywords.length ? keywords.join(", ") : "없음"}`
    );

    let merged = dedupeImages(currentImages);

    if (merged.length < minImages && keywords.length && query) {
      this.onLog(`[${article.category}] 네이버 블로그 탭 이미지 검색을 시도합니다: ${query}`);
      const blogImageUrls = await fetchNaverBlogImageUrls(query, keywords, this.onLog, article.category);

      if (!blogImageUrls.length) {
        this.onLog(`[${article.category}] 블로그 탭에서 추가 이미지를 찾지 못했습니다.`);
      } else {
        const savedImages = await saveImages({
          imageBaseDir: this.imageBaseDir,
          category: article.category,
          keyword: article.title,
          imageUrls: blogImageUrls,
          onLog: this.onLog,
          allowThumbnailHost: true,
          refererUrl: Array.isArray(article.sourceUrls) ? article.sourceUrls[0] || "" : ""
        });
        merged = dedupeImages([...merged, ...savedImages]);
      }
    }

    this.onLog(`[${article.category}] 최종 이미지 확보: ${merged.length}장`);
    return {
      ...article,
      images: merged,
      imageKeywords: keywords
    };
  }
}

function isNaverBlogPostUrl(url) {
  const raw = String(url || "").toLowerCase();
  return raw.includes("blog.naver.com") || raw.includes("m.blog.naver.com");
}

function normalizeNaverBlogMobileUrl(url) {
  const raw = String(url || "").trim();
  if (!raw || !isNaverBlogPostUrl(raw)) {
    return raw;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.hostname === "m.blog.naver.com") {
      return parsed.toString();
    }

    if (parsed.hostname === "blog.naver.com") {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        return `https://m.blog.naver.com/${parts[0]}/${parts[1]}`;
      }
      parsed.hostname = "m.blog.naver.com";
      return parsed.toString();
    }
  } catch {
    return raw;
  }

  return raw;
}

async function fetchHtml(url) {
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0"
      }
    });

    if (!response.ok) {
      return "";
    }

    return await response.text();
  } catch {
    return "";
  }
}

function extractMeta(html, propertyName) {
  const regex = new RegExp(
    `<meta[^>]+property=["']${escapeRegExp(propertyName)}["'][^>]+content=["']([^"']+)["']`,
    "i"
  );
  return cleanText(html.match(regex)?.[1] || "");
}

function extractArticleText(html, fallbackDescription) {
  const blockPatterns = [
    /<article[\s\S]*?<\/article>/i,
    /<div[^>]+id=["'][^"']*(?:content|article|newsct_article)[^"']*["'][\s\S]*?<\/div>/i,
    /<div[^>]+class=["'][^"']*(?:content|article|newsct_article)[^"']*["'][\s\S]*?<\/div>/i
  ];

  for (const pattern of blockPatterns) {
    const match = html.match(pattern);
    if (match) {
      const text = cleanText(match[0]);
      if (text.length >= 120) {
        return text;
      }
    }
  }

  const paragraphs = Array.from(html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi))
    .map((item) => cleanText(item[1]))
    .filter((item) => item.length >= 10)
    .join(" ");

  return paragraphs || cleanText(fallbackDescription || "");
}

function extractImageUrls(html) {
  const results = [];
  const seen = new Set();

  pushImageUrl(results, seen, extractMeta(html, "og:image"));

  const imgRegex = /<img\b[^>]*>/gi;
  const attrNames = ["src", "data-src", "data-lazy-src", "data-original", "data-lazyload-src"];

  for (const tag of html.match(imgRegex) || []) {
    const width = Number(tag.match(/\bwidth=["']?(\d{1,4})["']?/i)?.[1] || 0);
    const height = Number(tag.match(/\bheight=["']?(\d{1,4})["']?/i)?.[1] || 0);
    const alt = String(tag.match(/\balt=["']([^"']*)["']/i)?.[1] || "");
    const className = String(tag.match(/\bclass=["']([^"']*)["']/i)?.[1] || "");
    for (const attr of attrNames) {
      const attrRegex = new RegExp(`${attr}=["']([^"']+)["']`, "i");
      const value = tag.match(attrRegex)?.[1] || "";
      pushImageUrl(results, seen, value, { width, height, alt, className });
    }
  }

  return results.slice(0, 20);
}

function pushImageUrl(urls, seen, value, options = {}) {
  const normalized = normalizeImageUrl(value);
  if (!normalized) {
    return;
  }
  if (isBlockedImageCandidate(normalized, options)) {
    return;
  }

  const canonical = canonicalizeImageUrl(normalized);
  if (!canonical || seen.has(canonical)) {
    return;
  }

  seen.add(canonical);
  urls.push(normalized);
}

function isBlockedImageCandidate(url, options = {}) {
  const normalizedUrl = String(url || "").toLowerCase();
  const alt = String(options.alt || "").toLowerCase();
  const className = String(options.className || "").toLowerCase();
  const width = Number(options.width || 0);
  const height = Number(options.height || 0);

  if (isQrLikeUrl(normalizedUrl)) {
    return true;
  }
  if (isLikelyLogoUrl(normalizedUrl)) {
    return true;
  }

  if (isQrLikeText(`${alt} ${className}`)) {
    return true;
  }

  if (isTinyImage(width, height)) {
    return true;
  }

  return false;
}

function isQrLikeUrl(url) {
  return /(qrcode|qr_code|qr-code|\/qrc\/|_qrc_|qrimg)/i.test(String(url || ""));
}

function isLikelyLogoUrl(url) {
  return /(office_logo|\/logo[_/.-]|logo_\d+_\d+|mimgnews\.pstatic\.net\/image\/upload\/office_logo)/i.test(
    String(url || "")
  );
}

function isThumbnailLikeUrl(url) {
  return /(mblogthumb-phinf|blogthumb\.pstatic\.net|type=s\d|type=w\d+|type=ffn\d+_\d+|type=fc\d+_\d+|\/thumbnail\/)/i.test(
    String(url || "")
  );
}

function isQrLikeText(text) {
  return /(qrcode|qr code|qr|큐알|qr코드|barcode|바코드)/i.test(String(text || ""));
}

function isTinyImage(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (!w || !h) {
    return false;
  }
  return w <= 50 && h <= 50;
}

function isSmallContentImage(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (!w || !h) {
    return false;
  }
  return w < 80 || h < 80;
}

function isSmallBlogOriginalImage(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (!w || !h) {
    return false;
  }
  return Math.max(w, h) < 300;
}

async function extractArticleImageUrlsWithPlaywright(url, onLog, category) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(30000);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1200);

    return await page.evaluate(() => {
      const results = [];
      const seen = new Set();
      const isQrLikeUrl = (value) => /(qrcode|qr_code|qr-code|\/qrc\/|_qrc_|qrimg)/i.test(String(value || ""));
      const isQrLikeText = (value) => /(qrcode|qr code|qr|큐알|qr코드|barcode|바코드)/i.test(String(value || ""));
      const isTiny = (w, h) => Number(w || 0) > 0 && Number(h || 0) > 0 && Number(w) <= 48 && Number(h) <= 48;

      const push = (value, options = {}) => {
        const raw = String(value || "").trim().replace(/&amp;/g, "&");
        if (!/^https?:\/\//i.test(raw) || seen.has(raw)) {
          return;
        }
        if (isQrLikeUrl(raw)) {
          return;
        }
        const text = `${String(options.alt || "")} ${String(options.className || "")}`.trim();
        if (isQrLikeText(text)) {
          return;
        }
        if (isTiny(options.width, options.height)) {
          return;
        }
        seen.add(raw);
        results.push(raw);
      };

      const entertainmentBlocks = Array.from(
        document.querySelectorAll(
          "#comp_news_article > div._article_content > span.end_photo_org > span > span, #comp_news_article > div._article_content > span > span > span"
        )
      );
      for (const block of entertainmentBlocks) {
        const img = block.matches("img") ? block : block.querySelector("img");
        if (!img) {
          continue;
        }
        const options = {
          width: img.naturalWidth || img.clientWidth || 0,
          height: img.naturalHeight || img.clientHeight || 0,
          alt: img.getAttribute("alt") || "",
          className: img.getAttribute("class") || ""
        };
        if (Number(options.width || 0) < 80 || Number(options.height || 0) < 80) {
          continue;
        }
        push(
          img.getAttribute("src") ||
            img.getAttribute("data-src") ||
            img.getAttribute("data-lazy-src") ||
            img.getAttribute("data-original"),
          options
        );
      }

      if (results.length) {
        return results.slice(0, 12);
      }

      const sportsBlocks = Array.from(
        document.querySelectorAll("#comp_news_article > div._article_content > div")
      );
      for (const block of sportsBlocks) {
        const img = block.querySelector("img");
        if (!img) {
          continue;
        }
        const options = {
          width: img.naturalWidth || img.clientWidth || 0,
          height: img.naturalHeight || img.clientHeight || 0,
          alt: img.getAttribute("alt") || "",
          className: img.getAttribute("class") || ""
        };
        if (Number(options.width || 0) < 80 || Number(options.height || 0) < 80) {
          continue;
        }
        push(
          img.getAttribute("src") ||
            img.getAttribute("data-src") ||
            img.getAttribute("data-lazy-src") ||
            img.getAttribute("data-original"),
          options
        );
      }

      if (results.length) {
        return results.slice(0, 12);
      }

      push(document.querySelector('meta[property="og:image"]')?.getAttribute("content"));

      for (const img of Array.from(document.querySelectorAll("img"))) {
        const options = {
          width: img.naturalWidth || img.clientWidth || 0,
          height: img.naturalHeight || img.clientHeight || 0,
          alt: img.getAttribute("alt") || "",
          className: img.getAttribute("class") || ""
        };
        push(img.getAttribute("src"), options);
        push(img.getAttribute("data-src"), options);
        push(img.getAttribute("data-lazy-src"), options);
        push(img.getAttribute("data-original"), options);
        push(img.getAttribute("data-lazyload-src"), options);
      }

      return results.slice(0, 12);
    });
  } catch (error) {
    onLog?.(`[${category}] 렌더링 이미지 추출 실패: ${error.message}`);
    return [];
  } finally {
    await browser.close().catch(() => {});
  }
}

async function extractNaverBlogPostAssetsWithPlaywright(url, onLog, category) {
  const targetUrl = normalizeNaverBlogMobileUrl(url);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(30000);

  try {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForSelector(
      "[id^='post-view'] .se-main-container, .se-main-container, .se-main-contatiner",
      { timeout: 15000 }
    );

    for (let index = 0; index < 8; index += 1) {
      await page.mouse.wheel(0, 1200).catch(() => {});
      await page.waitForTimeout(350);
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(500);

    const assets = await page.evaluate(() => {
      const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
      const toAbs = (value) => {
        try {
          return new URL(String(value || "").trim(), window.location.href).toString();
        } catch {
          return "";
        }
      };
      const isSmallOriginalImage = (width, height) => {
        const w = Number(width || 0);
        const h = Number(height || 0);
        if (!w || !h) {
          return false;
        }
        return Math.max(w, h) < 300;
      };
      const isDownloadableThumbVariant = (value) => {
        const text = String(value || "").trim();
        if (!text) return false;
        if (!/mblogthumb-phinf\.pstatic\.net/i.test(text)) return false;
        return /\?type=w\d+/i.test(text) && !/\?type=w\d+_blur/i.test(text);
      };
      const resolveBlogImageUrl = (linkEl, parsedSrc) => {
        const linkSrc = toAbs(parsedSrc || "");
        if (!/mblogthumb-phinf\.pstatic\.net/i.test(linkSrc)) {
          return linkSrc;
        }

        const imgEl = linkEl.querySelector("img");
        const thumbCandidate =
          imgEl?.getAttribute("data-lazy-src") ||
          imgEl?.getAttribute("src") ||
          imgEl?.getAttribute("data-src") ||
          "";
        const thumbSrc = toAbs(thumbCandidate);
        if (isDownloadableThumbVariant(thumbSrc)) {
          return thumbSrc;
        }
        return linkSrc;
      };

      const root =
        document.querySelector("[id^='post-view'] .se-main-container") ||
        document.querySelector(".se-main-container") ||
        document.querySelector(".se-main-contatiner");

      const titleNode =
        document.querySelector(
          "p.se-text-paragraph.se-text-paragraph-align-center > span, p.se-text-paragraph.se-text-paragraph-align-center"
        ) ||
        document.querySelector(
          "p.se-text-paragraph[class*='se-text-paragraph-align-'] > span, p.se-text-paragraph[class*='se-text-paragraph-align-']"
        ) ||
        document.querySelector("p.se-text-paragraph > span, p.se-text-paragraph") ||
        document.querySelector("strong.se_textarea") ||
        document.querySelector("h3");

      const title =
        clean(titleNode?.textContent || "") ||
        clean(document.querySelector("meta[property='og:title']")?.getAttribute("content") || "") ||
        clean(document.title || "");

      if (!root) {
        return { title, content: "", imageUrls: [] };
      }

      const isBlockedNode = (node) => {
        if (!node || !(node instanceof Element)) {
          return false;
        }
        return Boolean(
          node.closest("#ncc_container") ||
          node.closest("#ad-element") ||
          node.closest("a.link_area[data-gfp-role='link']") ||
          node.closest("body#gfp_sf_body") ||
          node.closest("#gfp_sf_align")
        );
      };

      const paragraphNodes = Array.from(
        root.querySelectorAll("p.se-text-paragraph[class*='se-text-paragraph-align-'], p.se-text-paragraph")
      ).filter((node) => !isBlockedNode(node) && node !== titleNode);
      const content = clean(paragraphNodes.map((node) => clean(node.textContent)).filter(Boolean).join(" "));

      const imageLinks = Array.from(
        root.querySelectorAll(".se-module.se-module-image a.__se_image_link.__se_link[data-linkdata], .se-module.se-module-image a.__se_image_link[data-linkdata]")
      ).filter((link) => !isBlockedNode(link));

      const imageUrls = [];
      const seen = new Set();

      for (const linkEl of imageLinks) {
        let finalSrc = "";
        const raw = linkEl.getAttribute("data-linkdata");
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            const originalWidth = Number(parsed?.originalWidth || 0);
            const originalHeight = Number(parsed?.originalHeight || 0);
            if (isSmallOriginalImage(originalWidth, originalHeight)) {
              continue;
            }
            finalSrc = resolveBlogImageUrl(linkEl, parsed?.src || "");
          } catch {
          }
        }

        if (!finalSrc || seen.has(finalSrc)) {
          continue;
        }

        seen.add(finalSrc);
        imageUrls.push(finalSrc);
      }

      return { title, content, imageUrls };
    });

    return {
      title: String(assets?.title || "").trim(),
      content: String(assets?.content || "").trim(),
      imageUrls: Array.isArray(assets?.imageUrls) ? assets.imageUrls : []
    };
  } catch (error) {
    onLog?.(`[${category}] 네이버 블로그 본문/이미지 추출 실패: ${error.message}`);
    return { title: "", content: "", imageUrls: [] };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function extractStructuredArticleAssetsWithPlaywright(url, onLog, category) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(30000);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1200);

    const assets = await page.evaluate((articleCategory) => {
      const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
      const toAbs = (value) => {
        try {
          return new URL(String(value || "").trim(), window.location.href).toString();
        } catch {
          return "";
        }
      };

      const articleRoot = document.querySelector("#comp_news_article > div._article_content");
      const root = articleRoot || document.querySelector("div.article-body-content");
      const title =
        (articleCategory === "entertainment"
          ? clean(
              document.querySelector(
                "#content > div > div > div.article_area > div > div.ArticleHead_comp_article_head__zp1Id > div.ArticleHead_article_head_title__YUNFf"
              )?.textContent || ""
            )
          : "") ||
        clean(document.querySelector("h1.heading")?.textContent || "") ||
        clean(document.querySelector("meta[property='og:title']")?.getAttribute("content") || "") ||
        clean(document.title || "");

      if (!root) {
        return { title, content: "", imageUrls: [] };
      }

      const cloned = root.cloneNode(true);
      cloned.querySelectorAll(".ns-a0inf-e-1.column-container.four-way-side-rounded-borders").forEach((node) => node.remove());
      cloned.querySelectorAll("div[id^='AD'][class*='ad-template']").forEach((node) => node.remove());
      cloned.querySelectorAll("script, style, iframe, ins.adsbygoogle").forEach((node) => node.remove());

      const articleBody =
        cloned.querySelector("article#article-view-content-div") ||
        cloned.querySelector("article[itemprop='articleBody']") ||
        cloned;

      let content = "";
      if (articleCategory === "entertainment" || articleCategory === "sports") {
        articleBody.querySelectorAll("em.img_desc, figcaption, .img_desc").forEach((node) => node.remove());
        content = clean(articleBody.textContent || articleBody.innerText || "");
      } else {
        const paragraphs = Array.from(articleBody.querySelectorAll("p"))
          .map((node) => clean(node.textContent))
          .filter(Boolean);
        content = clean(paragraphs.join(" "));
      }

      const imageUrls = [];
      const seen = new Set();
      let selectors = ["figure[data-type='photo'] img"];
      if (articleCategory === "entertainment") {
        selectors = [
          "#comp_news_article > div._article_content > span.end_photo_org > span > span > img",
          "#comp_news_article > div._article_content > span > span > span > img",
          "#comp_news_article > div._article_content img"
        ];
      } else if (articleCategory === "sports") {
        selectors = [
          "#comp_news_article > div._article_content > span.end_photo_org > span > span > img",
          "#comp_news_article > div._article_content > span > span > span > img",
          "#comp_news_article > div._article_content > div > span > span > span > img",
          "#comp_news_article > div._article_content > div img"
        ];
      } else if (articleCategory === "economy") {
        selectors = ["img[id^='img_a']", "img[id^='img_']", "img[id^='img']"];
      }

      for (const selector of selectors) {
        const queryRoot = selector.startsWith("#") ? document : articleBody;
        for (const img of Array.from(queryRoot.querySelectorAll(selector))) {
          const width = Number(img.getAttribute("width") || img.naturalWidth || img.clientWidth || 0);
          const height = Number(img.getAttribute("height") || img.naturalHeight || img.clientHeight || 0);
          if ((width && width < 80) || (height && height < 80)) continue;
          const src = toAbs(
            img.getAttribute("src") ||
            img.getAttribute("data-src") ||
            img.getAttribute("data-lazy-src") ||
            img.getAttribute("data-original")
          );
          if (!src || seen.has(src)) continue;
          seen.add(src);
          imageUrls.push(src);
        }
        if (imageUrls.length) break;
      }

      return { title, content, imageUrls };
    }, category);

    return {
      title: String(assets?.title || "").trim(),
      content: String(assets?.content || "").trim(),
      imageUrls: Array.isArray(assets?.imageUrls) ? assets.imageUrls : []
    };
  } catch (error) {
    onLog?.(`[${category}] 구조화 기사 본문/이미지 추출 실패: ${error.message}`);
    return { title: "", content: "", imageUrls: [] };
  } finally {
    await browser.close().catch(() => {});
  }
}

function dedupeUrlList(items) {
  const next = [];
  const seen = new Set();
  for (const item of items || []) {
    const normalized = normalizeImageUrl(item);
    const canonical = canonicalizeImageUrl(normalized);
    if (!canonical || seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    next.push(normalized);
  }
  return next;
}

async function legacyFetchNaverBlogImageUrls(query, keywords, onLog, category) {
  const results = await legacyFetchBlogNaverImagesViaUi(query, keywords, onLog, category);
  onLog?.(`[${category}] 블로그 탭 이미지 후보 ${results.length}건 (${query})`);
  return results.slice(0, 10);
}

async function legacyFetchBlogNaverImagesViaUi(query, keywords, onLog, category) {
  let browser;

  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    });

    await page.goto("https://www.naver.com/", {
      waitUntil: "domcontentloaded",
      timeout: 30000
    });

    const input = page.locator("input#query.search_input[name='query']").first();
    await input.waitFor({ timeout: 10000 });
    await input.click({ force: true });
    await input.fill(query);
    await input.press("Enter");
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1500);

    const blogTab = page.locator("a[role='tab'][href*='tab.blog.all']").first();
    await blogTab.waitFor({ timeout: 10000 });
    await blogTab.click({ force: true });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1500);

    const imageResults = await page.evaluate(() =>
      Array.from(document.querySelectorAll("img"))
        .map((img) => ({
          src: img.getAttribute("src") || "",
          alt: img.getAttribute("alt") || "",
          width: Number(img.getAttribute("width") || 0),
          className: img.className || "",
          parentClassName: img.parentElement?.className || "",
          nearbyText:
            img.closest("a")?.textContent ||
            img.parentElement?.textContent ||
            img.closest("[class*='item']")?.textContent ||
            ""
        }))
        .filter((item) => item.src)
    );

    const hostFiltered = imageResults
      .filter((item) => isSearchThumbnailUrl(normalizeImageUrl(item.src)))
      .filter((item) => {
        const src = normalizeImageUrl(item.src);
        const canonical = canonicalizeImageUrl(src);
        const host = safeHostname(canonical);
        return (
          host.includes("blogfiles.naver.net") ||
          host.includes("postfiles.pstatic.net")
        );
      })
      .filter((item) => {
        const parentClass = String(item.parentClassName || "");
        const className = String(item.className || "");
        return (
          parentClass.includes("sds-comps-image") ||
          className.includes("loaded") ||
          item.width >= 100
        );
      })
      .map((item) => ({
        ...item,
        normalizedSrc: normalizeImageUrl(item.src)
      }));

    const keywordMatched = hostFiltered.filter((item) =>
      matchesSearchKeywords(`${item.alt} ${item.nearbyText}`, keywords)
    );

    const finalResults = keywordMatched.length ? keywordMatched : hostFiltered;
    onLog?.(
      `[${category}] 블로그 탭 필터 결과: 전체 ${imageResults.length}건 / 호스트통과 ${hostFiltered.length}건 / 키워드통과 ${keywordMatched.length}건`
    );

    return finalResults.map((item) => item.normalizedSrc);
  } catch (error) {
    onLog?.(`[${category}] 네이버 블로그 탭 이미지 수집 실패: ${error.message}`);
    return [];
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function fetchNaverBlogImageUrls(query, keywords, onLog, category) {
  const results = await fetchBlogPostImagesViaKeywordSearch(query, keywords, onLog, category);
  onLog?.(`[${category}] 블로그 본문 이미지 후보 ${results.length}건 (${query})`);
  return results.slice(0, 30);
}

async function fetchBlogPostImagesViaKeywordSearch(query, keywords, onLog, category) {
  let browser;

  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    });

    await page.goto("https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0", {
      waitUntil: "domcontentloaded",
      timeout: 30000
    });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1500);

    const input = page.locator("input[name='sectionBlogQuery']").first();
    await input.waitFor({ timeout: 10000 });
    await input.click({ force: true });
    await input.fill(query);
    await input.press("Enter");
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(2000);

    const postUrls = await page.evaluate(() => {
      const out = [];
      const seen = new Set();
      const push = (href) => {
        try {
          const absolute = new URL(String(href || "").trim(), window.location.href).toString();
          const isPost =
            /\/PostView\.naver/i.test(absolute) ||
            /\/m\.blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute) ||
            /:\/\/blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute);
          if (!isPost || seen.has(absolute)) return;
          seen.add(absolute);
          out.push(absolute);
        } catch {
        }
      };

      const cards = Array.from(document.querySelectorAll("div.list_search_post"));
      for (const card of cards) {
        const desc = card.querySelector("div.desc") || card;
        const anchor =
          desc.querySelector("a[ng-href]") ||
          desc.querySelector("a[href*='PostView.naver']") ||
          desc.querySelector("a[href*='blog.naver.com/']");
        if (!anchor) continue;
        push(anchor.getAttribute("ng-href") || anchor.getAttribute("href") || anchor.href);
        if (out.length >= 10) break;
      }

      return out;
    });

    onLog?.(`[${category}] 이미지용 블로그 글 후보 ${postUrls.length}건`);

    const collected = [];
    const seenImages = new Set();

    const resolveBlogFrame = async (targetPage) => {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const frame =
          targetPage.frames().find((item) => /blog\.naver\.com/i.test(item.url()) && item !== targetPage.mainFrame()) ||
          targetPage.frames().find((item) => /m\.blog\.naver\.com/i.test(item.url())) ||
          targetPage.frames().find((item) => item.name() === "mainFrame");
        if (frame) return frame;
        await targetPage.waitForTimeout(250);
      }
      return targetPage.mainFrame();
    };

    for (const postUrl of postUrls.slice(0, 10)) {
      if (collected.length >= 30) break;

      const postPage = await browser.newPage({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
      });

      try {
        await postPage.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await postPage.waitForLoadState("networkidle").catch(() => {});
        await postPage.waitForSelector(
          "[id^='post-view'] .se-main-container, .se-main-container, .se-main-contatiner",
          { timeout: 15000 }
        ).catch(() => {});

        for (let index = 0; index < 8; index += 1) {
          await postPage.mouse.wheel(0, 1200).catch(() => {});
          await postPage.waitForTimeout(300);
        }
        await postPage.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await postPage.waitForTimeout(500);

        const frame = await resolveBlogFrame(postPage);
        const imageUrls = await frame.evaluate(() => {
          const root =
            document.querySelector("[id^='post-view'] .se-main-container") ||
            document.querySelector(".se-main-container") ||
            document.querySelector(".se-main-contatiner");

          if (!root) {
            return [];
          }

          const isBlockedNode = (node) => {
            if (!node || !(node instanceof Element)) {
              return false;
            }
            return Boolean(
              node.closest("#ncc_container") ||
              node.closest("#ad-element") ||
              node.closest("a.link_area[data-gfp-role='link']") ||
              node.closest("body#gfp_sf_body") ||
              node.closest("#gfp_sf_align")
            );
          };

          const toAbs = (value) => {
            try {
              return new URL(String(value || "").trim(), window.location.href).toString();
            } catch {
              return "";
            }
          };
          const isSmallOriginalImage = (width, height) => {
            const w = Number(width || 0);
            const h = Number(height || 0);
            if (!w || !h) {
              return false;
            }
            return Math.max(w, h) < 300;
          };
          const isDownloadableThumbVariant = (value) => {
            const text = String(value || "").trim();
            if (!text) return false;
            if (!/mblogthumb-phinf\.pstatic\.net/i.test(text)) return false;
            return /\?type=w\d+/i.test(text) && !/\?type=w\d+_blur/i.test(text);
          };
          const resolveBlogImageUrl = (linkEl, parsedSrc) => {
            const linkSrc = toAbs(parsedSrc || "");
            if (!/mblogthumb-phinf\.pstatic\.net/i.test(linkSrc)) {
              return linkSrc;
            }

            const imgEl = linkEl.querySelector("img");
            const thumbCandidate =
              imgEl?.getAttribute("data-lazy-src") ||
              imgEl?.getAttribute("src") ||
              imgEl?.getAttribute("data-src") ||
              "";
            const thumbSrc = toAbs(thumbCandidate);
            if (isDownloadableThumbVariant(thumbSrc)) {
              return thumbSrc;
            }
            return linkSrc;
          };

          const links = Array.from(
            root.querySelectorAll(".se-module.se-module-image a.__se_image_link.__se_link[data-linkdata], .se-module.se-module-image a.__se_image_link[data-linkdata]")
          ).filter((link) => !isBlockedNode(link));
          const out = [];
          const seen = new Set();
          for (const linkEl of links) {
            let finalSrc = "";
            const raw = linkEl.getAttribute("data-linkdata");
            if (raw) {
              try {
                const parsed = JSON.parse(raw);
                const originalWidth = Number(parsed?.originalWidth || 0);
                const originalHeight = Number(parsed?.originalHeight || 0);
                if (isSmallOriginalImage(originalWidth, originalHeight)) {
                  continue;
                }
                finalSrc = resolveBlogImageUrl(linkEl, parsed?.src || "");
              } catch {
              }
            }
            if (!finalSrc || seen.has(finalSrc)) continue;
            seen.add(finalSrc);
            out.push(finalSrc);
          }
          return out;
        });

        for (const rawUrl of imageUrls) {
          const normalized = normalizeImageUrl(rawUrl);
          const canonical = canonicalizeImageUrl(normalized);
          if (!canonical || seenImages.has(canonical)) {
            continue;
          }
          seenImages.add(canonical);
          collected.push(normalized);
          if (collected.length >= 30) break;
        }

        onLog?.(`[${category}] 블로그 본문 이미지 수집: ${postUrl} (${imageUrls.length}건)`);
      } catch (error) {
        onLog?.(`[${category}] 블로그 본문 이미지 수집 실패: ${postUrl} / ${error.message}`);
      } finally {
        await postPage.close().catch(() => {});
      }
    }

    return collected;
  } catch (error) {
    onLog?.(`[${category}] 키워드 블로그 본문 이미지 수집 실패: ${error.message}`);
    return [];
  } finally {
    await browser?.close().catch(() => {});
  }
}

function safeHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function isSearchThumbnailUrl(url) {
  return /^https?:\/\//i.test(url) && !/\/favicon\.ico/i.test(url);
}

function matchesSearchKeywords(alt, keywords) {
  if (!keywords.length) {
    return false;
  }

  const text = String(alt || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return keywords.some((keyword) => text.includes(keyword));
}

async function saveImages({
  imageBaseDir,
  category,
  keyword,
  imageUrls,
  onLog,
  reset = false,
  allowThumbnailHost = false,
  refererUrl = ""
}) {
  const folder = normalizeFolder(`${category}_${keyword}`);
  const imageDir = path.join(imageBaseDir, folder);
  fs.mkdirSync(imageDir, { recursive: true });
  onLog?.(`[${category}] 이미지 저장 폴더: ${imageDir}`);

  const metaPath = path.join(imageDir, "meta.json");
  if (reset) {
    resetImageDirectory(imageDir, metaPath);
  }

  const existingMeta = readMeta(metaPath);
  const urlSet = new Set(existingMeta.map((item) => canonicalizeImageUrl(item.url)).filter(Boolean));
  const hashSet = new Set(existingMeta.map((item) => item.hash).filter(Boolean));
  let sequence = existingMeta.length + 1;

  for (const imageUrl of imageUrls) {
    const downloadUrl = String(imageUrl || "").trim().replace(/&amp;/g, "&");
    const canonicalUrl = canonicalizeImageUrl(downloadUrl);
    if (!downloadUrl || !canonicalUrl || urlSet.has(canonicalUrl)) {
      continue;
    }
    if (isBlockedImageCandidate(canonicalUrl, { allowThumbnailHost })) {
      onLog?.(`[${category}] QR/썸네일 후보 제외: ${canonicalUrl}`);
      continue;
    }

    try {
      const candidateUrls = buildOriginalDownloadCandidates(downloadUrl);
      let response = null;
      let buffer = null;
      let resolvedUrl = "";
      let contentType = "";

      for (const candidateUrl of candidateUrls) {
        const attempt = await fetch(candidateUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0",
            Referer: refererUrl || "https://www.naver.com/",
            Origin: "https://blog.naver.com"
          }
        });

        if (!attempt.ok) {
          continue;
        }

        const attemptBuffer = Buffer.from(await attempt.arrayBuffer());
        if (!attemptBuffer.length) {
          continue;
        }

        response = attempt;
        buffer = attemptBuffer;
        resolvedUrl = candidateUrl;
        contentType = attempt.headers.get("content-type") || "";
        break;
      }

      if (!response || !buffer?.length) {
        onLog?.(`[${category}] 이미지 다운로드 실패: ${canonicalUrl}`);
        continue;
      }

      const hash = crypto.createHash("sha1").update(buffer).digest("hex");
      if (hashSet.has(hash)) {
        continue;
      }

      const extension = detectExtension(resolvedUrl || downloadUrl, contentType);
      const filename = `${String(sequence).padStart(3, "0")}.${extension}`;
      const localPath = path.join(imageDir, filename);

      fs.writeFileSync(localPath, buffer);
      existingMeta.push({
        url: resolvedUrl || downloadUrl,
        localPath,
        hash
      });

      urlSet.add(canonicalUrl);
      hashSet.add(hash);
      sequence += 1;
      onLog?.(`[${category}] 이미지 저장 완료: ${filename}`);
    } catch (error) {
      onLog?.(`[${category}] 이미지 다운로드 실패: ${canonicalUrl} (${error.message})`);
    }
  }

  fs.writeFileSync(metaPath, JSON.stringify(existingMeta, null, 2), "utf8");
  return existingMeta;
}

function buildOriginalDownloadCandidates(url) {
  const raw = String(url || "").trim();
  if (!raw) {
    return [];
  }

  const candidates = [];
  const seen = new Set();
  const push = (value) => {
    const normalized = String(value || "").trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    candidates.push(normalized);
  };

  try {
    const parsed = new URL(raw);
    if (parsed.searchParams.has("type")) {
      const original = new URL(parsed.toString());
      original.searchParams.delete("type");
      push(original.toString());
    }
  } catch {
    // ignore malformed candidate
  }

  push(raw);
  return candidates;
}

function dedupeImages(items) {
  const next = [];
  const urlSet = new Set();
  const hashSet = new Set();

  for (const item of items || []) {
    const canonicalUrl = canonicalizeImageUrl(item?.url || "");
    const hash = item?.hash || "";

    if ((canonicalUrl && urlSet.has(canonicalUrl)) || (hash && hashSet.has(hash))) {
      continue;
    }

    if (canonicalUrl) {
      urlSet.add(canonicalUrl);
    }
    if (hash) {
      hashSet.add(hash);
    }
    next.push(item);
  }

  return next;
}

function readMeta(metaPath) {
  if (!fs.existsSync(metaPath)) {
    return [];
  }

  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return [];
  }
}

function resetImageDirectory(imageDir, metaPath) {
  if (!fs.existsSync(imageDir)) {
    return;
  }

  for (const fileName of fs.readdirSync(imageDir)) {
    const fullPath = path.join(imageDir, fileName);
    if (fullPath === metaPath) {
      continue;
    }

    const stat = fs.statSync(fullPath);
    if (stat.isFile()) {
      fs.unlinkSync(fullPath);
    }
  }

  if (fs.existsSync(metaPath)) {
    fs.unlinkSync(metaPath);
  }
}

function normalizeTitleForKeywords(title) {
  return String(title || "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/\([^)]+\)/g, " ")
    .replace(/[“”"'‘’〈〉《》「」]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildKeywordPhrases(tokens) {
  const uniqueTokens = [];
  for (const token of tokens) {
    if (!uniqueTokens.includes(token)) {
      uniqueTokens.push(token);
    }
  }

  const phrases = [];
  const addPhrase = (value) => {
    const normalized = String(value || "").replace(/\s+/g, " ").trim();
    if (!normalized || phrases.includes(normalized) || TITLE_STOPWORDS.has(normalized)) {
      return;
    }
    phrases.push(normalized);
  };

  addPhrase(uniqueTokens.slice(0, 3).join(" "));
  addPhrase(uniqueTokens.slice(0, 2).join(" "));

  for (let index = 0; index < uniqueTokens.length - 1; index += 1) {
    addPhrase(`${uniqueTokens[index]} ${uniqueTokens[index + 1]}`);
  }

  if (uniqueTokens.length >= 3) {
    addPhrase(`${uniqueTokens[0]} ${uniqueTokens[1]} ${uniqueTokens[2]}`);
  }

  addPhrase(uniqueTokens[0]);
  addPhrase(uniqueTokens[1]);

  return phrases.filter(Boolean);
}

function normalizeFolder(value) {
  return String(value || "")
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_]/gu, "")
    .slice(0, 80);
}

function detectExtension(url, contentType) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase().replace(".", "");
    if (["jpg", "jpeg", "png", "webp"].includes(ext)) {
      return ext === "jpeg" ? "jpg" : ext;
    }
  } catch {
    // ignore
  }

  if ((contentType || "").includes("png")) {
    return "png";
  }
  if ((contentType || "").includes("webp")) {
    return "webp";
  }
  return "jpg";
}

function normalizeImageUrl(url) {
  const raw = String(url || "").trim().replace(/&amp;/g, "&");
  if (!raw) {
    return "";
  }
  try {
    return new URL(unwrapImageProxyUrl(raw)).toString();
  } catch {
    return raw;
  }
}

function unwrapImageProxyUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("search.pstatic.net")) {
      const nested = parsed.searchParams.get("src");
      if (nested) {
        return nested;
      }
    }
    return url;
  } catch {
    return url;
  }
}

function canonicalizeImageUrl(url) {
  try {
    const parsed = new URL(unwrapImageProxyUrl(url));
    parsed.search = "";
    return parsed.toString();
  } catch {
    return unwrapImageProxyUrl(url);
  }
}

function cleanText(value) {
  const stripped = String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ");

  return decodeHtmlEntities(stripped)
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(value) {
  const namedMap = {
    amp: "&",
    quot: "\"",
    apos: "'",
    lt: "<",
    gt: ">",
    nbsp: " "
  };

  return String(value || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    const token = String(entity || "");
    if (!token) return full;
    if (token[0] === "#") {
      const isHex = token[1]?.toLowerCase() === "x";
      const numberPart = token.slice(isHex ? 2 : 1);
      const codePoint = parseInt(numberPart, isHex ? 16 : 10);
      if (!Number.isFinite(codePoint)) return full;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return full;
      }
    }

    const named = namedMap[token.toLowerCase()];
    return named != null ? named : full;
  });
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  CrawlerService
};
