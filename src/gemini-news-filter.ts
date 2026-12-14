import { NewsClassifierRequestError } from "./news-filter-errors.ts";
import type { NewsClassifier } from "./news-filter.ts";

export function geminiNewsClassifier(
  apiKey: string,
  request: typeof fetch = fetch,
): NewsClassifier {
  const model = "gemini-3.1-flash-lite";
  const classify: NewsClassifier = async (article, rules, signal, onUsage) => {
    const response = await request(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text:
                  rules.instructions +
                  "\n排除標籤定義：\n" +
                  JSON.stringify(rules.tags),
              },
            ],
          },
          contents: [{ parts: [{ text: JSON.stringify(article) }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseJsonSchema: {
              type: "object",
              required: ["outcome", "reason", "tags"],
              properties: {
                outcome: {
                  type: "string",
                  enum: ["keep", "exclude", "need_article"],
                },
                reason: { type: "string" },
                tags: { type: "array", items: { type: "string" } },
              },
            },
          },
        }),
      },
    ).catch(() => {
      signal.throwIfAborted();
      throw new NewsClassifierRequestError({ kind: "network" });
    });
    if (!response.ok) {
      throw new NewsClassifierRequestError({
        kind: "http",
        httpStatus: response.status,
      });
    }
    const payload = await response.json().catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) return undefined;
      throw new NewsClassifierRequestError({ kind: "network" });
    });
    onUsage(payload?.usageMetadata);
    const parts = payload?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return;
    const text = parts
      .flatMap((part) =>
        !part?.thought && typeof part?.text === "string" ? [part.text] : [],
      )
      .join("");
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  return Object.assign(classify, { model, inputTokenLimit: 1_048_576 });
}
