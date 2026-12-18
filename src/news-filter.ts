import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "./abortable.ts";
import {
  defaultGeminiCooldownMs,
  GeminiHttpError,
  type GeminiSchedule,
} from "./gemini-requests.ts";
import {
  emptyModelUsage,
  recordModelRequest,
  recordTokenUsage,
  type ModelUsage,
} from "./model-usage.ts";
import {
  classificationProblemLabel,
  NewsClassifierRequestError,
  type ClassificationProblem,
} from "./news-filter-errors.ts";
import type { NewsFilterRules } from "./news-filter-rules.ts";
import {
  filterArticleId,
  type FilterArticleKey,
  type FilterDecision,
  type FilterRun,
  type newsFilterStore,
} from "./news-filter-store.ts";
import { articleBody } from "./tools/article-description.ts";
import { exclusionTagSuggestion } from "./exclusion-tag-suggestion.ts";

type Article = FilterArticleKey & {
  title: string;
  url: string;
  summary?: string;
  sourceUrl?: string;
};

export type NewsClassifier = ((
  input: { title: string; summary?: string; body?: string },
  rules: NewsFilterRules,
  signal: AbortSignal,
  onUsage: (metadata: unknown) => void,
) => Promise<unknown>) & {
  model?: string;
  inputTokenLimit?: number;
  schedule?: GeminiSchedule;
  suggestExclusionTag?: (
    input: {
      title: string;
      summary?: string;
      aiReason: string;
      manualReason?: string;
    },
    rules: NewsFilterRules,
    signal: AbortSignal,
  ) => Promise<unknown>;
};

export type FilterArticleReader = (
  url: string,
  title: string,
  signal: AbortSignal,
  sourceUrl: string | undefined,
  sourceId: string,
) => Promise<string | undefined>;

type Assessment = {
  outcome: "keep" | "exclude" | "need_article";
  reason: string;
  tags?: string[];
};

function assessment(value: unknown): value is Assessment {
  if (!value || typeof value !== "object") return false;
  const { outcome, reason, tags } = value as Partial<Assessment>;
  return (
    (outcome === "keep" ||
      outcome === "exclude" ||
      outcome === "need_article") &&
    typeof reason === "string" &&
    reason.trim().length > 0 &&
    (tags === undefined ||
      (Array.isArray(tags) && tags.every((tag) => typeof tag === "string")))
  );
}

class ClassificationFailure extends Error {}

export function publisherArticleReader(): FilterArticleReader {
  const readers = new Map<string, ReturnType<typeof articleBody>>();
  return async (url, title, signal, sourceUrl) => {
    const source = sourceUrl && URL.parse(sourceUrl);
    if (!source || source.origin !== URL.parse(url)?.origin) return;
    let read = readers.get(source.origin);
    if (!read) {
      read = articleBody(source.origin);
      readers.set(source.origin, read);
    }
    return read(url, title, signal);
  };
}

