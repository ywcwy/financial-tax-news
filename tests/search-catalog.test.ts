import assert from "node:assert/strict";
import { test } from "node:test";
import { FSC_NEWS_URL } from "../src/tools/paginated-listing/fsc-news.ts";
import { FSC_LAW_URL, LAW_URL } from "../src/tools/paginated-listing/law.ts";
import { MOF_URL } from "../src/tools/paginated-listing/mof.ts";
import { sourcesFor } from "../src/search-catalog.ts";

test("resolves Taiwan tax sources and rejects unsupported selections", () => {
  assert.deepEqual(
    sourcesFor("TW", "tax").map((source) => [
      source.id,
      source.createTool().target.url,
    ]),
    [
      ["mof-news", MOF_URL],
      ["mof-law", LAW_URL],
      ["fsc-law", FSC_LAW_URL],
      ["banking-law", "https://law.banking.gov.tw/Chi/default.aspx"],
      ["fsc-news", FSC_NEWS_URL],
      ["sfb-news", "https://www.sfb.gov.tw/ch/home.jsp?id=95&parentpath=0%2C2"],
      [
        "sfb-bulletin",
        "https://www.sfb.gov.tw/ch/home.jsp?id=96&parentpath=0%2C2",
      ],
      [
        "ib-news",
        "https://www.ib.gov.tw/ch/home.jsp?id=239&parentpath=0%2C2%2C238",
      ],
      [
        "ib-announcements",
        "https://www.ib.gov.tw/ch/home.jsp?id=35&parentpath=0%2C2",
      ],
    ],
  );
  assert.throws(() => sourcesFor("JP", "tax"), /不支援的搜尋範圍/);
});
