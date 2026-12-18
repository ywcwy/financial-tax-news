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
import { mediaSearchTopics } from "./media-search-settings.ts";
import { prepareSearchRequest, selectSearchSources } from "./search-request.ts";
import { enabledSources } from "./source-switches.ts";
import {
  defaultEventThreshold,
  NewsEmbeddingError,
  type NewsBatchArticle,
  type NewsEmbeddings,
} from "./news-events.ts";
import {
  EventRevisionError,
  eventRevisionPlan,
} from "./event-clustering-revisions.ts";

import { publicationKey } from "./publications.ts";
import { publicationSourceId } from "./publication-sources.ts";
import {
  newsFilter,
  publisherArticleReader,
  type FilterArticleReader,
  type NewsClassifier,
} from "./news-filter.ts";
import {
  filterArticleId,
  type ExclusionRuleEdit,
  type ManualFilterDecision,
} from "./news-filter-store.ts";
import { newsFilterRules, type NewsFilterRules } from "./news-filter-rules.ts";
import {
  matchingExclusionTag,
  newExclusionTag,
} from "./exclusion-tag-suggestion.ts";
import { GeminiHttpError } from "./gemini-requests.ts";
import {
  classificationProblemLabel,
  NewsClassifierRequestError,
} from "./news-filter-errors.ts";
import {
  EvaluationError,
  evaluationRequest,
  openEvaluationBatches,
} from "./evaluation-batches.ts";
import { finalizeEvaluation } from "./evaluation-finalization.ts";

function articleIdentity(item: ReturnType<typeof resultView>["items"][number]) {
  return {
    sourceId: publicationSourceId(item.source) ?? item.source?.id ?? "legacy",
    articleKey: publicationKey(item.url) ?? item.url,
  };
}

function filterSnapshotItems(
  json: string | undefined,
  sources: Parameters<typeof resultView>[2],
) {
  const items = resultView(json, [], sources).items;
  const articles = new Map(
    items.map((item) => {
      const article = { ...item, ...articleIdentity(item) };
      return [filterArticleId(article), article];
    }),
  );
  return [...articles.values()];
}

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/search-ui.css", ["search-ui.css", "text/css; charset=utf-8"]],
  ["/search-ui.js", ["search-ui.js", "text/javascript; charset=utf-8"]],
  ["/evaluation", ["evaluation.html", "text/html; charset=utf-8"]],
  ["/evaluation.css", ["evaluation.css", "text/css; charset=utf-8"]],
  ["/evaluation.js", ["evaluation.js", "text/javascript; charset=utf-8"]],
  ["/tax-leopard.png", ["tax-leopard.png", "image/png"]],
]);
const maxProgressMessages = 200;
const evaluationBatchPath = new RegExp(
  `^/evaluation-batches/(${runIdPattern})(?:/articles/(${runIdPattern}))?$`,
);
const evaluationFinalizePath = new RegExp(
  `^/evaluation-batches/(${runIdPattern})/finalize$`,
);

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
  threshold?: unknown;
};

async function readJsonBody(
  request: IncomingMessage,
  invalidJsonMessage = "請提供有效的 JSON。",
  maxBytes = 4096,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      request.resume();
      throw new RequestError(413, "請求內容過大。");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, invalidJsonMessage);
  }
}

async function readSearchRequest(
  request: IncomingMessage,
): Promise<SearchRequest> {
  const invalidDates =
    "請提供 JSON 格式的 start 和 end，日期須為有效的 YYYY-MM-DD 且起日不得晚於訖日。";
  const json = await readJsonBody(request, invalidDates);
  try {
    const body = json as Record<string, unknown> | null;
    if (typeof body?.start !== "string" || typeof body?.end !== "string") {
      throw new Error();
    }
    return {
      window: searchWindow(body.start, body.end, defaultSearchProfile.timeZone),
      sourceIds: body.sourceIds,
      keywords: body.keywords,
      threshold: body.threshold,
    };
  } catch {
    throw new RequestError(400, invalidDates);
  }
}

