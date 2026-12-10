import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultSearchProfile } from "./search-catalog.ts";
import { defaultMediaSearchProfile } from "./media-search-catalog.ts";
import { openSearchRuns } from "./search-runs.ts";
import { searchWindow } from "./search.ts";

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
  if (values.help) {
    const outputHint = `預設輸出到 output/${profileName}，只選部分來源時依來源 ID 建立子目錄。`;
    console.log(
      `${usage}\n未指定來源時搜尋所選設定的全部來源。媒體與官方來源分開執行及輸出。可重複使用 --source。\n可用來源：${profile.sources.map(({ id }) => id).join("、")}。\n時區為 ${profile.timeZone}，含起訖日。結束碼：0 完成、2 部分完成、1 指令或輸出錯誤。`,
    );
    console.log(outputHint);
    return;
  }
  const window = searchWindow(
    values.start ?? "",
    values.end ?? "",
    profile.timeZone,
  );
  const requestedSources = new Set(values.source);
  const selectedSourceIds = profile.sources
    .map(({ id }) => id)
    .filter((id) => !values.source || requestedSources.has(id));
  if (values.source && selectedSourceIds.length !== requestedSources.size) {
    throw new Error(
      `來源須為 ${profile.sources.map(({ id }) => id).join(" 或 ")}。`,
    );
  }
  const sourceDirectory =
    selectedSourceIds.length === profile.sources.length
      ? ""
      : selectedSourceIds.join("+");
  const directory =
    values.output === undefined
      ? resolve("output", profileName, sourceDirectory)
      : resolve(values.output);
  mkdirSync(directory, { recursive: true });
  const runs = openSearchRuns(directory, {
    sources: profile.sources,
    logProgress: console.log,
  });
  try {
    const { completion } = runs.submit(window, {
      sourceIds: values.source,
      exportDirectory: directory,
    });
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
