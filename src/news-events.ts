import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { SearchWindow } from "./search.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

import {
  emptyModelUsage,
  recordModelRequest,
  recordTokenUsage,
  type ModelUsage,
} from "./model-usage.ts";

export interface NewsEmbeddings {
  model: string;
  inputTokenLimit?: number;
  embed(
    text: string,
    signal?: AbortSignal,
    onUsage?: (metadata: unknown) => void,
  ): Promise<unknown>;
}

export const defaultEventThreshold = 0.15;
export class NewsEmbeddingError extends Error {}

type NewsEventStore = {
  getNewsBatch(
    window: SearchWindow,
    sources: readonly { id: string; official: boolean }[],
  ): NewsBatchArticle[];
  getNewsEmbedding(model: string, inputHash: string): unknown;
  saveNewsEmbedding(model: string, inputHash: string, vector: number[]): void;
};
export type NewsBatchArticle = {
  sourceId: string;
  articleKey: string;
  title: string;
  url: string;
  publicationDate: string;
  description?: string;
  contentTags: string[];
  keywords?: string[];
  sourceName?: string;
};
export type EventArticle = Omit<NewsBatchArticle, "description"> & {
  lead?: string;
  titleOnly: boolean;
};
export type EventGroup = {
  representative: EventArticle;
  articles: EventArticle[];
};
export type NewsEventResult = {
  model: string;
  window: SearchWindow;
  sourceIds: string[];
  threshold: number;
  embeddingUsage: { cached: number; generated: number; shared: number };
  modelUsage: ModelUsage;
  groups: EventGroup[];
};
type EmbeddedArticle = { article: EventArticle; vector: number[] };

export function normalizeNewsVector(vector: unknown, dimensions?: number) {
  if (
    !Array.isArray(vector) ||
    !vector.length ||
    (dimensions !== undefined && vector.length !== dimensions) ||
    !vector.every(Number.isFinite)
  ) {
    throw new NewsEmbeddingError("Invalid news embedding.");
  }
  const magnitude = Math.hypot(...vector);
  if (!Number.isFinite(magnitude) || magnitude === 0) {
    throw new NewsEmbeddingError("Invalid news embedding magnitude.");
  }
  return { raw: vector, normalized: vector.map((value) => value / magnitude) };
}

export function newsEmbeddingInput(title: string, lead?: string) {
  return lead
    ? `task: clustering | query: Title: ${title}\nLead: ${lead}`
    : `task: clustering | query: Title: ${title}`;
}

