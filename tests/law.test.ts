import assert from "node:assert/strict";
import { test } from "node:test";
import { createLawSource } from "../src/tools/paginated-listing/law.ts";
import { searchWindow } from "../src/search.ts";
import { runSearch } from "../src/tools/paginated-listing/scan.ts";

function html(page: number, repeated = false) {
  const rows = Array.from({ length: page === 1 ? 10 : 1 }, (_, i) => {
    const n = repeated ? i + 1 : (page - 1) * 10 + i + 1;
    return `<tr><td>${n}.</td><td>${page === 1 ? "115.11.27" : "115.10.01"}</td><td><a href="/item/${n}">法規 ${n}</a></td><td>命令</td></tr>`;
  }).join("");
  return `<table><tr><th>序</th><th>資料日期</th><th>主旨</th><th>法規類別</th></tr>${rows}</table><div>共 11 筆，頁次：${page} / 2</div>`;
}

test("法規來源翻頁並保留民國日期原文", async () => {
  const urls: string[] = [];
  const source = createLawSource(async (url) => {
    if (new URL(String(url)).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    urls.push(String(url));
    return new Response(html(urls.length));
  });
  const result = await runSearch(
    source,
    searchWindow("2026-11-01", "2026-11-30", "Asia/Taipei"),
  );
  assert.equal(result.status, "complete");
  assert.equal(result.stopReason, "before_window");
  assert.equal(result.pages[0].items[0].dateBasis.raw, "115.11.27");
  assert.equal(result.pages[0].items[0].publicationDate, "2026-11-27");
  assert.equal(new URL(urls[1]).searchParams.get("page"), "2");
  assert.equal(result.pages[1].overlap, 0);
});

test("有限來源讀到末頁時標示部分完成並保留結果", async () => {
  let page = 0;
  const source = createLawSource(async (url) => {
    if (new URL(String(url)).pathname === "/robots.txt")
      return new Response("User-agent: *\nDisallow: /");
    return new Response(html(++page));
  });
  const result = await runSearch(
    source,
    searchWindow("2026-01-01", "2026-12-01", "Asia/Taipei"),
  );
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "coverage_limited");
  assert.equal(result.pages.flatMap((p) => p.items).length, 11);
  assert.equal(result.pages.at(-1)?.followUps[0].reason, "coverage_limited");
});

test("頁面失敗時保留先前公告", async () => {
  let page = 0;
  const source = createLawSource(async () =>
    ++page === 1 ? new Response(html(1)) : new Response("", { status: 503 }),
  );
  const result = await runSearch(
    source,
    searchWindow("2026-01-01", "2026-12-01", "Asia/Taipei"),
  );
  assert.equal(result.stopReason, "read_failed");
  assert.equal(result.pages[0].items.length, 10);
});
