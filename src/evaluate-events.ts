import { mkdirSync, writeFileSync } from "node:fs";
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
  const json = join(destination, "event-evaluation.json");
  const markdown = join(destination, "event-evaluation.md");
  mkdirSync(destination, { recursive: true });
  writeFileSync(json, JSON.stringify(report, null, 2) + "\n");
  writeFileSync(markdown, evaluationMarkdown(report));
  console.log(markdown);
  console.log(json);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
