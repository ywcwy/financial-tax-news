import { createHash } from "node:crypto";
import type { SearchWindow } from "./search.ts";
import type { openSearchStore } from "./storage.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

export interface NewsEmbeddings {
  model: string;
  embed(text: string): Promise<unknown>;
}

export const defaultEventThreshold = 0.15;
export class NewsEmbeddingError extends Error {}

type NewsEventStore = Pick<
  ReturnType<typeof openSearchStore>,
  "getNewsBatch" | "getNewsEmbedding" | "saveNewsEmbedding"
>;
type Article = Omit<
  ReturnType<NewsEventStore["getNewsBatch"]>[number],
  "description"
> & {
  lead?: string;
  titleOnly: boolean;
};
type EmbeddedArticle = { article: Article; vector: number[] };

function normalizeVector(vector: unknown, dimensions?: number) {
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
  for (const cluster of active) {
    const nearest = [...active].filter(
      (other) =>
        other !== cluster &&
        linkage[cluster][other] <= threshold &&
        Math.abs(linkage[cluster][other] - minimum) <= 1e-12,
    );
    if (
      nearest.some((left, index) =>
        nearest
          .slice(index + 1)
          .some((right) => linkage[left][right] > threshold),
      )
    ) {
      ambiguous.push(cluster);
    }
  }
  return ambiguous;
}

function eventGroups(articles: EmbeddedArticle[], threshold: number) {
  const distances = articles.map(({ vector }, i) =>
    articles.map(({ vector: other }, j) =>
      j === i ? 0 : cosineDistance(vector, other),
    ),
  );
  const linkage = distances.map((row) => [...row]);
  const clusters = articles.map((_, index) => [index]);
  const active = new Set(clusters.keys());

  while (active.size > 1) {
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
    if (!closest || minimum > threshold) break;
    // Equally close but incompatible candidates do not establish a main event.
    const ambiguous = ambiguousClusters(active, linkage, minimum, threshold);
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

  return clusters
    .filter((members) => members.length > 0)
    .map((members) => {
      members.sort((a, b) => a - b);
      const scores = members.map((a) =>
        members.reduce((sum, b) => sum + distances[a][b], 0),
      );
      // Every candidate has the same denominator, so minimizing the sum gives the medoid.
      const minimum = Math.min(...scores);
      const [representative] = members
        .filter(
          (_, i) => Math.abs(scores[i] - minimum) <= 1e-12 * members.length,
        )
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

export function newsEventBatch(
  store: NewsEventStore,
  embeddings: NewsEmbeddings,
) {
  const inFlight = new Map<string, Promise<unknown>>();

  return async (
    window: SearchWindow,
    sources: readonly SourceDefinition[],
    threshold: number,
  ) => {
    const leadReaders = new Map(
      sources.map((source) => [source.id, source.createArticleLeadReader?.()]),
    );
    const publications = store.getNewsBatch(
      window,
      sources.map(({ id, publisher }) => ({
        id,
        official: publisher.kind === "government",
      })),
    );
    const articles: EmbeddedArticle[] = [];
    for (const { description, ...publication } of publications) {
      const { sourceId, title, url } = publication;
      const lead =
        description?.trim() ||
        (await leadReaders.get(sourceId)?.(url, title))?.trim() ||
        undefined;
      const content = lead
        ? `Title: ${title}\nLead: ${lead}`
        : `Title: ${title}`;
      const input = `task: clustering | query: ${content}`;
      const hash = createHash("sha256").update(input).digest("hex");
      const cached = store.getNewsEmbedding(embeddings.model, hash);
      let vector = cached;
      if (vector === undefined) {
        let pending = inFlight.get(hash);
        if (!pending) {
          pending = embeddings
            .embed(input)
            .catch((cause) => {
              throw new NewsEmbeddingError("News embedding request failed.", {
                cause,
              });
            })
            .finally(() => inFlight.delete(hash));
          inFlight.set(hash, pending);
        }
        vector = await pending;
      }
      const { raw, normalized } = normalizeVector(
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
    return {
      model: embeddings.model,
      window,
      sourceIds: sources.map(({ id }) => id),
      threshold,
      groups: eventGroups(articles, threshold),
    };
  };
}
