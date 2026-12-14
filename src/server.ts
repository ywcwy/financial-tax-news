import { resolve } from "node:path";
import { createSearchServer } from "./http.ts";
import { geminiNewsEmbeddings } from "./gemini-embeddings.ts";

import { geminiNewsClassifier } from "./gemini-news-filter.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "3000");
const directory = resolve(process.env.DATA_DIR ?? "data");
const geminiKey = process.env.GEMINI_API_KEY?.trim();

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const server = createSearchServer(directory, undefined, {
  outputDirectory: resolve(process.env.OUTPUT_DIR ?? "output"),
  embeddings: geminiKey ? geminiNewsEmbeddings(geminiKey) : undefined,
  newsClassifier: geminiKey ? geminiNewsClassifier(geminiKey) : undefined,
});
server.listen(port, host, () => {
  console.log(`Financial Tax News listening on ${host}:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close());
}
