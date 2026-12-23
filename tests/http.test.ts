import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { articleDescription } from "../src/tools/article-description.ts";
import { paginatedListingTool } from "../src/tools/paginated-listing/index.ts";
import { defaultSearchProfile } from "../src/search-catalog.ts";
import { openSearchStore } from "../src/storage.ts";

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

test("rejects HTTP searches when all official sources are switched off", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "tax-radar-source-switch-http-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "sources.json");
  writeFileSync(
    config,
    JSON.stringify(
      Object.fromEntries(
        defaultSearchProfile.sources.map(({ id }) => [id, false]),
      ),
    ),
  );
  const previous = process.env.SEARCH_SOURCES_CONFIG;
  process.env.SEARCH_SOURCES_CONFIG = config;
  t.after(() => {
    if (previous === undefined) delete process.env.SEARCH_SOURCES_CONFIG;
    else process.env.SEARCH_SOURCES_CONFIG = previous;
  });
  const localFetch = globalThis.fetch;
  const sourceFetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected source request");
  });
  const server = createSearchServer(directory);
  try {
    const base = await listen(server);
    const response = await localFetch(`${base}/search-runs`, {
      method: "POST",
      body: JSON.stringify({ start: window.start, end: window.end }),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "目前沒有啟用的官方搜尋來源。",
    });
    assert.equal(sourceFetch.mock.callCount(), 0);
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

test("serves the browser workspace and its configured sources and keywords", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-browser-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const server = createSearchServer(directory);
  try {
    const base = await listen(server);
    const home = await fetch(base);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /<title>財稅情豹員<\/title>/);
    assert.match(html, /src="\/tax-leopard\.png"/);
    assert.match(
      html,
      /id="submit-search"[\s\S]*<\/form>\s*<p\s+id="last-search-note"[\s\S]*href="#result-heading">搜尋結果<\/a>[\s\S]*<\/p>\s*<section id="search-log"/,
    );
    assert.match(html, /id="results"\s+aria-label="搜尋結果"\s+tabindex="-1"/);
    assert.match(
      html,
      /id="result-heading"[^>]*role="tab"[^>]*>\s*本次搜尋 · 共\s+<span id="result-count"/,
    );
    assert.match(
      html,
      /id="result-heading"[\s\S]*id="news-filter-tab"[^>]*role="tab"[^>]*>\s*新聞篩選[\s\S]*id="events-after"/,
    );
    assert.match(
      html,
      /新聞篩選\s*<span id="news-filter-keep-count" aria-live="polite"><\/span>/,
    );
    assert.match(
      html,
      /id="articles"><\/div>\s*<details id="follow-up"[^>]*>[\s\S]*?<\/details>\s*<\/div>\s*<div\s+id="news-filter-panel"[^>]*role="tabpanel"[^>]*>\s*<div class="news-filter-controls">\s*<button[^>]*id="start-news-filter"/,
    );
    assert.match(
      html,
      /id="news-filter-articles"><\/div>\s*<details id="news-filter-errors"[^>]*>[\s\S]*?<\/details>\s*<\/div>\s*<div\s+id="event-result-panel"/,
    );
    assert.match(
      html,
      /<select id="news-filter-outcome">\s*<option value="">全部文章<\/option>\s*<option value="keep" selected>保留<\/option>/,
    );
    assert.match(html, /id="events-after"[^>]*role="tab"[^>]*>\s*事件分群/);
    assert.match(
      html,
      /id="event-result-panel"[^>]*role="tabpanel"[^>]*>\s*<div class="event-actions">\s*<button[^>]*id="generate-events"[^>]*disabled[^>]*>\s*產生事件群\s*<\/button>\s*<button[^>]*id="stop-events"[^>]*>\s*停止分群/,
    );
    assert.match(
      html,
      /id="event-log"[^>]*>[\s\S]*?<summary>分群紀錄<\/summary>/,
    );
    assert.match(
      html,
      /id="search-result-panel"[^>]*role="tabpanel"[\s\S]*id="articles"/,
    );
    assert.match(html, /<select id="history-source"/);
    assert.doesNotMatch(html, /result-source|所選執行的結果/);
    assert.doesNotMatch(html, /id="downloads"/);
    const script = await fetch(`${base}/search-ui.js`);
    assert.equal(script.status, 200);
    const javascript = await script.text();
    assert.doesNotMatch(javascript, /下載 Markdown|下載 JSON/);
    assert.match(javascript, /const runPollIntervalMs = 3000;/);
    assert.equal(
      [
        ...javascript.matchAll(
          /setTimeout\(\s*\(\) => void loadRun\(id, version, true\),\s*runPollIntervalMs/g,
        ),
      ].length,
      2,
    );
    const photo = await fetch(`${base}/tax-leopard.png`);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get("Content-Type"), "image/png");
    const png = Buffer.from(await photo.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const options = await fetch(`${base}/search-options`);
    assert.equal(options.status, 200);
    const {
      sources,
      topics,
    }: {
      sources: { kind: string; enabled: boolean; id: string }[];
      topics: { keywords: string[] }[];
    } = await options.json();
    assert.equal(
      sources.filter((entry) => entry.kind === "government" && entry.enabled)
        .length,
      9,
    );
    assert.equal(
      sources.filter((entry) => entry.kind === "media" && entry.enabled).length,
      4,
    );
    assert.deepEqual(
      sources.filter((entry) => !entry.enabled).map((entry) => entry.id),
      ["ctee-news", "chinatimes-news"],
    );
    assert.equal(topics.length, 4);
    assert.equal(
      new Set(topics.flatMap((topic: { keywords: string[] }) => topic.keywords))
        .size,
      57,
    );
  } finally {
    await stop(server);
  }
});

