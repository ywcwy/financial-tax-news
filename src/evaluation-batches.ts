import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FilterArticleKey } from "./news-filter-store.ts";
import { isDate, type SearchWindow } from "./search.ts";
import { runIdPattern } from "./search-history.ts";

export class EvaluationError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type BatchPurpose = "adjustment" | "validation";
type BatchMetadata = {
  id: string;
  searchRunId: string;
  filterRunId: string;
  purpose: BatchPurpose;
  adjustmentBatchId?: string;
  window: SearchWindow;
  sources: { id: string; name: string }[];
  createdAt: string;
};

type Annotation =
  | { kind: "event"; eventId: string }
  | {
      kind: "excluded";
      reason: string;
      eventId?: string;
      originalUnavailable?: true;
    };

type Candidate = FilterArticleKey & {
  title: string;
  url: string;
  publicationDate: string;
  description?: string;
};

type EvaluationArticle = Candidate & { id: string; annotation?: Annotation };
type EventGroup = { id: string; name: string };
type EvaluationBatch = BatchMetadata & {
  articles: EvaluationArticle[];
  events: EventGroup[];
  finalization?: {
    model: string;
    prepared: number;
    total: number;
    finalizedAt?: string;
  };
};

type ArticleEmbedding = { input: string; vector: number[] };
type ArticleEmbeddings = Record<string, ArticleEmbedding>;
export type FinalizedEvaluationBatch = Omit<
  EvaluationBatch,
  "finalization" | "articles"
> & {
  model: string;
  finalizedAt: string;
  articles: (EvaluationArticle & { embedding?: ArticleEmbedding })[];
};

const idPattern = new RegExp(`^${runIdPattern}$`);
const databaseName = "event-evaluation.sqlite";

function frozenBatch(db: DatabaseSync, id: string) {
  const snapshot = db
    .prepare("SELECT snapshot FROM evaluation_finalizations WHERE batch_id = ?")
    .get(id)?.snapshot;
  return typeof snapshot === "string"
    ? (JSON.parse(snapshot) as FinalizedEvaluationBatch)
    : undefined;
}

export function readFinalizedEvaluationBatch(
  outputDirectory: string,
  id: string,
) {
  const path = join(outputDirectory, databaseName);
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      !db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'evaluation_finalizations'",
        )
        .get()
    ) {
      return;
    }
    return frozenBatch(db, id);
  } finally {
    db.close();
  }
}

export function evaluationRequest(json: unknown) {
  const {
    searchRunId,
    filterRunId,
    purpose,
    adjustmentBatchId,
    start,
    end,
    sourceIds,
  } = (json ?? {}) as Record<string, unknown>;
  if (
    typeof searchRunId !== "string" ||
    !idPattern.test(searchRunId) ||
    typeof filterRunId !== "string" ||
    !idPattern.test(filterRunId) ||
    (purpose !== "adjustment" && purpose !== "validation") ||
    (purpose === "validation"
      ? typeof adjustmentBatchId !== "string" ||
        !idPattern.test(adjustmentBatchId)
      : adjustmentBatchId !== undefined)
  ) {
    throw new EvaluationError(400, "請選擇搜尋、篩選執行及評估批次用途。");
  }
  if (
    typeof start !== "string" ||
    typeof end !== "string" ||
    !isDate(start) ||
    !isDate(end) ||
    start > end
  ) {
    throw new EvaluationError(400, "請選擇有效的文章刊登日期。");
  }
  if (
    !Array.isArray(sourceIds) ||
    !sourceIds.length ||
    !sourceIds.every((id): id is string => typeof id === "string" && !!id)
  ) {
    throw new EvaluationError(400, "請至少選擇一個搜尋來源。");
  }
  return {
    searchRunId,
    filterRunId,
    purpose,
    adjustmentBatchId:
      typeof adjustmentBatchId === "string" ? adjustmentBatchId : undefined,
    start,
    end,
    sourceIds: [...new Set(sourceIds)],
  } as const;
}

function requiredText(value: unknown, maximum: number, message: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > maximum
  ) {
    throw new EvaluationError(400, message);
  }
  return value.trim();
}

