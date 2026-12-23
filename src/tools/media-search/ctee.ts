import { articleDescription } from "../article-description.ts";
import { keywordPageProgress } from "./keyword-progress.ts";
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
} from "../../search.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import type { SearchEvidence, SourceDefinition } from "../search-tool.ts";
import type { SiteSearchTool } from "../site-search.ts";
import {
  cteeArticleId as articleIdentity,
  cteeOrigin as origin,
} from "./article-identities.ts";
import {
  reconcileArticleFallback,
  verifySiteSearchArticles,
} from "./article-fallback.ts";
import {
  mediaErrorMessage,
  pacedFetch,
  readMediaPage,
} from "./media-request.ts";

const articleScope = new URL("/news/", origin);
const searchRoot = new URL("/search/", origin);
const robotsUrl = new URL("/robots.txt", origin).href;
const userAgent = "financial-tax-news/1.0";
const dateInTaipei = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
});
const maxPages = 20;
const automatedAccessBlocked = "工商時報明確封鎖自動化存取。";

interface CteeOptions {
  request?: typeof fetch;
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  siteSearch?: SiteSearchTool;
  fallbackKeywords?: readonly string[];
  topics?: readonly MediaSearchTopic[];
}

type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type KeywordSearch = NonNullable<
  Extract<SearchEvidence, { search?: unknown }>["search"]
>;

function publicationDate(raw: string): string | null {
  const [date] = raw.split(/[ T]/, 1);
  if (!date || !isDate(date)) return null;
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return date;
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? dateInTaipei.format(timestamp) : null;
}

function publicationText(published: ReturnType<ReturnType<typeof load>>) {
  return (
    published.attr("content") ??
    published.attr("datetime") ??
    published.text()
  ).trim();
}

function parseOriginal(html: string, url: URL) {
  const $ = load(html);
  const published = $('[itemprop="datePublished"]').first();
  const rawDate = (
    $('meta[property="article:published_time"]').attr("content") ??
    publicationText(published)
  ).trim();
  const title = (
    $("h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content") ||
    ""
  ).trim();
  const canonical = $('link[rel="canonical"]').attr("href");
  const canonicalUrl = canonical ? URL.parse(canonical, url) : url;
  const matches =
    canonicalUrl && articleIdentity(canonicalUrl) === articleIdentity(url);
  return {
    title,
    rawDate,
    date: title && matches ? publicationDate(rawDate) : null,
  };
}

function parseListing(html: string, url: URL) {
  const $ = load(html);
  const main = $("main").first();
  const results = main
    .find('[aria-label="搜尋結果"], #search-results, .search-results')
    .first();
  const rows = results.find("article");
  let unrecognizedRows = 0;
  const articles = rows.toArray().flatMap((element) => {
    const row = $(element);
    const heading = row.find("h2 a[href], h3 a[href]").first();
    const articleLinks = row.find("a[href]").filter((_, element) => {
      const href = $(element).attr("href");
      const link = href ? URL.parse(href, url) : null;
      return Boolean(link && articleIdentity(link));
    });
    const candidate = heading.length ? heading : articleLinks.first();
    const href = candidate.attr("href");
    const articleUrl = href ? URL.parse(href, url) : null;
    const identity = articleUrl && articleIdentity(articleUrl);
    if (!identity || !articleUrl) {
      if (!articleUrl || articleUrl.hostname === articleScope.hostname)
        unrecognizedRows++;
      return [];
    }
    articleUrl.hash = "";
    return [
      {
        identity,
        url: articleUrl.href,
        title: (candidate.text().trim() || row.find("h2, h3").first().text())
          .replace(/\s+/g, " ")
          .trim(),
        rawDate: publicationText(
          row.find('[itemprop="datePublished"]').first(),
        ),
      },
    ];
  });
  const continuation = $('[rel~="next"]').first();
  const href = continuation.attr("href");
  const next = href ? URL.parse(href, url) : null;
  if (next) next.hash = "";
  const empty =
    main.find("article").length === 0 &&
    /^(?:查無(?:相關)?(?:搜尋)?結果|找不到(?:相關)?(?:搜尋)?結果)[。！!]?$/u.test(
      main.text().trim(),
    );
  const interactive = main
    .find("button, [role='button']")
    .toArray()
    .some(
      (element) =>
        /載入更多|顯示更多|看更多/.test($(element).text()) &&
        $(element).attr("disabled") === undefined &&
        $(element).attr("aria-disabled") !== "true",
    );
  return {
    articles,
    rowCount: rows.length,
    unrecognizedRows,
    next:
      next?.origin === origin &&
      next.pathname === url.pathname &&
      !next.username &&
      !next.password
        ? next
        : null,
    end:
      !interactive &&
      ((empty && !continuation.length) ||
        (articles.length > 0 && continuation.attr("aria-disabled") === "true")),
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
    diagnostic,
  };
}

