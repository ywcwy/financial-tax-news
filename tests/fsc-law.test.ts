import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";

const listingUrl = "https://law.fsc.gov.tw/index.aspx?page=1";
const pageTwoUrl = "https://law.fsc.gov.tw/index.aspx?page=2";

function listing(page: number) {
  const entries =
    page === 1
      ? [
          ...Array.from({ length: 9 }, (_, i) => [
            "115.11.24",
            `NewsContent.aspx?id=${i + 1}`,
          ]),
          ["115.11.23", "https://gazette.nat.gov.tw/example"],
        ]
      : [
          ["115.11.20", "NewsContent.aspx?id=11"],
          ["115.11.19", "NewsContent.aspx?id=12"],
        ];
  const rows = entries
    .map(
      ([date, url], i) =>
        `<tr><td>${(page - 1) * 10 + i + 1}.</td><td>${date}</td><td><a href="${url}">法規 ${url}</a><span>預告起迄日</span></td><td>命令</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>序</th><th>資料日期</th><th>主旨</th><th>法規類別</th></tr></thead><tbody>${rows}</tbody></table><ul><li>共 12 筆，頁次：${page} / 2</li></ul>`;
}

test("金管會法規來源可單獨選取並收錄起訖日", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-fsc-law-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requested.push(url.href);
    if (new URL(url).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    return new Response(listing(requested.length));
  });
  const runs = openSearchRuns(directory);
  t.after(runs.close);
  const result = await runs.submit(
    searchWindow("2026-11-20", "2026-11-23", "Asia/Taipei"),
    {
      sourceIds: ["fsc-law"],
    },
  ).completion;

  assert.deepEqual(requested, [
    listingUrl,
    pageTwoUrl,
    "https://law.fsc.gov.tw/robots.txt",
  ]);
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "before_window");
  assert.deepEqual(
    result.items.map(({ publicationDate, dateBasis, url }) => [
      publicationDate,
      dateBasis,
      url,
    ]),
    [
      [
        "2026-11-23",
        {
          field: "最新訊息列表／資料日期",
          raw: "115.11.23",
          listingUrl,
          page: 1,
        },
        "https://gazette.nat.gov.tw/example",
      ],
      [
        "2026-11-20",
        {
          field: "最新訊息列表／資料日期",
          raw: "115.11.20",
          listingUrl,
          page: 2,
        },
        "https://law.fsc.gov.tw/NewsContent.aspx?id=11",
      ],
    ],
  );
  assert.equal(
    result.items[0].title,
    "法規 https://gazette.nat.gov.tw/example",
  );
  assert.equal(
    result.items[0].source.name,
    "金管會主管法規共用系統「最新訊息」",
  );
  assert.deepEqual(result.items[0].publisher, {
    kind: "government",
    name: "金融監督管理委員會",
  });
});

for (const reason of ["coverage_limited", "read_failed"] as const) {
  test(`金管會法規來源保留已確認結果並列出待補查原因（${reason}）`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "tax-radar-fsc-law-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      if (url.href === listingUrl) return new Response(listing(1));
      assert.equal(url.href, pageTwoUrl);
      return reason === "coverage_limited"
        ? new Response(listing(2))
        : new Response("", { status: 503 });
    });
    const runs = openSearchRuns(directory);
    t.after(runs.close);
    const result = await runs.submit(
      searchWindow("2026-01-01", "2026-12-01", "Asia/Taipei"),
      {
        sourceIds: ["fsc-law"],
        exportDirectory: directory,
      },
    ).completion;

    assert.equal(result.status, "partial");
    assert.equal(result.sources[0].stopReason, reason);
    assert.equal(result.sources[0].lastPage, 2);
    assert.equal(result.items.length, reason === "coverage_limited" ? 12 : 10);
    assert.deepEqual(
      result.followUps.map(({ page, reason }) => [page, reason]),
      [[2, reason]],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
      result,
    );
    const report = readFileSync(join(directory, "search-report.md"), "utf8");
    assert.match(report, /金管會主管法規共用系統「最新訊息」/);
    assert.match(report, /部分完成/);
    assert.match(
      report,
      reason === "coverage_limited" ? /僅顯示近三個月/ : /HTTP 503/,
    );
  });
}
