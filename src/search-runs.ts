import type { MediaSearchTopic } from "./media-search-settings.ts";
import { join } from "node:path";
import { buildReport, buildResults, type CompletedSource } from "./report.ts";
import { prepareSearchRequest, selectSearchSources } from "./search-request.ts";
import { defaultSearchProfile } from "./search-catalog.ts";
import {
  type RunSource,
  type SearchEvidence,
  type SearchProgress,
  type SearchTool,
  type SourceDefinition,
  type ToolOutcome,
} from "./tools/search-tool.ts";
import type { SearchWindow } from "./search.ts";
import { cliLeaseRenewalInterval, openSearchStore } from "./storage.ts";
import { publicationSourceId } from "./publication-sources.ts";
import { newsEventBatch, type NewsEmbeddings } from "./news-events.ts";

type SourceProgressContext = {
  source: RunSource;
  position: number;
  total: number;
};

function interruptedSearch(
  evidence: SearchEvidence[],
  pending = false,
): ToolOutcome {
  const last = evidence.at(-1);
  const page = last && "requested" in last ? last.requested + 1 : undefined;
  return {
    status: "partial",
    stopReason: "interrupted",
    evidence: [
      ...evidence,
      {
        items: [],
        followUps: [
          {
            page,
            reason: "interrupted",
            detail: pending
              ? "服務停止時尚未開始搜尋此來源；請重新提交原時間窗。"
              : "搜尋在服務停止時尚未完成；請重新提交原時間窗。",
          },
        ],
      },
    ],
  };
}

