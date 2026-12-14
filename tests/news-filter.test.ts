import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { geminiNewsClassifier } from "../src/gemini-news-filter.ts";
import { createSearchServer } from "../src/http.ts";
import { openSearchRuns } from "../src/search-runs.ts";
import { searchWindow } from "../src/search.ts";
import type { SourceDefinition } from "../src/tools/search-tool.ts";

const window = searchWindow("2026-12-02", "2026-12-08", "Asia/Taipei");
const origin = "https://publisher.example";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t: TestContext, titles: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-filter-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sources: SourceDefinition[] = ["media", "government"].map(
    (kind, i) => ({
      id: kind,
      publisher: { kind: kind as "media" | "government", name: kind },
      createTool: () => ({
        target: { name: kind, url: origin },
        async search(_, record) {
          record({
            items: titles.flatMap((title, index) =>
              index % 2 === i
                ? [
                    {
                      title,
                      url: origin + "/" + index,
                      description: title + "摘要",
                      publicationDate: window.start,
                      dateBasis: {
                        field: "published",
                        raw: window.start,
                        sourceUrl: origin,
                      },
                    },
                  ]
                : [],
            ),
            followUps: [],
          });
          return { status: "complete", stopReason: "end_of_listing" };
        },
      }),
    }),
  );
  const runs = openSearchRuns(directory, { sources });
  async function search() {
    const { runId, completion } = runs.submit(window);
    await completion;
    return runId;
  }
  const runId = await search();
  const otherId = await search();
  runs.close();

  async function serve(options: Parameters<typeof createSearchServer>[2]) {
    const server = createSearchServer(directory, sources, {
      outputDirectory: directory,
      ...options,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    async function request(
      id = runId,
      action?: string,
      status = action ? 202 : 200,
    ) {
      const response = await fetch(
        base +
          "/search-runs/" +
          id +
          "/news-filter" +
          (action ? "/" + action : ""),
        action ? { method: "POST" } : {},
      );
      assert.equal(response.status, status);
      return response.json();
    }
    return {
      request,
      async until(status: string) {
        for (;;) {
          const view = await request();
          if (view.run?.status === status) return view;
          await setTimeout(10);
        }
      },
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }
  return { runId, otherId, serve, directory };
}

test(
  "filters a search independently, records evidence and restores results",
  { timeout: 5000 },
  async (t) => {
    const { runId, otherId, serve } = await fixture(t, [
      "ETF 投資與配息",
      "境外信託申報",
      "無適用標籤",
    ]);
    const reads: string[] = [];
    const options: Parameters<typeof createSearchServer>[2] = {
      newsClassifier: async ({ title, body }, _rules, _signal, onUsage) => {
        const input = body ? 180 : 100;
        onUsage({
          promptTokenCount: input,
          candidatesTokenCount: 24,
          thoughtsTokenCount: 6,
          cachedContentTokenCount: 12,
          totalTokenCount: input + 30,
        });
        if (title.startsWith("ETF"))
          return {
            outcome: "exclude",
            reason: "以基金報酬及理財建議為主。",
            tags: ["市場行情與投資", "金融商品與個人理財"],
          };
        if (title === "無適用標籤")
          return {
            outcome: "exclude",
            reason: "主題與財稅規則無關。",
            tags: ["未知標籤"],
          };
        return body
          ? { outcome: "keep", reason: "官方明列境外信託委託人的申報義務。" }
          : { outcome: "need_article", reason: "摘要未交代申報對象。" };
      },
      readFilterArticle: async (url: string) => {
        reads.push(url);
        return "境外信託委託人須申報。";
      },
    };
    let service = await serve(options);
    try {
      await service.request(runId, "start");
      const view = await service.until("complete");
      const decisions = Object.fromEntries(
        view.decisions.map((decision: { articleKey: string }) => [
          decision.articleKey,
          decision,
        ]),
      );
      assert.equal(view.run.completed, 3);
      assert.deepEqual(view.run.modelUsage, {
        models: [],
        requests: 4,
        retries: 0,
        reportedRequests: 4,
        inputTokens: 480,
        peakInputTokens: 180,
        outputTokens: 96,
        thinkingTokens: 24,
        cachedInputTokens: 48,
        totalTokens: 600,
      });
      assert.deepEqual(reads, [origin + "/1"]);
      assert.equal(decisions[origin + "/0"].outcome, "exclude");
      assert.deepEqual(decisions[origin + "/0"].tags, [
        "市場行情與投資",
        "金融商品與個人理財",
      ]);
      assert.equal(decisions[origin + "/1"].outcome, "keep");
      assert.equal(decisions[origin + "/1"].original.url, origin + "/1");
      assert.deepEqual(decisions[origin + "/1"].evidence, [
        "title",
        "summary",
        "original",
      ]);
      assert.equal(decisions[origin + "/2"].pendingReason, "no_exclusion_tag");
      assert.deepEqual((await service.request(otherId)).decisions, []);
      await service.close();
      service = await serve({});
      assert.deepEqual(await service.request(), view);
    } finally {
      await service.close();
    }
  },
);

test(
  "stops publisher reads and resumes only unfinished articles",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, [
      "已確認甲",
      "待處理丙",
      "需補讀乙",
    ]);
    const calls: string[] = [];
    const reading = deferred<void>();
    const cancelled = deferred<void>();
    const late = deferred<string>();
    let pause = true;
    const service = await serve({
      async newsClassifier({ title, body }) {
        calls.push(title);
        if (title === "已確認甲")
          return { outcome: "exclude", reason: "判定缺少可用標籤。" };
        if (title === "需補讀乙" && !body)
          return { outcome: "need_article", reason: "需要正文。" };
        return { outcome: "keep", reason: "具體申報義務。" };
      },
      async readFilterArticle(_, __, signal) {
        if (!pause) return undefined;
        signal.addEventListener("abort", () => cancelled.resolve(), {
          once: true,
        });
        reading.resolve();
        return late.promise;
      },
    });
    try {
      await service.request(runId, "start");
      await reading.promise;
      await service.request(runId, "rerun", 409);
      const stopped = await service.request(runId, "stop");
      await cancelled.promise;
      assert.equal(stopped.run.status, "stopped");
      assert.equal(stopped.run.completed, 1);
      assert.equal(stopped.decisions[0].outcome, "pending");
      late.resolve("取消後才到達的正文");
      assert.deepEqual((await service.request()).decisions, stopped.decisions);
      assert.deepEqual(calls, ["已確認甲", "需補讀乙"]);

      pause = false;
      await service.request(runId, "resume");
      const finished = await service.until("complete");
      assert.equal(finished.run.id, stopped.run.id);
      assert.equal(finished.run.completed, 3);
      assert.deepEqual(calls, ["已確認甲", "需補讀乙", "需補讀乙", "待處理丙"]);
      assert.equal(
        finished.decisions.find(({ reason }: { reason: string }) =>
          reason.includes("無法取得原文"),
        ).pendingReason,
        "insufficient_evidence",
      );
    } finally {
      await service.close();
    }
  },
);

