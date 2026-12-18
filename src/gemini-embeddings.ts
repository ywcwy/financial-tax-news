import type { NewsEmbeddings } from "./news-events.ts";
import { geminiHttpError, type GeminiSchedule } from "./gemini-requests.ts";

export const geminiEmbeddingModel = "gemini-embedding-2";

export function geminiNewsEmbeddings(
  apiKey: string,
  schedule?: GeminiSchedule,
  request: typeof fetch = fetch,
): NewsEmbeddings {
  const model = geminiEmbeddingModel;
  return {
    model,
    inputTokenLimit: 8_192,
    async embed(text, signal, onUsage) {
      const generate = async () => {
        const timeout = AbortSignal.timeout(30_000);
        const response = await request(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({ content: { parts: [{ text }] } }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          },
        );
        if (!response.ok) throw await geminiHttpError(response);
        const payload = await response.json();
        onUsage?.(payload?.usageMetadata);
        return payload?.embedding?.values;
      };
      return schedule ? schedule(signal, generate) : generate();
    },
  };
}
