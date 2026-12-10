import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { searchWindow } from "../src/search.ts";
import { createCteeSource } from "../src/tools/media-search/ctee.ts";
import type { SearchEvidence } from "../src/tools/search-tool.ts";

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

async function search(options: Parameters<typeof createCteeSource>[0]) {
  const evidence: SearchEvidence[] = [];
  const outcome = await createCteeSource({
    topics,
    wait: async () => {},
    ...options,
  })
    .createTool()
    .search(window, (entry) => evidence.push(entry));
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
  const result = await search({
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
          return new Response(`<main>
            <article>
              <h2><a href="${startArticle}">起日報導</a></h2>
              <time itemprop="datePublished" datetime="2026-12-02T01:00:00+08:00"></time>
            </article>
            <article>
              <h2><a href="https://ctee.com.tw${endArticle}">其他網站</a></h2>
              <time itemprop="datePublished" datetime="2026-12-08"></time>
            </article>
            <a rel="next" href="?page=2">下一頁</a>
          </main>`);
        case "/search/所得稅?page=2":
          return new Response(denied, { status: 403 });
        case "/search/贈與稅":
          return new Response("<main><p>查無搜尋結果</p></main>");
        default:
          assert.fail(`unexpected request: ${url}`);
      }
    },
  });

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
