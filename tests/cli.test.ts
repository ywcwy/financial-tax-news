import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mediaSearchTopics } from "../src/media-search-settings.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const noFetch = `data:text/javascript,${encodeURIComponent("globalThis.fetch = () => process.exit(99);")}`;

test("rejects a China Times window longer than seven days before any search", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-chinatimes-window-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "sources.json");
  writeFileSync(config, JSON.stringify({ "chinatimes-news": true }));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      noFetch,
      cli,
      "--profile",
      "media",
      "--source",
      "chinatimes-news",
      "--source",
      "udn-news",
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-09",
    ],
    {
      cwd: directory,
      env: { ...process.env, SEARCH_SOURCES_CONFIG: config },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /中國時報.*最多七天/);
});

test("rejects both disabled media sources before any search or output", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-disabled-media-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      noFetch,
      cli,
      "--profile",
      "media",
      "--source",
      "ctee-news",
      "--source",
      "chinatimes-news",
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-03",
    ],
    {
      cwd: directory,
      env: { ...process.env, SEARCH_SOURCES_CONFIG: "" },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ctee-news、chinatimes-news 已停用/);
  assert.equal(existsSync(join(directory, "output")), false);
});

test("honors a local source switch without changing other official defaults", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-source-switch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "sources.json");
  writeFileSync(config, JSON.stringify({ "mof-news": false }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(`
    import timers from "node:timers/promises";
    timers.setTimeout = async () => {};
    globalThis.fetch = async () => new Response(null, { status: 503 });
  `)}`;
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      offlineFetch,
      cli,
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-03",
    ],
    {
      cwd: directory,
      env: { ...process.env, SEARCH_SOURCES_CONFIG: config },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  const output = JSON.parse(
    readFileSync(
      join(directory, "output", "official", "search-results.json"),
      "utf8",
    ),
  );
  assert.deepEqual(
    output.sources.map(({ id }: { id: string }) => id),
    [
      "mof-law",
      "fsc-law",
      "banking-law",
      "fsc-news",
      "sfb-news",
      "sfb-bulletin",
      "ib-news",
      "ib-announcements",
    ],
  );
});

test("searches all nine sources by default and accepts one or more explicit sources via CLI", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(
    `import timers from "node:timers/promises";
    timers.setTimeout = async () => {};
    globalThis.fetch = async () => new Response(null, { status: 503 });`,
  )}`;

  function search(name: string, args: string[], override = false) {
    const outputDirectory = join(directory, name);
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        offlineFetch,
        cli,
        "--start",
        "2026-12-02",
        "--end",
        "2026-12-08",
        ...(override ? ["--output", outputDirectory] : []),
        ...args,
      ],
      { cwd: directory, encoding: "utf8", timeout: 15_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.match(
      result.stdout,
      /開始搜尋 2026-12-02 至 2026-12-08[\s\S]*讀取第 1 頁[\s\S]*搜尋來源部分完成[\s\S]*搜尋已結束，共\d+ 筆結果，\d+ 項待補查。/,
    );
    const output = JSON.parse(
      readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
    );
    assert.equal(output.status, "partial");
    assert.deepEqual(output.keywordSearches, []);
    assert.deepEqual(output.completedKeywords, []);
    assert.deepEqual(output.announcements, []);
    return output.sources.map(({ id }: { id: string }) => id);
  }

  assert.deepEqual(search("output/official", []), [
    "mof-news",
    "mof-law",
    "fsc-law",
    "banking-law",
    "fsc-news",
    "sfb-news",
    "sfb-bulletin",
    "ib-news",
    "ib-announcements",
  ]);
  assert.deepEqual(
    search("output/official/banking-law", ["--source", "banking-law"]),
    ["banking-law"],
  );
  assert.deepEqual(
    search("output/official/fsc-news+ib-news", [
      "--source",
      "ib-news",
      "--source",
      "fsc-news",
      "--source",
      "ib-news",
    ]),
    ["fsc-news", "ib-news"],
  );
  assert.deepEqual(search("custom-output", ["--source", "banking-law"], true), [
    "banking-law",
  ]);
});

