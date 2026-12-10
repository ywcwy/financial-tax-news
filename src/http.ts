import { mkdirSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { openSearchRuns } from "./search-runs.ts";
import { defaultSearchProfile } from "./search-catalog.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";
import { searchWindow, type SearchWindow } from "./search.ts";

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body) + "\n");
}

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readWindow(request: IncomingMessage): Promise<SearchWindow> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      request.resume();
      throw new RequestError(413, "請求內容過大。");
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof body?.start !== "string" || typeof body?.end !== "string") {
      throw new Error();
    }
    return searchWindow(body.start, body.end, defaultSearchProfile.timeZone);
  } catch {
    throw new RequestError(
      400,
      "請提供 JSON 格式的 start 和 end，日期須為有效的 YYYY-MM-DD 且起日不得晚於訖日。",
    );
  }
}

export function createSearchServer(
  directory: string,
  sources?: readonly SourceDefinition[],
) {
  mkdirSync(directory, { recursive: true });
  const runs = openSearchRuns(directory, {
    sources,
    recoverInterrupted: true,
    logProgress: console.log,
  });
  let active: Promise<unknown> | undefined;

  async function route(request: IncomingMessage, response: ServerResponse) {
    const path = request.url?.split("?")[0];
    if (request.method === "GET" && path === "/healthz") {
      return sendJson(response, 200, { status: "ok" });
    }
    if (request.method === "POST" && path === "/search-runs") {
      const window = await readWindow(request);
      if (active) throw new RequestError(409, "已有搜尋執行中，請稍後重試。");
      const { runId, completion } = runs.submit(window);
      active = completion
        .catch((error) => {
          console.error("Search failed", runId, error);
        })
        .finally(() => {
          active = undefined;
        });
      response.setHeader("Location", `/search-runs/${runId}`);
      return sendJson(response, 202, runs.getRun(runId));
    }

    const match = path?.match(
      /^\/search-runs\/([a-f0-9-]{36})(?:\/(search-report\.md|search-results\.json))?$/,
    );
    if (request.method === "GET" && match) {
      const [, id, file] = match;
      const run = runs.getRun(id);
      if (!run) throw new RequestError(404, "找不到這次搜尋。");
      if (!file) return sendJson(response, 200, run);
      const artifacts = runs.getArtifacts(id);
      if (!artifacts) throw new RequestError(409, "這次搜尋的輸出尚未產生。");
      const markdown = file === "search-report.md";
      response.writeHead(200, {
        "Content-Type": markdown
          ? "text/markdown; charset=utf-8"
          : "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file}"`,
      });
      return response.end(markdown ? artifacts.report : artifacts.json);
    }
    throw new RequestError(404, "找不到此路徑。");
  }

  const server = createServer((request, response) => {
    void route(request, response).catch((error) => {
      if (error instanceof RequestError) {
        return sendJson(response, error.status, { error: error.message });
      }
      console.error(error);
      sendJson(response, 500, { error: "服務處理請求時發生錯誤。" });
    });
  });
  server.once("close", () => {
    if (active) void active.finally(() => runs.close());
    else runs.close();
  });
  return server;
}