test("submits one mixed run with only selected media keywords and links a busy caller to it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-mixed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createSearchServer(directory, [
    {
      id: "sfb-news",
      publisher: { name: "證券期貨局", kind: "government" },
      section: "新聞稿",
      createTool: () => ({
        target: source,
        async search(window) {
          assert.equal(window.timeZone, "Asia/Taipei");
          await gate;
          return { status: "complete", stopReason: "end_of_listing" };
        },
      }),
    },
    {
      id: "media",
      publisher: { name: "Example News", kind: "media" },
      createTool: (topics) => ({
        target: source,
        async search(_window, record, progress) {
          for (const keyword of new Set(
            topics?.flatMap((topic) => topic.keywords),
          )) {
            progress?.(`關鍵字 1/1「${keyword}」，第 1 頁讀到 0 筆。`);
            record({
              items: [],
              followUps: [
                { reason: "coverage_unverified", detail: "補查媒體涵蓋範圍" },
              ],
              search: {
                keyword,
                topicIds: [],
                collectionMethod: "not_run",
                query: "",
              },
            });
          }
          return { status: "partial", stopReason: "coverage_unverified" };
        },
      }),
    },
  ]);
  try {
    const base = await listen(server);
    const { sources: options } = await (
      await fetch(base + "/search-options")
    ).json();
    assert.equal(options[0].label, "證券期貨局 · 新聞稿");
    assert.equal(options[1].label, "Example News");
    const submit = (body: object) =>
      fetch(`${base}/search-runs`, {
        method: "POST",
        body: JSON.stringify({ ...window, ...body }),
      });
    for (const condition of [
      { sourceIds: [] },
      { sourceIds: ["unknown"] },
      { sourceIds: ["media"] },
      { sourceIds: ["media"], keywords: ["自訂關鍵字"] },
      { sourceIds: ["sfb-news"], start: "2026-02-30" },
    ]) {
      assert.equal((await submit(condition)).status, 400);
    }
    const accepted = await submit({
      sourceIds: ["sfb-news", "media"],
      keywords: ["遺產稅"],
    });
    assert.equal(accepted.status, 202);
    const path = accepted.headers.get("Location");
    assert.ok(path);
    const refreshed = await (await fetch(base + path)).json();
    const [listed] = await (await fetch(`${base}/search-runs`)).json();
    assert.deepEqual(
      listed.sources.map(({ id }: { id: string }) => id),
      ["sfb-news", "media"],
    );
    assert.deepEqual(
      refreshed.sources.map(({ status }: { status: string }) => status),
      ["running", "pending"],
    );
    assert.deepEqual(refreshed.progressLog, [
      "開始搜尋 2026-12-02 至 2026-12-08，共 2 個來源。",
      "搜尋中…",
      "[1/2 證券期貨局 · 新聞稿] 開始搜尋 Test source。",
    ]);
    assert.equal("progressLog" in listed, false);
    const busy = await submit({ sourceIds: ["sfb-news"] });
    assert.equal(busy.status, 409);
    assert.equal(busy.headers.get("Location"), path);
    assert.equal((await busy.json()).activeRunId, refreshed.runId);
    release();
    const output = await fetch(`${base}${path}/search-results.json`);
    assert.equal(output.status, 200);
    const result = await output.json();
    assert.equal(result.status, "partial");
    assert.deepEqual(
      result.keywordSearches.map(({ keyword }: { keyword: string }) => keyword),
      ["遺產稅"],
    );
    assert.equal(result.followUps[0].detail, "補查媒體涵蓋範圍");
    const finished = await (await fetch(base + path)).json();
    assert.equal(finished.active, false);
    assert.deepEqual(finished.progressLog.slice(-3), [
      "[2/2 Example News] 關鍵字 1/1「遺產稅」，第 1 頁讀到 0 筆。",
      "[2/2 Example News] 搜尋來源部分完成。",
      "搜尋已結束，共0 筆結果，1 項待補查。",
    ]);
  } finally {
    release();
    await stop(server);
  }
});

