import { load } from "cheerio";
import {
  isDate,
  type FollowUp,
  type SearchDiagnostic,
  type SearchItem,
  type SearchWindow,
} from "../../search.ts";
import {
  mediaSearchTopics,
  uniqueMediaKeywords,
  type MediaSearchTopic,
} from "../../media-search-settings.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import type { SearchTool, SourceDefinition } from "../search-tool.ts";
import type { SiteSearchTool } from "../site-search.ts";
import {
  hasStationOutage,
  verifySiteSearchArticles,
} from "./article-fallback.ts";
import {
  mediaErrorMessage,
  pacedFetch,
  readMediaPage,
} from "./media-request.ts";

const origin = "https://www.businessweekly.com.tw";
const stationUrl = new URL("/Search", origin);
const endpoint = new URL("/Search/GetSolrSearchData", origin);
const userAgent = "financial-tax-news/1.0";
const rowSelector = "li:has(.article_item)";
const maxPages = 20;
const requestTimeoutMs = 40_000;

interface Options {
  request?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  siteSearch?: SiteSearchTool;
  topics?: readonly MediaSearchTopic[];
}

type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type PageDiagnostic = NonNullable<
  SearchDiagnostic["pagination"]
>["pages"][number];

interface PendingKeyword extends Keyword {
  reason: string;
  items: SearchItem[];
  articleIssues: FollowUp[];
}

function normalizedDate(raw: string): string | null {
  const date = raw
    .match(/^\d{4}[.-]\d{2}[.-]\d{2}(?=$|T)/)?.[0]
    .replaceAll(".", "-");
  return date && isDate(date) ? date : null;
}

