import { load } from "cheerio";
import timers from "node:timers/promises";
import { waitBeforeRequest } from "./request-delay.ts";
import { readRobots, robotsAllows } from "./robots.ts";

export function articleDescription(
  sourceUrl: string | URL,
  request: typeof fetch = (...args) => fetch(...args),
  paragraphs = "article p, [itemprop=articleBody] p, .article-content p, .page-content p",
) {
  const origin = new URL(sourceUrl).origin;
  const userAgent = "financial-tax-news/1.0";
  let rules: Promise<string> | undefined;
  return async (href: string, title: string, signal?: AbortSignal) => {
    const url = URL.parse(href);
    if (!url || url.origin !== origin || url.username || url.password) return;
    try {
      rules ??= readRobots(origin, request, userAgent, 5_000, signal);
      if (!robotsAllows(await rules, url, userAgent)) return;
      await waitBeforeRequest((delay) =>
        timers.setTimeout(delay, undefined, { signal }),
      );
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(5_000);
      const response = await request(url, {
        headers: { "User-Agent": userAgent },
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        rules = undefined;
        return;
      }
      const $ = load(await response.text());
      const summary = [
        $('meta[name="description"]').attr("content"),
        $('meta[property="og:description"]').attr("content"),
      ]
        .map((text) => text?.replace(/\s+/g, " ").trim())
        .find((text) => text && text !== title);
      if (summary) return summary;

      for (const element of $(paragraphs)) {
        const paragraph = $(element);
        if (paragraph.closest("header, footer, nav, aside, figure").length)
          continue;
        paragraph.find("script, style").remove();
        paragraph.find("br").replaceWith("\uFDD0");
        const intro = paragraph
          .text()
          .split("\uFDD0")
          .map((text) => text.replace(/\s+/g, " ").trim())
          .find((text) => text && text !== title);
        if (intro) return intro;
      }
    } catch {
      rules = undefined;
      signal?.throwIfAborted();
      // Optional article text does not affect listing coverage.
      return undefined;
    }
  };
}