export function newsFilter(
  store: ReturnType<typeof newsFilterStore>,
  rules: NewsFilterRules,
  classify: NewsClassifier | undefined,
  readArticle: FilterArticleReader,
  timeoutMs = 20_000,
) {
  const active = new Map<
    string,
    { run: FilterRun; controller: AbortController; completion: Promise<void> }
  >();

  async function classifyWithRetry(
    article: Article,
    body: string | undefined,
    run: FilterRun,
    usage: ModelUsage,
    signal: AbortSignal,
  ) {
    const { title, summary, sourceId, articleKey } = article;
    let previousRequest: number | undefined;
    for (const attempt of [1, 2]) {
      signal.throwIfAborted();
      let timeout: AbortSignal | undefined;
      let reply: unknown;
      let problem: ClassificationProblem = { kind: "invalid_response" };
      let retryAfterMs: number | undefined;
      const request = () => {
        timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = AbortSignal.any([signal, timeout]);
        recordModelRequest(
          usage,
          classify?.model,
          attempt === 2,
          classify?.inputTokenLimit,
        );
        store.saveUsage(run.id, usage);
        return abortable(
          () =>
            classify!(
              { title, summary, ...(body && { body }) },
              run.rules,
              requestSignal,
              (metadata) => {
                if (requestSignal.aborted) return;
                recordTokenUsage(usage, metadata);
                store.saveUsage(run.id, usage);
              },
            ),
          requestSignal,
        );
      };
      try {
        reply = await (classify?.schedule
          ? classify.schedule(signal, request)
          : request());
        signal.throwIfAborted();
        timeout?.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        reply = undefined;
        if (timeout?.aborted) problem = { kind: "timeout" };
        else if (error instanceof GeminiHttpError) {
          problem = { kind: "http", httpStatus: error.status };
          retryAfterMs = error.retryAfterMs;
        } else if (error instanceof NewsClassifierRequestError) {
          problem = error.problem;
        } else problem = { kind: "provider" };
      }

      if (assessment(reply)) {
        if (previousRequest !== undefined)
          store.saveRetryResult(run.id, previousRequest, "recovered");
        return reply;
      }

      store.saveError(run.id, {
        title,
        sourceId,
        articleKey,
        stage: body ? "original" : "initial",
        attempt,
        requestNumber: usage.requests,
        problem,
      });
      if (previousRequest !== undefined) {
        store.saveRetryResult(run.id, previousRequest, "failed");
        throw new ClassificationFailure(
          classificationProblemLabel(problem) + "。請稍後繼續篩選。",
        );
      }
      previousRequest = usage.requests;
      if (problem.kind === "http" && problem.httpStatus === 429) {
        const waitMs = retryAfterMs ?? defaultGeminiCooldownMs;
        if (waitMs > 60_000) {
          throw new ClassificationFailure(
            classificationProblemLabel(problem) +
              "。請在 " +
              Math.ceil(waitMs / 1000) +
              " 秒後繼續篩選。",
          );
        }
        if (!classify?.schedule) await delay(waitMs, undefined, { signal });
      }
    }
    throw new Error("Unexpected classification attempt count.");
  }

  async function decide(
    article: Article,
    run: FilterRun,
    usage: ModelUsage,
    signal: AbortSignal,
  ): Promise<FilterDecision> {
    const { rules } = run;
    const { title, summary, url, sourceUrl, sourceId, articleKey } = article;
    const evidence: FilterDecision["evidence"] = summary
      ? ["title", "summary"]
      : ["title"];
    const base = { sourceId, articleKey, evidence };
    let reply = await classifyWithRetry(article, undefined, run, usage, signal);
    let original: FilterDecision["original"];
    if (reply.outcome === "need_article") {
      let body: string | undefined;
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      try {
        body = (
          await abortable(
            () => readArticle(url, title, readSignal, sourceUrl, sourceId),
            readSignal,
          )
        )?.trim();
      } catch {
        signal.throwIfAborted();
      }
      if (body) {
        original = { url, readAt: new Date().toISOString() };
        evidence.push("original");
        reply = await classifyWithRetry(article, body, run, usage, signal);
      } else {
        return {
          ...base,
          outcome: "pending",
          pendingReason: "insufficient_evidence",
          reason: "無法取得原文，現有資料不足以判定。",
          tags: [],
        };
      }
    }

    const tags =
      reply.outcome === "exclude"
        ? [
            ...new Set(
              reply.tags?.filter((tag) => Object.hasOwn(rules.tags, tag)),
            ),
          ]
        : [];
    const details = { ...base, original, reason: reply.reason.trim(), tags };
    if (reply.outcome === "need_article")
      return {
        ...details,
        outcome: "pending",
        pendingReason: "insufficient_evidence",
      };
    if (reply.outcome === "exclude" && !tags.length)
      return {
        ...details,
        outcome: "pending",
        pendingReason: "no_exclusion_tag",
      };
    return { ...details, outcome: reply.outcome };
  }

  function stop(id: string) {
    const job = active.get(id);
    if (!job || job.controller.signal.aborted) return false;
    store.finish(job.run.id, "stopped");
    job.controller.abort();
    return true;
  }

  return {
    async suggestExclusionTag(
      input: Parameters<NonNullable<NewsClassifier["suggestExclusionTag"]>>[0],
      currentRules: NewsFilterRules,
      signal: AbortSignal,
    ) {
      const suggest = classify?.suggestExclusionTag;
      if (!suggest) throw new NewsClassifierRequestError({ kind: "provider" });
      const request = () => {
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = AbortSignal.any([signal, timeout]);
        return abortable(
          () => suggest(input, currentRules, requestSignal),
          requestSignal,
        ).catch((error: unknown) => {
          if (timeout.aborted && !signal.aborted)
            throw new NewsClassifierRequestError({ kind: "timeout" });
          throw error;
        });
      };
      const reply = await (classify.schedule
        ? classify.schedule(signal, request)
        : request());
      const suggestion = exclusionTagSuggestion(reply, currentRules);
      if (!suggestion)
        throw new NewsClassifierRequestError({ kind: "invalid_response" });
      return suggestion;
    },
    view(id: string) {
      const latest = store.latest(id);
      const decisions = store.decisions(id);
      const settings = store.ruleSettings(rules);
      const run = latest && {
        id: latest.id,
        status: latest.status,
        total: latest.total,
        ruleVersion: latest.rules.version,
        stopReason: latest.stopReason,
        modelUsage: latest.modelUsage,
        completed: decisions.filter(
          ({ filterRunId }) => filterRunId === latest.id,
        ).length,
      };
      return {
        run: run ?? null,
        decisions,
        previousOverrides: store.previousOverrides(id),
        exclusionTags: settings.rules.tags,
        exclusionTagsRevision: settings.revision,
        exclusionRuleEdits: settings.edits,
        errors: latest ? store.errors(latest.id) : [],
      };
    },
    start(
      id: string,
      action: "start" | "resume" | "rerun",
      articles: Article[],
    ) {
      if (active.has(id)) return false;
      const run = store.begin(id, action, rules, articles.length);
      if (!run) return false;
      const controller = new AbortController();
      const { signal } = controller;
      const usage = run.modelUsage ?? emptyModelUsage();
      const completion = Promise.resolve()
        .then(async () => {
          try {
            const completed = new Set(
              store
                .decisions(id)
                .filter(({ filterRunId }) => filterRunId === run.id)
                .map(filterArticleId),
            );
            for (const article of articles) {
              signal.throwIfAborted();
              if (completed.has(filterArticleId(article))) continue;
              const decision = await decide(article, run, usage, signal);
              signal.throwIfAborted();
              if (!store.save(run, decision)) return;
            }
            store.finish(run.id, "complete");
          } catch (error) {
            if (signal.aborted) return;
            if (!(error instanceof ClassificationFailure)) console.error(error);
            store.finish(
              run.id,
              "failed",
              error instanceof ClassificationFailure
                ? error.message
                : "服務處理篩選時發生錯誤。",
            );
          }
        })
        .finally(() => active.delete(id));
      active.set(id, { run, controller, completion });
      return true;
    },
    stop,
    close() {
      const jobs = [...active.entries()];
      for (const [id] of jobs) stop(id);
      return Promise.allSettled(jobs.map(([, job]) => job.completion));
    },
  };
}
