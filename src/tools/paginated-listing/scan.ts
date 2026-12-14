import {
  isDate,
  type ListedItem,
  type PageIssue,
  type PageRecord,
  type SearchOutcome,
  type SearchWindow,
} from "../../search.ts";
import type { SearchProgress } from "../search-tool.ts";

export interface ListingPage {
  number: number;
  totalPages: number;
  totalRows?: number;
  rows: ListedItem[];
}

export interface SearchSource {
  name: string;
  url: string;
  dateField: string;
  coverageLimit?: string;
  readPage(page: number): Promise<ListingPage>;
  readDescription?(url: string, title: string): Promise<string | undefined>;
  readBody?(
    url: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}

function pageRecord(requested: number): PageRecord {
  return {
    requested,
    returned: null,
    rows: null,
    urls: null,
    overlap: null,
    newestDate: null,
    oldestDate: null,
    excluded: { afterWindow: 0, beforeWindow: 0, duplicate: 0 },
    items: [],
    followUps: [],
  };
}

export async function runSearch(
  source: SearchSource,
  window: SearchWindow,
  savePage: (page: PageRecord) => void = () => {},
  progress?: SearchProgress,
): Promise<SearchOutcome> {
  const pages: PageRecord[] = [];
  const seenUrls = new Set<string>();
  const urlBatches = new Set<string>();
  let previousDate: string | null = null;
  let initialTotals: Pick<ListingPage, "totalRows" | "totalPages"> | undefined;

  function record(page: PageRecord) {
    savePage(page);
    pages.push(page);
  }

  function finish(stopReason: SearchOutcome["stopReason"]): SearchOutcome {
    const status = pages.some((page) => page.followUps.length)
      ? "partial"
      : "complete";
    return { status, stopReason, pages };
  }

  function stop(page: PageRecord, reason: PageIssue, detail: string) {
    page.followUps.push({ page: page.requested, reason, detail });
    record(page);
    return finish(reason);
  }

  for (let number = 1; ; number++) {
    progress?.(
      initialTotals
        ? `讀取第 ${number}/${initialTotals.totalPages} 頁。`
        : `讀取第 ${number} 頁。`,
    );
    const page = pageRecord(number);
    let listing: ListingPage;
    try {
      listing = await source.readPage(number);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return stop(page, "read_failed", detail);
    }
    progress?.(`第 ${number} 頁讀到 ${listing.rows.length} 筆。`);

    const urls = new Set(
      listing.rows.flatMap((row) => (row.url ? [row.url] : [])),
    );
    const dates = listing.rows
      .map((row) => row.publicationDateText)
      .filter(isDate)
      .sort();
    page.returned = listing.number;
    page.rows = listing.rows.length;
    page.reportedLastPage = listing.totalPages;
    if (listing.totalRows !== undefined) page.reportedTotal = listing.totalRows;
    page.urls = urls.size;
    page.overlap = [...urls].filter((url) => seenUrls.has(url)).length;
    page.oldestDate = dates[0] ?? null;
    page.newestDate = dates.at(-1) ?? null;

    const batch = JSON.stringify([...urls].sort());
    if (urls.size && urlBatches.has(batch)) {
      page.excluded.duplicate = listing.rows.filter((row) => row.url).length;
      return stop(
        page,
        "repeated_page",
        "內容網址集合與先前頁面相同；請從此頁重新確認翻頁。",
      );
    }
    if (listing.number !== number) {
      return stop(
        page,
        "wrong_page",
        `要求第 ${number} 頁，網站回傳第 ${listing.number} 頁。`,
      );
    }
    urlBatches.add(batch);
    initialTotals ??= {
      totalRows: listing.totalRows,
      totalPages: listing.totalPages,
    };

    let dateOrderChanged = false;
    for (const row of listing.rows) {
      const date = row.publicationDateText;
      const validDate = isDate(date);
      if (validDate) {
        if (previousDate && date > previousDate) dateOrderChanged = true;
        previousDate = date;
      }
      if (row.url && seenUrls.has(row.url)) {
        page.excluded.duplicate++;
        continue;
      }
      if (row.url) seenUrls.add(row.url);

      if (!validDate) {
        page.followUps.push({
          page: number,
          reason: date ? "invalid_date" : "missing_date",
          detail: date
            ? `無法判讀列表日期：${date}`
            : "列表缺少日期；請補查原文。",
          item: row,
        });
      } else if (date > window.end) {
        page.excluded.afterWindow++;
      } else if (date < window.start) {
        page.excluded.beforeWindow++;
      } else if (!row.title || !row.url) {
        page.followUps.push({
          page: number,
          reason: "missing_title_or_url",
          detail: "窗內內容缺少標題或可用的原文網址。",
          item: row,
        });
      } else {
        const description =
          row.description?.trim() ||
          (await source.readDescription?.(row.url, row.title));
        page.items.push({
          title: row.title,
          ...(description && { description }),
          url: row.url,
          publicationDate: date,
          ...(row.publisher && { publisher: row.publisher }),
          dateBasis: {
            field: source.dateField,
            raw: row.rawDateText ?? date,
            listingUrl: source.url,
            page: number,
          },
        });
      }
    }

    const confirmedEmptyListing =
      number === 1 && listing.totalRows === 0 && listing.totalPages <= 1;
    if (
      (page.rows === 0 && !confirmedEmptyListing) ||
      (page.rows !== 0 && listing.totalRows === 0)
    ) {
      return stop(
        page,
        "listing_changed",
        "列表實際筆數與頁碼或網站公布的總筆數不一致，無法確認結果範圍。",
      );
    }

    if (
      page.excluded.duplicate ||
      listing.totalRows !== initialTotals.totalRows ||
      listing.totalPages !== initialTotals.totalPages
    ) {
      return stop(
        page,
        "listing_changed",
        "內容網址重複或列表總頁數、總筆數變動，可能有內容移頁；請重新確認時間窗。",
      );
    }
    if (dateOrderChanged) {
      return stop(
        page,
        "date_order_changed",
        "列表日期未維持由新到舊；請補查此頁及後續頁。",
      );
    }

    if (page.excluded.beforeWindow) {
      record(page);
      return finish("before_window");
    }
    if (number >= listing.totalPages) {
      if (source.coverageLimit) {
        page.followUps.push({
          page: number,
          reason: "coverage_limited",
          detail: source.coverageLimit,
        });
        record(page);
        return finish("coverage_limited");
      }
      record(page);
      return finish("end_of_listing");
    }
    record(page);
  }
}
