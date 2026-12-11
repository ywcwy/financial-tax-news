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
import { MOF_URL } from "./tools/paginated-listing/mof.ts";
import { LAW_URL } from "./tools/paginated-listing/law.ts";

type SavedExport = {
  run: Pick<RunSummary, "runId" | "sources" | "startedAt">;
  artifacts: { json: string };
  sourceUrl?: string | null;
};

const formerSourceIds = new Set(["legacy", "news", "law"]);
const officialSources = new Map([
  [MOF_URL, { previousId: "news", currentId: "mof-news" }],
  [LAW_URL, { previousId: "law", currentId: "mof-law" }],
]);

function currentSource(source: { id?: string; url?: string } | undefined) {
  const id = source?.id;
  const known = source?.url ? officialSources.get(source.url) : undefined;
  if (known && (!id || id === "legacy" || id === known.previousId))
    return known.currentId;
  if (typeof id === "string" && id && !formerSourceIds.has(id)) return id;
}

function observations({ run, artifacts, sourceUrl }: SavedExport) {
  const result = readExport(artifacts.json);
  if (!result || result.runId !== run.runId)
    throw new Error("搜尋執行 ID 不符或輸出格式無效");
  const savedItems = result.items ?? result.announcements ?? [];
  if (!Array.isArray(savedItems)) throw new Error("搜尋結果格式無效");

  const sources = [...run.sources, ...(result.sources ?? [])];
  const byId = new Map<string, string>();
  for (const source of sources) {
    const current = currentSource(source);
    if (current) byId.set(source.id, current);
  }
  const ids = new Set(byId.values());
  const single =
    ids.size === 1 && sources.every(({ id }) => byId.has(id))
      ? ids.values().next().value
      : undefined;
  const fromRun =
    sources.length === 0
      ? (currentSource(result.source ?? undefined) ??
        currentSource({ url: sourceUrl ?? undefined }))
      : single;

  const items: PublicationObservations["items"] = [];
  for (const item of savedItems) {
    if (
      !item ||
      typeof item.title !== "string" ||
      typeof item.url !== "string" ||
      typeof item.publicationDate !== "string" ||
      !publicationKey(item.url) ||
      (item.keywordMatches !== undefined &&
        (!Array.isArray(item.keywordMatches) ||
          item.keywordMatches.some(
            (match) => typeof match?.keyword !== "string",
          )))
    )
      continue;
    const sourceId =
      currentSource(item.source) ??
      (item.source?.id ? byId.get(item.source.id) : fromRun);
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
      const saved = new Map<string, SavedExport>();
      const issues: string[] = [];
      const onError = (where: string, error: unknown) =>
        issues.push(`${where}: ${String(error)}`);
      function addStore(
        reader: Pick<typeof store, "listRuns" | "getRun" | "getArtifacts">,
      ) {
        for (const run of reader.listRuns()) {
          if (saved.has(run.runId)) continue;
          const artifacts = reader.getArtifacts(run.runId);
          if (artifacts)
            saved.set(run.runId, {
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
          else if (!saved.has(standalone.run.runId))
            saved.set(standalone.run.runId, standalone);
        } catch (error) {
          onError(path, error);
        }
      }

      const runs: ReturnType<typeof observations>[] = [];
      for (const entry of saved.values()) {
        try {
          runs.push(observations(entry));
        } catch (error) {
          onError(entry.run.runId, error);
        }
      }

      const summary = {
        runs: runs.length,
        publicationsAdded: 0,
        hitsAdded: 0,
        matchedExisting: 0,
        unresolved: 0,
        issues,
      };
      const writes = store.importPublications(runs);
      for (const [index, run] of runs.entries()) {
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
