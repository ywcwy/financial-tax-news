import { uniqueMediaKeywords } from "../../media-search-settings.ts";
import {
  isDate,
  type FollowUp,
  type SearchDiagnostic,
  type SearchItem,
  type SearchWindow,
} from "../../search.ts";
import type { SearchEvidence, SourceDefinition } from "../search-tool.ts";
import { mediaErrorMessage, pacedFetch } from "./media-request.ts";

const endpoint = "https://freenewsapi.ai/v1/search";
const host = "www.chinatimes.com";
const publisher = "中國時報";
const day = 86_400_000;
const pageSize = 100;
const maxOffset = 9_900;
const taipeiDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
});
const otherPublishers =
  /^(?:中時新聞網|工商時報|旺報|中央社|中央通訊社|中時電子報)(?:$|[\s／/:：])/u;
const chinaTimesByline = /^中國時報(?:$|[\s／/:：])/u;

type PageDiagnostic = NonNullable<
  SearchDiagnostic["pagination"]
>["pages"][number];
type Keyword = ReturnType<typeof uniqueMediaKeywords>[number];
type RecordEvidence = (evidence: SearchEvidence) => void;

function taipeiMidnight(date: string) {
  return Date.parse(`${date}T00:00:00+08:00`);
}

export function validateChinaTimesWindow({ start, end }: SearchWindow) {
  const days = (taipeiMidnight(end) - taipeiMidnight(start)) / day + 1;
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
    to: new Date(taipeiMidnight(window.end) + day)
      .toISOString()
      .replace(".000Z", "Z"),
    sort: "date",
    size: String(pageSize),
    offset: "0",
    full_text: "true",
  }).toString();
  return url;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function parsePage(body: string, offset: number) {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("API 未回傳有效的 JSON。");
  }
  const {
    total,
    size,
    results,
    total_is_lower_bound,
    offset: returnedOffset,
  } = object(payload);
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof size !== "number" ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > pageSize ||
    returnedOffset !== offset ||
    !Array.isArray(results) ||
    results.length > size ||
    typeof total_is_lower_bound !== "boolean"
  ) {
    throw new Error("API 查頁欄位缺漏或與請求不符。");
  }
  return {
    total,
    size,
    results: results as unknown[],
    lowerBound: total_is_lower_bound,
  };
}

function historyStart(headers: Headers) {
  const days = headers.get("X-History-Days") ?? "";
  if (!/^[1-9]\d{0,2}$/.test(days)) return undefined;
  const serverTime = Date.parse(headers.get("Date") ?? "");
  return (
    (Number.isFinite(serverTime) ? serverTime : Date.now()) - Number(days) * day
  );
}

function historyIssue(window: SearchWindow, cutoff: number | undefined) {
  if (cutoff === undefined) {
    return `API 未提供可核對的歷史範圍。無法確認 ${window.start} 至 ${window.end} 的涵蓋狀態。`;
  }
  if (cutoff <= taipeiMidnight(window.start)) return undefined;
  const lastAffected = taipeiDate.format(cutoff - 1);
  const end = lastAffected < window.end ? lastAffected : window.end;
  const affected = end === window.start ? end : `${window.start} 至 ${end}`;
  return `API 歷史範圍無法完整涵蓋台北日期 ${affected}。`;
}

function sourceAttribution(row: Record<string, unknown>, evidence: string) {
  const byline = text(row.author);
  const site = text(row.sitename);
  const label =
    evidence.match(/^\s*(?:發布者|來源)[：:]\s*([^\n]+)/mu)?.[1]?.trim() ?? "";
  if (otherPublishers.test(byline) || otherPublishers.test(label))
    return "other";
  if (
    chinaTimesByline.test(byline) ||
    chinaTimesByline.test(label) ||
    site === publisher
  ) {
    return "confirmed";
  }
  if (
    site &&
    site !== "中時新聞網" &&
    site !== "中時電子報" &&
    otherPublishers.test(site)
  ) {
    return "other";
  }
  return "unknown";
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
  if (source === "jsonld" || source === "meta") return date;
  if (source === "extracted") {
    const marked = evidence.match(
      /(?:^|\n)\s*(?:刊登(?:日期|時間)?|發布(?:日期|時間))[：:]\s*(\d{4}[-/]\d{2}[-/]\d{2})(?!\d)/u,
    )?.[1];
    if (marked?.replaceAll("/", "-") === date) return date;
  }
  return undefined;
}

function checkArticle(
  value: unknown,
  url: string,
  keyword: Keyword,
  window: SearchWindow,
) {
  const row = object(value);
  const href = URL.parse(text(row.url));
  if (
    href &&
    (href.host !== host ||
      !["https:", "http:"].includes(href.protocol) ||
      href.username ||
      href.password)
  )
    return {};
  if (href) href.hash = "";
  const identity =
    href &&
    (/^\/(?:newspapers|realtimenews)\/\d{14}-\d+\/?$/.test(href.pathname)
      ? href.pathname.replace(/\/$/, "")
      : href.href);
  const title = text(row.title);
  const raw = text(row.published_at);
  const dateSource = text(row.date_source);
  const evidence = [text(row.description), text(row.text)].join("\n");
  const date = publicationDate(raw, dateSource, evidence);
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
  const resolved = new Set<string>();
  const pending = new Map<string, FollowUp>();
  const pages: PageDiagnostic[] = [];
  let offset = 0;
  let expectedTotal: number | undefined;
  let expectedSize: number | undefined;
  let expectedLowerBound: boolean | undefined;
  let cutoff: number | undefined;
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
      const response = await request(url, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      page.httpStatus = response.status;
      page.contentType = response.headers.get("content-type");
      if (!response.ok) {
        blocked = [401, 403, 429].includes(response.status);
        throw new Error(`HTTP ${response.status}`);
      }
      const earliest = historyStart(response.headers);
      if (earliest !== undefined)
        cutoff = Math.max(cutoff ?? earliest, earliest);
      const contents = await response.text();
      page.responseBytes = Buffer.byteLength(contents);
      body = parsePage(contents, offset);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = `第 ${page.page} 頁查詢失敗：${mediaErrorMessage(message.replaceAll(key, "[redacted]"))}。`;
      break;
    }

    page.reportedTotal = body.total;
    page.matchedElements = body.results.length;
    const items: SearchItem[] = [];
    for (const [index, row] of body.results.entries()) {
      const result = checkArticle(row, query.href, keyword, window);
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

  const history = historyIssue(window, cutoff);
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
    section: "Free News API 索引",
    createTool: () => ({
      target: { name: "中國時報（Free News API 索引）", url: endpoint },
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
