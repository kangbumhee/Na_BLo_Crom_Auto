const { buildPrompt } = require("./prompt-engine");

class Generator {
  constructor(options = {}) {
    this.apiKey = options.apiKey || process.env.GEMINI_API_KEY || "";
    this.model = options.model || process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview";
    this.timeoutMs = Number(options.timeoutMs || process.env.GEMINI_TIMEOUT_MS || 120000);
  }

  async generate(request, promptReference) {
    if (!this.apiKey) {
      throw new Error("GEMINI_API_KEY is not configured");
    }

    const prompt = buildPrompt(request, promptReference);
    const firstAttempt = await this.requestText(prompt);
    let intermediate;

    try {
      intermediate = parseIntermediateJson(firstAttempt.text);
    } catch (error) {
      const repairPrompt = [
        prompt,
        "",
        "Your previous response was invalid JSON.",
        "Return only one valid JSON object.",
        "Do not include markdown fences, explanations, or trailing commas.",
        `Previous invalid JSON response:\n${firstAttempt.text}`
      ].join("\n");

      const secondAttempt = await this.requestText(repairPrompt);
      try {
        intermediate = parseIntermediateJson(secondAttempt.text);
        return {
          intermediate,
          markdown: renderMarkdown(intermediate),
          model: this.model,
          rawLength: secondAttempt.raw.length
        };
      } catch (retryError) {
        throw new Error(
          `gemini JSON body parse failed: ${retryError.message} | first response preview: ${stripFences(firstAttempt.text).slice(0, 400)}`
        );
      }
    }

    return {
      intermediate,
      markdown: renderMarkdown(intermediate),
      model: this.model,
      rawLength: firstAttempt.raw.length
    };
  }

  async requestText(prompt) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response;
    let raw = "";

    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${this.apiKey}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: prompt
                  }
                ]
              }
            ],
            generationConfig: {
              responseMimeType: "application/json"
            }
          })
        }
      );

      raw = await response.text();
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(`gemini request timed out after ${this.timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(buildGeminiApiErrorMessage(raw));
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`gemini raw response parse failed: ${error.message}`);
    }

    const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error(`gemini returned no content: ${raw.slice(0, 1200)}`);
    }

    return { text, raw };
  }
}

function stripFences(value) {
  return value
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

function parseIntermediateJson(value) {
  const cleaned = stripFences(value);
  try {
    return JSON.parse(cleaned);
  } catch (_error) {
    const extracted = extractFirstJsonObject(cleaned);
    return JSON.parse(extracted);
  }
}

function extractFirstJsonObject(value) {
  const text = String(value || "").trim();
  const start = text.indexOf("{");
  if (start < 0) {
    throw new Error("no JSON object found");
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === "\"") {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  throw new Error("unterminated JSON object");
}

function buildGeminiApiErrorMessage(raw) {
  const fallback = `Gemini API 요청에 실패했습니다: ${String(raw || "").slice(0, 1200)}`;

  let parsed;
  try {
    parsed = JSON.parse(String(raw || ""));
  } catch (_error) {
    return fallback;
  }

  const error = parsed?.error || {};
  const message = String(error?.message || "").trim();
  const status = String(error?.status || "").trim();
  const reason = String(error?.details?.[0]?.reason || "").trim();

  if (reason === "API_KEY_INVALID" || /api key expired/i.test(message)) {
    return "Gemini API Key가 만료되었거나 유효하지 않습니다. Google AI Studio에서 새 API Key를 발급받아 다시 저장해주세요.";
  }

  if (status === "PERMISSION_DENIED") {
    return "Gemini API 호출 권한이 없습니다. 해당 Google Cloud/AI Studio 프로젝트에서 Gemini API 사용 권한과 결제 설정을 확인해주세요.";
  }

  if (status === "RESOURCE_EXHAUSTED") {
    return "Gemini API 사용량 한도 또는 쿼터를 초과했습니다. Google AI Studio/Cloud 콘솔에서 할당량과 결제 상태를 확인해주세요.";
  }

  if (message) {
    return `Gemini API 요청에 실패했습니다: ${message}`;
  }

  return fallback;
}

function renderMarkdown(post) {
  const lines = [post.title || "", ""];

  if (post.disclosure) {
    lines.push(post.disclosure, "");
  }

  for (const section of post.sections || []) {
    lines.push(`## ${section.subtitle || ""}`, "");
    lines.push(section.body || "", "");
    if (section.image) {
      lines.push(`![](${section.image})`, "");
    }
    if (section.shoppingLink) {
      lines.push(section.shoppingLink, "");
    }
    lines.push("---", "");
  }

  return lines.join("\n").trim();
}

module.exports = {
  Generator,
  renderMarkdown
};
