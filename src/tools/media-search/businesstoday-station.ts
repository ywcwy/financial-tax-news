import { load } from "cheerio";
import { isDate } from "../../search.ts";
import { readMediaPage } from "./media-request.ts";

export const origin = "https://www.businesstoday.com.tw";
export const searchRoot = new URL("/group_search/article", origin);
export const articleScope = new URL("/article/", origin);
export const robotsUrl = new URL("/robots.txt", origin).href;
export const userAgent = "financial-tax-news/1.0";
export const pageSize = 10;
const rowSelector = ".searchresultbox .searchitem__item";

export function articleIdentity(url: URL): string | null {
  const match = url.pathname.match(
    /^\/article\/category\/\d+\/post\/(\d+)\/?$/,
  );
  return url.origin === origin && !url.username && !url.password && match
    ? match[1]!
    : null;
}

function readListing(html: string, url: URL, page: number) {
  const $ = load(html);
  const totalText = $(".searchinfo__info-total").text().trim();
  const total = /^\d+(?:,\d{3})*$/.test(totalText)
    ? Number(totalText.replaceAll(",", ""))
    : NaN;
  const pagination = $(".searchresultbox .columnist-pagination");
  const returnedPage = Number(pagination.find("li.active").text().trim());
  const hasNext = pagination
    .find("a[href]")
    .toArray()
    .some((link) => {
      const next = URL.parse($(link).attr("href")!, url);
      return (
        $(link).text().trim() === String(page + 1) &&
        next?.origin === origin &&
        next.pathname === searchRoot.pathname &&
        next.searchParams.get("keywords") ===
          url.searchParams.get("keywords") &&
        next.searchParams.get("sortBy") === "latest" &&
        next.searchParams.get("page") === String(page + 1)
      );
    });
  const rows = $(rowSelector)
    .map((_, row) => {
      const link = $(row).find(".searchitem__title-link").first();
      const href = link.attr("href");
      const article = href?.trim() ? URL.parse(href, url) : null;
      const identity = article ? articleIdentity(article) : null;
      const raw = $(row).find(".searchitem__date").first().text().trim();
      const date = raw.match(/^日期[：:]\s*(\d{4}-\d{2}-\d{2})$/)?.[1] ?? "";
      return {
        identity,
        articleUrl:
          identity && article
            ? new URL(article.pathname.replace(/\/?$/, "/"), origin).href
            : null,
        observedUrl:
          article && ["https:", "http:"].includes(article.protocol)
            ? article.href
            : null,
        foreign: Boolean(article && article.hostname !== searchRoot.hostname),
        title: link.text().replace(/\s+/g, " ").trim(),
        raw,
        date: isDate(date) ? date : null,
      };
    })
    .get();
  return {
    rows,
    total,
    returnedPage,
    hasNext,
    empty: $(".searchresultwrap .not-find").length > 0,
    latest: $('input[name="sortBy"][value="latest"][checked]').length === 1,
  };
}

export function readOriginal(html: string) {
  const $ = load(html);
  const rawDate =
    $('meta[property="article:published_time"]').attr("content")?.trim() ?? "";
  const date = rawDate.slice(0, 10);
  const validDate =
    isDate(date) &&
    (rawDate === date ||
      (rawDate.startsWith(`${date}T`) && Number.isFinite(Date.parse(rawDate))));
  const title =
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("h1").first().text().trim();
  return { title, date: validDate ? date : null, rawDate };
}

export function searchUrl(keyword: string) {
  const url = new URL(searchRoot);
  url.search = new URLSearchParams({
    keywords: keyword,
    sortBy: "latest",
    count: String(pageSize),
    yearStart: "",
    yearEnd: "",
    siteTo: "1",
  }).toString();
  return url;
}

export async function readSearchPage(
  request: typeof fetch,
  url: URL,
  page: number,
) {
  const { response, text, diagnostic } = await readMediaPage(
    request,
    url,
    userAgent,
    "station_search",
  );
  const validResponse =
    response.ok &&
    !response.redirected &&
    (!response.url || response.url === url.href);
  const listing = validResponse ? readListing(text, url, page) : null;
  return {
    listing,
    diagnostic: {
      ...diagnostic,
      selector: rowSelector,
      matchedElements: listing?.rows.length ?? 0,
    },
  };
}
