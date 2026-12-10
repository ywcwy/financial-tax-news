import { createUdnSource } from "./tools/media-search/udn.ts";
import { createMoneyUdnSource } from "./tools/media-search/money-udn.ts";
import { createCteeSource } from "./tools/media-search/ctee.ts";

export const mediaSearchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅媒體",
    timeZone: "Asia/Taipei",
    sources: [createUdnSource(), createMoneyUdnSource(), createCteeSource()],
  },
] as const;

export const defaultMediaSearchProfile = mediaSearchProfiles[0];
