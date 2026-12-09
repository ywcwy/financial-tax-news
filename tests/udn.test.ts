import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { searchWindow } from "../src/search.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { createUdnSource } from "../src/tools/media-search/udn.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");

function searchPage() {
  return `
    <p class="result-count">共有 4 筆</p>
    <article class="story-list__text">
      <h2><a href="https://udn.com/news/story/7339/123456">財稅相關報導</a></h2>
      <time datetime="2026-12-02T08:00:00+08:00">2026-12-02 08:00</time>
    </article>
    <article class="story-list__text">
      <h2><a href="https://money.udn.com/news/story/5612/123456">經濟日報子站報導</a></h2>
      <time datetime="2026-12-05T08:00:00+08:00">2026-12-05 08:00</time>
    </article>
    <article class="story-list__text">
      <h2><a href="https://udn.com/news/story/7339/123456">同關鍵字重複報導</a></h2>
      <time datetime="2026-12-02T08:00:00+08:00">2026-12-02 08:00</time>
    </article>
    <article class="story-list__text">
      <h2><a href="https://udn.com/news/story/7339/654321">訖日報導</a></h2>
      <time datetime="2026-12-08T08:00:00+08:00">2026-12-08 08:00</time>
    </article>
    <article class="story-list__text">
      <h2><a href="https://udn.com/news/story/7339/999999">窗外報導</a></h2>
      <time datetime="2026-12-01T08:00:00+08:00">2026-12-01 08:00</time>
    </article>`;
}

test("searches every unique keyword once and keeps topic matches in separate media output", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: URL[] = [];
  const source = createUdnSource({
    requestIntervalMs: 0,
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: financial-tax-news\nAllow: /\n");
      }
      requests.push(url);
      return new Response(searchPage());
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(requests.length, 58);
  assert.equal(
    requests.filter((url) => url.pathname.endsWith("/%E4%BF%A1%E8%A8%97"))
      .length,
    1,
  );
  assert.equal(
    requests.filter((url) =>
      url.pathname.endsWith("/%E7%A7%9F%E7%A8%85%E5%8D%94%E5%AE%9A"),
    ).length,
    1,
  );
  assert.equal(result.status, "complete");
  assert.equal(result.sources.length, 1);
  assert.ok(result.keywordSearches);
  assert.equal(result.keywordSearches.length, 58);
  assert.equal(result.keywordSearches[0]?.collectionMethod, "station_search");
  assert.equal(result.keywordSearches[0]?.query, requests[0]?.href);
  assert.equal(result.sources[0].id, "udn-news");
  assert.equal(result.items.length, 116);
  assert.ok(
    result.items.every(({ url }) => new URL(url).hostname === "udn.com"),
  );
  assert.deepEqual(
    [...new Set(result.items.map(({ publicationDate }) => publicationDate))],
    ["2026-12-02", "2026-12-08"],
  );

  const trustMatches = result.items
    .filter(({ keywordMatches }) => keywordMatches?.[0]?.keyword === "信託")
    .flatMap(({ keywordMatches }) => keywordMatches ?? []);
  assert.deepEqual(trustMatches[0]?.topicIds, [
    "inheritance-gift-tax",
    "high-asset-finance",
  ]);
  assert.equal(trustMatches.length, 2);
  assert.deepEqual(result.items[0]?.dateBasis, {
    field: "聯合新聞網搜尋結果／刊登日期",
    raw: "2026-12-02 08:00",
    sourceUrl: requests[0]?.href,
  });

  const exported = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(exported, result);
  assert.match(
    readFileSync(join(directory, "search-report.md"), "utf8"),
    /聯合新聞網[\s\S]+信託[\s\S]+2026-12-02/,
  );
});

test("uses the headline link when a result also has an image link and ignores breaking-news links", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-result-links-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const topics = [
    { id: "income-tax", name: "所得稅", keywords: ["綜合所得稅"] },
  ];
  const source = createUdnSource({
    requestIntervalMs: 0,
    topics,
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: financial-tax-news\\nAllow: /\\n");
      }
      return new Response(`
        <p>共有 1 筆</p>
        <div class="breaking-news"><a href="/news/story/7005/999999">15:01</a></div>
        <aside class="wrapper-aside__container">
          <a href="/news/story/7320/888888">側欄熱門新聞</a>
        </aside>
        <div class="story-list__news">
          <a href="/news/story/6656/123456"><img src="/photo.jpg"></a>
          <time datetime="2026-12-05 10:00"></time>
        </div>
        <div class="story-list__text">
          <a href="/news/story/6656/123456">搜尋命中的文章標題</a>
        </div>
      `);
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.title, "搜尋命中的文章標題");
  assert.equal(result.items[0]?.url, "https://udn.com/news/story/6656/123456");
  assert.equal(result.items[0]?.publicationDate, "2026-12-05");
  assert.deepEqual(result.followUps, []);
});

