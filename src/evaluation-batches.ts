import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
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
  | { kind: "excluded"; reason: string; eventId?: string };

type Candidate = FilterArticleKey & {
  title: string;
  url: string;
  publicationDate: string;
};

type EvaluationArticle = Candidate & { id: string; annotation?: Annotation };
type EventGroup = { id: string; name: string };
type EvaluationBatch = BatchMetadata & {
  articles: EvaluationArticle[];
  events: EventGroup[];
};

const idPattern = new RegExp(`^${runIdPattern}$`);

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
  const db = new DatabaseSync(join(outputDirectory, "event-evaluation.sqlite"));
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS evaluation_batches (
        id TEXT PRIMARY KEY,
        metadata TEXT NOT NULL CHECK (json_valid(metadata)),
        articles TEXT NOT NULL CHECK (json_valid(articles)),
        events TEXT NOT NULL CHECK (json_valid(events))
      );
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  function get(id: string): EvaluationBatch {
    const row = db
      .prepare(
        "SELECT metadata, articles, events FROM evaluation_batches WHERE id = ?",
      )
      .get(id);
    if (!row) throw new EvaluationError(404, "找不到這個評估批次。");
    return {
      ...(JSON.parse(String(row.metadata)) as BatchMetadata),
      articles: JSON.parse(String(row.articles)) as EvaluationArticle[],
      events: JSON.parse(String(row.events)) as EventGroup[],
    };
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
        const article = batch.articles.find(({ id }) => id === articleId);
        if (!article) throw new EvaluationError(404, "找不到這篇候選文章。");
        article.annotation = annotationFor(batch, json);
        db.prepare(
          "UPDATE evaluation_batches SET articles = ?, events = ? WHERE id = ?",
        ).run(JSON.stringify(batch.articles), JSON.stringify(batch.events), id);
        return batch;
      });
    },
  };
}
