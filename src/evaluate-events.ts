import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readFinalizedEvaluationBatch } from "./evaluation-batches.ts";
import { evaluateBatches } from "./event-evaluation.ts";
import { evaluationMarkdown } from "./evaluation-markdown.ts";
import { runIdPattern } from "./search-history.ts";

const usage =
  "npm run evaluate:events -- <門檻調整批次 ID> <獨立驗證批次 ID> [--output <報表目錄>]";

async function main() {
  const { values, positionals } = parseArgs({
    options: { output: { type: "string" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const idPattern = new RegExp(`^${runIdPattern}$`);
  if (
    positionals.length !== 2 ||
    !positionals.every((id) => idPattern.test(id))
  ) {
    throw new Error(`請指定兩個定版批次 ID。\n${usage}`);
  }

  const [adjustmentId, validationId] = positionals;
  const directory = resolve(process.env.OUTPUT_DIR ?? "output");
  const adjustment = readFinalizedEvaluationBatch(directory, adjustmentId);
  if (!adjustment)
    throw new Error(`門檻調整批次不存在或尚未定版（${adjustmentId}）。`);
  const validation = readFinalizedEvaluationBatch(directory, validationId);
  if (!validation)
    throw new Error(`獨立驗證批次不存在或尚未定版（${validationId}）。`);

  const report = await evaluateBatches(adjustment, validation);
  const destination = resolve(
    values.output ??
      join(directory, "evaluations", `${adjustmentId}-${validationId}`),
  );
  const outputs = [
    ["event-evaluation.md", evaluationMarkdown(report)],
    ["event-evaluation.json", JSON.stringify(report, null, 2) + "\n"],
  ];
  mkdirSync(destination, { recursive: true });
  const staging = mkdtempSync(join(destination, ".event-evaluation-"));
  try {
    for (const [name, content] of outputs) {
      const path = join(destination, name);
      const target = lstatSync(path, { throwIfNoEntry: false });
      if (target && !target.isFile() && !target.isSymbolicLink()) {
        throw new Error(`報表路徑不是可覆寫的檔案（${path}）。`);
      }
      writeFileSync(join(staging, name), content, { flag: "wx" });
    }
    for (const [name] of outputs)
      renameSync(join(staging, name), join(destination, name));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  for (const [name] of outputs) console.log(join(destination, name));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
