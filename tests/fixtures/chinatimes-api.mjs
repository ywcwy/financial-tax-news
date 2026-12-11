import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import timers from "node:timers/promises";

timers.setTimeout = async () => {};
const mode = process.env.FNA_FIXTURE;
const requests = [];
process.on("exit", () =>
  writeFileSync("requests.json", JSON.stringify(requests)),
);

function article(id, fields = {}) {
  return {
    id,
    url: `https://www.chinatimes.com/newspapers/2026120200000${id}-260110`,
    title: `報導 ${id}`,
    sitename: "中時新聞網",
    author: "中國時報",
    text: "所得稅",
    published_at: "2026-12-01T16:00:00Z",
    date_source: "jsonld",
    ...fields,
  };
}

const boundary = article("1", { title: "起日報導", description: "租稅協定" });
const lastDay = article("2", {
  title: "訖日報導",
  published_at: "2026-12-08T15:59:59Z",
  date_source: "meta",
});
const firstPage = [
  boundary,
  article("3", {
    author: "王記者",
    sitename: "工商時報",
    description: "來源：中國時報",
  }),
  article("4", {
    url: "https://other.example/newspapers/20261202000004-260110",
  }),
  article("5", { published_at: "2026-12-08T16:00:00Z" }),
];

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const query = Object.fromEntries(url.searchParams);
  try {
    assert.equal(url.origin + url.pathname, "https://freenewsapi.ai/v1/search");
    assert.equal(
      new Headers(init.headers).get("Authorization"),
      "Bearer placeholder-test-key",
    );
    assert.equal(init.redirect, "manual");
    assert.equal(query.host, "www.chinatimes.com");
  } catch (error) {
    console.error(error);
    process.exit(99);
  }
  requests.push(query);

  const offset = Number(query.offset);
  const headers = { Date: "Fri, 11 Dec 2026 04:00:00 GMT" };
  if (mode !== "unknown-history")
    headers["X-History-Days"] = mode === "partial" ? "8" : "30";
  if (mode === "blocked") return new Response("blocked", { status: 429 });
  const result = (results, total = results.length, size = 100) =>
    Response.json(
      { offset, size, total, total_is_lower_bound: false, results },
      { headers },
    );

  if (mode === "empty" || mode === "unknown-history" || mode === "future")
    return result([]);
  if (mode === "relevance") {
    if (query.q === "所得稅") {
      return result([
        article("21", {
          title: "日本麻糬新聞",
          published_at: null,
          text: null,
        }),
        article("22", { title: "所得稅申報更新", date_source: undefined }),
        article("23", {
          title: "報稅提醒",
          description: "確認所得稅申報時間。",
        }),
        article("24", {
          title: "財政部說明",
          text: "本次調整涉及所得稅申報。",
        }),
      ]);
    }
    if (query.q === "基本所得額") {
      return result([
        article("27", {
          title: "烏克蘭難熬寒冬 歐盟喊話台灣協助修復能源設施",
          url: "https://www.chinatimes.com/realtimenews/20261202002701-260407",
          text: null,
        }),
      ]);
    }
    if (query.q === "AML") {
      return result([
        article("25", { title: "介紹 spamless 電郵過濾機制" }),
        article("26", { title: "銀行更新ＡＭＬ措施" }),
      ]);
    }
    return result([]);
  }
  if (mode === "live-sample") {
    if (query.q !== "信託") return result([]);
    const captured = JSON.parse(
      readFileSync(
        new URL("./chinatimes-api-live-search.json", import.meta.url),
        "utf8",
      ),
    );
    return result(captured.results);
  }
  if (query.q === "租稅協定" && mode === "complete") return result([boundary]);
  if (query.q === "遺產稅" && mode === "complete") {
    return result([
      article("8", {
        author: "王記者",
        date_source: "extracted",
        description: "發布者：中國時報\n刊登日期：2026/12/02\n遺產稅申報。",
      }),
    ]);
  }
  if (query.q !== "所得稅") return result([]);
  if (mode === "repeated") return result([boundary], 2, 1);
  if (mode === "complete") {
    return offset === 0
      ? result(firstPage, 6, 4)
      : result(
          [
            article("1", {
              id: "canonical-variant",
              url: boundary.url + "?chdtv",
            }),
            lastDay,
          ],
          6,
          4,
        );
  }
  if (offset > 0) return new Response("unavailable", { status: 503 });
  return result(
    [
      lastDay,
      article("6", { author: "王記者", published_at: "2026-12-06T03:00:00Z" }),
      article("7", {
        date_source: "crawled",
        published_at: "2026-12-06T03:00:00Z",
      }),
      article("9", {
        date_source: "extracted",
        published_at: "2026-12-06T03:00:00Z",
        description: "更新日期：2026/12/06",
      }),
      article("10", { published_at: null }),
    ],
    6,
    5,
  );
};
