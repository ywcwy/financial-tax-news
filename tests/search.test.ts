import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createMofSource,
  MOF_URL,
} from "../src/tools/paginated-listing/mof.ts";
import { searchWindow } from "../src/search.ts";
import { runSearch } from "../src/tools/paginated-listing/scan.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { paginatedListingTool } from "../src/tools/paginated-listing/index.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");
const page1 = [
  ["https://www.mof.gov.tw/news/a", "2026-12-08"],
  ["/news/b", "2026-12-02"],
] as const;
const page2 = [
  ["https://service.mof.gov.tw/公告.pdf", "2026-12-02"],
  ["/news/d", "2026-12-01"],
] as const;

function listing(
  number: number,
  rows: ReadonlyArray<readonly [string, string]>,
) {
  const tableRows = rows
    .map(
      ([url, date], index) => `
    <tr>
      <td data-title="序號：">${(number - 1) * 2 + index + 1}</td>
      <td data-title="標題："><a href="${url}">公告 ${index + 1}</a></td>
      <td data-title="發布日期：">${date}</td>
    </tr>`,
    )
    .join("");
  return `
    <form id="form1" action="${new URL(MOF_URL).pathname}" method="post">
      <input type="hidden" name="csrfToken" value="test-token">
      <input type="hidden" name="pageSize" value="2">
      <input type="hidden" name="page" value="${number}">
      <input type="hidden" name="orderField" value="ONLINETIME">
      <input type="hidden" name="orderType" value="desc">
      <input type="text" name="onlineTimeStartString" value="">
    </form>
    <table class="table-list">
      <tr><th>發布日期</th></tr>
      ${tableRows}
    </table>
    <div id="pages"><a class="active">${number}</a><p>總共 3 頁，6 筆資料</p></div>`;
}

test("POSTs the pagination form, includes both boundary dates and stops after crossing the start", async () => {
  const requests: string[] = [];
  const source = createMofSource(async (url, init) => {
    requests.push(init?.method ?? "");
    if (init?.method === "GET") {
      const firstPageUrl = new URL(String(url));
      assert.ok(firstPageUrl.searchParams.get("radarRun"));
      firstPageUrl.search = "";
      assert.equal(firstPageUrl.href, MOF_URL);
      return new Response(listing(1, page1), {
        headers: { "Set-Cookie": "session=example; Path=/; Secure" },
      });
    }
    assert.equal(url, MOF_URL);
    assert.equal(new Headers(init?.headers).get("Cookie"), "session=example");
    assert.ok(init?.body instanceof URLSearchParams);
    assert.equal(init.body.get("page"), "2");
    assert.equal(init.body.get("isPage"), "true");
    assert.equal(init.body.get("csrfToken"), "test-token");
    assert.equal(init.body.get("onlineTimeStartString"), "");
    return new Response(listing(2, page2));
  });

  const result = await runSearch(source, window);
  assert.deepEqual(requests, ["GET", "POST"]);
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "before_window");
  assert.equal(result.pages[1].oldestDate, "2026-12-01");
  assert.equal(result.pages[1].overlap, 0);
  assert.equal(result.pages[1].excluded.beforeWindow, 1);
  const announcements = result.pages.flatMap((page) => page.items);
  assert.deepEqual(
    announcements.map((item) => item.publicationDate),
    ["2026-12-08", "2026-12-02", "2026-12-02"],
  );
  assert.equal(announcements[2].url, new URL(page2[0][0]).href);
  assert.deepEqual(announcements[2].dateBasis, {
    field: "本部新聞列表／發布日期",
    raw: "2026-12-02",
    listingUrl: MOF_URL,
    page: 2,
  });
});

for (const scenario of ["repeated_page", "read_failed"] as const) {
  test(`persists partial reports and first-page announcements after ${scenario}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "tax-radar-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = createMofSource(async (_, init) => {
      if (init?.method === "GET" || scenario === "repeated_page") {
        return new Response(listing(1, page1));
      }
      return new Response("", { status: 503 });
    });

    const runs = openSearchRuns(directory, {
      sources: [
        {
          id: "news",
          publisher: { kind: "government", name: "財政部" },
          section: "本部新聞",
          createTool: () => paginatedListingTool(source),
        },
      ],
    });
    const result = await runs
      .submit(window, { exportDirectory: directory })
      .completion.finally(runs.close);
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, scenario);
    assert.equal(result.items.length, 2);
    assert.deepEqual(
      result.followUps.map(({ page, reason }) => [page, reason]),
      [[2, scenario]],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, "search-results.json"), "utf8")),
      result,
    );
    const report = readFileSync(join(directory, "search-report.md"), "utf8");
    assert.match(report, /狀態：\*\*部分完成\*\*/);
    assert.match(report, /找到結果：2 筆/);
    assert.match(
      report,
      scenario === "repeated_page" ? /相同內容網址/ : /HTTP 503/,
    );

    const db = new DatabaseSync(join(directory, "search.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        db
          .prepare("SELECT status FROM search_runs WHERE id = ?")
          .get(result.runId)?.status,
        "partial",
      );
      const rows = db
        .prepare(
          "SELECT sequence, json_array_length(evidence, '$.items') AS found FROM search_source_evidence WHERE run_id = ? AND source_id = 'news' ORDER BY sequence",
        )
        .all(result.runId);
      assert.deepEqual(
        rows.map(({ sequence, found }) => [sequence, found]),
        [
          [1, 2],
          [2, 0],
        ],
      );
    } finally {
      db.close();
    }
  });
}

test("leaves an undated item pending even when another row crosses the start", async () => {
  const source = createMofSource(
    async (_, init) =>
      new Response(
        init?.method === "GET"
          ? listing(1, page1)
          : listing(2, [[page2[0][0], ""], page2[1]]),
      ),
  );
  const result = await runSearch(source, window);
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "before_window");
  assert.equal(result.pages[1].followUps[0]?.reason, "missing_date");
  assert.equal(
    result.pages[1].followUps[0]?.item?.url,
    new URL(page2[0][0]).href,
  );
});

test("rejects impossible or reversed dates", () => {
  assert.throws(() => searchWindow("2026-02-30", "2026-03-01", "Asia/Taipei"));
  assert.throws(() => searchWindow("2026-12-08", "2026-12-02", "Asia/Taipei"));
});
