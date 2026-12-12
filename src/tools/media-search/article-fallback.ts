import {
  isDate,
  type FollowUp,
  type SearchItem,
  type SearchWindow,
} from "../../search.ts";
import { waitBeforeRequest } from "../request-delay.ts";
import { readRobots, robotsAllows, robotsAllowsInScope } from "../robots.ts";
import type { SiteSearchTool } from "../site-search.ts";
import {
  mediaErrorMessage,
  pacedFetch,
  readMediaPage,
} from "./media-request.ts";

export interface ArticleVerifier {
  articleScope: URL;
  userAgent: string;
  request: typeof fetch;
  timeoutMs?: number;
  identity(url: URL): string | null;
  parse(
    html: string,
    url: URL,
  ): { title: string; date: string | null; rawDate: string };
}

interface VerifiedArticle {
  title: string;
  url: string;
  date: string;
  rawDate: string;
}

type VerificationIssue = Pick<FollowUp, "detail" | "item" | "diagnostic">;

export function hasStationOutage(reachability: readonly boolean[]): boolean {
  // A host can go down after earlier keywords succeed. Three consecutive
  // unavailable queries are enough to defer a potentially large fallback.
  return (
    reachability.length > 1 &&
    (reachability.every((available) => !available) ||
      reachability.some(
        (available, index) =>
          !available &&
          reachability[index - 1] === false &&
          reachability[index - 2] === false,
      ))
  );
}

type ArticleFallbackResult =
  | { kind: "no_pending" | "batch_blocked" | "verifier_missing" }
  | {
      kind: "keyword";
      query: string;
      attempted: boolean;
      onlyOutsideWindow: boolean;
      articles: VerifiedArticle[];
      verifiedIdentities: ReadonlySet<string>;
      issues: VerificationIssue[];
    };

type KeywordFallback = Extract<ArticleFallbackResult, { kind: "keyword" }>;

type ListingEvidence =
  | { confirmedIdentities?: ReadonlySet<string> }
  | { items: readonly SearchItem[]; keepMatchingDates?: boolean };

export function reconcileArticleFallback(
  fallback: KeywordFallback,
  {
    keyword,
    identity,
    listing,
    articleIssues = [],
    clearOutsideWindowIssue = false,
  }: {
    keyword: string;
    identity: (url: string) => string | null;
    listing: ListingEvidence;
    articleIssues?: Iterable<readonly [string | null | undefined, FollowUp]>;
    clearOutsideWindowIssue?: boolean;
  },
) {
  const retained: SearchItem[] = [];
  let confirmed: ReadonlySet<string | null> | undefined;
  if ("items" in listing) {
    const dates = listing.keepMatchingDates
      ? new Map(fallback.articles.map(({ url, date }) => [identity(url), date]))
      : undefined;
    for (const item of listing.items) {
      const key = identity(item.url);
      if (
        key === null ||
        !fallback.verifiedIdentities.has(key) ||
        dates?.get(key) === item.publicationDate
      ) {
        retained.push(item);
      }
    }
    if (dates) confirmed = new Set(retained.map(({ url }) => identity(url)));
  } else {
    confirmed = listing.confirmedIdentities;
  }
  const articles = confirmed
    ? fallback.articles.filter(({ url }) => !confirmed.has(identity(url)))
    : fallback.articles;

  const unresolved: FollowUp[] = [];
  let hadArticleIssues = false;
  for (const [key, issue] of articleIssues) {
    hadArticleIssues = true;
    if (key == null || !fallback.verifiedIdentities.has(key)) {
      unresolved.push(issue);
    }
  }
  // Some sources treat a confirmed original outside the window as resolving
  // a known listing issue. It does not establish coverage for other queries.
  const issues =
    clearOutsideWindowIssue &&
    fallback.onlyOutsideWindow &&
    hadArticleIssues &&
    !unresolved.length
      ? []
      : fallback.issues;
  const followUps: FollowUp[] = issues.map(({ detail, ...issue }) => ({
    reason: "coverage_unverified",
    detail: `搜尋關鍵字「${keyword}」：${detail}`,
    ...issue,
  }));
  followUps.push(...unresolved);
  return {
    articles,
    retained,
    followUps,
    collectionMethod: fallback.attempted
      ? ("site_search" as const)
      : ("not_run" as const),
  };
}

