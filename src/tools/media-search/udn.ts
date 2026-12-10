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
import type { SiteSearchTool } from "../site-search.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import {
  openUdnBrowserSession,
  type BrowserLoadResult,
  type UdnBrowserFactory,
  type UdnBrowserSession,
} from "./udn-browser.ts";
import type {
  SearchEvidence,
  SearchTool,
  SourceDefinition,
} from "../search-tool.ts";

export const UDN_HOST = "udn.com";
export const UDN_SEARCH_URL = "https://udn.com/search/word/2/";
export const UDN_USER_AGENT = "financial-tax-news/1.0";

interface UdnOptions {
  browserFactory?: UdnBrowserFactory;
  request?: typeof fetch;
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  siteSearch?: SiteSearchTool;
  topics?: readonly MediaSearchTopic[];
  userAgent?: string;
}

interface ParsedArticle {
  title: string;
  url: string;
  date: string | null;
  rawDate: string;
}

interface ParsedSearchPage {
  articles: ParsedArticle[];
  empty: boolean;
  needsContinuation: boolean;
  resultCount: number | null;
  selectorMatchCount: number;
}

interface PendingKeyword {
  keyword: string;
  topicIds: string[];
  reason: string;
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
      url.hostname !== UDN_HOST
    ) {
      return null;
    }
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function publicationDate(value: string): { date: string | null; raw: string } {
  const match = value.match(/(?:\d{2,4})[./-]\d{1,2}[./-]\d{1,2}/);
  const raw = value.trim();
  if (!match) return { date: null, raw };
  const normalized = dateFromRoc(match[0]);
  return { date: isDate(normalized) ? normalized : null, raw };
}

function parseSearchPage(html: string, pageUrl: URL): ParsedSearchPage {
  const $ = load(html);
  const seen = new Set<string>();
  const visibleArticleUrls = new Set<string>();
  const articles: ParsedArticle[] = [];
  const resultLinks = $(".story-list__text a[href]");
  resultLinks.each((_, element) => {
    const anchor = $(element);
    let candidate: URL;
    try {
      candidate = new URL(anchor.attr("href") ?? "", pageUrl);
    } catch {
      return;
    }
    if (
      (candidate.protocol !== "http:" && candidate.protocol !== "https:") ||
      !/\/news\/story\//.test(candidate.pathname)
    ) {
      return;
    }
    candidate.hash = "";
    const title = (anchor.attr("title") ?? anchor.text())
      .replace(/\s+/g, " ")
      .trim();
    // UDN renders a thumbnail link before the headline link for the same story.
    // Keep the headline link so the thumbnail cannot consume URL deduplication.
    if (!title) return;
    visibleArticleUrls.add(candidate.href);
    const url = canonicalArticleUrl(anchor.attr("href"), pageUrl);
    if (!url) return;
    if (seen.has(url)) return;
    seen.add(url);
    let container = anchor.closest(
      "article, li, .story-list__text, .story-list",
    );
    if (!container.length) container = anchor.parent();
    for (let depth = 0; depth < 4 && container.length; depth++) {
      if (container.find("time, [datetime]").length) break;
      container = container.parent();
    }
    const time = container.find("time, [datetime]").first();
    // Only preserve text from an explicit date element. Falling back to the
    // surrounding container can capture unrelated cards, recommendations, or
    // navigation text and mislabel it as the article's raw date.
    const rawDate = time.text().trim() || time.attr("datetime") || "";
    const parsedDate = publicationDate(rawDate);
    articles.push({
      title,
      url,
      date: parsedDate.date,
      rawDate: parsedDate.raw,
    });
  });
  const pageText = $("body").text().replace(/\s+/g, " ");
  const resultCountMatch = html.match(/(?:共(?:有)?|找到)?\s*([\d,]+)\s*筆/);
  const resultCount = resultCountMatch
    ? Number(resultCountMatch[1]?.replace(/,/g, ""))
    : null;
  const empty =
    /查無(相關)?(資料|結果)|沒有(相關)?(資料|結果)|找不到(相關)?(資料|結果)/.test(
      pageText,
    );
  const explicitContinuation =
    $("a, button, [role=button]")
      .toArray()
      .some((element) =>
        /載入更多|查看更多|更多結果|下一頁|下頁/.test($(element).text()),
      ) || /load[-_ ]?more|loadmore|infinite[-_ ]?scroll/i.test(html);
  const needsContinuation =
    explicitContinuation ||
    (resultCount !== null && visibleArticleUrls.size < resultCount) ||
    (!empty && resultCount === null);
  return {
    articles,
    empty: empty || resultCount === 0,
    needsContinuation,
    resultCount,
    selectorMatchCount: resultLinks.length,
  };
}