test("keeps only recent progress for the latest HTTP run and reports failures safely", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-progress-log-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  let attempts = 0;
  const server = createSearchServer(
    directory,
    [
      {
        id: "official",
        publisher: { name: "財政部", kind: "government" },
        createTool: () => ({
          target: source,
          async search(_window, _record, progress) {
            if (++attempts === 1) {
              for (let page = 1; page <= 205; page++) {
                progress?.(`讀取第 ${page} 頁。`);
              }
              throw new Error("internal failure detail");
            }
            return { status: "complete", stopReason: "end_of_listing" };
          },
        }),
      },
    ],
    { outputDirectory: join(directory, "output") },
  );
  try {
    const base = await listen(server);
    const submit = async () => {
      const response = await fetch(base + "/search-runs", {
        method: "POST",
        body: JSON.stringify(window),
      });
      assert.equal(response.status, 202);
      const path = response.headers.get("Location");
      assert.ok(path);
      return base + path;
    };

    const failedUrl = await submit();
    const failed = await (await fetch(failedUrl)).json();
    assert.equal(failed.status, "failed");
    assert.equal(failed.active, false);
    assert.equal(failed.progressLog.length, 200);
    assert.equal(failed.progressLog[0], "[1/1 財政部] 讀取第 7 頁。");
    assert.equal(failed.progressLog.at(-1), "搜尋已結束（失敗）。");
    assert.doesNotMatch(
      failed.progressLog.join("\n"),
      /internal failure detail/,
    );

    const nextUrl = await submit();
    const next = await (await fetch(nextUrl)).json();
    assert.equal(next.status, "complete");
    assert.deepEqual(next.progressLog, [
      "開始搜尋 2026-12-02 至 2026-12-08，共 1 個來源。",
      "搜尋中…",
      "[1/1 財政部] 開始搜尋 Test source。",
      "[1/1 財政部] 搜尋來源完成。",
      "搜尋已結束，共0 筆結果，0 項待補查。",
    ]);
    const previous = await (await fetch(failedUrl)).json();
    assert.deepEqual(previous.progressLog, []);
  } finally {
    await stop(server);
  }
});

