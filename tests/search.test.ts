import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import timers from "node:timers/promises";
import { test } from "node:test";
import {
  createMofSource,
  MOF_URL,
} from "../src/tools/paginated-listing/mof.ts";
import { searchWindow } from "../src/search.ts";
import { runSearch } from "../src/tools/paginated-listing/scan.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { createChinaTimesSource } from "../src/tools/media-search/chinatimes.ts";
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
  totals = { pages: 3, rows: 6 },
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
    <div id="pages"><a class="active">${number}</a><p>總共 ${totals.pages} 頁，${totals.rows} 筆資料</p></div>`;
}

test("exports verified zero counts and leaves an unexplained empty official listing pending", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-empty-listing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.method(timers, "setTimeout", async () => {});
  const requests: string[] = [];
  const source = createMofSource(async (_, init) => {
    requests.push(init?.method ?? "");
    return new Response(listing(1, [], { pages: 1, rows: 0 }));
  });
  const publisher = { kind: "government", name: "財政部" } as const;
  const runs = openSearchRuns(directory, {
    sources: [
      {
        id: "empty",
        section: "本部新聞",
        publisher,
        createTool: () => paginatedListingTool(source),
      },
      {
        id: "unknown",
        section: "公告",
        publisher,
        createTool: () =>
          paginatedListingTool({
            ...source,
            async readPage(number) {
              return { number, totalPages: 1, rows: [] };
            },
          }),
      },
    ],
  });
  t.after(runs.close);

  const result = await runs.submit(window, { exportDirectory: directory })
    .completion;
  const saved = JSON.parse(
    readFileSync(join(directory, "search-results.json"), "utf8"),
  ) as typeof result;

  assert.deepEqual(requests, ["GET"]);
  assert.equal(saved.status, "partial");
  assert.deepEqual(saved.items, []);
  const [empty, unknown] = saved.sources;
  assert.equal(empty.status, "complete");
  assert.equal(empty.stopReason, "end_of_listing");
  assert.equal(empty.pages?.length, 1);
  assert.equal(empty.pages?.[0]?.reportedLastPage, 1);
  assert.equal(empty.pages?.[0]?.reportedTotal, 0);
  assert.equal(empty.pages?.[0]?.rows, 0);
  assert.equal(unknown.status, "partial");
  assert.equal(unknown.stopReason, "listing_changed");
  assert.equal(unknown.pages?.[0]?.reportedTotal, undefined);
  assert.deepEqual(
    saved.followUps.map(({ sourceId }) => sourceId),
    ["unknown"],
  );
});

test("POSTs the pagination form, includes both boundary dates and stops after crossing the start", async () => {
  const requests: string[] = [];
  const source = createMofSource(async (url, init) => {
    if (new URL(String(url)).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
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
    const events: (number | string | undefined)[] = [];
    t.mock.method(timers, "setTimeout", async (milliseconds: number) => {
      await Promise.resolve();
      events.push(milliseconds);
    });
    const source = createMofSource(async (url, init) => {
      if (new URL(String(url)).pathname === "/robots.txt")
        return new Response("User-agent: *\nDisallow: /");
      events.push(init?.method);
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
    assert.equal(events.length, 4);
    assert.equal(events[1], "GET");
    assert.equal(events[3], "POST");
    for (const milliseconds of [events[0], events[2]]) {
      assert.ok(
        typeof milliseconds === "number" &&
          milliseconds >= 1_000 &&
          milliseconds <= 3_000,
      );
    }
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

test("rejects an overlong China Times request before recording a search run", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-source-window-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = createChinaTimesSource();
  const createTool = t.mock.method(source, "createTool");
  const runs = openSearchRuns(directory, { sources: [source] });
  t.after(() => runs.close());

  const tooLong = searchWindow("2026-12-02", "2026-12-09", "Asia/Taipei");
  assert.throws(() => runs.submit(tooLong), /最多七天/);
  assert.equal(createTool.mock.callCount(), 0);
  assert.deepEqual(runs.listRuns(), []);
});
