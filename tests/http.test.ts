import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import timers, { setTimeout } from "node:timers/promises";
import { beforeEach, test } from "node:test";
import { createSearchServer } from "../src/http.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import type {
  SearchEvidence,
  SearchTool,
  SourceDefinition,
} from "../src/tools/search-tool.ts";
import { searchWindow } from "../src/search.ts";
import type { SearchSource } from "../src/tools/paginated-listing/scan.ts";
import { paginatedListingTool } from "../src/tools/paginated-listing/index.ts";

beforeEach((t) => {
  if ("mock" in t) t.mock.method(timers, "setTimeout", async () => {});
});

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");
const source = {
  name: "Test source",
  url: "https://example.test",
  dateField: "發布日期",
};
const firstPage = {
  number: 1,
  totalPages: 2,
  totalRows: 2,
  rows: [
    {
      title: "公告",
      url: `${source.url}/one`,
      publicationDateText: window.end,
    },
  ],
};

async function listen(server: ReturnType<typeof createSearchServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function stop(server: ReturnType<typeof createSearchServer>) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test("runs all nine default sources when an HTTP request only supplies dates", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-default-http-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const localFetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 503 }),
  );
  const server = createSearchServer(directory);
  try {
    const base = await listen(server);
    const accepted = await localFetch(`${base}/search-runs`, {
      method: "POST",
      body: JSON.stringify({ start: window.start, end: window.end }),
    });
    assert.equal(accepted.status, 202);
    const path = accepted.headers.get("Location");
    assert.ok(path);

    const url = `${base}${path}/search-results.json`;
    let output = await localFetch(url);
    for (let i = 0; output.status === 409 && i < 25; i++) {
      await setTimeout(20);
      output = await localFetch(url);
    }
    assert.equal(output.status, 200);
    const result = await output.json();
    assert.equal(result.status, "partial");
    assert.deepEqual(
      result.sources.map(
        ({ id, stopReason }: { id: string; stopReason: string }) => [
          id,
          stopReason,
        ],
      ),
      [
        ["mof-news", "read_failed"],
        ["mof-law", "read_failed"],
        ["fsc-law", "read_failed"],
        ["banking-law", "read_failed"],
        ["fsc-news", "read_failed"],
        ["sfb-news", "read_failed"],
        ["sfb-bulletin", "read_failed"],
        ["ib-news", "read_failed"],
        ["ib-announcements", "read_failed"],
      ],
    );
  } finally {
    await stop(server);
  }
});

