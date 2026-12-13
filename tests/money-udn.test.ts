import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { searchWindow } from "../src/search.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { createMoneyUdnSource } from "../src/tools/media-search/money-udn.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");

function resultPage() {
  return `
    <section class="listPage__searchResults">
      <ul class="story-list-holder">
        <li class="story-headline-wrapper">
          <div class="story__content">
            <a href="https://money.udn.com/money/story/1/200?from=edn_search_result"><h2>訖日報導</h2></a>
          </div>
          <time>2026-12-08 23:59</time>
        </li>
        <li class="story-headline-wrapper">
          <div class="story__content">
            <a href="https://money.udn.com/money/story/1/100?from=edn_search_result"><h2>起日報導</h2></a>
          </div>
          <time>2026-12-02 08:00</time>
        </li>
        <li class="story-headline-wrapper">
          <div class="story__content">
            <a href="https://udn.com/news/story/1/400"><h2>聯合新聞網報導</h2></a>
          </div>
          <time>2026-12-05 12:00</time>
        </li>
      </ul>
    </section>
    <div class="pagination">
      <a class="pagination__btn pagination__btn--next disable">下一頁</a>
    </div>`;
}

function pageWithArticles(
  articles: Array<{ url: string; title: string; date: string }>,
  hasNext: boolean,
) {
  return `<section class="listPage__searchResults"><ul>${articles
    .map(
      ({ url, title, date }) => `
        <li class="story-headline-wrapper">
          <div class="story__content"><a href="${url}"><h3 class="story__headline">${title}</h3></a></div>
          <time>${date}</time>
        </li>`,
    )
    .join(
      "",
    )}</ul><div class="pagination"><a class="pagination__btn--next${hasNext ? "" : " disable"}">下一頁</a></div></section>`;
}

test("searches each unique keyword once and keeps only dated results on money.udn.com", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const searchRequests: URL[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    random: () => 0,
    topics: [
      { id: "first", name: "第一主題", keywords: ["共用", "甲"] },
      { id: "second", name: "第二主題", keywords: ["共用"] },
    ],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      searchRequests.push(url);
      return new Response(resultPage(), {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.status, "complete");
  assert.deepEqual(
    searchRequests.map((url) => decodeURIComponent(url.pathname)),
    ["/search/result/1001/共用", "/search/result/1001/甲"],
  );
  assert.equal(result.sources[0]?.id, "money-udn-news");
  assert.equal(result.items.length, 4);
  assert.ok(
    result.items.every(({ url }) => new URL(url).hostname === "money.udn.com"),
  );
  assert.deepEqual(
    [...new Set(result.items.map(({ publicationDate }) => publicationDate))],
    ["2026-12-08", "2026-12-02"],
  );
  assert.deepEqual(result.items[0]?.keywordMatches?.[0]?.topicIds, [
    "first",
    "second",
  ]);
  assert.deepEqual(result.items[0]?.dateBasis, {
    field: "經濟日報搜尋結果／刊登日期",
    raw: "2026-12-08 23:59",
    sourceUrl: searchRequests[0]?.href,
  });
});

test("stops at the declared final page even when the raw next button looks enabled", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-final-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const searchRequests: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["綜合所得稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      searchRequests.push(decodeURIComponent(url.pathname));
      if (url.pathname.endsWith("/2")) return new Response("", { status: 404 });
      const html = pageWithArticles(
        [
          {
            url: "https://money.udn.com/money/story/1/501",
            title: "訖日報導",
            date: "2026-12-08 16:02",
          },
          {
            url: "https://money.udn.com/money/story/1/502",
            title: "起日報導",
            date: "2026-12-02 10:09",
          },
        ],
        true,
      ).replace(
        'class="listPage__searchResults"',
        'class="listPage__searchResults" data-page="1" data-finalpage="1"',
      );
      return new Response(html);
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;
  const pagination = result.keywordSearches?.[0]?.diagnostic?.pagination;

  assert.deepEqual(searchRequests, ["/search/result/1001/綜合所得稅"]);
  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.completedKeywords, [
    { sourceId: "money-udn-news", keyword: "綜合所得稅" },
  ]);
  assert.deepEqual(
    pagination?.pages.map(({ matchedElements }) => matchedElements),
    [2],
  );
  assert.equal(pagination?.stopReason, "end_of_listing");
});

