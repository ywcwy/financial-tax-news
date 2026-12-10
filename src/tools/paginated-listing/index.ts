import { waitBeforeRequest } from "../request-delay.ts";
import type { SearchTool } from "../search-tool.ts";
import { runSearch, type SearchSource } from "./scan.ts";

export function paginatedListingTool(source: SearchSource): SearchTool {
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
        pacedSource,
        window,
        record,
        progress,
      );
      return { status, stopReason };
    },
  };
}
