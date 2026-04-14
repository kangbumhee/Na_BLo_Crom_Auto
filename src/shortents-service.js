const SHORTENTS_URL =
  "https://m.search.naver.com/search.naver?query=%EC%88%8F%ED%85%90%EC%B8%A0&sm=mtb_sht.ctg&ssc=tab.m_shortents.all";

const SECTION_LABELS = {
  entertainment: "엔터 종합",
  sports: "스포츠 종합",
  economy: "경제 종합",
  catech: "카테크 종합"
};

const SECTION_TITLE_ALIASES = {
  entertainment: ["엔터종합"],
  sports: ["스포츠종합"],
  economy: ["경제종합"],
  catech: ["카테크종합", "자동차테크종합", "자동차,테크종합"]
};

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(value) {
  return decodeHtml(String(value || "").replace(/<[^>]*>/g, " "));
}

function normalizeLabel(value) {
  return stripTags(value).replace(/\s+/g, "");
}

function getSectionTitleFromBlock(blockHtml) {
  const match = blockHtml.match(
    /<span[^>]*sds-comps-text-type-body2[^>]*>([\s\S]*?)<\/span>/i
  );
  return stripTags(match?.[1] || "");
}

function splitShortentsBlocks(html) {
  const marker = 'data-template-id="shortents"';
  const blocks = [];
  let cursor = 0;

  while (true) {
    const markerIndex = html.indexOf(marker, cursor);
    if (markerIndex < 0) break;

    const divStart = html.lastIndexOf("<div", markerIndex);
    if (divStart < 0) break;

    const nextMarkerIndex = html.indexOf(marker, markerIndex + marker.length);
    const blockHtml = nextMarkerIndex < 0 ? html.slice(divStart) : html.slice(divStart, nextMarkerIndex);
    const title = getSectionTitleFromBlock(blockHtml);
    blocks.push({ title, blockHtml });

    if (nextMarkerIndex < 0) break;
    cursor = nextMarkerIndex;
  }

  return blocks;
}

function extractSectionBlock(html, sectionKey, sectionLabel) {
  const blocks = splitShortentsBlocks(html);
  const targets = new Set([
    normalizeLabel(sectionLabel),
    ...(SECTION_TITLE_ALIASES[sectionKey] || []).map((item) => normalizeLabel(item))
  ]);

  for (const block of blocks) {
    const normalizedTitle = normalizeLabel(block.title);
    if (targets.has(normalizedTitle)) return block.blockHtml;
  }

  return "";
}

function parseItemsFromBlock(blockHtml) {
  const items = [];
  const anchorRegex = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRegex.exec(blockHtml))) {
    const hrefRaw = decodeHtml(match[1] || "");
    const anchorInner = match[2] || "";
    const titleMatch = anchorInner.match(
      /<span[^>]*sds-comps-text-ellipsis-1[^>]*>([\s\S]*?)<\/span>/i
    );
    const summaryMatch = anchorInner.match(
      /<span[^>]*sds-comps-ellipsis-content[^>]*>([\s\S]*?)<\/span>/i
    );
    const timeMatch = anchorInner.match(
      /<span[^>]*sds-comps-text-type-body3[^>]*>([\s\S]*?)<\/span>/i
    );

    const title = stripTags(titleMatch?.[1] || "");
    const summary = stripTags(summaryMatch?.[1] || "");
    const timeText = stripTags(timeMatch?.[1] || "");
    if (!title) continue;

    let keyword = "";
    let targetUrl = "";
    try {
      const parsed = new URL(hrefRaw, "https://m.search.naver.com/search.naver");
      keyword = (parsed.searchParams.get("query") || "").trim();
      targetUrl = parsed.toString();
    } catch (_) {
      targetUrl = hrefRaw;
    }

    items.push({
      title,
      keyword: keyword || title,
      summary,
      timeText,
      url: targetUrl
    });
  }
  return items;
}

class ShortentsService {
  constructor({ onLog }) {
    this.onLog = onLog || (() => {});
  }

  async fetchSection(sectionKey) {
    const sectionLabel = SECTION_LABELS[sectionKey];
    if (!sectionLabel) {
      throw new Error(`Unknown shortents section: ${sectionKey}`);
    }

    this.onLog(`[숏텐츠] ${sectionLabel} 수집 시작`);
    const response = await fetch(SHORTENTS_URL, {
      method: "GET",
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });

    if (!response.ok) {
      throw new Error(`숏텐츠 페이지 요청 실패 (${response.status})`);
    }

    const html = await response.text();
    const block = extractSectionBlock(html, sectionKey, sectionLabel);
    if (!block) {
      throw new Error(`섹션 블록을 찾지 못했습니다: ${sectionLabel}`);
    }

    const items = parseItemsFromBlock(block).slice(0, 10);
    this.onLog(`[숏텐츠] ${sectionLabel} 수집 완료: ${items.length}건`);
    return {
      sectionKey,
      sectionLabel,
      sourceUrl: SHORTENTS_URL,
      items
    };
  }
}

module.exports = {
  ShortentsService,
  SHORTENTS_URL
};