test("uses reported zero results to stop on the first page or a later page", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-zero-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keywords = ["首頁零筆", "首頁零筆404", "次頁零筆"];
  const requests: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords }],
    request: async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      const path = decodeURIComponent(pathname).replace(
        "/search/result/1001/",
        "",
      );
      requests.push(path);
      if (path === "次頁零筆") {
        return new Response(
          pageWithArticles(
            [
              {
                url: "https://money.udn.com/money/story/1/611",
                title: "首頁的窗內報導",
                date: "2026-12-05 08:00",
              },
            ],
            true,
          ).replace(
            "</section>",
            '<div class="results-total">共找到<span class="results-total__number">1,200</span>筆</div></section>',
          ),
        );
      }
      return new Response(
        `<section class="listPage__searchResults">
          ${path === "首頁零筆" ? "<p>共找到 ０ 筆</p>" : '<div class="results-total">共找到<span class="results-total__number">0</span>筆</div>'}
          <a class="pagination__btn--next">下一頁</a>
        </section>`,
        { status: path === "首頁零筆404" ? 404 : 200 },
      );
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;
  const saved = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  );

  assert.deepEqual(requests, [
    ...keywords,
    "次頁零筆/2",
    "次頁零筆",
    "次頁零筆/2",
  ]);
  assert.equal(result.status, "complete");
  assert.deepEqual(
    result.items.map(({ title }) => title),
    ["首頁的窗內報導"],
  );
  assert.deepEqual(
    saved.completedKeywords,
    keywords.map((keyword) => ({
      sourceId: "money-udn-news",
      keyword,
    })),
  );
  assert.deepEqual(
    result.keywordSearches?.map(({ diagnostic }) =>
      diagnostic?.pagination?.pages.map(({ httpStatus, reportedTotal }) => [
        httpStatus,
        reportedTotal,
      ]),
    ),
    [
      [[200, 0]],
      [[404, 0]],
      [
        [200, 1200],
        [200, 0],
      ],
      [
        [200, 1200],
        [200, 0],
      ],
    ],
  );
  assert.deepEqual(
    result.keywordSearches?.map(
      ({ diagnostic }) => diagnostic?.pagination?.stopReason,
    ),
    [
      "end_of_listing",
      "end_of_listing",
      "date_filter_unverified",
      "end_of_listing",
    ],
  );
});

test("retries without the date filter and stops on a descending first page that crosses the start", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-first-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const searchRequests: URL[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      searchRequests.push(url);
      if (url.pathname.endsWith("/2")) return new Response("", { status: 404 });
      const html = pageWithArticles(
        [
          {
            url: "https://money.udn.com/money/story/1/601",
            title: "起日報導",
            date: "2026-12-02 08:00",
          },
          {
            url: "https://money.udn.com/money/story/1/602",
            title: "起日前報導",
            date: "2026-12-01 08:00",
          },
        ],
        true,
      ).replace(
        "</section>",
        '<div class="search-filter--sort"><input name="sort" value="desc" checked></div></section>',
      );
      return new Response(html);
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.deepEqual(
    searchRequests.map(({ searchParams }) => [
      searchParams.get("start_date"),
      searchParams.get("end_date"),
    ]),
    [
      ["20261202", "20261208"],
      [null, null],
    ],
  );
  assert.equal(searchRequests[0]?.searchParams.get("sort"), "desc");
  assert.equal(result.status, "complete");
  assert.deepEqual(
    result.items.map(({ title }) => title),
    ["起日報導"],
  );
  assert.deepEqual(
    result.keywordSearches?.map(
      ({ diagnostic }) => diagnostic?.pagination?.stopReason,
    ),
    ["date_filter_unverified", "before_window"],
  );
});

