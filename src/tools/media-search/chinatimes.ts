import { uniqueMediaKeywords } from "../../media-search-settings.ts";
import {
  isDate,
  type FollowUp,
  type SearchDiagnostic,
  type SearchItem,
  type SearchWindow,
} from "../../search.ts";
import type { SearchEvidence, SourceDefinition } from "../search-tool.ts";
import {
  mediaArticleUrl,
  mediaErrorMessage,
  pacedFetch,
} from "./media-request.ts";
import {
  apiObject,
  apiText,
  endpoint,
  maxOffset,
  pageSize,
  readFreeNewsPage,
  type PageDiagnostic,
} from "./free-news-api.ts";

const host = "www.chinatimes.com";
const articleOrigin = new URL(`https://${host}`);
const publisher = "中國時報";
const millisecondsPerDay = 86_400_000;
const taipeiDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
});
const otherPublishers =
  /^(?:中時新聞網|工商時報|旺報|中央社|中央通訊社|中時電子報)(?:$|[\s／/:：])/u;
const chinaTimesByline = /^中國時報(?:$|[\s／/:：])/u;

type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type RecordEvidence = (evidence: SearchEvidence) => void;

function taipeiMidnight(date: string) {
  return Date.parse(`${date}T00:00:00+08:00`);
}

export function validateChinaTimesWindow({ start, end }: SearchWindow) {
  const days =
    (taipeiMidnight(end) - taipeiMidnight(start)) / millisecondsPerDay + 1;
  if (days > 7) throw new Error("中國時報的搜尋時間窗最多七天（含起訖日）。");
}

function queryFor(keyword: string, window: SearchWindow) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    host,
    q: keyword,
    from: new Date(taipeiMidnight(window.start))
      .toISOString()
      .replace(".000Z", "Z"),
    to: new Date(taipeiMidnight(window.end) + millisecondsPerDay)
      .toISOString()
      .replace(".000Z", "Z"),
    sort: "date",
    size: String(pageSize),
    offset: "0",
    full_text: "true",
  }).toString();
  return url;
}

function historyIssue(
  window: SearchWindow,
  cutoff: number | undefined,
  observedOn: string | undefined,
) {
  let future = "";
  if (observedOn && window.end > observedOn) {
    const tomorrow = taipeiDate.format(
      taipeiMidnight(observedOn) + millisecondsPerDay,
    );
    const start = window.start > tomorrow ? window.start : tomorrow;
    const dates = start === window.end ? start : `${start} 至 ${window.end}`;
    future = `台北日期 ${dates} 尚未到來，API 索引無法涵蓋。`;
  }
  if (cutoff === undefined) {
    return `API 未提供可核對的歷史範圍。無法確認 ${window.start} 至 ${window.end} 的涵蓋狀態。${future}`;
  }
  if (cutoff <= taipeiMidnight(window.start)) return future || undefined;
  const lastAffected = taipeiDate.format(cutoff - 1);
  const end = lastAffected < window.end ? lastAffected : window.end;
  const affected = end === window.start ? end : `${window.start} 至 ${end}`;
  return `API 歷史範圍無法完整涵蓋台北日期 ${affected}。${future}`;
}

function sourceAttribution(row: Record<string, unknown>, evidence: string) {
  const site = apiText(row.sitename);
  const evidenceBylines = [
    apiText(row.author),
    evidence.match(/^\s*發布者[：:]\s*([^\n]+)/mu)?.[1]?.trim() ?? "",
  ];
  if (site !== "中時新聞網" && site !== "中時電子報")
    evidenceBylines.push(site);
  const chinaTimes = evidenceBylines.some((name) =>
    chinaTimesByline.test(name),
  );
  const other = evidenceBylines.some((name) => otherPublishers.test(name));
  if (chinaTimes && other) return "unknown";
  if (chinaTimes) return "confirmed";
  return other ? "other" : "unknown";
}

function publicationDate(raw: string, source: string, evidence: string) {
  if (
    !isDate(raw.slice(0, 10)) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      raw,
    )
  ) {
    return undefined;
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = taipeiDate.format(timestamp);
  if (source === "jsonld" || source === "meta") return { date };
  if (source === "extracted") {
    const marked = evidence.match(
      /(?:^|\n)\s*(?:刊登(?:日期|時間)?|發布(?:日期|時間))[：:]\s*(\d{4}[-/]\d{2}[-/]\d{2})(?!\d)/u,
    );
    if (marked?.[1]?.replaceAll("/", "-") === date)
      return { date, evidence: marked[0].trim() };
  }
  return undefined;
}