function articleDate(html: string): { date: string | null; raw: string } {
  const $ = load(html);
  const structured =
    $("meta[property='article:published_time']").attr("content") ??
    $("meta[property='og:article:published_time']").attr("content") ??
    $("[itemprop='datePublished']").attr("content") ??
    $("time[datetime]").attr("datetime") ??
    $("time[datetime]").first().text();
  return publicationDate(structured ?? "");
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

function evidenceItem(
  article: ParsedArticle,
  keyword: string,
  topicIds: string[],
  collectionMethod: "station_search" | "browser_search" | "site_search",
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
        collectionMethod,
        query,
        ...(reason && { reason }),
      },
    ],
    dateBasis: {
      field:
        collectionMethod === "station_search"
          ? "聯合新聞網搜尋結果／刊登日期"
          : collectionMethod === "browser_search"
            ? "聯合新聞網瀏覽器載入搜尋結果／刊登日期"
            : "聯合新聞網原文／刊登日期",
      raw: article.rawDate,
      sourceUrl: dateSourceUrl,
    },
  };
}

function followUp(
  detail: string,
  keyword: string,
  options: { item?: FollowUp["item"]; diagnostic?: SearchDiagnostic } = {},
): FollowUp {
  return {
    reason: "coverage_unverified",
    detail: `搜尋關鍵字「${keyword}」：${detail}`,
    ...options,
  };
}

function keywordEvidence(
  keyword: string,
  topicIds: string[],
  collectionMethod:
    "station_search" | "browser_search" | "site_search" | "not_run",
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
      collectionMethod,
      query,
      ...(reason && { reason }),
      ...(diagnostic && { diagnostic }),
    },
  };
}

function searchUrl(keyword: string): URL {
  return new URL(encodeURIComponent(keyword), UDN_SEARCH_URL);
}

