import { load } from "cheerio";
import {
  dateFromRoc,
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
import { waitBeforeRequest } from "../request-delay.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import type { SiteSearchTool } from "../site-search.ts";
import type {
  SearchEvidence,
  SearchTool,
  SourceDefinition,
} from "../search-tool.ts";

export const MONEY_UDN_HOST = "money.udn.com";
export const MONEY_UDN_SEARCH_URL = "https://money.udn.com/search/result/1001/";
export const MONEY_UDN_USER_AGENT = "financial-tax-news/1.0";

const MAX_SEARCH_PAGES = 20;

function errorText(error: unknown): string {
  return (
    (error instanceof Error ? error.message : String(error))
      .split("\n", 1)[0]
      ?.slice(0, 300) ?? "未知錯誤"
  );
}

interface MoneyUdnOptions {
  request?: typeof fetch;
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  siteSearch?: SiteSearchTool;
  topics?: readonly MediaSearchTopic[];
  userAgent?: string;
}

interface Article {
  title: string;
  url: string;
  sourceUrl: string;
  date: string | null;
  rawDate: string;
}

interface ParsedPage {
  articles: Article[];
  matchedElements: number;
  reportedTotal: number | null;
  pageNumbers?: { returnedPage: number; reportedLastPage: number };
  hasNext: boolean;
  hasDescendingSort: boolean;
  empty: boolean;
}

interface PendingKeyword {
  keyword: string;
  topicIds: string[];
  reason: string;
  articleIssues?: FollowUp[];
}

function canonicalArticleUrl(
  href: string | undefined,
  base: URL,
): string | null {
  if (!href?.trim() || href.trim().startsWith("#")) return null;
  try {
    const url = new URL(href, base);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.hostname !== MONEY_UDN_HOST
    )
      return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function articleKey(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}${parsed.pathname}`;
}

function parsedDate(value: string): { date: string | null; raw: string } {
  const raw = value.trim();
  const match = raw.match(/(?:\d{2,4})[./-]\d{1,2}[./-]\d{1,2}/);
  if (!match) return { date: null, raw };
  const date = dateFromRoc(match[0]);
  return { date: isDate(date) ? date : null, raw };
}

function parseSearchPage(html: string, pageUrl: URL): ParsedPage {
  const $ = load(html);
  const results = $("section.listPage__searchResults");
  const body = $("body").text().replace(/\s+/g, " ");
  const summary = (results.length ? results.text() : body).normalize("NFKC");
  const totalText = results
    .find(".results-total__number")
    .first()
    .text()
    .normalize("NFKC")
    .trim();
  const countText =
    totalText.match(/^\d+(?:,\d{3})*$/)?.[0] ??
    summary.match(/(?:共\s*(?:找到|有)|找到)\s*(\d+(?:,\d{3})*)\s*筆/)?.[1];
  const count = Number(countText?.replaceAll(",", ""));
  const reportedTotal = Number.isSafeInteger(count) ? count : null;
  const rows = results.find("li.story-headline-wrapper");
  const articles: Article[] = [];
  const seen = new Set<string>();
  rows.each((_, element) => {
    const row = $(element);
    const anchor = row.find(".story__content a[href]").first();
    const url = canonicalArticleUrl(anchor.attr("href"), pageUrl);
    if (!url || seen.has(articleKey(url))) return;
    seen.add(articleKey(url));
    const title = (
      anchor.find(".story__headline").text() ||
      anchor.attr("title") ||
      anchor.text()
    )
      .replace(/\s+/g, " ")
      .trim();
    const time = row.find("time").first();
    const date = parsedDate(time.attr("datetime") ?? time.text());
    articles.push({
      title,
      url,
      sourceUrl: pageUrl.href,
      date: date.date,
      rawDate: date.raw,
    });
  });
  const next = $(".pagination__btn--next").first();
  const currentPage = Number(results.attr("data-page"));
  const finalPage = Number(results.attr("data-finalpage"));
  const hasPageNumbers =
    Number.isSafeInteger(currentPage) &&
    currentPage > 0 &&
    Number.isSafeInteger(finalPage) &&
    finalPage > 0;
  return {
    articles,
    matchedElements: rows.length,
    reportedTotal,
    ...(hasPageNumbers && {
      pageNumbers: { returnedPage: currentPage, reportedLastPage: finalPage },
    }),
    hasNext: hasPageNumbers
      ? currentPage < finalPage
      : next.length > 0 && !next.hasClass("disable"),
    hasDescendingSort:
      results.find(
        '.search-filter--sort input[name="sort"][value="desc"][checked]',
      ).length > 0,
    empty:
      reportedTotal === 0 ||
      (reportedTotal === null &&
        /查無(相關)?(資料|結果)|沒有(相關)?(資料|結果)|找不到(相關)?(資料|結果)/.test(
          body,
        )),
  };
}

function hasDescendingPublicationDates(articles: Article[]): boolean {
  let previous: string | undefined;
  for (const { date } of articles) {
    if (!date) continue;
    if (previous && date > previous) return false;
    previous = date;
  }
  return true;
}

function articleDate(html: string): { date: string | null; raw: string } {
  const $ = load(html);
  const raw =
    $("meta[property='article:published_time']").attr("content") ??
    $("meta[property='og:article:published_time']").attr("content") ??
    $("[itemprop='datePublished']").attr("content") ??
    $("time[datetime]").attr("datetime") ??
    $("time[datetime]").first().text() ??
    "";
  return parsedDate(raw);
}

function articleTitle(html: string): string {
  const $ = load(html);
  return (
    $("meta[property='og:title']").attr("content") ??
    $("h1").first().text() ??
    $("title").first().text()
  )
    .replace(/\s+/g, " ")
    .trim();
}

function keywordEvidence(
  keyword: string,
  topicIds: string[],
  method: "station_search" | "site_search" | "not_run",
  query: string,
  items: SearchItem[] = [],
  followUps: FollowUp[] = [],
  reason?: string,
  diagnostic?: SearchDiagnostic,
): SearchEvidence {
  return {
    items,
    followUps,
    search: {
      keyword,
      topicIds,
      collectionMethod: method,
      query,
      ...(reason && { reason }),
      ...(diagnostic && { diagnostic }),
    },
  };
}

function makeFollowUp(
  keyword: string,
  detail: string,
  options: { item?: FollowUp["item"]; diagnostic?: SearchDiagnostic } = {},
): FollowUp {
  return {
    reason: "coverage_unverified",
    detail: `搜尋關鍵字「${keyword}」：${detail}`,
    ...options,
  };
}

function resultItem(
  article: Article,
  keyword: string,
  topicIds: string[],
  method: "station_search" | "site_search",
  query: string,
  dateSourceUrl: string,
  reason?: string,
): SearchItem {
  return {
    title: article.title,
    url: article.url,
    publicationDate: article.date ?? "",
    keywordMatches: [
      {
        keyword,
        topicIds,
        collectionMethod: method,
        query,
        ...(reason && { reason }),
      },
    ],
    dateBasis: {
      field:
        method === "station_search"
          ? "經濟日報搜尋結果／刊登日期"
          : "經濟日報原文／刊登日期",
      raw: article.rawDate,
      sourceUrl: dateSourceUrl,
    },
  };
}

function responseDiagnostic(
  url: URL,
  response: Response,
  text: string,
): SearchDiagnostic {
  return {
    stage: "station_search",
    url: url.href,
    httpStatus: response.status,
    contentType: response.headers.get("content-type"),
    responseBytes: new TextEncoder().encode(text).byteLength,
  };
}

export function createMoneyUdnSearchTool({
  request = fetch,
  random = Math.random,
  wait,
  siteSearch,
  topics = mediaSearchTopics,
  userAgent = MONEY_UDN_USER_AGENT,
}: MoneyUdnOptions = {}): SearchTool {
  // This source can follow UDN in the same run, so wait before its first request too.
  const waitBetweenRequests = () => waitBeforeRequest(wait, random);
  const sendRequest: typeof fetch = async (input, init) => {
    await waitBetweenRequests();
    return request(input, init);
  };
  const get = async (url: URL) => {
    const response = await sendRequest(url, {
      headers: { "User-Agent": userAgent },
      signal: AbortSignal.timeout(20_000),
      redirect: "manual",
    });
    return { response, text: await response.text() };
  };

  return {
    target: { name: "經濟日報「站內搜尋」", url: MONEY_UDN_SEARCH_URL },
    async search(window: SearchWindow, record, progress) {
      const evidence: SearchEvidence[] = [];
      const save = (entry: SearchEvidence) => {
        record(entry);
        evidence.push(entry);
      };
      const keywords = uniqueMediaKeywords(topics);
      let robots: string;
      progress?.(`檢查 robots.txt，準備搜尋 ${keywords.length} 個關鍵字。`);
      try {
        robots = await readRobots(
          "https://money.udn.com",
          sendRequest,
          userAgent,
        );
      } catch (error) {
        const errorMessage = errorText(error);
        save({
          items: [],
          followUps: [
            makeFollowUp("全部關鍵字", `無法讀取 robots.txt：${errorMessage}`, {
              diagnostic: {
                stage: "robots",
                url: "https://money.udn.com/robots.txt",
                errorMessage,
              },
            }),
          ],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      }

      const pending: PendingKeyword[] = [];
      const failures: string[] = [];
      for (const [index, { keyword, topicIds }] of keywords.entries()) {
        const unrestrictedUrl = new URL(
          encodeURIComponent(keyword),
          MONEY_UDN_SEARCH_URL,
        );
        unrestrictedUrl.searchParams.set("sort", "desc");
        const boundedUrl = new URL(unrestrictedUrl);
        boundedUrl.searchParams.set(
          "start_date",
          window.start.replaceAll("-", ""),
        );
        boundedUrl.searchParams.set("end_date", window.end.replaceAll("-", ""));
        if (!robotsAllows(robots, boundedUrl, userAgent)) {
          const reason = "robots.txt 禁止站內搜尋路徑。";
          if (keywords.length > 1) {
            save({
              items: [],
              followUps: [
                makeFollowUp(
                  keyword,
                  `robots.txt 禁止站內搜尋路徑，影響 ${keywords.length} 個關鍵字；大量 site: 補查前須由使用者決定。`,
                  {
                    diagnostic: {
                      stage: "robots",
                      url: "https://money.udn.com/robots.txt",
                    },
                  },
                ),
              ],
            });
            return { status: "partial", stopReason: "coverage_unverified" };
          }
          pending.push({ keyword, topicIds, reason });
          save(
            keywordEvidence(
              keyword,
              topicIds,
              "not_run",
              boundedUrl.href,
              [],
              [],
              reason,
              {
                stage: "robots",
                url: "https://money.udn.com/robots.txt",
              },
            ),
          );
          continue;
        }

        const collectedUrls = new Set<string>();
        for (const queryUrl of [boundedUrl, unrestrictedUrl]) {
          const hasDateFilter = queryUrl === boundedUrl;
          const items: SearchItem[] = [];
          const articleIssues: FollowUp[] = [];
          const pages: NonNullable<SearchDiagnostic["pagination"]>["pages"] =
            [];
          const seenUrls = new Set<string>();
          let reason: string | undefined;
          let stopReason = "end_of_listing";
          let previousPageOldestDate: string | null = null;
          let dateOrderChanged = false;
          let pendingArticleDate = false;

          for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
            progress?.(
              `關鍵字 ${index + 1}/${keywords.length}「${keyword}」，讀取第 ${page} 頁。`,
            );
            const url = new URL(queryUrl);
            if (page > 1) url.pathname += `/${page}`;
            try {
              const { response, text } = await get(url);
              const parsed =
                response.ok || response.status === 404
                  ? parseSearchPage(text, url)
                  : undefined;
              // The site also serves its zero-result search page with HTTP 404.
              if (
                !parsed ||
                (!response.ok &&
                  (parsed.reportedTotal !== 0 || parsed.matchedElements > 0))
              ) {
                const diagnostic = responseDiagnostic(url, response, text);
                let currentRobots: string | undefined;
                try {
                  currentRobots = await readRobots(
                    "https://money.udn.com",
                    sendRequest,
                    userAgent,
                  );
                } catch {
                  // The search failure itself remains recorded below.
                }
                if (
                  currentRobots &&
                  !robotsAllows(currentRobots, url, userAgent)
                ) {
                  robots = currentRobots;
                  reason = `HTTP ${response.status}；重新讀取的 robots.txt 禁止站內搜尋路徑。`;
                  stopReason = "robots_disallowed";
                } else {
                  reason = `站內搜尋回傳 HTTP ${response.status}。`;
                  stopReason = "http_error";
                  failures.push(keyword);
                }
                pages.push({
                  page,
                  url: url.href,
                  httpStatus: response.status,
                  contentType: response.headers.get("content-type"),
                  responseBytes: diagnostic.responseBytes ?? 0,
                  matchedElements: 0,
                  overlap: 0,
                });
                if (stopReason === "robots_disallowed" && keywords.length > 1) {
                  save(
                    keywordEvidence(
                      keyword,
                      topicIds,
                      "station_search",
                      queryUrl.href,
                      items,
                      [
                        makeFollowUp(
                          keyword,
                          `${reason} 可能影響全部 ${keywords.length} 個關鍵字，已停止等待使用者決定。`,
                          {
                            diagnostic: { ...diagnostic, errorMessage: reason },
                          },
                        ),
                      ],
                      reason,
                      { ...diagnostic, pagination: { pages, stopReason } },
                    ),
                  );
                  return {
                    status: "partial",
                    stopReason: "coverage_unverified",
                  };
                }
                break;
              }

              const diagnostic = responseDiagnostic(url, response, text);
              progress?.(
                `關鍵字 ${index + 1}/${keywords.length}「${keyword}」，第 ${page} 頁讀到 ${parsed.articles.length} 筆。`,
              );
              const pageUrls = parsed.articles.map(({ url: articleUrl }) =>
                articleKey(articleUrl),
              );
              const overlap = pageUrls.filter((articleUrl) =>
                seenUrls.has(articleUrl),
              ).length;
              pages.push({
                page,
                url: url.href,
                httpStatus: response.status,
                contentType: response.headers.get("content-type"),
                responseBytes: diagnostic.responseBytes ?? 0,
                matchedElements: parsed.matchedElements,
                ...(parsed.reportedTotal !== null && {
                  reportedTotal: parsed.reportedTotal,
                }),
                ...parsed.pageNumbers,
                overlap,
              });

              const validDates = parsed.articles
                .map(({ date }) => date)
                .filter((date): date is string => Boolean(date));
              if (
                !hasDescendingPublicationDates(parsed.articles) ||
                (previousPageOldestDate &&
                  validDates.length &&
                  validDates[0]! > previousPageOldestDate)
              ) {
                dateOrderChanged = true;
              }
              if (validDates.length)
                previousPageOldestDate = validDates.at(-1)!;

              for (const article of parsed.articles) {
                const key = articleKey(article.url);
                if (seenUrls.has(key)) continue;
                seenUrls.add(key);
                if (!article.title || !article.date) {
                  pendingArticleDate = true;
                  articleIssues.push(
                    makeFollowUp(
                      keyword,
                      `站內搜尋結果缺少${!article.date ? "刊登日期" : "標題"}。`,
                      {
                        item: {
                          title: article.title || null,
                          url: article.url,
                          publicationDateText: article.rawDate.slice(0, 300),
                          rawDateText: article.rawDate.slice(0, 300),
                        },
                        diagnostic: {
                          stage: "station_search",
                          url: article.url,
                          selector: ".story__content .story__headline, time",
                          matchedElements: parsed.matchedElements,
                          parsedTitle: article.title || undefined,
                          rawDateText: article.rawDate.slice(0, 300),
                        },
                      },
                    ),
                  );
                  continue;
                }
                if (
                  article.date >= window.start &&
                  article.date <= window.end &&
                  !collectedUrls.has(key)
                ) {
                  collectedUrls.add(key);
                  items.push(
                    resultItem(
                      article,
                      keyword,
                      topicIds,
                      "station_search",
                      keyword,
                      article.sourceUrl,
                    ),
                  );
                }
              }

              if (hasDateFilter) {
                const firstPage = pages[0]!;
                const lastPage = parsed.pageNumbers?.reportedLastPage;
                const total =
                  pages.find(({ reportedTotal }) => reportedTotal !== undefined)
                    ?.reportedTotal ?? null;
                const hasWrongPage =
                  parsed.pageNumbers &&
                  (parsed.pageNumbers.returnedPage !== page ||
                    parsed.pageNumbers.returnedPage >
                      parsed.pageNumbers.reportedLastPage ||
                    (firstPage.reportedLastPage !== undefined &&
                      lastPage !== firstPage.reportedLastPage));
                const hasWrongTotal =
                  total !== null &&
                  ((parsed.reportedTotal !== null &&
                    parsed.reportedTotal !== total) ||
                    seenUrls.size > total ||
                    ((!parsed.hasNext || parsed.matchedElements === 0) &&
                      seenUrls.size !== total));
                const hasOutOfWindowDate = validDates.some(
                  (date) => date < window.start || date > window.end,
                );
                if (hasWrongPage || hasWrongTotal || hasOutOfWindowDate) {
                  reason = hasOutOfWindowDate
                    ? "指定期間查詢回傳時間窗以外的文章。"
                    : "指定期間查詢的頁碼或筆數不一致。";
                  stopReason = "date_filter_unverified";
                  break;
                }
              }

              if (!parsed.matchedElements) {
                if (!parsed.empty) {
                  reason = "站內搜尋回應沒有可辨識的結果清單。";
                  stopReason = "results_list_missing";
                }
                break;
              }

              const allDated =
                parsed.articles.length > 0 &&
                parsed.articles.length === parsed.matchedElements &&
                parsed.articles.every(({ date }) => date !== null);
              const dateBoundaryPassed =
                !hasDateFilter &&
                (page > 1 || parsed.hasDescendingSort) &&
                !dateOrderChanged &&
                allDated &&
                parsed.articles.at(-1)!.date! < window.start;
              if (dateBoundaryPassed) {
                stopReason = "before_window";
                break;
              }
              if (!parsed.hasNext) {
                stopReason = "end_of_listing";
                break;
              }
              if (page === MAX_SEARCH_PAGES) {
                reason = `達到 ${MAX_SEARCH_PAGES} 頁搜尋上限，仍有下一頁。`;
                stopReason = "maximum_pages_reached";
              }
            } catch (error) {
              const errorMessage = errorText(error);
              try {
                robots = await readRobots(
                  "https://money.udn.com",
                  sendRequest,
                  userAgent,
                );
              } catch {
                // Preserve the station request failure even if robots.txt cannot be refreshed.
              }
              reason = `站內搜尋失敗：${errorMessage ?? "未知錯誤"}`;
              stopReason = "request_failed";
              pages.push({
                page,
                url: url.href,
                httpStatus: 0,
                contentType: null,
                responseBytes: 0,
                matchedElements: 0,
                overlap: 0,
              });
              break;
            }
          }

          if (pendingArticleDate && !reason) {
            reason = "部分文章的搜尋列表缺少可解析日期。";
          }
          const retryWithoutDates =
            stopReason === "date_filter_unverified" &&
            robotsAllows(robots, unrestrictedUrl, userAgent);
          if (reason && !retryWithoutDates) {
            pending.push({
              keyword,
              topicIds,
              reason,
              ...(articleIssues.length && { articleIssues }),
            });
          }
          const diagnostic: SearchDiagnostic = {
            stage: "station_search",
            url: queryUrl.href,
            selector:
              "section.listPage__searchResults li.story-headline-wrapper",
            matchedElements: pages.reduce(
              (total, page) => total + page.matchedElements,
              0,
            ),
            pagination: { pages, stopReason, dateOrderChanged },
            ...(articleIssues.length && {
              missingItems: articleIssues.flatMap(({ item }) =>
                item?.url
                  ? [
                      {
                        title: item.title,
                        url: item.url,
                        rawDateText: item.rawDateText ?? "",
                      },
                    ]
                  : [],
              ),
            }),
            ...(reason && { errorMessage: reason }),
          };
          save(
            keywordEvidence(
              keyword,
              topicIds,
              "station_search",
              queryUrl.href,
              items,
              [],
              reason,
              diagnostic,
            ),
          );
          if (!retryWithoutDates) break;
          progress?.(`「${keyword}」${reason} 改用不限期間查詢。`);
        }
        if (failures.length > 1) {
          save({
            items: [],
            followUps: [
              ...pending.flatMap((entry) => entry.articleIssues ?? []),
              makeFollowUp(
                keyword,
                `${failures.length} 個站內搜尋受阻，可能需要大量 site: 補查；已停止並等待使用者決定。`,
              ),
            ],
          });
          return { status: "partial", stopReason: "coverage_unverified" };
        }
      }

      if (pending.length > 1) {
        save({
          items: [],
          followUps: [
            ...pending.flatMap((entry) => entry.articleIssues ?? []),
            makeFollowUp(
              "全部關鍵字",
              `${pending.length} 個關鍵字需要 site: 補查；已停止並等待使用者決定，避免發出大量查詢。`,
            ),
          ],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      }

      for (const entry of pending) {
        progress?.(`準備補查關鍵字「${entry.keyword}」。`);
        const query = `site:${MONEY_UDN_HOST} ${entry.keyword}`;
        try {
          robots = await readRobots(
            "https://money.udn.com",
            sendRequest,
            userAgent,
          );
        } catch (error) {
          const errorMessage = (
            error instanceof Error ? error.message : String(error)
          ).slice(0, 300);
          save({
            items: [],
            followUps: [
              ...(entry.articleIssues ?? []),
              makeFollowUp(
                entry.keyword,
                `補查前重新讀取 robots.txt 失敗：${errorMessage}`,
                {
                  diagnostic: {
                    stage: "robots",
                    url: "https://money.udn.com/robots.txt",
                    errorMessage,
                  },
                },
              ),
            ],
          });
          continue;
        }
        if (!siteSearch) {
          save(
            keywordEvidence(
              entry.keyword,
              entry.topicIds,
              "site_search",
              query,
              [],
              [
                ...(entry.articleIssues ?? []),
                makeFollowUp(
                  entry.keyword,
                  `${entry.reason} 尚未設定網路搜尋供應者，無法執行「${query}」。`,
                ),
              ],
              entry.reason,
            ),
          );
          continue;
        }
        try {
          await waitBetweenRequests();
          const candidates = await siteSearch.search(query);
          const items: SearchItem[] = [];
          const followUps: FollowUp[] = [];
          const candidateUrls = new Set<string>();
          const verifiedUrls = new Set<string>();
          for (const candidate of candidates) {
            const url = canonicalArticleUrl(
              candidate.url,
              new URL(MONEY_UDN_SEARCH_URL),
            );
            if (!url || candidateUrls.has(articleKey(url))) continue;
            candidateUrls.add(articleKey(url));
            if (!robotsAllows(robots, new URL(url), userAgent)) {
              followUps.push(
                makeFollowUp(
                  entry.keyword,
                  "robots.txt 不允許讀取 site: 命中的原文頁。",
                  {
                    item: {
                      title: candidate.title || null,
                      url,
                      publicationDateText: "",
                    },
                  },
                ),
              );
              continue;
            }
            try {
              const { response, text } = await get(new URL(url));
              if (!response.ok) {
                let detail = `讀取 site: 命中的原文回傳 HTTP ${response.status}。`;
                try {
                  robots = await readRobots(
                    "https://money.udn.com",
                    sendRequest,
                    userAgent,
                  );
                  if (!robotsAllows(robots, new URL(url), userAgent)) {
                    detail += " 重新讀取的 robots.txt 禁止該路徑。";
                  }
                } catch (error) {
                  detail += ` 重新讀取 robots.txt 失敗：${errorText(error)}`;
                }
                followUps.push(
                  makeFollowUp(entry.keyword, detail, {
                    diagnostic: {
                      ...responseDiagnostic(new URL(url), response, text),
                      errorMessage: detail,
                    },
                  }),
                );
                continue;
              }
              const date = articleDate(text);
              const title = articleTitle(text) || candidate.title.trim();
              if (!date.date || !title) {
                followUps.push(
                  makeFollowUp(
                    entry.keyword,
                    !date.date
                      ? "原文沒有可確認的刊登日期。"
                      : "原文沒有可確認的標題。",
                    {
                      item: {
                        title: title || null,
                        url,
                        publicationDateText: date.raw,
                        rawDateText: date.raw,
                      },
                      diagnostic: {
                        stage: "article_fetch",
                        url,
                        httpStatus: response.status,
                        contentType: response.headers.get("content-type"),
                        responseBytes: new TextEncoder().encode(text)
                          .byteLength,
                        parsedTitle: title || undefined,
                        rawDateText: date.raw,
                      },
                    },
                  ),
                );
                continue;
              }
              verifiedUrls.add(articleKey(url));
              if (date.date >= window.start && date.date <= window.end) {
                items.push(
                  resultItem(
                    {
                      title,
                      url,
                      sourceUrl: url,
                      date: date.date,
                      rawDate: date.raw,
                    },
                    entry.keyword,
                    entry.topicIds,
                    "site_search",
                    query,
                    url,
                    entry.reason,
                  ),
                );
              }
            } catch (error) {
              let robotsDetail = "已重新讀取 robots.txt。";
              try {
                robots = await readRobots(
                  "https://money.udn.com",
                  sendRequest,
                  userAgent,
                );
                if (!robotsAllows(robots, new URL(url), userAgent)) {
                  robotsDetail = "重新讀取的 robots.txt 禁止該路徑。";
                }
              } catch (robotsError) {
                robotsDetail = `重新讀取 robots.txt 失敗：${errorText(robotsError)}`;
              }
              followUps.push(
                makeFollowUp(
                  entry.keyword,
                  `讀取 site: 命中的原文失敗：${errorText(error)}；${robotsDetail}`,
                  {
                    diagnostic: {
                      stage: "article_fetch",
                      url,
                      errorMessage: robotsDetail,
                    },
                  },
                ),
              );
            }
          }
          followUps.push(
            ...(entry.articleIssues ?? []).filter(({ item }) =>
              item?.url ? !verifiedUrls.has(articleKey(item.url)) : true,
            ),
          );
          if (!items.length && !followUps.length)
            followUps.push(
              makeFollowUp(
                entry.keyword,
                "site: 查詢沒有可核實的時間窗內原文。",
              ),
            );
          save(
            keywordEvidence(
              entry.keyword,
              entry.topicIds,
              "site_search",
              query,
              items,
              followUps,
              entry.reason,
            ),
          );
        } catch (error) {
          const errorMessage = errorText(error);
          let robotsError: string | undefined;
          try {
            robots = await readRobots(
              "https://money.udn.com",
              sendRequest,
              userAgent,
            );
          } catch (refreshError) {
            robotsError = errorText(refreshError);
          }
          save(
            keywordEvidence(
              entry.keyword,
              entry.topicIds,
              "site_search",
              query,
              [],
              [
                ...(entry.articleIssues ?? []),
                makeFollowUp(
                  entry.keyword,
                  `site: 補查失敗：${errorMessage ?? "未知錯誤"}${robotsError ? `；重新讀取 robots.txt 失敗：${robotsError}` : "；已重新讀取 robots.txt。"}`,
                  {
                    diagnostic: {
                      stage: "site_search",
                      errorMessage: errorMessage ?? robotsError,
                    },
                  },
                ),
              ],
              entry.reason,
            ),
          );
        }
      }

      const hasFollowUps = evidence.some(
        ({ followUps }) => followUps.length > 0,
      );
      return {
        status: hasFollowUps ? "partial" : "complete",
        stopReason: hasFollowUps ? "coverage_unverified" : "end_of_listing",
      };
    },
  };
}

export function createMoneyUdnSource(
  options: MoneyUdnOptions = {},
): SourceDefinition {
  return {
    id: "money-udn-news",
    publisher: { kind: "media", name: "經濟日報" },
    section: "站內搜尋",
    createTool: () => createMoneyUdnSearchTool(options),
  };
}