test("follows date-filtered pagination despite a date inversion and removes same-keyword overlap", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-pages-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const searchRequests: URL[] = [];
  const messagesBeforeRequests: (string | undefined)[] = [];
  const messages: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      searchRequests.push(url);
      messagesBeforeRequests.push(messages.at(-1));
      if (url.pathname.endsWith("/2")) {
        return new Response(
          pageWithArticles(
            [
              {
                url: "https://money.udn.com/money/story/1/200?from=next",
                title: "重複報導",
                date: "2026-12-05 09:00",
              },
              {
                url: "https://money.udn.com/money/story/1/202",
                title: "第二頁窗內報導",
                date: "2026-12-04 09:00",
              },
              {
                url: "https://money.udn.com/money/story/1/300",
                title: "起日後的插入報導",
                date: "2026-12-06 09:00",
              },
            ],
            false,
          ),
          { headers: { "content-type": "text/html; charset=UTF-8" } },
        );
      }
      return new Response(
        pageWithArticles(
          [
            {
              url: "https://money.udn.com/money/story/1/200",
              title: "訖日報導",
              date: "2026-12-08 09:00",
            },
            {
              url: "https://money.udn.com/money/story/1/201",
              title: "窗內報導",
              date: "2026-12-05 09:00",
            },
          ],
          true,
        ),
        { headers: { "content-type": "text/html; charset=UTF-8" } },
      );
    },
  });
  const runs = openSearchRuns(directory, {
    sources: [source],
    logProgress: (message) => messages.push(message),
  });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.status, "complete");
  assert.deepEqual(
    messagesBeforeRequests.map((message) => message?.split("] ").at(-1)),
    [
      "關鍵字 1/1「遺產稅」，讀取第 1 頁。",
      "關鍵字 1/1「遺產稅」，讀取第 2 頁。",
    ],
  );
  assert.equal(searchRequests.length, 2);
  assert.match(decodeURIComponent(searchRequests[1]!.pathname), /遺產稅\/2$/);
  assert.equal(searchRequests[1]!.search, searchRequests[0]!.search);
  assert.equal(searchRequests[1]?.searchParams.get("start_date"), "20261202");
  assert.equal(searchRequests[1]?.searchParams.get("end_date"), "20261208");
  assert.deepEqual(
    result.items.map(({ url }) => url),
    [
      "https://money.udn.com/money/story/1/200",
      "https://money.udn.com/money/story/1/201",
      "https://money.udn.com/money/story/1/202",
      "https://money.udn.com/money/story/1/300",
    ],
  );
  const secondPageDateBasis = result.items[2]!.dateBasis;
  assert.ok("sourceUrl" in secondPageDateBasis);
  assert.equal(secondPageDateBasis.sourceUrl, searchRequests[1]?.href);
  const pagination = result.keywordSearches?.[0]?.diagnostic?.pagination;
  assert.equal(pagination?.stopReason, "end_of_listing");
  assert.equal(pagination?.dateOrderChanged, true);
  assert.deepEqual(
    pagination?.pages.map(({ page, matchedElements, overlap }) => [
      page,
      matchedElements,
      overlap,
    ]),
    [
      [1, 2, 0],
      [2, 3, 1],
    ],
  );
  assert.ok(pagination?.pages.every(({ responseBytes }) => responseBytes > 0));
  assert.ok(
    pagination?.pages.every(
      ({ contentType }) => contentType === "text/html; charset=UTF-8",
    ),
  );
  assert.match(
    readFileSync(join(directory, "search-report.md"), "utf8"),
    /第 2 頁 3 筆、重複 1 筆/,
  );
});