function filterOverrideTarget(json: Record<string, unknown> | null) {
  const { sourceId, articleKey, filterRunId } = json ?? {};
  if (
    typeof sourceId !== "string" ||
    !sourceId ||
    typeof articleKey !== "string" ||
    !articleKey ||
    typeof filterRunId !== "string" ||
    !filterRunId
  ) {
    throw new RequestError(400, "請提供文章及篩選執行。");
  }
  return { sourceId, articleKey, filterRunId };
}

function readFilterOverride(
  json: Record<string, unknown> | null,
  rules: NewsFilterRules,
): { decision: ManualFilterDecision; edit?: ExclusionRuleEdit } {
  const target = filterOverrideTarget(json);
  const { outcome, reason, tags } = json ?? {};
  if (
    (outcome !== "keep" && outcome !== "exclude") ||
    typeof reason !== "string" ||
    !reason.trim()
  ) {
    throw new RequestError(400, "請提供文章、篩選執行、人工判定及理由。");
  }
  const newTag = newExclusionTag(json?.newTag);
  if (
    json?.newTag !== undefined &&
    (!newTag ||
      outcome !== "exclude" ||
      matchingExclusionTag(Object.keys(rules.tags), newTag.name))
  ) {
    throw new RequestError(400, "請提供新的排除標籤名稱及說明。");
  }
  if (
    !Array.isArray(tags) ||
    !tags.every(
      (tag): tag is string =>
        typeof tag === "string" && Object.hasOwn(rules.tags, tag),
    ) ||
    (outcome === "exclude") !== (tags.length > 0 || !!newTag)
  ) {
    throw new RequestError(
      400,
      "明確排除須選擇至少一個排除標籤。保留請清空標籤。",
    );
  }
  const revisedTag = newExclusionTag(json?.reviseTag);
  if (
    (json?.reviseTag !== undefined &&
      (!revisedTag ||
        outcome !== "exclude" ||
        !tags.includes(revisedTag.name))) ||
    (json?.publishNewTag !== undefined &&
      (typeof json.publishNewTag !== "boolean" ||
        (json.publishNewTag && (!newTag || revisedTag))))
  ) {
    throw new RequestError(400, "請先選擇要更新的排除標籤，再確認修改規則。");
  }
  const edit = json?.publishNewTag ? newTag : revisedTag;
  return {
    decision: {
      ...target,
      outcome,
      reason: reason.trim(),
      tags: [...new Set([...tags, ...(newTag ? [newTag.name] : [])])],
      newTag,
    },
    edit: edit && { ...edit, enabled: true },
  };
}

function checkExclusionRulesRevision(requested: unknown, current: number) {
  if (requested !== current)
    throw new RequestError(
      409,
      "排除標籤已變更。請重新開啟人工改判或規則管理後再試。",
    );
}