test(
  "keeps prior results on retry failure and continues a rerun with its saved rules",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, [
      "ETF 官方課稅新解釋",
      "尚未重跑",
      "虛擬資產專法",
    ]);
    const observed: [string, string][] = [];
    const initialRules = {
      version: "v1",
      instructions: "舊規則",
      tags: { 虛擬資產: "專法" },
    };
    let service = await serve({
      filterRules: initialRules,
      async newsClassifier({ title }) {
        return title === "虛擬資產專法"
          ? {
              outcome: "exclude",
              reason: "文章以虛擬資產專法為主。",
              tags: ["虛擬資產"],
            }
          : { outcome: "keep", reason: "官方解釋直接影響高資產客戶的申報。" };
      },
    });
    try {
      await service.request(runId, "start");
      const initial = await service.until("complete");
      assert.equal(
        initial.decisions.find(({ articleKey }: { articleKey: string }) =>
          articleKey.endsWith("/0"),
        ).outcome,
        "keep",
      );
      assert.deepEqual(
        initial.decisions.find(({ articleKey }: { articleKey: string }) =>
          articleKey.endsWith("/2"),
        ).tags,
        ["虛擬資產"],
      );
      await service.close();
      service = await serve({
        filterRules: { ...initialRules, version: "v2", instructions: "第二版" },
        filterTimeoutMs: 30,
        async newsClassifier({ title }, rules, signal) {
          observed.push([title, rules.instructions]);
          if (title === "虛擬資產專法") {
            return new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          }
          return { outcome: "keep", reason: "第二版判定。" };
        },
      });
      await service.request(runId, "rerun");
      const failed = await service.until("failed");
      assert.equal(failed.run.ruleVersion, "v2");
      assert.equal(failed.run.completed, 1);
      assert.match(failed.run.stopReason, /逾時/);
      assert.deepEqual(
        failed.errors.map(({ kind }: { kind: string }) => kind),
        ["timeout", "timeout"],
      );
      assert.deepEqual(failed.run.modelUsage, {
        models: [],
        requests: 3,
        retries: 1,
        reportedRequests: 0,
      });
      assert.deepEqual(observed, [
        ["ETF 官方課稅新解釋", "第二版"],
        ["虛擬資產專法", "第二版"],
        ["虛擬資產專法", "第二版"],
      ]);
      assert.deepEqual(
        failed.decisions.filter(
          ({ ruleVersion }: { ruleVersion: string }) => ruleVersion === "v1",
        ),
        initial.decisions.filter(
          ({ articleKey }: { articleKey: string }) =>
            !articleKey.endsWith("/0"),
        ),
      );

      await service.close();
      observed.length = 0;
      service = await serve({
        filterRules: { ...initialRules, version: "v3", instructions: "第三版" },
        async newsClassifier({ title }, rules) {
          observed.push([title, rules.instructions]);
          return {
            outcome: "exclude",
            reason: "符合虛擬資產排除條件。",
            tags: ["虛擬資產"],
          };
        },
      });
      await service.request(runId, "resume");
      const resumed = await service.until("complete");
      assert.equal(resumed.run.id, failed.run.id);
      assert.equal(resumed.run.completed, 3);
      assert.deepEqual(resumed.run.modelUsage, {
        models: [],
        requests: 5,
        retries: 1,
        reportedRequests: 0,
      });
      assert.deepEqual(observed, [
        ["虛擬資產專法", "第二版"],
        ["尚未重跑", "第二版"],
      ]);
      assert.ok(
        resumed.decisions.every(
          ({ ruleVersion }: { ruleVersion: string }) => ruleVersion === "v2",
        ),
      );
    } finally {
      await service.close();
    }
  },
);

