import type { NewsFilterRules } from "./news-filter-rules.ts";

export type NewExclusionTag = { name: string; description: string };

export type ExclusionTagSuggestion =
  | ({
      kind: "existing";
      reason: string;
      proposedDescription?: string;
    } & NewExclusionTag)
  | ({ kind: "new"; reason: string } & NewExclusionTag)
  | { kind: "none" };

export function matchingExclusionTag(names: string[], name: string) {
  const normalized = name.trim().normalize("NFKC").toLowerCase();
  return names.find(
    (candidate) => candidate.normalize("NFKC").toLowerCase() === normalized,
  );
}

export function newExclusionTag(value: unknown): NewExclusionTag | undefined {
  if (!value || typeof value !== "object") return;
  const { name, description } = value as Partial<NewExclusionTag>;
  if (typeof name !== "string" || typeof description !== "string") return;
  const cleanName = name.trim();
  const cleanDescription = description.trim();
  if (
    !cleanName ||
    cleanName.length > 40 ||
    /[\r\n\t]/.test(cleanName) ||
    !cleanDescription ||
    cleanDescription.length > 300
  )
    return;
  return { name: cleanName, description: cleanDescription };
}

export function exclusionTagSuggestion(
  value: unknown,
  rules: NewsFilterRules,
): ExclusionTagSuggestion | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, name, reason } = value as Partial<
    NewExclusionTag & { kind: string; reason: string }
  >;
  if (kind === "none") return { kind };
  if (
    typeof name !== "string" ||
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.trim().length > 300
  )
    return;
  const existing = matchingExclusionTag(Object.keys(rules.tags), name);
  const tag = newExclusionTag(value);
  if ((kind === "existing" || kind === "new") && existing)
    return {
      kind: "existing",
      name: existing,
      description: rules.tags[existing],
      reason: reason.trim(),
      proposedDescription: tag?.description,
    };
  if (kind === "new" && tag) return { kind, ...tag, reason: reason.trim() };
}