test("waits between requests to UDN", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-pacing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const waits: number[] = [];
  const requests: string[] = [];
  const source = createUdnSource({
    requestIntervalMs: 1_250,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
    topics: [{ id: "topic", name: "主題", keywords: ["甲", "乙"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url.href);
      return url.pathname === "/robots.txt"
        ? new Response("User-agent: financial-tax-news\\nAllow: /\\n")
        : new Response("<p>查無相關結果</p>");
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "complete");
  assert.equal(requests.length, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits.every((milliseconds) => milliseconds > 0));
  assert.ok(waits.every((milliseconds) => milliseconds <= 1_250));
});

test("uses a targeted site search only for one incomplete keyword and confirms the article date", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-fallback-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const topics = [
    { id: "inheritance-gift-tax", name: "遺產及贈與稅", keywords: ["遺產稅"] },
  ];
  const requested: string[] = [];
  const siteQueries: string[] = [];
  const source = createUdnSource({
    requestIntervalMs: 0,
    topics,
    request: async (input) => {
      const url = new URL(String(input));
      requested.push(url.href);
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: financial-tax-news\nAllow: /\n");
      }
      if (url.pathname.startsWith("/news/story/")) {
        return new Response(
          '<meta property="article:published_time" content="2026-12-05T08:00:00+08:00">',
        );
      }
      return new Response(
        '<html><body><div class="load-more">載入更多</div></body></html>',
      );
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [
          {
            title: "遺產稅報導",
            url: "https://udn.com/news/story/7339/654321",
          },
        ];
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.deepEqual(siteQueries, ["site:udn.com 遺產稅"]);
  assert.equal(
    requested.filter((url) => url.endsWith("/robots.txt")).length,
    2,
  );
  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.publicationDate, "2026-12-05");
  assert.deepEqual(result.items[0]?.keywordMatches, [
    {
      keyword: "遺產稅",
      topicIds: ["inheritance-gift-tax"],
      collectionMethod: "site_search",
      query: "site:udn.com 遺產稅",
      reason: "站內搜尋頁需要操作續載，無法確認完整結果。",
    },
  ]);
  assert.deepEqual(
    result.keywordSearches?.map(({ collectionMethod, query }) => [
      collectionMethod,
      query,
    ]),
    [
      [
        "station_search",
        "https://udn.com/search/word/2/%E9%81%BA%E7%94%A2%E7%A8%85",
      ],
      ["site_search", "site:udn.com 遺產稅"],
    ],
  );
});

test("refreshes UDN robots rules when the site-search provider fails", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-site-error-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const topics = [
    { id: "inheritance-gift-tax", name: "遺產及贈與稅", keywords: ["遺產稅"] },
  ];
  let robotsReads = 0;
  const source = createUdnSource({
    requestIntervalMs: 0,
    topics,
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        robotsReads++;
        return new Response("User-agent: financial-tax-news\\nAllow: /\\n");
      }
      return new Response('<div class="load-more">載入更多</div>');
    },
    siteSearch: {
      async search() {
        throw new Error("search provider unavailable");
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(robotsReads, 3);
  assert.equal(result.status, "partial");
  assert.match(result.followUps[0]?.detail ?? "", /重新檢查 UDN robots.txt/);
});

test("uses a permitted site-search lead when robots blocks the station-search path", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-robots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const siteQueries: string[] = [];
  const source = createUdnSource({
    requestIntervalMs: 0,
    topics: [{ id: "one", name: "測試主題", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /search/\n");
      }
      assert.match(url.pathname, /^\/news\/story\//);
      return new Response(
        '<meta property="article:published_time" content="2026-12-05T08:00:00+08:00">',
      );
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [
          {
            title: "遺產稅報導",
            url: "https://udn.com/news/story/7339/654321",
          },
        ];
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "complete");
  assert.deepEqual(siteQueries, ["site:udn.com 遺產稅"]);
  assert.deepEqual(
    requests.map((url) => new URL(url).pathname),
    ["/robots.txt", "/robots.txt", "/news/story/7339/654321"],
  );
  assert.equal(result.items[0]?.publicationDate, "2026-12-05");
  assert.deepEqual(result.followUps, []);
});

test("uses one targeted site search after a station-search 403 and refreshed robots rules", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-403-fallback-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const siteQueries: string[] = [];
  const source = createUdnSource({
    requestIntervalMs: 0,
    topics: [{ id: "income-tax", name: "所得稅", keywords: ["綜合所得稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: financial-tax-news\nAllow: /\n");
      }
      if (url.pathname.startsWith("/search/")) {
        return new Response("Denied", { status: 403 });
      }
      return new Response(
        '<meta property="article:published_time" content="2026-12-06T08:00:00+08:00"><meta property="og:title" content="所得稅報導">',
      );
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [
          {
            title: "搜尋摘要標題",
            url: "https://udn.com/news/story/7339/765432",
          },
        ];
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.deepEqual(siteQueries, ["site:udn.com 綜合所得稅"]);
  assert.equal(requests.filter((path) => path === "/robots.txt").length, 3);
  assert.deepEqual(result.followUps, []);
  assert.equal(result.status, "complete");
  assert.equal(result.items[0]?.title, "所得稅報導");
  assert.equal(result.items[0]?.publicationDate, "2026-12-06");
});

test("stops before bulk site searches when multiple station queries return 403", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-bulk-fallback-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stationRequests: string[] = [];
  const siteQueries: string[] = [];
  const source = createUdnSource({
    requestIntervalMs: 0,
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: financial-tax-news\nAllow: /\n");
      }
      stationRequests.push(url.href);
      return new Response("Denied", { status: 403 });
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [];
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(stationRequests.length, 2);
  assert.deepEqual(siteQueries, []);
  assert.equal(result.status, "partial");
  assert.match(result.followUps[0]?.detail ?? "", /等待使用者決定/);
});
