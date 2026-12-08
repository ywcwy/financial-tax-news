import { createBankingLawSource } from "./tools/paginated-listing/banking-law.ts";
import { createFscBureauListingSource } from "./tools/paginated-listing/fsc-listing.ts";
import { createFscNewsSource } from "./tools/paginated-listing/fsc-news.ts";
import {
  createFscLawSource,
  createLawSource,
} from "./tools/paginated-listing/law.ts";
import { createMofSource } from "./tools/paginated-listing/mof.ts";
import {
  createSfbBulletinSource,
  createSfbNewsSource,
} from "./tools/paginated-listing/sfb-listings.ts";
import { paginatedListingTool } from "./tools/paginated-listing/index.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

export const searchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅",
    timeZone: "Asia/Taipei",
    topics: [
      { name: "稅務申報", keywords: ["所得稅", "營業稅", "申報"] },
      { name: "租稅法規", keywords: ["修正", "預告", "解釋令"] },
    ],
    tool: "paginated-listing",
    sources: [
      {
        id: "news",
        publisher: { kind: "government", name: "財政部" },
        createTool: () => paginatedListingTool(createMofSource()),
      },
      {
        id: "law",
        publisher: { kind: "government", name: "財政部" },
        createTool: () => paginatedListingTool(createLawSource()),
      },
      {
        id: "fsc-law",
        publisher: { kind: "government", name: "金融監督管理委員會" },
        createTool: () => paginatedListingTool(createFscLawSource()),
      },
      {
        id: "banking-law",
        publisher: { kind: "government", name: "銀行局" },
        createTool: () => paginatedListingTool(createBankingLawSource()),
      },
      {
        id: "fsc-news",
        publisher: { kind: "government", name: "金融監督管理委員會" },
        createTool: () => paginatedListingTool(createFscNewsSource()),
      },
      {
        id: "sfb-news",
        publisher: { kind: "government", name: "證券期貨局" },
        createTool: () => paginatedListingTool(createSfbNewsSource()),
      },
      {
        id: "sfb-bulletin",
        publisher: { kind: "government", name: "證券期貨局" },
        createTool: () => paginatedListingTool(createSfbBulletinSource()),
      },
      {
        id: "ib-news",
        publisher: { kind: "government", name: "保險局" },
        createTool: () =>
          paginatedListingTool(
            createFscBureauListingSource({
              name: "保險局「新聞稿」",
              url: "https://www.ib.gov.tw/ch/home.jsp?id=239&parentpath=0%2C2%2C238",
              dateField: "新聞稿列表／發布日期",
            }),
          ),
      },
      {
        id: "ib-announcements",
        publisher: { kind: "government", name: "保險局" },
        createTool: () =>
          paginatedListingTool(
            createFscBureauListingSource({
              name: "保險局「重要公告」",
              url: "https://www.ib.gov.tw/ch/home.jsp?id=35&parentpath=0%2C2",
              dateField: "重要公告列表／發布日期",
            }),
          ),
      },
    ],
  },
] as const;

export const defaultSearchProfile = searchProfiles[0];

export function sourcesFor(
  country: string,
  domain: string,
): readonly SourceDefinition[] {
  const profile = searchProfiles.find(
    (entry) => entry.country === country && entry.domain === domain,
  );
  if (!profile) throw new Error(`不支援的搜尋範圍：${country}／${domain}。`);

  return profile.sources;
}
