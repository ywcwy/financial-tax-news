import { createUdnSource } from "./tools/media-search/udn.ts";

export const mediaSearchProfiles = [
  {
    country: "TW",
    domain: "tax",
    name: "財稅媒體",
    timeZone: "Asia/Taipei",
    sources: [createUdnSource()],
  },
] as const;

export const defaultMediaSearchProfile = mediaSearchProfiles[0];
