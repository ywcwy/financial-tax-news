import { chromium } from "playwright";
import type { PageProgress } from "./keyword-progress.ts";

export interface BrowserLoadResult {
  html: string;
  exhausted: boolean;
  detail?: string;
  actions: number;
  loadedCount: number;
  expectedCount: number | null;
  stopReason: string;
}

export interface UdnBrowserSession {
  load(
    url: URL,
    startDate: string,
    batchProgress: PageProgress,
    allowsPath: (target: URL) => boolean,
  ): Promise<BrowserLoadResult>;
  close(): Promise<void>;
}

export type UdnBrowserFactory = (
  userAgent: string,
  wait: () => Promise<void>,
) => Promise<UdnBrowserSession>;

const MORE_LABEL = /載入更多|查看更多|更多結果|下一頁|下頁/;
const MAX_LOAD_ACTIONS = 20;
const MAX_STAGNANT_ACTIONS = 2;

async function resultCount(page: import("playwright").Page): Promise<number> {
  return page
    .locator(".story-list__text a[href*='/news/story/']")
    .evaluateAll(
      (anchors) =>
        new Set(anchors.map((anchor) => (anchor as HTMLAnchorElement).href))
          .size,
    );
}

async function expectedCount(page: import("playwright").Page) {
  const text = await page.locator("body").innerText();
  const match = text.match(/(?:共(?:有)?|找到)\s*([\d,]+)\s*筆/);
  return match ? Number(match[1]?.replace(/,/g, "")) : null;
}

async function passedStartDate(page: import("playwright").Page, start: string) {
  return page.evaluate((startDate) => {
    const cards = Array.from(
      document.querySelectorAll(".story-list__text"),
    ).map((card) => {
      const dateElement = card.querySelector("time, [datetime]");
      return (
        dateElement?.getAttribute("datetime") ?? dateElement?.textContent ?? ""
      );
    });
    const dates = cards.map((rawDate) => {
      const match = rawDate.match(
        /(?:20\d{2}|\d{2,3})[./-]\d{1,2}[./-]\d{1,2}/,
      );
      if (!match) return null;
      const [year, month, day] = match[0].split(/[./-]/).map(Number);
      if (year === undefined || month === undefined || day === undefined)
        return null;
      const normalizedYear = year < 1911 ? year + 1911 : year;
      return `${normalizedYear.toString().padStart(4, "0")}-${month
        .toString()
        .padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
    });
    const normalizedDates = dates.filter(
      (date): date is string => date !== null,
    );
    if (!normalizedDates.length) return false;
    const descending = normalizedDates.every(
      (date, index) => index === 0 || normalizedDates[index - 1]! >= date,
    );
    return descending && normalizedDates.some((date) => date < startDate);
  }, start);
}

export async function openUdnBrowserSession(
  userAgent: string,
  wait: () => Promise<void>,
): Promise<UdnBrowserSession> {
  const browser = await chromium.launch({ headless: true });

  return {
    async load(url, startDate, batchProgress, allowsPath) {
      const page = await browser.newPage({
        userAgent,
        serviceWorkers: "block",
      });
      const context = page.context();
      let blockedUrl: string | undefined;
      let routeFailure: Error | undefined;
      try {
        await context.routeWebSocket("**/*", (socket) => socket.close());
        await context.route("**/*", async (route) => {
          try {
            const request = route.request();
            const target = new URL(request.url());
            const collectsResults = [
              "document",
              "xhr",
              "fetch",
              "eventsource",
            ].includes(request.resourceType());
            if (
              target.origin === url.origin
                ? !allowsPath(target)
                : collectsResults
            ) {
              if (collectsResults) blockedUrl ??= target.href;
              await route.abort();
              return;
            }
            // Chromium only intercepts the first request in a redirect chain.
            const response = await route
              .fetch({ maxRedirects: 0, timeout: 20_000 })
              .catch(() => null);
            if (!response) {
              await route.abort();
              return;
            }
            try {
              if (
                response.status() >= 300 &&
                response.status() < 400 &&
                response.headers().location
              ) {
                if (collectsResults) blockedUrl ??= target.href;
                await route.abort();
              } else {
                await route.fulfill({ response });
              }
            } finally {
              await response.dispose();
            }
          } catch (error) {
            // Playwright invokes route handlers independently of the page load.
            if (context.isClosed()) return;
            routeFailure ??=
              error instanceof Error ? error : new Error(String(error));
            await route.abort().catch(() => {});
          }
        });
        const response = await page.goto(url.href, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        if (!response?.ok()) {
          throw new Error(
            `瀏覽器開啟搜尋頁失敗：HTTP ${response?.status() ?? "無回應"}。`,
          );
        }

        const expected = await expectedCount(page);
        let count = await resultCount(page);
        let stagnantActions = 0;
        let actions = 0;
        for (let action = 0; action < MAX_LOAD_ACTIONS; action++) {
          if (blockedUrl) {
            return {
              html: await page.content(),
              exhausted: false,
              detail: `瀏覽器續載路徑未通過驗證：${blockedUrl}`,
              actions,
              loadedCount: count,
              expectedCount: expected,
              stopReason: "continuation_request_blocked",
            };
          }
          if (await passedStartDate(page, startDate)) {
            return {
              html: await page.content(),
              exhausted: true,
              actions,
              loadedCount: count,
              expectedCount: expected,
              stopReason: "start_date_boundary",
            };
          }
          if (expected !== null && count >= expected) {
            return {
              html: await page.content(),
              exhausted: true,
              actions,
              loadedCount: count,
              expectedCount: expected,
              stopReason: "expected_count_reached",
            };
          }

          actions++;
          batchProgress(actions);
          await wait();
          const more = page
            .locator("button, a, [role=button]")
            .filter({ hasText: MORE_LABEL })
            .first();
          const hasMore = (await more.count()) > 0 && (await more.isVisible());
          if (hasMore) {
            await more.click({ timeout: 5_000 });
          } else {
            await page.evaluate(() =>
              window.scrollTo(0, document.body.scrollHeight),
            );
          }

          const increased = await page
            .waitForFunction(
              (previousCount) => {
                const anchors = Array.from(
                  document.querySelectorAll<HTMLAnchorElement>(
                    ".story-list__text a[href*='/news/story/']",
                  ),
                );
                return (
                  new Set(anchors.map((anchor) => anchor.href)).size >
                  previousCount
                );
              },
              count,
              { timeout: 5_000 },
            )
            .then(() => true)
            .catch(() => false);

          const nextCount = await resultCount(page);
          batchProgress(actions, Math.max(0, nextCount - count));
          if (increased || nextCount > count) {
            count = nextCount;
            stagnantActions = 0;
            continue;
          }

          stagnantActions++;
          if (stagnantActions >= MAX_STAGNANT_ACTIONS && !blockedUrl) {
            return {
              html: await page.content(),
              exhausted:
                (expected !== null && count >= expected) ||
                (!hasMore && expected === null),
              detail: "連續操作續載仍沒有取得新文章。",
              actions,
              loadedCount: count,
              expectedCount: expected,
              stopReason: hasMore ? "no_new_results" : "no_more_control",
            };
          }
        }

        return {
          html: await page.content(),
          exhausted: false,
          detail: `達到 ${MAX_LOAD_ACTIONS} 次載入上限。`,
          actions,
          loadedCount: count,
          expectedCount: expected,
          stopReason: "maximum_actions_reached",
        };
      } finally {
        await page.close();
        if (routeFailure) throw routeFailure;
      }
    },
    close: () => browser.close(),
  };
}