function checkArticle(
  row: Record<string, unknown>,
  url: string,
  keyword: Keyword,
  window: SearchWindow,
) {
  const original = URL.parse(apiText(row.url));
  const href = original ? mediaArticleUrl(original.href, articleOrigin) : null;
  if (original && !href) return {};
  const identity =
    href &&
    (/^\/(?:newspapers|realtimenews)\/\d{14}-\d+\/?$/.test(href.pathname)
      ? href.pathname.replace(/\/$/, "")
      : href.href);
  const title = apiText(row.title);
  const raw = apiText(row.published_at);
  const dateSource = apiText(row.date_source);
  const evidence = [apiText(row.description), apiText(row.text)].join("\n");
  const publication = publicationDate(raw, dateSource, evidence);
  const date = publication?.date;
  const attribution = sourceAttribution(row, evidence);
  if (
    attribution === "other" ||
    (date && (date < window.start || date > window.end))
  ) {
    return { identity, resolved: true };
  }
  if (href && title && date && attribution === "confirmed") {
    const item: SearchItem = {
      title,
      url: href.href,
      publicationDate: date,
      dateBasis: {
        field: `Free News API published_at（${dateSource}）`,
        raw,
        sourceUrl: url,
        ...(publication?.evidence && { evidence: publication.evidence }),
      },
      keywordMatches: [
        { ...keyword, collectionMethod: "api_search", query: url },
      ],
    };
    return { identity, item, resolved: true };
  }
  const reasons = [];
  if (!href || !title) reasons.push("缺少可辨識的原文網址或標題");
  if (attribution === "unknown") reasons.push("缺少中國時報發布者證據");
  if (!date)
    reasons.push(`無法確認刊登日期（date_source：${dateSource || "未提供"}）`);
  const issue: FollowUp = {
    reason: "coverage_unverified",
    detail: `「${keyword.keyword}」${reasons.join("、")}。`,
    item: {
      title: title || null,
      url: href?.href ?? null,
      publicationDateText: raw,
    },
  };
  return { identity, issue };
}

