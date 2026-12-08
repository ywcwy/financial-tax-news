import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";

const window = searchWindow("2026-11-21", "2026-11-27", "Asia/Taipei");
const newsUrl =
  "https://www.ib.gov.tw/ch/home.jsp?id=239&parentpath=0%2C2%2C238";
const newsArticle =
  "home.jsp?id=239&parentpath=0,2,238&mcustomize=news_view.jsp&dtable=News";

type Row = [title: string, date: string];
function listing(page: number, article: string, rows: Row[]) {
  const entries = rows
    .map(
      ([title, date], index) => `
      <div class="whitebackground">
        <div class="sort1">${(page - 1) * 15 + index + 1}</div>
        <div class="ptitle1">
          <a href="${article}&dataserno=${page}${index}" title="${title}">縮短標題</a>
        </div>
        <div class="pdate1">${date}</div>
      </div>`,
    )
    .join("");
  return new Response(`
    <div class="page_content" style="display:none"></div>
    <div class="page_content"><div class="pdate">發布日期</div>${entries}</div>
    <nav><span class="page">${page} / 2</span></nav>`);
}

const firstPage: Row[] = [
  ...Array.from({ length: 14 }, (_, index): Row => [
    `未到訖日 ${index}`,
    "2026-11-28",
  ]),
  ["新聞稿訖日", "2026-11-27"],
];
const secondPage: Row[] = [
  ["新聞稿起日", "115/11/21"],
  ["窗外舊稿", "2026-11-20"],
];

function openRuns(t: TestContext, request: typeof fetch) {
  t.mock.method(globalThis, "fetch", request);
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-insurance-bureau-"));
  const runs = openSearchRuns(directory);
  t.after(() => {
    runs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, runs };
}

test("searches Insurance Bureau press releases and preserves page two date evidence and original URL", async (t) => {
  const { runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === newsUrl) return listing(1, newsArticle, firstPage);
    assert.equal(url, `${newsUrl}&page=2&pagesize=15`);
    return listing(2, newsArticle, secondPage);
  });

  const result = await runs.submit(window, { sourceIds: ["ib-news"] })
    .completion;
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "before_window");
  assert.deepEqual(
    result.items.map(({ title, publicationDate }) => [title, publicationDate]),
    [
      ["新聞稿訖日", "2026-11-27"],
      ["新聞稿起日", "2026-11-21"],
    ],
  );
  assert.equal(result.items[1].source.name, "保險局「新聞稿」");
  assert.deepEqual(result.items[1].publisher, {
    kind: "government",
    name: "保險局",
  });
  assert.deepEqual(result.items[1].dateBasis, {
    field: "新聞稿列表／發布日期",
    raw: "115/11/21",
    listingUrl: newsUrl,
    page: 2,
  });
  assert.equal(
    result.items[1].url,
    "https://www.ib.gov.tw/ch/home.jsp?id=239&parentpath=0,2,238&mcustomize=news_view.jsp&dtable=News&dataserno=20",
  );
});

const announcementsUrl =
  "https://www.ib.gov.tw/ch/home.jsp?id=35&parentpath=0%2C2";
const announcementArticle =
  "home.jsp?id=35&parentpath=0,2&mcustomize=multimessage_view.jsp&dtable=Law";
const firstAnnouncementsPage: Row[] = [
  ...Array.from({ length: 14 }, (_, index): Row => [
    `未到訖日 ${index}`,
    "2026-11-28",
  ]),
  ["重要公告訖日", "2026-11-27"],
];

test("searches Insurance Bureau important announcements independently to the end of the listing", async (t) => {
  const { runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === announcementsUrl) {
      return listing(1, announcementArticle, firstAnnouncementsPage);
    }
    assert.equal(url, `${announcementsUrl}&page=2&pagesize=15`);
    return listing(2, announcementArticle, [["重要公告起日", "2026-11-21"]]);
  });

  const result = await runs.submit(window, { sourceIds: ["ib-announcements"] })
    .completion;
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "end_of_listing");
  assert.deepEqual(
    result.items.map(({ title, publicationDate }) => [title, publicationDate]),
    [
      ["重要公告訖日", "2026-11-27"],
      ["重要公告起日", "2026-11-21"],
    ],
  );
  assert.equal(result.items[1].source.name, "保險局「重要公告」");
  assert.deepEqual(result.items[1].publisher, {
    kind: "government",
    name: "保險局",
  });
  assert.deepEqual(result.items[1].dateBasis, {
    field: "重要公告列表／發布日期",
    raw: "2026-11-21",
    listingUrl: announcementsUrl,
    page: 2,
  });
  assert.equal(
    result.items[1].url,
    "https://www.ib.gov.tw/ch/home.jsp?id=35&parentpath=0,2&mcustomize=multimessage_view.jsp&dtable=Law&dataserno=20",
  );
});

test("combined exports preserve both Insurance Bureau sections when announcements page two fails", async (t) => {
  const { directory, runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === newsUrl) return listing(1, newsArticle, firstPage);
    if (url === `${newsUrl}&page=2&pagesize=15`) {
      return listing(2, newsArticle, secondPage);
    }
    if (url === announcementsUrl) {
      return listing(1, announcementArticle, firstAnnouncementsPage);
    }
    assert.equal(url, `${announcementsUrl}&page=2&pagesize=15`);
    return new Response("", { status: 503 });
  });

  const result = await runs.submit(window, {
    sourceIds: ["ib-news", "ib-announcements"],
    exportDirectory: directory,
  }).completion;
  assert.equal(result.status, "partial");
  assert.deepEqual(
    result.sources.map(({ id, status, stopReason }) => [
      id,
      status,
      stopReason,
    ]),
    [
      ["ib-news", "complete", "before_window"],
      ["ib-announcements", "partial", "read_failed"],
    ],
  );
  assert.deepEqual(
    result.items.map(({ source, title }) => [source.id, title]).sort(),
    [
      ["ib-announcements", "重要公告訖日"],
      ["ib-news", "新聞稿訖日"],
      ["ib-news", "新聞稿起日"],
    ].sort(),
  );
  assert.deepEqual(
    result.followUps.map(({ sourceId, page, reason }) => [
      sourceId,
      page,
      reason,
    ]),
    [["ib-announcements", 2, "read_failed"]],
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
    result,
  );
  const report = readFileSync(join(directory, "search-report.md"), "utf8");
  assert.match(report, /保險局「新聞稿」/);
  assert.match(report, /保險局「重要公告」/);
});