test("uses one host-scoped site search after a station failure and confirms the article page", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-site-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const siteQueries: string[] = [];
  const requests: URL[] = [];
  const waits: number[] = [];
  const source = createMoneyUdnSource({
    random: () => 0.5,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      if (url.pathname.startsWith("/search/result/")) {
        return new Response("blocked", { status: 403 });
      }
      return new Response(`
        <meta property="og:title" content="經濟日報遺產稅報導">
        <meta property="article:published_time" content="2026-12-05T08:00:00+08:00">
      `);
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [
          {
            title: "搜尋結果標題",
            url: "https://money.udn.com/money/story/1/500",
          },
          {
            title: "重複線索",
            url: "https://money.udn.com/money/story/1/500?from=duplicate",
          },
          {
            title: "錯誤子站標題",
            url: "https://udn.com/news/story/1/600",
          },
        ];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.deepEqual(siteQueries, ["site:money.udn.com 遺產稅"]);
  assert.equal(
    requests.filter(({ pathname }) => pathname === "/robots.txt").length,
    3,
  );
  assert.deepEqual(waits, [2000, 2000, 2000, 2000, 2000, 2000]);
  assert.equal(
    requests.some(({ hostname }) => hostname === "udn.com"),
    false,
  );
  assert.equal(
    requests.filter(({ pathname }) => pathname.startsWith("/money/story/"))
      .length,
    1,
  );
  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 1);
  assert.equal(
    result.keywordSearches?.[0]?.diagnostic?.pagination?.pages[0]?.httpStatus,
    403,
  );
  assert.equal(result.items[0]?.publisher?.name, "經濟日報");
  assert.equal(result.items[0]?.title, "經濟日報遺產稅報導");
  assert.equal(result.items[0]?.publicationDate, "2026-12-05");
  assert.equal(
    result.items[0]?.keywordMatches?.[0]?.collectionMethod,
    "site_search",
  );
});

test("truncates transport error messages saved to diagnostics", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-error-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let robotsRequests = 0;
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        robotsRequests += 1;
        return new Response("User-agent: *\nAllow: /\n");
      }
      throw new Error("x".repeat(500));
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;
  const diagnostic = result.keywordSearches?.[0]?.diagnostic;

  assert.equal(robotsRequests, 3);
  assert.equal(diagnostic?.errorMessage?.length, "站內搜尋失敗：".length + 300);
  assert.ok(diagnostic?.errorMessage?.endsWith("x".repeat(300)));
});

test("applies refreshed robots rules to subsequent keyword requests", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-robots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [
      { id: "tax", name: "稅務", keywords: ["所得稅", "信託", "遺產稅"] },
    ],
    request: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      paths.push(path);
      if (path === "/robots.txt") {
        return new Response(
          paths.length === 1
            ? "User-agent: *\nAllow: /\n"
            : "User-agent: *\nDisallow: /search/result/1001/信託\n",
        );
      }
      if (path.endsWith("/所得稅"))
        return new Response("Unavailable", { status: 503 });
      return new Response(
        '<section class="listPage__searchResults"><span class="results-total__number">0</span></section>',
      );
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "partial");
  assert.deepEqual(paths, [
    "/robots.txt",
    "/search/result/1001/所得稅",
    "/robots.txt",
    "/search/result/1001/遺產稅",
  ]);
  assert.deepEqual(result.completedKeywords, [
    { sourceId: "money-udn-news", keyword: "遺產稅" },
  ]);
});

test("uses a targeted site search when robots disallows the station-search path", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-robots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: URL[] = [];
  const queries: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === "/robots.txt") {
        return new Response(
          "User-agent: *\nDisallow: /search/\nAllow: /money/story/\n",
        );
      }
      return new Response(`
        <meta property="og:title" content="robots 允許的文章">
        <meta property="article:published_time" content="2026-12-05T08:00:00+08:00">
      `);
    },
    siteSearch: {
      async search(query) {
        queries.push(query);
        return [
          {
            title: "站外線索標題",
            url: "https://money.udn.com/money/story/1/800",
          },
        ];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.deepEqual(queries, ["site:money.udn.com 遺產稅"]);
  assert.equal(
    requests.some(({ pathname }) => pathname.startsWith("/search/result/")),
    false,
  );
  assert.equal(result.status, "complete");
  assert.equal(result.items[0]?.title, "robots 允許的文章");
});

