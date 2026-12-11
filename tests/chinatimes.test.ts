import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { buildResults } from "../src/report.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = fileURLToPath(
  new URL("./fixtures/chinatimes-api.mjs", import.meta.url),
);

function run(
  t: TestContext,
  mode: string,
  status: number,
  { start, end } = { start: "2026-12-02", end: "2026-12-08" },
) {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-chinatimes-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      fixture,
      cli,
      "--profile",
      "media",
      "--source",
      "chinatimes-news",
      "--start",
      start,
      "--end",
      end,
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        FNA_KEY: mode === "no-key" ? "" : "placeholder-test-key",
        FNA_FIXTURE: mode,
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  const output = join(directory, "output", "media", "chinatimes-news");
  const json = readFileSync(join(output, "search-results.json"), "utf8");
  const markdown = readFileSync(join(output, "search-report.md"), "utf8");
  assert.doesNotMatch(json + markdown, /placeholder-test-key/);
  assert.match(markdown, /Free News API 索引/);
  return {
    output: JSON.parse(json) as ReturnType<typeof buildResults>,
    markdown,
    requests: JSON.parse(
      readFileSync(join(directory, "requests.json"), "utf8"),
    ) as Record<string, string>[],
  };
}

test("searches all China Times keywords and verifies results in the inclusive Taipei window", (t) => {
  const { output, markdown, requests } = run(t, "complete", 0);
  assert.equal(output.window.timeZone, "Asia/Taipei");
  assert.equal(output.sources.length, 1);
  assert.equal(output.sources[0]?.id, "chinatimes-news");
  assert.equal(output.status, "complete");
  assert.deepEqual(output.followUps, []);
  assert.equal(output.completedKeywords.length, 57);
  assert.equal(requests.length, 58);
  assert.equal(new Set(requests.map(({ q }) => q)).size, 57);
  assert.ok(
    requests.every(
      ({ from, to }) =>
        from === "2026-12-01T16:00:00Z" && to === "2026-12-08T16:00:00Z",
    ),
  );
  assert.deepEqual(
    requests.filter(({ q }) => q === "所得稅").map(({ offset }) => offset),
    ["0", "4"],
  );
  assert.deepEqual(
    output.items.map(({ title, publicationDate, keywordMatches }) => [
      title,
      publicationDate,
      keywordMatches?.[0]?.keyword,
    ]),
    [
      ["起日報導", "2026-12-02", "所得稅"],
      ["訖日報導", "2026-12-08", "所得稅"],
      ["起日報導", "2026-12-02", "租稅協定"],
      ["報導 8", "2026-12-02", "遺產稅"],
    ],
  );
  assert.deepEqual(output.items[0]?.publisher, {
    name: "中國時報",
    kind: "media",
  });
  assert.match(output.items[0]!.dateBasis.field, /jsonld/);
  assert.equal(output.items[0]?.dateBasis.raw, "2026-12-01T16:00:00Z");
  const lastDayBasis = output.items[1]!.dateBasis;
  assert.ok("sourceUrl" in lastDayBasis);
  assert.equal(new URL(lastDayBasis.sourceUrl).searchParams.get("offset"), "4");
  assert.deepEqual(output.items[2]?.keywordMatches?.[0]?.topicIds, [
    "income-tax",
    "cross-border-tax-information-exchange",
  ]);
  assert.equal(
    output.items[0]?.keywordMatches?.[0]?.collectionMethod,
    "api_search",
  );
  assert.match(markdown, /訖日報導.*2026-12-08.*meta/);
  assert.match(markdown, /報導 8.*2026-12-02.*extracted/);
  assert.equal(output.items.at(-1)?.dateBasis.evidence, "刊登日期：2026/12/02");
  assert.match(markdown, /刊登日期：2026\/12\/02/);
  assert.doesNotMatch(markdown, /欄目：Free News API/);
});