export function openSearchRuns(
  directory: string,
  {
    sources = defaultSearchProfile.sources,
    recoverInterrupted = false,
    origin = "service",
    logProgress,
    embeddings,
  }: {
    sources?: readonly SourceDefinition[];
    recoverInterrupted?: boolean;
    origin?: "cli" | "service";
    logProgress?: SearchProgress;
    embeddings?: NewsEmbeddings;
  } = {},
) {
  const store = openSearchStore(join(directory, "search.sqlite"));

  function finish(
    id: string,
    window: SearchWindow,
    completed: CompletedSource[],
    exportDirectory?: string,
  ) {
    const status = completed.every(
      ({ outcome }) => outcome.status === "complete",
    )
      ? "complete"
      : "partial";
    const stopReason =
      completed.length === 1
        ? completed[0].outcome.stopReason
        : completed.some(({ outcome }) => outcome.stopReason === "interrupted")
          ? "interrupted"
          : null;
    const results = buildResults(id, window, status, stopReason, completed);
    store.finalize(
      id,
      status,
      stopReason,
      {
        report: buildReport(results, completed),
        json: JSON.stringify(results, null, 2) + "\n",
      },
      results.sources,
      results.items.map((item) => ({
        ...item,
        sourceId: publicationSourceId(item.source) ?? "",
        isGovernment: item.publisher?.kind === "government",
      })),
      exportDirectory,
    );
    return results;
  }

  function recover() {
    for (const run of store.runningRuns()) {
      const { runId, window } = run;
      const completed = run.sources.map((entry): CompletedSource => {
        const { status, stopReason, lastPage: _, ...source } = entry;
        const evidence = store.readEvidence(runId, source.id);
        const outcome =
          (status === "complete" || status === "partial") && stopReason
            ? { status, stopReason, evidence }
            : interruptedSearch(evidence, status === "pending");
        return { source, outcome };
      });
      if (!completed.length) {
        // Older runs recorded only a source URL and had no per-source state.
        const url = String(run.sourceUrl);
        const source = {
          id: "legacy",
          name: url,
          url,
          publisher: null,
        };
        completed.push({
          source,
          outcome: interruptedSearch(store.readEvidence(runId)),
        });
      }
      finish(runId, window, completed);
    }
  }

  try {
    if (recoverInterrupted) recover();
  } catch (error) {
    store.close();
    throw error;
  }

  function describeSource(
    definition: SourceDefinition,
    mediaTopics?: readonly MediaSearchTopic[],
  ): {
    source: RunSource;
    tool: SearchTool;
  } {
    const tool = definition.createTool(
      definition.publisher.kind === "media" ? mediaTopics : undefined,
    );
    return {
      source: {
        ...tool.target,
        id: definition.id,
        publisher: definition.publisher,
        section: definition.section,
      },
      tool,
    };
  }

  function submitPrepared(
    {
      window,
      sources: selected,
      mediaTopics,
    }: ReturnType<typeof prepareSearchRequest>,
    {
      exportDirectory,
      onProgress,
    }: {
      exportDirectory?: string;
      onProgress?: (message: string, context?: SourceProgressContext) => void;
    } = {},
  ) {
    const plan = selected.map((definition) =>
      describeSource(definition, mediaTopics),
    );
    const runId = store.createRun(
      window,
      plan.map(({ source }) => source),
      origin,
    );
    const log =
      logProgress || onProgress
        ? (message: string, context?: SourceProgressContext) => {
            if (logProgress) {
              const prefix = context
                ? `[${context.position}/${context.total} ${context.source.id}] `
                : "";
              logProgress(`[搜尋 ${runId}] ${prefix}${message}`);
            }
            onProgress?.(message, context);
          }
        : undefined;

    async function execute() {
      try {
        log?.(
          `開始搜尋 ${window.start} 至 ${window.end}，共 ${plan.length} 個來源。`,
        );
        log?.("搜尋中…");
        const completed: CompletedSource[] = [];
        for (const [index, { source, tool }] of plan.entries()) {
          const context = { source, position: index + 1, total: plan.length };
          const progress = log
            ? (message: string) => log(message, context)
            : undefined;
          store.saveSourceProgress(runId, source.id, "running");
          progress?.(`開始搜尋 ${source.name}。`);
          const evidence: SearchEvidence[] = [];
          const outcome = await tool.search(
            window,
            (record) => {
              store.recordEvidence(
                runId,
                source.id,
                evidence.length + 1,
                record,
              );
              evidence.push(record);
            },
            progress,
          );
          store.saveSourceProgress(
            runId,
            source.id,
            outcome.status,
            outcome.stopReason,
          );
          completed.push({ source, outcome: { ...outcome, evidence } });
          progress?.(
            outcome.status === "complete"
              ? "搜尋來源完成。"
              : "搜尋來源部分完成。",
          );
        }
        const result = finish(runId, window, completed, exportDirectory);
        log?.(
          `搜尋已結束，共${result.items.length} 筆結果，${result.followUps.length} 項待補查。`,
        );
        return result;
      } catch (error) {
        try {
          store.failRun(runId);
        } catch (storageError) {
          throw new AggregateError(
            [error, storageError],
            "無法執行搜尋並記錄失敗狀態。",
          );
        } finally {
          log?.("搜尋已結束（失敗）。");
        }
        throw error;
      }
    }

    const heartbeat =
      origin === "cli"
        ? setInterval(() => {
            try {
              store.renewCliLease(runId);
            } catch (error) {
              logProgress?.(
                `[搜尋 ${runId}] 無法更新執行租約。${String(error)}`,
              );
            }
          }, cliLeaseRenewalInterval).unref()
        : undefined;
    return {
      runId,
      completion: execute().finally(() => clearInterval(heartbeat)),
    };
  }

  return {
    submit(
      window: SearchWindow,
      {
        sourceIds,
        exportDirectory,
        mediaTopics,
      }: {
        sourceIds?: readonly string[];
        exportDirectory?: string;
        mediaTopics?: readonly MediaSearchTopic[];
      } = {},
    ) {
      const selection = selectSearchSources(
        sources,
        sources,
        sources,
        sourceIds,
      );
      if (selection.kind !== "selected") {
        throw new Error(
          `來源須為 ${sources.map(({ id }) => id).join(" 或 ")}。`,
        );
      }
      const prepared = prepareSearchRequest(window, selection.sources);
      return submitPrepared({ ...prepared, mediaTopics }, { exportDirectory });
    },
    submitPrepared,
    newsFilter: store.newsFilter,
    listRuns: store.listRuns,
    getRun: store.getRun,
    getArtifacts: store.getArtifacts,
    getPublicationHits: store.getPublicationHits,
    getSearchEventResult: store.getSearchEventResult,
    saveSearchEventResult: store.saveSearchEventResult,
    getNewsEmbedding: store.getNewsEmbedding,
    saveNewsEmbedding: store.saveNewsEmbedding,
    clusterNewsBatch: embeddings && newsEventBatch(store, embeddings),
    close: store.close,
  };
}