test("clears a listing-date follow-up after site search confirms that article page", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-date-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const url = "https://money.udn.com/money/story/1/900";
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const requestUrl = new URL(String(input));
      if (requestUrl.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      if (requestUrl.pathname.startsWith("/search/result/")) {
        return new Response(`
          <section class="listPage__searchResults">
            <li class="story-headline-wrapper">
              <div class="story__content">
                <a href="${url}"><h3 class="story__headline">列表有標題但沒有日期</h3></a>
              </div>
            </li>
          </section>
          <div class="pagination"><a class="pagination__btn--next disable">下一頁</a></div>
        `);
      }
      return new Response(`
        <meta property="og:title" content="內頁確認後的標題">
        <meta property="article:published_time" content="2026-12-05T08:00:00+08:00">
      `);
    },
    siteSearch: {
      async search() {
        return [{ title: "線索標題", url }];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.status, "complete");
  assert.deepEqual(result.followUps, []);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.publicationDate, "2026-12-05");
  assert.deepEqual(result.keywordSearches?.[0]?.diagnostic?.missingItems, [
    { title: "列表有標題但沒有日期", url, rawDateText: "" },
  ]);
  const saved = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(saved.completedKeywords, [
    { sourceId: "money-udn-news", keyword: "遺產稅" },
  ]);
  assert.deepEqual(saved.keywordSearches[0].diagnostic.missingItems, [
    { title: "列表有標題但沒有日期", url, rawDateText: "" },
  ]);
});

test("stops before bulk site searches when multiple Economic Daily queries fail", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-bulk-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const siteQueries: string[] = [];
  const stationQueries: string[] = [];
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [
      { id: "tax", name: "稅務", keywords: ["已完成", "甲", "乙", "未執行"] },
    ],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      stationQueries.push(url.href);
      if (decodeURIComponent(url.pathname).endsWith("/已完成")) {
        return new Response("<body>查無相關結果</body>");
      }
      return new Response("blocked", { status: 404 });
    },
    siteSearch: {
      async search(query) {
        siteQueries.push(query);
        return [];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.status, "partial");
  assert.equal(stationQueries.length, 3);
  assert.deepEqual(siteQueries, []);
  const saved = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(saved.completedKeywords, [
    { sourceId: "money-udn-news", keyword: "已完成" },
  ]);
  assert.ok(
    result.followUps.some(({ detail }) => /等待使用者決定/.test(detail)),
  );
});

test("resolves only the matching missing date and keeps earlier pagination coverage pending", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "tax-radar-money-udn-coverage-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const url = "https://money.udn.com/money/story/1/900";
  const unverified = "https://money.udn.com/money/story/1/901";
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const requestUrl = new URL(String(input));
      if (requestUrl.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      if (requestUrl.pathname.startsWith("/search/result/")) {
        if (requestUrl.pathname.endsWith("/2")) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(
          pageWithArticles(
            [
              { url: `${url}?from=station`, title: "已查證報導", date: "" },
              { url: unverified, title: "待補查報導", date: "" },
            ],
            true,
          ),
        );
      }
      assert.equal(requestUrl.href, url);
      return new Response(`
        <meta property="article:published_time" content="2026-12-08T08:00:00+08:00">
        <title>原文標題</title>
      `);
    },
    siteSearch: {
      async search() {
        return [{ title: "線索標題", url: `${url}#article` }];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "partial");
  assert.deepEqual(result.completedKeywords, []);
  assert.deepEqual(
    result.followUps.flatMap(({ item }) => item?.url ?? []),
    [unverified],
  );
  assert.ok(result.followUps.some(({ detail }) => detail.includes("HTTP 503")));
  assert.equal(result.items[0]?.title, "原文標題");
  assert.equal(result.items[0]?.publicationDate, "2026-12-08");
});

