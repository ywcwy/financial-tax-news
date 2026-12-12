import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { searchWindow } from "../src/search.ts";
import { createCteeSource } from "../src/tools/media-search/ctee.ts";
import type {
  SearchEvidence,
  SearchProgress,
} from "../src/tools/search-tool.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");
const robots = readFileSync(
  new URL("./fixtures/ctee-robots.txt", import.meta.url),
  "utf8",
);
const denied = readFileSync(
  new URL("./fixtures/ctee-search-403.html", import.meta.url),
  "utf8",
);
const topics = [
  { id: "income-tax", name: "所得稅", keywords: ["所得稅"] },
  { id: "cross-border-tax", name: "跨國稅務", keywords: ["所得稅"] },
];
const origin = "https://www.ctee.com.tw";
const startArticle = "/news/20261202700001-430104";
const endArticle = "/news/20261208700002-430104";

function article(date: string, title: string) {
  return `<meta property="article:published_time" content="${date}">
    <meta property="article:modified_time" content="2026-12-05T09:00:00+08:00">
    <h1>${title}</h1>`;
}

async function search(
  options: Parameters<typeof createCteeSource>[0],
  progress?: SearchProgress,
) {
  const evidence: SearchEvidence[] = [];
  const outcome = await createCteeSource({
    topics,
    wait: async () => {},
    ...options,
  })
    .createTool()
    .search(window, (entry) => evidence.push(entry), progress);
  const keywordSearches = evidence.flatMap((entry) =>
    "search" in entry && entry.search ? [entry.search] : [],
  );
  return {
    outcome,
    keywordSearches,
    items: evidence.flatMap(({ items }) => items),
    followUps: evidence.flatMap(({ followUps }) => followUps),
  };
}

test("rechecks robots after the captured station 403 and confirms only allowed originals inside the inclusive window", async () => {
  const events: string[] = [];
  const result = await search({
    request: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, origin);
      assert.equal(init?.redirect, "manual");
      assert.equal(
        new Headers(init?.headers).get("User-Agent"),
        "financial-tax-news/1.0",
      );
      const path = decodeURIComponent(url.pathname);
      events.push(path);
      switch (path) {
        case "/robots.txt":
          return new Response(robots);
        case "/search/所得稅":
          return new Response(denied, { status: 403 });
        case startArticle:
          return new Response(article("2026-12-02T00:00:00+08:00", "起日原文"));
        case endArticle:
          return new Response(article("2026-12-08T23:59:00+08:00", "訖日原文"));
        default:
          return new Response(article("2026-12-09T00:00:00+08:00", "窗外文章"));
      }
    },
    siteSearch: {
      async search(query) {
        events.push(query);
        return [
          `${origin}${startArticle}`,
          `${origin}${startArticle}?from=duplicate`,
          `https://ctee.com.tw${startArticle}`,
          `https://sub.www.ctee.com.tw${startArticle}`,
          `${origin}${endArticle}`,
          `${origin}/news/20261209700003-430104`,
        ].map((url) => ({ url, title: "搜尋線索" }));
      },
    },
  });

  assert.deepEqual(events, [
    "/robots.txt",
    "/search/所得稅",
    "/robots.txt",
    "/robots.txt",
    "site:www.ctee.com.tw 所得稅",
    startArticle,
    endArticle,
    "/news/20261209700003-430104",
  ]);
  assert.deepEqual(
    result.items.map(({ title, publicationDate }) => [title, publicationDate]),
    [
      ["起日原文", "2026-12-02"],
      ["訖日原文", "2026-12-08"],
    ],
  );
  assert.deepEqual(result.items[0]?.dateBasis, {
    field: "工商時報原文／刊登日期",
    raw: "2026-12-02T00:00:00+08:00",
    sourceUrl: origin + startArticle,
  });
  assert.deepEqual(result.items[1]?.keywordMatches, [
    {
      keyword: "所得稅",
      topicIds: ["income-tax", "cross-border-tax"],
      collectionMethod: "site_search",
      query: "site:www.ctee.com.tw 所得稅",
      reason: result.keywordSearches[0]?.reason,
    },
  ]);
  assert.match(result.keywordSearches[0]?.reason ?? "", /403/);
  assert.equal(result.outcome.status, "partial");
  assert.ok(result.followUps.some(({ detail }) => detail.includes("403")));
});

