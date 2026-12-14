import { articleBody, articleDescription } from "../article-description.ts";
import { load, type CheerioAPI } from "cheerio";
import { dateFromRoc } from "../../search.ts";
import type { ListingPage, SearchSource } from "./scan.ts";

type ListingSource = Pick<SearchSource, "name" | "url" | "dateField">;
type Pagination = Pick<ListingPage, "number" | "totalPages" | "totalRows">;

interface ListingLayout {
  list: string;
  dateHeader: string;
  rows: string;
  ordinal: string;
  date: string;
  title: string;
  publisher?: string;
  readTitle?(text: string, tooltip: string): string;
  readPagination($: CheerioAPI): Pagination;
}

const pageSize = 15;

function articleUrl(
  href: string | undefined,
  listingUrl: string,
): string | null {
  if (!href?.trim() || href.trim().startsWith("#")) return null;
  try {
    const url = new URL(href, listingUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function createFscListingSource(
  source: ListingSource,
  layout: ListingLayout,
  request: typeof fetch = fetch,
): SearchSource {
  const paragraphs =
    ".page_content .main-a_03 p, .page_content .main-a_03:not(:has(p)), .page_content p";
  return {
    ...source,
    readDescription: articleDescription(source.url, request, paragraphs),
    readBody: articleBody(source.url, request, paragraphs),
    async readPage(page) {
      const url = new URL(source.url);
      if (page > 1) {
        url.searchParams.set("page", String(page));
        url.searchParams.set("pagesize", String(pageSize));
      }
      const response = await request(url, {
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        throw new Error(`${source.name}列表回傳 HTTP ${response.status}。`);
      }
      const $ = load(await response.text());
      const list = $(layout.list).filter(
        (_, element) =>
          $(element).find(layout.dateHeader).text().trim() === "發布日期",
      );
      const pagination = layout.readPagination($);
      const { number, totalPages, totalRows } = pagination;
      if (
        list.length !== 1 ||
        !Number.isSafeInteger(number) ||
        number < 1 ||
        !Number.isSafeInteger(totalPages) ||
        totalPages < 0 ||
        (totalPages === 0 && totalRows !== 0) ||
        number > Math.max(1, totalPages) ||
        (totalRows !== undefined &&
          (!Number.isSafeInteger(totalRows) ||
            totalRows < 0 ||
            (totalPages !== Math.ceil(totalRows / pageSize) &&
              !(totalRows === 0 && totalPages === 1))))
      ) {
        throw new Error("無法驗證列表或分頁資訊。");
      }

      const offset = (number - 1) * pageSize;
      const rows = list
        .find(layout.rows)
        .toArray()
        .map((element, index) => {
          const row = $(element);
          if (
            Number(row.find(layout.ordinal).text().trim()) !==
            offset + index + 1
          ) {
            throw new Error("列表序號中斷，無法確認此頁內容完整。");
          }
          const anchor = row.find(layout.title).first();
          const text = anchor.text().trim();
          const tooltip = anchor.attr("title")?.trim() ?? "";
          const title = layout.readTitle?.(text, tooltip) ?? (tooltip || text);
          const rawDateText = row.find(layout.date).text().trim();
          const publisher = layout.publisher
            ? row.find(layout.publisher).text().trim()
            : "";
          return {
            title: title.replace(/\s+/g, " ") || null,
            url: articleUrl(anchor.attr("href"), source.url),
            publicationDateText: dateFromRoc(rawDateText),
            rawDateText,
            ...(publisher && {
              publisher: { kind: "government" as const, name: publisher },
            }),
          };
        });
      const maxRows =
        totalRows === undefined
          ? pageSize
          : Math.min(pageSize, totalRows - offset);
      // The bureau sites publish a page count but omit the total number of rows.
      const minRows =
        totalRows === undefined && number === totalPages ? 1 : maxRows;
      if (rows.length < minRows || rows.length > maxRows) {
        throw new Error("列表實際筆數與分頁資訊不符。");
      }
      return { ...pagination, rows };
    },
  };
}

export function createFscBureauListingSource(
  source: ListingSource,
  request: typeof fetch = fetch,
): SearchSource {
  return createFscListingSource(
    source,
    {
      list: ".page_content",
      dateHeader: ".pdate",
      rows: ".whitebackground",
      ordinal: ".sort1",
      date: ".pdate1",
      title: ".ptitle1 a",
      readTitle(text, tooltip) {
        // New-window links can use the attachment filename as their tooltip.
        const newWindowSuffix = /\s*[（(]開啟新視窗[）)]$/;
        if (newWindowSuffix.test(tooltip)) {
          return text || tooltip.replace(newWindowSuffix, "");
        }
        return tooltip || text;
      },
      readPagination($) {
        const pages = $("nav .page")
          .text()
          .trim()
          .match(/^(\d+)\s*\/\s*(\d+)$/);
        return {
          number: Number(pages?.[1]),
          totalPages: Number(pages?.[2]),
        };
      },
    },
    request,
  );
}