function candidateUrl(href: string, scope: URL): URL | null {
  if (!href.trim() || href.trim().startsWith("#")) return null;
  try {
    const url = new URL(href, scope);
    if (url.protocol === "http:" && !url.port && scope.protocol === "https:") {
      url.protocol = "https:";
    }
    if (
      url.protocol !== scope.protocol ||
      url.origin !== scope.origin ||
      !url.pathname.startsWith(scope.pathname) ||
      url.username ||
      url.password
    )
      return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export async function verifySiteSearchArticles({
  keywords,
  window,
  verifier,
  siteSearch,
  wait,
  random,
}: {
  keywords: readonly string[];
  window: SearchWindow;
  verifier?: ArticleVerifier;
  siteSearch?: SiteSearchTool;
  wait?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}): Promise<ArticleFallbackResult> {
  if (keywords.length > 1) return { kind: "batch_blocked" };
  const [keyword] = keywords;
  if (keyword === undefined) return { kind: "no_pending" };
  if (!verifier) return { kind: "verifier_missing" };

  const { articleScope, userAgent, request, timeoutMs } = verifier;
  const query = `site:${articleScope.hostname} ${keyword}`;
  const articles: VerifiedArticle[] = [];
  const verifiedIdentities = new Set<string>();
  const issues: VerificationIssue[] = [];
  const result = {
    kind: "keyword" as const,
    query,
    attempted: false,
    onlyOutsideWindow: false,
    articles,
    verifiedIdentities,
    issues,
  };
  const sendRequest = pacedFetch(request, wait, random);
  const readRules = () =>
    readRobots(articleScope.origin, sendRequest, userAgent, timeoutMs);
  const robotsUrl = new URL("/robots.txt", articleScope).href;

  let robots: string | undefined;
  try {
    robots = await readRules();
  } catch (error) {
    const errorMessage = mediaErrorMessage(error);
    issues.push({
      detail: `補查前重新讀取 robots.txt 失敗：${errorMessage}`,
      diagnostic: { stage: "robots", url: robotsUrl, errorMessage },
    });
    return result;
  }
  if (!robotsAllowsInScope(robots, articleScope, userAgent)) {
    issues.push({
      detail: "robots.txt 不允許讀取補查範圍的原文頁。",
      diagnostic: { stage: "robots", url: robotsUrl },
    });
    return result;
  }
  if (!siteSearch) {
    issues.push({ detail: `尚未設定網路搜尋供應者，無法執行「${query}」。` });
    return result;
  }

  const refreshRules = async (url?: URL): Promise<string> => {
    try {
      robots = await readRules();
      if (url && !robotsAllows(robots, url, userAgent)) {
        return "重新讀取的 robots.txt 禁止該路徑。";
      }
      return "已重新讀取 robots.txt。";
    } catch (error) {
      robots = undefined;
      return `重新讀取 robots.txt 失敗：${mediaErrorMessage(error)}`;
    }
  };

  let candidates: Awaited<ReturnType<SiteSearchTool["search"]>>;
  try {
    await waitBeforeRequest(wait, random);
    result.attempted = true;
    candidates = await siteSearch.search(query);
  } catch (error) {
    const errorMessage = mediaErrorMessage(error);
    const sourceName =
      articleScope.hostname === "udn.com" ? "UDN" : articleScope.hostname;
    issues.push({
      detail: `site: 補查失敗：${errorMessage}。已重新檢查 ${sourceName} robots.txt。${await refreshRules()}`,
      diagnostic: { stage: "site_search", errorMessage },
    });
    return result;
  }

  const seen = new Set<string>();
  const blocked = new Map<string, VerificationIssue>();
  for (const candidate of candidates) {
    if (robots === undefined) break;
    const url = candidateUrl(candidate.url, articleScope);
    if (!url) continue;
    const identity = verifier.identity(url);
    if (!identity || seen.has(identity)) continue;
    const item = {
      title: candidate.title.trim() || null,
      url: url.href,
      publicationDateText: "",
    };
    if (!robotsAllows(robots, url, userAgent)) {
      if (!blocked.has(identity))
        blocked.set(identity, {
          detail: "robots.txt 不允許讀取 site: 命中的原文頁。",
          item,
        });
      continue;
    }
    seen.add(identity);
    blocked.delete(identity);

    try {
      const { response, text, diagnostic } = await readMediaPage(
        sendRequest,
        url,
        userAgent,
        "article_fetch",
        undefined,
        timeoutMs,
      );
      if (!response.ok) {
        const detail = `讀取 site: 命中的原文回傳 HTTP ${response.status}。 ${await refreshRules(url)}`;
        issues.push({
          detail,
          item,
          diagnostic: { ...diagnostic, errorMessage: detail },
        });
        continue;
      }
      if (response.redirected || (response.url && response.url !== url.href)) {
        issues.push({
          detail: "原文回應網址與要求查證的網址不符。",
          item,
          diagnostic,
        });
        continue;
      }
      const { title: originalTitle, date, rawDate } = verifier.parse(text, url);
      const title = originalTitle.trim() || item.title;
      const validDate = date !== null && isDate(date) ? date : null;
      if (!validDate || !title) {
        const detail = !validDate
          ? "原文沒有可確認的刊登日期。"
          : "原文沒有可確認的標題。";
        issues.push({
          detail: `${detail}${await refreshRules(url)}`,
          item: {
            title: title || null,
            url: url.href,
            publicationDateText: rawDate,
            rawDateText: rawDate,
          },
          diagnostic: {
            ...diagnostic,
            parsedTitle: title || undefined,
            rawDateText: rawDate,
          },
        });
        continue;
      }
      verifiedIdentities.add(identity);
      if (validDate >= window.start && validDate <= window.end) {
        articles.push({ title, url: url.href, date: validDate, rawDate });
      }
    } catch (error) {
      const errorMessage = `讀取 site: 命中的原文失敗：${mediaErrorMessage(error)}；${await refreshRules(url)}`;
      issues.push({
        detail: errorMessage,
        item,
        diagnostic: { stage: "article_fetch", url: url.href, errorMessage },
      });
    }
  }
  issues.push(...blocked.values());
  if (!articles.length && !issues.length) {
    result.onlyOutsideWindow = verifiedIdentities.size > 0;
    issues.push({ detail: "site: 查詢沒有可核實的時間窗內原文。" });
  }
  return result;
}
