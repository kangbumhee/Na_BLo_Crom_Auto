const fs = require("fs");
const path = require("path");

const DISCLOSURE_TEXT = "네이버 쇼핑 커넥트 활동의 일환으로, 판매 발생 시 수수료를 제공받습니다.";

function loadReferencePrompt() {
  const candidates = [
    path.join(__dirname, "..", "..", "docs", "prompts", "naver_home_reference_guide.md"),
    path.join(process.cwd(), "docs", "prompts", "naver_home_reference_guide.md")
  ];

  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, "utf8");
    } catch (_error) {
      // Try the next location.
    }
  }

  return "";
}

function buildPrompt(request, promptReference) {
  const lines = [
    "You are generating a Naver home-feed optimized Korean blog post from verified source material only.",
    "The output must feel like a high-click, high-retention Naver home article, not a dry news summary.",
    "Write in natural Korean blog tone with curiosity, rhythm, and strong readability.",
    "Use only facts present in the source text. Do not invent rumors, emotional states, future outcomes, or extra details.",
    "Return strict JSON only. Do not wrap the response in markdown fences.",
    "Use exactly 4 sections.",
    "Each section must include subtitle and body.",
    "Each subtitle must feel clickable, emotional, and home-feed friendly.",
    "Each body should be approximately 300 to 500 Korean characters.",
    "Open the article with a question-style hook and maintain short, readable mobile-friendly sentences.",
    "Prefer home-feed style framing over journalist wording.",
    "Avoid dry report tone, newsroom phrasing, and mechanical summary style.",
    "Use the category-specific angle priority from the reference guidance.",
    "Use the first image from imagePool as heroImage.",
    "Do not use source URLs or article URLs as shopping links.",
    "If shopping links are present, leave shoppingLink as an empty string. The app will inject CSV links later.",
    "Generate 5 candidate titles internally, then return only the single best final title.",
    "The final title must be between 20 and 40 Korean characters.",
    "Use a comma after the person name or topic when natural.",
    "Write the title as a story-style Naver news headline, not as a dry informational label.",
    "Include a twist, result, reveal, or reason that increases click intent.",
    "Prefer one of these title patterns: [Person], [Action/Event] [Result] / [Situation], 알고 보니 [Twist] / [Issue], [Result/Why it became hot].",
    "Use the core keyword from the source title near the beginning of the final title.",
    "Output schema:",
    '{"title":"...","category":"...","disclosure":"...","heroImage":"...","imagePool":[{"url":"...","localPath":"...","hash":"..."}],"sections":[{"subtitle":"...","body":"...","image":"...","shoppingLink":""}],"sources":["..."],"sourceUrls":["..."]}'
  ];

  if (promptReference) {
    lines.push("", "Reference guidance:", promptReference);
  }

  lines.push("", "Input article data:");
  lines.push(`Category: ${request.category || ""}`);
  lines.push(`Source title: ${request.title || ""}`);
  lines.push(`Source content:\n${request.content || ""}`);
  lines.push("Important output goals:");
  lines.push("- The final article must read like a Naver home-feed blog post.");
  lines.push("- The opening must create curiosity immediately.");
  lines.push("- The article must not feel like a news article copied into blog format.");
  lines.push("- Keep facts accurate, but rewrite with stronger reader engagement.");

  if (request.sourceUrls?.length) {
    lines.push(`Source URLs: ${request.sourceUrls.join(", ")}`);
  }

  if (request.images?.length) {
    lines.push("Image pool:");
    for (const image of request.images) {
      lines.push(`- url=${image.url || ""} localPath=${image.localPath || ""} hash=${image.hash || ""}`);
    }
  }

  if (request.shoppingLinks?.length) {
    lines.push(`CSV shopping links are available: ${request.shoppingLinks.length}`);
    lines.push(`Disclosure text: ${DISCLOSURE_TEXT}`);
  }

  if (request.accountContext?.label) {
    lines.push(`Account label: ${request.accountContext.label}`);
    lines.push(`Variant seed: ${request.accountContext.variantSeed || request.accountContext.label}`);
    lines.push("Create a distinct rewritten variant for this account.");
    lines.push("Do not reuse the exact same title, hook, subtitle order, or sentence flow across account variants.");
    lines.push("Keep facts identical to the source, but vary the framing angle and wording naturally.");
  }

  lines.push("Title must contain the core keyword from the source title.");
  lines.push("Title must follow the Naver-style title rules above.");
  lines.push("Final output must contain one final title only.");
  return lines.join("\n");
}

module.exports = {
  DISCLOSURE_TEXT,
  loadReferencePrompt,
  buildPrompt
};