test("runs the media profile into an independent output with no government sources", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-media-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch = async (input) => new URL(String(input)).pathname === "/robots.txt" ? new Response("User-agent: *\\nDisallow: /search/\\nDisallow: /group_search/\\nDisallow: /Search\\n") : new Response("not requested", { status: 500 });',
  )}`;
  const outputDirectory = join(directory, "output", "media");
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      offlineFetch,
      cli,
      "--profile",
      "media",
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-08",
    ],
    { cwd: directory, encoding: "utf8", timeout: 15_000 },
  );

  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /money-udn-news\] 檢查 robots\.txt/);
  const output = JSON.parse(
    readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(
    output.sources.map(({ id }: { id: string }) => id),
    [
      "udn-news",
      "money-udn-news",
      "businesstoday-news",
      "business-weekly-news",
    ],
  );
  assert.equal(output.items.length, 0);
  assert.equal(output.source, null);
  assert.deepEqual(output.announcements, []);
  const configuredKeywords = [
    ...new Set(mediaSearchTopics.flatMap(({ keywords }) => keywords)),
  ];
  for (const sourceId of ["businesstoday-news", "business-weekly-news"]) {
    const searches = output.keywordSearches.filter(
      (search: { sourceId: string }) => search.sourceId === sourceId,
    );
    assert.deepEqual(
      searches.map(({ keyword }: { keyword: string }) => keyword),
      configuredKeywords,
    );
    assert.ok(
      searches.every(
        (search: { collectionMethod: string }) =>
          search.collectionMethod === "not_run",
      ),
    );
  }
  assert.match(output.followUps[0].detail, /robots\.txt/);
});

for (const partial of [false, true]) {
  test(`exports a ${partial ? "partial" : "complete"} four-source media run from offline fixtures`, (t) => {
    const directory = mkdtempSync(join(tmpdir(), "tax-radar-media-cli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const preload = fileURLToPath(
      new URL("./fixtures/media-cli.mjs", import.meta.url),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        preload,
        cli,
        "--profile",
        "media",
        "--start",
        "2026-12-01",
        "--end",
        "2026-12-09",
        "--site-search-endpoint",
        "https://search.example.test/lookup",
      ],
      {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, MEDIA_FIXTURE_PARTIAL: String(partial) },
        timeout: 15_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(
      result.status,
      partial ? 2 : 0,
      result.stderr || result.stdout,
    );
    const outputDirectory = join(directory, "output", "media");
    const output: ReturnType<typeof import("../src/report.ts").buildResults> =
      JSON.parse(
        readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
      );
    const report = readFileSync(
      join(outputDirectory, "search-report.md"),
      "utf8",
    );
    const requests: string[] = JSON.parse(
      readFileSync(join(directory, "requests.json"), "utf8"),
    );
    assert.equal(existsSync(join(directory, "output", "official")), false);
    assert.equal(output.status, partial ? "partial" : "complete");
    assert.deepEqual(output.announcements, []);
    const sources = [
      { id: "udn-news", name: "聯合新聞網", host: "udn.com" },
      { id: "money-udn-news", name: "經濟日報", host: "money.udn.com" },
      {
        id: "businesstoday-news",
        name: "今週刊",
        host: "www.businesstoday.com.tw",
      },
      {
        id: "business-weekly-news",
        name: "商業周刊",
        host: "www.businessweekly.com.tw",
      },
    ];
    assert.deepEqual(
      output.sources.map(({ id }) => id),
      sources.map(({ id }) => id),
    );
    const keywords = [
      ...new Set(mediaSearchTopics.flatMap(({ keywords }) => keywords)),
    ];
    assert.equal(keywords.length, 57);
    for (const { id, name, host } of sources) {
      const logs = result.stdout
        .split("\n")
        .filter((line) => line.includes(` ${id}] 關鍵字 `))
        .map((line) => line.split("] ").at(-1));
      assert.ok(
        logs.some((message, index) => {
          const start = message?.match(
            /^(關鍵字 \d+\/57「.+」)，讀取(第 \d+ 頁)。$/,
          );
          if (!start) return false;
          return logs[index + 1]?.startsWith(`${start[1]}，${start[2]}讀到 `);
        }),
        `Missing paired page progress for ${id}`,
      );
      const outage =
        partial && ["business-weekly-news", "businesstoday-news"].includes(id);
      const station = output.keywordSearches.filter(
        (search) =>
          search.sourceId === id &&
          search.collectionMethod === "station_search",
      );
      assert.deepEqual(
        station.map(({ keyword }) => keyword),
        keywords,
      );
      assert.deepEqual(
        output.completedKeywords
          .filter(({ sourceId }) => sourceId === id)
          .map(({ keyword }) => keyword),
        outage
          ? ["所得稅"]
          : keywords.filter(
              (keyword) =>
                !(partial && id === "money-udn-news" && keyword === "信託"),
            ),
      );
      const items = output.items.filter(({ source }) => source.id === id);
      assert.match(report, new RegExp(name));
      assert.ok(items.length);
      for (const item of items) {
        assert.deepEqual(item.publisher, { kind: "media", name });
        assert.equal(new URL(item.url).hostname, host);
        assert.ok(item.title && item.dateBasis.raw && item.dateBasis.field);
        const { dateBasis } = item;
        const dateSource =
          "sourceUrl" in dateBasis ? dateBasis.sourceUrl : dateBasis.listingUrl;
        assert.equal(new URL(dateSource).hostname, host);
        assert.ok(
          item.publicationDate >= "2026-12-01" &&
            item.publicationDate <= "2026-12-09",
        );
        assert.equal(item.keywordMatches?.length, 1);
        const [match] = item.keywordMatches!;
        if (match!.keyword === "信託") {
          assert.deepEqual(match!.topicIds, [
            "inheritance-gift-tax",
            "high-asset-finance",
          ]);
        }
      }
      const hits = items.map(({ url, keywordMatches }) =>
        [new URL(url).pathname, keywordMatches?.[0]?.keyword].join(" "),
      );
      assert.equal(new Set(hits).size, hits.length);
      if (outage) {
        assert.ok(
          items.every(
            ({ keywordMatches }) => keywordMatches?.[0]?.keyword === "所得稅",
          ),
        );
      } else {
        assert.ok(new Set(items.map(({ url }) => url)).size < items.length);
      }
      assert.ok(report.replaceAll("\\_", "_").includes(items[0]!.url));
      assert.ok(report.includes(items[0]!.dateBasis.raw));
    }
    assert.deepEqual(
      requests.filter((url) => url.startsWith("site:")),
      partial ? ["site:udn.com 所得稅", "site:money.udn.com 信託"] : [],
    );
    if (partial) {
      const fallback = output.items.find(
        ({ keywordMatches }) =>
          keywordMatches?.[0]?.collectionMethod === "site_search",
      );
      assert.equal(fallback?.title, "補查原文");
      assert.equal(fallback?.dateBasis.raw, "2026-12-08T08:00:00+08:00");
      assert.ok(fallback && "sourceUrl" in fallback.dateBasis);
      assert.equal(
        fallback.dateBasis.sourceUrl,
        "https://udn.com/news/story/7339/809",
      );
      assert.match(fallback?.keywordMatches?.[0]?.reason ?? "", /503/);
      const moneyHits = output.items.filter(
        ({ source, keywordMatches }) =>
          source.id === "money-udn-news" &&
          keywordMatches?.[0]?.keyword === "信託",
      );
      assert.equal(moneyHits.length, 3);
      assert.equal(moneyHits[0]?.dateBasis.raw, "2026-12-09 16:11");
      assert.equal(moneyHits[2]?.title, "經濟日報原文");
      assert.ok(
        output.followUps.some(
          ({ sourceId, detail, diagnostic }) =>
            sourceId === "money-udn-news" &&
            detail.includes("robots.txt") &&
            diagnostic?.url &&
            decodeURIComponent(diagnostic.url).includes("/信託/2?"),
        ),
      );
      assert.match(
        report,
        /56 個關鍵字需要補查；大量 site: 補查前須由使用者決定/,
      );
      assert.match(report, /56 個關鍵字需要 site: 補查[\s\S]*等待使用者決定/);
      assert.match(report, /HTTP 503/);
    } else {
      assert.deepEqual(output.followUps, []);
    }
  });
}

test("allows selecting Economic Daily alone from the media profile", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-money-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch = async (input) => new URL(String(input)).pathname === "/robots.txt" ? new Response("User-agent: *\\nDisallow: /search/\\n") : new Response("not requested", { status: 500 });',
  )}`;
  const outputDirectory = join(directory, "output", "media", "money-udn-news");
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      offlineFetch,
      cli,
      "--profile",
      "media",
      "--source",
      "money-udn-news",
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-08",
    ],
    { cwd: directory, encoding: "utf8", timeout: 15_000 },
  );

  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  const output = JSON.parse(
    readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(
    output.sources.map(({ id }: { id: string }) => id),
    ["money-udn-news"],
  );
  assert.equal(output.source.name, "經濟日報「站內搜尋」");
  assert.deepEqual(output.sources[0].pages, []);
});