test("starts a search via HTTP, serves partial outputs and keeps them after restarting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-http-"));
  let releasePage!: () => void;
  const waitForPage = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  function createSource(): SearchSource {
    return {
      ...source,
      async readPage(number) {
        if (number === 1) return firstPage;
        await waitForPage;
        throw new Error("HTTP 503");
      },
    };
  }
  const createTool = () => paginatedListingTool(createSource());
  const sources: SourceDefinition[] = [
    {
      id: "news",
      publisher: { kind: "government", name: "財政部" },
      section: "本部新聞",
      createTool,
    },
  ];
  let server = createSearchServer(directory, sources);
  try {
    const base = await listen(server);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const startSearch = (body: unknown) =>
      fetch(`${base}/search-runs`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    assert.equal(
      (await startSearch({ ...window, start: "2026-02-30" })).status,
      400,
    );
    const accepted = await startSearch(window);
    assert.equal(accepted.status, 202);
    const pending = await accepted.json();
    assert.equal(pending.status, "running");
    const location = accepted.headers.get("Location");
    assert.equal(location, `/search-runs/${pending.runId}`);
    assert.equal((await startSearch(window)).status, 409);
    assert.equal(
      (await fetch(`${base}${location}/search-results.json`)).status,
      409,
    );
    releasePage();

    async function awaitRun() {
      for (let attempt = 0; attempt < 25; attempt++) {
        const run = await (await fetch(`${base}${location}`)).json();
        if (run.status !== "running") return run;
        await setTimeout(20);
      }
      throw new Error("Search did not finish.");
    }
    const run = await awaitRun();
    assert.equal(run.status, "partial");
    assert.equal(run.lastPage, 2);
    assert.equal(run.stopReason, "read_failed");
    await stop(server);

    server = createSearchServer(directory, sources);
    const restarted = await listen(server);
    const results = await (
      await fetch(`${restarted}${location}/search-results.json`)
    ).json();
    assert.equal(results.items[0].url, firstPage.rows[0].url);
    assert.equal(results.followUps[0].page, 2);
    const report = await fetch(`${restarted}${location}/search-report.md`);
    assert.equal(
      report.headers.get("Content-Disposition"),
      'attachment; filename="search-report.md"',
    );
    assert.match(await report.text(), /狀態：\*\*部分完成\*\*/);
  } finally {
    releasePage();
    if (server.listening) await stop(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers an interrupted multi-source run with the original sources after the catalog changes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-recovery-"));
  let pageSaved!: () => void;
  const checkpoint = new Promise<void>((resolve) => {
    pageSaved = resolve;
  });
  const interruptedSource: SearchSource = {
    ...source,
    async readPage(number) {
      if (number === 1) return firstPage;
      pageSaved();
      return new Promise(() => {});
    },
  };
  const firstSource = {
    ...source,
    name: "First source",
    url: "https://first.example.test/",
    async readPage() {
      return { ...firstPage, totalRows: 1, totalPages: 1 };
    },
  };
  const runs = openSearchRuns(directory, {
    sources: [
      {
        id: "first",
        publisher: { kind: "government", name: "財政部" },
        section: "第一來源",
        createTool: () => paginatedListingTool(firstSource),
      },
      {
        id: "second",
        publisher: { kind: "government", name: "財政部" },
        section: "中斷來源",
        createTool: () => paginatedListingTool(interruptedSource),
      },
      {
        id: "third",
        publisher: { kind: "government", name: "財政部" },
        section: "第三來源",
        createTool: () => paginatedListingTool(firstSource),
      },
    ],
  });
  const { runId: id } = runs.submit(window);
  await checkpoint;
  runs.close();

  const server = createSearchServer(directory, [
    {
      id: "new-default",
      publisher: { kind: "government", name: "財政部" },
      section: "新來源",
      createTool: () => {
        throw new Error("Recovery must use saved source details");
      },
    },
  ]);
  try {
    const base = await listen(server);
    const results = await (
      await fetch(`${base}/search-runs/${id}/search-results.json`)
    ).json();
    assert.equal(results.status, "partial");
    assert.equal(results.stopReason, "interrupted");
    assert.deepEqual(
      results.sources.map(
        ({
          id,
          status,
          lastPage,
        }: {
          id: string;
          status: string;
          lastPage: number | null;
        }) => [id, status, lastPage],
      ),
      [
        ["first", "complete", 1],
        ["second", "partial", 1],
        ["third", "partial", null],
      ],
    );
    assert.deepEqual(
      results.items.map(
        (announcement: { url: string; source: { id: string } }) => [
          announcement.url,
          announcement.source.id,
        ],
      ),
      [
        [firstPage.rows[0].url, "first"],
        [firstPage.rows[0].url, "second"],
      ],
    );
    assert.deepEqual(
      results.followUps.map(
        ({ sourceId, page }: { sourceId: string; page?: number }) => [
          sourceId,
          page,
        ],
      ),
      [
        ["second", 2],
        ["third", undefined],
      ],
    );
  } finally {
    await stop(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("exports and recovers media results in the selected time zone", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-discovery-"));
  const mediaWindow = searchWindow(
    window.start,
    window.end,
    "America/New_York",
  );
  const evidence: SearchEvidence = {
    items: [
      {
        title: "News report",
        url: firstPage.rows[0].url,
        publicationDate: window.end,
        dateBasis: {
          field: "原文日期",
          raw: window.end,
          sourceUrl: firstPage.rows[0].url,
        },
      },
    ],
    followUps: [
      { reason: "coverage_unverified", detail: "仍需確認時間窗涵蓋範圍。" },
    ],
  };
  const tool: SearchTool = {
    target: source,
    async search(_window, record) {
      record(evidence);
      return {
        status: "partial",
        stopReason: "coverage_unverified",
      };
    },
  };
  const select = (tool: SearchTool): SourceDefinition[] => [
    {
      id: "test",
      publisher: { kind: "media", name: "Example News" },
      section: "媒體搜尋",
      createTool: () => tool,
    },
  ];
  const runs = openSearchRuns(directory, { sources: select(tool) });
  const completed = runs.submit(mediaWindow);
  await completed.completion;
  runs.close();
  const interruptedRuns = openSearchRuns(directory, {
    sources: select({
      ...tool,
      async search(_window, record) {
        record(evidence);
        return new Promise(() => {});
      },
    }),
  });
  const interrupted = interruptedRuns.submit(mediaWindow);
  interruptedRuns.close();

  const server = createSearchServer(directory, select(tool));
  try {
    const base = await listen(server);
    for (const [id, reason] of [
      [completed.runId, "coverage_unverified"],
      [interrupted.runId, "interrupted"],
    ]) {
      const url = `${base}/search-runs/${id}`;
      const status = await (await fetch(url)).json();
      assert.equal(status.lastPage, null);
      assert.equal(status.window.timeZone, mediaWindow.timeZone);
      const results = await (await fetch(`${url}/search-results.json`)).json();
      assert.equal(results.status, "partial");
      assert.equal(results.stopReason, reason);
      assert.deepEqual(results.window, mediaWindow);
      assert.deepEqual(results.announcements, []);
      assert.deepEqual(
        results.items,
        evidence.items.map((announcement) => ({
          ...announcement,
          source: {
            id: "test",
            name: source.name,
            url: source.url,
            section: "媒體搜尋",
          },
          publisher: { kind: "media", name: "Example News" },
        })),
      );
      const report = await (await fetch(`${url}/search-report.md`)).text();
      assert.match(report, /仍需確認時間窗涵蓋範圍/);
      assert.match(report, /發布者：Example News/);
      assert.doesNotMatch(report, /公告|查頁紀錄|第 undefined 頁/);
    }
  } finally {
    await stop(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("searches sources in order and downloads one report even when a source fails", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-multi-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const sources = ["news", "media"].map((id): SourceDefinition => ({
    id,
    section: id === "news" ? "本部新聞" : "媒體搜尋",
    publisher:
      id === "news"
        ? { kind: "government", name: "財政部" }
        : { kind: "media", name: "Example News" },
    createTool: () =>
      paginatedListingTool({
        ...source,
        name: id,
        url: `https://${id}.example.test`,
        async readPage(page) {
          requests.push(`${id}:${page}`);
          if (id === "news" && page === 2) throw new Error("HTTP 503");
          return id === "news"
            ? firstPage
            : { ...firstPage, totalPages: 1, totalRows: 1 };
        },
      }),
  }));
  const runs = openSearchRuns(directory, { sources });
  try {
    assert.throws(
      () => runs.submit(window, { sourceIds: ["media", "other"] }),
      /來源須為/,
    );
    assert.deepEqual(requests, []);
    const subset = await runs.submit(window, { sourceIds: ["media"] })
      .completion;
    assert.equal(subset.status, "complete");
    assert.deepEqual(
      subset.sources.map(({ id }) => id),
      ["media"],
    );
    assert.deepEqual(requests.splice(0), ["media:1"]);
  } finally {
    runs.close();
  }
  const server = createSearchServer(directory, sources);
  try {
    const base = await listen(server);
    const accepted = await fetch(`${base}/search-runs`, {
      method: "POST",
      body: JSON.stringify(window),
    });
    assert.equal(accepted.status, 202);
    const path = accepted.headers.get("Location");
    let output = await fetch(`${base}${path}/search-results.json`);
    for (let i = 0; output.status === 409 && i < 25; i++) {
      await setTimeout(20);
      output = await fetch(`${base}${path}/search-results.json`);
    }
    assert.equal(output.status, 200);
    const result = await output.json();
    assert.equal(result.status, "partial");
    assert.deepEqual(requests, ["news:1", "news:2", "media:1"]);
    assert.deepEqual(
      result.sources.map(({ id, status }: { id: string; status: string }) => [
        id,
        status,
      ]),
      [
        ["news", "partial"],
        ["media", "complete"],
      ],
    );
    assert.deepEqual(
      result.items.map(
        ({ url, source }: { url: string; source: { id: string } }) => [
          url,
          source.id,
        ],
      ),
      [
        [firstPage.rows[0].url, "news"],
        [firstPage.rows[0].url, "media"],
      ],
    );
    assert.deepEqual(
      result.items.map(
        (item: { publisher: { kind: string } }) => item.publisher.kind,
      ),
      ["government", "media"],
    );
    assert.deepEqual(
      result.announcements.map(
        (item: { source: { id: string } }) => item.source.id,
      ),
      ["news"],
    );
    const report = await (
      await fetch(`${base}${path}/search-report.md`)
    ).text();
    assert.match(
      report,
      /## news[\s\S]+HTTP 503[\s\S]+## media[\s\S]+\*\*完成\*\*/,
    );
  } finally {
    await stop(server);
  }
});

test("keeps saved artifacts and recovers running rows from a legacy database", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-legacy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const finished = "00000000-0000-0000-0000-000000000001";
  const interrupted = "00000000-0000-0000-0000-000000000002";
  const db = new DatabaseSync(join(directory, "search.sqlite"));
  try {
    db.exec(`
      CREATE TABLE search_runs (id TEXT PRIMARY KEY, source_url TEXT NOT NULL, start_date TEXT NOT NULL,
        end_date TEXT NOT NULL, time_zone TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT);
      CREATE TABLE search_pages (run_id TEXT, requested_page INTEGER, evidence TEXT);
      CREATE TABLE search_artifacts (run_id TEXT PRIMARY KEY, report TEXT, results TEXT);
    `);
    const insert = db.prepare(
      "INSERT INTO search_runs VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run(
      finished,
      source.url,
      window.start,
      window.end,
      window.timeZone,
      "complete",
      "end_of_listing",
    );
    insert.run(
      interrupted,
      source.url,
      window.start,
      window.end,
      window.timeZone,
      "running",
      null,
    );
    db.prepare("INSERT INTO search_artifacts VALUES (?, ?, ?)").run(
      finished,
      "Legacy Markdown",
      '{"legacy":true}',
    );
    db.prepare("INSERT INTO search_pages VALUES (?, ?, ?)").run(
      interrupted,
      1,
      JSON.stringify({
        requested: 1,
        returned: 1,
        rows: 0,
        urls: 0,
        overlap: 0,
        newestDate: null,
        oldestDate: null,
        excluded: { beforeWindow: 0, afterWindow: 0, duplicate: 0 },
        announcements: [],
        followUps: [],
      }),
    );
  } finally {
    db.close();
  }
  const server = createSearchServer(directory);
  try {
    const base = await listen(server);
    const legacy = await fetch(
      `${base}/search-runs/${finished}/search-results.json`,
    );
    assert.equal(await legacy.text(), '{"legacy":true}');
    const recovered = await (
      await fetch(`${base}/search-runs/${interrupted}/search-results.json`)
    ).json();
    assert.equal(recovered.status, "partial");
    assert.equal(recovered.source.url, source.url);
    assert.equal(recovered.followUps[0].page, 2);
  } finally {
    await stop(server);
  }
});
