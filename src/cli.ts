import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultSearchProfile } from "./search-catalog.ts";
import { openSearchRuns } from "./search-runs.ts";
import { searchWindow } from "./search.ts";

const usage =
  "npm run search -- --start YYYY-MM-DD --end YYYY-MM-DD [--source ID ...] [--output output]";

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      start: { type: "string" },
      end: { type: "string" },
      source: { type: "string", multiple: true },
      output: { type: "string", default: "output" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      `${usage}\n未指定來源時搜尋全部來源。可重複使用 --source。\n可用來源：${defaultSearchProfile.sources.map(({ id }) => id).join("、")}。\n時區為 ${defaultSearchProfile.timeZone}，含起訖日。結束碼：0 完成、2 部分完成、1 指令或輸出錯誤。`,
    );
    return;
  }
  const window = searchWindow(
    values.start ?? "",
    values.end ?? "",
    defaultSearchProfile.timeZone,
  );
  const directory = resolve(values.output);
  mkdirSync(directory, { recursive: true });
  const runs = openSearchRuns(directory);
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
