import { load } from "cheerio";
import {
  mediaSearchTopics,
  uniqueMediaKeywords,
  type MediaSearchTopic,
} from "../../media-search-settings.ts";
import {
  isDate,
  type FollowUp,
  type SearchDiagnostic,
  type SearchItem,
  type SearchWindow,
} from "../../search.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import type { SearchEvidence, SourceDefinition } from "../search-tool.ts";
import type { SiteSearchTool } from "../site-search.ts";
import { verifySiteSearchArticles } from "./article-fallback.ts";
import { mediaErrorText, pacedFetch, readMediaPage } from "./media-request.ts";

const origin = "https://www.businesstoday.com.tw";
const searchRoot = new URL("/group_search/article", origin);
const articleScope = new URL("/article/", origin);
const robotsUrl = new URL("/robots.txt", origin).href;
const userAgent = "financial-tax-news/1.0";
const pageSize = 10;
const maxPages = 20;
const rowSelector = ".searchresultbox .searchitem__item";

interface BusinessTodayOptions {
  request?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  topics?: readonly MediaSearchTopic[];
  siteSearch?: SiteSearchTool;
  fallbackKeywords?: readonly string[];
}

type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type KeywordSearch = NonNullable<
  Extract<SearchEvidence, { search?: unknown }>["search"]
>;

function articleIdentity(url: URL): string | null {
  const match = url.pathname.match(
    /^\/article\/category\/\d+\/post\/(\d+)\/?$/,
  );
  return url.origin === origin && !url.username && !url.password && match
    ? match[1]!
    : null;
}

function readListing(html: string, url: URL, page: number) {
  const $ = load(html);
  const totalText = $(".searchinfo__info-total").text().trim();
  const total = /^\d+(?:,\d{3})*$/.test(totalText)
    ? Number(totalText.replaceAll(",", ""))
    : NaN;
  const pagination = $(".searchresultbox .columnist-pagination");
  const returnedPage = Number(pagination.find("li.active").text().trim());
  const hasNext = pagination
    .find("a[href]")
    .toArray()
    .some((link) => {
      const next = URL.parse($(link).attr("href")!, url);
      return (
        $(link).text().trim() === String(page + 1) &&
        next?.origin === origin &&
        next.pathname === searchRoot.pathname &&
        next.searchParams.get("keywords") ===
          url.searchParams.get("keywords") &&
        next.searchParams.get("sortBy") === "latest" &&
        next.searchParams.get("page") === String(page + 1)
      );
    });
  const rows = $(rowSelector)
    .map((_, row) => {
      const link = $(row).find(".searchitem__title-link").first();
      const href = link.attr("href");
      const article = href?.trim() ? URL.parse(href, url) : null;
      const identity = article ? articleIdentity(article) : null;
      const raw = $(row).find(".searchitem__date").first().text().trim();
      const date = raw.match(/^日期[：:]\s*(\d{4}-\d{2}-\d{2})$/)?.[1] ?? "";
      return {
        identity,
        articleUrl:
          identity && article
            ? new URL(article.pathname.replace(/\/?$/, "/"), origin).href
            : null,
        foreign: Boolean(article && article.hostname !== searchRoot.hostname),
        title: link.text().replace(/\s+/g, " ").trim(),
        raw,
        date: isDate(date) ? date : null,
      };
    })
    .get();
  return {
    rows,
    total,
    returnedPage,
    hasNext,
    empty: $(".searchresultwrap .not-find").length > 0,
    latest: $('input[name="sortBy"][value="latest"][checked]').length === 1,
  };
}

function readOriginal(html: string) {
  const $ = load(html);
  const rawDate =
    $('meta[property="article:published_time"]').attr("content")?.trim() ?? "";
  const date = rawDate.match(/^(\d{4}-\d{2}-\d{2})(?=$|T)/)?.[1] ?? "";
  const title =
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("h1").first().text().trim();
  return { title, date: isDate(date) ? date : null, rawDate };
}

function followUp(
  keyword: string,
  detail: string,
  diagnostic?: SearchDiagnostic,
): FollowUp {
  return {
    reason: "coverage_unverified",
    detail: `搜尋關鍵字「${keyword}」：${detail}`,
    diagnostic,
  };
}

function searchUrl(keyword: string) {
  const url = new URL(searchRoot);
  url.search = new URLSearchParams({
    keywords: keyword,
    sortBy: "latest",
    count: String(pageSize),
    yearStart: "",
    yearEnd: "",
    siteTo: "1",
  }).toString();
  return url;
}

function resultItem(
  { keyword, topicIds, collectionMethod, query, reason }: KeywordSearch,
  title: string,
  url: string,
  publicationDate: string,
  raw: string,
  sourceUrl: string,
): SearchItem {
  return {
    title,
    url,
    publicationDate,
    keywordMatches: [
      {
        keyword,
        topicIds,
        query,
        reason,
        collectionMethod:
          collectionMethod === "site_search" ? "site_search" : "station_search",
      },
    ],
    dateBasis: {
      field:
        collectionMethod === "site_search"
          ? "今週刊原文／刊登日期"
          : "今週刊搜尋結果／刊登日期",
      raw,
      sourceUrl,
    },
  };
}

