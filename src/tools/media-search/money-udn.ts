import { articleBody, articleDescription } from "../article-description.ts";
import { keywordPageProgress } from "./keyword-progress.ts";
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
import { readRobots, robotsAllows, robotsAllowsInScope } from "../robots.ts";
import {
  reconcileArticleFallback,
  verifySiteSearchArticles,
} from "./article-fallback.ts";
import { mediaArticleUrl, pacedFetch, readMediaPage } from "./media-request.ts";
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
  description?: string;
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
  articleIssues?: ArticleIssue[];
  coverageIssue?: FollowUp;
  confirmedUrls?: Set<string>;
}

interface ArticleIssue {
  followUp: FollowUp;
  missingDateIdentity?: string;
}

function articleKey(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}${parsed.pathname.replace(/\/$/, "")}`;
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
    const url = mediaArticleUrl(anchor.attr("href"), pageUrl)?.href;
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
    const description = row
      .find(".story__text")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    articles.push({
      title,
      ...(description && description !== title && { description }),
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

function parseOriginalArticle(html: string) {
  const $ = load(html);
  const raw =
    $("meta[property='article:published_time']").attr("content") ??
    $("meta[property='og:article:published_time']").attr("content") ??
    $("[itemprop='datePublished']").attr("content") ??
    $("time[datetime]").attr("datetime") ??
    $("time[datetime]").first().text() ??
    "";
  const title = [
    $("meta[property='og:title']").attr("content"),
    $("h1").first().text(),
    $("title").first().text(),
  ].find((candidate) => candidate?.trim());
  const { date, raw: rawDate } = parsedDate(raw);
  return { title: title?.replace(/\s+/g, " ").trim() ?? "", date, rawDate };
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

function pendingFollowUps(entry: PendingKeyword): FollowUp[] {
  return [
    ...(entry.articleIssues ?? []).map(({ followUp }) => followUp),
    ...(entry.coverageIssue ? [entry.coverageIssue] : []),
  ];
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
    ...(article.description && { description: article.description }),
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

export function createMoneyUdnSearchTool({
  request = fetch,
  random = Math.random,
  wait,
  siteSearch,
  topics = mediaSearchTopics,
  userAgent = MONEY_UDN_USER_AGENT,
}: MoneyUdnOptions = {}): SearchTool {
  // This source can follow UDN in the same run, so wait before its first request too.
  const sendRequest = pacedFetch(request, wait, random);

  return {
    target: { name: "經濟日報「站內搜尋」", url: MONEY_UDN_SEARCH_URL },
    async search(window: SearchWindow, record, progress) {
      const evidence: SearchEvidence[] = [];
      const save = (entry: SearchEvidence) => {
        record(entry);
        evidence.push(entry);
      };
      const keywords = uniqueMediaKeywords(topics);
      let robots: string | undefined;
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
        const pageProgress = keywordPageProgress(
          progress,
          keyword,
          index,
          keywords.length,
        );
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
        if (
          robots === undefined ||
          !robotsAllows(robots, boundedUrl, userAgent)
        ) {
          const reason =
            robots === undefined
              ? "無法重新確認 robots.txt 規則。"
              : "robots.txt 禁止站內搜尋路徑。";
          if (
            keywords.length > 1 &&
            (robots === undefined ||
              !robotsAllowsInScope(
                robots,
                new URL(MONEY_UDN_SEARCH_URL),
                userAgent,
              ))
          ) {
            save({
              items: [],
              followUps: [
                makeFollowUp(
                  keyword,
                  `${reason} 可能影響 ${keywords.length} 個關鍵字；大量 site: 補查前須由使用者決定。`,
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
        const unresolvedArticleIssues = new Map<string, ArticleIssue>();
        for (const queryUrl of [boundedUrl, unrestrictedUrl]) {
          const hasDateFilter = queryUrl === boundedUrl;
          const items: SearchItem[] = [];
          const articleIssues: ArticleIssue[] = [];
          const pages: NonNullable<SearchDiagnostic["pagination"]>["pages"] =
            [];
          const seenUrls = new Set<string>();
          let reason: string | undefined;
          let stopReason = "end_of_listing";
          let blockedUrl: string | undefined;
          let previousPageOldestDate: string | null = null;
          let dateOrderChanged = false;

          for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
            const url = new URL(queryUrl);
            if (page > 1) url.pathname += `/${page}`;
            if (robots === undefined || !robotsAllows(robots, url, userAgent)) {
              reason = "robots.txt 禁止讀取站內搜尋分頁。";
              stopReason = "pagination_robots_disallowed";
              blockedUrl = url.href;
              break;
            }
            pageProgress(page);
            try {
              const { response, text, diagnostic } = await readMediaPage(
                sendRequest,
                url,
                userAgent,
                "station_search",
              );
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
                try {
                  robots = await readRobots(
                    "https://money.udn.com",
                    sendRequest,
                    userAgent,
                  );
                } catch {
                  robots = undefined;
                }
                if (
                  robots !== undefined &&
                  !robotsAllows(robots, url, userAgent)
                ) {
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
                  httpStatus: diagnostic.httpStatus,
                  contentType: diagnostic.contentType,
                  responseBytes: diagnostic.responseBytes,
                  matchedElements: 0,
                  overlap: 0,
                });
                if (
                  stopReason === "robots_disallowed" &&
                  keywords.length > 1 &&
                  robots !== undefined &&
                  !robotsAllowsInScope(
                    robots,
                    new URL(MONEY_UDN_SEARCH_URL),
                    userAgent,
                  )
                ) {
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

              pageProgress(page, parsed.matchedElements);
              const pageUrls = parsed.articles.map(({ url: articleUrl }) =>
                articleKey(articleUrl),
              );
              const overlap = pageUrls.filter((articleUrl) =>
                seenUrls.has(articleUrl),
              ).length;
              pages.push({
                page,
                url: url.href,
                httpStatus: diagnostic.httpStatus,
                contentType: diagnostic.contentType,
                responseBytes: diagnostic.responseBytes,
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
                  const issue = {
                    missingDateIdentity: article.date ? undefined : key,
                    followUp: makeFollowUp(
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
                  };
                  articleIssues.push(issue);
                  unresolvedArticleIssues.set(key, issue);
                  continue;
                }
                unresolvedArticleIssues.delete(key);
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
                      queryUrl.href,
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
                robots = undefined;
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

          const coverageReason = reason;
          reason ??= unresolvedArticleIssues.size
            ? "部分文章的搜尋列表缺少刊登日期或標題。"
            : undefined;
          const retryWithoutDates =
            stopReason === "date_filter_unverified" &&
            robots !== undefined &&
            robotsAllows(robots, unrestrictedUrl, userAgent);
          const diagnostic: SearchDiagnostic = {
            stage: blockedUrl ? "robots" : "station_search",
            url: blockedUrl ?? queryUrl.href,
            selector:
              "section.listPage__searchResults li.story-headline-wrapper",
            matchedElements: pages.reduce(
              (total, page) => total + page.matchedElements,
              0,
            ),
            pagination: { pages, stopReason, dateOrderChanged },
            ...(articleIssues.length && {
              missingItems: articleIssues.flatMap(({ followUp: { item } }) =>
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
          if (reason && !retryWithoutDates) {
            const stationUnavailable =
              hasDateFilter &&
              pages.length === 1 &&
              ["http_error", "request_failed", "robots_disallowed"].includes(
                stopReason,
              );
            pending.push({
              keyword,
              topicIds,
              reason,
              articleIssues: [...unresolvedArticleIssues.values()],
              confirmedUrls: collectedUrls,
              coverageIssue:
                coverageReason && !stationUnavailable
                  ? makeFollowUp(keyword, coverageReason, { diagnostic })
                  : undefined,
            });
          }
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
              ...pending.flatMap((entry) => pendingFollowUps(entry)),
              makeFollowUp(
                keyword,
                `${failures.length} 個站內搜尋受阻，可能需要大量 site: 補查；已停止並等待使用者決定。`,
              ),
            ],
          });
          return { status: "partial", stopReason: "coverage_unverified" };
        }
      }

      if (pending.length === 1) {
        progress?.(`準備補查關鍵字「${pending[0]!.keyword}」。`);
      }
      const fallback = await verifySiteSearchArticles({
        keywords: pending.map(({ keyword }) => keyword),
        window,
        siteSearch,
        wait,
        random,
        verifier: {
          articleScope: new URL("/money/story/", MONEY_UDN_SEARCH_URL),
          userAgent,
          request,
          identity: (url) =>
            /^\/money\/story\/\d+\/\d+\/?$/.test(url.pathname)
              ? articleKey(url.href)
              : null,
          parse: parseOriginalArticle,
        },
      });

      if (fallback.kind === "batch_blocked") {
        save({
          items: [],
          followUps: [
            ...pending.flatMap((entry) => pendingFollowUps(entry)),
            makeFollowUp(
              "全部關鍵字",
              `${pending.length} 個關鍵字需要 site: 補查；已停止並等待使用者決定，避免發出大量查詢。`,
            ),
          ],
        });
      }
      const [entry] = pending;
      if (fallback.kind === "keyword" && entry) {
        const { keyword, topicIds, reason } = entry;
        const { articles, followUps, collectionMethod } =
          reconcileArticleFallback(fallback, {
            keyword,
            identity: articleKey,
            listing: { confirmedIdentities: entry.confirmedUrls },
            articleIssues: entry.articleIssues?.map(
              ({ missingDateIdentity, followUp }) => [
                missingDateIdentity,
                followUp,
              ],
            ),
          });
        if (entry.coverageIssue) followUps.push(entry.coverageIssue);
        const items = articles.map((article) =>
          resultItem(
            { ...article, sourceUrl: article.url },
            keyword,
            topicIds,
            "site_search",
            fallback.query,
            article.url,
            reason,
          ),
        );
        save(
          keywordEvidence(
            keyword,
            topicIds,
            collectionMethod,
            fallback.query,
            items,
            followUps,
            reason,
          ),
        );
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
  const paragraphs = "#article_body p, [itemprop=articleBody] p, article p";
  return {
    id: "money-udn-news",
    createArticleLeadReader: () =>
      articleDescription(MONEY_UDN_SEARCH_URL, options.request, paragraphs),
    createArticleBodyReader: () =>
      articleBody(MONEY_UDN_SEARCH_URL, options.request, paragraphs),
    publisher: { kind: "media", name: "經濟日報" },
    section: "站內搜尋",
    createTool: (topics = options.topics) =>
      createMoneyUdnSearchTool({ ...options, topics }),
  };
}
