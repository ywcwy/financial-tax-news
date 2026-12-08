import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sourcesFor } from "../src/search-catalog.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";
import { paginatedListingTool } from "../src/tools/paginated-listing/index.ts";
import {
  createFscNewsSource,
  FSC_NEWS_URL,
} from "../src/tools/paginated-listing/fsc-news.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");
const firstPage = [
  ...Array.from({ length: 13 }, (_, index) => [
    `future-${index}`,
    "2026-12-09",
    "金融監督管理委員會",
  ]),
  ["newest", "2026-12-08", "檢查局"],
  ["start", "2026-12-02", "金融監督管理委員會"],
];
const secondPage = [
  ["next", "115/12/02", "證券期貨局"],
  ["older", "2026-12-01", "銀行局"],
];

function listing(number: number, rows: string[][]) {
  const entries = rows
    .map(
      ([id, date, unit], index) => `
    <li role="row">
      <span class="no" role="cell">${(number - 1) * 15 + index + 1}</span>
      <span class="date" role="cell">${date}</span>
      <span class="unit" role="cell">${unit}</span>
      <span class="title" role="cell">
        <a href="home.jsp?id=96&parentpath=0,2&mcustomize=news_view.jsp&dataserno=${id}&dtable=News" title="完整新聞稿 ${id}">新聞稿…</a>
      </span>
    </li>`,
    )
    .join("");
  return `
    <div class="newslist" role="table">
      <ul role="rowgroup">
        <li role="row">
          <span class="no" role="columnheader">編號</span>
          <span class="date" role="columnheader">發布日期</span>
          <span class="unit" role="columnheader">資料來源</span>
          <span class="title" role="columnheader">標題</span>
        </li>
        ${entries}
      </ul>
    </div>
    <div class="page"><div class="buttom"><div class="fast">
      <span>,頁數 ${number}/2 ,共有 <span class="red">17</span> 筆</span>
    </div></div></div>`;
}

function openRuns(t: TestContext, request: typeof fetch) {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-fsc-news-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalogSource = sourcesFor("TW", "tax").find(
    ({ id }) => id === "fsc-news",
  );
  assert.ok(catalogSource);
  assert.equal(catalogSource.createTool().target.url, FSC_NEWS_URL);
  const runs = openSearchRuns(directory, {
    sources: [
      {
        ...catalogSource,
        createTool: () => paginatedListingTool(createFscNewsSource(request)),
      },
    ],
  });
  t.after(runs.close);
  return { directory, runs };
}

test("searches FSC press releases by calendar date and preserves each listed publisher", async (t) => {
  const { directory, runs } = openRuns(t, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.method ?? "GET", "GET");
    if (!url.searchParams.has("page")) {
      assert.equal(url.href, FSC_NEWS_URL);
      return new Response(listing(1, firstPage));
    }
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.get("pagesize"), "15");
    url.searchParams.delete("page");
    url.searchParams.delete("pagesize");
    assert.equal(url.href, FSC_NEWS_URL);
    return new Response(listing(2, secondPage));
  });
  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "before_window");
  assert.equal(result.sources[0].lastPage, 2);
  assert.deepEqual(
    result.items.map(({ title, publicationDate, publisher }) => [
      title,
      publicationDate,
      publisher?.name,
    ]),
    [
      ["完整新聞稿 newest", "2026-12-08", "檢查局"],
      ["完整新聞稿 start", "2026-12-02", "金融監督管理委員會"],
      ["完整新聞稿 next", "2026-12-02", "證券期貨局"],
    ],
  );
  assert.deepEqual(result.items[2].dateBasis, {
    field: "新聞稿列表／發布日期",
    raw: "115/12/02",
    listingUrl: FSC_NEWS_URL,
    page: 2,
  });
  assert.equal(
    result.items[2].url,
    "https://www.fsc.gov.tw/ch/home.jsp?id=96&parentpath=0,2&mcustomize=news_view.jsp&dataserno=next&dtable=News",
  );
  assert.equal(result.items[2].source.id, "fsc-news");
  assert.equal(result.announcements?.[2].governmentDepartment, "證券期貨局");
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
    result,
  );
  assert.match(
    readFileSync(join(directory, "search-report.md"), "utf8"),
    /金管會「新聞稿」[\s\S]+第 2 頁[\s\S]+找到結果：3 筆/,
  );
});

for (const scenario of [
  "repeated_page",
  "wrong_page",
  "read_failed",
] as const) {
  test(`preserves the FSC first-page results after ${scenario}`, async (t) => {
    const { runs } = openRuns(t, async (input) => {
      if (!new URL(String(input)).searchParams.has("page")) {
        return new Response(listing(1, firstPage));
      }
      if (scenario === "read_failed") {
        return new Response("", { status: 503 });
      }
      const returnedRows =
        scenario === "repeated_page"
          ? firstPage
          : firstPage.map(([id, date, unit]) => [`wrong-${id}`, date, unit]);
      return new Response(listing(1, returnedRows));
    });

    const result = await runs.submit(window, { sourceIds: ["fsc-news"] })
      .completion;
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, scenario);
    assert.deepEqual(
      result.items.map(({ title }) => title),
      ["完整新聞稿 newest", "完整新聞稿 start"],
    );
    assert.deepEqual(
      result.followUps.map(({ page, reason }) => [page, reason]),
      [[2, scenario]],
    );
  });
}
