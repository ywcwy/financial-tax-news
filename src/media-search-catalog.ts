import { createUdnSource } from "./tools/media-search/udn.ts";
import { createMoneyUdnSource } from "./tools/media-search/money-udn.ts";
import { createBusinessWeeklySource } from "./tools/media-search/business-weekly.ts";

export const mediaSearchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅媒體",
    timeZone: "Asia/Taipei",
    sources: [
      createUdnSource(),
      createMoneyUdnSource(),
      createBusinessWeeklySource(),
    ],
  },
] as const;

export const defaultMediaSearchProfile = mediaSearchProfiles[0];
