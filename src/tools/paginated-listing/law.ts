import { articleBody, articleDescription } from "../article-description.ts";
import { load } from "cheerio";
import { dateFromRoc } from "../../search.ts";
import type { SearchSource } from "./scan.ts";

export const LAW_URL = "https://law-out.mof.gov.tw/";
export const FSC_LAW_URL = "https://law.fsc.gov.tw/index.aspx?page=1";

function createLawListingSource(
  name: string,
  listingUrl: string,
  request: typeof fetch,
  additionalArticleOrigin?: string,
): SearchSource {
  const local = articleBody(listingUrl, request);
  const external =
    additionalArticleOrigin && articleBody(additionalArticleOrigin, request);
  return {
    name,
    url: listingUrl,
    readDescription: articleDescription(listingUrl, request),
    readBody(href, title, signal) {
      if (external && URL.parse(href)?.origin === additionalArticleOrigin) {
        return external(href, title, signal);
      }
      return local(href, title, signal);
    },
    dateField: "最新訊息列表／資料日期",
    coverageLimit:
      "來源僅顯示近三個月的資料，無法確認時間窗更早的部分；請另行補查。",
    async readPage(page) {
      const url = new URL(listingUrl);
      if (page > 1) url.searchParams.set("page", String(page));
      const response = await request(url, {
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok)
        throw new Error(`最新訊息回傳 HTTP ${response.status}。`);
      const $ = load(await response.text());
      const tables = $("table").filter((_, table) => {
        const text = $(table).text();
        return (
          text.includes("資料日期") &&
          text.includes("主旨") &&
          text.includes("法規類別")
        );
      });
      const pagination = $("body")
        .text()
        .match(/共\s*(\d+)\s*筆[，,\s]*頁次\s*[：:]\s*(\d+)\s*\/\s*(\d+)/);
      if (tables.length !== 1 || !pagination)
        throw new Error("無法驗證最新訊息列表或分頁資訊。");
      const totalRows = Number(pagination[1]);
      const number = Number(pagination[2]);
      const totalPages = Number(pagination[3]);
      const rows = tables
        .find("tr")
        .toArray()
        .flatMap((tr) => {
          const cells = $(tr).children("td");
          if (!cells.length) return [];
          if (cells.length < 4) throw new Error("最新訊息資料列欄位不完整。");
          const ordinal = Number($(cells[0]).text().trim().replace(/\.$/, ""));
          const rawDateText = $(cells[1]).text().trim();
          const anchor = $(cells[2]).find("a").first();
          const href = anchor.attr("href");
          let articleUrl: string | null = null;
          if (href) {
            try {
              const parsed = new URL(href, listingUrl);
              if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                parsed.hash = "";
                articleUrl = parsed.href;
              }
            } catch {
              /* invalid link becomes a follow-up */
            }
          }
          return [
            {
              ordinal,
              title: anchor.text().trim().replace(/\s+/g, " ") || null,
              url: articleUrl,
              publicationDateText: dateFromRoc(rawDateText),
              rawDateText,
            },
          ];
        });
      if (
        !Number.isSafeInteger(number) ||
        number < 1 ||
        !Number.isSafeInteger(totalPages) ||
        totalPages < 1 ||
        number > totalPages ||
        !Number.isSafeInteger(totalRows) ||
        rows.length !==
          Math.min(10, Math.max(0, totalRows - (number - 1) * 10)) ||
        rows.some((row, i) => row.ordinal !== (number - 1) * 10 + i + 1)
      ) {
        throw new Error("最新訊息頁碼、序號或筆數無法驗證。");
      }
      return { number, totalPages, totalRows, rows };
    },
  };
}

export function createLawSource(request: typeof fetch = fetch): SearchSource {
  return createLawListingSource(
    "財政部主管法規共用系統「最新訊息」",
    LAW_URL,
    request,
  );
}

export function createFscLawSource(
  request: typeof fetch = fetch,
): SearchSource {
  return createLawListingSource(
    "金管會主管法規共用系統「最新訊息」",
    FSC_LAW_URL,
    request,
    "https://gazette.nat.gov.tw",
  );
}