test("keeps a missing date from the bounded query when the retry fails", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const known = "https://money.udn.com/money/story/1/900";
  const missing = "https://money.udn.com/money/story/1/901";
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      if (url.searchParams.has("start_date")) {
        return new Response(
          pageWithArticles(
            [
              { url: missing, title: "列表報導缺少刊登日期", date: "" },
              {
                url: "https://money.udn.com/money/story/1/902",
                title: "時間窗以外",
                date: "2026-12-01",
              },
            ],
            false,
          ),
        );
      }
      if (url.pathname.startsWith("/search/result/")) {
        return new Response("unavailable", { status: 503 });
      }
      assert.equal(url.href, known);
      return new Response(
        '<meta property="article:published_time" content="2026-12-05T08:00:00+08:00">',
      );
    },
    siteSearch: {
      async search() {
        return [{ title: "已查證報導", url: known }];
      },
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "partial");
  assert.deepEqual(result.completedKeywords, []);
  assert.ok(result.followUps.some(({ item }) => item?.url === missing));
  assert.ok(result.followUps.some(({ detail }) => detail.includes("HTTP 503")));
  assert.equal(result.items[0]?.title, "已查證報導");
});

test("continues pagination when results are not ordered by publication date", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-order-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      if (url.pathname.endsWith("/2")) {
        return new Response(
          pageWithArticles(
            [
              {
                url: "https://money.udn.com/money/story/1/702",
                title: "時間窗以外報導",
                date: "2026-12-01 09:00",
              },
            ],
            false,
          ),
        );
      }
      return new Response(
        pageWithArticles(
          [
            {
              url: "https://money.udn.com/money/story/1/700",
              title: "較新報導",
              date: "2026-12-05 09:00",
            },
            {
              url: "https://money.udn.com/money/story/1/701",
              title: "較舊報導卻排在後面",
              date: "2026-12-08 09:00",
            },
          ],
          true,
        ),
      );
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window).completion;

  assert.equal(result.status, "complete");
  const pagination = result.keywordSearches?.at(-1)?.diagnostic?.pagination;
  assert.equal(pagination?.stopReason, "end_of_listing");
  assert.equal(pagination?.dateOrderChanged, true);
  assert.equal(pagination?.pages.length, 2);
});

test("parses captured Economic Daily search pages and keeps per-page response metadata", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-capture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pageOne = readFileSync(
    new URL("./fixtures/money-udn-page-1.html", import.meta.url),
    "utf8",
  );
  const pageTwo = readFileSync(
    new URL("./fixtures/money-udn-page-2.html", import.meta.url),
    "utf8",
  ).replace('data-finalpage="23"', 'data-finalpage="2"');
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /\n");
      }
      return new Response(url.pathname.endsWith("/2") ? pageTwo : pageOne, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(
    searchWindow("2026-10-10", "2026-11-30", "Asia/Taipei"),
  ).completion;
  const pagination = result.keywordSearches?.at(-1)?.diagnostic?.pagination;

  assert.equal(pagination?.pages.length, 2);
  assert.equal(pagination?.dateOrderChanged, true);
  assert.equal(pagination?.stopReason, "end_of_listing");
  assert.ok(result.items.length > 0);
  assert.ok(result.items.every(({ description }) => description?.trim()));
  assert.ok(
    result.items.every(
      ({ publicationDate }) =>
        publicationDate >= "2026-10-10" && publicationDate <= "2026-11-30",
    ),
  );
  assert.ok(
    pagination?.pages.every(
      ({ contentType }) => contentType === "text/html; charset=UTF-8",
    ),
  );
});

test("preserves diagnostics and reports unresolved coverage when the result list is missing", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-udn-empty-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = createMoneyUdnSource({
    wait: async () => {},
    topics: [{ id: "tax", name: "稅務", keywords: ["遺產稅"] }],
    request: async (input) =>
      new URL(String(input)).pathname === "/robots.txt"
        ? new Response("User-agent: *\nAllow: /\n")
        : new Response(
            "<html><title>搜尋</title><body>頁面沒有可辨識的清單</body></html>",
          ),
  });
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;

  assert.equal(result.status, "partial");
  assert.equal(result.items.length, 0);
  assert.ok(
    result.followUps.some(({ detail }) => /沒有可辨識的結果清單/.test(detail)),
  );
  assert.equal(
    result.keywordSearches?.[0]?.diagnostic?.pagination?.pages[0]
      ?.matchedElements,
    0,
  );
  assert.equal(
    result.keywordSearches?.[0]?.diagnostic?.pagination?.stopReason,
    "results_list_missing",
  );
});
