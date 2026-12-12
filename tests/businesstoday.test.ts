import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { searchWindow } from "../src/search.ts";
import { createBusinessTodaySource } from "../src/tools/media-search/businesstoday.ts";
import type { SearchEvidence } from "../src/tools/search-tool.ts";

const origin = "https://www.businesstoday.com.tw";
const window = searchWindow("2026-12-02", "2026-12-07", "Asia/Taipei");
const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/businesstoday-${name}.html`, import.meta.url),
    "utf8",
  );
const firstPage = fixture("1");
const secondPage = fixture("2");
const topics = [
  { id: "income-tax", name: "所得稅", keywords: ["所得稅", "信託"] },
  { id: "inheritance", name: "遺產稅", keywords: ["所得稅", "遺產稅"] },
];

async function search(
  options: Parameters<typeof createBusinessTodaySource>[0],
) {
  const evidence: SearchEvidence[] = [];
  const outcome = await createBusinessTodaySource({
    topics,
    wait: async () => {},
    ...options,
  })
    .createTool()
    .search(window, (entry) => evidence.push(entry));
  return {
    outcome,
    items: evidence.flatMap(({ items }) => items),
    followUps: evidence.flatMap(({ followUps }) => followUps),
    searches: evidence.flatMap((entry) =>
      "search" in entry && entry.search ? [entry.search] : [],
    ),
  };
}

test("searches each keyword across live-shaped pages and preserves inclusive dates and distinct hits", async () => {
  const requests: string[] = [];
  const result = await search({
    request: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, origin);
      assert.equal(init?.redirect, "manual");
      assert.equal(
        new Headers(init?.headers).get("User-Agent"),
        "financial-tax-news/1.0",
      );
      if (url.pathname === "/robots.txt") return new Response("User-agent: *");
      assert.equal(url.pathname, "/group_search/article");
      assert.equal(url.searchParams.get("sortBy"), "latest");
      const keyword = url.searchParams.get("keywords")!;
      const page = url.searchParams.get("page") ?? "1";
      requests.push(`${keyword}/${page}`);
      if (keyword === "遺產稅") return new Response(fixture("empty"));
      return new Response(
        (page === "1"
          ? firstPage
          : secondPage.replace(
              "https://www.businesstoday.com.tw/article/category/183025/post/202612020027/",
              "https://sub.www.businesstoday.com.tw/article/category/183025/post/202612020027/",
            )
        ).replaceAll("keywords=所得稅", "keywords=" + keyword),
      );
    },
  });

  assert.deepEqual(requests, [
    "所得稅/1",
    "所得稅/2",
    "信託/1",
    "信託/2",
    "遺產稅/1",
  ]);
  assert.deepEqual(result.outcome, {
    status: "complete",
    stopReason: "before_window",
  });
  assert.deepEqual(result.followUps, []);
  const firstKeywordHits = result.items.filter(
    ({ keywordMatches }) => keywordMatches?.[0]?.keyword === "所得稅",
  );
  assert.deepEqual(
    firstKeywordHits.map(({ publicationDate }) => publicationDate),
    [
      "2026-12-07",
      "2026-12-04",
      "2026-12-04",
      "2026-12-04",
      "2026-12-03",
      "2026-12-02",
    ],
  );
  assert.equal(result.items.length, 12);
  assert.equal(
    firstKeywordHits[0]?.url,
    `${origin}/article/category/183013/post/202612010007/`,
  );
  assert.deepEqual(firstKeywordHits[0]?.keywordMatches?.[0]?.topicIds, [
    "income-tax",
    "inheritance",
  ]);
  assert.equal(firstKeywordHits[0]?.dateBasis.raw, "日期：2026-12-07");
  assert.equal(firstKeywordHits.at(-1)?.dateBasis.raw, "日期：2026-12-02");
  assert.equal(
    result.searches[0]?.diagnostic?.pagination?.pages[1]?.returnedPage,
    2,
  );
  assert.equal(
    result.searches[0]?.diagnostic?.pagination?.pages[1]?.overlap,
    0,
  );
});

test("keeps confirmed results when page two repeats page one and a listing date is missing", async () => {
  const result = await search({
    topics: [topics[0]!].map((topic) => ({ ...topic, keywords: ["所得稅"] })),
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") return new Response("User-agent: *");
      return new Response(firstPage.replace("日期：2026-12-07", "日期：不明"));
    },
    siteSearch: {
      async search() {
        return [];
      },
    },
  });
  assert.equal(result.outcome.status, "partial");
  assert.equal(result.items.length, 3);
  assert.equal(
    result.searches[0]?.diagnostic?.pagination?.pages[1]?.overlap,
    10,
  );
  assert.ok(result.followUps.some(({ detail }) => detail.includes("頁碼")));
  assert.ok(
    result.followUps.some(
      ({ item }) => item?.publicationDateText === "日期：不明",
    ),
  );
});

test("checks robots again after a 403 and confirms targeted leads using original publication metadata", async () => {
  const events: string[] = [];
  const articlePath = "/article/category/183013/post/202612100023/";
  const result = await search({
    topics: [{ ...topics[0]!, keywords: ["所得稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.origin, origin);
      events.push(url.pathname);
      if (url.pathname === "/robots.txt")
        return new Response("User-agent: *\nDisallow: /article/category/1/\n");
      if (url.pathname === "/group_search/article")
        return new Response("Forbidden", { status: 403 });
      assert.equal(url.pathname, articlePath);
      return new Response(
        fixture("article").replace(
          "2026-12-10T17:02:00",
          "2026-12-07T17:02:00",
        ),
      );
    },
    siteSearch: {
      async search(query) {
        events.push(query);
        return [
          `https://businesstoday.com.tw${articlePath}`,
          `${origin}/article/category/1/post/123/`,
          `${origin}${articlePath}`,
        ].map((url) => ({ url, title: "搜尋線索" }));
      },
    },
  });

  assert.deepEqual(events, [
    "/robots.txt",
    "/group_search/article",
    "/robots.txt",
    "/robots.txt",
    "site:www.businesstoday.com.tw 所得稅",
    articlePath,
  ]);
  assert.equal(result.outcome.status, "partial");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.publicationDate, "2026-12-07");
  assert.deepEqual(result.items[0]?.dateBasis, {
    field: "今週刊原文／刊登日期",
    raw: "2026-12-07T17:02:00+08:00",
    sourceUrl: `${origin}${articlePath}`,
  });
  const match = result.items[0]?.keywordMatches?.[0];
  assert.equal(match?.collectionMethod, "site_search");
  assert.equal(match?.query, "site:www.businesstoday.com.tw 所得稅");
  assert.match(match?.reason ?? "", /403/);
});

