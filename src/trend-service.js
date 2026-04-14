const { chromium } = require("./playwright-provider");

function normalizeArticleUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    url.hash = "";
    const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
    const kept = [];
    for (const key of keepParams) {
      const v = url.searchParams.get(key);
      if (v) {
        kept.push([key, v]);
      }
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]));
    const query = kept.length
      ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${pathname}${query}`.toLowerCase();
  } catch (_) {
    return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
  }
}

function isDirectBenchmarkPostUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  return (
    /\/PostView\.naver/i.test(raw) ||
    /\/m\.blog\.naver\.com\/[^/?#]+\/\d+/i.test(raw) ||
    /:\/\/blog\.naver\.com\/[^/?#]+\/\d+/i.test(raw)
  );
}

function normalizeBenchmarkBlogUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.replace(/\/+$/, "");
    const parts = pathname.split("/").filter(Boolean);

    if (host === "blog.naver.com" && parts.length >= 2 && /^\d+$/.test(parts[1])) {
      return `https://m.blog.naver.com/${parts[0]}/${parts[1]}`;
    }

    return raw;
  } catch (_) {
    return raw;
  }
}

function normalizeNaverBlogMobileUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.replace(/\/+$/, "");
    const parts = pathname.split("/").filter(Boolean);

    if (host === "m.blog.naver.com") {
      return url.toString();
    }

    if (host === "blog.naver.com") {
      if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
        return `https://m.blog.naver.com/${parts[0]}/${parts[1]}`;
      }

      const blogId = url.searchParams.get("blogId");
      const logNo = url.searchParams.get("logNo");
      if (blogId && logNo) {
        return `https://m.blog.naver.com/${blogId}/${logNo}`;
      }

      url.hostname = "m.blog.naver.com";
      return url.toString();
    }

    return raw;
  } catch (_) {
    return raw;
  }
}

const CATEGORY_CONFIG = {
  entertainment: {
    url: "https://m.entertain.naver.com/ranking",
    label: "연예뉴스"
  },
  sports: {
    url: "https://m.sports.naver.com/ranking/index?type=popular",
    label: "스포츠뉴스"
  },
  economy: {
    url: "https://news.naver.com/breakingnews/section/101/258",
    label: "경제뉴스"
  },
  benchmark: {
    url: "",
    label: "블로그 벤치마킹"
  }
};

class TrendService {
  constructor({ onLog }) {
    this.onLog = onLog || (() => {});
    this.benchmarkConfig = { blogUrl: "", count: 0 };
  }

  setBenchmarkConfig(config = {}) {
    const blogUrl = normalizeBenchmarkBlogUrl(config.blogUrl || "");
    const count = Number(config.count || 0);
    this.benchmarkConfig = {
      blogUrl,
      count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    };
  }

