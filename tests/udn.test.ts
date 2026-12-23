import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { mediaSearchTopics } from "../src/media-search-settings.ts";
import { searchWindow } from "../src/search.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { openUdnBrowserSession } from "../src/tools/media-search/udn-browser.ts";
import { createUdnSource } from "../src/tools/media-search/udn.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");

for (const failingOperation of ["dispose", "fulfill"] as const) {
  test(
    `continues to another UDN keyword after a background ${failingOperation} failure`,
    { timeout: 15_000, skip: !process.env.RUN_BROWSER_TESTS },
    async (t) => {
      const background = new EventEmitter();
      const backgroundReady = once(background, "ready").then(() => {});
      const launch = chromium.launch.bind(chromium);
      t.mock.method(chromium, "launch", async () => {
        const browser = await launch({ headless: true });
        const newPage = browser.newPage.bind(browser);
        t.mock.method(
          browser,
          "newPage",
          async (...args: Parameters<typeof newPage>) => {
            const page = await newPage(...args);
            const context = page.context();
            const contextClosed = new Promise<void>((resolve) => {
              context.once("close", () => resolve());
            });
            const registerRoute = context.route.bind(context);
            t.mock.method(
              context,
              "route",
              async (
                ...[pattern, handler]: Parameters<typeof registerRoute>
              ) => {
                await registerRoute(pattern, async (route, request) => {
                  if (new URL(request.url()).pathname === "/background") {
                    if (failingOperation === "fulfill") {
                      const fulfill = route.fulfill.bind(route);
                      t.mock.method(
                        route,
                        "fulfill",
                        async (options: Parameters<typeof fulfill>[0]) => {
                          // Playwright must try to transfer a response whose body is gone.
                          assert.ok(options?.response);
                          await options.response.dispose();
                          await fulfill(options);
                        },
                      );
                      try {
                        await handler(route, request);
                      } finally {
                        background.emit("ready");
                      }
                      return;
                    }
                    const fetchResponse = route.fetch.bind(route);
                    t.mock.method(
                      route,
                      "fetch",
                      async (
                        ...fetchArgs: Parameters<typeof fetchResponse>
                      ) => {
                        const response = await fetchResponse(...fetchArgs);
                        const dispose = response.dispose.bind(response);
                        t.mock.method(response, "dispose", async () => {
                          // Hold the real disposal call until the context can no longer service it.
                          background.emit("ready");
                          await contextClosed;
                          await dispose();
                        });
                        return response;
                      },
                    );
                  }
                  await handler(route, request);
                });
              },
            );
            return page;
          },
        );
        return browser;
      });

      const server = createServer((request, response) => {
        if (request.url === "/background") {
          response.end("background data");
          return;
        }
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(
          request.url === "/first"
            ? `<p>共有 1 筆</p>
             <button onclick="document.querySelector('article').className = 'story-list__text'">載入更多</button>
             <article><a href="/news/story/1/2">第一篇</a></article>
             <script>fetch('/background').catch(() => {});</script>`
            : `<p>共有 1 筆</p>
             <article class="story-list__text"><a href="/news/story/1/3">第二篇</a></article>`,
        );
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const base = `http://127.0.0.1:${address.port}`;
        const session = await openUdnBrowserSession(
          "financial-tax-news",
          () => backgroundReady,
        );
        try {
          for (const [path, title] of [
            ["/first", "第一篇"],
            ["/second", "第二篇"],
          ]) {
            const loading = session.load(
              new URL(path, base),
              window.start,
              () => {},
              () => true,
            );
            if (path === "/first" && failingOperation === "fulfill") {
              await assert.rejects(loading, /Fetch response has been disposed/);
              continue;
            }
            const result = await loading;
            assert.equal(result.exhausted, true);
            assert.equal(result.loadedCount, 1);
            assert.match(result.html, new RegExp(title));
          }
        } finally {
          await session.close();
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
}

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
  const keywords = [
    ...new Set(mediaSearchTopics.flatMap(({ keywords }) => keywords)),
  ];
  const source = createUdnSource({
    wait: async () => {},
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

  assert.deepEqual(
    requests.map(({ pathname }) =>
      decodeURIComponent(pathname.split("/").at(-1)!),
    ),
    keywords,
  );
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
  assert.equal(result.keywordSearches.length, keywords.length);
  assert.deepEqual(
    result.completedKeywords,
    keywords.map((keyword) => ({ sourceId: "udn-news", keyword })),
  );
  assert.equal(result.keywordSearches[0]?.collectionMethod, "station_search");
  assert.equal(result.keywordSearches[0]?.query, requests[0]?.href);
  assert.equal(result.sources[0].id, "udn-news");
  assert.equal(result.items.length, 2 * keywords.length);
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
    wait: async () => {},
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

test("identifies each article separately when its listing date cannot be confirmed", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "tax-radar-udn-followup-items-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = createUdnSource({
    wait: async () => {},
    topics: [{ id: "topic", name: "主題", keywords: ["關鍵字"] }],
    request: async (input) => {
      const url = new URL(String(input));
      return url.pathname === "/robots.txt"
        ? new Response("User-agent: financial-tax-news\\nAllow: /\\n")
        : new Response(`
            <p>共有 2 筆</p>
            <div class="story-list__text"><a href="/news/story/1/111">第一篇無日期文章</a></div>
            <div class="story-list__text"><a href="/news/story/1/222">第二篇無日期文章</a></div>
          `);
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.followUps.length, 3);
  assert.deepEqual(
    result.followUps
      .filter(({ item }) => item)
      .map(({ item }) => [item?.title, item?.url]),
    [
      ["第一篇無日期文章", "https://udn.com/news/story/1/111"],
      ["第二篇無日期文章", "https://udn.com/news/story/1/222"],
    ],
  );
  assert.deepEqual(
    result.followUps
      .filter(({ item }) => item)
      .map(({ diagnostic }) => [
        diagnostic?.stage,
        diagnostic?.selector,
        diagnostic?.parsedTitle,
        diagnostic?.rawDateText,
      ]),
    [
      ["station_search", ".story-list__text a[href]", "第一篇無日期文章", ""],
      ["station_search", ".story-list__text a[href]", "第二篇無日期文章", ""],
    ],
  );
  const report = readFileSync(join(directory, "search-report.md"), "utf8");
  assert.match(
    report,
    /第一篇無日期文章／https:\/\/udn\.com\/news\/story\/1\/111/,
  );
  assert.match(
    report,
    /第二篇無日期文章／https:\/\/udn\.com\/news\/story\/1\/222/,
  );
  assert.match(report, /命中 2 個元素/);
  const json = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  );
  assert.equal(
    json.followUps[0].diagnostic.url,
    "https://udn.com/news/story/1/111",
  );
  assert.equal(json.followUps[0].item.rawDateText, "");
});

test("waits between requests to UDN", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-pacing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const waits: number[] = [];
  const requests: string[] = [];
  const source = createUdnSource({
    random: () => 0.5,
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
  assert.deepEqual(waits, [2_000, 2_000]);
});

test("opens the same keyword URL in a browser and uses its fully loaded results", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-browser-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let loadedUrl: URL | undefined;
  let loadedStartDate = "";
  let loadedUserAgent = "";
  let closed = false;
  const progress: string[] = [];
  const source = createUdnSource({
    wait: async () => {},
    topics: [{ id: "income-tax", name: "所得稅", keywords: ["綜合所得稅"] }],
    browserFactory: async (userAgent) => {
      loadedUserAgent = userAgent;
      return {
        async load(url, startDate, batchProgress, allowsPath) {
          loadedUrl = url;
          loadedStartDate = startDate;
          assert.equal(allowsPath(url), true);
          assert.equal(allowsPath(new URL("/news/preview/123", url)), false);
          batchProgress(1);
          batchProgress(1, 2);
          return {
            html: searchPage(),
            exhausted: true,
            actions: 3,
            loadedCount: 4,
            expectedCount: 4,
            stopReason: "expected_count_reached",
          };
        },
        async close() {
          closed = true;
        },
      };
    },
    request: async (input) => {
      const url = new URL(String(input));
      return url.pathname === "/robots.txt"
        ? new Response(
            "User-agent: financial-tax-news\nDisallow: /news/preview/\n",
          )
        : new Response('<p>找到 2 筆</p><div class="load-more">載入更多</div>');
    },
  });
  const runs = openSearchRuns(directory, {
    sources: [source],
    logProgress: (message) => progress.push(message),
  });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(
    loadedUrl?.href,
    "https://udn.com/search/word/2/%E7%B6%9C%E5%90%88%E6%89%80%E5%BE%97%E7%A8%85",
  );
  assert.equal(loadedStartDate, "2026-12-02");
  assert.equal(loadedUserAgent, "financial-tax-news/1.0");
  assert.deepEqual(
    progress
      .map((message) => message.split("] ").at(-1))
      .filter((message) => message?.startsWith("關鍵字 1/1")),
    [
      "關鍵字 1/1「綜合所得稅」，讀取第 1 頁。",
      "關鍵字 1/1「綜合所得稅」，第 1 頁讀到 0 筆。",
      "關鍵字 1/1「綜合所得稅」，讀取第 1 批。",
      "關鍵字 1/1「綜合所得稅」，第 1 批讀到 2 筆。",
    ],
  );
  assert.equal(closed, true);
  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 2);
  assert.equal(result.keywordSearches?.[0]?.collectionMethod, "browser_search");
  assert.equal(
    result.items[0]?.keywordMatches?.[0]?.collectionMethod,
    "browser_search",
  );
  assert.deepEqual(result.followUps, []);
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
    wait: async () => {},
    browserFactory: async () => {
      throw new Error("browser unavailable in test");
    },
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
      reason: "瀏覽器載入後仍無法確認完整結果。 browser unavailable in test",
    },
  ]);
  assert.deepEqual(
    result.keywordSearches?.map(({ collectionMethod, query }) => [
      collectionMethod,
      query,
    ]),
    [
      [
        "browser_search",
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
    wait: async () => {},
    browserFactory: async () => {
      throw new Error("browser unavailable in test");
    },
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

test("searches allowed keywords and uses a permitted site lead for a keyword-specific robots block", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-udn-robots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const siteQueries: string[] = [];
  const source = createUdnSource({
    wait: async () => {},
    topics: [{ id: "one", name: "測試主題", keywords: ["遺產稅", "信託"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.pathname === "/robots.txt") {
        return new Response(
          "User-agent: *\nDisallow: /search/word/2/遺產稅$\n",
        );
      }
      if (decodeURIComponent(url.pathname) === "/search/word/2/信託")
        return new Response("<p>查無相關結果</p>");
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
    requests.map((url) => decodeURIComponent(new URL(url).pathname)),
    [
      "/robots.txt",
      "/search/word/2/信託",
      "/robots.txt",
      "/news/story/7339/654321",
    ],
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
    wait: async () => {},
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
    wait: async () => {},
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

test("leaves an out-of-window UDN article pending when site search finds no confirmed result", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "tax-radar-udn-outside-fallback-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const topics = [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }];
  const source = createUdnSource({
    wait: async () => {},
    browserFactory: async () => {
      throw new Error("browser unavailable in test");
    },
    topics,
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt")
        return new Response("User-agent: *\\nAllow: /\\n");
      if (url.pathname.startsWith("/news/story/")) {
        return new Response(
          '<meta property="article:published_time" content="2026-12-01T08:00:00+08:00">',
        );
      }
      return new Response('<div class="load-more">載入更多</div>');
    },
    siteSearch: {
      async search() {
        return [
          { title: "窗外報導", url: "https://udn.com/news/story/7339/100" },
        ];
      },
    },
    userAgent: "financial-tax-news",
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "partial");
  assert.equal(result.items.length, 0);
  assert.ok(
    result.followUps.some(({ detail }) =>
      /沒有可核實的時間窗內原文/.test(detail),
    ),
  );
});
