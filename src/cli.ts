import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import { defaultSearchProfile } from "./search-catalog.ts";
import {
  createMediaSources,
  defaultMediaSearchProfile,
} from "./media-search-catalog.ts";
import {
  isConfiguredMediaKeyword,
  prepareSearchRequest,
  selectSearchSources,
} from "./search-request.ts";
import { openSearchRuns } from "./search-runs.ts";
import { searchWindow } from "./search.ts";
import { createEndpointSiteSearch } from "./tools/site-search.ts";
import { enabledSources } from "./source-switches.ts";
import type { SourceDefinition } from "./tools/search-tool.ts";

const usage =
  "npm run search -- --start YYYY-MM-DD --end YYYY-MM-DD [--profile official|media] [--source ID ...] [--output directory]";

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      start: { type: "string" },
      end: { type: "string" },
      profile: { type: "string" },
      source: { type: "string", multiple: true },
      output: { type: "string" },
      "site-search-endpoint": { type: "string" },
      "ctee-fallback-keyword": { type: "string", multiple: true },
      "businesstoday-fallback-keyword": { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  const profileName = values.profile ?? "official";
  const profile =
    profileName === "official"
      ? defaultSearchProfile
      : profileName === "media"
        ? defaultMediaSearchProfile
        : null;
  if (!profile) throw new Error("搜尋設定須為 official 或 media。");
  const registeredSources = new Set<string>(
    profile.sources.map(({ id }) => id),
  );
  const activeSources = enabledSources<SourceDefinition>(profile.sources);
  const enabledIds = activeSources.map(({ id }) => id);
  if (values.help) {
    const outputHint = `預設輸出到 output/${profileName}，只選部分來源時依來源 ID 建立子目錄。`;
    const disabledIds = [...registeredSources].filter(
      (id) => !enabledIds.includes(id),
    );
    console.log(
      `${usage}\n媒體與官方來源分開執行及輸出。可重複使用 --source 選取已啟用的來源。\n已啟用來源：${enabledIds.join("、") || "無"}。\n已停用來源：${disabledIds.join("、") || "無"}。\n來源開關設定於 search-sources.json。\n時區為 ${profile.timeZone}，含起訖日。結束碼：0 完成、2 部分完成、1 指令或輸出錯誤。`,
    );
    console.log(outputHint);
    if (profileName === "media") {
      console.log(
        "中時新聞網啟用後可用 --source chinatimes-news 選取，需設定 FNA_KEY，時間窗最多七天。",
      );
      console.log(
        "媒體補查：--site-search-endpoint URL [--ctee-fallback-keyword 關鍵字 ...] [--businesstoday-fallback-keyword 關鍵字 ...]",
      );
    }
    return;
  }
  const window = searchWindow(
    values.start ?? "",
    values.end ?? "",
    profile.timeZone,
  );
  const selection = selectSearchSources(
    profile.sources,
    activeSources,
    activeSources,
    values.source,
  );
  if (selection.kind === "unavailable") {
    const unknown = selection.unavailable
      .filter(({ kind }) => kind === "unknown")
      .map(({ id }) => id);
    if (unknown.length) {
      throw new Error(`此搜尋設定沒有來源 ${unknown.join("、")}。`);
    }
    const disabled = selection.unavailable.map(({ id }) => id);
    throw new Error(
      `搜尋來源 ${disabled.join("、")} 已停用。請先調整來源開關。`,
    );
  }
  if (selection.kind !== "selected") {
    throw new Error("此搜尋設定沒有啟用的來源。");
  }
  const prepared = prepareSearchRequest(window, selection.sources);
  const selectedSourceIds = prepared.sources.map(({ id }) => id);
  if (selectedSourceIds.includes("chinatimes-news")) {
    if (process.env.FNA_KEY === undefined) {
      try {
        loadEnvFile(".env");
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )) {
          throw new Error("無法讀取專案的 .env。請確認檔案可讀取。");
        }
      }
    }
  }
  const endpoint = values["site-search-endpoint"];
  const fallbackSources = [
    {
      id: "ctee-news",
      option: "ctee-fallback-keyword",
    },
    {
      id: "businesstoday-news",
      option: "businesstoday-fallback-keyword",
    },
  ] as const;
  if (endpoint !== undefined && profileName !== "media") {
    throw new Error("--site-search-endpoint 須搭配媒體搜尋設定。");
  }
  for (const { id, option } of fallbackSources) {
    const keywords = values[option];
    if (!keywords) continue;
    if (endpoint === undefined || !selectedSourceIds.includes(id))
      throw new Error(
        `--${option} 須搭配 ${id} 來源及 --site-search-endpoint。`,
      );
    if (!keywords.every(isConfiguredMediaKeyword))
      throw new Error("補查關鍵字須來自媒體搜尋設定。");
  }
  const siteSearch =
    endpoint === undefined ? undefined : createEndpointSiteSearch(endpoint);
  let sources = prepared.sources;
  if (siteSearch) {
    const configured = createMediaSources(siteSearch, {
      ctee: values["ctee-fallback-keyword"],
      businessToday: values["businesstoday-fallback-keyword"],
    });
    const byId = new Map(configured.map((source) => [source.id, source]));
    sources = sources.map((source) => byId.get(source.id) ?? source);
  }
  const sourceDirectory =
    selectedSourceIds.length === enabledIds.length
      ? ""
      : selectedSourceIds.join("+");
  const directory =
    values.output === undefined
      ? resolve(
          process.env.OUTPUT_DIR ?? "output",
          profileName,
          sourceDirectory,
        )
      : resolve(values.output);
  const dataDirectory = resolve(process.env.DATA_DIR ?? "data");
  mkdirSync(directory, { recursive: true });
  mkdirSync(dataDirectory, { recursive: true });
  const runs = openSearchRuns(dataDirectory, {
    origin: "cli",
    logProgress: console.log,
  });
  try {
    const { completion } = runs.submitPrepared(
      { ...prepared, sources },
      { exportDirectory: directory },
    );
    const results = await completion;
    const status = results.status === "complete" ? "完成" : "部分完成";
    console.log(
      `${status}：${results.items.length} 筆結果，${results.followUps.length} 項待補查。輸出：${directory}`,
    );
    if (results.status === "partial") process.exitCode = 2;
  } finally {
    runs.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(usage);
  process.exitCode = 1;
}