test(
  "filters a JSON-only history snapshot and ignores a delayed AI response after stop",
  { timeout: 5000 },
  async (t) => {
    const { directory, serve } = await fixture(t, ["目前共用資料"]);
    const archivedId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const archive = JSON.stringify({
      runId: archivedId,
      window,
      status: "complete",
      source: { name: "封存來源", url: origin },
      items: [
        {
          title: "封存標題甲",
          url: origin + "/0",
          description: "封存摘要甲",
          publicationDate: window.start,
        },
        {
          title: "封存標題乙",
          url: origin + "/1",
          publicationDate: window.start,
        },
      ],
    });
    const path = join(directory, "search-results.json");
    writeFileSync(path, archive);
    const started = deferred<void>();
    const cancelled = deferred<void>();
    const late = deferred<unknown>();
    const calls: unknown[] = [];
    const service = await serve({
      async newsClassifier(input, _, signal) {
        calls.push(input);
        signal.addEventListener("abort", () => cancelled.resolve(), {
          once: true,
        });
        started.resolve();
        return late.promise;
      },
    });
    try {
      await service.request(archivedId, "start");
      await started.promise;
      await service.request(archivedId, "stop");
      await cancelled.promise;
      late.resolve({ outcome: "keep", reason: "取消後回應。" });
      const stopped = await service.request(archivedId);
      assert.deepEqual(stopped.decisions, []);
      assert.deepEqual(stopped.errors, []);
      assert.deepEqual(calls, [{ title: "封存標題甲", summary: "封存摘要甲" }]);
    } finally {
      await service.close();
    }
  },
);

test(
  "persists safe Gemini errors with status codes and the outcome of each retry",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["官方申報義務"]);
    let requestNumber = 0;
    const classify = geminiNewsClassifier("offline-key", async () => {
      requestNumber++;
      if (requestNumber === 1)
        return new Response("private provider message", { status: 429 });
      if (requestNumber === 2) return new Response(null, { status: 503 });
      if (requestNumber === 3) throw new TypeError("private network details");
      return Response.json({
        usageMetadata: { promptTokenCount: 10 },
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    outcome: "keep",
                    reason: "官方明列申報義務。",
                    tags: [],
                  }),
                },
              ],
            },
          },
        ],
      });
    });
    let service = await serve({ newsClassifier: classify });
    try {
      await service.request(runId, "start");
      const failed = await service.until("failed");
      assert.match(failed.run.stopReason, /HTTP 503/);
      assert.deepEqual(
        failed.errors.map(
          ({
            kind,
            httpStatus,
            retryResult,
            title,
            stage,
            attempt,
          }: Record<string, unknown>) => [
            kind,
            httpStatus,
            retryResult,
            title,
            stage,
            attempt,
          ],
        ),
        [
          ["http", 429, "failed", "官方申報義務", "initial", 1],
          ["http", 503, null, "官方申報義務", "initial", 2],
        ],
      );
      assert.doesNotMatch(
        JSON.stringify(failed),
        /private provider message|offline-key/,
      );
      await service.close();

      service = await serve({ newsClassifier: classify });
      assert.deepEqual((await service.request()).errors, failed.errors);
      await service.request(runId, "resume");
      const complete = await service.until("complete");
      assert.equal(complete.run.completed, 1);
      assert.deepEqual(complete.errors.slice(0, 2), failed.errors);
      assert.equal(complete.errors[2].requestNumber, 3);
      assert.equal(complete.errors[2].kind, "network");
      assert.equal(complete.errors[2].retryResult, "recovered");
      assert.equal(complete.errors[2].httpStatus, undefined);
      assert.doesNotMatch(JSON.stringify(complete), /private network details/);
    } finally {
      await service.close();
    }
  },
);
