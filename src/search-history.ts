import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { publicationSourceId } from "./publication-sources.ts";
import { publicationKey, type PublicationHit } from "./publications.ts";
import type { FollowUp, SearchItem, SearchWindow } from "./search.ts";
import { readSearchStore, type RunSummary } from "./storage.ts";
import type { RunSource } from "./tools/search-tool.ts";
import { contentTags as findContentTags } from "./content-tags.ts";

export const runIdPattern = "[a-f0-9-]{36}";
const runIdRegex = new RegExp(`^${runIdPattern}$`);

type StoredSource = RunSource & {
  status: string;
  stopReason?: string | null;
};

type StoredItem = SearchItem & {
  source?: Omit<RunSource, "publisher">;
  governmentDepartment?: string | null;
};

type ExportResults = {
  runId: string;
  window: SearchWindow;
  status: string;
  stopReason?: string | null;
  source?: { name: string; url: string } | null;
  sources?: StoredSource[];
  items?: StoredItem[];
  announcements?: StoredItem[];
  followUps?: (FollowUp & {
    sourceId?: string;
    announcement?: FollowUp["item"];
  })[];
};

export function readExport(json: string): ExportResults | undefined {
  const data = JSON.parse(json) as Partial<ExportResults> | null;
  if (
    typeof data?.runId === "string" &&
    runIdRegex.test(data.runId) &&
    typeof data.window?.start === "string" &&
    typeof data.window.end === "string" &&
    typeof data.window.timeZone === "string" &&
    typeof data.status === "string"
  )
    return data as ExportResults;
}

function exportSources(data: ExportResults | undefined): StoredSource[] {
  if (data?.sources?.length) return data.sources;
  if (!data?.source) return [];
  return [
    {
      ...data.source,
      id: "legacy",
      publisher: null,
      status: data.status,
      stopReason: data.stopReason,
    },
  ];
}

export function resultView(
  json: string | undefined,
  hits: PublicationHit[],
  runSources: RunSummary["sources"],
  withDescriptions = false,
) {
  const data = json === undefined ? undefined : readExport(json);
  const sources = exportSources(data);
  const bySource = new Map(sources.map((source) => [source.id, source]));
  const articles = new Map<
    string,
    Omit<StoredItem, "keywordMatches"> & {
      keywords: string[];
      contentTags: string[];
    }
  >();
  for (const item of data?.items ?? data?.announcements ?? []) {
    const source = item.source ?? sources[0];
    const publisher =
      item.publisher ??
      (source && bySource.get(source.id)?.publisher) ??
      (item.governmentDepartment
        ? { kind: "government" as const, name: item.governmentDepartment }
        : undefined);
    const { keywordMatches, ...fields } = item;
    const key = JSON.stringify([
      source?.id,
      publicationKey(item.url) ?? item.url,
    ]);
    const previous = articles.get(key);
    if (previous) {
      previous.keywords = [
        ...new Set([
          ...previous.keywords,
          ...(keywordMatches ?? []).map(({ keyword }) => keyword),
        ]),
      ];
    } else {
      articles.set(key, {
        ...fields,
        source,
        publisher,
        contentTags:
          publisher?.kind === "government"
            ? findContentTags(item.title, item.description)
            : [],
        keywords: [
          ...new Set((keywordMatches ?? []).map(({ keyword }) => keyword)),
        ],
      });
    }
  }
  const snapshotItems = [...articles.values()];
  const hitSources = new Map(
    [...sources, ...runSources].map((source) => [
      publicationSourceId(source),
      source,
    ]),
  );
  const singleSource = runSources.length === 1 ? runSources[0] : undefined;
  const snapshotsByPublication = new Map(
    snapshotItems.map((item) => [
      JSON.stringify([
        publicationSourceId(item.source) ??
          (!item.source || item.source.id === "legacy"
            ? publicationSourceId(singleSource)
            : undefined),
        publicationKey(item.url),
      ]),
      item,
    ]),
  );
  return {
    items: hits.length
      ? hits.map(
          ({
            sourceId,
            articleKey,
            title,
            url,
            publicationDate,
            keywords,
            description,
            contentTags,
          }) => {
            const snapshot = snapshotsByPublication.get(
              JSON.stringify([sourceId, articleKey]),
            );
            const publisher =
              snapshot?.publisher ?? bySource.get(sourceId)?.publisher;
            return {
              title,
              url,
              publicationDate,
              keywords,
              ...(withDescriptions && {
                description:
                  description ??
                  (snapshot?.title === title
                    ? snapshot.description
                    : undefined),
              }),
              contentTags:
                contentTags ??
                (publisher?.kind === "government"
                  ? findContentTags(title)
                  : []),
              source: snapshot?.source ?? hitSources.get(sourceId),
              publisher,
              dateBasis:
                snapshot?.publicationDate === publicationDate
                  ? snapshot.dateBasis
                  : undefined,
            };
          },
        )
      : snapshotItems,
    followUps: (data?.followUps ?? []).map(
      ({ announcement, item = announcement, ...followUp }) => ({
        ...followUp,
        item,
      }),
    ),
  };
}