  async fetchCategory(category) {
    const config = CATEGORY_CONFIG[category];
    if (!config) {
      throw new Error(`지원하지 않는 카테고리입니다: ${category}`);
    }

    const runtimeUrl =
      category === "benchmark" ? String(this.benchmarkConfig.blogUrl || "").trim() : config.url;
    if (!runtimeUrl) {
      throw new Error("블로그 벤치마킹 주소가 비어 있습니다.");
    }

    this.onLog(`[${category}] ${config.label} 수집을 시작합니다.`);
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    page.setDefaultNavigationTimeout(30000);

    try {
      this.onLog(`[${category}] 카테고리 페이지 접속: ${runtimeUrl}`);
      await page.goto(runtimeUrl, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(2000);

      let candidates = [];
      if (category === "economy") {
        candidates = await this.extractEconomyCandidates(page, category);
      } else if (category === "sports") {
        candidates = await this.extractSportsCandidates(page, category);
      } else if (category === "benchmark") {
        if (isDirectBenchmarkPostUrl(runtimeUrl)) {
          candidates = [
            {
              category,
              title: "벤치마킹 블로그 글",
              url: runtimeUrl,
              excerpt: ""
            }
          ];
        } else {
        const targetCount = Math.max(1, Number(this.benchmarkConfig.count || 30));
        const merged = [];
        const seen = new Set();
        let stagnantRounds = 0;

        for (let round = 0; round < 14; round += 1) {
          const batch = await this.extractBenchmarkCandidates(page, category, targetCount * 2);
          let appended = 0;
          for (const item of batch) {
            const normalized = normalizeArticleUrl(item?.url);
            if (!normalized || seen.has(normalized)) {
              continue;
            }
            seen.add(normalized);
            merged.push(item);
            appended += 1;
            if (merged.length >= targetCount) {
              break;
            }
          }

          if (merged.length >= targetCount) {
            break;
          }

          if (appended === 0) {
            stagnantRounds += 1;
          } else {
            stagnantRounds = 0;
          }

          if (stagnantRounds >= 3) {
            break;
          }

          await page.evaluate(() => {
            window.scrollBy(0, Math.max(window.innerHeight, 900));
          });
          await page.waitForTimeout(1200);
        }

        candidates = merged.slice(0, targetCount);
        }
      } else {
        candidates = await this.extractEntertainmentCandidates(page, category);
      }

      const finalLimit =
        category === "benchmark"
          ? (isDirectBenchmarkPostUrl(runtimeUrl)
            ? 1
            : Math.max(1, Number(this.benchmarkConfig.count || candidates.length || 1)))
          : category === "sports"
            ? 20
            : 30;
      this.onLog(`[${category}] 후보 기사 ${candidates.length}건을 찾았습니다.`);
      return candidates.slice(0, finalLimit);
    } catch (error) {
      this.onLog(`[${category}] 수집 실패: ${error.message}`);
      return [];
    } finally {
      await browser.close().catch(() => {});
      this.onLog(`[${category}] 카테고리 수집 브라우저를 종료했습니다.`);
    }
  }

  async extractEntertainmentCandidates(page, category) {
    this.onLog(`[${category}] DOM 렌더링 완료, 연예 후보 링크를 추출합니다.`);
    return page.evaluate((currentCategory) => {
      function decodeHtmlEntities(value) {
        const textarea = document.createElement("textarea");
        textarea.innerHTML = String(value || "");
        return textarea.value;
      }

      function normalizeArticleUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        try {
          const url = new URL(raw, window.location.origin);
          url.hash = "";
          const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
          const kept = [];
          for (const key of keepParams) {
            const v = url.searchParams.get(key);
            if (v) kept.push([key, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]));
          const query = kept.length
            ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
            : "";
          const pathname = url.pathname.replace(/\/+$/, "");
          return `${url.origin}${pathname}${query}`.toLowerCase();
        } catch (_) {
          return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
        }
      }

      function normalizeTitle(value) {
        return decodeHtmlEntities(String(value || ""))
          .replace(/\s+/g, " ")
          .replace(/^\d+\s*/, "")
          .replace(/조회수\s*[\d,]+/g, "")
          .trim();
      }

      const links = Array.from(document.querySelectorAll("a[href]"));
      const seen = new Set();
      const results = [];

      for (const anchor of links) {
        const href = anchor.href;
        const normalizedHref = normalizeArticleUrl(href);
        const title = normalizeTitle(anchor.textContent || "");
        if (!href || !title) {
          continue;
        }

        const interesting = /\/ranking\/article\/\d+\/\d+/i.test(href) || /\/article\/\d+\/\d+/i.test(href);
        if (!interesting || !normalizedHref || seen.has(normalizedHref)) {
          continue;
        }

        seen.add(normalizedHref);
        results.push({
          category: currentCategory,
          title,
          url: href
        });
      }

      return results.slice(0, 30);
    }, category);
  }

