import type { NewsEmbeddings } from "./news-events.ts";

export function geminiNewsEmbeddings(apiKey: string): NewsEmbeddings {
  const model = "gemini-embedding-2";
  return {
    model,
    async embed(text, signal) {
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetch(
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
      if (!response.ok)
        throw new Error(`Gemini embedding HTTP ${response.status}.`);
      const payload = await response.json();
      return payload?.embedding?.values;
    },
  };
}
