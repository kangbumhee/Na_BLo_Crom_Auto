const fs = require("fs");
const path = require("path");

class ImageService {
  constructor({ projectRoot, onLog, crawlerService }) {
    this.projectRoot = projectRoot;
    this.onLog = onLog || (() => {});
    this.crawlerService = crawlerService;
    this.imageBaseDir = path.join(projectRoot, "storage", "images");
  }

  setImageBaseDir(nextDir) {
    this.imageBaseDir = nextDir || path.join(this.projectRoot, "storage", "images");
    this.crawlerService.setImageBaseDir(this.imageBaseDir);
  }

  async prepareImageSet(article, articlePool, minImages = 5) {
    this.onLog(`[${article.category}] 이미지 수집을 시작합니다.`);
    const enriched = await this.crawlerService.enrichArticleImages(article, articlePool, minImages);
    this.saveImageSet(enriched);
    this.onLog(`[${article.category}] 이미지 수집이 완료되었습니다. ${enriched.images?.length || 0}장`);
    return enriched;
  }

  saveImageSet(article) {
    const bundleDir = this.resolveBundleDir(article);
    fs.mkdirSync(bundleDir, { recursive: true });
    const payload = {
      category: article.category,
      title: article.title,
      sourceUrls: article.sourceUrls || [],
      imageKeywords: article.imageKeywords || [],
      images: article.images || []
    };
    fs.writeFileSync(path.join(bundleDir, "image_set.json"), JSON.stringify(payload, null, 2), "utf8");
    return bundleDir;
  }

  saveGeneratedPost(article, generated, accountLabel = "") {
    const bundleDir = this.resolveBundleDir(article);
    fs.mkdirSync(bundleDir, { recursive: true });
    const suffix = accountLabel
      ? `_${String(accountLabel).replace(/[^\p{L}\p{N}_-]/gu, "_").replace(/\s+/g, "_").toLowerCase()}`
      : "";
    const payload = {
      articleTitle: article.title,
      accountLabel,
      generatedAt: new Date().toISOString(),
      model: generated?.model || "",
      intermediate: generated?.intermediate || {},
      markdown: generated?.markdown || ""
    };
    fs.writeFileSync(path.join(bundleDir, `generated_post${suffix}.json`), JSON.stringify(payload, null, 2), "utf8");
    return bundleDir;
  }

  resolveBundleDir(article) {
    const firstImagePath = article?.images?.[0]?.localPath || "";
    if (firstImagePath) {
      return path.dirname(firstImagePath);
    }

    const safeFolder = `${article?.category || "unknown"}_${String(article?.title || "untitled")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, 80)}`;
    return path.join(this.imageBaseDir, safeFolder);
  }
}

module.exports = {
  ImageService
};
