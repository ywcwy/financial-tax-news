import { createUdnSource } from "./tools/media-search/udn.ts";
import { createMoneyUdnSource } from "./tools/media-search/money-udn.ts";
import { createCteeSource } from "./tools/media-search/ctee.ts";
import { createBusinessTodaySource } from "./tools/media-search/businesstoday.ts";
import { createBusinessWeeklySource } from "./tools/media-search/business-weekly.ts";
import { createChinaTimesSource } from "./tools/media-search/chinatimes.ts";
import type { SiteSearchTool } from "./tools/site-search.ts";

export function createMediaSources(
  siteSearch?: SiteSearchTool,
  fallbackKeywords: {
    ctee?: string[];
    businessToday?: string[];
  } = {},
) {
  return [
    createUdnSource({ siteSearch }),
    createMoneyUdnSource({ siteSearch }),
    createCteeSource({ siteSearch, fallbackKeywords: fallbackKeywords.ctee }),
    createBusinessTodaySource({
      siteSearch,
      fallbackKeywords: fallbackKeywords.businessToday,
    }),
    createBusinessWeeklySource({ siteSearch }),
    createChinaTimesSource(),
  ];
}

export const mediaSearchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅媒體",
    timeZone: "Asia/Taipei",
    sources: createMediaSources(),
  },
] as const;

export const defaultMediaSearchProfile = mediaSearchProfiles[0];
export const defaultMediaSourceIds = defaultMediaSearchProfile.sources
  .map(({ id }) => id)
  .filter((id) => id !== "ctee-news" && id !== "chinatimes-news");