test("defers bulk fallback when robots blocks the station search", async () => {
  const urls: string[] = [];
  const result = await search({
    request: async (input) => {
      urls.push(String(input));
      return new Response("User-agent: *\nDisallow: /group_search/");
    },
    siteSearch: {
      async search(query) {
        assert.fail(`Unexpected site: query ${query}`);
      },
    },
  });
  assert.deepEqual(urls, [`${origin}/robots.txt`]);
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(
    result.searches.map(({ collectionMethod }) => collectionMethod),
    ["not_run", "not_run", "not_run"],
  );
  assert.ok(
    result.followUps.some(({ detail }) =>
      /3 個關鍵字.*須由使用者決定/.test(detail),
    ),
  );
});

test("attempts targeted fallback for isolated keyword failures after station search succeeds for another", async () => {
  const queries: string[] = [];
  const result = await search({
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") return new Response("User-agent: *");
      if (url.searchParams.get("keywords") === "所得稅")
        return new Response(fixture("empty"));
      return new Response("Forbidden", { status: 403 });
    },
    siteSearch: {
      async search(query) {
        queries.push(query);
        return [];
      },
    },
  });
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(queries, [
    "site:www.businesstoday.com.tw 信託",
    "site:www.businesstoday.com.tw 遺產稅",
  ]);
});

test("rechecks a failed robots preflight before starting station searches", async () => {
  let robotsReads = 0;
  const result = await search({
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") {
        return ++robotsReads === 1
          ? new Response("Unavailable", { status: 503 })
          : new Response("User-agent: *");
      }
      return new Response(fixture("empty"));
    },
  });
  assert.equal(robotsReads, 2);
  assert.equal(result.outcome.status, "complete");
  assert.equal(result.searches.length, 3);
});

test("retains confirmed results and marks coverage partial when the station page limit is reached", async () => {
  const result = await search({
    topics: [{ ...topics[0]!, keywords: ["所得稅"] }],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt") return new Response("User-agent: *");
      const page = Number(url.searchParams.get("page") ?? 1);
      const articles = Array.from({ length: 10 }, (_, row) => {
        const id = 202612070000 + page * 10 + row;
        return `<div class="searchitem__item">
          <a class="searchitem__title-link" href="/article/category/183013/post/${id}/">文章 ${id}</a>
          <p class="searchitem__date">日期：2026-12-07</p>
        </div>`;
      }).join("");
      url.searchParams.set("page", String(page + 1));
      return new Response(`
        <input name="sortBy" value="latest" checked>
        <span class="searchinfo__info-total">210</span>
        <div class="searchresultbox">
          ${articles}
          <ul class="columnist-pagination">
            <li class="active">${page}</li>
            <li><a href="${url.href}">${page + 1}</a></li>
          </ul>
        </div>
      `);
    },
  });
  assert.equal(result.outcome.status, "partial");
  assert.equal(result.items.length, 200);
  assert.equal(result.searches[0]?.diagnostic?.pagination?.pages.length, 20);
  assert.ok(result.followUps.some(({ detail }) => /20 頁上限/.test(detail)));
});

for (const [originalDate, retainsListing] of [
  ["2026-12-07", true],
  ["2026-12-08", false],
] as const) {
  test(`reconciles the listing with the verified original date ${originalDate}`, async () => {
    const articleUrl = `${origin}/article/category/183013/post/202612010007/`;
    const unresolvedUrl = `${origin}/article/unrecognized-article`;
    const result = await search({
      topics: [{ ...topics[0]!, keywords: ["所得稅"] }],
      request: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/robots.txt")
          return new Response("User-agent: *");
        if (url.href === articleUrl) {
          return new Response(
            fixture("article").replace(
              "2026-12-10T17:02:00",
              `${originalDate}T17:02:00`,
            ),
          );
        }
        if (url.searchParams.has("page")) {
          return new Response(secondPage.replaceAll("1515", "20"));
        }
        return new Response(
          firstPage
            .replaceAll("1515", "20")
            .replace(
              `${origin}/article/category/183022/post/202612030006/`,
              unresolvedUrl,
            ),
        );
      },
      siteSearch: {
        async search() {
          return [{ title: "搜尋線索", url: articleUrl }];
        },
      },
    });

    assert.equal(result.outcome.status, "partial");
    const matches = result.items.filter(({ url }) => url === articleUrl);
    assert.deepEqual(
      matches.map((item) => ({
        date: item.publicationDate,
        method: item.keywordMatches?.[0]?.collectionMethod,
      })),
      retainsListing ? [{ date: originalDate, method: "station_search" }] : [],
    );
    assert.ok(
      result.items.some(
        ({ publicationDate }) => publicationDate === "2026-12-02",
      ),
    );
    assert.ok(
      result.followUps.some(({ item }) => item?.url?.startsWith(unresolvedUrl)),
    );
  });
}
