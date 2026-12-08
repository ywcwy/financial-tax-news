import assert from "node:assert/strict";
import { test } from "node:test";
import { FSC_NEWS_URL } from "../src/tools/paginated-listing/fsc-news.ts";
import { LAW_URL } from "../src/tools/paginated-listing/law.ts";
import { MOF_URL } from "../src/tools/paginated-listing/mof.ts";
import { sourcesFor } from "../src/search-catalog.ts";

test("resolves Taiwan tax sources and rejects unsupported selections", () => {
  assert.deepEqual(
    sourcesFor("TW", "tax").map((source) => [
      source.id,
      source.createTool().target.url,
    ]),
    [
      ["news", MOF_URL],
      ["law", LAW_URL],
      ["fsc-news", FSC_NEWS_URL],
    ],
  );
  assert.throws(() => sourcesFor("JP", "tax"), /不支援的搜尋範圍/);
});