async function responseText(
  request: typeof fetch,
  url: URL,
  userAgent: string,
): Promise<{ response: Response; text: string }> {
  const response = await request(url, {
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(20_000),
    redirect: "manual",
  });
  return { response, text: await response.text() };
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

async function refreshRobots(
  request: typeof fetch,
  userAgent: string,
): Promise<{ text?: string; error?: string }> {
  try {
    return {
      text: await readRobots("https://udn.com", request, userAgent),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function articleFromSiteSearch(
  candidate: { title: string; url: string },
  request: typeof fetch,
  userAgent: string,
  robots: string,
  window: SearchWindow,
  keyword: string,
  topicIds: string[],
  query: string,
  reason: string,
): Promise<{ item?: SearchItem; issue?: FollowUp }> {
  const allowedUrl = canonicalArticleUrl(
    candidate.url,
    new URL(UDN_SEARCH_URL),
  );
  if (!allowedUrl) {
    return {
      issue: followUp("site: 查詢找到非允許 host 的網址，已排除。", keyword),
    };
  }
  const url = new URL(allowedUrl);
  if (!robotsAllows(robots, url, userAgent)) {
    return {
      issue: followUp("robots.txt 不允許讀取 site: 命中的原文頁。", keyword),
    };
  }
  try {
    const { response, text } = await responseText(request, url, userAgent);
    if (!response.ok) {
      let detail = `讀取 site: 命中的原文回傳 HTTP ${response.status}。`;
      try {
        const currentRobots = await readRobots(
          "https://udn.com",
          request,
          userAgent,
        );
        if (!robotsAllows(currentRobots, url, userAgent)) {
          detail =
            "讀取 site: 命中的原文失敗，重新讀取的 robots.txt 禁止該路徑。";
        }
      } catch (error) {
        detail += ` 重新讀取 robots.txt 失敗：${error instanceof Error ? error.message : String(error)}`;
      }
      return {
        issue: followUp(detail, keyword),
      };
    }
    const date = articleDate(text);
    if (!date.date) {
      return {
        issue: followUp("原文沒有可確認的刊登日期。", keyword),
      };
    }
    if (date.date < window.start || date.date > window.end) return {};
    const title = articleTitle(text) || candidate.title.trim();
    if (!title) {
      return {
        issue: followUp("原文沒有可確認的標題。", keyword),
      };
    }
    return {
      item: evidenceItem(
        {
          title,
          url: url.href,
          date: date.date,
          rawDate: date.raw,
        },
        keyword,
        topicIds,
        "site_search",
        query,
        url.href,
        reason,
      ),
    };
  } catch (error) {
    let detail = `讀取 site: 命中的原文失敗：${error instanceof Error ? error.message : String(error)}`;
    try {
      const currentRobots = await readRobots(
        "https://udn.com",
        request,
        userAgent,
      );
      if (!robotsAllows(currentRobots, url, userAgent)) {
        detail += "；重新讀取的 robots.txt 禁止該路徑。";
      }
    } catch (robotsError) {
      detail += `；重新讀取 robots.txt 失敗：${robotsError instanceof Error ? robotsError.message : String(robotsError)}`;
    }
    return {
      issue: followUp(detail, keyword),
    };
  }
}

export function createUdnSearchTool({
  browserFactory = openUdnBrowserSession,
  request = fetch,
  random = Math.random,
  wait,
  siteSearch,
  topics = mediaSearchTopics,
  userAgent = UDN_USER_AGENT,
}: UdnOptions = {}): SearchTool {
  let hasSentRequest = false;
  const waitBetweenRequests = async () => {
    if (hasSentRequest) await waitBeforeRequest(wait, random);
    hasSentRequest = true;
  };
  const sendRequest: typeof fetch = async (input, init) => {
    await waitBetweenRequests();
    return request(input, init);
  };
  return {
    target: {
      name: "聯合新聞網「站內搜尋」",
      url: UDN_SEARCH_URL,
    },
    async search(window, record, progress) {
      let browserSession: UdnBrowserSession | undefined;
      try {
        const allKeywords = uniqueMediaKeywords(topics);
        const evidence: SearchEvidence[] = [];
        const save = (entry: SearchEvidence) => {
          record(entry);
          evidence.push(entry);
        };
        let robots: string;
        progress?.(
          `檢查 robots.txt，準備搜尋 ${allKeywords.length} 個關鍵字。`,
        );
        try {
          robots = await readRobots("https://udn.com", sendRequest, userAgent);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          save({
            items: [],
            followUps: [
              followUp(`無法讀取 robots.txt：${detail}`, "全部關鍵字", {
                diagnostic: {
                  stage: "robots",
                  url: "https://udn.com/robots.txt",
                },
              }),
            ],
          });
          return { status: "partial", stopReason: "coverage_unverified" };
        }

        const pending: PendingKeyword[] = [];
        const failures: string[] = [];
        for (const [index, { keyword, topicIds }] of allKeywords.entries()) {
          const url = searchUrl(keyword);
          if (!robotsAllows(robots, url, userAgent)) {
            if (allKeywords.length > 1) {
              save({
                items: [],
                followUps: [
                  followUp(
                    `robots.txt 禁止站內搜尋路徑，影響全部 ${allKeywords.length} 個關鍵字；大量 site: 補查前須由使用者決定。`,
                    keyword,
                  ),
                ],
              });
              return { status: "partial", stopReason: "coverage_unverified" };
            }
            pending.push({
              keyword,
              topicIds,
              reason: "robots.txt 禁止站內搜尋路徑。",
            });
            save(
              keywordEvidence(
                keyword,
                topicIds,
                "not_run",
                url.href,
                [],
                [],
                "robots.txt 禁止站內搜尋路徑。",
              ),
            );
            continue;
          }
          const keywordLabel = `關鍵字 ${index + 1}/${allKeywords.length}「${keyword}」`;
          progress?.(`${keywordLabel}，查詢站內搜尋。`);
          try {
            const { response, text } = await responseText(
              sendRequest,
              url,
              userAgent,
            );
            if (!response.ok) {
              const diagnostic = responseDiagnostic(url, response, text);
              const refreshed = await refreshRobots(sendRequest, userAgent);
              if (!refreshed.text) {
                save(
                  keywordEvidence(
                    keyword,
                    topicIds,
                    "station_search",
                    url.href,
                    [],
                    [
                      followUp(
                        `站內搜尋回傳 HTTP ${response.status}，重新讀取 robots.txt 失敗：${refreshed.error}`,
                        keyword,
                        { diagnostic },
                      ),
                    ],
                    `HTTP ${response.status}；robots.txt 狀態無法重新確認。`,
                    diagnostic,
                  ),
                );
                return { status: "partial", stopReason: "coverage_unverified" };
              }
              robots = refreshed.text;
              if (!robotsAllows(robots, url, userAgent)) {
                if (allKeywords.length > 1) {
                  save(
                    keywordEvidence(
                      keyword,
                      topicIds,
                      "station_search",
                      url.href,
                      [],
                      [
                        followUp(
                          `站內搜尋回傳 HTTP ${response.status}，重新讀取的 robots.txt 禁止路徑；可能影響全部 ${allKeywords.length} 個關鍵字，已停止等待使用者決定。`,
                          keyword,
                          { diagnostic },
                        ),
                      ],
                      `HTTP ${response.status}；robots.txt 禁止該路徑。`,
                      diagnostic,
                    ),
                  );
                  return {
                    status: "partial",
                    stopReason: "coverage_unverified",
                  };
                }
                pending.push({
                  keyword,
                  topicIds,
                  reason: `站內搜尋回傳 HTTP ${response.status}，且 robots.txt 禁止該路徑。`,
                });
                save(
                  keywordEvidence(
                    keyword,
                    topicIds,
                    "station_search",
                    url.href,
                    [],
                    [],
                    `HTTP ${response.status}；robots.txt 禁止該路徑。`,
                    diagnostic,
                  ),
                );
                continue;
              }
              failures.push(keyword);
              pending.push({
                keyword,
                topicIds,
                reason: `站內搜尋回傳 HTTP ${response.status}。`,
              });
              save(
                keywordEvidence(
                  keyword,
                  topicIds,
                  "station_search",
                  url.href,
                  [],
                  [],
                  `HTTP ${response.status}。`,
                  diagnostic,
                ),
              );
              if (failures.length > 1) {
                save(
                  keywordEvidence(
                    keyword,
                    topicIds,
                    "not_run",
                    queryForBulkFallback(allKeywords.length),
                    [],
                    [
                      followUp(
                        "多個關鍵字的站內搜尋均受阻，可能需要大量 site: 補查；已停止並等待使用者決定。",
                        keyword,
                      ),
                    ],
                    "停止自動批次補查，等待使用者決定。",
                  ),
                );
                return { status: "partial", stopReason: "coverage_unverified" };
              }
              continue;
            }
            const initialParsed = parseSearchPage(text, url);
            let parsed = initialParsed;
            let browserExhausted = false;
            const browserAttempted = parsed.needsContinuation;
            let browserFailure: string | undefined;
            let browserResult: BrowserLoadResult | undefined;
            if (parsed.needsContinuation) {
              progress?.(`${keywordLabel}，啟動瀏覽器續載。`);
              try {
                browserSession ??= await browserFactory(
                  userAgent,
                  waitBetweenRequests,
                );
                await waitBetweenRequests();
                browserResult = await browserSession.load(
                  url,
                  window.start,
                  progress
                    ? (message) => progress(`${keywordLabel}，${message}`)
                    : undefined,
                );
                parsed = parseSearchPage(browserResult.html, url);
                browserExhausted = browserResult.exhausted;
                browserFailure = browserResult.detail;
              } catch (error) {
                browserFailure = (
                  error instanceof Error ? error.message : String(error)
                )
                  .split("\n", 1)[0]
                  ?.slice(0, 300);
              }
            }
            const responseInfo = responseDiagnostic(url, response, text);
            const searchDiagnostic: SearchDiagnostic = browserAttempted
              ? {
                  stage: "browser_search",
                  url: url.href,
                  selector: ".story-list__text a[href]",
                  matchedElements: parsed.selectorMatchCount,
                  initialResponse: {
                    httpStatus: response.status,
                    contentType: response.headers.get("content-type"),
                    responseBytes: responseInfo.responseBytes ?? 0,
                    matchedElements: initialParsed.selectorMatchCount,
                  },
                  browser: {
                    actions: browserResult?.actions ?? 0,
                    loadedCount:
                      browserResult?.loadedCount ??
                      initialParsed.selectorMatchCount,
                    expectedCount:
                      browserResult?.expectedCount ?? initialParsed.resultCount,
                    stopReason:
                      browserResult?.stopReason ?? "browser_load_failed",
                  },
                  ...(browserFailure && { errorMessage: browserFailure }),
                }
              : {
                  ...responseInfo,
                  selector: ".story-list__text a[href]",
                  matchedElements: parsed.selectorMatchCount,
                };
            const windowItems: SearchItem[] = [];
            const followUps: FollowUp[] = [];
            for (const article of parsed.articles) {
              if (!article.title || !article.date) {
                const missingFields = [
                  !article.title && "標題",
                  !article.date && "刊登日期",
                ].filter(Boolean);
                followUps.push(
                  followUp(
                    `站內搜尋結果缺少${missingFields.join("與")}。`,
                    keyword,
                    {
                      item: {
                        title: article.title || null,
                        url: article.url,
                        publicationDateText: article.rawDate.slice(0, 300),
                        rawDateText: article.rawDate.slice(0, 300),
                      },
                      diagnostic: {
                        stage: browserAttempted
                          ? "browser_search"
                          : "station_search",
                        url: article.url,
                        selector: ".story-list__text a[href]",
                        matchedElements: parsed.selectorMatchCount,
                        parsedTitle: article.title || undefined,
                        rawDateText: article.rawDate.slice(0, 300),
                      },
                    },
                  ),
                );
                continue;
              }
              if (article.date < window.start || article.date > window.end)
                continue;
              windowItems.push(
                evidenceItem(
                  article,
                  keyword,
                  topicIds,
                  browserAttempted ? "browser_search" : "station_search",
                  keyword,
                  url.href,
                ),
              );
            }
            const reason =
              parsed.needsContinuation && !browserExhausted
                ? `瀏覽器載入後仍無法確認完整結果。${browserFailure ? ` ${browserFailure}` : " 搜尋清單仍有續載結果。"}`
                : !parsed.articles.length && !parsed.empty
                  ? "站內搜尋回應沒有可辨識的結果清單。"
                  : followUps.length
                    ? "站內搜尋結果缺少標題或刊登日期。"
                    : undefined;
            if (reason) {
              pending.push({
                keyword,
                topicIds,
                reason,
              });
            }
            save(
              keywordEvidence(
                keyword,
                topicIds,
                browserAttempted ? "browser_search" : "station_search",
                url.href,
                windowItems,
                followUps,
                reason,
                searchDiagnostic,
              ),
            );
          } catch (error) {
            const errorMessage = (
              error instanceof Error ? error.message : String(error)
            )
              .split("\n", 1)[0]
              ?.slice(0, 300);
            const refreshed = await refreshRobots(sendRequest, userAgent);
            if (!refreshed.text) {
              save(
                keywordEvidence(
                  keyword,
                  topicIds,
                  "station_search",
                  url.href,
                  [],
                  [
                    followUp(
                      `站內搜尋失敗，重新讀取 robots.txt 失敗：${refreshed.error}`,
                      keyword,
                      {
                        diagnostic: {
                          stage: "station_search",
                          url: url.href,
                          errorMessage,
                        },
                      },
                    ),
                  ],
                  "robots.txt 狀態無法重新確認。",
                  { stage: "station_search", url: url.href, errorMessage },
                ),
              );
              return { status: "partial", stopReason: "coverage_unverified" };
            }
            robots = refreshed.text;
            if (!robotsAllows(robots, url, userAgent)) {
              if (allKeywords.length > 1) {
                save({
                  items: [],
                  followUps: [
                    followUp(
                      `站內搜尋失敗且重新讀取的 robots.txt 禁止路徑；可能影響全部 ${allKeywords.length} 個關鍵字，已停止等待使用者決定。`,
                      keyword,
                      {
                        diagnostic: {
                          stage: "station_search",
                          url: url.href,
                          errorMessage,
                        },
                      },
                    ),
                  ],
                });
                return { status: "partial", stopReason: "coverage_unverified" };
              }
              pending.push({
                keyword,
                topicIds,
                reason: `站內搜尋失敗且 robots.txt 禁止路徑：${error instanceof Error ? error.message : String(error)}`,
              });
              save(
                keywordEvidence(
                  keyword,
                  topicIds,
                  "station_search",
                  url.href,
                  [],
                  [],
                  "robots.txt 禁止該路徑。",
                ),
              );
              continue;
            }
            failures.push(keyword);
            pending.push({
              keyword,
              topicIds,
              reason: `站內搜尋失敗：${error instanceof Error ? error.message : String(error)}`,
            });
            save(
              keywordEvidence(
                keyword,
                topicIds,
                "station_search",
                url.href,
                [],
                [],
                `站內搜尋失敗：${error instanceof Error ? error.message : String(error)}`,
                { stage: "station_search", url: url.href, errorMessage },
              ),
            );
            if (failures.length > 1) {
              save(
                keywordEvidence(
                  keyword,
                  topicIds,
                  "not_run",
                  queryForBulkFallback(allKeywords.length),
                  [],
                  [
                    followUp(
                      "多個關鍵字的站內搜尋均受阻，可能需要大量 site: 補查；已停止並等待使用者決定。",
                      keyword,
                    ),
                  ],
                  "停止自動批次補查，等待使用者決定。",
                ),
              );
              return { status: "partial", stopReason: "coverage_unverified" };
            }
          }
        }

        if (pending.length > 1) {
          save(
            keywordEvidence(
              "全部關鍵字",
              [],
              "not_run",
              queryForBulkFallback(pending.length),
              [],
              [
                followUp(
                  `${pending.length} 個關鍵字需要補查，將形成大量 site: 查詢；已停止並等待使用者決定。`,
                  "全部關鍵字",
                ),
              ],
              "停止自動批次補查，等待使用者決定。",
            ),
          );
          return { status: "partial", stopReason: "coverage_unverified" };
        }

        for (const entry of pending) {
          progress?.(`準備補查關鍵字「${entry.keyword}」。`);
          const query = `site:${UDN_HOST} ${entry.keyword}`;
          try {
            robots = await readRobots(
              "https://udn.com",
              sendRequest,
              userAgent,
            );
          } catch (error) {
            save({
              items: [],
              followUps: [
                followUp(
                  `補查前重新讀取 robots.txt 失敗：${error instanceof Error ? error.message : String(error)}`,
                  entry.keyword,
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
                  followUp(
                    `${entry.reason} 尚未設定網路搜尋供應者，無法執行「${query}」。`,
                    entry.keyword,
                  ),
                ],
                entry.reason,
              ),
            );
            continue;
          }
          try {
            const candidates = await siteSearch.search(query);
            const items: SearchItem[] = [];
            const followUps: FollowUp[] = [];
            const seenCandidateUrls = new Set<string>();
            for (const candidate of candidates) {
              if (seenCandidateUrls.has(candidate.url)) continue;
              seenCandidateUrls.add(candidate.url);
              const confirmed = await articleFromSiteSearch(
                candidate,
                sendRequest,
                userAgent,
                robots,
                window,
                entry.keyword,
                entry.topicIds,
                query,
                entry.reason,
              );
              if (confirmed.item) items.push(confirmed.item);
              if (confirmed.issue) followUps.push(confirmed.issue);
            }
            if (!candidates.length) {
              followUps.push(
                followUp("site: 查詢沒有可核實的原文線索。", entry.keyword),
              );
            }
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
            let robotsDetail = "";
            try {
              robots = await readRobots(
                "https://udn.com",
                sendRequest,
                userAgent,
              );
            } catch (robotsError) {
              robotsDetail = ` 重新讀取 robots.txt 失敗：${robotsError instanceof Error ? robotsError.message : String(robotsError)}`;
            }
            save(
              keywordEvidence(
                entry.keyword,
                entry.topicIds,
                "site_search",
                query,
                [],
                [
                  followUp(
                    `site: 補查失敗：${error instanceof Error ? error.message : String(error)}。已重新檢查 UDN robots.txt。${robotsDetail}`,
                    entry.keyword,
                  ),
                ],
                entry.reason,
              ),
            );
          }
        }
        const hasFollowUps = evidence.some(
          (entry) => entry.followUps.length > 0,
        );
        return {
          status: hasFollowUps ? "partial" : "complete",
          stopReason: hasFollowUps ? "coverage_unverified" : "end_of_listing",
        };
      } finally {
        await browserSession?.close();
      }
    },
  };
}

function queryForBulkFallback(keywordCount: number): string {
  return `site:${UDN_HOST} {keyword}（可能需要補查 ${keywordCount} 個關鍵字）`;
}

export function createUdnSource(options: UdnOptions = {}): SourceDefinition {
  return {
    id: "udn-news",
    publisher: { kind: "media", name: "聯合新聞網" },
    section: "站內搜尋",
    createTool: () => createUdnSearchTool(options),
  };
}
