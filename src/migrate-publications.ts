import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  publicationKey,
  type PublicationObservations,
} from "./publications.ts";
import {
  outputs,
  readExport,
  readJsonExport,
  withArchive,
} from "./search-history.ts";
import { openSearchStore, type RunSummary } from "./storage.ts";
import { formerSourceIds, publicationSourceId } from "./publication-sources.ts";
import { isDate } from "./search.ts";

type SavedExport = {
  run: Pick<RunSummary, "runId" | "sources" | "startedAt">;
  artifacts: { json: string };
  sourceUrl?: string | null;
};

function observations({ run, artifacts, sourceUrl }: SavedExport) {
  const result = readExport(artifacts.json);
  if (!result || result.runId !== run.runId)
    throw new Error("搜尋執行 ID 不符或輸出格式無效");
  const savedItems = result.items ?? result.announcements ?? [];
  if (!Array.isArray(savedItems)) throw new Error("搜尋結果格式無效");

  const sources = [...run.sources, ...(result.sources ?? [])];
  const byId = new Map<string, Set<string>>();
  for (const source of sources) {
    const current = publicationSourceId(source);
    if (!current) continue;
    const candidates = byId.get(source.id) ?? new Set<string>();
    candidates.add(current);
    byId.set(source.id, candidates);
  }
  const ids = new Set(
    [...byId.values()].flatMap((candidates) => [...candidates]),
  );
  const runSourceIds = new Set(
    [
      publicationSourceId(result.source ?? undefined),
      publicationSourceId({ url: sourceUrl ?? undefined }),
    ].filter((id) => id !== undefined),
  );
  const single =
    ids.size === 1 && sources.every(({ id }) => byId.has(id))
      ? ids.values().next().value
      : undefined;
  const fromRun =
    sources.length === 0 && runSourceIds.size === 1
      ? runSourceIds.values().next().value
      : single;

  const items: PublicationObservations["items"] = [];
  for (const item of savedItems) {
    if (
      !item ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      typeof item.url !== "string" ||
      typeof item.publicationDate !== "string" ||
      !isDate(item.publicationDate) ||
      !publicationKey(item.url) ||
      (item.keywordMatches !== undefined &&
        (!Array.isArray(item.keywordMatches) ||
          item.keywordMatches.some(
            (match) => typeof match?.keyword !== "string",
          )))
    )
      continue;
    const rawId = item.source?.id;
    const explicit = publicationSourceId(item.source);
    const candidates = rawId ? byId.get(rawId) : undefined;
    if (
      candidates &&
      (candidates.size > 1 || (explicit && !candidates.has(explicit)))
    )
      continue;
    if (explicit && sources.length && !ids.has(explicit)) continue;
    if (rawId && formerSourceIds.has(rawId) && item.source?.url && !explicit)
      continue;
    const sourceId =
      explicit ??
      candidates?.values().next().value ??
      (!rawId || rawId === "legacy" ? fromRun : undefined);
    if (sourceId) items.push({ ...item, sourceId });
  }
  return {
    runId: run.runId,
    startedAt: run.startedAt,
    items,
    unresolved: savedItems.length - items.length,
  };
}

async function migrate(
  database: string,
  outputDirectory: string,
  apply: boolean,
) {
  // A preview uses the same constraints and writes on a disposable snapshot.
  // SQLite's backup includes committed transactions still in the WAL.
  const preview = apply
    ? undefined
    : mkdtempSync(join(tmpdir(), "tax-publications-"));
  const destination = preview ? join(preview, "search.sqlite") : database;
  try {
    if (preview && existsSync(database)) {
      const original = new DatabaseSync(database, { readOnly: true });
      try {
        await backup(original, destination);
      } finally {
        original.close();
      }
    } else if (apply) {
      mkdirSync(dirname(database), { recursive: true });
    }

    const store = openSearchStore(destination);
    try {
      const runs = new Map<string, ReturnType<typeof observations>>();
      const issues: string[] = [];
      const onError = (where: string, error: unknown) =>
        issues.push(`${where}: ${String(error)}`);
      function addExport(saved: SavedExport) {
        if (runs.has(saved.run.runId)) return;
        try {
          runs.set(saved.run.runId, observations(saved));
        } catch (error) {
          onError(saved.run.runId, error);
        }
      }
      function addStore(
        reader: Pick<typeof store, "listRuns" | "getRun" | "getArtifacts">,
      ) {
        for (const run of reader.listRuns()) {
          if (runs.has(run.runId)) continue;
          const artifacts = reader.getArtifacts(run.runId);
          if (artifacts)
            addExport({
              run,
              artifacts,
              sourceUrl: run.sources.length
                ? undefined
                : reader.getRun(run.runId)?.sourceUrl,
            });
        }
      }
      addStore(store);
      const archives = [...outputs(outputDirectory, onError)];
      for (const { database: archive } of archives) {
        if (!archive || resolve(archive) === database) continue;
        try {
          withArchive(archive, addStore);
        } catch (error) {
          onError(archive, error);
        }
      }
      for (const { export: path } of archives) {
        if (!path) continue;
        try {
          const standalone = readJsonExport(path);
          if (!standalone) issues.push(`無法辨識搜尋輸出 ${path}`);
          else addExport(standalone);
        } catch (error) {
          onError(path, error);
        }
      }

      const summary = {
        runs: runs.size,
        publicationsAdded: 0,
        hitsAdded: 0,
        matchedExisting: 0,
        unresolved: 0,
        issues,
      };
      const orderedRuns = [...runs.values()];
      const writes = store.importPublications(orderedRuns);
      for (const [index, run] of orderedRuns.entries()) {
        const write = writes[index];
        const unresolved = run.unresolved + write.unresolved;
        summary.publicationsAdded += write.publicationsAdded;
        summary.hitsAdded += write.hitsAdded;
        summary.matchedExisting += write.matchedExisting;
        summary.unresolved += unresolved;
        if (unresolved) issues.push(`${run.runId}: ${unresolved} 筆無法對應`);
      }
      return summary;
    } finally {
      store.close();
    }
  } finally {
    if (preview) rmSync(preview, { recursive: true, force: true });
  }
}

try {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log("npm run migrate:publications [-- --apply]");
  } else {
    const summary = await migrate(
      resolve(process.env.DATA_DIR ?? "data", "search.sqlite"),
      resolve(process.env.OUTPUT_DIR ?? "output"),
      values.apply ?? false,
    );
    console.log(JSON.stringify(summary, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
