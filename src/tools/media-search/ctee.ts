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
import { verifySiteSearchArticles } from "./article-fallback.ts";
import { pacedFetch, readMediaPage } from "./media-request.ts";

const origin = "https://www.ctee.com.tw";
const articleScope = new URL("/news/", origin);
const searchRoot = new URL("/search/", origin);
const robotsUrl = new URL("/robots.txt", origin).href;
const userAgent = "financial-tax-news/1.0";
const dateInTaipei = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
});
const maxPages = 20;

interface CteeOptions {
  request?: typeof fetch;
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  siteSearch?: SiteSearchTool;
  topics?: readonly MediaSearchTopic[];
}

type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type KeywordSearch = NonNullable<
  Extract<SearchEvidence, { search?: unknown }>["search"]
>;

function articleIdentity(url: URL): string | null {
  if (url.origin !== origin || url.username || url.password) return null;
  return /^\/news\/(\d{14}-\d+)\/?$/.exec(url.pathname)?.[1] ?? null;
}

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
  const articles = main
    .find("article")
    .toArray()
    .flatMap((element) => {
      const row = $(element);
      const anchor = row.find("h2 a[href], h3 a[href]").first();
      const href = anchor.attr("href");
      const articleUrl = href ? URL.parse(href, url) : null;
      const identity = articleUrl && articleIdentity(articleUrl);
      if (!identity || !articleUrl) return [];
      articleUrl.hash = "";
      return [
        {
          identity,
          url: articleUrl.href,
          title: anchor.text().replace(/\s+/g, " ").trim(),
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

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .split("\n", 1)[0]!
    .slice(0, 300);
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
  topics = mediaSearchTopics,
}: CteeOptions = {}): SourceDefinition {
  return {
    id: "ctee-news",
    publisher: { kind: "media", name: "工商時報" },
    section: "站內搜尋",
    createTool: () => ({
      target: { name: "工商時報「站內搜尋」", url: searchRoot.href },
      async search(window, record, progress) {
        const sendRequest = pacedFetch(request, wait, random);
        const readRules = () => readRobots(origin, sendRequest, userAgent);
        const keywords = uniqueMediaKeywords(topics);
        const pending: (Keyword & {
          reason: string;
          known: ReadonlySet<string>;
          missing: Map<string, FollowUp>;
          coverageUnverified: boolean;
        })[] = [];
        let robots: string | undefined;
        let rulesError: string | undefined;
        let consecutiveDenials = 0;
        const refreshRules = async () => {
          try {
            robots = await readRules();
            rulesError = undefined;
          } catch (error) {
            robots = undefined;
            rulesError = `無法讀取 robots.txt：${message(error)}`;
          }
        };

        if (keywords.length) await refreshRules();
        for (const [index, entry] of keywords.entries()) {
          const { keyword } = entry;
          const url = new URL(
            `${searchRoot.href}${encodeURIComponent(keyword)}`,
          );
          progress?.(`關鍵字 ${index + 1}/${keywords.length}「${keyword}」。`);
          const items: SearchItem[] = [];
          const known = new Set<string>();
          const missing = new Map<string, FollowUp>();
          const visited = new Set<string>();
          let collectionMethod: KeywordSearch["collectionMethod"] = "not_run";
          let diagnostic: SearchDiagnostic = {
            stage: "robots",
            url: robotsUrl,
          };
          let reason: string | undefined;
          let current: URL | null = url;
          while (current) {
            if (consecutiveDenials >= 2) {
              reason = "站內搜尋連續回傳 HTTP 403，停止後續站內請求。";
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
              break;
            }
            visited.add(current.href);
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
              consecutiveDenials =
                page.response.status === 403 ? consecutiveDenials + 1 : 0;
              if (!page.response.ok) {
                reason = `站內搜尋回傳 HTTP ${page.response.status}。`;
              } else if (
                page.response.redirected ||
                (page.response.url && page.response.url !== current.href)
              ) {
                reason = "站內搜尋回應網址不符。";
              } else {
                const listing = parseListing(page.text, current);
                diagnostic.matchedElements = listing.articles.length;
                for (const article of listing.articles) {
                  const { identity, title, url: articleUrl, rawDate } = article;
                  if (known.has(identity)) continue;
                  const date = publicationDate(rawDate);
                  if (!title || !date) {
                    missing.set(identity, {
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
                  known.add(identity);
                  missing.delete(identity);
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
              reason = `讀取站內搜尋失敗：${message(error)}`;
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
          if (!reason && missing.size) await refreshRules();
          const fallbackReason =
            reason ??
            (missing.size ? "站內結果缺少可確認的標題或刊登日期。" : undefined);
          if (fallbackReason) {
            pending.push({
              ...entry,
              reason: fallbackReason,
              known,
              missing,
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

        const fallback = await verifySiteSearchArticles({
          keywords: pending.map(({ keyword }) => keyword),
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
        let partial = pending.some(
          ({ coverageUnverified }) => coverageUnverified,
        );
        if (fallback.kind === "keyword") {
          const { keyword, topicIds, reason, known, missing } = pending[0]!;
          const { query } = fallback;
          const match = {
            keyword,
            topicIds,
            collectionMethod: "site_search" as const,
            query,
            reason,
          };
          const items: SearchItem[] = fallback.articles
            .filter(({ url }) => !known.has(articleIdentity(new URL(url))!))
            .map(({ title, url, date, rawDate }) => ({
              title,
              url,
              publicationDate: date,
              keywordMatches: [match],
              dateBasis: {
                field: "工商時報原文／刊登日期",
                raw: rawDate,
                sourceUrl: url,
              },
            }));
          const followUps = fallback.issues.map(
            ({ detail, item, diagnostic }) => ({
              ...followUp(keyword, detail, diagnostic),
              item,
            }),
          );
          for (const [identity, issue] of missing) {
            if (!fallback.verifiedIdentities.has(identity))
              followUps.push({ ...issue, item: issue.item });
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
        } else if (fallback.kind === "batch_blocked") {
          partial = true;
          record({
            items: [],
            followUps: [
              ...pending.flatMap(({ missing }) => [...missing.values()]),
              followUp(
                "全部關鍵字",
                `${pending.length} 個關鍵字需要補查；大量 site: 補查前須由使用者決定。`,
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
