import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";

const firstPageUrl = "https://law.banking.gov.tw/Chi/default.aspx";
const secondPageUrl =
  "https://law.banking.gov.tw/Chi/Default.aspx?class=&page=2";
const window = searchWindow("2026-09-29", "2026-12-04", "Asia/Taipei");

function listing(page: number, dates: readonly string[], totalPages = 2) {
  const rows = dates
    .map((date, index) => {
      const ordinal = (page - 1) * 10 + index + 1;
      return `<tr>
        <td>${ordinal}.</td><td>${date}</td><td>法規制度組</td>
        <td><a href="NewsContent.aspx?msgid=${ordinal}#content">公告 ${ordinal}</a></td>
      </tr>`;
    })
    .join("");
  return `<div id="Law-Content">
    <div id="plPager" class="PageBar-home">
      <div class="total-page">第${page} / ${totalPages} 頁</div>
    </div>
    <table class="TableList">
      <tr><th>序號</th><th>發文日期</th><th>發文單位</th><th>訊息摘要</th></tr>
      ${rows}
    </table>
  </div>`;
}

const firstPage = listing(1, ["115.12.04", ...Array(9).fill("115.11.11")]);
const secondPage = listing(2, ["115.09.29", "115.09.21"]);

test("searches the registered banking law source across both pages and exports date evidence", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string) => {
    requests.push(String(url));
    if (new URL(url).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    return new Response(String(url) === firstPageUrl ? firstPage : secondPage);
  });
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-banking-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runs = openSearchRuns(directory);
  const result = await runs
    .submit(window, { sourceIds: ["banking-law"], exportDirectory: directory })
    .completion.finally(runs.close);

  assert.deepEqual(requests, [
    firstPageUrl,
    "https://law.banking.gov.tw/robots.txt",
    secondPageUrl,
  ]);
  assert.equal(result.status, "complete");
  assert.equal(result.items.length, 11);
  assert.equal(result.items[0].publicationDate, "2026-12-04");
  assert.equal(result.sources[0].stopReason, "before_window");
  assert.deepEqual(result.items.at(-1), {
    title: "公告 11",
    url: "https://law.banking.gov.tw/Chi/NewsContent.aspx?msgid=11",
    publicationDate: "2026-09-29",
    dateBasis: {
      field: "最新訊息列表／發文日期",
      raw: "115.09.29",
      listingUrl: firstPageUrl,
      page: 2,
    },
    source: {
      id: "banking-law",
      name: "銀行局金融法規「最新訊息」",
      url: firstPageUrl,
      section: "最新訊息",
    },
    publisher: { kind: "government", name: "銀行局" },
  });
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
    result,
  );
  const report = readFileSync(join(directory, "search-report.md"), "utf8");
  assert.match(report, /銀行局金融法規「最新訊息」/);
  assert.match(report, /第 2 頁，已讀到嚴格早於起日的內容/);
  assert.match(report, /2026-09-21 至 2026-09-29/);
});

test("flags a changed banking law page total", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL | string) => {
    if (new URL(url).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    return new Response(
      String(url) === firstPageUrl
        ? firstPage
        : listing(2, Array(10).fill("115.09.21"), 3),
    );
  });
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-banking-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runs = openSearchRuns(directory);
  const result = await runs
    .submit(window, { sourceIds: ["banking-law"] })
    .completion.finally(runs.close);

  assert.equal(result.sources[0].status, "partial");
  assert.equal(result.sources[0].stopReason, "listing_changed");
  assert.equal(result.items.length, 10);
});

test("marks a fragment-only banking law link as an incomplete row", async (t) => {
  const malformedPage = firstPage.replace(
    'href="NewsContent.aspx?msgid=1#content"',
    'href="#content"',
  );
  t.mock.method(globalThis, "fetch", async (url: URL | string) => {
    if (new URL(url).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    return new Response(malformedPage);
  });
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-banking-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runs = openSearchRuns(directory);
  const result = await runs
    .submit(window, { sourceIds: ["banking-law"] })
    .completion.finally(runs.close);

  assert.equal(result.status, "partial");
  assert.equal(result.items.length, 9);
  assert.equal(result.followUps[0].page, 1);
  assert.equal(result.followUps[0].reason, "missing_title_or_url");
  assert.equal(result.followUps[0].sourceId, "banking-law");
  assert.equal(result.followUps[0].item?.url, null);
});

test("exports confirmed banking law results when the second page fails", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL | string) =>
    String(url) === firstPageUrl
      ? new Response(firstPage)
      : new Response("Unavailable", { status: 503 }),
  );
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-banking-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runs = openSearchRuns(directory);
  const result = await runs
    .submit(window, { sourceIds: ["banking-law"], exportDirectory: directory })
    .completion.finally(runs.close);

  assert.equal(result.status, "partial");
  assert.equal(result.sources[0].status, "partial");
  assert.equal(result.sources[0].stopReason, "read_failed");
  assert.equal(result.items.length, 10);
  assert.deepEqual(result.followUps, [
    {
      page: 2,
      reason: "read_failed",
      detail: "最新訊息回傳 HTTP 503。",
      sourceId: "banking-law",
    },
  ]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
    result,
  );
  const report = readFileSync(join(directory, "search-report.md"), "utf8");
  assert.match(report, /第 2 頁，頁面讀取或驗證失敗/);
  assert.match(report, /HTTP 503/);
});