  async extractEntertainmentCandidates(page, category) {
    this.onLog(`[${category}] DOM 로드 완료, 엔터 랭킹 후보를 추출합니다.`);
    return page.evaluate((currentCategory) => {
      function decodeHtmlEntities(value) {
        const textarea = document.createElement("textarea");
        textarea.innerHTML = String(value || "");
        return textarea.value;
      }

      function normalizeArticleUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        try {
          const url = new URL(raw, window.location.origin);
          url.hash = "";
          const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
          const kept = [];
          for (const key of keepParams) {
            const v = url.searchParams.get(key);
            if (v) kept.push([key, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]));
          const query = kept.length
            ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
            : "";
          const pathname = url.pathname.replace(/\/+$/, "");
          return `${url.origin}${pathname}${query}`.toLowerCase();
        } catch (_) {
          return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
        }
      }

      function normalizeTitle(value) {
        return decodeHtmlEntities(String(value || ""))
          .replace(/\s+/g, " ")
          .trim();
      }

      const seen = new Set();
      const results = [];
      const maxRank = 30;

      for (let rank = 1; rank <= maxRank; rank += 1) {
        const selector = `#content > div > div.NewsList_news_list_area__Tem\\+0 > ul:nth-child(1) > li:nth-child(${rank}) > a > div.NewsItem_info_area__Dj4oW`;
        const infoNode = document.querySelector(selector);
        const anchor = infoNode?.closest("a[href]");
        const href = anchor?.href || "";
        const normalizedHref = normalizeArticleUrl(href);
        const title = normalizeTitle(
          infoNode?.querySelector("strong, .NewsItem_title__MLOoF, .NewsItem_title_area__M4R6W")?.textContent ||
          infoNode?.textContent ||
          ""
        );

        if (!href || !title || !normalizedHref || seen.has(normalizedHref)) {
          continue;
        }

        seen.add(normalizedHref);
        results.push({
          category: currentCategory,
          title,
          url: href
        });
      }

      return results.slice(0, maxRank);
    }, category);
  }

  async extractEconomyCandidates(page, category) {
    this.onLog(`[${category}] DOM 렌더링 완료, 경제 기사 카드에서 후보를 추출합니다.`);
    return page.evaluate((currentCategory) => {
      function decodeHtmlEntities(value) {
        const textarea = document.createElement("textarea");
        textarea.innerHTML = String(value || "");
        return textarea.value;
      }

      function normalizeArticleUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        try {
          const url = new URL(raw, window.location.origin);
          url.hash = "";
          const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
          const kept = [];
          for (const key of keepParams) {
            const v = url.searchParams.get(key);
            if (v) kept.push([key, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]));
          const query = kept.length
            ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
            : "";
          const pathname = url.pathname.replace(/\/+$/, "");
          return `${url.origin}${pathname}${query}`.toLowerCase();
        } catch (_) {
          return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
        }
      }

      function normalizeText(value) {
        return decodeHtmlEntities(String(value || "")).replace(/\s+/g, " ").trim();
      }

      const items = Array.from(document.querySelectorAll(".section_article .sa_list .sa_item"));
      const results = [];
      const seen = new Set();

      for (const item of items) {
        const titleAnchor = item.querySelector("a.sa_text_title");
        const title = normalizeText(titleAnchor?.textContent || "");
        const url = titleAnchor?.href || "";
        const normalizedUrl = normalizeArticleUrl(url);
        const excerpt = normalizeText(item.querySelector(".sa_text_lede")?.textContent || "");

        if (!title || !url || !normalizedUrl || seen.has(normalizedUrl)) {
          continue;
        }

        seen.add(normalizedUrl);
        results.push({
          category: currentCategory,
          title,
          url,
          excerpt
        });
      }

      return results.slice(0, 30);
    }, category);
  }

  async extractSportsCandidates(page, category) {
    this.onLog(`[${category}] DOM 렌더링 완료, 스포츠 랭킹(좌/우 10개) 후보를 추출합니다.`);
    return page.evaluate((currentCategory) => {
      function decodeHtmlEntities(value) {
        const textarea = document.createElement("textarea");
        textarea.innerHTML = String(value || "");
        return textarea.value;
      }

      function normalizeText(value) {
        return decodeHtmlEntities(String(value || "")).replace(/\s+/g, " ").trim();
      }

      function normalizeArticleUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        try {
          const url = new URL(raw, window.location.origin);
          url.hash = "";
          return `${url.origin}${url.pathname}${url.search}`.toLowerCase();
        } catch (_) {
          return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
        }
      }

      const container = document.querySelector(".NewsRanking_news_group__SS4qM");
      const linkNodes = container
        ? Array.from(container.querySelectorAll("ol.NewsRanking_news_list__WxoaP li.news_item a.NewsRanking_link_news__AF5L6"))
        : Array.from(document.querySelectorAll("ol.NewsRanking_news_list__WxoaP li.news_item a.NewsRanking_link_news__AF5L6"));

      const results = [];
      const seen = new Set();

      for (const anchor of linkNodes) {
        const title = normalizeText(anchor.querySelector(".NewsRanking_title__O8X38")?.textContent || "");
        const url = String(anchor.href || "").trim();
        const normalizedUrl = normalizeArticleUrl(url);

        if (!title || !url || !normalizedUrl || seen.has(normalizedUrl)) {
          continue;
        }

        seen.add(normalizedUrl);
        results.push({
          category: currentCategory,
          title,
          url,
          excerpt: ""
        });
      }

      return results.slice(0, 20);
    }, category);
  }

  async extractBenchmarkCandidates(page, category, limit = 30) {
    this.onLog(`[${category}] 카드(class=card__reUkU) 기준으로 블로그 글 후보를 추출합니다.`);
    return page.evaluate(
      ({ currentCategory, maxCount }) => {
        function decodeHtmlEntities(value) {
          const textarea = document.createElement("textarea");
          textarea.innerHTML = String(value || "");
          return textarea.value;
        }

        function normalizeText(value) {
          return decodeHtmlEntities(String(value || "")).replace(/\s+/g, " ").trim();
        }

        function normalizeArticleUrl(value) {
          const raw = String(value || "").trim();
          if (!raw) return "";
          try {
            const url = new URL(raw, window.location.origin);
            url.hash = "";
            const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
            const kept = [];
            for (const key of keepParams) {
              const v = url.searchParams.get(key);
              if (v) kept.push([key, v]);
            }
            kept.sort((a, b) => a[0].localeCompare(b[0]));
            const query = kept.length
              ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
              : "";
            const pathname = url.pathname.replace(/\/+$/, "");
            return `${url.origin}${pathname}${query}`.toLowerCase();
          } catch (_) {
            return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
          }
        }

        const cards = Array.from(
          document.querySelectorAll(
            "div.card__reUkU, li.item__PxpH8, div.postlist__qxOgF, li.item__PxpH8 div.postlist__qxOgF, ul.altlist-webzine > li.altlist-webzine-item, li.altlist-webzine-item"
          )
        );
        const results = [];
        const seen = new Set();

        for (const card of cards) {
          const linkEl =
            card.querySelector("h2.altlist-subject a[href]") ||
            card.querySelector("a.altlist-image[href]") ||
            card.querySelector("a.link__A4O1D[href]") ||
            card.querySelector("a.link__Awlz5[href]") ||
            card.querySelector("a.link__Vqgpc[href]") ||
            card.querySelector("a[href*='PostView.naver']") ||
            card.querySelector("a[href*='articleView.html'][href]");
          const titleEl =
            card.querySelector("h2.altlist-subject a") ||
            card.querySelector("h2.altlist-subject") ||
            card.querySelector("strong.title__Hj5DO span") ||
            card.querySelector("strong.title__Hj5DO") ||
            card.querySelector("strong.title__UUn4H span") ||
            card.querySelector("strong.title__UUn4H");
          const excerptEl =
            card.querySelector("p.altlist-summary") ||
            card.querySelector("p.content__QBe4Y span") ||
            card.querySelector("p.content__QBe4Y") ||
            card.querySelector("span.text__AYhOA span") ||
            card.querySelector("span.text__AYhOA");

          const url = String(linkEl?.href || "").trim();
          const title = normalizeText(titleEl?.textContent || "");
          const excerpt = normalizeText(excerptEl?.textContent || "");
          const normalizedUrl = normalizeArticleUrl(url);
          const isPostViewUrl =
            /\/PostView\.naver/i.test(url) ||
            /\/m\.blog\.naver\.com\/[^/?#]+\/\d+/i.test(url) ||
            /\/news\/articleView\.html/i.test(url);

          if (!url || !title || !normalizedUrl || !isPostViewUrl || seen.has(normalizedUrl)) {
            continue;
          }

          seen.add(normalizedUrl);
          results.push({
            category: currentCategory,
            title,
            url,
            excerpt
          });
        }

        return results.slice(0, Math.max(1, Number(maxCount) || 30));
      },
      { currentCategory: category, maxCount: limit }
    );
  }
}

