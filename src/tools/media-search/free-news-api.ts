import type { SearchDiagnostic } from "../../search.ts";

export const endpoint = "https://freenewsapi.ai/v1/search";
export const pageSize = 100;
export const maxOffset = 9_900;

export type PageDiagnostic = NonNullable<
  SearchDiagnostic["pagination"]
>["pages"][number];

export function apiObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function apiText(value: unknown) {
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
  } = apiObject(payload);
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

function historyDays(headers: Headers) {
  const days = headers.get("X-History-Days") ?? "";
  if (!/^[1-9]\d{0,2}$/.test(days)) return undefined;
  return Number(days);
}

export async function readFreeNewsPage(
  request: typeof fetch,
  key: string,
  page: PageDiagnostic,
  offset: number,
) {
  const response = await request(page.url, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  page.httpStatus = response.status;
  page.contentType = response.headers.get("content-type");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const contents = await response.text();
  page.responseBytes = Buffer.byteLength(contents);
  const date = Date.parse(response.headers.get("Date") ?? "");
  return {
    ...parsePage(contents, offset),
    responseTime: Number.isFinite(date) ? date : Date.now(),
    historyDays: historyDays(response.headers),
  };
}
