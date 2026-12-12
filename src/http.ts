import { mkdirSync, readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { resultView, runIdPattern, searchHistory } from "./search-history.ts";
import { openSearchRuns } from "./search-runs.ts";
import { defaultSearchProfile } from "./search-catalog.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";
import { searchWindow, type SearchWindow } from "./search.ts";
import { defaultMediaSearchProfile } from "./media-search-catalog.ts";
import {
  mediaSearchTopics,
  uniqueMediaKeywords,
} from "./media-search-settings.ts";
import { validateChinaTimesWindow } from "./tools/media-search/chinatimes.ts";
import { enabledSources } from "./source-switches.ts";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/search-ui.css", ["search-ui.css", "text/css; charset=utf-8"]],
  ["/search-ui.js", ["search-ui.js", "text/javascript; charset=utf-8"]],
  ["/tax-leopard.png", ["tax-leopard.png", "image/png"]],
]);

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

type SearchRequest = {
  window: SearchWindow;
  sourceIds?: unknown;
  keywords?: unknown;
};

async function readSearchRequest(
  request: IncomingMessage,
): Promise<SearchRequest> {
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
    return {
      window: searchWindow(body.start, body.end, defaultSearchProfile.timeZone),
      sourceIds: body.sourceIds,
      keywords: body.keywords,
    };
  } catch {
    throw new RequestError(
      400,
      "請提供 JSON 格式的 start 和 end，日期須為有效的 YYYY-MM-DD 且起日不得晚於訖日。",
    );
  }
}

const knownKeywords = new Set(
  uniqueMediaKeywords().map(({ keyword }) => keyword),
);

export function createSearchServer(
  directory: string,
  sources?: readonly SourceDefinition[],
  { outputDirectory = "output" }: { outputDirectory?: string } = {},
) {
  mkdirSync(directory, { recursive: true });
  const catalog = sources ?? [
    ...defaultSearchProfile.sources,
    ...defaultMediaSearchProfile.sources,
  ];
  const enabled = sources ?? enabledSources(catalog);
  const enabledIds = new Set(enabled.map(({ id }) => id));
  const legacySources =
    sources ??
    enabled.filter(({ publisher }) => publisher.kind === "government");
  const runs = openSearchRuns(directory, {
    sources: enabled,
    recoverInterrupted: true,
    logProgress: console.log,
  });
  const history = searchHistory(outputDirectory, runs);
  let active: { id: string; completion: Promise<unknown> } | undefined;

  function selectedSources(ids: unknown) {
    if (ids === undefined) {
      if (!legacySources.length) {
        throw new RequestError(503, "目前沒有啟用的官方搜尋來源。");
      }
      return legacySources;
    }
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some((id) => typeof id !== "string")
    ) {
      throw new RequestError(400, "請選擇至少一個搜尋來源。");
    }
    for (const id of ids) {
      if (!catalog.some((source) => source.id === id)) {
        throw new RequestError(400, `未知的搜尋來源：${id}。`);
      }
      if (!enabledIds.has(id)) {
        throw new RequestError(400, `搜尋來源 ${id} 已停用。`);
      }
    }
    return enabled.filter(({ id }) => ids.includes(id));
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const path = request.url?.split("?")[0];
    if (request.method === "GET" && path) {
      const asset = assets.get(path);
      if (asset) {
        const [file, contentType] = asset;
        const content = readFileSync(new URL(`./web/${file}`, import.meta.url));
        response.writeHead(200, {
          "Content-Type": contentType,
        });
        return response.end(content);
      }
    }
    if (request.method === "GET" && path === "/search-options") {
      return sendJson(response, 200, {
        sources: catalog.map(({ id, publisher, section }) => ({
          id,
          name: publisher.name,
          kind: publisher.kind,
          section,
          enabled: enabledIds.has(id),
        })),
        topics: mediaSearchTopics,
        timeZone: defaultSearchProfile.timeZone,
      });
    }
    if (request.method === "GET" && path === "/healthz") {
      return sendJson(response, 200, { status: "ok" });
    }
    if (request.method === "GET" && path === "/search-runs") {
      return sendJson(response, 200, history.listRuns());
    }
    if (request.method === "POST" && path === "/search-runs") {
      const { window, sourceIds, keywords } = await readSearchRequest(request);
      if (active) {
        response.setHeader("Location", `/search-runs/${active.id}`);
        return sendJson(response, 409, {
          error: "已有搜尋執行中，請稍後重試。",
          activeRunId: active.id,
        });
      }
      const selected = selectedSources(sourceIds);
      let mediaTopics;
      if (
        sourceIds !== undefined &&
        selected.some(({ publisher }) => publisher.kind === "media")
      ) {
        if (!Array.isArray(keywords) || !keywords.length) {
          throw new RequestError(400, "選擇媒體來源時，請勾選至少一個關鍵字。");
        }
        if (keywords.some((keyword) => !knownKeywords.has(keyword))) {
          throw new RequestError(400, "搜尋關鍵字須來自媒體搜尋設定。");
        }
        mediaTopics = mediaSearchTopics.map((topic) => ({
          ...topic,
          keywords: topic.keywords.filter((keyword) =>
            keywords.includes(keyword),
          ),
        }));
      }
      if (selected.some(({ id }) => id === "chinatimes-news")) {
        try {
          validateChinaTimesWindow(window);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          throw new RequestError(400, error.message);
        }
      }
      const { runId, completion } = runs.submit(window, {
        sourceIds: selected.map(({ id }) => id),
        mediaTopics,
      });
      active = {
        id: runId,
        completion: completion
          .catch((error) => {
            console.error("Search failed", runId, error);
          })
          .finally(() => {
            active = undefined;
          }),
      };
      response.setHeader("Location", `/search-runs/${runId}`);
      return sendJson(response, 202, runs.getRun(runId));
    }

    const match = path?.match(
      new RegExp(
        `^/search-runs/(${runIdPattern})(?:/(search-report\\.md|search-results\\.json|results))?$`,
      ),
    );
    if (request.method === "GET" && match) {
      const [, id, file] = match;
      const found = history.getRun(id);
      if (!found) throw new RequestError(404, "找不到這次搜尋。");
      const { run, artifacts, isService } = found;
      const report =
        artifacts && "report" in artifacts ? artifacts.report : undefined;
      if (!file)
        return sendJson(response, 200, {
          ...run,
          downloads: {
            markdown: report !== undefined,
            json: artifacts !== undefined,
          },
          active: isService && active?.id === id,
        });
      if (file === "results") {
        const hits = runs.getPublicationHits(id);
        if (artifacts || hits.length)
          return sendJson(
            response,
            200,
            resultView(artifacts?.json, hits, run.sources),
          );
      }
      if (!artifacts) {
        throw new RequestError(
          run.status === "running" && isService ? 409 : 404,
          "這次搜尋沒有可用的輸出。",
        );
      }
      const markdown = file === "search-report.md";
      if (markdown && report === undefined) {
        throw new RequestError(404, "這次搜尋沒有 Markdown 報告。");
      }
      response.writeHead(200, {
        "Content-Type": markdown
          ? "text/markdown; charset=utf-8"
          : "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file}"`,
      });
      return response.end(markdown ? report : artifacts.json);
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
    if (active) void active.completion.finally(() => runs.close());
    else runs.close();
  });
  return server;
}
