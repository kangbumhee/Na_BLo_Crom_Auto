const { Generator } = require("../agents/content-agent/generator");
const { loadReferencePrompt } = require("../agents/content-agent/prompt-engine");

class ContentService {
  constructor({ onLog }) {
    this.onLog = onLog || (() => {});
    this.promptReference = loadReferencePrompt();
  }

  createGenerator(settings = {}) {
    return new Generator({
      apiKey: settings.geminiApiKey,
      model: settings.geminiModel || "gemini-3.1-flash-lite-preview",
      timeoutMs: settings.geminiTimeoutMs || 120000
    });
  }

  async generate(settings, request) {
    const generator = this.createGenerator(settings);
    this.onLog(`Gemini 모델 ${generator.model}로 원고 재생성을 시작합니다.`);
    const generated = await generator.generate(request, this.promptReference);
    generated.intermediate = this.hydrateIntermediate(generated.intermediate, request);
    this.onLog(
      `Gemini 응답 수신 완료: 모델=${generated.model}, 원시응답길이=${generated.rawLength || 0}, 제목=${
        generated.intermediate?.title || "제목 없음"
      }`
    );
    return generated;
  }

  hydrateIntermediate(intermediate, request) {
    const requestImages = request.images || [];
    const imagePool = requestImages.map((item) => ({
      url: item.url || "",
      localPath: item.localPath || "",
      hash: item.hash || ""
    }));
    const shoppingLinks = this.uniqueLinks(this.shuffleLinks((request.shoppingLinks || []).filter(Boolean)));

    const next = {
      ...intermediate,
      category: intermediate.category || request.category,
      sourceTitle: request.title || "",
      sourceUrls:
        Array.isArray(intermediate.sourceUrls) && intermediate.sourceUrls.length
          ? intermediate.sourceUrls
          : (request.sourceUrls || []),
      imagePool
    };

    next.heroImage = imagePool[0]?.localPath || "";
    next.sections = (intermediate.sections || []).map((section, index) => ({
      ...section,
      body: this.stripUrls(String(section?.body || "")),
      image: imagePool[index]?.localPath || "",
      shoppingLink: shoppingLinks[index] || ""
    }));

    return next;
  }

  stripUrls(text) {
    return String(text || "")
      .replace(/https?:\/\/[^\s)]+/gi, "")
      .replace(/\b(?:m\.)?blog\.naver\.com\/[^\s)]+/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  shuffleLinks(items) {
    const next = [...items];
    for (let index = next.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [next[index], next[swapIndex]] = [next[swapIndex], next[index]];
    }
    return next;
  }

  uniqueLinks(items) {
    const seen = new Set();
    const next = [];
    for (const item of items) {
      const value = String(item || "").trim();
      if (!value || seen.has(value)) {
        continue;
      }
      seen.add(value);
      next.push(value);
    }
    return next;
  }

  createSampleRequest(category, shoppingLinks = []) {
    const categoryText = {
      entertainment: "연예뉴스",
      sports: "스포츠뉴스",
      economy: "경제뉴스"
    }[category] || category;

    return {
      title: `${categoryText} 이슈 요약`,
      content: `${categoryText} 카테고리에서 반응이 빠르게 모이는 장면과 발언을 바탕으로 블로그 글 구조를 다시 구성합니다. 기사에서 확인한 정보만 사용해 홈판형 글감으로 정리합니다.`,
      category,
      images: [],
      sourceUrls: ["https://example.com/article"],
      shoppingLinks
    };
  }
}

module.exports = {
  ContentService
};
