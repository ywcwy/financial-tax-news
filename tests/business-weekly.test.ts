import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { searchWindow } from "../src/search.ts";
import { createBusinessWeeklySource } from "../src/tools/media-search/business-weekly.ts";
import type { SearchEvidence } from "../src/tools/search-tool.ts";

const host = "www.businessweekly.com.tw";
const window = searchWindow("2026-07-15", "2026-12-03", "Asia/Taipei");
const allow = "User-agent: *\nAllow: /\n";
const wait = async () => {};

function fixture(name: string) {
  return readFileSync(
    new URL(`./fixtures/business-weekly-${name}`, import.meta.url),
    "utf8",
  );
}

function stationResponse(html: string) {
  return Response.json(html);
}

function capturedRows(page: number): string {
  return (JSON.parse(fixture(`page-${page}.json`)) as string).split(
    "<input",
  )[0]!;
}

function withTotal(rows: string, total: number) {
  return `${rows}<input type="hidden" id="hidTotalCount" value="${total}" />`;
}

test("collects body-text hits across pages and retains each keyword and the inclusive dates", async () => {
  const requested: Array<[string | null, string | null]> = [];
  const evidence: SearchEvidence[] = [];
  const progress: string[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [
      { id: "estate", name: "遺產及贈與稅", keywords: ["遺產稅", "贈與稅"] },
      { id: "finance", name: "財富管理", keywords: ["遺產稅"] },
    ],
    request: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, host);
      assert.equal(
        new Headers(init?.headers).get("User-Agent"),
        "financial-tax-news/1.0",
      );
      if (url.pathname === "/robots.txt") return new Response(allow);
      assert.equal(url.pathname, "/Search/GetSolrSearchData");
      assert.equal(init?.method, "POST");
      assert.equal(init.redirect, "manual");
      const form = new URLSearchParams(String(init.body));
      const keyword = form.get("wd");
      const page = form.get("page");
      requested.push([keyword, page]);
      assert.deepEqual([...form.keys()], ["wd", "page"]);
      if (keyword === "贈與稅") {
        return stationResponse(
          withTotal(capturedRows(1).split("</li>")[0]! + "</li>", 1),
        );
      }
      return stationResponse(
        withTotal(
          page === "1"
            ? capturedRows(1)
            : capturedRows(2) +
                capturedRows(1)
                  .replace("www.businessweekly.com.tw", "businessweekly.com.tw")
                  .replace("3017050", "3017051")
                  .replace("2026.11.02", "2026.12.04"),
          6,
        ),
      );
    },
  });

  const result = await source.createTool().search(
    window,
    (entry) => evidence.push(entry),
    (message) => progress.push(message),
  );

  assert.equal(result.status, "complete");
  assert.deepEqual(requested, [
    ["遺產稅", "1"],
    ["遺產稅", "2"],
    ["贈與稅", "1"],
  ]);
  const hits = evidence.flatMap(({ items }) => items);
  assert.deepEqual(
    hits.map((item) => item.publicationDate),
    ["2026-12-03", "2026-11-02", "2026-07-15", "2026-12-03"],
  );
  assert.ok(hits.every(({ url }) => new URL(url).hostname === host));
  assert.ok(hits[0] && !hits[0].title.includes("遺產稅"));
  assert.deepEqual(
    hits
      .filter(({ url }) => url.endsWith("/3018870"))
      .map(({ keywordMatches }) => keywordMatches?.[0]?.keyword),
    ["遺產稅", "贈與稅"],
  );
  assert.deepEqual(hits[0]?.keywordMatches?.[0]?.topicIds, [
    "estate",
    "finance",
  ]);
  assert.equal(hits[0]?.dateBasis.raw, "2026.12.03");
  assert.deepEqual(progress.slice(1, 3), [
    "關鍵字 1/2「遺產稅」，讀取第 1 頁。",
    "關鍵字 1/2「遺產稅」，第 1 頁讀到 2 筆。",
  ]);
  assert.ok(
    progress.some((message) =>
      /^關鍵字「遺產稅」完成，時間窗內收錄 \d+ 筆。$/.test(message),
    ),
  );
});