test("follows published HTML pagination and preserves confirmed results when continuation fails", async () => {
  const requests: string[] = [];
  const progress: string[] = [];
  const result = await search(
    {
      topics: [
        { id: "tax", name: "稅務", keywords: ["所得稅", "贈與稅", "所得稅"] },
      ],
      request: async (input) => {
        const url = new URL(String(input));
        const path = decodeURIComponent(url.pathname) + url.search;
        requests.push(path);
        switch (path) {
          case "/robots.txt":
            return new Response(robots);
          case "/search/所得稅":
            return new Response(`<main><section aria-label="搜尋結果">
            <article>
              <h2><a href="${startArticle}">起日報導</a></h2>
              <time itemprop="datePublished" datetime="2026-12-02T01:00:00+08:00"></time>
            </article>
            <article>
              <h2><a href="https://ctee.com.tw${endArticle}">其他網站</a></h2>
              <time itemprop="datePublished" datetime="2026-12-08"></time>
            </article>
            <a rel="next" href="?page=2">下一頁</a>
          </section></main>`);
          case "/search/所得稅?page=2":
            return new Response(denied, { status: 403 });
          case "/search/贈與稅":
            return new Response("<main><p>查無搜尋結果</p></main>");
          default:
            assert.fail(`unexpected request: ${url}`);
        }
      },
    },
    (message) => progress.push(message),
  );

  assert.deepEqual(progress, [
    "關鍵字 1/2「所得稅」，讀取第 1 頁。",
    "關鍵字 1/2「所得稅」，第 1 頁讀到 2 筆。",
    "關鍵字 1/2「所得稅」，讀取第 2 頁。",
    "關鍵字 2/2「贈與稅」，讀取第 1 頁。",
    "關鍵字 2/2「贈與稅」，第 1 頁讀到 0 筆。",
  ]);
  assert.deepEqual(requests, [
    "/robots.txt",
    "/search/所得稅",
    "/search/所得稅?page=2",
    "/robots.txt",
    "/search/贈與稅",
    "/robots.txt",
  ]);
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(
    result.items.map(({ url, publicationDate }) => [url, publicationDate]),
    [[origin + startArticle, "2026-12-02"]],
  );
  assert.equal(
    result.items[0]?.keywordMatches?.[0]?.collectionMethod,
    "station_search",
  );
  assert.equal(
    result.keywordSearches.find(({ keyword }) => keyword === "贈與稅")?.reason,
    undefined,
  );
  assert.equal(result.keywordSearches.at(-1)?.collectionMethod, "not_run");
  assert.ok(
    result.followUps.some(({ diagnostic }) => diagnostic?.httpStatus === 403),
  );
});

test("stops a blocked article collection path after robots rules change", async () => {
  const requests: string[] = [];
  const result = await search({
    request: async (input) => {
      const { pathname } = new URL(String(input));
      requests.push(pathname);
      if (pathname === "/robots.txt") {
        const restrictions = requests.length > 1 ? "Disallow: /news/\n" : "";
        return new Response(
          `User-agent: *\nDisallow: /search/贈與稅\n${restrictions}`,
        );
      }
      if (pathname.startsWith("/search/"))
        return new Response(denied, { status: 403 });
      assert.fail(`disallowed article requested: ${pathname}`);
    },
    siteSearch: {
      async search() {
        assert.fail("the article scope was disallowed after the 403");
      },
    },
  });
  assert.deepEqual(requests, [
    "/robots.txt",
    "/search/%E6%89%80%E5%BE%97%E7%A8%85",
    "/robots.txt",
    "/robots.txt",
  ]);
  assert.equal(result.outcome.status, "partial");
  assert.equal(result.items.length, 0);
  assert.equal(result.keywordSearches.at(-1)?.collectionMethod, "not_run");
  assert.ok(
    result.followUps.some(({ detail }) =>
      detail.includes("不允許讀取補查範圍"),
    ),
  );
});