async function searchKeyword(
  entry: Keyword,
  window: SearchWindow,
  request: typeof fetch,
  getRobots: () => string | undefined,
  progress?: (message: string) => void,
) {
  const query = searchUrl(entry.keyword);
  const search: KeywordSearch = {
    ...entry,
    collectionMethod: "not_run",
    query: query.href,
  };
  const pages: NonNullable<SearchDiagnostic["pagination"]>["pages"] = [];
  const items: SearchItem[] = [];
  const missing = new Map<string, FollowUp>();
  const seen = new Set<string>();
  const confirmed = new Set<string>();
  let diagnostic: SearchDiagnostic = { stage: "robots", url: robotsUrl };
  let stopReason = "coverage_limited";
  let coverageError: string | undefined;
  let previousDate: string | null = null;
  let dateOrderChanged = false;
  let canStopByDate = true;

  for (let page = 1; page <= maxPages; page++) {
    const url = new URL(query);
    if (page > 1) url.searchParams.set("page", String(page));
    const robots = getRobots();
    if (robots === undefined || !robotsAllows(robots, url, userAgent)) {
      diagnostic = { stage: "robots", url: robotsUrl };
      coverageError =
        robots === undefined
          ? "無法確認 robots.txt 規則。"
          : "robots.txt 禁止讀取站內搜尋路徑。";
      stopReason = "robots_unverified";
      break;
    }

    progress?.(`關鍵字「${entry.keyword}」，讀取第 ${page} 頁。`);
    search.collectionMethod = "station_search";
    diagnostic = { stage: "station_search", url: url.href };
    try {
      const result = await readMediaPage(
        request,
        url,
        userAgent,
        "station_search",
      );
      diagnostic = {
        ...result.diagnostic,
        selector: rowSelector,
        matchedElements: 0,
      };
      const { httpStatus, contentType, responseBytes } = result.diagnostic;
      const pageRecord = {
        page,
        url: url.href,
        httpStatus,
        contentType,
        responseBytes,
        matchedElements: 0,
        overlap: 0,
      };
      pages.push(pageRecord);

      if (
        !result.response.ok ||
        result.response.redirected ||
        (result.response.url && result.response.url !== url.href)
      ) {
        coverageError = `站內搜尋回傳 HTTP ${httpStatus} 或非預期回應網址。`;
        stopReason = "http_error";
        break;
      }

      const { rows, total, returnedPage, hasNext, empty, latest } = readListing(
        result.text,
        url,
        page,
      );
      const lastPage = Math.ceil(total / pageSize);
      const overlap = rows.filter(
        ({ identity }) => identity && seen.has(identity),
      ).length;
      diagnostic.matchedElements = rows.length;
      Object.assign(pageRecord, {
        matchedElements: rows.length,
        overlap,
        ...(Number.isSafeInteger(total) && {
          reportedTotal: total,
          reportedLastPage: lastPage,
        }),
        ...(returnedPage > 0 && { returnedPage }),
      });

      if (page === 1 && total === 0 && empty && !rows.length) {
        stopReason = "end_of_listing";
        break;
      }
      if (!rows.length || returnedPage !== page) {
        coverageError = "站內搜尋未回傳可確認的結果清單或要求的頁碼。";
        stopReason = "wrong_page";
        break;
      }

      for (const [index, row] of rows.entries()) {
        if (!row.date) canStopByDate = false;
        if (row.date) {
          if (previousDate && row.date > previousDate) dateOrderChanged = true;
          previousDate = row.date;
        }
        if (row.foreign) continue;
        const { identity, articleUrl, title, date, raw } = row;
        if (identity) seen.add(identity);
        if (identity && confirmed.has(identity)) continue;
        if (!identity || !articleUrl || !date || !title) {
          missing.set(identity ?? `${page}/${index}`, {
            ...followUp(
              entry.keyword,
              "站內結果缺少可確認的網址、標題或刊登日期。",
              {
                ...diagnostic,
                parsedTitle: title || undefined,
                rawDateText: raw.slice(0, 300),
              },
            ),
            page,
            item: {
              title: title || null,
              url: articleUrl,
              publicationDateText: raw.slice(0, 300),
            },
          });
          continue;
        }
        missing.delete(identity);
        confirmed.add(identity);
        if (date >= window.start && date <= window.end) {
          items.push(
            resultItem(search, title, articleUrl, date, raw, url.href),
          );
        }
      }

      const precedingTotal = pages[0]?.reportedTotal;
      const expectedRows = Math.min(pageSize, total - (page - 1) * pageSize);
      if (
        !latest ||
        total !== precedingTotal ||
        expectedRows !== rows.length ||
        overlap === rows.length ||
        page < lastPage !== hasNext
      ) {
        coverageError = "站內搜尋的排序、總筆數、跨頁結果或下一頁無法確認。";
        stopReason = "pagination_unverified";
        break;
      }
      if (page === lastPage) {
        stopReason = "end_of_listing";
        break;
      }
      if (
        page >= 2 &&
        canStopByDate &&
        !dateOrderChanged &&
        previousDate &&
        previousDate < window.start
      ) {
        stopReason = "before_window";
        break;
      }
      if (page === maxPages)
        coverageError = `已達站內搜尋 ${maxPages} 頁上限。`;
    } catch (error) {
      coverageError = `讀取站內搜尋失敗：${mediaErrorText(error)}`;
      stopReason = "read_failed";
      break;
    }
  }

  search.reason =
    coverageError ?? (missing.size ? "站內結果有無法核實的文章。" : undefined);
  search.diagnostic = {
    ...diagnostic,
    errorMessage: coverageError,
    pagination: { pages, stopReason, dateOrderChanged },
  };
  return { items, search, confirmed, missing, coverageError };
}

