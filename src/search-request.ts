import {
  mediaSearchTopics,
  uniqueMediaKeywords,
  type MediaSearchTopic,
} from "./media-search-settings.ts";
import type { SearchWindow } from "./search.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

export function selectSearchSources(
  catalog: readonly SourceDefinition[],
  enabled: readonly SourceDefinition[],
  defaults: readonly SourceDefinition[],
  sourceIds: unknown,
) {
  if (sourceIds === undefined) {
    return defaults.length
      ? { kind: "selected" as const, sources: defaults }
      : { kind: "no_defaults" as const };
  }
  if (
    !Array.isArray(sourceIds) ||
    !sourceIds.length ||
    sourceIds.some((id) => typeof id !== "string")
  ) {
    return { kind: "invalid_selection" as const };
  }

  const requested = new Set<string>(sourceIds);
  const registered = new Set(catalog.map(({ id }) => id));
  const active = new Set(enabled.map(({ id }) => id));
  const unavailable = [...requested]
    .filter((id) => !active.has(id) || !registered.has(id))
    .map((id) => ({ id, kind: registered.has(id) ? "disabled" : "unknown" }));
  if (unavailable.length) return { kind: "unavailable" as const, unavailable };
  return {
    kind: "selected" as const,
    sources: enabled.filter(({ id }) => requested.has(id)),
  };
}

const knownKeywords = new Set(
  uniqueMediaKeywords().map(({ keyword }) => keyword),
);

export function isConfiguredMediaKeyword(keyword: unknown): keyword is string {
  return typeof keyword === "string" && knownKeywords.has(keyword);
}

export function prepareSearchRequest(
  window: SearchWindow,
  sources: readonly SourceDefinition[],
  mediaSelection?: { keywords: unknown },
) {
  let mediaTopics: readonly MediaSearchTopic[] | undefined;
  if (
    mediaSelection &&
    sources.some(({ publisher }) => publisher.kind === "media")
  ) {
    const { keywords } = mediaSelection;
    if (!Array.isArray(keywords) || !keywords.length) {
      throw new Error("選擇媒體來源時，請勾選至少一個關鍵字。");
    }
    if (!keywords.every(isConfiguredMediaKeyword)) {
      throw new Error("搜尋關鍵字須來自媒體搜尋設定。");
    }
    const chosen = new Set(keywords);
    mediaTopics = mediaSearchTopics.map((topic) => ({
      ...topic,
      keywords: topic.keywords.filter((keyword) => chosen.has(keyword)),
    }));
  }
  for (const source of sources) source.validateWindow?.(window);
  return { window, sources, mediaTopics };
}
