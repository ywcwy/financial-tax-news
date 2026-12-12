import { MOF_URL } from "./tools/paginated-listing/mof.ts";
import { LAW_URL } from "./tools/paginated-listing/law.ts";

export const formerSourceIds = new Set(["legacy", "news", "law"]);
const officialSources = new Map([
  [MOF_URL, { previousId: "news", currentId: "mof-news" }],
  [LAW_URL, { previousId: "law", currentId: "mof-law" }],
]);

export function publicationSourceId(
  source: { id?: string; url?: string } | undefined,
) {
  const id = source?.id;
  const known = source?.url ? officialSources.get(source.url) : undefined;
  if (known && (!id || id === "legacy" || id === known.previousId))
    return known.currentId;
  if (typeof id === "string" && id && !formerSourceIds.has(id)) return id;
}
