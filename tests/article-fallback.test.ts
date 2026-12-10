import assert from "node:assert/strict";
import test from "node:test";
import { searchWindow } from "../src/search.ts";
import {
  verifySiteSearchArticles,
  type ArticleVerifier,
} from "../src/tools/media-search/article-fallback.ts";

const window = searchWindow("2026-12-02", "2026-12-06", "Asia/Taipei");
const scope = new URL("https://news.example/stories/");

function verifier(request: typeof fetch): ArticleVerifier {
  return {
    articleScope: scope,
    userAgent: "tax-radar-test",
    request,
    identity: (url) => url.pathname.split("/").filter(Boolean).at(-1) ?? null,
    parse(html) {
      const [date, title = ""] = html.split("\n");
      return { date: date || null, rawDate: date ?? "", title };
    },
  };
}

test("requires an explicit article verifier before starting a fallback", async () => {
  const result = await verifySiteSearchArticles({
    keywords: ["遺產稅"],
    window,
    wait: async () => assert.fail("fallback must not wait"),
    siteSearch: {
      async search() {
        assert.fail("fallback must not query the provider");
      },
    },
  });

  assert.deepEqual(result, { kind: "verifier_missing" });
});

test("blocks a batch before either the verifier or provider is contacted", async () => {
  const result = await verifySiteSearchArticles({
    keywords: ["遺產稅", "所得稅"],
    window,
    wait: async () => assert.fail("batch protection must run before pacing"),
    verifier: verifier(async () =>
      assert.fail("batch must not request robots.txt"),
    ),
    siteSearch: {
      async search() {
        assert.fail("batch must not query the provider");
      },
    },
  });

  assert.deepEqual(result, { kind: "batch_blocked" });
});

test("checks the article scope's robots rules before querying the provider", async () => {
  const result = await verifySiteSearchArticles({
    keywords: ["遺產稅"],
    window,
    wait: async () => {},
    verifier: verifier(async (input) => {
      assert.equal(String(input), "https://news.example/robots.txt");
      return new Response(
        "User-agent: tax-radar\nUser-agent: very-long-unrelated-agent\nAllow: /\n\n" +
          "User-agent: tax-radar-test\nAllow: /\nDisallow: /stories/\nAllow: /stories/$\n",
      );
    }),
    siteSearch: {
      async search() {
        assert.fail("article scope is disallowed");
      },
    },
  });

  assert.equal(result.kind, "keyword");
  assert.equal(result.issues[0]?.diagnostic?.stage, "robots");
});

test("paces each request, deduplicates article identities, and checks original dates and robots rules", async () => {
  const events: Array<string | number> = [];
  const result = await verifySiteSearchArticles({
    keywords: ["遺產稅"],
    window,
    wait: async (ms) => {
      events.push(ms);
    },
    random: () => 1,
    verifier: verifier(async (input, options) => {
      assert.equal(options?.redirect, "manual");
      const url = new URL(String(input));
      events.push(url.pathname);
      if (url.pathname === "/robots.txt") {
        return new Response(
          "User-agent: *\nDisallow: /\nAllow: /stories/open/\nDisallow: /stories/open/100?blocked=1\n",
        );
      }
      if (url.pathname.endsWith("/100")) return new Response("2026-12-02");
      if (url.pathname.endsWith("/200"))
        return new Response("2026-12-06\n原文標題");
      return new Response("2026-12-07\n時間窗以外");
    }),
    siteSearch: {
      async search(query) {
        events.push(query);
        return [
          {
            url: "https://news.example/stories/open/100?blocked=1",
            title: "禁止的網址變體",
          },
          {
            url: "http://NEWS.example/stories/open/100#fragment",
            title: "搜尋標題",
          },
          {
            url: "https://news.example/stories/open/100?duplicate=1",
            title: "重複線索",
          },
          { url: "https://news.example/stories/open/200", title: "次要標題" },
          { url: "https://news.example/stories/open/300", title: "時間窗以外" },
          {
            url: "https://news.example/stories/private/400",
            title: "禁止路徑",
          },
          { url: "https://other.example/stories/open/500", title: "其他網站" },
        ];
      },
    },
  });

  assert.equal(result.kind, "keyword");
  assert.deepEqual(events, [
    3000,
    "/robots.txt",
    3000,
    "site:news.example 遺產稅",
    3000,
    "/stories/open/100",
    3000,
    "/stories/open/200",
    3000,
    "/stories/open/300",
  ]);
  assert.deepEqual(
    result.articles.map(({ title, url, date }) => [title, url, date]),
    [
      ["搜尋標題", "https://news.example/stories/open/100", "2026-12-02"],
      ["原文標題", "https://news.example/stories/open/200", "2026-12-06"],
    ],
  );
  assert.deepEqual([...result.verifiedIdentities], ["100", "200", "300"]);
  assert.deepEqual(
    result.issues.map(({ item }) => item?.url),
    ["https://news.example/stories/private/400"],
  );
});

