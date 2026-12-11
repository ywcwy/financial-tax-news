import { uniqueMediaKeywords } from "../../media-search-settings.ts";
import type { SearchDiagnostic } from "../../search.ts";
import { readRobots, robotsAllows } from "../robots.ts";
import type { SourceDefinition } from "../search-tool.ts";
import {
  mediaErrorMessage,
  pacedFetch,
  readMediaPage,
} from "./media-request.ts";

const homepage = new URL("https://www.chinatimes.com/");
const robotsUrl = new URL("/robots.txt", homepage).href;
const userAgent = "financial-tax-news/1.0";

async function checkHomepage() {
  const request = pacedFetch(fetch);
  const readRules = () => readRobots(homepage.origin, request, userAgent);
  const checkRules = async () =>
    robotsAllows(await readRules(), homepage, userAgent);
  let diagnostic: SearchDiagnostic = { stage: "robots", url: robotsUrl };
  try {
    if (!(await checkRules())) {
      return { reason: "robots.txt 禁止讀取中時新聞網首頁。", diagnostic };
    }
  } catch (error) {
    return {
      reason: `無法讀取 robots.txt：${mediaErrorMessage(error)}`,
      diagnostic,
    };
  }

  diagnostic = { stage: "station_search", url: homepage.href };
  let reason: string;
  try {
    const page = await readMediaPage(
      request,
      homepage,
      userAgent,
      "station_search",
    );
    diagnostic = page.diagnostic;
    if (
      page.response.ok &&
      !page.response.redirected &&
      (!page.response.url || page.response.url === homepage.href)
    ) {
      return {
        reason: "中時新聞網首頁可讀取，站內搜尋入口及原文欄位仍待驗證。",
        diagnostic,
      };
    }
    reason = page.response.ok
      ? "中時新聞網首頁回應網址不符。"
      : `中時新聞網首頁回傳 HTTP ${page.response.status}。`;
  } catch (error) {
    reason = `讀取中時新聞網首頁失敗：${mediaErrorMessage(error)}`;
  }
  try {
    reason += (await checkRules())
      ? "已重新檢查 robots.txt。"
      : "重新讀取的 robots.txt 禁止讀取首頁。";
  } catch (error) {
    reason += `重新讀取 robots.txt 失敗：${mediaErrorMessage(error)}`;
  }
  return { reason, diagnostic };
}

export function createChinaTimesSource(): SourceDefinition {
  return {
    id: "chinatimes-news",
    publisher: { kind: "media", name: "中國時報" },
    section: "站內搜尋待驗證",
    createTool: () => ({
      target: {
        name: "中國時報「中時新聞網首頁」",
        url: homepage.href,
      },
      async search(_window, record, progress) {
        const keywords = uniqueMediaKeywords();
        const { reason, diagnostic } = await checkHomepage();
        const detail = `${keywords.length} 個關鍵字待補查。${reason}`;
        progress?.(detail);
        for (const entry of keywords) {
          record({
            items: [],
            followUps: [],
            search: {
              ...entry,
              collectionMethod: "not_run",
              query: "",
              reason,
            },
          });
        }
        record({
          items: [],
          followUps: [{ reason: "coverage_unverified", detail, diagnostic }],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      },
    }),
  };
}