export function openEvaluationBatches(outputDirectory: string) {
  mkdirSync(outputDirectory, { recursive: true });
  const db = new DatabaseSync(join(outputDirectory, databaseName));
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS evaluation_batches (
        id TEXT PRIMARY KEY,
        metadata TEXT NOT NULL CHECK (json_valid(metadata)),
        articles TEXT NOT NULL CHECK (json_valid(articles)),
        events TEXT NOT NULL CHECK (json_valid(events))
      );
      CREATE TABLE IF NOT EXISTS evaluation_finalizations (
        batch_id TEXT PRIMARY KEY REFERENCES evaluation_batches(id),
        model TEXT NOT NULL,
        vectors TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(vectors)),
        snapshot TEXT CHECK (snapshot IS NULL OR json_valid(snapshot))
      );
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  function storedFinalization(id: string) {
    const row = db
      .prepare(
        `
        SELECT model, vectors, snapshot ->> '$.finalizedAt' AS finalized_at
        FROM evaluation_finalizations WHERE batch_id = ?
      `,
      )
      .get(id);
    if (!row) return;
    return {
      model: String(row.model),
      vectors: JSON.parse(String(row.vectors)) as ArticleEmbeddings,
      finalizedAt:
        typeof row.finalized_at === "string" ? row.finalized_at : undefined,
    };
  }

  function get(id: string): EvaluationBatch {
    const row = db
      .prepare(
        "SELECT metadata, articles, events FROM evaluation_batches WHERE id = ?",
      )
      .get(id);
    if (!row) throw new EvaluationError(404, "找不到這個評估批次。");
    const batch: EvaluationBatch = {
      ...(JSON.parse(String(row.metadata)) as BatchMetadata),
      articles: JSON.parse(String(row.articles)) as EvaluationArticle[],
      events: JSON.parse(String(row.events)) as EventGroup[],
    };
    const progress = storedFinalization(id);
    if (progress) {
      const included = batch.articles.filter(
        ({ annotation }) => annotation?.kind === "event",
      );
      batch.finalization = {
        model: progress.model,
        total: included.length,
        prepared: included.filter(({ id }) =>
          Object.hasOwn(progress.vectors, id),
        ).length,
        finalizedAt: progress.finalizedAt,
      };
    }
    return batch;
  }

  function transaction<T>(write: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function annotationFor(batch: EvaluationBatch, json: unknown): Annotation {
    const { action, eventId, duplicateEventId, name, reason } = (json ??
      {}) as Record<string, unknown>;
    if (action === "exclude") {
      return {
        kind: "excluded",
        reason: requiredText(reason, 500, "請填寫 1 至 500 字的排除原因。"),
      };
    }
    if (action === "original-unavailable") {
      return {
        kind: "excluded",
        reason: "無法查閱原文",
        originalUnavailable: true,
      };
    }
    if (action === "create-event") {
      const eventName = requiredText(
        name,
        120,
        "請填寫 1 至 120 字的事件名稱。",
      );
      if (batch.events.some(({ name }) => name === eventName)) {
        throw new EvaluationError(409, "已有同名事件群，請選取既有事件群。");
      }
      const event = { id: randomUUID(), name: eventName };
      batch.events.push(event);
      return { kind: "event", eventId: event.id };
    }
    if (action === "join-event" && typeof eventId === "string") {
      if (!batch.events.some(({ id }) => id === eventId)) {
        throw new EvaluationError(400, "請選擇本批次的事件群。");
      }
      return { kind: "event", eventId };
    }
    if (
      action === "duplicate" &&
      batch.adjustmentBatchId &&
      typeof duplicateEventId === "string"
    ) {
      const adjustment = get(batch.adjustmentBatchId);
      if (
        !adjustment.articles.some(
          ({ annotation }) =>
            annotation?.kind === "event" &&
            annotation.eventId === duplicateEventId,
        )
      ) {
        throw new EvaluationError(400, "請選擇調整批次已標註的事件群。");
      }
      return {
        kind: "excluded",
        reason: "跨批重複事件",
        eventId: duplicateEventId,
      };
    }
    throw new EvaluationError(400, "請選擇有效的標註方式。");
  }

  return {
    close: () => db.close(),
    list() {
      return db
        .prepare("SELECT metadata FROM evaluation_batches ORDER BY rowid DESC")
        .all()
        .map(({ metadata }) => JSON.parse(String(metadata)) as BatchMetadata);
    },
    get,
    create(
      selection: Omit<BatchMetadata, "id" | "createdAt">,
      candidates: Candidate[],
    ): EvaluationBatch {
      if (
        selection.adjustmentBatchId &&
        get(selection.adjustmentBatchId).purpose !== "adjustment"
      ) {
        throw new EvaluationError(400, "請選擇對照的門檻調整批次。");
      }
      const metadata = {
        ...selection,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      const articles = candidates.map((article) => ({
        ...article,
        id: randomUUID(),
      }));
      db.prepare("INSERT INTO evaluation_batches VALUES (?, ?, ?, '[]')").run(
        metadata.id,
        JSON.stringify(metadata),
        JSON.stringify(articles),
      );
      return { ...metadata, articles, events: [] };
    },
    annotate(id: string, articleId: string, json: unknown) {
      return transaction(() => {
        const batch = get(id);
        if (batch.finalization?.finalizedAt) {
          throw new EvaluationError(
            409,
            "此評估批次已定版，請建立新批次調整標註。",
          );
        }
        const article = batch.articles.find(({ id }) => id === articleId);
        if (!article) throw new EvaluationError(404, "找不到這篇候選文章。");
        article.annotation = annotationFor(batch, json);
        db.prepare(
          "UPDATE evaluation_batches SET articles = ?, events = ? WHERE id = ?",
        ).run(JSON.stringify(batch.articles), JSON.stringify(batch.events), id);
        return get(id);
      });
    },
    beginFinalization(id: string, preferredModel: string) {
      return transaction(() => {
        const batch = get(id);
        if (batch.articles.some(({ annotation }) => !annotation)) {
          throw new EvaluationError(409, "請先完成每篇文章的標註或排除。");
        }
        let progress = storedFinalization(id);
        if (!progress) {
          const related = db
            .prepare(
              `
              SELECT finalization.model
              FROM evaluation_finalizations AS finalization
              JOIN evaluation_batches AS batch ON batch.id = finalization.batch_id
              WHERE finalization.batch_id = ? OR batch.metadata ->> '$.adjustmentBatchId' = ?
              ORDER BY batch.rowid LIMIT 1
            `,
            )
            .get(batch.adjustmentBatchId ?? id, batch.adjustmentBatchId ?? id);
          const model =
            typeof related?.model === "string" ? related.model : preferredModel;
          db.prepare(
            "INSERT INTO evaluation_finalizations (batch_id, model) VALUES (?, ?)",
          ).run(id, model);
          progress = { model, vectors: {}, finalizedAt: undefined };
        }
        return { batch, ...progress };
      });
    },
    saveVector(id: string, articleId: string, embedding: ArticleEmbedding) {
      return transaction(() => {
        const progress = storedFinalization(id);
        if (!progress) throw new EvaluationError(409, "評估批次尚未開始定版。");
        const existing = progress.vectors[articleId];
        if (existing) return existing.vector.length;
        const dimensions = Object.values(progress.vectors)[0]?.vector.length;
        if (
          dimensions !== undefined &&
          embedding.vector.length !== dimensions
        ) {
          throw new EvaluationError(502, "向量準備失敗，請重試定版。");
        }
        if (progress.finalizedAt) return embedding.vector.length;
        progress.vectors[articleId] = embedding;
        db.prepare(
          "UPDATE evaluation_finalizations SET vectors = ? WHERE batch_id = ?",
        ).run(JSON.stringify(progress.vectors), id);
        return embedding.vector.length;
      });
    },
    finishFinalization(batchAtStart: EvaluationBatch) {
      return transaction(() => {
        const { finalization, ...batch } = get(batchAtStart.id);
        if (finalization?.finalizedAt) return { ...batch, finalization };
        const progress = storedFinalization(batchAtStart.id);
        if (
          JSON.stringify(batch.articles) !==
            JSON.stringify(batchAtStart.articles) ||
          JSON.stringify(batch.events) !==
            JSON.stringify(batchAtStart.events) ||
          !progress ||
          finalization?.prepared !== finalization?.total
        ) {
          throw new EvaluationError(
            409,
            "批次內容已變更，請重新載入後再定版。",
          );
        }
        const snapshot: FinalizedEvaluationBatch = {
          ...batch,
          model: progress.model,
          finalizedAt: new Date().toISOString(),
          articles: batch.articles.map((article) =>
            article.annotation?.kind === "event"
              ? { ...article, embedding: progress.vectors[article.id] }
              : article,
          ),
        };
        db.prepare(
          "UPDATE evaluation_finalizations SET snapshot = ? WHERE batch_id = ?",
        ).run(JSON.stringify(snapshot), batch.id);
        return get(batch.id);
      });
    },
  };
}