async function searchKeyword(
  request: typeof fetch,
  key: string,
  window: SearchWindow,
  keyword: Keyword,
  record: RecordEvidence,
) {
  const query = queryFor(keyword.keyword, window);
  const url = new URL(query);
  const seen = new Set<string>();
  const rawHits = new Set<string>();
  let repeatedHits = false;
  const resolved = new Set<string>();
  const pending = new Map<string, FollowUp>();
  const pages: PageDiagnostic[] = [];
  let offset = 0;
  let expectedTotal: number | undefined;
  let expectedSize: number | undefined;
  let expectedLowerBound: boolean | undefined;
  let cutoff: number | undefined;
  let observedOn: string | undefined;
  let failure: string | undefined;
  let blocked = false;

  while (offset <= maxOffset) {
    url.searchParams.set("offset", String(offset));
    const page: PageDiagnostic = {
      page: pages.length + 1,
      url: url.href,
      httpStatus: 0,
      contentType: null,
      responseBytes: 0,
      matchedElements: 0,
      overlap: 0,
    };
    pages.push(page);
    let body;
    try {
      body = await readFreeNewsPage(request, key, page, offset);
    } catch (error) {
      blocked = [401, 403, 429].includes(page.httpStatus);
      const message = error instanceof Error ? error.message : String(error);
      failure = `第 ${page.page} 頁查詢失敗：${mediaErrorMessage(message.replaceAll(key, "[redacted]"))}。`;
      break;
    }

    observedOn = taipeiDate.format(body.responseTime);
    if (body.historyDays !== undefined) {
      const earliest =
        body.responseTime - body.historyDays * millisecondsPerDay;
      cutoff = Math.max(cutoff ?? earliest, earliest);
    }
    page.reportedTotal = body.total;
    page.matchedElements = body.results.length;
    const items: SearchItem[] = [];
    for (const [index, row] of body.results.entries()) {
      const fields = apiObject(row);
      const hit = apiText(fields.url) || apiText(fields.id);
      if (hit) {
        repeatedHits ||= rawHits.has(hit);
        rawHits.add(hit);
      }
      const result = checkArticle(fields, page.url, keyword, window);
      const { identity } = result;
      if (identity) {
        if (seen.has(identity)) page.overlap++;
        seen.add(identity);
        if (resolved.has(identity)) continue;
        if (result.resolved) {
          resolved.add(identity);
          pending.delete(identity);
        }
      }
      if (result.item) items.push(result.item);
      if (result.issue)
        pending.set(identity ?? `${offset}:${index}`, result.issue);
    }
    if (items.length) record({ items, followUps: [] });

    expectedTotal ??= body.total;
    expectedSize ??= body.size;
    expectedLowerBound ??= body.lowerBound;
    const retrieved = offset + body.results.length;
    if (
      body.total !== expectedTotal ||
      body.size !== expectedSize ||
      body.lowerBound !== expectedLowerBound ||
      retrieved > body.total
    ) {
      failure = `第 ${page.page} 頁的 API 筆數或分頁資訊不一致。`;
      break;
    }
    if (!body.lowerBound && retrieved === body.total) break;
    if (body.results.length !== body.size || retrieved > maxOffset) {
      failure = `第 ${page.page} 頁後無法確認剩餘 API 結果的涵蓋範圍。`;
      break;
    }
    offset = retrieved;
  }

  if (repeatedHits && !failure)
    failure = "API 分頁重複回傳相同候選網址，無法確認涵蓋範圍。";
  const history = historyIssue(window, cutoff, observedOn);
  const reasons = [failure, history].filter(Boolean);
  const diagnostic: SearchDiagnostic = {
    stage: "api_search",
    url: url.href,
    httpStatus: pages.at(-1)?.httpStatus,
    pagination: { pages, stopReason: failure ?? "已讀完 API 回報的分頁" },
  };
  const followUps = [...pending.values()];
  if (failure)
    followUps.push({
      reason: "coverage_unverified",
      detail: `「${keyword.keyword}」${failure}`,
      diagnostic,
    });
  record({
    items: [],
    followUps,
    search: {
      ...keyword,
      collectionMethod: "api_search",
      query: query.href,
      reason:
        reasons.join(" ") || (pending.size ? "有候選文章待補查。" : undefined),
      diagnostic,
    },
  });
  return {
    partial: followUps.length > 0 || !!history,
    blocked,
    failure,
    history,
  };
}

export function createChinaTimesSource(): SourceDefinition {
  return {
    id: "chinatimes-news",
    publisher: { kind: "media", name: publisher },
    createTool: () => ({
      target: {
        name: "中國時報（涵蓋範圍為 Free News API 索引）",
        url: endpoint,
      },
      async search(window, record, progress) {
        const keywords = uniqueMediaKeywords();
        const key = process.env.FNA_KEY?.trim() ?? "";
        const request = pacedFetch(fetch);
        const historyIssues = new Map<string, number>();
        let unavailable = key ? undefined : "未設定 FNA_KEY。";
        let notRun = 0;
        let partial = false;
        for (const [index, keyword] of keywords.entries()) {
          if (unavailable) {
            notRun++;
            record({
              items: [],
              followUps: [],
              search: {
                ...keyword,
                collectionMethod: "not_run",
                query: "",
                reason: unavailable,
              },
            });
            continue;
          }
          progress?.(
            `關鍵字 ${index + 1}/${keywords.length}「${keyword.keyword}」。`,
          );
          const result = await searchKeyword(
            request,
            key,
            window,
            keyword,
            record,
          );
          partial ||= result.partial;
          if (result.history) {
            historyIssues.set(
              result.history,
              (historyIssues.get(result.history) ?? 0) + 1,
            );
          }
          if (result.blocked) unavailable = result.failure;
        }

        const followUps: FollowUp[] = [...historyIssues].map(
          ([reason, count]) => ({
            reason: "coverage_unverified",
            detail: `${count} 個關鍵字有未確認的歷史涵蓋範圍。${reason}`,
          }),
        );
        if (notRun) {
          followUps.push({
            reason: "coverage_unverified",
            detail: `${notRun} 個關鍵字尚未查詢。${unavailable}`,
          });
        }
        if (followUps.length) record({ items: [], followUps });
        return partial || followUps.length
          ? { status: "partial", stopReason: "coverage_unverified" }
          : { status: "complete", stopReason: "end_of_listing" };
      },
    }),
  };
}