test("leaves bulk fallback pending when station searches are disallowed", async () => {
  const result = await search({
    topics: [{ id: "tax", name: "稅務", keywords: ["所得稅", "贈與稅"] }],
    request: async (input) => {
      assert.equal(new URL(String(input)).pathname, "/robots.txt");
      return new Response("User-agent: financial-tax-news\nDisallow: /search/");
    },
    siteSearch: {
      async search() {
        assert.fail("bulk site search requires the user's decision");
      },
    },
  });
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(
    result.keywordSearches.map(({ keyword, collectionMethod }) => [
      keyword,
      collectionMethod,
    ]),
    [
      ["所得稅", "not_run"],
      ["贈與稅", "not_run"],
    ],
  );
  assert.ok(
    result.followUps.some(({ detail }) =>
      detail.includes("2 個關鍵字需要補查"),
    ),
  );
});

test("honors a robots rule written with a literal Chinese keyword", async () => {
  const requests: string[] = [];
  const result = await search({
    topics: [{ id: "tax", name: "稅務", keywords: ["所得稅", "贈與稅"] }],
    request: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      requests.push(path);
      if (path === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /search/所得稅$\n");
      }
      return new Response("<main><p>查無搜尋結果</p></main>");
    },
  });
  assert.deepEqual(requests, ["/robots.txt", "/search/贈與稅", "/robots.txt"]);
  assert.equal(result.keywordSearches[0]?.collectionMethod, "not_run");
  assert.equal(result.keywordSearches[1]?.collectionMethod, "station_search");
});

test("keeps coverage pending when a terminal list has an unrecognized article", async () => {
  const result = await search({
    request: async (input) => {
      if (new URL(String(input)).pathname === "/robots.txt")
        return new Response(robots);
      return new Response(`<main><section aria-label="搜尋結果">
        <article><a href="${startArticle}">起日報導</a>
          <time itemprop="datePublished" datetime="2026-12-02"></time>
        </article>
        <article><h2>網址缺漏的報導</h2></article>
        <a rel="next" aria-disabled="true">下一頁</a>
      </section></main>`);
    },
  });
  assert.equal(result.items[0]?.title, "起日報導");
  assert.equal(result.outcome.status, "partial");
  assert.ok(
    result.followUps.some(({ detail }) =>
      detail.includes("1 筆站內結果無法辨識"),
    ),
  );
});

test("stops requesting fallback articles when the robots recheck is unavailable", async () => {
  const requests: string[] = [];
  let checks = 0;
  const result = await search({
    request: async (input) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === "/robots.txt") {
        return ++checks < 4
          ? new Response(robots)
          : new Response(null, { status: 503 });
      }
      return new Response(denied, { status: 403 });
    },
    siteSearch: {
      async search() {
        return [startArticle, endArticle].map((path) => ({
          url: origin + path,
          title: "搜尋線索",
        }));
      },
    },
  });
  assert.ok(requests.includes(startArticle));
  assert.ok(!requests.includes(endArticle));
  assert.ok(
    result.followUps.some(({ detail }) => detail.includes("robots.txt 失敗")),
  );
});

test("stops CTEE collection after an explicit automated-access block", async () => {
  const requests: string[] = [];
  const result = await search({
    topics: [{ id: "tax", name: "稅務", keywords: ["跨境", "所得稅"] }],
    fallbackKeywords: ["跨境", "所得稅"],
    request: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      requests.push(path);
      if (path === "/robots.txt") return new Response(robots);
      if (path === "/search/跨境") {
        return new Response(
          `<body><div class="note">
          <h1>工商時報已停止您訪問本網站</h1>
          <p>對於使用未經認證之機器人、爬蟲程式等非自然人為訪問行為，給予停止訪問的權限。</p>
        </div></body>`,
          { status: 403 },
        );
      }
      assert.fail(`unexpected CTEE request: ${path}`);
    },
    siteSearch: {
      async search() {
        assert.fail(
          "the site explicitly blocked the network from verifying articles",
        );
      },
    },
  });
  assert.deepEqual(requests, ["/robots.txt", "/search/跨境", "/robots.txt"]);
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(
    result.keywordSearches.map(({ keyword, collectionMethod }) => [
      keyword,
      collectionMethod,
    ]),
    [
      ["跨境", "station_search"],
      ["所得稅", "not_run"],
    ],
  );
  assert.ok(
    result.followUps.every(({ detail }) => detail.includes("自動化存取")),
  );
});
