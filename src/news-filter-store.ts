import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ModelUsage } from "./model-usage.ts";
import {
  classificationProblemLabel,
  type ClassificationProblem,
} from "./news-filter-errors.ts";
import type { NewsFilterRules } from "./news-filter-rules.ts";
import type { NewExclusionTag } from "./exclusion-tag-suggestion.ts";

export type FilterArticleKey = { sourceId: string; articleKey: string };

export function filterArticleId({ sourceId, articleKey }: FilterArticleKey) {
  return JSON.stringify([sourceId, articleKey]);
}

export type FilterDecision = FilterArticleKey & {
  outcome: "keep" | "exclude" | "pending";
  pendingReason?: "insufficient_evidence" | "no_exclusion_tag";
  reason: string;
  tags: string[];
  evidence: ("title" | "summary" | "original")[];
  original?: { url: string; readAt: string };
};

export type ManualFilterDecision = FilterArticleKey & {
  filterRunId: string;
  outcome: "keep" | "exclude";
  reason: string;
  tags: string[];
  newTag?: NewExclusionTag;
};

export type ExclusionRuleEdit = NewExclusionTag & { enabled: boolean };

type FilterAttemptError = FilterArticleKey & {
  title: string;
  stage: "initial" | "original";
  attempt: number;
  requestNumber: number;
  problem: ClassificationProblem;
};

type FilterStatus = "running" | "stopped" | "failed" | "complete";
export type FilterRun = {
  id: string;
  searchRunId: string;
  status: FilterStatus;
  rules: NewsFilterRules;
  total: number;
  stopReason: string | null;
  modelUsage: ModelUsage | null;
};

