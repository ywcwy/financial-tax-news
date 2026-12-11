import { resolve } from "node:path";
import { createSearchServer } from "./http.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "3000");
const directory = resolve(process.env.DATA_DIR ?? "data");

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const server = createSearchServer(directory, undefined, {
  outputDirectory: resolve(process.env.OUTPUT_DIR ?? "output"),
});
server.listen(port, host, () => {
  console.log(`Financial Tax News listening on ${host}:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close());
}