export function* outputs(
  directory: string,
  onError = (path: string, error: unknown) =>
    console.warn("Could not read CLI search directory", path, error),
): Generator<{ database?: string; export?: string }> {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      onError(directory, error);
    }
    return;
  }
  const files = new Set(
    entries.filter((entry) => entry.isFile()).map(({ name }) => name),
  );
  const database = files.has("search.sqlite")
    ? join(directory, "search.sqlite")
    : undefined;
  const json = files.has("search-results.json")
    ? join(directory, "search-results.json")
    : undefined;
  if (database || json) yield { database, export: json };
  for (const entry of entries) {
    if (entry.isDirectory())
      yield* outputs(join(directory, entry.name), onError);
  }
}

export function withArchive<T>(
  path: string,
  read: (store: ReturnType<typeof readSearchStore>) => T,
) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 250;");
    return read(readSearchStore(db));
  } finally {
    db.close();
  }
}

export function readJsonExport(path: string) {
  const json = readFileSync(path, "utf8");
  const data = readExport(json);
  if (!data) return undefined;
  const { runId, window, status, stopReason = null } = data;
  return {
    run: {
      runId,
      window,
      status,
      stopReason,
      startedAt: null,
      sources: exportSources(data),
    },
    artifacts: { json },
  };
}

type HistoryStore = ReturnType<typeof readSearchStore>;

function savedRuns(store: Pick<HistoryStore, "listRuns" | "getArtifacts">) {
  return store.listRuns().map((run) => {
    if (run.sources.length) return run;
    const artifacts = store.getArtifacts(run.runId);
    if (!artifacts) return run;
    return {
      ...run,
      sources: exportSources(readExport(artifacts.json)),
    };
  });
}

export function searchHistory(outputDirectory: string, service: HistoryStore) {
  function listRuns() {
    const runs = new Map(savedRuns(service).map((run) => [run.runId, run]));
    const jsonOnly = new Map<string, RunSummary>();
    for (const output of outputs(outputDirectory)) {
      if (output.database) {
        try {
          for (const run of withArchive(output.database, savedRuns)) {
            if (!runs.has(run.runId)) runs.set(run.runId, run);
          }
        } catch (error) {
          console.warn(
            "Could not read CLI search database",
            output.database,
            error,
          );
        }
      }
      if (output.export) {
        try {
          const archive = readJsonExport(output.export);
          if (archive) jsonOnly.set(archive.run.runId, archive.run);
        } catch (error) {
          console.warn(
            "Could not read CLI search export",
            output.export,
            error,
          );
        }
      }
    }
    for (const [id, run] of jsonOnly) {
      if (!runs.has(id)) runs.set(id, run);
    }
    return [...runs.values()]
      .sort(
        (a, b) =>
          (b.startedAt ? Date.parse(b.startedAt) : 0) -
          (a.startedAt ? Date.parse(a.startedAt) : 0),
      )
      .map((run) => ({
        ...run,
        sources: run.sources.map((source) => {
          const historySourceId = publicationSourceId(source);
          return historySourceId && historySourceId !== source.id
            ? { ...source, historySourceId }
            : source;
        }),
      }));
  }

  function getRun(id: string) {
    const current = service.getRun(id);
    if (current)
      return {
        run: current,
        artifacts: service.getArtifacts(id),
        isService: true,
      };
    let fallback: ReturnType<typeof readJsonExport>;
    for (const output of outputs(outputDirectory)) {
      if (output.database) {
        try {
          const archived = withArchive(output.database, (db) => {
            const run = db.getRun(id);
            if (!run) return undefined;
            const artifacts = db.getArtifacts(id);
            return { run, artifacts };
          });
          if (archived) {
            const { run, artifacts } = archived;
            const savedSources = artifacts
              ? exportSources(readExport(artifacts.json))
              : [];
            return {
              run: {
                ...run,
                sources: run.sources.length ? run.sources : savedSources,
              },
              artifacts,
              isService: false,
            };
          }
        } catch (error) {
          console.warn(
            "Could not read CLI search database",
            output.database,
            error,
          );
        }
      }
      if (!fallback && output.export) {
        try {
          const archive = readJsonExport(output.export);
          if (archive?.run.runId === id) fallback = archive;
        } catch (error) {
          console.warn(
            "Could not read CLI search export",
            output.export,
            error,
          );
        }
      }
    }
    if (fallback) return { ...fallback, isService: false };
  }

  return { listRuns, getRun };
}