test("browses CLI history read-only, prefers SQLite and preserves ungrouped downloads", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const outputDirectory = join(directory, "output");
  const cli = join(outputDirectory, "media", "disabled");
  const jsonOnly = join(outputDirectory, "legacy");
  mkdirSync(cli, { recursive: true });
  mkdirSync(jsonOnly, { recursive: true });
  const id = "00000000-0000-0000-0000-000000000003";
  const legacyId = "00000000-0000-0000-0000-000000000004";
  const mediaSource = {
    id: "ctee-news",
    name: "工商時報",
    url: "https://www.ctee.com.tw/",
  };
  const article = {
    title: "SQLite 保存的報導",
    url: "https://www.ctee.com.tw/news/123",
    publicationDate: window.end,
    dateBasis: {
      field: "刊登日期",
      raw: window.end,
      sourceUrl: mediaSource.url,
    },
    publisher: { kind: "media", name: "工商時報" },
    source: mediaSource,
  };
  const saved = {
    runId: id,
    window,
    status: "partial",
    sources: [
      { ...mediaSource, publisher: article.publisher, status: "partial" },
    ],
    items: [
      { ...article, keywordMatches: [{ keyword: "贈與稅" }] },
      { ...article, keywordMatches: [{ keyword: "遺產稅" }] },
      {
        ...article,
        source: { ...mediaSource, id: "udn-news", name: "聯合新聞網" },
      },
    ],
    followUps: [{ sourceId: mediaSource.id, detail: "涵蓋範圍待確認" }],
  };
  const dbPath = join(cli, "search.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE search_runs (id TEXT PRIMARY KEY, source_url TEXT, start_date TEXT,
      end_date TEXT, time_zone TEXT, started_at TEXT, status TEXT, stop_reason TEXT);
    CREATE TABLE search_artifacts (run_id TEXT, report TEXT, results TEXT);
  `);
  db.prepare("INSERT INTO search_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    article.url,
    window.start,
    window.end,
    window.timeZone,
    "2026-12-11 01:00:00",
    "partial",
    null,
  );
  db.prepare("INSERT INTO search_artifacts VALUES (?, ?, ?)").run(
    id,
    "# SQLite report",
    JSON.stringify(saved),
  );
  db.close();
  writeFileSync(
    join(cli, "search-results.json"),
    JSON.stringify({
      ...saved,
      sources: [article.source, { ...mediaSource, id: "wrong-source" }],
      items: [],
    }),
  );
  writeFileSync(join(jsonOnly, "search-report.md"), "Unrelated report");
  const server = createSearchServer(join(directory, "data"), undefined, {
    outputDirectory,
  });
  try {
    const base = await listen(server);
    const list = async () => (await fetch(`${base}/search-runs`)).json();
    assert.deepEqual(
      (await list()).map(({ runId }: { runId: string }) => runId),
      [id],
    );
    const jsonSource = {
      ...saved.sources[0],
      id: "udn-news",
      name: "聯合新聞網",
    };
    const exported = JSON.stringify({
      ...saved,
      runId: legacyId,
      sources: [jsonSource],
    });
    writeFileSync(join(jsonOnly, "search-results.json"), exported);
    const entries = await list();
    assert.deepEqual(
      entries.map(({ runId }: { runId: string }) => runId),
      [id, legacyId],
    );
    assert.equal(entries[0].startedAt, "2026-12-11T01:00:00Z");
    assert.equal(entries[1].startedAt, null);
    assert.deepEqual(
      entries.map((run: { sources: { id: string }[] }) =>
        run.sources.map(({ id }) => id),
      ),
      [["ctee-news"], ["udn-news"]],
    );
    const path = `${base}/search-runs/${id}`;
    const status = await (await fetch(path)).json();
    assert.equal(status.sources[0].id, "ctee-news");
    const results = await (await fetch(`${path}/results`)).json();
    assert.equal(results.items.length, 2);
    assert.deepEqual(results.items[0].keywords, ["贈與稅", "遺產稅"]);
    assert.equal(results.items[0].title, article.title);
    assert.deepEqual(results.items[0].dateBasis, article.dateBasis);
    assert.equal(results.followUps[0].detail, "涵蓋範圍待確認");
    const shared = openSearchStore(join(directory, "data", "search.sqlite"));
    try {
      shared.importPublications([
        {
          runId: id,
          startedAt: "2026-12-11T01:00:00Z",
          items: [
            {
              ...article,
              sourceId: mediaSource.id,
              keywordMatches: [
                {
                  keyword: "回填關鍵字",
                  topicIds: [],
                  collectionMethod: "station_search",
                },
              ],
            },
          ],
        },
        {
          runId: "00000000-0000-0000-0000-000000000005",
          startedAt: "2026-12-12T01:00:00Z",
          items: [
            {
              ...article,
              sourceId: mediaSource.id,
              title: "共用資料庫的最新標題",
              url: article.url + "?utm_source=new",
            },
          ],
        },
      ]);
    } finally {
      shared.close();
    }
    const indexed = await (await fetch(`${path}/results`)).json();
    assert.deepEqual(indexed.items, [
      {
        title: "共用資料庫的最新標題",
        url: article.url + "?utm_source=new",
        publicationDate: article.publicationDate,
        keywords: ["回填關鍵字"],
        contentTags: [],
        source: mediaSource,
        publisher: article.publisher,
        dateBasis: article.dateBasis,
      },
    ]);
    assert.deepEqual(indexed.followUps, results.followUps);
    const download = await fetch(`${path}/search-results.json`);
    assert.match(
      download.headers.get("Content-Disposition") ?? "",
      /attachment/,
    );
    assert.equal(await download.text(), JSON.stringify(saved));
    assert.equal(
      await (await fetch(`${path}/search-report.md`)).text(),
      "# SQLite report",
    );
    const legacyPath = `${base}/search-runs/${legacyId}`;
    assert.equal(
      await (await fetch(`${legacyPath}/search-results.json`)).text(),
      exported,
    );
    assert.equal((await fetch(`${legacyPath}/search-report.md`)).status, 404);
    const readOnly = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        readOnly
          .prepare(
            "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'",
          )
          .get()?.count,
        2,
      );
    } finally {
      readOnly.close();
    }
  } finally {
    await stop(server);
  }
});

test("uses the loaded source override and enforces the China Times window and keywords", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-media-override-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "switches.json");
  writeFileSync(config, '{"chinatimes-news":true,"mof-news":false}');
  const previous = {
    SEARCH_SOURCES_CONFIG: process.env.SEARCH_SOURCES_CONFIG,
    FNA_KEY: process.env.FNA_KEY,
  };
  process.env.SEARCH_SOURCES_CONFIG = config;
  process.env.FNA_KEY = "";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = createSearchServer(directory, undefined, {
    outputDirectory: join(directory, "output"),
  });
  try {
    const base = await listen(server);
    const { sources }: { sources: { id: string; enabled: boolean }[] } = await (
      await fetch(`${base}/search-options`)
    ).json();
    assert.equal(
      sources.find(({ id }) => id === "chinatimes-news")?.enabled,
      true,
    );
    assert.equal(sources.find(({ id }) => id === "mof-news")?.enabled, false);
    assert.equal(sources.find(({ id }) => id === "fsc-law")?.enabled, true);
    const submit = (body: object) =>
      fetch(`${base}/search-runs`, {
        method: "POST",
        body: JSON.stringify({ ...window, ...body }),
      });
    const disabled = await submit({ sourceIds: ["mof-news"] });
    assert.equal(disabled.status, 400);
    assert.match((await disabled.json()).error, /已停用/);
    const media = { sourceIds: ["chinatimes-news"], keywords: ["遺產稅"] };
    const missingKeywords = await submit({ ...media, keywords: [] });
    assert.equal(missingKeywords.status, 400);
    assert.match((await missingKeywords.json()).error, /至少一個關鍵字/);
    const unknownKeyword = await submit({ ...media, keywords: [""] });
    assert.equal(unknownKeyword.status, 400);
    assert.match((await unknownKeyword.json()).error, /須來自媒體搜尋設定/);
    const tooLong = await submit({ ...media, end: "2026-12-09" });
    assert.equal(tooLong.status, 400);
    assert.match((await tooLong.json()).error, /最多七天/);
    assert.deepEqual(await (await fetch(`${base}/search-runs`)).json(), []);
    const accepted = await submit(media);
    assert.equal(accepted.status, 202);
    const path = accepted.headers.get("Location");
    const download = await fetch(`${base}${path}/search-results.json`);
    assert.equal(download.status, 200);
    const result = await download.json();
    assert.deepEqual(
      result.keywordSearches.map(({ keyword }: { keyword: string }) => keyword),
      ["遺產稅"],
    );
    assert.equal(result.sources[0].id, "chinatimes-news");
  } finally {
    await stop(server);
  }
});

test("shows official content tags and replaces them when the same publication changes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-content-tags-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let revised = false;
  const url = "https://example.test/news/1";
  const otherUrl = source.url + "/news/2";
  const revisedTitle = "贈與稅例行公告";
  const request: typeof fetch = async (input) => {
    const href = String(input);
    if (href === source.url + "/robots.txt")
      return new Response("User-agent: *");
    if (href === otherUrl) return new Response(null, { status: 404 });
    assert.equal(href, url);
    if (revised) return new Response(null, { status: 503 });
    return new Response(
      "<article><p><br>說明扣繳與保險給付。<br>遺產稅</p></article>",
    );
  };
  const server = createSearchServer(
    directory,
    [
      {
        id: "official",
        publisher: { name: "財政部", kind: "government" },
        createTool: () =>
          paginatedListingTool({
            ...source,
            readDescription: articleDescription(source.url, request),
            async readPage() {
              return {
                number: 1,
                totalPages: 1,
                totalRows: 2,
                rows: [
                  {
                    title: revised
                      ? revisedTitle
                      : "境外所得稅、實質受益人及信託受益人",
                    url,
                    publicationDateText: window.start,
                  },
                  {
                    title: "遺產稅公告",
                    url: otherUrl,
                    publicationDateText: window.start,
                  },
                ],
              };
            },
          }),
      },
    ],
    { outputDirectory: join(directory, "output") },
  );
  try {
    const base = await listen(server);
    const submit = async () => {
      const response = await fetch(base + "/search-runs", {
        method: "POST",
        body: JSON.stringify(window),
      });
      assert.equal(response.status, 202);
      return base + response.headers.get("Location");
    };
    const read = async (run: string) => {
      const response = await fetch(run + "/results");
      assert.equal(response.status, 200);
      return (await response.json()).items;
    };
    const original = await submit();
    const [first, other] = await read(original);
    assert.deepEqual(other.contentTags, ["遺產稅"]);
    assert.deepEqual(
      first.contentTags.sort(),
      ["保險給付", "信託", "受益人", "實質受益人", "扣繳", "境外所得"].sort(),
    );
    assert.deepEqual(first.keywords, []);
    revised = true;
    const next = await submit();
    assert.equal((await (await fetch(next)).json()).status, "complete");
    assert.deepEqual((await read(next))[0].contentTags, ["贈與稅"]);
    assert.deepEqual((await read(original))[0].contentTags, ["贈與稅"]);
  } finally {
    await stop(server);
  }
});

test("history uses one filter identity for current and former official source IDs", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-history-alias-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const official = defaultSearchProfile.sources.filter(({ id }) =>
    ["mof-news", "mof-law"].includes(id),
  );
  const sources: SourceDefinition[] = official.flatMap((definition) => {
    const { target } = definition.createTool();
    const createTool = (): SearchTool => ({
      target,
      async search() {
        return { status: "complete", stopReason: "end_of_listing" };
      },
    });
    return [
      { ...definition, createTool },
      { ...definition, id: definition.id.slice(4), createTool },
    ];
  });
  const runs = openSearchRuns(directory, { sources });
  try {
    for (const sourceIds of [
      ["news", "law"],
      ["mof-news", "mof-law"],
    ]) {
      await runs.submit(window, { sourceIds }).completion;
    }
  } finally {
    runs.close();
  }

  const server = createSearchServer(directory, sources, {
    outputDirectory: join(directory, "output"),
  });
  try {
    const base = await listen(server);
    const response = await fetch(base + "/search-runs");
    assert.equal(response.status, 200);
    const history = (await response.json()) as {
      sources: { id: string; historySourceId?: string }[];
    }[];
    const identities = Object.fromEntries(
      history.flatMap(({ sources }) =>
        sources.map(({ id, historySourceId }) => [id, historySourceId ?? id]),
      ),
    );
    assert.deepEqual(identities, {
      news: "mof-news",
      law: "mof-law",
      "mof-news": "mof-news",
      "mof-law": "mof-law",
    });
  } finally {
    await stop(server);
  }
});

test("groups a news batch across searches and reuses embeddings after a restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-events-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const day = "2026-12-04";
  const item = (
    path: string,
    title: string,
    publicationDate = day,
    description?: string,
  ) => ({
    title,
    url: `https://example.test/${path}`,
    publicationDate,
    description,
    dateBasis: {
      field: "published",
      raw: publicationDate,
      sourceUrl: source.url,
    },
  });
  const original = item("b", "遺產稅統計", day, "本月公布首批統計");
  let reporting = item("a", "統計報導", "2026-12-05");
  let onlyReporting = false;
  const correction = item("c", "統計更正", "2026-12-05");
  let correctionDisallowed = false;
  let correctionRequests = 0;
  const leadRequest: typeof fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/robots.txt") {
      return new Response(
        `User-agent: *\nDisallow: ${correctionDisallowed ? "/c" : ""}`,
      );
    }
    if (path === "/c") correctionRequests++;
    if (path === "/a") {
      return new Response(
        "<article><header><p>記者署名</p></header><p>統計報導正文</p><p>第二段</p></article>",
      );
    }
    return new Response(null, { status: 503 });
  };
  const sources: SourceDefinition[] = [
    {
      id: "official",
      publisher: { kind: "government", name: "Official" },
      createTool: () => ({
        target: source,
        async search(_, record) {
          record({
            items: [
              original,
              item("exclude", "活動公告"),
              item("outside", "遺產稅去年", "2026-12-03"),
            ],
            followUps: [],
          });
          return { status: "complete", stopReason: "end_of_listing" };
        },
      }),
    },
    {
      id: "media",
      createArticleLeadReader: () =>
        articleDescription(source.url, leadRequest),
      publisher: { kind: "media", name: "Media" },
      createTool: () => ({
        target: source,
        async search(_, record) {
          record({
            items: onlyReporting
              ? [
                  {
                    ...reporting,
                    keywordMatches: [
                      {
                        keyword: "遺產稅",
                        topicIds: ["tax"],
                        collectionMethod: "station_search",
                      },
                    ],
                  },
                ]
              : [reporting, correction],
            followUps: [],
          });
          return { status: "complete", stopReason: "end_of_listing" };
        },
      }),
    },
  ];
  const inputs: string[] = [];
  let invalidCorrection = true;
  const embeddings = {
    model: "offline-v1",
    async embed(text: string) {
      inputs.push(text);
      if (text.includes("首批統計")) return [1, 0];
      if (text.includes("統計報導")) return [0.8, 0.6];
      if (text.includes("統計更正"))
        return invalidCorrection ? [0, 0] : [0.25, Math.sqrt(0.9375)];
      throw new Error("Unexpected article sent for embedding");
    },
  };
  const options = { embeddings };
  let server = createSearchServer(directory, sources, options);
  try {
    let base = await listen(server);
    const submit = async (sourceId: string) => {
      const response = await fetch(`${base}/search-runs`, {
        method: "POST",
        body: JSON.stringify({
          start: window.start,
          end: window.end,
          sourceIds: [sourceId],
          keywords: ["遺產稅"],
        }),
      });
      assert.equal(response.status, 202);
      const location = response.headers.get("Location");
      assert.ok(location);
      for (let attempt = 0; attempt < 25; attempt++) {
        const run = await (await fetch(`${base}${location}`)).json();
        if (run.status === "complete") return location;
        await setTimeout(20);
      }
      throw new Error("Search did not finish.");
    };
    const requestBatch = (
      threshold: number,
      sourceIds = ["official", "media"],
    ) =>
      fetch(`${base}/news-events`, {
        method: "POST",
        body: JSON.stringify({
          start: day,
          end: "2026-12-05",
          sourceIds,
          threshold,
        }),
      });
    const cluster = async (threshold: number, sourceIds?: string[]) => {
      const response = await requestBatch(threshold, sourceIds);
      assert.equal(response.status, 200);
      return response.json();
    };
    await submit("official");
    await submit("media");
    onlyReporting = true;
    const mediaRunPath = await submit("media");
    onlyReporting = false;
    assert.equal((await requestBatch(-1)).status, 400);
    assert.equal((await requestBatch(0.25)).status, 502);
    invalidCorrection = false;
    const { groups } = await cluster(0.25);
    assert.deepEqual(
      groups.map(
        (group: { representative: { url: string } }) =>
          group.representative.url,
      ),
      [original.url, correction.url],
    );
    assert.deepEqual(
      groups[0].articles.map(
        ({ url, titleOnly }: { url: string; titleOnly: boolean }) => [
          url,
          titleOnly,
        ],
      ),
      [
        [reporting.url, false],
        [original.url, false],
      ],
    );
    assert.deepEqual(groups[0].representative.contentTags, ["遺產稅"]);
    assert.deepEqual(
      groups[1].articles.map(({ url }: { url: string }) => url),
      [correction.url],
    );
    assert.equal(inputs.length, 4);

    const originalSearch = await (
      await fetch(base + mediaRunPath + "/results")
    ).json();
    const scoped = await fetch(base + mediaRunPath + "/news-events", {
      method: "POST",
    });
    assert.equal(scoped.status, 200);
    const scopedGroups = (await scoped.json()).groups;
    const scopedArticles = scopedGroups.flatMap(
      (group: { articles: unknown[] }) => group.articles,
    );
    assert.deepEqual(scopedArticles, [
      {
        sourceId: "media",
        sourceName: source.name,
        articleKey: reporting.url,
        url: reporting.url,
        title: reporting.title,
        publicationDate: reporting.publicationDate,
        keywords: originalSearch.items[0].keywords,
        contentTags: [],
        lead: "統計報導正文",
        titleOnly: false,
      },
    ]);
    assert.deepEqual(scopedGroups[0].representative.keywords, ["遺產稅"]);
    assert.equal(inputs.length, 4);
    assert.equal(groups[1].representative.titleOnly, true);
    assert.equal(groups[0].articles[0].lead, "統計報導正文");
    assert.match(inputs[0], /統計報導正文/);
    assert.doesNotMatch(inputs[0], /第二段/);
    correctionDisallowed = true;
    const priorCorrectionRequests = correctionRequests;
    assert.equal(
      (await cluster(0.8)).groups[0].representative.url,
      reporting.url,
    );
    assert.equal(correctionRequests, priorCorrectionRequests);

    await stop(server);
    // Simulate a database created before publication descriptions were stored.
    const legacy = new DatabaseSync(join(directory, "search.sqlite"));
    try {
      legacy.exec("ALTER TABLE publications DROP COLUMN description");
    } finally {
      legacy.close();
    }
    server = createSearchServer(directory, sources, options);
    base = await listen(server);
    assert.equal((await cluster(0.1)).groups.length, 3);
    assert.equal((await cluster(0.25, ["media"])).groups.length, 1);
    assert.equal(inputs.length, 4);

    reporting = { ...reporting, description: "增加原文摘要" };
    await submit("media");
    await cluster(0.25);
    assert.equal(inputs.length, 5);
    assert.match(inputs[4], /增加原文摘要/);
    assert.doesNotMatch(inputs[4], /統計報導正文/);

    await stop(server);
    server = createSearchServer(directory, sources, {
      embeddings: {
        model: "offline-v2",
        async embed(text) {
          await embeddings.embed(text);
          if (text.includes("首批統計")) return [1, 0, 0];
          if (text.includes("統計報導")) return [0.6, 0.6, Math.sqrt(0.28)];
          return [0, 1, 0];
        },
      },
    });
    base = await listen(server);
    const ambiguous = await cluster(0.41);
    assert.equal(ambiguous.model, "offline-v2");
    assert.equal(ambiguous.groups.length, 3);
    assert.equal(inputs.length, 8);
  } finally {
    await stop(server);
  }
});