test("keeps an exact repeated API page pending and retains its verified article", (t) => {
  const { output, requests } = run(t, "repeated", 2);
  assert.equal(requests.length, 58);
  assert.equal(output.completedKeywords.length, 56);
  assert.deepEqual(
    output.items.map(({ title }) => title),
    ["起日報導"],
  );
  assert.ok(output.followUps.some(({ detail }) => /分頁重複/.test(detail)));
});

test("reports future Taipei dates as outside API coverage", (t) => {
  const { output } = run(t, "future", 2, {
    start: "2026-12-12",
    end: "2026-12-13",
  });
  assert.equal(output.completedKeywords.length, 0);
  assert.ok(
    output.followUps.some(({ detail }) =>
      /2026-12-12 至 2026-12-13 尚未到來/.test(detail),
    ),
  );
});

test("keeps a captured API article pending without publisher and publication evidence", (t) => {
  const { output } = run(t, "live-sample", 2, {
    start: "2026-12-04",
    end: "2026-12-10",
  });
  assert.deepEqual(output.items, []);
  assert.equal(output.completedKeywords.length, 56);
  assert.equal(output.followUps.length, 1);
  const [pending] = output.followUps;
  assert.match(pending!.detail, /缺少中國時報發布者證據.*無法確認刊登日期/);
  assert.equal(
    pending!.item?.url,
    "https://www.chinatimes.com/realtimenews/20261210003615-260410",
  );
  assert.equal(pending!.item?.publicationDateText, "2026-12-10T07:50:11Z");
});

test("retains confirmed results when API history and pagination leave coverage pending", (t) => {
  const { output, markdown, requests } = run(t, "partial", 2);
  assert.equal(output.status, "partial");
  assert.equal(requests.length, 58);
  assert.deepEqual(
    output.items.map(({ title }) => title),
    ["訖日報導"],
  );
  assert.deepEqual(output.completedKeywords, []);
  assert.ok(
    output.followUps.some(({ detail }) =>
      /無法完整涵蓋台北日期 2026-12-02 至 2026-12-03/.test(detail),
    ),
  );
  assert.ok(
    output.followUps.some(
      ({ item, detail }) =>
        item?.url?.endsWith("6-260110") && /發布者證據/.test(detail),
    ),
  );
  assert.ok(
    output.followUps.some(
      ({ item, detail }) =>
        item?.url?.endsWith("7-260110") && /crawled/.test(detail),
    ),
  );
  assert.ok(
    output.followUps.some(
      ({ item, detail }) =>
        item?.url?.endsWith("9-260110") && /extracted/.test(detail),
    ),
  );
  assert.ok(
    output.followUps.some(({ diagnostic }) => diagnostic?.httpStatus === 503),
  );
  assert.match(markdown, /HTTP 503/);
  assert.match(markdown, /訖日報導/);
});

for (const mode of ["empty", "unknown-history", "blocked", "no-key"] as const) {
  test(`reports China Times coverage when the API case is ${mode}`, (t) => {
    const { output, requests } = run(t, mode, mode === "empty" ? 0 : 2);
    assert.deepEqual(output.items, []);
    assert.equal(output.completedKeywords.length, mode === "empty" ? 57 : 0);
    assert.equal(output.keywordSearches.length, 57);
    assert.equal(
      requests.length,
      mode === "no-key" ? 0 : mode === "blocked" ? 1 : 57,
    );
    if (mode === "empty") assert.deepEqual(output.followUps, []);
    if (mode === "unknown-history")
      assert.ok(
        output.followUps.some(({ detail }) =>
          /未提供可核對的歷史範圍/.test(detail),
        ),
      );
    if (mode === "blocked") {
      assert.ok(
        output.followUps.some(
          ({ diagnostic }) => diagnostic?.httpStatus === 429,
        ),
      );
      assert.equal(
        output.keywordSearches.filter(
          ({ collectionMethod }) => collectionMethod === "not_run",
        ).length,
        56,
      );
    }
    if (mode === "no-key")
      assert.ok(
        output.followUps.some(({ detail }) => /未設定 FNA_KEY/.test(detail)),
      );
  });
}
