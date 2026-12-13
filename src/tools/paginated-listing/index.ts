import { load } from "cheerio";
import { readRobots, robotsAllows } from "../robots.ts";
import { waitBeforeRequest } from "../request-delay.ts";
import type { SearchTool } from "../search-tool.ts";
import { runSearch, type SearchSource } from "./scan.ts";

export function paginatedListingTool(
  source: SearchSource,
  { readArticleLeads = false, request = fetch } = {},
): SearchTool {
  const pacedSource: SearchSource = {
    ...source,
    async readPage(page) {
      await waitBeforeRequest();
      return source.readPage(page);
    },
  };
  return {
    target: { name: source.name, url: source.url },
    async search(window, record, progress) {
      const { status, stopReason } = await runSearch(
        readArticleLeads
          ? {
              ...pacedSource,
              readDescription: articleDescription(source.url, request),
            }
          : pacedSource,
        window,
        record,
        progress,
      );
      return { status, stopReason };
    },
  };
}

function articleDescription(listingUrl: string, request: typeof fetch) {
  const origin = new URL(listingUrl).origin;
  const userAgent = "FinancialTaxNews";
  let rules: Promise<string> | undefined;
  return async (href: string, title: string) => {
    const url = URL.parse(href);
    if (!url || url.origin !== origin || url.username || url.password) return;
    try {
      rules ??= readRobots(origin, request, userAgent, 5_000);
      if (!robotsAllows(await rules, url, userAgent)) return;
      await waitBeforeRequest();
      const response = await request(url, {
        headers: { "User-Agent": userAgent },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return;
      const $ = load(await response.text());
      const candidates = [
        $('meta[name="description"]').attr("content"),
        $('meta[property="og:description"]').attr("content"),
        $("article p, .article-content p, .page-content p")
          .filter((_, p) => $(p).text().trim().length > 0)
          .first()
          .text(),
      ];
      return candidates
        .map((text) => text?.replace(/\s+/g, " ").trim())
        .find((text) => text && text !== title);
    } catch {
      // Optional article text does not affect listing coverage.
      return undefined;
    }
  };
}
