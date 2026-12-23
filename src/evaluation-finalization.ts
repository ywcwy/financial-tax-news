import {
  EvaluationError,
  openEvaluationBatches,
} from "./evaluation-batches.ts";
import { geminiEmbeddingModel } from "./gemini-embeddings.ts";
import {
  newsEmbeddingHash,
  newsEmbeddingInput,
  newsEmbeddingLead,
  normalizeNewsVector,
  type NewsEmbeddings,
} from "./news-events.ts";
import type { FilterArticleKey } from "./news-filter-store.ts";
import type { openSearchRuns } from "./search-runs.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

type Batches = ReturnType<typeof openEvaluationBatches>;
type EmbeddingCache = Pick<
  ReturnType<typeof openSearchRuns>,
  "getNewsEmbedding" | "saveNewsEmbedding"
>;

export async function finalizeEvaluation(
  batches: Batches,
  cache: EmbeddingCache,
  id: string,
  catalog: readonly SourceDefinition[],
  embeddings: NewsEmbeddings | undefined,
  loadDescription: (article: FilterArticleKey) => string | undefined,
) {
  const { batch, model, vectors, finalizedAt } = batches.beginFinalization(
    id,
    embeddings?.model ?? geminiEmbeddingModel,
  );
  if (finalizedAt) return batch;

  const sources = new Map(catalog.map((source) => [source.id, source]));
  const leadReaders = new Map<
    string,
    | ReturnType<NonNullable<SourceDefinition["createArticleLeadReader"]>>
    | undefined
  >();
  let dimensions = Object.values(vectors)[0]?.vector.length;
  for (const article of batch.articles) {
    if (
      article.annotation?.kind !== "event" ||
      Object.hasOwn(vectors, article.id)
    )
      continue;
    let lead;
    try {
      lead = await newsEmbeddingLead(
        article.description ?? loadDescription(article),
        () => {
          if (!leadReaders.has(article.sourceId)) {
            const reader = sources
              .get(article.sourceId)
              ?.createArticleLeadReader?.();
            leadReaders.set(article.sourceId, reader);
          }
          return leadReaders.get(article.sourceId)?.(
            article.url,
            article.title,
          );
        },
      );
    } catch {
      throw new EvaluationError(502, "向量準備失敗，請重試定版。");
    }
    const input = newsEmbeddingInput(article.title, lead);
    const hash = newsEmbeddingHash(input);
    const cached = cache.getNewsEmbedding(model, hash);
    let vector: number[] | undefined;
    if (cached !== undefined) {
      try {
        vector = normalizeNewsVector(cached, dimensions).raw;
      } catch {
        // Fetch a replacement when a stored vector cannot be used.
      }
    }
    const fromCache = vector !== undefined;
    if (!vector) {
      if (embeddings?.model !== model) {
        throw new EvaluationError(
          503,
          `缺少向量，請設定 ${model} 的 Gemini API 金鑰後重試定版。`,
        );
      }
      try {
        vector = normalizeNewsVector(
          await embeddings.embed(input),
          dimensions,
        ).raw;
      } catch {
        throw new EvaluationError(502, "向量準備失敗，請重試定版。");
      }
    }
    dimensions = batches.saveVector(id, article.id, { input, vector });
    if (!fromCache && dimensions === vector.length) {
      cache.saveNewsEmbedding(model, hash, vector);
    }
  }
  return batches.finishFinalization(batch);
}
