import type { SearchTool } from "../search-tool.ts";
import { runSearch, type SearchSource } from "./scan.ts";

export function paginatedListingTool(source: SearchSource): SearchTool {
  return {
    target: { name: source.name, url: source.url },
    async search(window, record) {
      const { status, stopReason } = await runSearch(source, window, record);
      return { status, stopReason };
    },
  };
}