export function createSearchServer(
  directory: string,
  sources?: readonly SourceDefinition[],
  {
    outputDirectory = "output",
    embeddings,
    newsClassifier,
    readFilterArticle,
    filterRules = newsFilterRules,
    filterTimeoutMs,
  }: {
    outputDirectory?: string;
    embeddings?: NewsEmbeddings;
    newsClassifier?: NewsClassifier;
    readFilterArticle?: FilterArticleReader;
    filterRules?: NewsFilterRules;
    filterTimeoutMs?: number;
  } = {},
) {
  mkdirSync(directory, { recursive: true });
  const catalog = sources ?? [
    ...defaultSearchProfile.sources,
    ...defaultMediaSearchProfile.sources,
  ];
  const enabled = sources ?? enabledSources(catalog);
  const enabledIds = new Set(enabled.map(({ id }) => id));
  const sourceOptions = catalog.map(({ id, publisher, section }) => ({
    id,
    name: publisher.name,
    kind: publisher.kind,
    section,
    label: [publisher.name, section].filter(Boolean).join(" · "),
    enabled: enabledIds.has(id),
  }));
  const sourceLabels = new Map(
    sourceOptions.map(({ id, label }) => [id, label]),
  );
  const legacySources =
    sources ??
    enabled.filter(({ publisher }) => publisher.kind === "government");
  const runs = openSearchRuns(directory, {
    recoverInterrupted: true,
    logProgress: console.log,
    embeddings,
  });
  const history = searchHistory(outputDirectory, runs);
  runs.newsFilter.recoverInterrupted();
  const defaultBodyReader = publisherArticleReader();
  const bodyReaders = new Map(
    catalog.map((source) => [source.id, source.createArticleBodyReader?.()]),
  );
  const filter = newsFilter(
    runs.newsFilter,
    filterRules,
    newsClassifier,
    readFilterArticle ??
      ((url, title, signal, sourceUrl, sourceId) => {
        const read = bodyReaders.get(sourceId);
        return read
          ? read(url, title, signal)
          : defaultBodyReader(url, title, signal, sourceUrl, sourceId);
      }),
    filterTimeoutMs,
  );
  let active: { id: string; completion: Promise<unknown> } | undefined;
  let latestLog: { runId: string; messages: string[] } | undefined;
  const pendingBatches = new Set<Promise<unknown>>();
  const latestRunBatch = new Map<string, symbol>();
  let evaluationBatches: ReturnType<typeof openEvaluationBatches> | undefined;
  const batches = () =>
    (evaluationBatches ??= openEvaluationBatches(outputDirectory));
  const finalizations = new Map<
    string,
    ReturnType<typeof finalizeEvaluation>
  >();

  function finalizeBatch(id: string) {
    const active = finalizations.get(id);
    if (active) return active;
    const store = batches();
    let descriptions: Map<string, string | undefined> | undefined;
    const task = finalizeEvaluation(
      store,
      runs,
      id,
      catalog,
      embeddings,
      (article) => {
        if (!descriptions) {
          const source = history.getRun(store.get(id).searchRunId);
          descriptions = new Map(
            source
              ? filterSnapshotItems(
                  source.artifacts?.json,
                  source.run.sources,
                ).map((item) => [filterArticleId(item), item.description])
              : [],
          );
        }
        return descriptions.get(filterArticleId(article));
      },
    ).finally(() => finalizations.delete(id));
    finalizations.set(id, task);
    return task;
  }

  async function createEvaluation(request: IncomingMessage) {
    const {
      searchRunId,
      filterRunId,
      purpose,
      adjustmentBatchId,
      start,
      end,
      sourceIds,
    } = evaluationRequest(await readJsonBody(request));
    const found = history.getRun(searchRunId);
    if (!found) throw new RequestError(404, "找不到這次搜尋。");
    const { run, artifacts } = found;
    const kept = runs.newsFilter.completedKeeps(searchRunId, filterRunId);
    if (!artifacts || !kept) {
      throw new RequestError(409, "請選擇最新且已完成的新聞篩選。");
    }
    const selected = run.sources.filter(({ id }) => sourceIds.includes(id));
    if (
      start < run.window.start ||
      end > run.window.end ||
      selected.length !== sourceIds.length
    ) {
      throw new RequestError(400, "日期和來源須在所選搜尋的範圍內。");
    }
    const selectedIds = new Set(
      selected.map((source) => publicationSourceId(source) ?? source.id),
    );
    const candidates = filterSnapshotItems(artifacts.json, run.sources)
      .filter(
        (item) =>
          kept.has(filterArticleId(item)) &&
          selectedIds.has(item.sourceId) &&
          item.publicationDate >= start &&
          item.publicationDate <= end,
      )
      .map(
        ({
          sourceId,
          articleKey,
          title,
          url,
          publicationDate,
          description,
        }) => ({
          sourceId,
          articleKey,
          title,
          url,
          publicationDate,
          description,
        }),
      );
    if (!candidates.length) {
      throw new RequestError(409, "指定日期和來源沒有保留的文章。");
    }
    return batches().create(
      {
        searchRunId,
        filterRunId,
        purpose,
        adjustmentBatchId,
        window: { start, end, timeZone: run.window.timeZone },
        sources: selected.map(({ id, name, section }) => ({
          id,
          name: [name, section].filter(Boolean).join(" · "),
        })),
      },
      candidates,
    );
  }

  async function sendEventBatch(
    request: IncomingMessage,
    response: ServerResponse,
    window: SearchWindow,
    selected: readonly SourceDefinition[],
    threshold: number,
    runBatch?: { runId: string; articles: NewsBatchArticle[] },
  ) {
    if (!runs.clusterNewsBatch) {
      throw new RequestError(503, "尚未設定新聞事件分群的 Gemini API 金鑰。");
    }
    const runId = runBatch?.runId;
    const generation = Symbol();
    if (runId) latestRunBatch.set(runId, generation);
    const controller = new AbortController();
    const { signal } = controller;
    const cancelOnDisconnect = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", cancelOnDisconnect);
    const streaming = request.headers.accept?.includes("application/x-ndjson");
    const write = (record: unknown) => {
      if (!response.destroyed) response.write(JSON.stringify(record) + "\n");
    };
    if (streaming) {
      response.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      });
      response.flushHeaders();
    }

    const batch = runs.clusterNewsBatch(window, selected, threshold, {
      articles: runBatch?.articles,
      signal,
      onProgress: streaming
        ? (message) => write({ type: "progress", message })
        : undefined,
      onUsage: streaming
        ? (modelUsage) => write({ type: "usage", modelUsage })
        : undefined,
    });
    pendingBatches.add(batch);
    try {
      const result = await batch;
      if (signal.aborted || response.destroyed) return;
      if (runId && latestRunBatch.get(runId) === generation) {
        runs.eventClustering.saveAi(runId, result);
      }
      if (!streaming) return sendJson(response, 200, result);
      write({ type: "result", result });
      response.end();
    } catch (error) {
      if (signal.aborted || response.destroyed) return;
      const embeddingError = error instanceof NewsEmbeddingError;
      if (!streaming && !embeddingError) throw error;
      console.error(error);
      const message = embeddingError
        ? "無法取得有效的新聞向量，請稍後重試。"
        : "服務處理分群時發生錯誤。";
      if (!streaming) throw new RequestError(502, message);
      write({ type: "error", message });
      response.end();
    } finally {
      response.removeListener("close", cancelOnDisconnect);
      pendingBatches.delete(batch);
      if (runId && latestRunBatch.get(runId) === generation) {
        latestRunBatch.delete(runId);
      }
    }
  }

  function eventCandidates(
    found: NonNullable<ReturnType<typeof history.getRun>>,
  ) {
    const { run, artifacts } = found;
    const latestFilter = runs.newsFilter.latest(run.runId);
    if (latestFilter && latestFilter.status !== "complete") return null;
    let items: ReturnType<typeof filterSnapshotItems>;
    if (latestFilter) {
      const kept = new Set(
        runs.newsFilter
          .decisions(run.runId)
          .filter(({ effectiveOutcome }) => effectiveOutcome === "keep")
          .map(filterArticleId),
      );
      items = filterSnapshotItems(artifacts?.json, run.sources).filter((item) =>
        kept.has(filterArticleId(item)),
      );
    } else {
      const hits = runs.getPublicationHits(run.runId, true);
      if (!artifacts && !hits.length) {
        throw new RequestError(
          run.status === "running" ? 409 : 404,
          "這次搜尋沒有可用的輸出。",
        );
      }
      const articles = resultView(
        artifacts?.json,
        hits,
        run.sources,
        true,
      ).items;
      items = articles
        .filter(
          ({ publisher, contentTags }) =>
            publisher?.kind !== "government" || contentTags.length > 0,
        )
        .map((item) => ({ ...item, ...articleIdentity(item) }));
    }
    return items.map(
      ({
        source,
        sourceId,
        articleKey,
        title,
        url,
        publicationDate,
        description,
        keywords,
        contentTags,
      }) => ({
        sourceId,
        articleKey,
        sourceName: source?.name,
        title,
        url,
        publicationDate,
        description,
        keywords,
        contentTags,
      }),
    );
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
        sources: sourceOptions,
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
    if (path === "/evaluation-batches") {
      if (request.method === "GET") {
        return sendJson(response, 200, batches().list());
      }
      if (request.method === "POST") {
        return sendJson(response, 201, await createEvaluation(request));
      }
    }
    const finalizeMatch = path?.match(evaluationFinalizePath);
    if (request.method === "POST" && finalizeMatch) {
      return sendJson(response, 200, await finalizeBatch(finalizeMatch[1]));
    }
    const evaluationMatch = path?.match(evaluationBatchPath);
    if (evaluationMatch) {
      const [, id, articleId] = evaluationMatch;
      if (request.method === "GET" && !articleId) {
        return sendJson(response, 200, batches().get(id));
      }
      if (request.method === "POST" && articleId) {
        const body = await readJsonBody(request);
        if (finalizations.has(id)) {
          throw new RequestError(409, "評估批次正在定版，請稍候。");
        }
        return sendJson(response, 200, batches().annotate(id, articleId, body));
      }
    }
    if (request.method === "POST" && path === "/news-events") {
      const {
        window,
        sourceIds,
        threshold = defaultEventThreshold,
      } = await readSearchRequest(request);
      const selection = selectSearchSources(catalog, catalog, [], sourceIds);
      if (selection.kind !== "selected") {
        throw new RequestError(
          400,
          "請提供至少一個已登錄的搜尋來源 sourceIds。",
        );
      }
      if (
        typeof threshold !== "number" ||
        !Number.isFinite(threshold) ||
        threshold < 0 ||
        threshold > 2
      ) {
        throw new RequestError(400, "threshold 須為 0 到 2 的數字。");
      }
      return sendEventBatch(
        request,
        response,
        window,
        selection.sources,
        threshold,
      );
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
      const selection = selectSearchSources(
        catalog,
        enabled,
        legacySources,
        sourceIds,
      );
      if (selection.kind === "no_defaults") {
        throw new RequestError(503, "目前沒有啟用的官方搜尋來源。");
      }
      if (selection.kind === "invalid_selection") {
        throw new RequestError(400, "請選擇至少一個搜尋來源。");
      }
      if (selection.kind === "unavailable") {
        const { id, kind } = selection.unavailable[0];
        throw new RequestError(
          400,
          kind === "unknown"
            ? `未知的搜尋來源：${id}。`
            : `搜尋來源 ${id} 已停用。`,
        );
      }
      let prepared;
      try {
        prepared = prepareSearchRequest(
          window,
          selection.sources,
          sourceIds === undefined ? undefined : { keywords },
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new RequestError(400, error.message);
      }
      const messages: string[] = [];
      const { runId, completion } = runs.submitPrepared(prepared, {
        onProgress(message, context) {
          if (context) {
            const { source, position, total } = context;
            const label = sourceLabels.get(source.id) ?? source.name;
            messages.push(`[${position}/${total} ${label}] ${message}`);
          } else {
            messages.push(message);
          }
          if (messages.length > maxProgressMessages) messages.shift();
        },
      });
      latestLog = { runId, messages };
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

    const filterMatch = path?.match(
      new RegExp(
        `^/search-runs/(${runIdPattern})/news-filter(?:/(start|resume|rerun|stop|override|suggest-exclusion-tag|exclusion-rules))?$`,
      ),
    );
    if (filterMatch) {
      const [, id, action] = filterMatch;
      const found = history.getRun(id);
      if (!found) throw new RequestError(404, "找不到這次搜尋。");
      if (request.method === "GET" && !action) {
        return sendJson(response, 200, filter.view(id));
      }
      if (request.method === "POST" && action === "override") {
        const json = (await readJsonBody(request)) as Record<
          string,
          unknown
        > | null;
        const settings = runs.newsFilter.ruleSettings(filterRules);
        if (
          json?.rulesRevision !== undefined ||
          json?.reviseTag ||
          json?.publishNewTag
        )
          checkExclusionRulesRevision(json?.rulesRevision, settings.revision);
        const { decision, edit } = readFilterOverride(json, settings.rules);
        if (
          json?.publishNewTag &&
          edit &&
          matchingExclusionTag(
            settings.edits.map(({ name }) => name),
            edit.name,
          )
        )
          throw new RequestError(
            409,
            "已有同名的自訂標籤。請在「管理共用排除標籤」查看或重新啟用。",
          );
        const manualDecidedAt = json?.manualDecidedAt;
        if (
          manualDecidedAt !== undefined &&
          manualDecidedAt !== null &&
          typeof manualDecidedAt !== "string"
        )
          throw new RequestError(400, "人工改判紀錄格式有誤。");
        const result = runs.newsFilter.saveOverride(
          id,
          decision,
          filterRules,
          settings.revision,
          edit,
          manualDecidedAt,
        );
        if (result === "rules_changed")
          checkExclusionRulesRevision(
            settings.revision,
            runs.newsFilter.ruleSettings(filterRules).revision,
          );
        if (result !== "saved") {
          throw new RequestError(
            409,
            "目前的 AI 判定已變更，請重新載入新聞篩選結果。",
          );
        }
        return sendJson(response, 200, filter.view(id));
      }
      if (request.method === "POST" && action === "exclusion-rules") {
        const json = (await readJsonBody(request)) as Record<
          string,
          unknown
        > | null;
        const settings = runs.newsFilter.ruleSettings(filterRules);
        checkExclusionRulesRevision(json?.rulesRevision, settings.revision);
        const tag = newExclusionTag(json);
        const previous = settings.edits.find(({ name }) => name === tag?.name);
        if (
          !tag ||
          !previous ||
          typeof json?.enabled !== "boolean" ||
          (!previous.custom && !json.enabled)
        )
          throw new RequestError(400, "請選擇有效的排除標籤及適用說明。");
        if (
          !runs.newsFilter.updateRule(
            filterRules,
            { ...tag, enabled: json.enabled },
            settings.revision,
          )
        )
          checkExclusionRulesRevision(
            settings.revision,
            runs.newsFilter.ruleSettings(filterRules).revision,
          );
        return sendJson(response, 200, filter.view(id));
      }
      if (request.method === "POST" && action === "suggest-exclusion-tag") {
        if (!newsClassifier?.suggestExclusionTag)
          throw new RequestError(503, "目前無法使用 AI 推薦排除標籤。");
        const json = (await readJsonBody(request)) as Record<
          string,
          unknown
        > | null;
        const settings = runs.newsFilter.ruleSettings(filterRules);
        if (json?.rulesRevision !== undefined)
          checkExclusionRulesRevision(json.rulesRevision, settings.revision);
        const target = filterOverrideTarget(json);
        const articleId = filterArticleId(target);
        const decision = runs.newsFilter
          .decisions(id)
          .find(
            (item) =>
              item.filterRunId === target.filterRunId &&
              filterArticleId(item) === articleId,
          );
        const article = filterSnapshotItems(
          found.artifacts?.json,
          found.run.sources,
        ).find((item) => filterArticleId(item) === articleId);
        if (!decision || !article)
          throw new RequestError(
            409,
            "目前的 AI 判定已變更，請重新載入新聞篩選結果。",
          );
        const manualReason =
          typeof json?.reason === "string" ? json.reason.trim() : undefined;
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        try {
          const suggestion = await filter.suggestExclusionTag(
            {
              title: article.title,
              summary: article.description?.trim(),
              aiReason: decision.reason,
              manualReason,
            },
            settings.rules,
            controller.signal,
          );
          if (!controller.signal.aborted) {
            checkExclusionRulesRevision(
              settings.revision,
              runs.newsFilter.ruleSettings(filterRules).revision,
            );
            return sendJson(response, 200, suggestion);
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof GeminiHttpError) {
            throw new RequestError(
              error.status === 429 ? 429 : 502,
              classificationProblemLabel({
                kind: "http",
                httpStatus: error.status,
              }) + "。請稍後再試。",
            );
          }
          if (error instanceof NewsClassifierRequestError)
            throw new RequestError(502, error.message + "。請稍後再試。");
          throw error;
        }
        return;
      }
      if (request.method === "POST" && action === "stop") {
        if (!filter.stop(id))
          throw new RequestError(409, "目前沒有執行中的篩選。");
        return sendJson(response, 202, filter.view(id));
      }
      if (
        request.method === "POST" &&
        (action === "start" || action === "resume" || action === "rerun")
      ) {
        if (!newsClassifier)
          throw new RequestError(503, "尚未設定新聞篩選的 Gemini API 金鑰。");
        if (found.run.status === "running" || !found.artifacts) {
          throw new RequestError(409, "這次搜尋沒有可供篩選的已保存結果。");
        }
        const articles = filterSnapshotItems(
          found.artifacts.json,
          found.run.sources,
        ).map(({ sourceId, articleKey, title, description, url, source }) => ({
          sourceId,
          articleKey,
          title,
          summary: description?.trim() || undefined,
          url,
          sourceUrl: source?.url,
        }));
        if (!articles.length)
          throw new RequestError(409, "這次搜尋沒有可篩選的新聞。");
        if (!filter.start(id, action, articles)) {
          throw new RequestError(409, "目前的篩選狀態無法執行這項操作。");
        }
        return sendJson(response, 202, filter.view(id));
      }
    }

    const eventRevisionMatch = path?.match(
      new RegExp(
        `^/search-runs/(${runIdPattern})/news-events/revisions(/preview)?$`,
      ),
    );
    if (
      eventRevisionMatch &&
      (request.method === "GET" || request.method === "POST")
    ) {
      const [, id, preview] = eventRevisionMatch;
      const found = history.getRun(id);
      if (!found) throw new RequestError(404, "找不到這次搜尋。");
      if (request.method === "GET" && !preview) {
        return sendJson(
          response,
          200,
          runs.eventClustering.view(id, eventCandidates(found)),
        );
      }
      if (request.method === "POST") {
        const plan = eventRevisionPlan(
          await readJsonBody(request, undefined, 131_072),
        );
        const result = preview
          ? runs.eventClustering.preview(id, plan, eventCandidates(found))
          : runs.eventClustering.confirm(id, plan, () =>
              eventCandidates(found),
            );
        return sendJson(response, 200, result);
      }
    }
    const match = path?.match(
      new RegExp(
        `^/search-runs/(${runIdPattern})(?:/(search-report\\.md|search-results\\.json|results|news-events))?$`,
      ),
    );
    if (
      match?.[2] === "news-events" &&
      (request.method === "GET" || request.method === "POST")
    ) {
      const [, id] = match;
      const found = history.getRun(id);
      if (!found) throw new RequestError(404, "找不到這次搜尋。");
      if (request.method === "GET") {
        return sendJson(response, 200, runs.eventClustering.currentResult(id));
      }
      const { run } = found;
      const articles = eventCandidates(found);
      if (!articles) {
        throw new RequestError(409, "請先完成最新一輪新聞篩選，再產生事件群。");
      }
      if (!articles.length && !runs.newsFilter.latest(id)) {
        throw new RequestError(409, "這次搜尋沒有可分群的新聞。");
      }
      const sourceIds = new Set(articles.map(({ sourceId }) => sourceId));
      const selected = catalog.filter(({ id: sourceId }) =>
        sourceIds.has(sourceId),
      );
      return sendEventBatch(
        request,
        response,
        run.window,
        selected,
        defaultEventThreshold,
        { runId: id, articles },
      );
    }
    if (request.method === "GET" && match && match[2] !== "news-events") {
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
          progressLog: latestLog?.runId === id ? latestLog.messages : [],
        });
      if (file === "results") {
        const hits = runs.getPublicationHits(id);
        if (artifacts || hits.length) {
          const results = resultView(artifacts?.json, hits, run.sources);
          if (
            new URL(request.url!, "http://localhost").searchParams.has(
              "news-filter",
            )
          ) {
            return sendJson(response, 200, {
              ...results,
              filterItems: filterSnapshotItems(artifacts?.json, run.sources),
            });
          }
          return sendJson(response, 200, results);
        }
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
      if (
        error instanceof RequestError ||
        error instanceof EvaluationError ||
        error instanceof EventRevisionError
      ) {
        return sendJson(response, error.status, { error: error.message });
      }
      console.error(error);
      sendJson(response, 500, { error: "服務處理請求時發生錯誤。" });
    });
  });
  server.once("close", () => {
    void Promise.allSettled([
      active?.completion,
      ...pendingBatches,
      ...finalizations.values(),
      filter.close(),
    ]).then(() => {
      evaluationBatches?.close();
      runs.close();
    });
  });
  return server;
}
