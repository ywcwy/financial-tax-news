import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const migration = fileURLToPath(
  new URL("../src/migrate-publications.ts", import.meta.url),
);
const source = {
  id: "news",
  name: "財政部",
  url: "https://www.mof.gov.tw/multiplehtml/384fb3077bb349ea973e7fc6f13b6974",
};
const oldId = "00000000-0000-4000-8000-000000000001";
const recentId = "00000000-0000-4000-8000-000000000002";
const jsonId = "00000000-0000-4000-8000-000000000003";
const window = {
  start: "2026-12-01",
  end: "2026-12-08",
  timeZone: "Asia/Taipei",
};

function announcement(title: string, cntId = "first") {
  return {
    title,
    url: `https://www.mof.gov.tw/singlehtml/category?cntId=${cntId}`,
    publicationDate: "2026-12-05",
  };
}

function legacyStore(
  path: string,
  id: string,
  startedAt: string,
  json: string,
) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE search_runs (
        id TEXT PRIMARY KEY, source_url TEXT, start_date TEXT, end_date TEXT,
        time_zone TEXT, started_at TEXT, status TEXT, stop_reason TEXT
      );
      CREATE TABLE search_artifacts (run_id TEXT PRIMARY KEY, report TEXT, results TEXT);
    `);
    db.prepare(
      "INSERT INTO search_runs VALUES (?, ?, ?, ?, ?, ?, 'complete', NULL)",
    ).run(id, source.url, window.start, window.end, window.timeZone, startedAt);
    db.prepare(
      "INSERT INTO search_artifacts VALUES (?, 'saved report', ?)",
    ).run(id, json);
  } finally {
    db.close();
  }
}

function runMigration(data: string, output: string, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", migration, ...args],
    {
      env: { ...process.env, DATA_DIR: data, OUTPUT_DIR: output },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.ifError(result.error);
  return result;
}

test("migration previews and backfills saved outputs without rewriting them; repeating is safe", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tax-radar-publication-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const output = join(root, "output");
  const archive = join(output, "archive");
  const standalone = join(output, "json-only");
  for (const folder of [data, archive, standalone])
    mkdirSync(folder, { recursive: true });
  const destination = join(data, "search.sqlite");
  const archivedDb = join(archive, "search.sqlite");
  const duplicateJson = join(archive, "search-results.json");
  const standaloneJson = join(standalone, "search-results.json");

  const latest = JSON.stringify({
    runId: recentId,
    window,
    status: "complete",
    items: [
      { ...announcement("更新標題"), source: { ...source, id: "mof-news" } },
    ],
  });
  const older = JSON.stringify({
    runId: oldId,
    window,
    status: "complete",
    announcements: [
      { ...announcement("舊標題"), source: { id: "legacy" } },
      announcement("另一篇", "second"),
    ],
  });
  legacyStore(destination, recentId, "2026-12-08 12:00:00", latest);
  legacyStore(archivedDb, oldId, "2026-12-07 12:00:00", older);
  writeFileSync(
    duplicateJson,
    JSON.stringify({
      runId: oldId,
      window,
      status: "complete",
      source,
      announcements: [announcement("應由 SQLite 優先", "only-json-copy")],
    }),
  );
  writeFileSync(
    standaloneJson,
    JSON.stringify({
      runId: jsonId,
      window,
      status: "partial",
      items: [
        {
          ...announcement("JSON-only", "third"),
          source: { ...source, id: "mof-news" },
        },
        announcement("來源不明", "unresolved"),
      ],
    }),
  );

  function run(...args: string[]) {
    const result = runMigration(data, output, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const originals = [destination, archivedDb, duplicateJson, standaloneJson];
  const bytes = originals.map((path) => readFileSync(path));
  assert.deepEqual(run(), {
    runs: 3,
    publicationsAdded: 3,
    hitsAdded: 4,
    matchedExisting: 1,
    unresolved: 1,
    issues: [`${jsonId}: 1 筆無法對應`],
  });
  assert.deepEqual(
    originals.map((path) => readFileSync(path)),
    bytes,
  );
  assert.equal(run("--apply").publicationsAdded, 3);
  const again = run("--apply");
  assert.equal(again.publicationsAdded, 0);
  assert.equal(again.hitsAdded, 0);
  assert.deepEqual(
    originals.slice(1).map((path) => readFileSync(path)),
    bytes.slice(1),
  );

  const db = new DatabaseSync(destination, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT title FROM publications ORDER BY title")
        .all()
        .map(({ title }) => title),
      ["JSON-only", "另一篇", "更新標題"],
    );
    assert.equal(
      db
        .prepare("SELECT results FROM search_artifacts WHERE run_id = ?")
        .get(recentId)?.results,
      latest,
    );
  } finally {
    db.close();
  }
});

test("migration reports damaged data, uses valid fallbacks and can retry a failed write", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tax-radar-retry-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const output = join(root, "output");
  const broken = join(output, "bad");
  const archive = join(output, "archive");
  const empty = join(output, "empty");
  for (const folder of [data, broken, archive, empty])
    mkdirSync(folder, { recursive: true });

  const database = join(data, "search.sqlite");
  const initial = runMigration(data, output, "--apply");
  assert.equal(initial.status, 0, initial.stderr);
  writeFileSync(join(broken, "search.sqlite"), "invalid SQLite");
  legacyStore(
    join(archive, "search.sqlite"),
    oldId,
    "2026-12-07 12:00:00",
    "invalid JSON",
  );
  writeFileSync(
    join(archive, "search-results.json"),
    JSON.stringify({
      runId: oldId,
      window,
      status: "complete",
      source,
      announcements: [
        announcement("可用的 JSON"),
        {
          ...announcement("日期無效", "second"),
          publicationDate: "2026-12-99",
        },
      ],
    }),
  );
  writeFileSync(
    join(empty, "search-results.json"),
    JSON.stringify({
      runId: jsonId,
      window,
      status: "complete",
      items: [],
    }),
  );

  const preview = runMigration(data, output);
  assert.equal(preview.status, 0, preview.stderr);
  const summary = JSON.parse(preview.stdout);
  assert.equal(summary.runs, 2);
  assert.equal(summary.publicationsAdded, 1);
  assert.equal(summary.unresolved, 1);
  assert.equal(summary.issues.length, 3);
  assert.ok(
    summary.issues.some((issue: string) =>
      issue.includes(join(broken, "search.sqlite")),
    ),
  );
  assert.ok(summary.issues.some((issue: string) => issue.startsWith(oldId)));

  const db = new DatabaseSync(database);
  try {
    db.exec(`
      CREATE TRIGGER fail_migration BEFORE INSERT ON publication_hits
      BEGIN SELECT RAISE(ABORT, 'offline migration failure'); END;
    `);
    const failed = runMigration(data, output, "--apply");
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /offline migration failure/);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM publications").get()?.n,
      0,
    );
    db.exec("DROP TRIGGER fail_migration");

    const retried = runMigration(data, output, "--apply");
    assert.equal(retried.status, 0, retried.stderr);
    assert.deepEqual(JSON.parse(retried.stdout), summary);
    assert.equal(
      db.prepare("SELECT title FROM publications").get()?.title,
      "可用的 JSON",
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM publication_hits").get()?.n,
      1,
    );
  } finally {
    db.close();
  }
});