test("verifies a targeted site lead on the original article and preserves incomplete station coverage", async () => {
  const queries: string[] = [];
  const requests: string[] = [];
  const evidence: SearchEvidence[] = [];
  const original = `https://${host}/business/blog/3018870`;
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "estate", name: "遺產及贈與稅", keywords: ["遺產稅"] }],
    request: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/robots.txt") return new Response(allow);
      if (url.href === original) return new Response(fixture("article.html"));
      if (url.pathname === "/business/blog/99") {
        return new Response(
          '<meta property="article:modified_time" content="2026-12-02">',
        );
      }
      assert.equal(url.pathname, "/Search/GetSolrSearchData");
      const page = new URLSearchParams(String(init?.body)).get("page");
      return page === "1"
        ? stationResponse(
            withTotal(capturedRows(1).replace("2026.12.03", "未標示"), 3),
          )
        : new Response("forbidden", { status: 403 });
    },
    siteSearch: {
      async search(query) {
        queries.push(query);
        return [
          {
            title: "站外結果",
            url: "https://wealth.businessweekly.com.tw/business/blog/99",
          },
          { title: "原文有日期", url: original },
          {
            title: "原文僅提供更新日期",
            url: `https://${host}/business/blog/99`,
          },
        ];
      },
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));
  assert.equal(result.status, "partial");
  assert.deepEqual(queries, [`site:${host} 遺產稅`]);
  assert.deepEqual(requests, [
    "/robots.txt",
    "/Search/GetSolrSearchData",
    "/Search/GetSolrSearchData",
    "/robots.txt",
    "/robots.txt",
    "/business/blog/3018870",
    "/business/blog/99",
    "/robots.txt",
  ]);
  assert.deepEqual(
    evidence.flatMap(({ items }) => items.map(({ url }) => url)),
    [`https://${host}/business/blog/3017050`, original],
  );
  const item = evidence
    .flatMap(({ items }) => items)
    .find(({ url }) => url === original);
  assert.deepEqual(item?.dateBasis, {
    field: "商業周刊原文／刊登日期",
    raw: "2026-12-03T12:42:24+08:00",
    sourceUrl: original,
  });
  assert.equal(item?.keywordMatches?.[0]?.collectionMethod, "site_search");
  assert.equal(item?.keywordMatches?.[0]?.query, queries[0]);
  assert.match(item?.keywordMatches?.[0]?.reason ?? "", /403/);
  const issues = evidence.flatMap(({ followUps }) => followUps);
  assert.ok(
    issues.some(
      ({ diagnostic }) =>
        diagnostic?.pagination?.pages.at(-1)?.httpStatus === 403,
    ),
  );
  assert.ok(issues.some(({ item }) => item?.url?.endsWith("/99")));
  assert.ok(issues.every(({ item }) => item?.url !== original));
});

test("reports robots-blocked keywords and waits for a bulk fallback decision", async () => {
  const requests: string[] = [];
  const evidence: SearchEvidence[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅", "贈與稅"] }],
    request: async (input) => {
      const { pathname } = new URL(String(input));
      requests.push(pathname);
      assert.equal(pathname, "/robots.txt");
      return new Response(
        "User-agent: financial-tax-news\nDisallow: /Search\n",
      );
    },
    siteSearch: {
      async search() {
        assert.fail("bulk fallback needs approval");
      },
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));
  assert.equal(result.status, "partial");
  assert.deepEqual(requests, ["/robots.txt"]);
  assert.equal(
    evidence
      .flatMap(({ followUps }) => followUps)
      .filter(({ detail }) => detail.includes("等待使用者決定")).length,
    1,
  );
});

test("distinguishes a confirmed empty result from a repeated page with missing coverage", async () => {
  const evidence: SearchEvidence[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["零筆", "重複"] }],
    request: async (input, init) => {
      if (new URL(String(input)).pathname === "/robots.txt") {
        return new Response(allow);
      }
      const keyword = new URLSearchParams(String(init?.body)).get("wd");
      return keyword === "零筆"
        ? stationResponse(withTotal("", 0))
        : stationResponse(withTotal(capturedRows(1), 4));
    },
  });

  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));

  assert.equal(result.status, "partial");
  const [empty, repeated] = evidence.flatMap((entry) =>
    "requested" in entry ? [] : [entry],
  );
  assert.equal(empty?.search?.diagnostic?.pagination?.pages.length, 1);
  assert.deepEqual(empty?.followUps, []);
  assert.equal(
    repeated?.search?.diagnostic?.pagination?.pages.at(-1)?.overlap,
    2,
  );
  assert.equal(evidence.flatMap(({ items }) => items).length, 2);
  assert.match(repeated?.followUps[0]?.detail ?? "", /沒有新增文章網址/);
  const fallback = evidence.at(-1);
  assert.ok(fallback && !("requested" in fallback));
  assert.equal(fallback.search?.collectionMethod, "not_run");
});

test("reports changed totals and the page limit while retaining verified results", async () => {
  const evidence: SearchEvidence[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["總筆數變動", "達到上限"] }],
    request: async (input, init) => {
      if (new URL(String(input)).pathname === "/robots.txt") {
        return new Response(allow);
      }
      const form = new URLSearchParams(String(init?.body));
      const page = Number(form.get("page"));
      const rows = capturedRows(1)
        .replace("3018870", String(3018870 + page * 10))
        .replace("3017050", String(3017050 + page * 10));
      const total = form.get("wd") === "總筆數變動" && page > 1 ? 49 : 50;
      return stationResponse(withTotal(rows, total));
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));
  const [changed, capped] = evidence.flatMap((entry) =>
    "requested" in entry ? [] : [entry],
  );
  assert.equal(result.status, "partial");
  assert.deepEqual(
    changed?.search?.diagnostic?.pagination?.pages.map(
      ({ reportedTotal }) => reportedTotal,
    ),
    [50, 49],
  );
  assert.match(changed?.followUps[0]?.detail ?? "", /總筆數不一致/);
  assert.equal(
    evidence
      .flatMap(({ items }) => items)
      .filter(
        ({ keywordMatches }) => keywordMatches?.[0]?.keyword === "達到上限",
      ).length,
    40,
  );
  assert.equal(capped?.search?.diagnostic?.pagination?.pages.length, 20);
  assert.equal(
    capped?.search?.diagnostic?.pagination?.stopReason,
    "maximum_pages_reached",
  );
});

