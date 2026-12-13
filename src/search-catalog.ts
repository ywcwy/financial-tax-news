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
import type { SearchSource } from "./tools/paginated-listing/scan.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

function officialListing(
  id: string,
  name: string,
  section: string,
  createSource: () => SearchSource,
): SourceDefinition {
  let articleSource: SearchSource | undefined;
  return {
    id,
    publisher: { kind: "government", name },
    section,
    createTool: () => paginatedListingTool(createSource()),
    async readArticleLead(url, title) {
      articleSource ??= createSource();
      return articleSource.readDescription?.(url, title);
    },
  };
}

export const searchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅",
    timeZone: "Asia/Taipei",
    tool: "paginated-listing",
    sources: [
      officialListing("mof-news", "財政部", "本部新聞", createMofSource),
      officialListing("mof-law", "財政部", "最新訊息", createLawSource),
      officialListing(
        "fsc-law",
        "金融監督管理委員會",
        "最新訊息",
        createFscLawSource,
      ),
      officialListing(
        "banking-law",
        "銀行局",
        "最新訊息",
        createBankingLawSource,
      ),
      officialListing(
        "fsc-news",
        "金融監督管理委員會",
        "新聞稿",
        createFscNewsSource,
      ),
      officialListing("sfb-news", "證券期貨局", "新聞稿", createSfbNewsSource),
      officialListing(
        "sfb-bulletin",
        "證券期貨局",
        "最新消息",
        createSfbBulletinSource,
      ),
      officialListing("ib-news", "保險局", "新聞稿", createInsuranceNewsSource),
      officialListing(
        "ib-announcements",
        "保險局",
        "重要公告",
        createInsuranceAnnouncementsSource,
      ),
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
