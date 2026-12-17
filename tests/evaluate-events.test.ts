import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  adjustmentSample,
  seedEvaluation,
  validationSample,
  type Sample,
} from "./fixtures/event-evaluation.ts";

function evaluate(t: TestContext, adjustment: Sample[], validation: Sample[]) {
  const directory = mkdtempSync(
    join(tmpdir(), "financial-tax-news-evaluation-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ids = seedEvaluation(directory, adjustment, validation);
  const destination = join(directory, "report");
  const run = () => {
    execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        fileURLToPath(new URL("../src/evaluate-events.ts", import.meta.url)),
        ids.adjustmentId,
        ids.validationId,
        "--output",
        destination,
      ],
      { env: { ...process.env, OUTPUT_DIR: directory, GEMINI_API_KEY: "" } },
    );
    return {
      json: readFileSync(join(destination, "event-evaluation.json"), "utf8"),
      markdown: readFileSync(join(destination, "event-evaluation.md"), "utf8"),
    };
  };
  return { ids, run };
}

test("chooses the threshold on the adjustment batch and reports validation mistakes offline", (t) => {
  const { ids, run } = evaluate(t, adjustmentSample, validationSample);
  const report = run();
  assert.deepEqual(run(), report);
  const data = JSON.parse(report.json);
  assert.equal(data.model, "synthetic-vectors");
  assert.equal(data.adjustment.id, ids.adjustmentId);
  assert.equal(data.validation.id, ids.validationId);
  assert.equal(data.threshold.selected, 0);
  assert.equal(data.threshold.applied, 0);
  assert.equal(data.adjustment.originalUnavailable, 1);
  assert.deepEqual(data.validation.hierarchical.metrics, {
    mergePrecision: { numerator: 0, denominator: 1, value: 0 },
    sameEventRecall: { numerator: 0, denominator: 1, value: 0 },
    singletonRetention: { numerator: 0, denominator: 1, value: 0 },
  });
  assert.equal(data.validation.status, "below-target");
  assert.deepEqual(
    data.validation.hierarchical.falseMerges[0].map(
      ({ title }: { title: string }) => title,
    ),
    ["年度說明", "另一件事"],
  );
  assert.deepEqual(
    data.validation.hierarchical.falseSplits[0].map(
      ({ title }: { title: string }) => title,
    ),
    ["年度說明", "同一說明的媒體報導"],
  );
  assert.match(report.markdown, /https:\/\/example\.com\/validation\/0/);
  assert.match(report.markdown, /低於 95%/);
});

test("can choose a distance from the data and maximize recovered pairs among qualifying thresholds", (t) => {
  const { run } = evaluate(
    t,
    [
      ["甲之一", "甲", [1, 0]],
      ["甲之二", "甲", [1, 0]],
      ["甲之三", "甲", [0.8, 0.6]],
      ["乙", "乙", [-1, 0]],
    ],
    validationSample,
  );
  const report = JSON.parse(run().json);
  assert.ok(Math.abs(report.threshold.selected - 0.2) < 1e-10);
  assert.deepEqual(report.adjustment.hierarchical.metrics.sameEventRecall, {
    numerator: 3,
    denominator: 3,
    value: 1,
  });
});

test("labels evidence as insufficient when neither batch has a human same-event pair", (t) => {
  const { run } = evaluate(
    t,
    [
      ["甲", "甲", [1, 0]],
      ["乙", "乙", [0, 1]],
    ],
    [
      ["丙", "丙", [1, 0]],
      ["丁", "丁", [0, 1]],
    ],
  );
  const { json, markdown } = run();
  const report = JSON.parse(json);
  assert.equal(report.threshold.selected, null);
  assert.equal(report.threshold.applied, 0.15);
  assert.equal(report.threshold.fallbackReason, "no-human-pairs");
  assert.equal(report.validation.status, "insufficient-evidence");
  assert.deepEqual(report.validation.hierarchical.metrics.mergePrecision, {
    numerator: 0,
    denominator: 0,
    value: null,
  });
  assert.deepEqual(report.validation.kMeans.metrics.singletonRetention, {
    numerator: 2,
    denominator: 2,
    value: 1,
  });
  assert.match(markdown, /0 \/ 0（無法計算）/);
});

test("reports no predicted merges separately from no threshold meeting the target", (t) => {
  const { run } = evaluate(
    t,
    [
      ["甲之一", "甲", [1, 0]],
      ["甲之二", "甲", [1, 0]],
      ["乙", "乙", [1, 0]],
    ],
    [
      ["丙之一", "丙", [1, 0]],
      ["丙之二", "丙", [0, 1]],
    ],
  );
  const report = JSON.parse(run().json);
  assert.equal(report.threshold.selected, null);
  assert.equal(report.threshold.applied, 0.15);
  assert.equal(report.threshold.fallbackReason, "no-threshold-met-target");
  assert.equal(report.adjustment.status, "below-target");
  assert.equal(report.validation.status, "no-predicted-merges");
  assert.deepEqual(report.validation.hierarchical.metrics.sameEventRecall, {
    numerator: 0,
    denominator: 1,
    value: 0,
  });
});

test("repairs K-means empty groups when complete linkage leaves identical ambiguous vectors separate", (t) => {
  const { run } = evaluate(t, adjustmentSample, [
    ["甲", "群甲", [1, 0]],
    ["乙", "群乙", [1, 0]],
    ["丙", "群丙", [1, 1.4e-6]],
    ["丁", "群丁", [1, -1.4e-6]],
  ]);
  const report = JSON.parse(run().json);
  assert.equal(report.threshold.selected, 0);
  assert.equal(report.validation.hierarchical.groups.length, 4);
  assert.deepEqual(
    report.validation.kMeans.groups.map((group: unknown[]) => group.length),
    [1, 1, 1, 1],
  );
});

test("rejects validation when both batches contain the same publication under different event labels", (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "financial-tax-news-evaluation-overlap-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const url = "https://example.com/same-article";
  const ids = seedEvaluation(
    directory,
    [["調整文章", "調整事件", [1, 0], url]],
    [["驗證文章", "驗證事件", [1, 0], url]],
  );
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      fileURLToPath(new URL("../src/evaluate-events.ts", import.meta.url)),
      ids.adjustmentId,
      ids.validationId,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, OUTPUT_DIR: directory, GEMINI_API_KEY: "" },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /文章或事件重疊/);
});