export function newsEmbeddingHash(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

export async function newsEmbeddingLead(
  description: string | undefined,
  readLead: () => Promise<string | undefined | null> | undefined,
) {
  return description?.trim() || (await readLead())?.trim() || undefined;
}

function cosineDistance(a: number[], b: number[]) {
  const similarity = a.reduce((dot, value, index) => dot + value * b[index], 0);
  return (
    1 - Math.max(-1, Math.min(1, similarity >= 1 - 1e-12 ? 1 : similarity))
  );
}

function ambiguousClusters(
  active: Set<number>,
  linkage: number[][],
  minimum: number,
  threshold: number,
) {
  const ambiguous: number[] = [];
  let nextThreshold = Infinity;
  for (const cluster of active) {
    const nearest: number[] = [];
    for (const other of active) {
      const distance = linkage[cluster][other];
      if (other === cluster || Math.abs(distance - minimum) > 1e-12) continue;
      if (distance <= threshold) nearest.push(other);
      else nextThreshold = Math.min(nextThreshold, distance);
    }
    let incompatible = false;
    for (const [i, left] of nearest.entries()) {
      for (let j = i + 1; j < nearest.length; j++) {
        const distance = linkage[left][nearest[j]];
        if (distance <= threshold) continue;
        incompatible = true;
        nextThreshold = Math.min(nextThreshold, distance);
      }
    }
    if (incompatible) ambiguous.push(cluster);
  }
  return { ambiguous, nextThreshold };
}

export async function eventDistances(
  vectors: readonly number[][],
  signal?: AbortSignal,
) {
  const distances: number[][] = [];
  for (const [i, vector] of vectors.entries()) {
    if (i % 16 === 0) await setImmediate(undefined, { signal });
    distances.push(
      vectors.map((other, j) => (j === i ? 0 : cosineDistance(vector, other))),
    );
  }
  return distances;
}

export async function clusterEventMembers(
  distances: readonly number[][],
  threshold: number,
  signal?: AbortSignal,
) {
  const linkage = distances.map((row) => [...row]);
  const clusters = distances.map((_, index) => [index]);
  const active = new Set(clusters.keys());
  let nextThreshold = Infinity;

  while (active.size > 1) {
    await setImmediate(undefined, { signal });
    let closest: [number, number] | undefined;
    let minimum = Infinity;
    for (const left of active) {
      for (const right of active) {
        const distance = linkage[left][right];
        if (left < right && distance < minimum) {
          minimum = distance;
          closest = [left, right];
        }
      }
    }
    if (!closest || minimum > threshold) {
      nextThreshold = Math.min(nextThreshold, minimum);
      break;
    }
    // Equally close but incompatible candidates do not establish a main event.
    const ties = ambiguousClusters(active, linkage, minimum, threshold);
    const { ambiguous } = ties;
    nextThreshold = Math.min(nextThreshold, ties.nextThreshold);
    if (ambiguous.length) {
      for (const cluster of ambiguous) active.delete(cluster);
      continue;
    }
    const [left, right] = closest;
    clusters[left].push(...clusters[right]);
    clusters[right] = [];
    active.delete(right);
    for (const other of active) {
      linkage[left][other] = linkage[other][left] = Math.max(
        linkage[left][other],
        linkage[right][other],
      );
    }
  }

  // A higher threshold below nextThreshold takes exactly the same decisions.
  return {
    groups: clusters.filter((members) => members.length > 0),
    nextThreshold,
  };
}

async function eventGroups(
  articles: EmbeddedArticle[],
  threshold: number,
  signal?: AbortSignal,
) {
  const distances = await eventDistances(
    articles.map(({ vector }) => vector),
    signal,
  );
  const { groups: clusters } = await clusterEventMembers(
    distances,
    threshold,
    signal,
  );
  return clusters.map((members) => {
    members.sort((a, b) => a - b);
    const scores = members.map((a) =>
      members.reduce((sum, b) => sum + distances[a][b], 0),
    );
    // Every candidate has the same denominator, so minimizing the sum gives the medoid.
    const minimum = Math.min(...scores);
    const [representative] = members
      .filter((_, i) => Math.abs(scores[i] - minimum) <= 1e-12 * members.length)
      .sort((a, b) => {
        const left = articles[a].article;
        const right = articles[b].article;
        const urlOrder =
          left.url < right.url ? -1 : Number(left.url > right.url);
        return (
          Number(left.titleOnly) - Number(right.titleOnly) ||
          left.publicationDate.localeCompare(right.publicationDate) ||
          urlOrder
        );
      });
    return {
      representative: articles[representative].article,
      articles: members.map((member) => articles[member].article),
    };
  });
}

type PendingEmbedding = {
  controller: AbortController;
  promise: Promise<unknown>;
  waiters: number;
  settled: boolean;
};

async function waitForEmbedding(
  pending: PendingEmbedding,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  pending.waiters++;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      void pending.promise.then(resolve, reject);
    });
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    pending.waiters--;
    if (!pending.waiters && !pending.settled) pending.controller.abort();
  }
}