CATEGORY_CONFIG.keywordBlog = {
  url: "https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0",
  label: "키워드 블로그"
};

TrendService.prototype.setKeywordBlogConfig = function setKeywordBlogConfig(config = {}) {
  const keyword = String(config.keyword || "").trim();
  const count = Number(config.count || 0);
  this.keywordBlogConfig = {
    keyword,
    count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  };
};

TrendService.prototype.extractKeywordBlogCandidates = async function extractKeywordBlogCandidates(page, category, keyword, limit = 10) {
  this.onLog(`[${category}] 키워드 검색을 시작합니다: ${keyword}`);
  const searchInput = page.locator("input[name='sectionBlogQuery']");
  await searchInput.waitFor({ state: "visible", timeout: 20000 });
  await searchInput.fill("");
  await searchInput.fill(keyword);
  await searchInput.press("Enter");
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(2000);

  return page.evaluate(
    ({ currentCategory, maxCount, seedKeyword }) => {
      function decodeHtmlEntities(value) {
        const textarea = document.createElement("textarea");
        textarea.innerHTML = String(value || "");
        return textarea.value;
      }

      function normalizeText(value) {
        return decodeHtmlEntities(String(value || "")).replace(/\s+/g, " ").trim();
      }

      function normalizeItemUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        try {
          const url = new URL(raw, window.location.origin);
          url.hash = "";
          const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1", "idxno"];
          const kept = [];
          for (const key of keepParams) {
            const v = url.searchParams.get(key);
            if (v) kept.push([key, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]));
          const query = kept.length
            ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
            : "";
          const pathname = url.pathname.replace(/\/+$/, "");
          return `${url.origin}${pathname}${query}`.toLowerCase();
        } catch (_) {
          return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
        }
      }

      function normalizeMobileBlogUrl(value) {
        const raw = String(value || "").trim();
        if (!raw) return "";

        try {
          const url = new URL(raw, window.location.origin);
          const host = url.hostname.toLowerCase();
          const pathname = url.pathname.replace(/\/+$/, "");
          const parts = pathname.split("/").filter(Boolean);

          if (host === "m.blog.naver.com") {
            return url.toString();
          }

          if (host === "blog.naver.com") {
            if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
              return `https://m.blog.naver.com/${parts[0]}/${parts[1]}`;
            }

            const blogId = url.searchParams.get("blogId");
            const logNo = url.searchParams.get("logNo");
            if (blogId && logNo) {
              return `https://m.blog.naver.com/${blogId}/${logNo}`;
            }

            url.hostname = "m.blog.naver.com";
            return url.toString();
          }

          return url.toString();
        } catch (_) {
          return raw;
        }
      }

      const results = [];
      const seen = new Set();
      const cards = Array.from(document.querySelectorAll("div.list_search_post"));

      for (const card of cards) {
        const desc = card.querySelector("div.desc") || card;
        const linkEl =
          desc.querySelector("a[ng-href]") ||
          desc.querySelector("a[href*='PostView.naver']") ||
          desc.querySelector("a[href*='blog.naver.com/']");
        const titleEl =
          desc.querySelector(".title_post") ||
          desc.querySelector(".title") ||
          linkEl;
        const excerptEl =
          desc.querySelector(".text") ||
          desc.querySelector(".desc_inner") ||
          desc.querySelector("p");

        const href = String(linkEl?.href || linkEl?.getAttribute("ng-href") || "").trim();
        const title = normalizeText(titleEl?.textContent || "");
        const excerpt = normalizeText(excerptEl?.textContent || "");
        const normalizedUrl = normalizeItemUrl(href);
        const isPostUrl =
          /\/PostView\.naver/i.test(href) ||
          /\/m\.blog\.naver\.com\/[^/?#]+\/\d+/i.test(href) ||
          /:\/\/blog\.naver\.com\/[^/?#]+\/\d+/i.test(href);

        if (!href || !title || !normalizedUrl || !isPostUrl || seen.has(normalizedUrl)) {
          continue;
        }

        seen.add(normalizedUrl);
        results.push({
          category: currentCategory,
          title,
          url: normalizeMobileBlogUrl(href),
          excerpt,
          suggestedKeywords: seedKeyword ? [seedKeyword] : []
        });

        if (results.length >= Math.max(1, Number(maxCount) || 10)) {
          break;
        }
      }

      return results;
    },
    { currentCategory: category, maxCount: limit, seedKeyword: keyword }
  );
};