export function createCteeSource({
  request = fetch,
  random,
  wait,
  siteSearch,
  fallbackKeywords,
  topics = mediaSearchTopics,
}: CteeOptions = {}): SourceDefinition {
  return {
    id: "ctee-news",
    createArticleLeadReader: () => articleDescription(origin, request),
    publisher: { kind: "media", name: "工商時報" },
    section: "站內搜尋",
    createTool: (selectedTopics = topics) => ({
      target: { name: "工商時報「站內搜尋」", url: searchRoot.href },
      async search(window, record, progress) {
        const sendRequest = pacedFetch(request, wait, random);
        const readRules = () => readRobots(origin, sendRequest, userAgent);
        const keywords = uniqueMediaKeywords(selectedTopics);
        const pending: (Keyword & {
          reason: string;
          confirmedListingIds: ReadonlySet<string>;
          unverifiedListingArticles: Map<string, FollowUp>;
          coverageUnverified: boolean;
        })[] = [];
        let robots: string | undefined;
        let rulesError: string | undefined;
        let networkBlocked = false;
        const refreshRules = async () => {
          try {
            robots = await readRules();
            rulesError = undefined;
          } catch (error) {
            robots = undefined;
            rulesError = `無法讀取 robots.txt：${mediaErrorMessage(error)}`;
          }
        };

        if (keywords.length) await refreshRules();
        for (const [index, entry] of keywords.entries()) {
          const { keyword } = entry;
          const url = new URL(
            `${searchRoot.href}${encodeURIComponent(keyword)}`,
          );
          const pageProgress = keywordPageProgress(
            progress,
            keyword,
            index,
            keywords.length,
          );
          const items: SearchItem[] = [];
          const confirmedListingIds = new Set<string>();
          const unverifiedListingArticles = new Map<string, FollowUp>();
          const visited = new Set<string>();
          let collectionMethod: KeywordSearch["collectionMethod"] = "not_run";
          let diagnostic: SearchDiagnostic = {
            stage: "robots",
            url: robotsUrl,
          };
          let reason: string | undefined;
          let unrecognizedRows = 0;
          let current: URL | null = url;
          while (current) {
            if (networkBlocked) {
              reason = automatedAccessBlocked;
              diagnostic = { stage: "station_search", url: current.href };
              break;
            }
            if (
              robots === undefined ||
              !robotsAllows(robots, current, userAgent)
            ) {
              reason = rulesError ?? "robots.txt 禁止站內搜尋路徑。";
              diagnostic = { stage: "robots", url: current.href };
              break;
            }
            if (visited.size >= maxPages || visited.has(current.href)) {
              reason = "站內搜尋已達頁數上限或回到已讀頁面。";
              await refreshRules();
              break;
            }
            visited.add(current.href);
            const pageNumber = visited.size;
            pageProgress(pageNumber);
            collectionMethod = "station_search";
            diagnostic = { stage: "station_search", url: current.href };
            try {
              const page = await readMediaPage(
                sendRequest,
                current,
                userAgent,
                "station_search",
              );
              diagnostic = page.diagnostic;
              if (
                page.response.status === 403 &&
                page.text.includes("工商時報已停止您訪問本網站") &&
                page.text.includes("未經認證之機器人")
              ) {
                networkBlocked = true;
                reason = `站內搜尋回傳 HTTP 403。${automatedAccessBlocked}`;
              } else if (!page.response.ok) {
                reason = `站內搜尋回傳 HTTP ${page.response.status}。`;
              } else if (
                page.response.redirected ||
                (page.response.url && page.response.url !== current.href)
              ) {
                reason = "站內搜尋回應網址不符。";
              } else {
                const listing = parseListing(page.text, current);
                pageProgress(pageNumber, listing.rowCount);
                unrecognizedRows += listing.unrecognizedRows;
                diagnostic.matchedElements = listing.articles.length;
                for (const article of listing.articles) {
                  const { identity, title, url: articleUrl, rawDate } = article;
                  if (confirmedListingIds.has(identity)) continue;
                  const date = publicationDate(rawDate);
                  if (!title || !date) {
                    unverifiedListingArticles.set(identity, {
                      ...followUp(
                        keyword,
                        "站內結果缺少可確認的標題或刊登日期。",
                        diagnostic,
                      ),
                      item: {
                        title: title || null,
                        url: articleUrl,
                        publicationDateText: rawDate,
                      },
                    });
                    continue;
                  }
                  confirmedListingIds.add(identity);
                  unverifiedListingArticles.delete(identity);
                  if (date >= window.start && date <= window.end) {
                    items.push({
                      title,
                      url: articleUrl,
                      publicationDate: date,
                      keywordMatches: [
                        { ...entry, collectionMethod, query: url.href },
                      ],
                      dateBasis: {
                        field: "工商時報搜尋結果／刊登日期",
                        raw: rawDate,
                        sourceUrl: current.href,
                      },
                    });
                  }
                }
                if (listing.end) break;
                if (listing.next) {
                  current = listing.next;
                  continue;
                }
                reason = "無法確認站內搜尋結果清單或續載是否完成。";
              }
            } catch (error) {
              reason = `讀取站內搜尋失敗：${mediaErrorMessage(error)}`;
            }
            await refreshRules();
            if (rulesError) reason += `重新檢查時${rulesError}`;
            else if (
              robots !== undefined &&
              !robotsAllows(robots, current, userAgent)
            ) {
              reason += "重新讀取的 robots.txt 禁止該路徑。";
            }
            break;
          }
          if (!reason && unrecognizedRows) {
            reason = `有 ${unrecognizedRows} 筆站內結果無法辨識原文網址。`;
            if (index + 1 < keywords.length) await refreshRules();
          }
          if (
            !reason &&
            unverifiedListingArticles.size &&
            index + 1 < keywords.length
          )
            await refreshRules();
          const fallbackReason =
            reason ??
            (unverifiedListingArticles.size
              ? "站內結果缺少可確認的標題或刊登日期。"
              : undefined);
          if (fallbackReason) {
            pending.push({
              ...entry,
              reason: fallbackReason,
              confirmedListingIds,
              unverifiedListingArticles,
              coverageUnverified: Boolean(reason),
            });
          }
          record({
            items,
            followUps: reason ? [followUp(keyword, reason, diagnostic)] : [],
            search: {
              ...entry,
              collectionMethod,
              query: url.href,
              reason: fallbackReason,
              diagnostic,
            },
          });
        }

        const approvedKeywords = new Set(fallbackKeywords);
        const selected = networkBlocked
          ? []
          : pending.length <= 1 && !fallbackKeywords
            ? pending
            : pending.filter(({ keyword }) => approvedKeywords.has(keyword));
        const deferred = pending.filter((entry) => !selected.includes(entry));
        let partial = pending.some(
          ({ coverageUnverified }) => coverageUnverified,
        );
        for (const {
          keyword,
          topicIds,
          reason,
          confirmedListingIds,
          unverifiedListingArticles,
        } of selected) {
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
              parse: parseOriginal,
            },
          });
          if (fallback.kind !== "keyword") continue;
          const { query } = fallback;
          const match = {
            keyword,
            topicIds,
            collectionMethod: "site_search" as const,
            query,
            reason,
          };
          const { articles, followUps, collectionMethod } =
            reconcileArticleFallback(fallback, {
              keyword,
              identity: (url) => articleIdentity(new URL(url)),
              listing: { confirmedIdentities: confirmedListingIds },
              articleIssues: unverifiedListingArticles,
            });
          const items: SearchItem[] = articles.map(
            ({ title, url, date, rawDate }) => ({
              title,
              url,
              publicationDate: date,
              keywordMatches: [match],
              dateBasis: {
                field: "工商時報原文／刊登日期",
                raw: rawDate,
                sourceUrl: url,
              },
            }),
          );
          partial ||= followUps.length > 0;
          record({
            items,
            followUps,
            search: {
              ...match,
              collectionMethod,
            },
          });
        }
        if (deferred.length) {
          partial = true;
          record({
            items: [],
            followUps: [
              ...deferred.flatMap(({ unverifiedListingArticles }) => [
                ...unverifiedListingArticles.values(),
              ]),
              followUp(
                "全部關鍵字",
                networkBlocked
                  ? `${automatedAccessBlocked}${deferred.length} 個關鍵字待補查，原文驗證已停止。`
                  : `${deferred.length} 個關鍵字需要補查；大量 site: 補查前須由使用者決定。`,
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