export function newsEventBatch(
  store: NewsEventStore,
  embeddings: NewsEmbeddings,
) {
  const inFlight = new Map<string, PendingEmbedding>();

  return async (
    window: SearchWindow,
    sources: readonly SourceDefinition[],
    threshold: number,
    {
      articles: runArticles,
      signal,
      onProgress,
      onUsage,
    }: {
      articles?: NewsBatchArticle[];
      signal?: AbortSignal;
      onProgress?: (message: string) => void;
      onUsage?: (modelUsage: ModelUsage) => void;
    } = {},
  ) => {
    signal?.throwIfAborted();
    const leadReaders = new Map(
      sources.map((source) => [source.id, source.createArticleLeadReader?.()]),
    );
    const publications =
      runArticles ??
      store.getNewsBatch(
        window,
        sources.map(({ id, publisher }) => ({
          id,
          official: publisher.kind === "government",
        })),
      );
    onProgress?.(
      `開始分群，共 ${publications.length} 篇新聞。向量模型 ${embeddings.model}。`,
    );
    const embeddingUsage = { cached: 0, shared: 0, generated: 0 };
    const modelUsage = emptyModelUsage(
      embeddings.model,
      embeddings.inputTokenLimit,
    );
    onUsage?.(modelUsage);
    const articles: EmbeddedArticle[] = [];
    for (const [
      index,
      { description, ...publication },
    ] of publications.entries()) {
      signal?.throwIfAborted();
      const { sourceId, title, url } = publication;
      const label = `[${index + 1}/${publications.length}] ${title}`;
      const readLead = leadReaders.get(sourceId);
      const lead = await newsEmbeddingLead(description, () => {
        if (!readLead) return;
        onProgress?.(`${label} · 讀取原文導言。`);
        return readLead(url, title, signal);
      });
      signal?.throwIfAborted();
      const input = newsEmbeddingInput(title, lead);
      const hash = newsEmbeddingHash(input);
      const cached = store.getNewsEmbedding(embeddings.model, hash);
      let vector = cached;
      if (cached === undefined) {
        let pending = inFlight.get(hash);
        const shared =
          pending !== undefined && !pending.controller.signal.aborted;
        if (!pending || !shared) {
          const controller = new AbortController();
          const entry: PendingEmbedding = {
            controller,
            waiters: 0,
            settled: false,
            promise: Promise.resolve()
              .then(() => {
                controller.signal.throwIfAborted();
                recordModelRequest(modelUsage);
                if (!signal?.aborted) onUsage?.(modelUsage);
                return embeddings.embed(
                  input,
                  controller.signal,
                  (metadata) => {
                    recordTokenUsage(modelUsage, metadata);
                    if (!signal?.aborted) onUsage?.(modelUsage);
                  },
                );
              })
              .finally(() => {
                entry.settled = true;
                if (inFlight.get(hash) === entry) inFlight.delete(hash);
              }),
          };
          pending = entry;
          inFlight.set(hash, entry);
        }
        onProgress?.(
          `${label} · ${shared ? "共用進行中的向量請求" : "呼叫 Gemini 產生新向量"}。`,
        );
        try {
          vector = await waitForEmbedding(pending, signal);
        } catch (cause) {
          signal?.throwIfAborted();
          throw new NewsEmbeddingError("News embedding request failed.", {
            cause,
          });
        }
        embeddingUsage[shared ? "shared" : "generated"]++;
      } else {
        onProgress?.(`${label} · 重用快取向量。`);
        embeddingUsage.cached++;
      }
      signal?.throwIfAborted();
      const { raw, normalized } = normalizeNewsVector(
        vector,
        articles[0]?.vector.length,
      );
      if (cached === undefined) {
        store.saveNewsEmbedding(embeddings.model, hash, raw);
      }
      articles.push({
        article: { ...publication, lead, titleOnly: !lead },
        vector: normalized,
      });
    }
    onProgress?.("向量已準備完成，正在計算事件群。");
    const groups = await eventGroups(articles, threshold, signal);
    signal?.throwIfAborted();
    return {
      model: embeddings.model,
      window,
      sourceIds: sources.map(({ id }) => id),
      threshold,
      embeddingUsage,
      modelUsage,
      groups,
    } satisfies NewsEventResult;
  };
}
