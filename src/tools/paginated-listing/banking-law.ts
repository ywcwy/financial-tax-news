import { articleDescription } from "../article-description.ts";
import { load } from "cheerio";
import { dateFromRoc } from "../../search.ts";
import type { SearchSource } from "./scan.ts";

const bankingLawUrl = "https://law.banking.gov.tw/Chi/default.aspx";
const pageSize = 10;

function publicationDate(rawDate: string): string {
  if (!/^\d{1,3}\.\d{1,2}\.\d{1,2}$/.test(rawDate)) return rawDate;
  return dateFromRoc(rawDate);
}

export function createBankingLawSource(
  request: typeof fetch = fetch,
): SearchSource {
  return {
    name: "銀行局金融法規「最新訊息」",
    url: bankingLawUrl,
    readDescription: articleDescription(bankingLawUrl, request),
    dateField: "最新訊息列表／發文日期",
    async readPage(page) {
      const url = new URL(bankingLawUrl);
      if (page > 1) {
        url.pathname = "/Chi/Default.aspx";
        url.searchParams.set("class", "");
        url.searchParams.set("page", String(page));
      }
      const response = await request(url, {
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok)
        throw new Error(`最新訊息回傳 HTTP ${response.status}。`);

      const $ = load(await response.text());
      const table = $("#Law-Content table.TableList");
      const headers = table
        .find("th")
        .map((_, cell) => $(cell).text().trim())
        .get();
      const pagination = $("#plPager .total-page")
        .text()
        .trim()
        .match(/^第\s*(\d+)\s*\/\s*(\d+)\s*頁$/);
      if (
        table.length !== 1 ||
        headers.join("／") !== "序號／發文日期／發文單位／訊息摘要" ||
        !pagination
      ) {
        throw new Error("無法驗證最新訊息列表或分頁資訊。");
      }

      const number = Number(pagination[1]);
      const totalPages = Number(pagination[2]);
      const rows = table
        .find("tr")
        .toArray()
        .slice(1)
        .map((row) => {
          const cells = $(row).children("td");
          if (cells.length !== 4) throw new Error("最新訊息資料列欄位不完整。");
          const ordinal = Number($(cells[0]).text().trim().replace(/\.$/, ""));
          const rawDateText = $(cells[1]).text().trim();
          const anchor = $(cells[3]).find("a").first();
          const href = anchor.attr("href")?.trim();
          const articleUrl =
            href && !href.startsWith("#") ? URL.parse(href, url) : null;
          if (articleUrl) articleUrl.hash = "";
          return {
            ordinal,
            title: anchor.text().trim().replace(/\s+/g, " ") || null,
            url:
              articleUrl && /^(https?):$/.test(articleUrl.protocol)
                ? articleUrl.href
                : null,
            publicationDateText: publicationDate(rawDateText),
            rawDateText,
          };
        });
      if (
        !Number.isSafeInteger(number) ||
        !Number.isSafeInteger(totalPages) ||
        number < 1 ||
        number > totalPages ||
        rows.length < 1 ||
        rows.length > pageSize ||
        (number < totalPages && rows.length !== pageSize) ||
        rows.some(
          (row, index) => row.ordinal !== (number - 1) * pageSize + index + 1,
        )
      ) {
        throw new Error("最新訊息頁碼、序號或筆數無法驗證。");
      }
      return { number, totalPages, rows };
    },
  };
}
