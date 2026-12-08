import { createFscListingSource } from "./fsc-listing.ts";

export const FSC_NEWS_URL =
  "https://www.fsc.gov.tw/ch/home.jsp?id=96&parentpath=0%2C2";

export function createFscNewsSource(request: typeof fetch = fetch) {
  return createFscListingSource(
    {
      name: "金管會「新聞稿」",
      url: FSC_NEWS_URL,
      dateField: "新聞稿列表／發布日期",
    },
    {
      list: '.newslist[role="table"]',
      dateHeader: '.date[role="columnheader"]',
      rows: 'li[role="row"]:has([role="cell"])',
      ordinal: ".no",
      date: ".date",
      title: ".title a",
      publisher: ".unit",
      readPagination($) {
        const pages = $(".page .fast")
          .text()
          .match(/頁數\s*(\d+)\s*\/\s*(\d+)\s*[,，]\s*共有\s*(\d+)\s*筆/);
        return {
          number: Number(pages?.[1]),
          totalPages: Number(pages?.[2]),
          totalRows: Number(pages?.[3]),
        };
      },
    },
    request,
  );
}
