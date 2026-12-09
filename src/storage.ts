import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

type SourceProgress = RunSource & {
  status: "pending" | "running" | ToolOutcome["status"];
  stopReason: ToolOutcome["stopReason"] | null;
  lastPage: number | null;
};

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
        stop_reason TEXT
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

  function getRun(id: string) {
    const row = db
      .prepare(
        `
      SELECT id, source_url, start_date, end_date, time_zone, status, stop_reason,
        (SELECT MAX(json_extract(evidence, '$.requested'))
         FROM search_pages WHERE run_id = search_runs.id) AS last_page
      FROM search_runs WHERE id = ?
    `,
      )
      .get(id);
    if (!row) return undefined;
    const sources = db
      .prepare(
        `
      SELECT source_id, name, section, url, publisher, government_department, status, stop_reason,
        (SELECT MAX(json_extract(evidence, '$.requested'))
         FROM search_source_evidence AS evidence
         WHERE evidence.run_id = source.run_id AND evidence.source_id = source.source_id) AS last_page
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
      }));
    return {
      runId: id,
      sourceUrl: sources.length > 1 ? null : row.source_url,
      window: {
        start: String(row.start_date),
        end: String(row.end_date),
        timeZone: String(row.time_zone),
      },
      status: row.status,
      stopReason: row.stop_reason,
      lastPage: sources.length === 1 ? sources[0].lastPage : row.last_page,
      sources,
    };
  }

  return {
    createRun(window: SearchWindow, sources: RunSource[]) {
      const id = randomUUID();
      transaction(() => {
        db.prepare(
          "INSERT INTO search_runs (id, source_url, start_date, end_date, time_zone) VALUES (?, ?, ?, ?, ?)",
        ).run(id, sources[0].url, window.start, window.end, window.timeZone);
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
      db.prepare(
        `
        UPDATE search_run_sources SET status = ?, stop_reason = ?
        WHERE run_id = ? AND source_id = ?
      `,
      ).run(status, stopReason, id, sourceId);
    },
    recordEvidence(
      id: string,
      sourceId: string,
      sequence: number,
      evidence: SearchEvidence,
    ) {
      db.prepare("INSERT INTO search_source_evidence VALUES (?, ?, ?, ?)").run(
        id,
        sourceId,
        sequence,
        JSON.stringify(evidence),
      );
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
        .prepare("SELECT id FROM search_runs WHERE status = 'running'")
        .all()
        .flatMap((row) => getRun(String(row.id)) ?? []);
    },
    finalize(
      id: string,
      status: ToolOutcome["status"],
      stopReason: ToolOutcome["stopReason"] | null,
      artifacts: { report: string; json: string },
      sources: Pick<SourceProgress, "id" | "status" | "stopReason">[],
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
    getRun,
    getArtifacts(id: string) {
      const row = db
        .prepare(
          "SELECT report, results FROM search_artifacts WHERE run_id = ?",
        )
        .get(id);
      if (row) return { report: String(row.report), json: String(row.results) };
    },
    close() {
      db.close();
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
