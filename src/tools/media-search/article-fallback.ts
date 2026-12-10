import {
  isDate,
  type FollowUp,
  type SearchDiagnostic,
  type SearchWindow,
} from "../../search.ts";
import { waitBeforeRequest } from "../request-delay.ts";
import { readRobots, robotsAllows, robotsAllowsInScope } from "../robots.ts";
import type { SiteSearchTool } from "../site-search.ts";

export interface ArticleVerifier {
  articleScope: URL;
  userAgent: string;
  request: typeof fetch;
  identity(url: URL): string | null;
  parse(html: string): { title: string; date: string | null; rawDate: string };
}

interface VerifiedArticle {
  title: string;
  url: string;
  date: string;
  rawDate: string;
}

type VerificationIssue = Pick<FollowUp, "detail" | "item" | "diagnostic">;

type ArticleFallbackResult =
  | { kind: "no_pending" | "batch_blocked" | "verifier_missing" }
  | {
      kind: "keyword";
      query: string;
      articles: VerifiedArticle[];
      verifiedIdentities: ReadonlySet<string>;
      issues: VerificationIssue[];
    };

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .split("\n", 1)[0]!
    .slice(0, 300);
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

  const { articleScope, userAgent, request } = verifier;
  const query = `site:${articleScope.hostname} ${keyword}`;
  const articles: VerifiedArticle[] = [];
  const verifiedIdentities = new Set<string>();
  const issues: VerificationIssue[] = [];
  const result = {
    kind: "keyword" as const,
    query,
    articles,
    verifiedIdentities,
    issues,
  };
  const pace = () => waitBeforeRequest(wait, random);
  const sendRequest: typeof fetch = async (input, init) => {
    await pace();
    return request(input, init);
  };
  const readRules = () =>
    readRobots(articleScope.origin, sendRequest, userAgent);
  const robotsUrl = new URL("/robots.txt", articleScope).href;

  let robots: string;
  try {
    robots = await readRules();
  } catch (error) {
    const errorMessage = errorText(error);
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
      return `重新讀取 robots.txt 失敗：${errorText(error)}`;
    }
  };

  let candidates: Awaited<ReturnType<SiteSearchTool["search"]>>;
  try {
    await pace();
    candidates = await siteSearch.search(query);
  } catch (error) {
    const errorMessage = errorText(error);
    issues.push({
      detail: `site: 補查失敗：${errorMessage}；${await refreshRules()}`,
      diagnostic: { stage: "site_search", errorMessage },
    });
    return result;
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const url = candidateUrl(candidate.url, articleScope);
    if (!url) continue;
    const identity = verifier.identity(url);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    if (!robotsAllows(robots, url, userAgent)) {
      issues.push({
        detail: "robots.txt 不允許讀取 site: 命中的原文頁。",
        item: {
          title: candidate.title || null,
          url: url.href,
          publicationDateText: "",
        },
      });
      continue;
    }

    try {
      const response = await sendRequest(url, {
        headers: { "User-Agent": userAgent },
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
      });
      const text = await response.text();
      const diagnostic: SearchDiagnostic = {
        stage: "article_fetch",
        url: url.href,
        httpStatus: response.status,
        contentType: response.headers.get("content-type"),
        responseBytes: new TextEncoder().encode(text).byteLength,
      };
      if (!response.ok) {
        const detail = `讀取 site: 命中的原文回傳 HTTP ${response.status}。 ${await refreshRules(url)}`;
        issues.push({
          detail,
          diagnostic: { ...diagnostic, errorMessage: detail },
        });
        continue;
      }
      if (response.redirected || (response.url && response.url !== url.href)) {
        issues.push({
          detail: "原文回應網址與要求查證的網址不符。",
          diagnostic,
        });
        continue;
      }
      const { title: originalTitle, date, rawDate } = verifier.parse(text);
      const title = originalTitle.trim() || candidate.title.trim();
      const validDate = date !== null && isDate(date) ? date : null;
      if (!validDate || !title) {
        issues.push({
          detail: !validDate
            ? "原文沒有可確認的刊登日期。"
            : "原文沒有可確認的標題。",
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
      const errorMessage = `讀取 site: 命中的原文失敗：${errorText(error)}；${await refreshRules(url)}`;
      issues.push({
        detail: errorMessage,
        diagnostic: { stage: "article_fetch", url: url.href, errorMessage },
      });
    }
  }
  if (!articles.length && !issues.length) {
    issues.push({ detail: "site: 查詢沒有可核實的時間窗內原文。" });
  }
  return result;
}
