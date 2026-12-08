import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";

const pressListing =
  "https://www.sfb.gov.tw/ch/home.jsp?id=95&parentpath=0%2C2";
const bulletinListing =
  "https://www.sfb.gov.tw/ch/home.jsp?id=96&parentpath=0%2C2";
const articleHref =
  "home.jsp?id=95&parentpath=0,2&mcustomize=news_view.jsp&dataserno=shared&dtable=News";
const articleUrl = "https://www.sfb.gov.tw/ch/" + articleHref;
const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");

function listing(
  page: number,
  rows: [href: string, date: string, headline?: string, linkTitle?: string][],
) {
  return `
    <div class="page_content">
      <div class="sort">編號</div>
      <div class="ptitle">標題</div>
      <div class="pdate">發布日期</div>
      ${rows
        .map(
          ([href, date, headline = "證期局公告", linkTitle = ""], index) => `
            <div class="whitebackground">
              <div class="sort1">${(page - 1) * 15 + index + 1}</div>
              <div class="ptitle1"><a href="${href}" title="${linkTitle}">${headline}</a></div>
              <div class="pdate1">${date}</div>
            </div>`,
        )
        .join("")}
    </div>
    <nav><span class="page">${page} / 2</span></nav>`;
}

const futureRows = Array.from({ length: 14 }, (_, index): [string, string] => [
  `home.jsp?future=${index}`,
  "2026-12-09",
]);

function openRuns(t: TestContext, request: typeof fetch) {
  t.mock.method(globalThis, "fetch", request);
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-sfb-"));
  const runs = openSearchRuns(directory);
  t.after(() => {
    runs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, runs };
}

test("searches the SFB press releases by the calendar window and preserves the original date and URL", async (t) => {
  const { runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === pressListing) {
      return new Response(
        listing(1, [...futureRows, [articleHref, "2026-12-08"]]),
      );
    }
    assert.equal(url, pressListing + "&page=2&pagesize=15");
    return new Response(
      listing(2, [
        ["home.jsp?first-day=1", "115/12/02"],
        ["home.jsp?older=1", "2026-12-01"],
      ]),
    );
  });

  const result = await runs.submit(window, { sourceIds: ["sfb-news"] })
    .completion;
  assert.deepEqual(
    result.sources.map(({ id, status, stopReason, lastPage }) => ({
      id,
      status,
      stopReason,
      lastPage,
    })),
    [
      {
        id: "sfb-news",
        status: "complete",
        stopReason: "before_window",
        lastPage: 2,
      },
    ],
  );
  assert.deepEqual(
    result.items.map(({ url, publicationDate, dateBasis }) => ({
      url,
      publicationDate,
      dateBasis,
    })),
    [
      {
        url: articleUrl,
        publicationDate: "2026-12-08",
        dateBasis: {
          field: "新聞稿列表／發布日期",
          raw: "2026-12-08",
          listingUrl: pressListing,
          page: 1,
        },
      },
      {
        url: "https://www.sfb.gov.tw/ch/home.jsp?first-day=1",
        publicationDate: "2026-12-02",
        dateBasis: {
          field: "新聞稿列表／發布日期",
          raw: "115/12/02",
          listingUrl: pressListing,
          page: 2,
        },
      },
    ],
  );
});

test("keeps the same original URL under both SFB listings when the bulletin second page fails", async (t) => {
  const { directory, runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === pressListing) {
      return new Response(
        listing(1, [...futureRows, [articleHref, "2026-12-08"]]),
      );
    }
    if (url === pressListing + "&page=2&pagesize=15") {
      return new Response(listing(2, [["home.jsp?older=1", "2026-12-01"]]));
    }
    if (url === bulletinListing) {
      return new Response(
        listing(1, [...futureRows, [articleHref, "115/12/08"]]),
      );
    }
    assert.equal(url, bulletinListing + "&page=2&pagesize=15");
    return new Response("", { status: 503 });
  });

  const result = await runs.submit(window, {
    sourceIds: ["sfb-news", "sfb-bulletin"],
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
      ["sfb-news", "complete", "before_window"],
      ["sfb-bulletin", "partial", "read_failed"],
    ],
  );
  assert.deepEqual(
    result.items.map(({ url, source, publisher }) => [
      url,
      source.id,
      publisher?.name,
    ]),
    [
      [articleUrl, "sfb-news", "證券期貨局"],
      [articleUrl, "sfb-bulletin", "證券期貨局"],
    ],
  );
  assert.deepEqual(result.items[1].dateBasis, {
    field: "最新消息列表／發布日期",
    raw: "115/12/08",
    listingUrl: bulletinListing,
    page: 1,
  });
  assert.deepEqual(
    result.followUps.map(({ sourceId, page, reason }) => [
      sourceId,
      page,
      reason,
    ]),
    [["sfb-bulletin", 2, "read_failed"]],
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
    result,
  );
  const report = readFileSync(join(directory, "search-report.md"), "utf8");
  assert.match(
    report,
    /## 證期局「新聞稿」[\s\S]+第 2 頁，已讀到嚴格早於起日的內容。/,
  );
  assert.match(
    report,
    /## 證期局「最新消息」[\s\S]+第 2 頁，頁面讀取或驗證失敗。/,
  );
});

test("keeps SFB bulletin headlines and links for direct attachments and detail pages", async (t) => {
  const { runs } = openRuns(t, async (input) => {
    const url = String(input);
    if (url === bulletinListing) {
      return new Response(
        listing(1, [
          ...futureRows,
          [
            "/uploaddowndoc?file=bulletin/202607081504000.pdf&flag=doc",
            "2026-12-08",
            "會計師事務所申請外國籍學生來我國實習人數統計",
            "外國籍實習生資料說明表.pdf(開啟新視窗)",
          ],
        ]),
      );
    }
    assert.equal(url, bulletinListing + "&page=2&pagesize=15");
    return new Response(
      listing(2, [
        [
          "home.jsp?id=96&mcustomize=multimessage_view.jsp&dataserno=202011020001&dtable=Bulletin",
          "2026-12-02",
          "行政院政策文宣......",
          "行政院政策文宣：公司治理3.0",
        ],
      ]),
    );
  });

  const result = await runs.submit(window, { sourceIds: ["sfb-bulletin"] })
    .completion;
  assert.equal(result.stopReason, "end_of_listing");
  assert.deepEqual(
    result.items.map(({ title, url }) => [title, url]),
    [
      [
        "會計師事務所申請外國籍學生來我國實習人數統計",
        "https://www.sfb.gov.tw/uploaddowndoc?file=bulletin/202607081504000.pdf&flag=doc",
      ],
      [
        "行政院政策文宣：公司治理3.0",
        "https://www.sfb.gov.tw/ch/home.jsp?id=96&mcustomize=multimessage_view.jsp&dataserno=202011020001&dtable=Bulletin",
      ],
    ],
  );
});