export function createBusinessTodaySource({
  request = fetch,
  wait,
  random,
  topics = mediaSearchTopics,
  siteSearch,
  fallbackKeywords,
}: BusinessTodayOptions = {}): SourceDefinition {
  return {
    id: "businesstoday-news",
    publisher: { kind: "media", name: "今週刊" },
    section: "站內搜尋",
    createTool: () => ({
      target: { name: "今週刊「站內搜尋」", url: searchRoot.href },
      async search(window, record, progress) {
        const sendRequest = pacedFetch(request, wait, random);
        const keywords = uniqueMediaKeywords(topics);
        const pending: Awaited<ReturnType<typeof searchKeyword>>[] = [];
        let robots: string | undefined;
        let robotsError: string | undefined;
        const refreshRules = async () => {
          try {
            robots = await readRobots(origin, sendRequest, userAgent);
            robotsError = undefined;
          } catch (error) {
            robots = undefined;
            robotsError = mediaErrorText(error);
          }
        };

        if (keywords.length) {
          progress?.(`檢查 robots.txt，準備搜尋 ${keywords.length} 個關鍵字。`);
          await refreshRules();
        }

        for (const [index, entry] of keywords.entries()) {
          const result = await searchKeyword(
            entry,
            window,
            sendRequest,
            () => robots,
            progress,
          );
          if (result.search.reason) {
            if (result.search.collectionMethod === "station_search")
              await refreshRules();
            pending.push(result);
          }
          const followUps = result.coverageError
            ? [
                followUp(
                  entry.keyword,
                  result.coverageError,
                  result.search.diagnostic,
                ),
              ]
            : [];
          if (
            robotsError &&
            result.search.reason &&
            (index === 0 || result.search.collectionMethod === "station_search")
          ) {
            followUps.push(
              followUp(entry.keyword, `無法讀取 robots.txt：${robotsError}`, {
                stage: "robots",
                url: robotsUrl,
                errorMessage: robotsError,
              }),
            );
          }
          record({ items: result.items, search: result.search, followUps });
        }

        const approved = new Set(fallbackKeywords);
        let partial = pending.some(({ coverageError }) =>
          Boolean(coverageError),
        );
        let deferred = 0;
        for (const { search, missing, confirmed } of pending) {
          const { keyword, topicIds, reason } = search;
          if (fallbackKeywords ? !approved.has(keyword) : pending.length > 1) {
            deferred++;
            if (missing.size)
              record({ items: [], followUps: [...missing.values()] });
            continue;
          }
          const fallback = await verifySiteSearchArticles({
            keywords: [keyword],
            window,
            siteSearch,
            wait,
            random,
            verifier: {
              articleScope,
              userAgent,
              request,
              identity: articleIdentity,
              parse: readOriginal,
            },
          });
          if (fallback.kind !== "keyword") continue;
          const match = {
            keyword,
            topicIds,
            collectionMethod: "site_search" as const,
            query: fallback.query,
            reason,
          };
          const items = fallback.articles
            .filter(({ url }) => !confirmed.has(articleIdentity(new URL(url))!))
            .map(({ title, url, date, rawDate }) =>
              resultItem(match, title, url, date, rawDate, url),
            );
          const followUps: FollowUp[] = fallback.issues.map(
            ({ detail, diagnostic, item }) => ({
              ...followUp(keyword, detail, diagnostic),
              item,
            }),
          );
          for (const [identity, issue] of missing) {
            if (!fallback.verifiedIdentities.has(identity))
              followUps.push(issue);
          }
          partial ||= followUps.length > 0;
          record({
            items,
            followUps,
            search: {
              ...match,
              collectionMethod: fallback.attempted ? "site_search" : "not_run",
            },
          });
        }
        if (deferred) {
          partial = true;
          record({
            items: [],
            followUps: [
              followUp(
                "全部關鍵字",
                `${deferred} 個關鍵字需要補查；大量 site: 補查前須由使用者決定。`,
              ),
            ],
          });
        }
        return partial
          ? { status: "partial", stopReason: "coverage_unverified" }
          : { status: "complete", stopReason: "end_of_listing" };
      },
    }),
  };
}
