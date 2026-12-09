import { createBankingLawSource } from "./tools/paginated-listing/banking-law.ts";
import { createFscNewsSource } from "./tools/paginated-listing/fsc-news.ts";
import {
  createFscLawSource,
  createLawSource,
} from "./tools/paginated-listing/law.ts";
import { createMofSource } from "./tools/paginated-listing/mof.ts";
import {
  createInsuranceAnnouncementsSource,
  createInsuranceNewsSource,
} from "./tools/paginated-listing/insurance-bureau.ts";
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
    tool: "paginated-listing",
    sources: [
      {
        id: "mof-news",
        publisher: { kind: "government", name: "財政部" },
        section: "本部新聞",
        createTool: () => paginatedListingTool(createMofSource()),
      },
      {
        id: "mof-law",
        publisher: { kind: "government", name: "財政部" },
        section: "最新訊息",
        createTool: () => paginatedListingTool(createLawSource()),
      },
      {
        id: "fsc-law",
        publisher: { kind: "government", name: "金融監督管理委員會" },
        section: "最新訊息",
        createTool: () => paginatedListingTool(createFscLawSource()),
      },
      {
        id: "banking-law",
        publisher: { kind: "government", name: "銀行局" },
        section: "最新訊息",
        createTool: () => paginatedListingTool(createBankingLawSource()),
      },
      {
        id: "fsc-news",
        publisher: { kind: "government", name: "金融監督管理委員會" },
        section: "新聞稿",
        createTool: () => paginatedListingTool(createFscNewsSource()),
      },
      {
        id: "sfb-news",
        publisher: { kind: "government", name: "證券期貨局" },
        section: "新聞稿",
        createTool: () => paginatedListingTool(createSfbNewsSource()),
      },
      {
        id: "sfb-bulletin",
        publisher: { kind: "government", name: "證券期貨局" },
        section: "最新消息",
        createTool: () => paginatedListingTool(createSfbBulletinSource()),
      },
      {
        id: "ib-news",
        publisher: { kind: "government", name: "保險局" },
        section: "新聞稿",
        createTool: () => paginatedListingTool(createInsuranceNewsSource()),
      },
      {
        id: "ib-announcements",
        publisher: { kind: "government", name: "保險局" },
        section: "重要公告",
        createTool: () =>
          paginatedListingTool(createInsuranceAnnouncementsSource()),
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