test("retains unresolved work with an unavailable provider or no candidates", async () => {
  const options = {
    keywords: ["遺產稅"],
    window,
    wait: async () => {},
    verifier: verifier(async (input) => {
      assert.equal(String(input), "https://news.example/robots.txt");
      return new Response("User-agent: *\nAllow: /\n");
    }),
  };
  const missing = await verifySiteSearchArticles(options);
  const failed = await verifySiteSearchArticles({
    ...options,
    siteSearch: {
      async search() {
        throw new Error("provider unavailable");
      },
    },
  });
  const empty = await verifySiteSearchArticles({
    ...options,
    siteSearch: {
      async search() {
        return [];
      },
    },
  });

  assert.equal(missing.kind, "keyword");
  assert.equal(failed.kind, "keyword");
  assert.equal(empty.kind, "keyword");
  assert.deepEqual(
    [missing.articles, failed.articles, empty.articles],
    [[], [], []],
  );
  assert.match(missing.issues[0]?.detail ?? "", /尚未設定網路搜尋供應者/);
  assert.equal(
    failed.issues[0]?.diagnostic?.errorMessage,
    "provider unavailable",
  );
  assert.match(empty.issues[0]?.detail ?? "", /沒有可核實/);
});

test("keeps redirects and invalid original dates pending alongside a verified result", async () => {
  const requests: string[] = [];
  const result = await verifySiteSearchArticles({
    keywords: ["遺產稅"],
    window,
    wait: async () => {},
    verifier: verifier(async (input) => {
      const { pathname } = new URL(String(input));
      requests.push(pathname);
      switch (pathname) {
        case "/robots.txt":
          return new Response("User-agent: *\nAllow: /\n");
        case "/stories/100":
          return new Response("2026-12-03\n原文標題");
        case "/stories/200":
          return Response.redirect("https://other.example/stories/200");
        default:
          return new Response("2026-12-99\n無效日期");
      }
    }),
    siteSearch: {
      async search() {
        return [100, 200, 300].map((id) => ({
          url: new URL(String(id), scope).href,
          title: "搜尋標題",
        }));
      },
    },
  });

  assert.equal(result.kind, "keyword");
  assert.deepEqual(requests, [
    "/robots.txt",
    "/stories/100",
    "/stories/200",
    "/robots.txt",
    "/stories/300",
    "/robots.txt",
  ]);
  assert.deepEqual([...result.verifiedIdentities], ["100"]);
  assert.equal(result.articles.length, 1);
  assert.equal(result.issues[0]?.diagnostic?.httpStatus, 302);
  assert.deepEqual(result.issues[0]?.item, {
    title: "搜尋標題",
    url: "https://news.example/stories/200",
    publicationDateText: "",
  });
  assert.equal(result.issues[1]?.diagnostic?.rawDateText, "2026-12-99");
});