export function newsFilterStore(
  db: DatabaseSync,
  transaction: <T>(write: () => T) => T,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS news_filter_runs (
      id TEXT PRIMARY KEY,
      search_run_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'stopped', 'failed', 'complete')),
      rules TEXT NOT NULL CHECK (json_valid(rules)),
      total INTEGER NOT NULL CHECK (total >= 0),
      stop_reason TEXT,
      model_usage TEXT CHECK (model_usage IS NULL OR json_valid(model_usage)),
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (search_run_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS news_filter_running
      ON news_filter_runs (search_run_id) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS news_filter_by_search ON news_filter_runs (search_run_id);
    CREATE TABLE IF NOT EXISTS news_filter_errors (
      filter_run_id TEXT NOT NULL REFERENCES news_filter_runs(id),
      request_number INTEGER NOT NULL CHECK (request_number > 0),
      source_id TEXT NOT NULL,
      article_key TEXT NOT NULL,
      title TEXT NOT NULL,
      stage TEXT NOT NULL CHECK (stage IN ('initial', 'original')),
      attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
      kind TEXT NOT NULL CHECK (kind IN ('http', 'network', 'timeout', 'invalid_response', 'provider')),
      http_status INTEGER,
      retry_result TEXT CHECK (retry_result IN ('recovered', 'failed')),
      occurred_at TEXT NOT NULL,
      PRIMARY KEY (filter_run_id, request_number),
      CHECK ((kind = 'http') = (http_status IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS news_filter_decisions (
      search_run_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      article_key TEXT NOT NULL,
      filter_run_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('keep', 'exclude', 'pending')),
      pending_reason TEXT,
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
      evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array'),
      original_url TEXT,
      original_read_at TEXT,
      decided_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (search_run_id, source_id, article_key),
      FOREIGN KEY (search_run_id, filter_run_id) REFERENCES news_filter_runs(search_run_id, id),
      CHECK ((outcome = 'pending') = (pending_reason IS NOT NULL)),
      CHECK (pending_reason IS NULL OR pending_reason IN ('insufficient_evidence', 'no_exclusion_tag')),
      CHECK ((outcome = 'exclude') = (json_array_length(tags) > 0)),
      CHECK ((original_url IS NULL) = (original_read_at IS NULL))
    );
    CREATE TABLE IF NOT EXISTS news_filter_overrides (
      search_run_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      article_key TEXT NOT NULL,
      filter_run_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('keep', 'exclude')),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
      new_tag TEXT CHECK (new_tag IS NULL OR json_type(new_tag) = 'object'),
      decided_at TEXT NOT NULL,
      ai_decision TEXT NOT NULL CHECK (json_valid(ai_decision)),
      PRIMARY KEY (search_run_id, source_id, article_key, filter_run_id),
      FOREIGN KEY (search_run_id, filter_run_id) REFERENCES news_filter_runs(search_run_id, id),
      CHECK ((outcome = 'exclude') = (json_array_length(tags) > 0))
    );
    CREATE TABLE IF NOT EXISTS news_filter_rule_edits (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      edits TEXT NOT NULL CHECK (json_type(edits) = 'array')
    );
    CREATE TABLE IF NOT EXISTS news_filter_previous_keeps (
      search_run_id TEXT PRIMARY KEY,
      filter_run_id TEXT NOT NULL REFERENCES news_filter_runs(id),
      article_ids TEXT NOT NULL CHECK (json_type(article_ids) = 'array')
    );
    CREATE TABLE IF NOT EXISTS news_filter_override_history (
      id INTEGER PRIMARY KEY,
      search_run_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      article_key TEXT NOT NULL,
      filter_run_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('keep', 'exclude')),
      reason TEXT NOT NULL,
      tags TEXT NOT NULL CHECK (json_type(tags) = 'array'),
      new_tag TEXT CHECK (new_tag IS NULL OR json_type(new_tag) = 'object'),
      decided_at TEXT NOT NULL,
      ai_decision TEXT NOT NULL CHECK (json_type(ai_decision) = 'object'),
      FOREIGN KEY (search_run_id, filter_run_id) REFERENCES news_filter_runs(search_run_id, id)
    );
    CREATE INDEX IF NOT EXISTS news_filter_override_history_by_search
      ON news_filter_override_history (search_run_id, decided_at);
  `);

  transaction(() => {
    const columns = db.prepare("PRAGMA table_info(news_filter_runs)").all();
    if (!columns.some(({ name }) => name === "model_usage")) {
      db.exec(
        "ALTER TABLE news_filter_runs ADD COLUMN model_usage TEXT CHECK (model_usage IS NULL OR json_valid(model_usage))",
      );
    }
    const overrideColumns = db
      .prepare("PRAGMA table_info(news_filter_overrides)")
      .all();
    if (!overrideColumns.some(({ name }) => name === "new_tag")) {
      db.exec(
        "ALTER TABLE news_filter_overrides ADD COLUMN new_tag TEXT CHECK (new_tag IS NULL OR json_type(new_tag) = 'object')",
      );
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS archive_news_filter_override
      AFTER UPDATE ON news_filter_overrides
      BEGIN
        INSERT INTO news_filter_override_history (
          search_run_id, source_id, article_key, filter_run_id, outcome,
          reason, tags, new_tag, decided_at, ai_decision
        )
        VALUES (
          OLD.search_run_id, OLD.source_id, OLD.article_key, OLD.filter_run_id,
          OLD.outcome, OLD.reason, OLD.tags, OLD.new_tag, OLD.decided_at, OLD.ai_decision
        );
      END;
    `);
  });

  function latest(searchRunId: string): FilterRun | undefined {
    const row = db
      .prepare(
        "SELECT * FROM news_filter_runs WHERE search_run_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(searchRunId);
    if (!row) return;
    return {
      id: String(row.id),
      searchRunId,
      rules: JSON.parse(String(row.rules)),
      status: row.status as FilterStatus,
      total: Number(row.total),
      stopReason: row.stop_reason as string | null,
      modelUsage:
        typeof row.model_usage === "string"
          ? (JSON.parse(row.model_usage) as ModelUsage)
          : null,
    };
  }

  function decisions(searchRunId: string) {
    return db
      .prepare(
        `
      SELECT decision.*, run.rules ->> '$.version' AS rule_version,
        manual.outcome AS manual_outcome, manual.reason AS manual_reason,
        manual.tags AS manual_tags, manual.new_tag AS manual_new_tag,
        manual.decided_at AS manual_decided_at
      FROM news_filter_decisions AS decision
      JOIN news_filter_runs AS run ON run.id = decision.filter_run_id
      LEFT JOIN news_filter_overrides AS manual
        ON manual.search_run_id = decision.search_run_id
        AND manual.source_id = decision.source_id
        AND manual.article_key = decision.article_key
        AND manual.filter_run_id = decision.filter_run_id
      WHERE decision.search_run_id = ?
      ORDER BY decision.source_id, decision.article_key
    `,
      )
      .all(searchRunId)
      .map((row) => ({
        sourceId: String(row.source_id),
        articleKey: String(row.article_key),
        filterRunId: String(row.filter_run_id),
        ruleVersion: String(row.rule_version),
        outcome: row.outcome as FilterDecision["outcome"],
        pendingReason:
          (row.pending_reason as FilterDecision["pendingReason"]) ?? undefined,
        reason: String(row.reason),
        tags: JSON.parse(String(row.tags)) as FilterDecision["tags"],
        evidence: JSON.parse(
          String(row.evidence),
        ) as FilterDecision["evidence"],
        original:
          row.original_url === null
            ? undefined
            : {
                url: String(row.original_url),
                readAt: String(row.original_read_at),
              },
        decidedAt: String(row.decided_at),
        manual:
          row.manual_outcome === null
            ? undefined
            : {
                outcome: row.manual_outcome as ManualFilterDecision["outcome"],
                reason: String(row.manual_reason),
                tags: JSON.parse(String(row.manual_tags)) as string[],
                ...(typeof row.manual_new_tag === "string" && {
                  newTag: JSON.parse(row.manual_new_tag) as NewExclusionTag,
                }),
                decidedAt: String(row.manual_decided_at),
              },
        effectiveOutcome: (row.manual_outcome ??
          row.outcome) as FilterDecision["outcome"],
      }));
  }

  function finish(
    id: string,
    status: Exclude<FilterStatus, "running">,
    stopReason: string | null = null,
  ) {
    db.prepare(
      `
      UPDATE news_filter_runs SET status = ?, stop_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'running'
    `,
    ).run(status, stopReason, id);
  }

  function ruleSettings(base: NewsFilterRules) {
    const row = db
      .prepare("SELECT revision, edits FROM news_filter_rule_edits")
      .get();
    const revision = Number(row?.revision ?? 0);
    const edits = row
      ? (JSON.parse(String(row.edits)) as ExclusionRuleEdit[])
      : [];
    const tags = new Map(Object.entries(base.tags));
    for (const edit of edits) {
      if (edit.enabled) tags.set(edit.name, edit.description);
      else tags.delete(edit.name);
    }
    return {
      revision,
      edits: edits.map((edit) => ({
        ...edit,
        custom: !Object.hasOwn(base.tags, edit.name),
      })),
      rules: {
        ...base,
        version: revision ? base.version + "." + revision : base.version,
        tags: Object.fromEntries(tags),
      },
    };
  }

  function saveRuleEdit(
    base: NewsFilterRules,
    edit: ExclusionRuleEdit,
    revision: number,
  ) {
    const current = ruleSettings(base);
    if (current.revision !== revision) return false;
    const edits = current.edits
      .filter(({ name }) => name !== edit.name)
      .map(({ name, description, enabled }) => ({
        name,
        description,
        enabled,
      }));
    edits.push(edit);
    db.prepare(
      `
      INSERT INTO news_filter_rule_edits (id, revision, edits) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, edits = excluded.edits
    `,
    ).run(revision + 1, JSON.stringify(edits));
    return true;
  }

  function effectiveKeeps(searchRunId: string, filterRunId: string) {
    return new Set(
      decisions(searchRunId)
        .filter(
          (item) =>
            item.filterRunId === filterRunId &&
            item.effectiveOutcome === "keep",
        )
        .map(filterArticleId),
    );
  }

  return {
    latest,
    decisions,
    ruleSettings,
    updateRule(
      base: NewsFilterRules,
      edit: ExclusionRuleEdit,
      revision: number,
    ) {
      return transaction(() => saveRuleEdit(base, edit, revision));
    },
    completedKeeps(searchRunId: string, expectedFilterRunId: string) {
      return transaction(() => {
        const run = latest(searchRunId);
        if (run?.status !== "complete" || run.id !== expectedFilterRunId)
          return;
        return effectiveKeeps(searchRunId, run.id);
      });
    },
    latestCompletedKeeps(searchRunId: string) {
      const run = latest(searchRunId);
      if (run?.status === "complete")
        return effectiveKeeps(searchRunId, run.id);
      const saved = db
        .prepare(
          "SELECT article_ids FROM news_filter_previous_keeps WHERE search_run_id = ?",
        )
        .get(searchRunId);
      if (saved)
        return new Set(JSON.parse(String(saved.article_ids)) as string[]);
    },
    previousOverrides(searchRunId: string) {
      return db
        .prepare(
          `
        WITH previous AS (
          SELECT manual.source_id, manual.article_key, manual.outcome,
            manual.reason, manual.tags, manual.new_tag, manual.decided_at, manual.ai_decision,
            NULL AS history_id
          FROM news_filter_overrides AS manual
          JOIN news_filter_decisions AS decision
            ON decision.search_run_id = manual.search_run_id
            AND decision.source_id = manual.source_id
            AND decision.article_key = manual.article_key
          WHERE manual.search_run_id = ? AND manual.filter_run_id <> decision.filter_run_id
          UNION ALL
          SELECT source_id, article_key, outcome, reason, tags, new_tag, decided_at, ai_decision,
            id AS history_id
          FROM news_filter_override_history
          WHERE search_run_id = ?
        )
        SELECT * FROM previous
        ORDER BY decided_at DESC, history_id IS NULL DESC, history_id DESC, source_id, article_key
      `,
        )
        .all(searchRunId, searchRunId)
        .map((row) => ({
          sourceId: String(row.source_id),
          articleKey: String(row.article_key),
          outcome: row.outcome as ManualFilterDecision["outcome"],
          reason: String(row.reason),
          tags: JSON.parse(String(row.tags)) as string[],
          ...(typeof row.new_tag === "string" && {
            newTag: JSON.parse(row.new_tag) as NewExclusionTag,
          }),
          decidedAt: String(row.decided_at),
          ai: JSON.parse(String(row.ai_decision)) as {
            outcome: FilterDecision["outcome"];
            reason: string;
            tags?: string[];
          },
        }));
    },
    saveOverride(
      searchRunId: string,
      {
        sourceId,
        articleKey,
        filterRunId,
        outcome,
        reason,
        tags,
        newTag,
      }: ManualFilterDecision,
      base: NewsFilterRules,
      revision: number,
      edit?: ExclusionRuleEdit,
      manualDecidedAt?: string | null,
    ) {
      return transaction(() => {
        if (ruleSettings(base).revision !== revision) return "rules_changed";
        const saved =
          db
            .prepare(
              `
          INSERT INTO news_filter_overrides (
            search_run_id, source_id, article_key, filter_run_id, outcome,
            reason, tags, new_tag, decided_at, ai_decision
          )
          SELECT search_run_id, source_id, article_key, filter_run_id, ?, ?, ?, ?, ?,
            json_object(
              'outcome', outcome, 'pendingReason', pending_reason, 'reason', reason, 'tags', json(tags),
              'evidence', json(evidence), 'originalUrl', original_url,
              'originalReadAt', original_read_at, 'decidedAt', decided_at
            )
          FROM news_filter_decisions
          WHERE search_run_id = ? AND source_id = ? AND article_key = ?
            AND filter_run_id = ?
            AND (? = 0 OR ? IS (
              SELECT manual.decided_at FROM news_filter_overrides AS manual
              WHERE manual.search_run_id = news_filter_decisions.search_run_id
                AND manual.source_id = news_filter_decisions.source_id
                AND manual.article_key = news_filter_decisions.article_key
                AND manual.filter_run_id = news_filter_decisions.filter_run_id
            ))
          ON CONFLICT (search_run_id, source_id, article_key, filter_run_id) DO UPDATE SET
            outcome = excluded.outcome, reason = excluded.reason, tags = excluded.tags,
            new_tag = excluded.new_tag, decided_at = excluded.decided_at
        `,
            )
            .run(
              outcome,
              reason,
              JSON.stringify(tags),
              newTag ? JSON.stringify(newTag) : null,
              new Date().toISOString(),
              searchRunId,
              sourceId,
              articleKey,
              filterRunId,
              Number(manualDecidedAt !== undefined),
              manualDecidedAt ?? null,
            ).changes !== 0;
        if (!saved) return "decision_changed";
        const previous = db
          .prepare(
            `
          SELECT article_ids FROM news_filter_previous_keeps
          WHERE search_run_id = ? AND filter_run_id = ?
        `,
          )
          .get(searchRunId, filterRunId);
        if (previous) {
          const ids = new Set(
            JSON.parse(String(previous.article_ids)) as string[],
          );
          const articleId = filterArticleId({ sourceId, articleKey });
          if (outcome === "keep") ids.add(articleId);
          else ids.delete(articleId);
          db.prepare(
            "UPDATE news_filter_previous_keeps SET article_ids = ? WHERE search_run_id = ?",
          ).run(JSON.stringify([...ids]), searchRunId);
        }
        if (edit) saveRuleEdit(base, edit, revision);
        return "saved";
      });
    },
    begin(
      searchRunId: string,
      action: "start" | "resume" | "rerun",
      base: NewsFilterRules,
      total: number,
    ) {
      return transaction(() => {
        const previous = latest(searchRunId);
        if (previous?.status === "running") return;
        if (action === "resume") {
          if (!previous || previous.status === "complete") return;
          db.prepare(
            `
            UPDATE news_filter_runs SET status = 'running', stop_reason = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `,
          ).run(previous.id);
          return { ...previous, status: "running" as const, stopReason: null };
        }
        if (action === "start" && previous) return;
        if (previous?.status === "complete") {
          db.prepare(
            `
            INSERT INTO news_filter_previous_keeps (search_run_id, filter_run_id, article_ids)
            VALUES (?, ?, ?) ON CONFLICT (search_run_id) DO UPDATE SET
              filter_run_id = excluded.filter_run_id, article_ids = excluded.article_ids
          `,
          ).run(
            searchRunId,
            previous.id,
            JSON.stringify([...effectiveKeeps(searchRunId, previous.id)]),
          );
        }
        const { rules } = ruleSettings(base);
        const id = randomUUID();
        db.prepare(
          `
          INSERT INTO news_filter_runs (id, search_run_id, status, rules, total)
          VALUES (?, ?, 'running', ?, ?)
        `,
        ).run(id, searchRunId, JSON.stringify(rules), total);
        return {
          id,
          modelUsage: null,
          searchRunId,
          status: "running" as const,
          rules,
          total,
          stopReason: null,
        };
      });
    },
    errors(runId: string) {
      return db
        .prepare(
          `
        SELECT * FROM news_filter_errors WHERE filter_run_id = ? ORDER BY request_number
      `,
        )
        .all(runId)
        .map((row) => {
          const problem: ClassificationProblem =
            row.kind === "http"
              ? { kind: "http", httpStatus: Number(row.http_status) }
              : {
                  kind: row.kind as Exclude<
                    ClassificationProblem["kind"],
                    "http"
                  >,
                };
          return {
            ...problem,
            title: String(row.title),
            sourceId: String(row.source_id),
            articleKey: String(row.article_key),
            stage: String(row.stage),
            attempt: Number(row.attempt),
            requestNumber: Number(row.request_number),
            reason: classificationProblemLabel(problem),
            retryResult: row.retry_result,
            occurredAt: String(row.occurred_at),
          };
        });
    },
    saveError(runId: string, error: FilterAttemptError) {
      db.prepare(
        `
        INSERT INTO news_filter_errors (
          filter_run_id, request_number, source_id, article_key, title,
          stage, attempt, kind, http_status, occurred_at
        )
        SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM news_filter_runs
        WHERE id = ? AND status = 'running'
      `,
      ).run(
        error.requestNumber,
        error.sourceId,
        error.articleKey,
        error.title,
        error.stage,
        error.attempt,
        error.problem.kind,
        error.problem.httpStatus ?? null,
        new Date().toISOString(),
        runId,
      );
    },
    saveRetryResult(
      runId: string,
      requestNumber: number,
      result: "recovered" | "failed",
    ) {
      db.prepare(
        `
        UPDATE news_filter_errors SET retry_result = ?
        WHERE filter_run_id = ? AND request_number = ?
          AND EXISTS (SELECT 1 FROM news_filter_runs WHERE id = ? AND status = 'running')
      `,
      ).run(result, runId, requestNumber, runId);
    },
    saveUsage(id: string, usage: ModelUsage) {
      db.prepare(
        `
        UPDATE news_filter_runs SET model_usage = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'running'
      `,
      ).run(JSON.stringify(usage), id);
    },
    save(run: FilterRun, decision: FilterDecision) {
      return (
        db
          .prepare(
            `
        INSERT INTO news_filter_decisions (
          search_run_id, source_id, article_key, filter_run_id, outcome, pending_reason,
          reason, tags, evidence, original_url, original_read_at
        )
        SELECT search_run_id, ?, ?, id, ?, ?, ?, ?, ?, ?, ?
        FROM news_filter_runs WHERE id = ? AND status = 'running'
        ON CONFLICT (search_run_id, source_id, article_key) DO UPDATE SET
          filter_run_id = excluded.filter_run_id, outcome = excluded.outcome,
          pending_reason = excluded.pending_reason, reason = excluded.reason, tags = excluded.tags,
          evidence = excluded.evidence, original_url = excluded.original_url,
          original_read_at = excluded.original_read_at, decided_at = CURRENT_TIMESTAMP
      `,
          )
          .run(
            decision.sourceId,
            decision.articleKey,
            decision.outcome,
            decision.pendingReason ?? null,
            decision.reason,
            JSON.stringify(decision.tags),
            JSON.stringify(decision.evidence),
            decision.original?.url ?? null,
            decision.original?.readAt ?? null,
            run.id,
          ).changes !== 0
      );
    },
    finish,
    recoverInterrupted() {
      db.prepare(
        `
        UPDATE news_filter_runs SET status = 'stopped', stop_reason = '服務停止，請繼續篩選。',
          updated_at = CURRENT_TIMESTAMP WHERE status = 'running'
      `,
      ).run();
    },
  };
}
