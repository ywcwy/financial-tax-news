export interface SearchWindow {
  start: string;
  end: string;
  timeZone: string;
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export function dateFromRoc(value: string): string {
  const match = value.match(/^(\d{1,3})[.\/-](\d{1,2})[.\/-](\d{1,2})$/);
  if (!match) return value;
  const date = `${Number(match[1]) + 1911}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  return isDate(date) ? date : value;
}

export function searchWindow(
  start: string,
  end: string,
  timeZone: string,
): SearchWindow {
  if (!isDate(start) || !isDate(end) || start > end) {
    throw new Error("請指定有效的 YYYY-MM-DD 日期，且起日不得晚於訖日。");
  }
  new Intl.DateTimeFormat("en", { timeZone });
  return { start, end, timeZone };
}

export interface Publisher {
  name: string;
  kind: "government" | "media";
}

export interface ListedItem {
  title: string | null;
  description?: string | null;
  url: string | null;
  publicationDateText: string;
  rawDateText?: string;
  publisher?: Publisher;
}

export interface SearchItem {
  title: string;
  description?: string;
  url: string;
  publicationDate: string;
  publisher?: Publisher;
  keywordMatches?: KeywordMatch[];
  dateBasis: { field: string; raw: string; evidence?: string } & (
    { listingUrl: string; page: number } | { sourceUrl: string }
  );
}

export interface KeywordMatch {
  keyword: string;
  topicIds: string[];
  matchedIn?: "title" | "description" | "text";
  collectionMethod:
    "station_search" | "browser_search" | "site_search" | "api_search";
  query?: string;
  reason?: string;
}

export type PageIssue =
  | "read_failed"
  | "repeated_page"
  | "wrong_page"
  | "listing_changed"
  | "date_order_changed"
  | "coverage_limited"
  | "interrupted";
type RowIssue = "missing_date" | "invalid_date" | "missing_title_or_url";

export interface FollowUp {
  page?: number;
  reason: PageIssue | RowIssue | "coverage_unverified";
  detail: string;
  item?: ListedItem;
  diagnostic?: SearchDiagnostic;
}

export interface SearchDiagnostic {
  stage:
    | "robots"
    | "station_search"
    | "browser_search"
    | "site_search"
    | "article_fetch"
    | "api_search";
  url?: string;
  httpStatus?: number;
  contentType?: string | null;
  responseBytes?: number;
  selector?: string;
  matchedElements?: number;
  parsedTitle?: string;
  rawDateText?: string;
  errorMessage?: string;
  initialResponse?: {
    httpStatus: number;
    contentType: string | null;
    responseBytes: number;
    matchedElements: number;
  };
  browser?: {
    actions: number;
    loadedCount: number;
    expectedCount: number | null;
    stopReason: string;
  };
  pagination?: {
    pages: Array<{
      page: number;
      url: string;
      httpStatus: number;
      contentType: string | null;
      responseBytes: number;
      matchedElements: number;
      reportedTotal?: number;
      returnedPage?: number;
      reportedLastPage?: number;
      overlap: number;
      unmatchedKeywordRows?: number;
    }>;
    stopReason: string;
    dateOrderChanged?: boolean;
  };
  missingItems?: Array<{
    title: string | null;
    url: string;
    rawDateText: string;
  }>;
}

export interface PageRecord {
  requested: number;
  returned: number | null;
  rows: number | null;
  reportedTotal?: number;
  reportedLastPage?: number;
  urls: number | null;
  overlap: number | null;
  newestDate: string | null;
  oldestDate: string | null;
  excluded: { afterWindow: number; beforeWindow: number; duplicate: number };
  items: SearchItem[];
  followUps: FollowUp[];
}

export interface SearchOutcome {
  status: "complete" | "partial";
  stopReason: "before_window" | "end_of_listing" | PageIssue;
  pages: PageRecord[];
}
