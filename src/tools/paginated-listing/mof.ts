import { articleDescription } from "../article-description.ts";
import { randomUUID } from "node:crypto";
import { load } from "cheerio";
import { CookieJar } from "tough-cookie";
import type { ListingPage, SearchSource } from "./scan.ts";

export const MOF_URL =
  "https://www.mof.gov.tw/multiplehtml/384fb3077bb349ea973e7fc6f13b6974";

function articleUrl(href: string | undefined): string | null {
  if (!href?.trim()) return null;
  try {
    const url = new URL(href, MOF_URL);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function parseListing(html: string) {
  const $ = load(html);
  const form = $("form#form1");
  const fields = new URLSearchParams();
  form.find("input[name]:not([disabled])").each((_, input) => {
    const field = $(input);
    const name = field.attr("name")!;
    const type = field.attr("type");
    if (type === "hidden" || type === "text")
      fields.append(name, field.val()?.toString() ?? "");
  });
  const action = form.attr("action");
  if (
    !action ||
    new URL(action, MOF_URL).href !== MOF_URL ||
    form.attr("method")?.toLowerCase() !== "post" ||
    !fields.get("csrfToken") ||
    fields.get("orderField") !== "ONLINETIME" ||
    fields.get("orderType") !== "desc"
  ) {
    throw new Error("找不到預期的財政部列表表單或發布日期排序。");
  }

  const footer = $("#pages p")
    .text()
    .match(/總共\s*(\d+)\s*頁[，,]\s*(\d+)\s*筆資料/);
  const totalPages = Number(footer?.[1]);
  const totalRows = Number(footer?.[2]);
  const pageSize = Number(fields.get("pageSize"));
  const number = Number(
    $("#pages a.active").text().trim() ||
      (totalRows === 0 ? fields.get("page") : NaN),
  );
  const table = $("table.table-list");
  if (
    !Number.isSafeInteger(totalRows) ||
    pageSize < 1 ||
    !Number.isSafeInteger(pageSize) ||
    (totalPages !== Math.ceil(totalRows / pageSize) &&
      !(totalRows === 0 && totalPages === 1)) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > Math.max(1, totalPages) ||
    table.length !== 1 ||
    !table
      .find("th")
      .toArray()
      .some((header) => $(header).text().trim() === "發布日期")
  ) {
    throw new Error("列表頁碼、總筆數或發布日期欄位無法驗證。");
  }

  const offset = (number - 1) * pageSize;
  const rows = table
    .find("tr")
    .filter((_, row) => $(row).find("td").length > 0)
    .toArray()
    .filter(
      (row) =>
        totalRows > 0 || $(row).find('td[data-title="序號："]').length > 0,
    )
    .map((row, index) => {
      const cells = $(row);
      const ordinal = Number(
        cells.find('td[data-title="序號："]').text().trim(),
      );
      if (ordinal !== offset + index + 1) {
        throw new Error("列表序號中斷，無法確認此頁內容完整。");
      }
      const titleCell = cells.find('td[data-title="標題："]');
      return {
        title: titleCell.text().trim().replace(/\s+/g, " ") || null,
        url: articleUrl(titleCell.find("a").attr("href")),
        publicationDateText: cells
          .find('td[data-title="發布日期："]')
          .text()
          .trim(),
      };
    });
  if (rows.length !== Math.min(pageSize, totalRows - offset)) {
    throw new Error("列表實際筆數與分頁資訊不符。");
  }
  const listing: ListingPage = { number, totalPages, totalRows, rows };
  return { listing, fields };
}

export function createMofSource(request: typeof fetch = fetch): SearchSource {
  const cookies = new CookieJar();
  let fields: URLSearchParams | undefined;
  return {
    name: "財政部「本部新聞」",
    url: MOF_URL,
    readDescription: articleDescription(MOF_URL, request),
    dateField: "本部新聞列表／發布日期",
    async readPage(page) {
      const headers = new Headers();
      let body: URLSearchParams | undefined;
      if (page > 1) {
        if (!fields) throw new Error("請先讀取第 1 頁以取得分頁表單。");
        body = new URLSearchParams(fields);
        body.set("isPage", "true");
        body.set("page", String(page));
        headers.set("Referer", MOF_URL);
        headers.set("Origin", new URL(MOF_URL).origin);
      }
      const cookie = await cookies.getCookieString(MOF_URL);
      if (cookie) headers.set("Cookie", cookie);
      const url = new URL(MOF_URL);
      if (!body) {
        // The CDN can serve a stale first page even with Cache-Control: no-cache.
        url.searchParams.set("radarRun", randomUUID());
      }
      const response = await request(url.href, {
        method: body ? "POST" : "GET",
        body,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok)
        throw new Error(`財政部列表回傳 HTTP ${response.status}。`);
      for (const value of response.headers.getSetCookie()) {
        await cookies.setCookie(value, MOF_URL, { ignoreError: true });
      }
      const parsed = parseListing(await response.text());
      fields = parsed.fields;
      return parsed.listing;
    },
  };
}