test("stops after a descending page crosses below the requested start date", async () => {
  const requestedPages: string[] = [];
  const evidence: SearchEvidence[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["資本利得"] }],
    request: async (input, init) => {
      if (new URL(String(input)).pathname === "/robots.txt") {
        return new Response(allow);
      }
      const page = new URLSearchParams(String(init?.body)).get("page")!;
      requestedPages.push(page);
      const rows = (
        page === "1"
          ? ["2026.08.01", "2026.07.16"]
          : ["2026.07.14", "2026.07.13"]
      )
        .map(
          (date, index) =>
            `<li><div class="article_item"><a href="/business/blog/${page}${index}"><span class="article_title">資本利得 ${date}</span></a><span class="article_info_date">${date}</span></div></li>`,
        )
        .join("");
      return stationResponse(withTotal(rows, 308));
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));
  const search = evidence.flatMap((entry) =>
    "requested" in entry || !entry.search ? [] : [entry.search],
  )[0];

  assert.equal(result.status, "complete");
  assert.deepEqual(requestedPages, ["1", "2"]);
  assert.equal(search?.diagnostic?.pagination?.stopReason, "before_window");
  assert.equal(search?.diagnostic?.pagination?.dateOrderChanged, false);
  assert.equal(evidence.flatMap(({ items }) => items).length, 2);
});

test("keeps valid rows from a response with a missing total and targets isolated keyword failures", async () => {
  const evidence: SearchEvidence[] = [];
  const queries: string[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [
      {
        id: "tax",
        name: "稅務",
        keywords: ["缺少總筆數", "伺服器錯誤", "成功"],
      },
    ],
    request: async (input, init) => {
      if (new URL(String(input)).pathname === "/robots.txt")
        return new Response(allow);
      const keyword = new URLSearchParams(String(init?.body)).get("wd");
      if (keyword === "缺少總筆數") return stationResponse(capturedRows(1));
      if (keyword === "伺服器錯誤") return new Response("", { status: 503 });
      return stationResponse(withTotal("", 0));
    },
    siteSearch: {
      async search(query) {
        queries.push(query);
        return [];
      },
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));

  assert.equal(result.status, "partial");
  assert.deepEqual(queries, [
    `site:${host} 缺少總筆數`,
    `site:${host} 伺服器錯誤`,
  ]);
  assert.equal(evidence.flatMap(({ items }) => items).length, 2);
  const firstIssue = evidence[0]?.followUps[0];
  assert.match(firstIssue?.detail ?? "", /未回傳有效的結果總筆數/);
  assert.equal(
    firstIssue?.diagnostic?.pagination?.pages[0]?.matchedElements,
    2,
  );
});

test("resolves a missing date when the same article is dated on a later page", async () => {
  const evidence: SearchEvidence[] = [];
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input, init) => {
      if (new URL(String(input)).pathname === "/robots.txt")
        return new Response(allow);
      const page = new URLSearchParams(String(init?.body)).get("page");
      return page === "1"
        ? stationResponse(
            withTotal(capturedRows(1).replace("2026.12.03", "未標示"), 4),
          )
        : stationResponse(withTotal(capturedRows(1) + capturedRows(2), 4));
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));

  assert.equal(result.status, "complete");
  assert.equal(evidence.flatMap(({ followUps }) => followUps).length, 0);
  const hits = evidence.flatMap(({ items }) => items);
  assert.equal(hits.filter(({ url }) => url.endsWith("3018870")).length, 1);
  assert.equal(
    hits.find(({ url }) => url.endsWith("3018870"))?.publicationDate,
    "2026-12-03",
  );
});

test("uses the original date when a fallback confirms a conflicting station date", async () => {
  const evidence: SearchEvidence[] = [];
  const original = `https://${host}/business/blog/3018870`;
  const source = createBusinessWeeklySource({
    wait,
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") return new Response(allow);
      if (url.href === original) {
        return new Response(
          fixture("article.html").replace("2026-12-03T", "2026-07-14T"),
        );
      }
      const page = new URLSearchParams(String(init?.body)).get("page");
      return page === "1"
        ? stationResponse(withTotal(capturedRows(1), 3))
        : new Response("", { status: 403 });
    },
    siteSearch: {
      async search() {
        return [{ title: "以原文為準", url: original }];
      },
    },
  });
  const result = await source
    .createTool()
    .search(window, (entry) => evidence.push(entry));

  assert.equal(result.status, "partial");
  assert.deepEqual(
    evidence.flatMap(({ items }) => items.map(({ url }) => url)),
    [`https://${host}/business/blog/3017050`],
  );
});
