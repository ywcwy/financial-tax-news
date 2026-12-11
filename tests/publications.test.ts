import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSearchServer } from "../src/http.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow, type SearchItem } from "../src/search.ts";
import type { SourceDefinition } from "../src/tools/search-tool.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");

function article(url: string, keyword: string): SearchItem {
  return {
    url,
    title: "同名報導",
    publicationDate: "2026-12-05",
    dateBasis: { field: "刊登日期", raw: "2026-12-05", sourceUrl: url },
    keywordMatches: [
      { keyword, topicIds: [], collectionMethod: "station_search" },
    ],
  };
}

function source(id: string, items: SearchItem[]): SourceDefinition {
  return {
    id,
    publisher: { name: id, kind: "media" },
    createTool: () => ({
      target: { name: id, url: "https://udn.com/search" },
      async search(_window, record) {
        record({ items, followUps: [] });
        return { status: "complete", stopReason: "end_of_listing" };
      },
    }),
  };
}

test("overlapping search executions share publications within a source and retain their own hits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-publications-"));
  const first = article(
    "https://udn.com/news/story/2/123?from=search",
    "遺產稅",
  );
  const second = article(
    "https://udn.com/news/story/2/123?utm_source=mail",
    "贈與稅",
  );
  const different = article(
    "https://udn.com/news/story/2/123?edition=2",
    "贈與稅",
  );
  const moeA = article(
    "https://www.mof.gov.tw/singlehtml/category?cntId=first",
    "公告",
  );
  const moeB = article(
    "https://www.mof.gov.tw/singlehtml/category?cntId=second",
    "公告",
  );
  const bizA = article(
    "https://www.businessweekly.com.tw/archive/article?strId=1",
    "報導",
  );
  const bizB = article(
    "https://www.businessweekly.com.tw/archive/article?strId=2",
    "報導",
  );
  const runs = openSearchRuns(directory, {
    sources: [
      source("udn-news", [first, second, different]),
      source("mirror", [first]),
      source("mof-news", [moeA, moeB]),
      source("business-weekly-news", [bizA, bizB]),
    ],
  });
  try {
    const runA = runs.submit(window);
    const runB = runs.submit(window, { sourceIds: ["udn-news"] });
    await Promise.all([runA.completion, runB.completion]);
    const db = new DatabaseSync(join(directory, "search.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM publications").get()?.n,
        7,
      );
      const keywordSets = db.prepare(
        "SELECT keywords FROM publication_hits WHERE run_id = ? AND source_id = ? ORDER BY keywords",
      );
      for (const id of [runA.runId, runB.runId]) {
        assert.deepEqual(
          keywordSets
            .all(id, "udn-news")
            .map(({ keywords }) => JSON.parse(String(keywords))),
          [["贈與稅"], ["遺產稅", "贈與稅"]],
        );
      }
      const firstSnapshot = runs.getArtifacts(runA.runId)!;
      assert.ok(firstSnapshot.json.includes(first.url));
      assert.ok(firstSnapshot.json.includes(second.url));
    } finally {
      db.close();
    }
  } finally {
    runs.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the CLI and HTTP write to one database and preserve their own snapshots", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "tax-radar-shared-publications-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const output = join(root, "output");
  const cliUrl =
    "https://www.mof.gov.tw/singlehtml/category?cntId=first&utm_source=cli";
  const httpUrl =
    "https://www.mof.gov.tw/singlehtml/category?cntId=first&utm_source=http";
  const html = `
    <form id="form1" action="/multiplehtml/384fb3077bb349ea973e7fc6f13b6974" method="post">
      <input type="hidden" name="csrfToken" value="test-token">
      <input type="hidden" name="pageSize" value="10">
      <input type="hidden" name="page" value="1">
      <input type="hidden" name="orderField" value="ONLINETIME">
      <input type="hidden" name="orderType" value="desc">
      <input type="text" name="onlineTimeStartString" value="">
    </form>
    <table class="table-list">
      <tr><th>發布日期</th></tr>
      <tr>
        <td data-title="序號：">1</td>
        <td data-title="標題："><a href="${cliUrl}">CLI 公告</a></td>
        <td data-title="發布日期：">2026-12-05</td>
      </tr>
    </table>
    <div id="pages"><a class="active">1</a><p>總共 1 頁，1 筆資料</p></div>
  `;
  const mockFetch = `data:text/javascript,${encodeURIComponent(
    `globalThis.fetch = async () => new Response(${JSON.stringify(html)});`,
  )}`;
  const cli = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      mockFetch,
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
      "--source",
      "mof-news",
      "--start",
      window.start,
      "--end",
      window.end,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        DATA_DIR: data,
        OUTPUT_DIR: output,
        SEARCH_SOURCES_CONFIG: "",
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.ifError(cli.error);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const exported = JSON.parse(
    readFileSync(
      join(output, "official", "mof-news", "search-results.json"),
      "utf8",
    ),
  );
  assert.equal(exported.items[0]?.url, cliUrl);
  assert.equal(
    existsSync(join(output, "official", "mof-news", "search.sqlite")),
    false,
  );

  const server = createSearchServer(
    data,
    [
      {
        ...source("mof-news", [article(httpUrl, "公告")]),
        publisher: { kind: "government", name: "財政部" },
      },
    ],
    { outputDirectory: output },
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const accepted = await fetch(`${base}/search-runs`, {
      method: "POST",
      body: JSON.stringify({
        start: window.start,
        end: window.end,
        sourceIds: ["mof-news"],
      }),
    });
    assert.equal(accepted.status, 202);
    const path = accepted.headers.get("Location");
    const current = `${base}${path}/search-results.json`;
    let downloaded = await fetch(current);
    for (
      let attempt = 0;
      downloaded.status === 409 && attempt < 25;
      attempt++
    ) {
      await setTimeout(20);
      downloaded = await fetch(current);
    }
    assert.equal(downloaded.status, 200);
    assert.equal((await downloaded.json()).items[0]?.url, httpUrl);
    const original = await fetch(
      `${base}/search-runs/${exported.runId}/search-results.json`,
    );
    assert.equal(original.status, 200);
    assert.equal((await original.json()).items[0]?.url, cliUrl);

    const db = new DatabaseSync(join(data, "search.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM publications").get()?.n,
        1,
      );
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM publication_hits").get()?.n,
        2,
      );
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("a failed hit write rolls back the publication and the saved artifacts", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "tax-radar-publication-rollback-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runs = openSearchRuns(directory, {
    sources: [
      source("udn-news", [article("https://udn.com/news/story/2/123", "公告")]),
    ],
  });
  const db = new DatabaseSync(join(directory, "search.sqlite"));
  try {
    db.exec(`
      CREATE TRIGGER fail_hit BEFORE INSERT ON publication_hits
      BEGIN SELECT RAISE(ABORT, 'offline failure'); END;
    `);
    const failed = runs.submit(window);
    await assert.rejects(failed.completion, /offline failure/);
    assert.equal(runs.getRun(failed.runId)?.status, "failed");
    assert.equal(runs.getArtifacts(failed.runId), undefined);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM publications").get()?.n,
      0,
    );

    db.exec("DROP TRIGGER fail_hit");
    const retry = runs.submit(window);
    await retry.completion;
    assert.equal(runs.getRun(retry.runId)?.status, "complete");
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM publication_hits").get()?.n,
      1,
    );
  } finally {
    db.close();
    runs.close();
  }
});
