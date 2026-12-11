import { uniqueMediaKeywords } from "../../media-search-settings.ts";
import type { SourceDefinition } from "../search-tool.ts";

const accessRestriction = "中時新聞網服務條款要求事前書面授權才能自動採集。";

export function createChinaTimesSource(): SourceDefinition {
  return {
    id: "chinatimes-news",
    publisher: { kind: "media", name: "中國時報" },
    section: "站內搜尋待驗證",
    createTool: () => ({
      target: {
        name: "中國時報「中時新聞網首頁」",
        url: "https://www.chinatimes.com/",
      },
      async search(_window, record, progress) {
        const keywords = uniqueMediaKeywords();
        const detail = `${keywords.length} 個關鍵字待補查。${accessRestriction}`;
        progress?.(detail);
        for (const entry of keywords) {
          record({
            items: [],
            followUps: [],
            search: {
              ...entry,
              collectionMethod: "not_run",
              query: "",
              reason: accessRestriction,
            },
          });
        }
        record({
          items: [],
          followUps: [{ reason: "coverage_unverified", detail }],
        });
        return { status: "partial", stopReason: "coverage_unverified" };
      },
    }),
  };
}