for (const { id, option, host, searchPath, articlePath } of [
  {
    id: "ctee-news",
    option: "--ctee-fallback-keyword",
    host: "www.ctee.com.tw",
    searchPath: "/search/",
    articlePath: "/news/20261202700001-430104",
  },
  {
    id: "businesstoday-news",
    option: "--businesstoday-fallback-keyword",
    host: "www.businesstoday.com.tw",
    searchPath: "/group_search/article",
    articlePath: "/article/category/183013/post/202612100023/",
  },
]) {
  test(`runs only explicitly selected ${id} fallback queries through a configured endpoint`, (t) => {
    const directory = mkdtempSync(join(tmpdir(), "tax-radar-ctee-cli-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const config = join(directory, "sources.json");
    writeFileSync(config, JSON.stringify({ [id]: true }));
    const offlineFetch = `data:text/javascript,${encodeURIComponent(`
    import timers from "node:timers/promises";
    timers.setTimeout = async () => {};
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.host === "search.example.test") {
        if (url.searchParams.get("q") !== "site:${host} 所得稅") {
          throw new Error("unexpected site query");
        }
        return Response.json([{
          title: "搜尋線索",
          url: "https://${host}${articlePath}"
        }]);
      }
      if (url.pathname === "/robots.txt") return new Response("User-agent: *");
      if (url.pathname.startsWith("${searchPath}")) return new Response("", { status: 403 });
      if (url.pathname === "${articlePath}") {
        return new Response('<meta property="article:published_time" content="2026-12-02"><h1>原文</h1>');
      }
      throw new Error("unexpected article request");
    };
  `)}`;
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        offlineFetch,
        cli,
        "--profile",
        "media",
        "--source",
        id,
        "--start",
        "2026-12-02",
        "--end",
        "2026-12-08",
        "--site-search-endpoint",
        "https://search.example.test/lookup",
        option,
        "所得稅",
      ],
      {
        cwd: directory,
        env: { ...process.env, SEARCH_SOURCES_CONFIG: config },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    const output = JSON.parse(
      readFileSync(
        join(directory, "output", "media", id, "search-results.json"),
        "utf8",
      ),
    );
    const configuredKeywords = new Set(
      mediaSearchTopics.flatMap(({ keywords }) => keywords),
    );
    assert.equal(
      output.keywordSearches.filter(
        (search: { collectionMethod: string }) =>
          search.collectionMethod === "station_search",
      ).length,
      configuredKeywords.size,
    );
    assert.deepEqual(
      output.keywordSearches
        .filter(
          (search: { collectionMethod: string }) =>
            search.collectionMethod === "site_search",
        )
        .map(({ query }: { query: string }) => query),
      [`site:${host} 所得稅`],
    );
    assert.equal(output.items[0]?.title, "原文");
    assert.equal(output.items[0]?.dateBasis.raw, "2026-12-02");
  });
}