test(
  "streams vector provenance, cancels pending work and restores the latest completed groups",
  { timeout: 5_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "tax-radar-event-stream-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const titles = ["遺產稅甲", "遺產稅乙", "遺產稅丙"];
    const sourceDefinition: SourceDefinition = {
      id: "official",
      publisher: { kind: "government", name: "Official" },
      createTool: () => ({
        target: source,
        async search(_, record) {
          record({
            items: titles.map((title, index) => ({
              title,
              url: source.url + "/" + index,
              description: "稅務摘要",
              publicationDate: window.start,
              dateBasis: {
                field: "published",
                raw: window.start,
                sourceUrl: source.url,
              },
            })),
            followUps: [],
          });
          return { status: "complete", stopReason: "end_of_listing" };
        },
      }),
    };
    const runs = openSearchRuns(directory, { sources: [sourceDefinition] });
    const { runId, completion } = runs.submit(window);
    try {
      await completion;
    } finally {
      runs.close();
    }

    const inputs: string[] = [];
    let markCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      markCancelled = resolve;
    });
    let pause = true;
    let server = createSearchServer(directory, [sourceDefinition], {
      embeddings: {
        model: "offline-cancellation",
        async embed(text, signal, onUsage) {
          const title = titles.find((title) => text.includes(title));
          assert.ok(title);
          inputs.push(title);
          if (title === titles[1] && pause) {
            assert.ok(signal);
            await new Promise<void>((_, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  markCancelled();
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          }
          onUsage?.({ promptTokenCount: title === titles[2] ? 42 : 28 });
          return [1, 0];
        },
      },
    });

    const controller = new AbortController();
    try {
      let base = await listen(server);
      const path = `/search-runs/${runId}/news-events`;
      const url = base + path;
      const saved = async () => {
        const response = await fetch(base + path);
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.equal(await saved(), null);
      const start = (signal?: AbortSignal) =>
        fetch(url, {
          method: "POST",
          headers: { Accept: "application/x-ndjson" },
          signal,
        });
      const response = await start(controller.signal);
      assert.match(
        response.headers.get("Content-Type") ?? "",
        /application\/x-ndjson/,
      );
      assert.ok(response.body);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let progress = "";
      while (!progress.includes("遺產稅乙 · 呼叫 Gemini")) {
        const next = await reader.read();
        assert.equal(next.done, false);
        progress += decoder.decode(next.value, { stream: true });
      }
      controller.abort();
      await cancelled;
      assert.match(progress, /遺產稅甲 · 呼叫 Gemini/);
      assert.doesNotMatch(progress, /"type":"result"/);
      assert.deepEqual(inputs, titles.slice(0, 2));
      reader.releaseLock();
      assert.equal(await saved(), null);

      pause = false;
      const retry = await start();
      const records = (await retry.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.match(
        records
          .filter(({ type }) => type === "progress")
          .map(({ message }) => message)
          .join("\n"),
        /遺產稅甲 · 重用快取向量/,
      );
      assert.deepEqual(records.at(-1)?.result.embeddingUsage, {
        cached: 1,
        shared: 0,
        generated: 2,
      });
      const usage = records.at(-1)?.result.modelUsage;
      assert.deepEqual(usage, {
        models: ["offline-cancellation"],
        requests: 2,
        retries: 0,
        reportedRequests: 2,
        inputTokens: 70,
        peakInputTokens: 42,
      });
      assert.deepEqual(
        records.filter(({ type }) => type === "usage").at(-1)?.modelUsage,
        usage,
      );
      assert.deepEqual(inputs, [titles[0], titles[1], titles[1], titles[2]]);
      assert.deepEqual(await saved(), records.at(-1)?.result);

      const cached = await fetch(url, { method: "POST" });
      assert.equal(cached.status, 200);
      const latest = await cached.json();
      assert.deepEqual(latest.embeddingUsage, {
        cached: 3,
        shared: 0,
        generated: 0,
      });
      assert.deepEqual(latest.modelUsage, {
        models: ["offline-cancellation"],
        requests: 0,
        retries: 0,
        reportedRequests: 0,
      });
      assert.equal(inputs.length, 4);
      assert.deepEqual(await saved(), latest);

      await stop(server);
      server = createSearchServer(directory, [sourceDefinition], {
        embeddings: {
          model: "offline-unavailable",
          async embed() {
            throw new Error("Offline provider failure");
          },
        },
      });
      base = await listen(server);
      const failed = await fetch(base + path, { method: "POST" });
      assert.equal(failed.status, 502);
      assert.deepEqual(await saved(), latest);

      await stop(server);
      server = createSearchServer(directory, [sourceDefinition]);
      base = await listen(server);
      assert.deepEqual(await saved(), latest);
    } finally {
      controller.abort();
      await stop(server);
    }
  },
);

test("rejects grouping searches with no eligible articles before requesting an embedding", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-empty-events-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let includeUntagged = false;
  const definition: SourceDefinition = {
    id: "official",
    publisher: { kind: "government", name: "財政部" },
    createTool: () => ({
      target: source,
      async search(_, record) {
        record({
          items: includeUntagged
            ? [
                {
                  title: "活動公告",
                  url: source.url + "/notice",
                  publicationDate: window.start,
                  dateBasis: {
                    field: "發布日期",
                    raw: window.start,
                    sourceUrl: source.url,
                  },
                },
              ]
            : [],
          followUps: [],
        });
        return { status: "complete", stopReason: "end_of_listing" };
      },
    }),
  };
  const runs = openSearchRuns(directory, { sources: [definition] });
  const runIds: string[] = [];
  try {
    for (const withArticle of [false, true]) {
      includeUntagged = withArticle;
      const { runId, completion } = runs.submit(window);
      await completion;
      runIds.push(runId);
    }
  } finally {
    runs.close();
  }

  const embed = t.mock.fn(async () => [1, 0]);
  const server = createSearchServer(directory, [definition], {
    embeddings: { model: "offline-empty-batch", embed },
  });
  try {
    const base = await listen(server);
    for (const runId of runIds) {
      const path = `${base}/search-runs/${runId}/news-events`;
      const response = await fetch(path, { method: "POST" });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), {
        error: "這次搜尋沒有可分群的新聞。",
      });
      assert.equal(await (await fetch(path)).json(), null);
    }
    assert.equal(embed.mock.callCount(), 0);
  } finally {
    await stop(server);
  }
});
