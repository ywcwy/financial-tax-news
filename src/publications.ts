import type { DatabaseSync } from "node:sqlite";
import type { SearchItem } from "./search.ts";
import { contentTags } from "./content-tags.ts";
import {
  businessTodayArticleId,
  businessWeeklyArchiveId,
  businessWeeklyOrigin,
  cteeArticleId,
} from "./tools/media-search/article-identities.ts";

export type PublicationItem = Pick<
  SearchItem,
  "url" | "title" | "description" | "publicationDate" | "keywordMatches"
> & { sourceId: string; isGovernment?: boolean };

export type PublicationObservations = {
  runId: string;
  startedAt: string | null;
  items: PublicationItem[];
};

export type PublicationHit = {
  sourceId: string;
  articleKey: string;
  title: string;
  url: string;
  publicationDate: string;
  keywords: string[];
  description?: string;
  contentTags?: string[];
};

export function publicationKey(href: string): string | undefined {
  const url = URL.parse(href);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return undefined;

  url.hash = "";
  const udn = ["udn.com", "www.udn.com", "money.udn.com"].includes(
    url.hostname,
  );
  for (const name of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(name) || (udn && name === "from"))
      url.searchParams.delete(name);
  }
  url.searchParams.sort();

  // Preserve extra, unrecognized parameters even on URLs with a known ID.
  if (url.searchParams.size === 1) {
    const [[name, value]] = [...url.searchParams];
    if (
      url.hostname === "www.mof.gov.tw" &&
      url.pathname.startsWith("/singlehtml/") &&
      name === "cntId" &&
      value
    )
      return `mof:${value}`;
    const archiveId =
      url.origin === businessWeeklyOrigin
        ? businessWeeklyArchiveId(url)
        : undefined;
    if (archiveId && /^\d+$/.test(archiveId))
      return `business-weekly:${archiveId}`;
  }
  if (!url.search) {
    const todayId = businessTodayArticleId(url);
    if (todayId) return `business-today:${todayId}`;
    const cteeId = cteeArticleId(url);
    if (cteeId) return `ctee:${cteeId}`;
  }
  return url.href;
}

export function preparePublicationWriter(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT INTO publications (source_id, article_key, title, url, publication_date, observed_at, observed_run_id, content_tags_checked, description)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id, article_key) DO NOTHING
  `);
  const update = db.prepare(`
    UPDATE publications
    SET title = ?, url = ?, publication_date = ?, observed_at = ?, observed_run_id = ?, content_tags_checked = ?, description = ?
    WHERE source_id = ? AND article_key = ?
      AND (observed_at, observed_run_id) < (?, ?)
  `);
  const recordHit = db.prepare(`
    INSERT INTO publication_hits (run_id, source_id, article_key, keywords)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (run_id, source_id, article_key) DO NOTHING
  `);
  const clearTags = db.prepare(
    "DELETE FROM publication_tags WHERE source_id = ? AND article_key = ?",
  );
  const recordTag = db.prepare(
    "INSERT INTO publication_tags (source_id, article_key, keyword) VALUES (?, ?, ?)",
  );

  return ({ runId, startedAt, items }: PublicationObservations) => {
    const hits = new Map<
      string,
      {
        key: string;
        item: PublicationItem;
        keywords: Set<string>;
      }
    >();
    let unresolved = 0;
    for (const item of items) {
      const key = publicationKey(item.url);
      if (!key || !item.sourceId) {
        unresolved++;
        continue;
      }
      const identity = JSON.stringify([item.sourceId, key]);
      let hit = hits.get(identity);
      if (!hit) {
        hit = { key, item, keywords: new Set() };
        hits.set(identity, hit);
      }
      for (const { keyword } of item.keywordMatches ?? []) {
        hit.keywords.add(keyword);
      }
    }

    // Legacy SQLite timestamps may omit fractional seconds.
    const timestamp = startedAt ? Date.parse(startedAt) : NaN;
    const time = Number.isFinite(timestamp)
      ? new Date(timestamp).toISOString()
      : "";
    let publicationsAdded = 0;
    let hitsAdded = 0;
    for (const { key, item, keywords } of hits.values()) {
      const { sourceId, title, url, publicationDate } = item;
      const description =
        typeof item.description === "string" ? item.description.trim() : "";
      const checked = Number(item.isGovernment !== undefined);
      const inserted = insert.run(
        sourceId,
        key,
        title,
        url,
        publicationDate,
        time,
        runId,
        checked,
        description,
      ).changes;
      publicationsAdded += Number(inserted);
      const updated =
        inserted ||
        update.run(
          title,
          url,
          publicationDate,
          time,
          runId,
          checked,
          description,
          sourceId,
          key,
          time,
          runId,
        ).changes;

      hitsAdded += Number(
        recordHit.run(runId, sourceId, key, JSON.stringify([...keywords]))
          .changes,
      );
      if (updated) {
        clearTags.run(sourceId, key);
        for (const keyword of item.isGovernment
          ? contentTags(title, item.description)
          : []) {
          recordTag.run(sourceId, key, keyword);
        }
      }
    }
    return {
      publicationsAdded,
      hitsAdded,
      matchedExisting: items.length - unresolved - publicationsAdded,
      unresolved,
    };
  };
}
