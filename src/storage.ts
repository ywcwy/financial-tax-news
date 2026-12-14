import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  preparePublicationWriter,
  type PublicationHit,
  type PublicationItem,
  type PublicationObservations,
} from "./publications.ts";
import type {
  Publisher,
  RunSource,
  SearchEvidence,
  ToolOutcome,
} from "./tools/search-tool.ts";
import type {
  FollowUp,
  ListedItem,
  SearchItem,
  SearchWindow,
} from "./search.ts";

import { newsFilterStore } from "./news-filter-store.ts";

type SourceProgress = RunSource & {
  status: "pending" | "running" | ToolOutcome["status"];
  stopReason: ToolOutcome["stopReason"] | null;
  lastPage: number | null;
};

// CLI and HTTP may run on different hosts. An expiring lease lets either
// share the database without depending on the other process's PID namespace.
const cliLeaseDuration = 60_000;
export const cliLeaseRenewalInterval = 15_000;

export function openSearchStore(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;",
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_runs (
        id TEXT PRIMARY KEY,
        source_url TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'running',
        stop_reason TEXT,
        origin TEXT NOT NULL DEFAULT 'service',
        cli_lease_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS search_pages (
        run_id TEXT NOT NULL REFERENCES search_runs(id),
        requested_page INTEGER NOT NULL,
        evidence TEXT NOT NULL CHECK (json_valid(evidence)),
        PRIMARY KEY (run_id, requested_page)
      );
      CREATE TABLE IF NOT EXISTS search_artifacts (
        run_id TEXT PRIMARY KEY REFERENCES search_runs(id),
        report TEXT NOT NULL,
        results TEXT NOT NULL CHECK (json_valid(results))
      );
      CREATE TABLE IF NOT EXISTS search_run_sources (
        run_id TEXT NOT NULL REFERENCES search_runs(id),
        source_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        section TEXT,
        url TEXT NOT NULL,
        government_department TEXT,
        publisher TEXT CHECK (publisher IS NULL OR json_valid(publisher)),
        status TEXT NOT NULL DEFAULT 'pending',
        stop_reason TEXT,
        PRIMARY KEY (run_id, source_id),
        UNIQUE (run_id, position)
      );
      CREATE TABLE IF NOT EXISTS search_source_evidence (
        run_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        evidence TEXT NOT NULL CHECK (json_valid(evidence)),
        PRIMARY KEY (run_id, source_id, sequence),
        FOREIGN KEY (run_id, source_id) REFERENCES search_run_sources(run_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS publications (
        source_id TEXT NOT NULL,
        article_key TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        publication_date TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_run_id TEXT NOT NULL,
        content_tags_checked INTEGER NOT NULL DEFAULT 0,
        description TEXT,
        PRIMARY KEY (source_id, article_key)
      );
      -- Backfilled hits may refer to an execution in a read-only archive.
      CREATE TABLE IF NOT EXISTS publication_hits (
        run_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        article_key TEXT NOT NULL,
        keywords TEXT NOT NULL CHECK (json_valid(keywords)),
        PRIMARY KEY (run_id, source_id, article_key),
        FOREIGN KEY (source_id, article_key) REFERENCES publications(source_id, article_key)
      );
      CREATE TABLE IF NOT EXISTS publication_tags (
        source_id TEXT NOT NULL,
        article_key TEXT NOT NULL,
        keyword TEXT NOT NULL,
        PRIMARY KEY (source_id, article_key, keyword),
        FOREIGN KEY (source_id, article_key) REFERENCES publications(source_id, article_key)
      );
      CREATE TABLE IF NOT EXISTS news_embeddings (
        model TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        vector TEXT NOT NULL CHECK (json_valid(vector)),
        PRIMARY KEY (model, input_hash)
      );
      -- A search run can also live in a read-only archive.
      CREATE TABLE IF NOT EXISTS search_event_results (
        run_id TEXT PRIMARY KEY,
        result TEXT NOT NULL CHECK (json_valid(result))
      );
    `);
    if (
      !db
        .prepare("PRAGMA table_info(search_run_sources)")
        .all()
        .some(({ name }) => name === "publisher")
    ) {
      db.exec(
        "ALTER TABLE search_run_sources ADD COLUMN publisher TEXT CHECK (publisher IS NULL OR json_valid(publisher))",
      );
    }
    if (
      !db
        .prepare("PRAGMA table_info(search_run_sources)")
        .all()
        .some(({ name }) => name === "section")
    ) {
      db.exec("ALTER TABLE search_run_sources ADD COLUMN section TEXT");
    }
    const runColumns = db.prepare("PRAGMA table_info(search_runs)").all();
    if (!runColumns.some(({ name }) => name === "started_at")) {
      db.exec("ALTER TABLE search_runs ADD COLUMN started_at TEXT");
    }
    if (!runColumns.some(({ name }) => name === "origin")) {
      db.exec(
        "ALTER TABLE search_runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'service'",
      );
    }
    if (!runColumns.some(({ name }) => name === "cli_lease_until")) {
      db.exec("ALTER TABLE search_runs ADD COLUMN cli_lease_until INTEGER");
    }
    const publicationColumns = db
      .prepare("PRAGMA table_info(publications)")
      .all();
    if (
      !publicationColumns.some(({ name }) => name === "content_tags_checked")
    ) {
      db.exec(
        "ALTER TABLE publications ADD COLUMN content_tags_checked INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!publicationColumns.some(({ name }) => name === "description")) {
      db.exec("ALTER TABLE publications ADD COLUMN description TEXT");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.close();
    throw error;
  }

  function transaction<T>(write: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = write();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const reader = readSearchStore(db);
  const writePublications = preparePublicationWriter(db);

  return {
    newsFilter: newsFilterStore(db, transaction),
    createRun(
      window: SearchWindow,
      sources: RunSource[],
      origin: "cli" | "service",
    ) {
      const id = randomUUID();
      transaction(() => {
        db.prepare(
          "INSERT INTO search_runs (id, source_url, start_date, end_date, time_zone, started_at, origin, cli_lease_until) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'), ?, ?)",
        ).run(
          id,
          sources[0].url,
          window.start,
          window.end,
          window.timeZone,
          origin,
          origin === "cli" ? Date.now() + cliLeaseDuration : null,
        );
        const addSource = db.prepare(`
          INSERT INTO search_run_sources (run_id, source_id, position, name, section, url, publisher)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        sources.forEach((source, position) =>
          addSource.run(
            id,
            source.id,
            position,
            source.name,
            source.section ?? null,
            source.url,
            source.publisher && JSON.stringify(source.publisher),
          ),
        );
      });
      return id;
    },
    saveSourceProgress(
      id: string,
      sourceId: string,
      status: SourceProgress["status"],
      stopReason: SourceProgress["stopReason"] = null,
    ) {
      const progress = db
        .prepare(
          `
        UPDATE search_run_sources SET status = ?, stop_reason = ?
        WHERE run_id = ? AND source_id = ?
          AND EXISTS (SELECT 1 FROM search_runs WHERE id = run_id AND status = 'running')
      `,
        )
        .run(status, stopReason, id, sourceId);
      if (!progress.changes)
        throw new Error(`搜尋執行 ${id} 已停止，無法更新來源狀態。`);
    },
    recordEvidence(
      id: string,
      sourceId: string,
      sequence: number,
      evidence: SearchEvidence,
    ) {
      const checkpoint = db
        .prepare(
          `
        INSERT INTO search_source_evidence
        SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM search_runs WHERE id = ? AND status = 'running')
      `,
        )
        .run(id, sourceId, sequence, JSON.stringify(evidence), id);
      if (!checkpoint.changes)
        throw new Error(`搜尋執行 ${id} 已停止，無法寫入查詢紀錄。`);
    },
    readEvidence(id: string, sourceId?: string): SearchEvidence[] {
      const records =
        sourceId === undefined
          ? db
              .prepare(
                "SELECT evidence FROM search_pages WHERE run_id = ? ORDER BY requested_page",
              )
              .all(id)
          : db
              .prepare(
                `
            SELECT evidence FROM search_source_evidence
            WHERE run_id = ? AND source_id = ? ORDER BY sequence
          `,
              )
              .all(id, sourceId);
      return records.map(({ evidence }) =>
        readStoredEvidence(String(evidence)),
      );
    },
    runningRuns() {
      return db
        .prepare(
          `SELECT id FROM search_runs WHERE status = 'running'
           AND (origin = 'service' OR COALESCE(cli_lease_until, 0) <= ?)`,
        )
        .all(Date.now())
        .flatMap((row) => reader.getRun(String(row.id)) ?? []);
    },
    renewCliLease(id: string) {
      const now = Date.now();
      db.prepare(
        `UPDATE search_runs SET cli_lease_until = ?
                  WHERE id = ? AND status = 'running' AND cli_lease_until > ?`,
      ).run(now + cliLeaseDuration, id, now);
    },
    finalize(
      id: string,
      status: ToolOutcome["status"],
      stopReason: ToolOutcome["stopReason"] | null,
      artifacts: { report: string; json: string },
      sources: Pick<SourceProgress, "id" | "status" | "stopReason">[],
      items: PublicationItem[],
      exportDirectory?: string,
    ) {
      const exports = exportDirectory
        ? Object.entries({
            "search-report.md": artifacts.report,
            "search-results.json": artifacts.json,
          }).map(([name, content]) => {
            const path = join(exportDirectory, name);
            return { path, content, temp: `${path}.${id}.tmp` };
          })
        : [];
      try {
        transaction(() => {
          for (const file of exports)
            writeFileSync(file.temp, file.content, { flag: "wx" });
          db.prepare("INSERT INTO search_artifacts VALUES (?, ?, ?)").run(
            id,
            artifacts.report,
            artifacts.json,
          );
          writePublications({
            runId: id,
            startedAt: reader.getRun(id)?.startedAt ?? null,
            items,
          });
          const finishSource = db.prepare(`
            UPDATE search_run_sources SET status = ?, stop_reason = ? WHERE run_id = ? AND source_id = ?
          `);
          for (const source of sources)
            finishSource.run(source.status, source.stopReason, id, source.id);
          db.prepare(
            "UPDATE search_runs SET status = ?, stop_reason = ? WHERE id = ?",
          ).run(status, stopReason, id);
          for (const file of exports) renameSync(file.temp, file.path);
        });
      } finally {
        for (const file of exports) rmSync(file.temp, { force: true });
      }
    },
    failRun(id: string) {
      db.prepare(
        "UPDATE search_runs SET status = 'failed', stop_reason = 'internal_error' WHERE id = ? AND status = 'running'",
      ).run(id);
    },
    importPublications(runs: PublicationObservations[]) {
      return transaction(() => runs.map(writePublications));
    },
    getNewsBatch(
      window: SearchWindow,
      sources: readonly { id: string; official: boolean }[],
    ) {
      return db
        .prepare(
          `
        SELECT p.source_id, p.article_key, p.title, p.url, p.publication_date,
          COALESCE(p.description, (
            SELECT item.value ->> '$.description'
            FROM search_artifacts AS artifact,
              json_each(COALESCE(artifact.results -> '$.items', artifact.results -> '$.announcements')) AS item
            WHERE artifact.run_id = p.observed_run_id AND item.value ->> '$.url' = p.url
              AND (item.value ->> '$.source.id' IS NULL OR item.value ->> '$.source.id' = p.source_id)
            LIMIT 1
          )) AS description,
          (SELECT json_group_array(keyword) FROM publication_tags
            WHERE source_id = p.source_id AND article_key = p.article_key) AS tags
        FROM json_each(?) AS selected
        JOIN publications AS p ON p.source_id = selected.value ->> '$.id'
        WHERE p.publication_date BETWEEN ? AND ?
          AND (selected.value ->> '$.official' = 0 OR EXISTS (
            SELECT 1 FROM publication_tags
            WHERE source_id = p.source_id AND article_key = p.article_key
          ))
        ORDER BY p.url, p.source_id, p.article_key
      `,
        )
        .all(JSON.stringify(sources), window.start, window.end)
        .map((row) => ({
          sourceId: String(row.source_id),
          articleKey: String(row.article_key),
          title: String(row.title),
          url: String(row.url),
          publicationDate: String(row.publication_date),
          description:
            typeof row.description === "string" ? row.description : undefined,
          contentTags: JSON.parse(String(row.tags)) as string[],
        }));
    },
    getNewsEmbedding(model: string, inputHash: string): unknown {
      const row = db
        .prepare(
          "SELECT vector FROM news_embeddings WHERE model = ? AND input_hash = ?",
        )
        .get(model, inputHash);
      return row && JSON.parse(String(row.vector));
    },
    saveNewsEmbedding(model: string, inputHash: string, vector: number[]) {
      db.prepare(
        "INSERT INTO news_embeddings VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      ).run(model, inputHash, JSON.stringify(vector));
    },
    getSearchEventResult(runId: string): unknown {
      const row = db
        .prepare("SELECT result FROM search_event_results WHERE run_id = ?")
        .get(runId);
      return row ? JSON.parse(String(row.result)) : null;
    },
    saveSearchEventResult(runId: string, result: unknown) {
      db.prepare(
        `INSERT INTO search_event_results (run_id, result) VALUES (?, ?)
         ON CONFLICT (run_id) DO UPDATE SET result = excluded.result`,
      ).run(runId, JSON.stringify(result));
    },
    getPublicationHits(
      runId: string,
      withDescriptions = false,
    ): PublicationHit[] {
      return db
        .prepare(
          `
          SELECT hit.source_id, hit.article_key, p.title, p.url, p.publication_date, hit.keywords, p.description,
            CASE WHEN p.content_tags_checked THEN (SELECT json_group_array(keyword) FROM publication_tags AS tag
              WHERE tag.source_id = hit.source_id AND tag.article_key = hit.article_key) END AS content_tags
          FROM publication_hits AS hit
          JOIN publications AS p USING (source_id, article_key)
          WHERE hit.run_id = ?
          ORDER BY hit.rowid
        `,
        )
        .all(runId)
        .map((row) => ({
          sourceId: String(row.source_id),
          articleKey: String(row.article_key),
          title: String(row.title),
          url: String(row.url),
          publicationDate: String(row.publication_date),
          keywords: JSON.parse(String(row.keywords)) as string[],
          ...(withDescriptions &&
            typeof row.description === "string" && {
              description: row.description,
            }),
          contentTags:
            typeof row.content_tags === "string"
              ? (JSON.parse(row.content_tags) as string[])
              : undefined,
        }));
    },
    ...reader,
    close() {
      db.close();
    },
  };
}

