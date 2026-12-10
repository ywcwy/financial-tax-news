import { readFileSync, writeFileSync } from "node:fs";
import timers from "node:timers/promises";

timers.setTimeout = async () => {};

const partial = process.env.MEDIA_FIXTURE_PARTIAL === "true";
const fixture = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const moneyRows = [
  ...fixture("money-udn-page-1.html").matchAll(
    /<li class="story-headline-wrapper">[\s\S]*?<\/li>/g,
  ),
]
  .slice(0, 3)
  .map(([row]) => row);
const todayPages = [
  fixture("businesstoday-1.html"),
  fixture("businesstoday-2.html"),
];
const weekly = JSON.parse(fixture("business-weekly-page-1.json")).replace(
  /value="113"/,
  'value="2"',
);
const udn = `
  <p>共有 3 筆</p>
  <article class="story-list__text">
    <a href="/news/story/7339/100?from=search">起日報導</a>
    <time>2026-12-01 08:00</time>
  </article>
  <article class="story-list__text">
    <a href="/news/story/7339/100?from=more">起日報導</a>
    <time>2026-12-01 08:00</time>
  </article>
  <article class="story-list__text">
    <a href="https://other.udn.com/news/story/7339/101">其他子站</a>
    <time>2026-12-09 08:00</time>
  </article>`;

const hosts = new Set([
  "udn.com",
  "money.udn.com",
  "www.businesstoday.com.tw",
  "www.businessweekly.com.tw",
]);
const checked = new Set();
const requests = [];
process.on("exit", () =>
  writeFileSync("requests.json", JSON.stringify(requests)),
);

function unexpected(url) {
  // A source may catch network errors, so fail the child directly.
  console.error(`Unexpected fixture request ${url}`);
  process.exit(1);
}

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.host === "search.example.test") {
    const query = url.searchParams.get("q");
    if (
      !partial ||
      query !== "site:udn.com 所得稅" ||
      requests.at(-1) !== "https://udn.com/robots.txt"
    ) {
      unexpected(url);
    }
    requests.push(query);
    return Response.json([
      { title: "搜尋線索", url: "https://udn.com/news/story/7339/809" },
      { title: "其他子站", url: "https://other.udn.com/news/story/7339/809" },
    ]);
  }
  requests.push(url.href);
  if (!hosts.has(url.host)) unexpected(url);
  if (url.pathname === "/robots.txt") {
    checked.add(url.host);
    return new Response("User-agent: *\nAllow: /\n");
  }
  if (!checked.has(url.host)) unexpected(url);

  if (url.host === "udn.com") {
    if (url.pathname === "/news/story/7339/809" && partial) {
      return new Response(
        '<meta property="article:published_time" content="2026-12-08T08:00:00+08:00"><h1>補查原文</h1>',
      );
    }
    if (url.pathname.startsWith("/search/word/2/")) {
      return partial && decodeURIComponent(url.pathname).endsWith("/所得稅")
        ? new Response("Station unavailable", { status: 503 })
        : new Response(udn);
    }
  }
  if (
    url.host === "money.udn.com" &&
    url.pathname.startsWith("/search/result/1001/")
  ) {
    const second = url.pathname.split("/").length === 6;
    const rows = second
      ? [
          moneyRows[1].replaceAll("from=edn_search_result", "from=more"),
          moneyRows[2],
        ]
      : moneyRows.slice(0, 2);
    return new Response(`
      <section class="listPage__searchResults" data-page="${second ? 2 : 1}" data-finalpage="2">
        <span class="results-total__number">3</span><ul>${rows.join("")}</ul>
      </section>`);
  }
  if (
    url.host === "www.businesstoday.com.tw" &&
    url.pathname === "/group_search/article"
  ) {
    const page = Number(url.searchParams.get("page") ?? "1");
    if (!todayPages[page - 1]) unexpected(url);
    return new Response(
      todayPages[page - 1].replaceAll(
        "keywords=所得稅",
        `keywords=${url.searchParams.get("keywords")}`,
      ),
    );
  }
  if (
    url.host === "www.businessweekly.com.tw" &&
    url.pathname === "/Search/GetSolrSearchData" &&
    init.method === "POST"
  ) {
    if (new URLSearchParams(init.body).get("page") !== "1") unexpected(url);
    return partial
      ? new Response("Station unavailable", { status: 503 })
      : Response.json(weekly);
  }
  unexpected(url);
};