function urlFrom(href: string | undefined): URL | null {
  if (!href?.trim() || href.trim().startsWith("#")) return null;
  try {
    const url = new URL(href, origin);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    )
      return null;
    url.protocol = "https:";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function articleIdentity(url: URL): string {
  if (url.pathname.toLowerCase() === "/archive/article") {
    const id = [...url.searchParams].find(
      ([name]) => name.toLowerCase() === "strid",
    )?.[1];
    if (id) return `${url.origin}/archive/article?strid=${id}`;
  }
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

function originalArticleIdentity(url: URL): string | null {
  const identity = articleIdentity(url);
  return /^\/[\w-]+\/(?:blog|indep)\/\d+\/?$/i.test(url.pathname) ||
    /^https:\/\/www\.businessweekly\.com\.tw\/archive\/article\?strid=\d+$/.test(
      identity,
    )
    ? identity
    : null;
}

function parseOriginalArticle(html: string, url: URL) {
  const $ = load(html);
  const published = $("[itemprop='datePublished']").first();
  const rawDate = (
    $("meta[property='article:published_time']").attr("content") ??
    published.attr("content") ??
    published.text()
  ).trim();
  const title = (
    $("meta[property='og:title']").attr("content") || $("h1").first().text()
  ).trim();
  const canonical = $("link[rel='canonical']").attr("href");
  const canonicalUrl = canonical && urlFrom(canonical);
  const date =
    canonical &&
    (!canonicalUrl || articleIdentity(canonicalUrl) !== articleIdentity(url))
      ? null
      : normalizedDate(rawDate);
  return { title, date, rawDate };
}

function parseStationPage(body: string) {
  const html: unknown = JSON.parse(body);
  if (typeof html !== "string") throw new Error("站內搜尋未回傳 HTML 片段。");
  const $ = load(html);
  const counts = $("#hidTotalCount");
  const rawTotal = counts.attr("value") ?? "";
  const total = /^\d+$/.test(rawTotal) ? Number(rawTotal) : NaN;
  const rows = $(rowSelector)
    .map((_, element) => {
      const row = $(element);
      const title = row.find(".article_title").first();
      return {
        title: title.text().trim(),
        url: urlFrom(title.closest("a").attr("href")),
        rawDate: row.find(".article_info_date").first().text().trim(),
      };
    })
    .get();
  return {
    total: counts.length === 1 && Number.isSafeInteger(total) ? total : null,
    rows,
  };
}

function followUp(
  keyword: string,
  detail: string,
  diagnostic?: SearchDiagnostic,
): FollowUp {
  return {
    reason: "coverage_unverified",
    detail: `搜尋關鍵字「${keyword}」：${detail}`,
    ...(diagnostic && { diagnostic }),
  };
}

function createTool({
  request = fetch,
  wait,
  random,
  siteSearch,
  topics = mediaSearchTopics,
}: Options): SearchTool {
  const send = pacedFetch(request, wait, random);
  const readRules = () => readRobots(origin, send, userAgent, requestTimeoutMs);
  const robotsUrl = new URL("/robots.txt", origin).href;

  return {
    target: { name: "商業周刊「站內搜尋」", url: stationUrl.href },
    async search(window, record, progress) {
      const keywords = uniqueMediaKeywords(topics);
      progress?.(`檢查 robots.txt，準備搜尋 ${keywords.length} 個關鍵字。`);
      let robots: string | null;
      try {
        robots = await readRules();
      } catch (error) {
        const errorMessage = mediaErrorMessage(error);
        record({
          items: [],
          followUps: [
            followUp("全部關鍵字", `無法讀取 robots.txt：${errorMessage}`, {
              stage: "robots",
              url: robotsUrl,
              errorMessage,
            }),
          ],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      }

      async function searchKeyword({ keyword, topicIds }: Keyword) {
        const query = new URL(stationUrl);
        query.searchParams.set("keyword", keyword);
        const items: SearchItem[] = [];
        const rowIssues: FollowUp[] = [];
        const pages: PageDiagnostic[] = [];
        const observedUrls = new Set<string>();
        const emittedArticles = new Set<string>();
        const verifiedArticles = new Set<string>();
        let firstTotal: number | undefined;
        let reason: string | undefined;
        let stopReason = "end_of_listing";
        let previousDate: string | undefined;
        let dateOrderChanged = false;

        for (let page = 1; page <= maxPages; page++) {
          if (robots === null || !robotsAllows(robots, endpoint, userAgent)) {
            reason =
              robots === null
                ? "無法確認目前的 robots.txt 規則。"
                : "robots.txt 禁止站內搜尋端點。";
            stopReason = "robots_unavailable";
            break;
          }

          const pageEvidence: PageDiagnostic = {
            page,
            url: endpoint.href,
            httpStatus: 0,
            contentType: null,
            responseBytes: 0,
            matchedElements: 0,
            overlap: 0,
          };
          pages.push(pageEvidence);

          try {
            const { response, text, diagnostic } = await readMediaPage(
              send,
              endpoint,
              userAgent,
              "station_search",
              new URLSearchParams({ wd: keyword, page: String(page) }),
              requestTimeoutMs,
            );
            pageEvidence.httpStatus = diagnostic.httpStatus;
            pageEvidence.contentType = diagnostic.contentType;
            pageEvidence.responseBytes = diagnostic.responseBytes;
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            if (
              response.redirected ||
              (response.url && response.url !== endpoint.href)
            ) {
              throw new Error("站內搜尋回應網址與請求不符。");
            }

            const { total, rows } = parseStationPage(text);
            if (total !== null) pageEvidence.reportedTotal = total;
            pageEvidence.matchedElements = rows.length;
            const dates = rows.map(({ rawDate }) => normalizedDate(rawDate));
            for (const date of dates) {
              if (date && previousDate && date > previousDate) {
                dateOrderChanged = true;
              }
              if (date) previousDate = date;
            }
            const pageNumber =
              keywords.findIndex(
                ({ keyword: candidate }) => candidate === keyword,
              ) + 1;
            const previouslyObserved = new Set(observedUrls);

            for (const { title, url, rawDate } of rows) {
              const identity = url && articleIdentity(url);
              if (identity) {
                if (previouslyObserved.has(identity)) pageEvidence.overlap++;
                observedUrls.add(identity);
              }
              if (url && url.origin !== origin) continue;
              const date = normalizedDate(rawDate);
              if (!url || !title || !date) {
                rowIssues.push({
                  ...followUp(
                    keyword,
                    "站內搜尋結果缺少可確認的網址、標題或刊登日期。",
                  ),
                  page,
                  item: {
                    title: title || null,
                    url: url?.href ?? null,
                    publicationDateText: rawDate,
                    rawDateText: rawDate,
                  },
                  diagnostic: {
                    ...diagnostic,
                    selector: rowSelector,
                    matchedElements: rows.length,
                    parsedTitle: title || undefined,
                    rawDateText: rawDate,
                  },
                });
                continue;
              }
              const articleKey = articleIdentity(url);
              verifiedArticles.add(articleKey);
              if (
                date < window.start ||
                date > window.end ||
                emittedArticles.has(articleKey)
              )
                continue;
              emittedArticles.add(articleKey);
              items.push({
                title,
                url: url.href,
                publicationDate: date,
                dateBasis: {
                  field: "商業周刊搜尋結果／刊登日期",
                  raw: rawDate,
                  listingUrl: query.href,
                  page,
                },
                keywordMatches: [
                  {
                    keyword,
                    topicIds,
                    collectionMethod: "station_search",
                    query: query.href,
                  },
                ],
              });
            }

            progress?.(
              `關鍵字 ${pageNumber}/${keywords.length}「${keyword}」，第 ${page} 頁讀到 ${rows.length} 筆，累計 ${observedUrls.size} 筆。`,
            );
            if (total === null)
              throw new Error("站內搜尋未回傳有效的結果總筆數。");
            firstTotal ??= total;
            if (
              total !== firstTotal ||
              observedUrls.size > total ||
              (total === 0 && rows.length > 0)
            ) {
              throw new Error("站內搜尋結果與總筆數不一致。");
            }
            if (observedUrls.size === total) break;
            const completePageDates =
              dates.length === rows.length &&
              dates.every((date) => date !== null);
            const pageOldestDate = dates.at(-1);
            if (
              !dateOrderChanged &&
              completePageDates &&
              pageOldestDate &&
              pageOldestDate < window.start
            ) {
              stopReason = "before_window";
              break;
            }
            if (observedUrls.size === previouslyObserved.size) {
              throw new Error(
                rows.length
                  ? "站內搜尋分頁沒有新增文章網址。"
                  : "站內搜尋提早回傳空頁。",
              );
            }
            if (page === maxPages) {
              reason = `已讀取 ${maxPages} 頁，仍未收齊站內搜尋回報的 ${total} 筆結果。`;
              stopReason = "maximum_pages_reached";
            }
          } catch (error) {
            reason = `站內搜尋第 ${page} 頁無法確認：${mediaErrorMessage(error)}`;
            stopReason = "station_search_failed";
            try {
              robots = await readRules();
            } catch (error) {
              robots = null;
              reason += ` 重新讀取 robots.txt 失敗：${mediaErrorMessage(error)}`;
            }
            break;
          }
        }

        const method: "station_search" | "not_run" = pages.length
          ? "station_search"
          : "not_run";
        const articleIssues = rowIssues.filter(
          ({ item }) =>
            !item?.url ||
            !verifiedArticles.has(articleIdentity(new URL(item.url))),
        );
        if (!reason && articleIssues.length) {
          try {
            robots = await readRules();
          } catch (error) {
            robots = null;
            reason = `重新讀取 robots.txt 失敗：${mediaErrorMessage(error)}`;
          }
        }
        const diagnostic: SearchDiagnostic = {
          stage: method === "not_run" ? "robots" : "station_search",
          url: endpoint.href,
          selector: rowSelector,
          matchedElements: pages.reduce(
            (count, page) => count + page.matchedElements,
            0,
          ),
          pagination: { pages, stopReason, dateOrderChanged },
          ...(reason && { errorMessage: reason }),
          ...(articleIssues.length && {
            missingItems: articleIssues.map(({ item }) => ({
              title: item?.title ?? null,
              url: item?.url ?? "",
              rawDateText: item?.rawDateText ?? "",
            })),
          }),
        };
        return {
          items,
          articleIssues,
          reason,
          diagnostic,
          query: query.href,
          method,
          stationReachable: pages.some(
            ({ reportedTotal, matchedElements }) =>
              reportedTotal !== undefined || matchedElements > 0,
          ),
        };
      }

      let partial = false;
      const reachability: boolean[] = [];
      const pending: PendingKeyword[] = [];
      for (const [index, entry] of keywords.entries()) {
        const { keyword, topicIds } = entry;
        progress?.(
          `搜尋第 ${index + 1}/${keywords.length} 個關鍵字「${keyword}」。`,
        );
        const station = await searchKeyword(entry);
        const { items, articleIssues, reason, diagnostic, query, method } =
          station;
        progress?.(
          `關鍵字「${keyword}」完成，時間窗內收錄 ${items.length} 筆。`,
        );
        reachability.push(station.stationReachable);
        const followUps = reason ? [followUp(keyword, reason, diagnostic)] : [];
        const fallbackReason =
          reason ??
          (articleIssues.length
            ? "部分站內搜尋結果缺少可確認的網址、標題或刊登日期。"
            : undefined);
        if (fallbackReason)
          pending.push({
            ...entry,
            reason: fallbackReason,
            items,
            articleIssues,
          });
        partial ||= followUps.length > 0;
        record({
          // An original article may correct a station date during fallback.
          items: fallbackReason ? [] : items,
          followUps,
          search: {
            keyword,
            topicIds,
            collectionMethod: method,
            query,
            diagnostic,
            ...(fallbackReason && { reason: fallbackReason }),
          },
        });
      }

      if (
        pending.length > 1 &&
        (pending.length === keywords.length || hasStationOutage(reachability))
      ) {
        const detail = `${pending.length} 個關鍵字需要 site: 補查；已停止並等待使用者決定。`;
        progress?.(detail);
        record({
          items: pending.flatMap(({ items }) => items),
          followUps: [
            ...pending.flatMap(({ articleIssues }) => articleIssues),
            followUp("全部關鍵字", detail),
          ],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      }
      for (const entry of pending) {
        const {
          keyword,
          topicIds,
          reason,
          items: stationItems,
          articleIssues,
        } = entry;
        const fallback = await verifySiteSearchArticles({
          keywords: [keyword],
          window,
          siteSearch,
          wait,
          random,
          verifier: {
            articleScope: new URL(origin),
            userAgent,
            request,
            timeoutMs: requestTimeoutMs,
            identity: originalArticleIdentity,
            parse: parseOriginalArticle,
          },
        });
        if (fallback.kind !== "keyword") continue;
        const { attempted, query, verifiedIdentities } = fallback;
        const unresolvedArticles = articleIssues.filter(
          ({ item }) =>
            !item?.url ||
            !verifiedIdentities.has(articleIdentity(new URL(item.url))),
        );
        const siteIssues =
          fallback.onlyOutsideWindow &&
          articleIssues.length &&
          !unresolvedArticles.length
            ? []
            : fallback.issues;
        const followUps = [
          ...siteIssues.map(({ detail, ...issue }) => ({
            ...followUp(keyword, detail),
            ...issue,
          })),
          ...unresolvedArticles,
        ];
        const items: SearchItem[] = [
          ...stationItems.filter(
            ({ url }) => !verifiedIdentities.has(articleIdentity(new URL(url))),
          ),
          ...fallback.articles.map(
            ({ title, url, date, rawDate }): SearchItem => ({
              title,
              url,
              publicationDate: date,
              dateBasis: {
                field: "商業周刊原文／刊登日期",
                raw: rawDate,
                sourceUrl: url,
              },
              keywordMatches: [
                {
                  keyword,
                  topicIds,
                  collectionMethod: "site_search",
                  query,
                  reason,
                },
              ],
            }),
          ),
        ];
        record({
          items,
          followUps,
          search: {
            keyword,
            topicIds,
            collectionMethod: attempted ? "site_search" : "not_run",
            query,
            reason,
          },
        });
        partial ||= followUps.length > 0;
      }
      return partial
        ? { status: "partial", stopReason: "coverage_unverified" }
        : { status: "complete", stopReason: "end_of_listing" };
    },
  };
}

export function createBusinessWeeklySource(
  options: Options = {},
): SourceDefinition {
  return {
    id: "business-weekly-news",
    publisher: { kind: "media", name: "商業周刊" },
    section: "站內搜尋",
    createTool: (topics = options.topics) => createTool({ ...options, topics }),
  };
}