export interface RunSummary {
  runId: string;
  window: SearchWindow;
  startedAt: string | null;
  status: string;
  stopReason: string | null;
  sources: Pick<RunSource, "id" | "name" | "url">[];
}

function describeRun(
  row: Record<string, SQLOutputValue>,
): Omit<RunSummary, "sources"> {
  const started = typeof row.started_at === "string" ? row.started_at : null;
  return {
    runId: String(row.id),
    window: {
      start: String(row.start_date),
      end: String(row.end_date),
      timeZone: String(row.time_zone),
    },
    startedAt:
      started && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(started)
        ? started.replace(" ", "T") + "Z"
        : null,
    status: String(row.status),
    stopReason: typeof row.stop_reason === "string" ? row.stop_reason : null,
  };
}

export function readSearchStore(db: DatabaseSync) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(({ name }) => name),
  );
  const sourceColumns = new Set(
    db
      .prepare("PRAGMA table_info(search_run_sources)")
      .all()
      .map(({ name }) => name),
  );
  const lastPage = tables.has("search_pages")
    ? "(SELECT MAX(json_extract(evidence, '$.requested')) FROM search_pages WHERE run_id = search_runs.id)"
    : "NULL";
  const sourceLastPage = tables.has("search_source_evidence")
    ? "(SELECT MAX(json_extract(evidence, '$.requested')) FROM search_source_evidence WHERE run_id = source.run_id AND source_id = source.source_id)"
    : "NULL";

  const summarySources = sourceColumns.size
    ? `(SELECT json_group_array(json_object('id', source_id, 'name', name, 'url', url))
         FROM (SELECT source_id, name, url FROM search_run_sources
               WHERE run_id = search_runs.id ORDER BY position))`
    : "'[]'";

  function getRun(id: string) {
    const row = db
      .prepare(
        `
      SELECT *, ${lastPage} AS last_page
      FROM search_runs WHERE id = ?
    `,
      )
      .get(id);
    if (!row) return undefined;
    const sources = sourceColumns.size
      ? db
          .prepare(
            `
      SELECT source.*, ${sourceLastPage} AS last_page
      FROM search_run_sources AS source WHERE run_id = ? ORDER BY position
    `,
          )
          .all(id)
          .map((source): SourceProgress => ({
            id: String(source.source_id),
            name: String(source.name),
            url: String(source.url),
            ...(typeof source.section === "string" && {
              section: source.section,
            }),
            publisher:
              typeof source.publisher === "string"
                ? (JSON.parse(source.publisher) as Publisher)
                : typeof source.government_department === "string"
                  ? { kind: "government", name: source.government_department }
                  : null,
            status: source.status as SourceProgress["status"],
            stopReason: source.stop_reason as SourceProgress["stopReason"],
            lastPage: source.last_page as number | null,
          }))
      : [];
    return {
      ...describeRun(row),
      sourceUrl: sources.length > 1 ? null : String(row.source_url),
      lastPage: sources.length === 1 ? sources[0].lastPage : row.last_page,
      sources,
    };
  }

  return {
    getRun,
    listRuns(): RunSummary[] {
      return db
        .prepare(
          `SELECT *, ${summarySources} AS sources FROM search_runs ORDER BY rowid DESC`,
        )
        .all()
        .map((row) => ({
          ...describeRun(row),
          sources: JSON.parse(String(row.sources)) as RunSummary["sources"],
        }));
    },
    getArtifacts(id: string) {
      if (!tables.has("search_artifacts")) return undefined;
      const row = db
        .prepare(
          "SELECT report, results FROM search_artifacts WHERE run_id = ?",
        )
        .get(id);
      if (row) return { report: String(row.report), json: String(row.results) };
    },
  };
}

function readStoredEvidence(json: string): SearchEvidence {
  const saved = JSON.parse(json) as
    | SearchEvidence
    | {
        announcements: SearchItem[];
        followUps: (FollowUp & { announcement?: ListedItem })[];
      };
  if ("items" in saved) return saved;
  const { announcements, followUps, ...details } = saved;
  return {
    ...details,
    items: announcements,
    followUps: followUps.map(
      ({ announcement, item = announcement, ...followUp }) => ({
        ...followUp,
        ...(item && { item }),
      }),
    ),
  };
}
