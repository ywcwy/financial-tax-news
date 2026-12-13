import { uniqueMediaKeywords } from "./media-search-settings.ts";

const keywords = uniqueMediaKeywords().map(({ keyword }) => keyword);

export function contentTags(title: string, description?: string) {
  const text = `${title}\n${description ?? ""}`.normalize("NFKC").toUpperCase();
  const occurrences = keywords.flatMap((keyword) => {
    const matches = [];
    const term = keyword.toUpperCase();
    const acronym = /^[A-Z]+$/.test(term);
    for (
      let start = text.indexOf(term);
      start !== -1;
      start = text.indexOf(term, start + 1)
    ) {
      const end = start + term.length;
      if (
        acronym &&
        /[A-Z0-9]/.test((text[start - 1] ?? "") + (text[end] ?? ""))
      )
        continue;
      matches.push({ keyword, start, end });
    }
    return matches;
  });

  return [
    ...new Set(
      occurrences
        .filter(
          ({ start, end }) =>
            !occurrences.some(
              (other) =>
                other.start <= start &&
                other.end >= end &&
                (other.start < start || other.end > end),
            ),
        )
        .map(({ keyword }) => keyword),
    ),
  ];
}
