import { resolve } from "node:path";
import { createSearchServer } from "./http.ts";
import { geminiNewsEmbeddings } from "./gemini-embeddings.ts";

import { geminiNewsClassifier } from "./gemini-news-filter.ts";
import {
  geminiRequestIntervalMs,
  scheduleGeminiRequests,
} from "./gemini-requests.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "3000");
const directory = resolve(process.env.DATA_DIR ?? "data");
const geminiKey = process.env.GEMINI_API_KEY?.trim();
const interval = Number(
  process.env.GEMINI_REQUEST_INTERVAL_MS?.trim() || geminiRequestIntervalMs,
);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}
if (!Number.isInteger(interval) || interval < 0 || interval > 60_000) {
  throw new Error(
    "GEMINI_REQUEST_INTERVAL_MS must be an integer between 0 and 60000.",
  );
}
const scheduleGemini = scheduleGeminiRequests(interval);

const server = createSearchServer(directory, undefined, {
  outputDirectory: resolve(process.env.OUTPUT_DIR ?? "output"),
  embeddings: geminiKey
    ? geminiNewsEmbeddings(geminiKey, scheduleGemini)
    : undefined,
  newsClassifier: geminiKey
    ? geminiNewsClassifier(geminiKey, undefined, scheduleGemini)
    : undefined,
});
server.listen(port, host, () => {
  console.log(`Financial Tax News listening on ${host}:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close());
}