const __originalFetchCategory = TrendService.prototype.fetchCategory;
TrendService.prototype.fetchCategory = async function patchedFetchCategory(category) {
  if (category !== "keywordBlog") {
    return __originalFetchCategory.call(this, category);
  }

  const config = CATEGORY_CONFIG.keywordBlog;
  const keywordConfig = this.keywordBlogConfig || { keyword: "", count: 0 };
  const runtimeUrl = config.url;
  const keyword = String(keywordConfig.keyword || "").trim();
  const count = Math.max(1, Number(keywordConfig.count || 1));

  if (!keyword) {
    throw new Error("키워드 입력이 비어 있습니다.");
  }

  this.onLog(`[${category}] ${config.label} 수집을 시작합니다.`);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(30000);

  try {
    this.onLog(`[${category}] 카테고리 페이지 접속: ${runtimeUrl}`);
    await page.goto(runtimeUrl, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1500);

    const candidates = await this.extractKeywordBlogCandidates(page, category, keyword, count);
    this.onLog(`[${category}] 후보 기사 ${candidates.length}건을 찾았습니다.`);
    return candidates.slice(0, count);
  } catch (error) {
    this.onLog(`[${category}] 수집 실패: ${error.message}`);
    return [];
  } finally {
    await browser.close().catch(() => {});
    this.onLog(`[${category}] 카테고리 수집 브라우저를 종료했습니다.`);
  }
};

module.exports = {
  TrendService,
  CATEGORY_CONFIG
};
