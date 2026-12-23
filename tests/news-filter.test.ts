import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { chromium } from "playwright";
import { readFinalizedEvaluationBatch } from "../src/evaluation-batches.ts";
import { geminiNewsClassifier } from "../src/gemini-news-filter.ts";
import { geminiNewsEmbeddings } from "../src/gemini-embeddings.ts";
import { scheduleGeminiRequests } from "../src/gemini-requests.ts";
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

async function fixture(
  t: TestContext,
  titles: string[],
  updatedTitles = titles,
) {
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
  if (titles !== updatedTitles) await setTimeout(5);
  titles = updatedTitles;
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
      body?: unknown,
    ) {
      const response = await fetch(
        base +
          "/search-runs/" +
          id +
          "/news-filter" +
          (action ? "/" + action : ""),
        action ? { method: "POST", body: JSON.stringify(body) } : {},
      );
      assert.equal(response.status, status);
      return response.json();
    }
    return {
      base,
      request,
      async events(method: "GET" | "POST", status = 200) {
        const response = await fetch(
          base + "/search-runs/" + runId + "/news-events",
          { method },
        );
        assert.equal(response.status, status);
        return response.json();
      },
      async results() {
        const response = await fetch(
          base + "/search-runs/" + runId + "/results?news-filter",
        );
        assert.equal(response.status, 200);
        return response.json();
      },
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
  "annotates fixed evaluation batches in the browser and resumes after a restart",
  { timeout: 30_000, skip: !process.env.RUN_BROWSER_TESTS },
  async (t) => {
    const { runId, otherId, serve } = await fixture(t, [
      "人工判定保留",
      "另一來源的報導",
      "原文無法查閱",
      "待確認的文章",
    ]);
    let rerunning = false;
    const options: Parameters<typeof createSearchServer>[2] = {
      async newsClassifier({ title }) {
        return !rerunning &&
          (title === "另一來源的報導" || title === "原文無法查閱")
          ? { outcome: "keep", reason: "具體申報義務。" }
          : { outcome: "exclude", reason: "找不到適用標籤。" };
      },
    };
    let service = await serve(options);
    try {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const search = (id: string) => service.base + "/?run=" + id;
        await page.goto(search(runId));
        await page
          .getByRole("link", { name: "從本次搜尋建立評估批次" })
          .click();
        await page.getByText("請先在歷史查詢完成最新一輪新聞篩選。").waitFor();
        assert.equal(
          await page.getByRole("button", { name: "建立評估批次" }).count(),
          0,
        );

        for (const id of [runId, otherId]) {
          await service.request(id, "start");
          let view = await service.request(id);
          while (view.run?.status !== "complete") {
            await setTimeout(10);
            view = await service.request(id);
          }
          await service.request(id, "override", 200, {
            articleKey: origin + "/0",
            sourceId: "media",
            filterRunId: view.run.id,
            outcome: "keep",
            reason: "人工複核後保留。",
            tags: [],
          });
        }

        await page.reload();
        await page.getByLabel("訖日").fill(window.start);
        await page.getByRole("button", { name: "建立評估批次" }).click();
        await page.getByText("已處理 0 / 3 篇").waitFor();
        const adjustmentUrl = page.url();
        assert.equal(
          await page
            .getByRole("link", { name: "人工判定保留" })
            .getAttribute("href"),
          origin + "/0",
        );
        assert.equal(await page.getByText("待確認的文章").count(), 0);
        const form = (title: string) =>
          page.getByRole("form", { name: "標註 " + title });
        const action = (title: string) => form(title).getByLabel("標註方式");
        const save = (title: string) =>
          form(title).getByRole("button", { name: "儲存標註" }).click();
        await action("人工判定保留").selectOption("create-event");
        await form("人工判定保留").getByLabel("事件名稱").fill("申報規定發布");
        await save("人工判定保留");
        await page.getByText("已處理 1 / 3 篇").waitFor();
        await action("另一來源的報導").selectOption("join-event");
        await form("另一來源的報導")
          .getByRole("combobox", { name: "事件群", exact: true })
          .selectOption({ label: "申報規定發布" });
        await save("另一來源的報導");
        await page.getByText("已處理 2 / 3 篇").waitFor();
        await action("原文無法查閱").selectOption("exclude");
        await form("原文無法查閱").getByLabel("排除原因").fill("原文連結失效");
        await save("原文無法查閱");
        await page.getByText("已處理 3 / 3 篇").waitFor();

        await page.goto(search(otherId));
        await page
          .getByRole("link", { name: "從本次搜尋建立評估批次" })
          .click();
        await page.getByLabel("批次用途").selectOption("validation");
        await page.getByRole("checkbox", { name: "government" }).uncheck();
        await page.getByRole("button", { name: "建立評估批次" }).click();
        await page.getByText("已處理 0 / 2 篇").waitFor();
        const validationUrl = page.url();
        assert.equal(await page.getByText("另一來源的報導").count(), 0);
        await action("人工判定保留").selectOption("duplicate");
        await form("人工判定保留")
          .getByLabel("重複事件群")
          .selectOption({ label: "申報規定發布" });
        await save("人工判定保留");
        await page.getByText("排除 · 申報規定發布 · 跨批重複事件").waitFor();

        rerunning = true;
        await service.request(runId, "rerun");
        await service.until("complete");
        await service.close();
        service = await serve(options);
        await page.close();
        const reopened = await browser.newPage();
        const restore = (url: string) =>
          service.base + new URL(url).pathname + new URL(url).search;
        await reopened.goto(restore(adjustmentUrl));
        await reopened.getByText("已處理 3 / 3 篇").waitFor();
        assert.equal(
          await reopened.getByText("已標註 · 申報規定發布").count(),
          2,
        );
        await reopened.getByText("排除 · 原文連結失效").waitFor();
        await reopened.goto(restore(validationUrl));
        await reopened
          .getByText("排除 · 申報規定發布 · 跨批重複事件")
          .waitFor();
        await reopened.getByText("已處理 1 / 2 篇").waitFor();
      } finally {
        await browser.close();
      }
    } finally {
      await service.close();
    }
  },
);

test(
  "resumes interrupted batch finalization and reads the finished snapshot without the service database",
  { timeout: 5000 },
  async (t) => {
    const titles = ["快取文章", "重試文章", "補算文章", "排除文章"];
    const { runId, directory, serve } = await fixture(t, titles);
    let keepAll = false;
    let fail = true;
    const requests: string[] = [];
    const options: Parameters<typeof createSearchServer>[2] = {
      async newsClassifier({ title }) {
        return keepAll || title === titles[0]
          ? { outcome: "keep", reason: "具體申報義務。" }
          : { outcome: "exclude", reason: "找不到適用標籤。" };
      },
      embeddings: {
        model: "evaluation-test-model",
        async embed(text) {
          const title = titles.find((title) =>
            text.includes("Title: " + title),
          )!;
          requests.push(title);
          return title === "重試文章" && fail ? [0, 0] : [3, 4];
        },
      },
    };
    let service = await serve(options);
    async function post(path: string, body: unknown, status = 200) {
      const response = await fetch(service.base + path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status);
      return response.json();
    }

    try {
      await service.request(runId, "start");
      await service.until("complete");
      await service.events("POST");
      keepAll = true;
      await service.request(runId, "rerun");
      const filtered = await service.until("complete");
      const batch = await post(
        "/evaluation-batches",
        {
          searchRunId: runId,
          filterRunId: filtered.run.id,
          purpose: "adjustment",
          start: window.start,
          end: window.end,
          sourceIds: ["media", "government"],
        },
        201,
      );
      const endpoint = "/evaluation-batches/" + batch.id;
      await post(endpoint + "/finalize", {}, 409);
      for (const article of batch.articles) {
        await post(
          endpoint + "/articles/" + article.id,
          article.title === "排除文章"
            ? { action: "exclude", reason: "原文無法取得" }
            : { action: "create-event", name: article.title },
        );
      }

      await post(endpoint + "/finalize", {}, 502);
      assert.deepEqual(requests, ["快取文章", "補算文章", "重試文章"]);
      const progress = await (await fetch(service.base + endpoint)).json();
      assert.equal(progress.finalization.prepared, 2);
      assert.equal(
        readFinalizedEvaluationBatch(directory, batch.id),
        undefined,
      );

      const prepared = progress.articles.find(
        ({ title }: { title: string }) => title === "補算文章",
      );
      const changed = await post(endpoint + "/articles/" + prepared.id, {
        action: "exclude",
        reason: "重新確認原文",
      });
      assert.equal(changed.finalization.prepared, 1);
      assert.equal(changed.finalization.total, 2);
      await post(endpoint + "/articles/" + prepared.id, {
        action: "join-event",
        eventId: prepared.annotation.eventId,
      });

      await service.close();
      fail = false;
      service = await serve(options);
      const finished = await post(endpoint + "/finalize", {});
      assert.equal(finished.finalization.prepared, 3);
      assert.ok(finished.finalization.finalizedAt);
      await post(endpoint + "/finalize", {});
      await post(
        endpoint + "/articles/" + batch.articles[0].id,
        { action: "exclude", reason: "不可覆寫定版" },
        409,
      );
      assert.deepEqual(requests, [
        "快取文章",
        "補算文章",
        "重試文章",
        "重試文章",
      ]);

      keepAll = false;
      await service.request(runId, "rerun");
      await service.until("complete");
      const isolated = mkdtempSync(join(directory, "offline-"));
      copyFileSync(
        join(directory, "event-evaluation.sqlite"),
        join(isolated, "event-evaluation.sqlite"),
      );
      const snapshot = readFinalizedEvaluationBatch(isolated, batch.id);
      assert.ok(snapshot);
      assert.equal(snapshot.model, "evaluation-test-model");
      assert.equal(snapshot.filterRunId, filtered.run.id);
      for (const article of snapshot.articles) {
        if (article.title === "排除文章") {
          assert.deepEqual(article.annotation, {
            kind: "excluded",
            reason: "原文無法取得",
          });
          assert.equal(article.embedding, undefined);
        } else {
          assert.deepEqual(article.embedding, {
            input: `task: clustering | query: Title: ${article.title}\nLead: ${article.title}摘要`,
            vector: [3, 4],
          });
        }
      }
    } finally {
      await service.close();
    }
  },
);

test(
  "keeps vector dimensions consistent when two services finalize the same batch",
  { timeout: 5000 },
  async (t) => {
    const { runId, directory, serve } = await fixture(t, ["甲", "乙"]);
    const firstStarted = deferred<void>();
    const firstVector = deferred<number[]>();
    const competingStarted = deferred<void>();
    const competingVector = deferred<number[]>();
    const remainingStarted = deferred<void>();
    const remaining = deferred<number[]>();
    const first = await serve({
      async newsClassifier() {
        return { outcome: "keep", reason: "具體申報義務。" };
      },
      embeddings: {
        model: "concurrent",
        async embed(input) {
          if (input.includes("Title: 甲")) {
            firstStarted.resolve();
            return firstVector.promise;
          }
          remainingStarted.resolve();
          return remaining.promise;
        },
      },
    });
    const other = await serve({
      embeddings: {
        model: "concurrent",
        async embed(input) {
          if (!input.includes("Title: 甲")) return [1, 2, 3];
          competingStarted.resolve();
          return competingVector.promise;
        },
      },
    });
    function post(base: string, path: string, body: unknown = {}) {
      return fetch(base + path, { method: "POST", body: JSON.stringify(body) });
    }
    try {
      await first.request(runId, "start");
      const filter = await first.until("complete");
      const created = await post(first.base, "/evaluation-batches", {
        searchRunId: runId,
        filterRunId: filter.run.id,
        purpose: "adjustment",
        start: window.start,
        end: window.end,
        sourceIds: ["media", "government"],
      });
      assert.equal(created.status, 201);
      const batch = await created.json();
      const endpoint = "/evaluation-batches/" + batch.id;
      for (const article of batch.articles) {
        const annotated = await post(
          first.base,
          endpoint + "/articles/" + article.id,
          {
            action: "create-event",
            name: article.title,
          },
        );
        assert.equal(annotated.status, 200);
      }

      const firstRequest = post(first.base, endpoint + "/finalize");
      await firstStarted.promise;
      const competingRequest = post(other.base, endpoint + "/finalize");
      await competingStarted.promise;
      firstVector.resolve([1, 2]);
      await remainingStarted.promise;
      competingVector.resolve([1, 2, 3]);
      assert.equal((await competingRequest).status, 502);
      remaining.resolve([1, 2]);
      assert.equal((await firstRequest).status, 200);
      const snapshot = readFinalizedEvaluationBatch(directory, batch.id);
      assert.deepEqual(
        snapshot?.articles.map(({ embedding }) => embedding?.vector.length),
        [2, 2],
      );
    } finally {
      firstVector.resolve([1, 2]);
      competingVector.resolve([1, 2, 3]);
      remaining.resolve([1, 2]);
      await Promise.all([first.close(), other.close()]);
    }
  },
);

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

test("previews event edits and preserves the saved manual version across reruns", async (t) => {
  const { runId, otherId, serve } = await fixture(t, [
    "事件甲",
    "事件甲另一篇",
    "事件乙",
    "稍後保留",
  ]);
  let pauseFilter = false;
  const filteringStarted = deferred<void>();
  const options: Parameters<typeof createSearchServer>[2] = {
    async newsClassifier({ title }, _rules, signal) {
      if (pauseFilter) {
        filteringStarted.resolve();
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      }
      return {
        outcome: title === "稍後保留" ? "exclude" : "keep",
        reason: "先完成初步篩選。",
      };
    },
    embeddings: {
      model: "offline-event-edit",
      async embed(text) {
        return text.includes("事件乙") ? [0, 1] : [1, 0];
      },
    },
  };
  let service = await serve(options);
  const revisions = async (action = "", body?: unknown, status = 200) => {
    const response = await fetch(
      service.base +
        "/search-runs/" +
        runId +
        "/news-events/revisions" +
        action,
      {
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    assert.equal(response.status, status);
    return response.json();
  };
  try {
    await service.request(runId, "start");
    await service.until("complete");
    await service.events("POST");
    const initial = await revisions();
    const [first, second] = initial.current.result.groups;
    assert.equal(first.articles.length, 2);
    const plan = {
      kind: "edit",
      expectedVersion: initial.current.id,
      candidateToken: initial.candidateToken,
      operations: [{ kind: "merge", groupId: first.id, targetId: second.id }],
    };
    await service.request(otherId, "start");
    while ((await service.request(otherId)).run.status !== "complete")
      await setTimeout(10);
    const otherEvents =
      service.base + "/search-runs/" + otherId + "/news-events";
    await (await fetch(otherEvents, { method: "POST" })).json();
    const unrelated = await (await fetch(otherEvents + "/revisions")).json();
    await revisions(
      "/preview",
      {
        ...plan,
        operations: [
          {
            kind: "merge",
            groupId: unrelated.current.result.groups[0].id,
            targetId: second.id,
          },
        ],
      },
      400,
    );
    await revisions(
      "/preview",
      {
        ...plan,
        operations: [{ kind: "merge", groupId: first.id, targetId: first.id }],
      },
      400,
    );
    const preview = await revisions("/preview", plan);
    assert.equal(preview.groups.length, 1);
    assert.equal(preview.groups[0].representative.title, "事件乙");
    assert.equal((await service.events("GET")).groups.length, 2);
    const saved = await revisions("", plan);
    assert.equal((await service.events("GET")).groups.length, 1);
    await revisions("", plan, 409);
    assert.equal((await service.events("POST")).groups.length, 2);
    const rerun = await revisions();
    assert.equal(rerun.current.id, saved.current.id);
    assert.notEqual(rerun.latestAi.id, initial.current.id);
    assert.equal(rerun.latestAi.result.groups.length, 2);
    const merged = rerun.current.result.groups[0];
    const articleKey = ({
      sourceId,
      articleKey,
    }: {
      sourceId: string;
      articleKey: string;
    }) => JSON.stringify([sourceId, articleKey]);
    const splitPlan = {
      kind: "edit",
      expectedVersion: rerun.current.id,
      candidateToken: rerun.candidateToken,
      operations: [
        { kind: "split", articleId: articleKey(merged.representative) },
      ],
    };
    const split = await revisions("/preview", splitPlan);
    assert.equal(split.groups[0].articles.length, 2);
    assert.notEqual(split.groups[0].representative.title, "事件乙");
    assert.equal(split.groups[1].representative.title, "事件乙");
    const moved = await revisions("/preview", {
      ...splitPlan,
      operations: [
        ...splitPlan.operations,
        {
          kind: "move",
          articleId: articleKey(split.groups[0].articles[0]),
          targetId: split.groups[1].id,
        },
        {
          kind: "representative",
          articleId: articleKey(split.groups[0].articles[0]),
        },
      ],
    });
    assert.equal(
      moved.groups[1].representative.title,
      split.groups[0].articles[0].title,
    );

    const classifyRunId = (await service.request()).run.id;
    await service.request(runId, "override", 200, {
      sourceId: "media",
      articleKey: origin + "/2",
      filterRunId: classifyRunId,
      outcome: "exclude",
      reason: "不再納入事件清單。",
      tags: ["市場行情與投資"],
    });
    await service.request(runId, "override", 200, {
      sourceId: "government",
      articleKey: origin + "/3",
      filterRunId: classifyRunId,
      outcome: "keep",
      reason: "補查後保留。",
      tags: [],
    });
    await revisions("", splitPlan, 409);
    const beforeSync = await revisions();
    assert.equal(beforeSync.needsSync, true);
    assert.equal(beforeSync.current.id, saved.current.id);
    const sync = {
      kind: "sync",
      expectedVersion: beforeSync.current.id,
      candidateToken: beforeSync.candidateToken,
    };
    const syncPreview = await revisions("/preview", sync);
    assert.deepEqual(syncPreview.removed, ["事件乙"]);
    assert.deepEqual(syncPreview.added, ["稍後保留"]);
    assert.ok(
      syncPreview.scopeChanges.some(
        ({ label, url }: { label: string; url: string }) =>
          label === "移除「事件乙」" && url === origin + "/2",
      ),
    );
    assert.ok(
      syncPreview.changes.some((change: string) =>
        change.startsWith("代表文章由「事件乙」"),
      ),
    );
    assert.deepEqual(
      syncPreview.groups.map((group: typeof merged) => group.articles.length),
      [2, 1],
    );
    const synced = await revisions("", sync);
    assert.equal(synced.needsSync, false);
    pauseFilter = true;
    await service.request(runId, "rerun");
    await filteringStarted.promise;
    assert.equal((await revisions()).candidateToken, synced.candidateToken);
    const restore = {
      ...sync,
      kind: "restore",
      expectedVersion: synced.current.id,
      sourceVersion: initial.current.id,
    };
    const restoring = await revisions("/preview", restore);
    assert.deepEqual(restoring.removed, ["事件乙"]);
    const restored = await revisions("", restore);
    assert.notEqual(restored.current.id, initial.current.id);
    assert.ok(
      restored.history.some(
        ({ id }: { id: string }) => id === synced.current.id,
      ),
    );
    const adopt = {
      ...restore,
      kind: "adopt",
      expectedVersion: restored.current.id,
      sourceVersion: rerun.latestAi.id,
    };
    const adopted = await revisions("", adopt);
    assert.equal(adopted.current.kind, "adopt");
    assert.ok(
      adopted.history.some(
        ({ id }: { id: string }) => id === restored.current.id,
      ),
    );
    await service.request(runId, "stop");
    await service.close();
    service = await serve(options);
    assert.deepEqual(await revisions(), adopted);

    pauseFilter = false;
    await service.request(runId, "rerun");
    await service.until("complete");
    await service.close();
    let failEmbedding = true;
    const startedEmbedding = deferred<void>();
    service = await serve({
      ...options,
      embeddings: {
        model: "offline-event-edit-failure",
        async embed(_, signal) {
          if (failEmbedding) throw new Error("Offline embedding failure.");
          startedEmbedding.resolve();
          return new Promise((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        },
      },
    });
    await service.events("POST", 502);
    assert.equal((await revisions()).current.id, adopted.current.id);
    failEmbedding = false;
    const controller = new AbortController();
    const cancelled = fetch(
      service.base + "/search-runs/" + runId + "/news-events",
      {
        method: "POST",
        signal: controller.signal,
      },
    );
    void cancelled.catch(() => {});
    await startedEmbedding.promise;
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal((await revisions()).current.id, adopted.current.id);
  } finally {
    await service.close();
  }
});

test("opens a saved event result from before revision history", async (t) => {
  const { runId, serve, directory } = await fixture(t, ["舊版事件"]);
  const article = {
    sourceId: "media",
    articleKey: origin + "/0",
    title: "舊版事件",
    url: origin + "/0",
    publicationDate: window.start,
    contentTags: [],
    titleOnly: true,
  };
  const legacy = {
    model: "legacy",
    sourceIds: ["media"],
    window,
    threshold: 0.15,
    groups: [{ representative: article, articles: [article] }],
  };
  const database = new DatabaseSync(join(directory, "search.sqlite"));
  try {
    database
      .prepare(
        "INSERT INTO search_event_results (run_id, result) VALUES (?, ?)",
      )
      .run(runId, JSON.stringify(legacy));
  } finally {
    database.close();
  }
  let service = await serve({});
  const path = "/search-runs/" + runId + "/news-events/revisions";
  try {
    assert.deepEqual(await service.events("GET"), legacy);
    const view = await (await fetch(service.base + path)).json();
    assert.equal(view.history.length, 1);
    const response = await fetch(service.base + path, {
      method: "POST",
      body: JSON.stringify({
        kind: "edit",
        expectedVersion: view.current.id,
        candidateToken: view.candidateToken,
        operations: [
          {
            kind: "representative",
            articleId: JSON.stringify(["media", article.articleKey]),
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const saved = await response.json();
    await service.close();
    service = await serve({});
    assert.deepEqual(await (await fetch(service.base + path)).json(), saved);
    assert.equal(saved.history.length, 2);
  } finally {
    await service.close();
  }
});

test(
  "edits, compares and restores groups from the event browser",
  { timeout: 30_000, skip: !process.env.RUN_BROWSER_TESTS },
  async (t) => {
    const { runId, serve } = await fixture(t, ["財政部甲", "金管會乙"]);
    const service = await serve({
      async newsClassifier() {
        return { outcome: "keep", reason: "相關。" };
      },
      embeddings: {
        model: "offline-browser-event-edit",
        async embed(input) {
          return input.includes("財政部甲") ? [1, 0] : [0, 1];
        },
      },
    });
    try {
      await service.request(runId, "start");
      const filter = await service.until("complete");
      await service.events("POST");
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(service.base + "/?run=" + runId);
        await page.getByRole("button", { name: "編修分群" }).click();
        await page
          .locator("#event-results > article")
          .filter({
            has: page.getByRole("heading", { name: "財政部甲" }),
          })
          .getByRole("button", { name: "移到另一個事件群" })
          .click();
        await page.getByRole("button", { name: "加入修訂草稿" }).click();
        await page
          .getByText("「財政部甲」移到「金管會乙」", { exact: true })
          .waitFor();
        await page.getByText("其他報導 · 1 篇", { exact: true }).click();
        await page.getByRole("button", { name: "設為代表文章" }).click();
        await page
          .getByText("指定「財政部甲」為代表文章", { exact: true })
          .waitFor();
        assert.equal((await service.events("GET")).groups.length, 2);
        await page.getByRole("button", { name: "儲存修訂" }).click();
        await page
          .getByText(/目前使用的人工版 · 2 篇新聞 · 1 個事件/)
          .waitFor();
        assert.equal(
          (await service.events("GET")).groups[0].representative.title,
          "財政部甲",
        );
        await page.reload();
        await page
          .getByText(/目前使用的人工版 · 2 篇新聞 · 1 個事件/)
          .waitFor();
        await page.getByRole("button", { name: "重新分群" }).click();
        await page.getByText("新的 AI 分群已完成，可以切換查看。").waitFor();
        await page
          .getByRole("button", { name: "查看 AI 分群", exact: true })
          .click();
        await page.getByText(/AI 分群 · 2 篇新聞 · 2 個事件/).waitFor();
        await page.getByText("修訂歷史", { exact: true }).click();
        await page
          .locator("#event-revision-history-list > li")
          .last()
          .getByRole("button", { name: "預覽恢復此版本" })
          .click();
        await page.getByText("恢復先前的分群版本", { exact: true }).waitFor();
        await page.getByRole("button", { name: "儲存修訂" }).click();
        await page
          .getByText(/目前使用的人工版 · 2 篇新聞 · 2 個事件/)
          .waitFor();
        await service.request(runId, "override", 200, {
          sourceId: "media",
          articleKey: origin + "/0",
          filterRunId: filter.run.id,
          outcome: "exclude",
          reason: "此篇排除。",
          tags: ["市場行情與投資"],
        });
        await page.reload();
        await page.getByRole("button", { name: "預覽同步篩選" }).click();
        const removed = page.getByRole("link", {
          name: "移除「財政部甲」",
          exact: true,
        });
        assert.equal(await removed.getAttribute("href"), origin + "/0");
      } finally {
        await browser.close();
      }
    } finally {
      await service.close();
    }
  },
);

test(
  "recommends tags for completed searches and applies only confirmed rule changes",
  { timeout: 15_000 },
  async (t) => {
    const { runId, serve } = await fixture(t, [
      "道路工程",
      "橋梁工程",
      "天氣報導",
    ]);
    const newTag = { name: "公共工程", description: "地方道路和橋梁工程。" };
    const revisedTag = {
      name: "公共工程",
      description: "地方道路、橋梁和隧道工程。",
    };
    const classifiedVersions: string[] = [];
    let limitSuggestion = false;
    const options: Parameters<typeof createSearchServer>[2] = {
      newsClassifier: geminiNewsClassifier("offline-key", async (_, init) => {
        const input = JSON.parse(String(init?.body));
        const article = JSON.parse(input.contents[0].parts[0].text);
        const instruction = input.systemInstruction.parts[0].text;
        const hasRule = instruction.includes("公共工程");
        const suggest =
          input.generationConfig.responseJsonSchema.properties.kind;
        if (suggest && limitSuggestion)
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "1" },
          });
        if (!suggest) classifiedVersions.push(instruction);
        const result = !suggest
          ? {
              outcome: "exclude",
              tags: hasRule ? [newTag.name] : [],
              reason: "需人工複核。",
            }
          : article.title === "天氣報導"
            ? { kind: "none" }
            : hasRule
              ? {
                  kind: "existing",
                  name: newTag.name,
                  description: revisedTag.description,
                  reason: "主要說明橋梁維修。",
                }
              : { kind: "new", ...newTag, reason: "主要說明道路施工。" };
        return Response.json({
          candidates: [
            { content: { parts: [{ text: JSON.stringify(result) }] } },
          ],
        });
      }),
    };
    let service = await serve(options);
    try {
      await service.request(runId, "start");
      const initial = await service.until("complete");
      const key = (i: number) => ({
        articleKey: origin + "/" + i,
        sourceId: i % 2 ? "government" : "media",
        filterRunId: initial.run.id,
      });
      const post = (action: string, body: unknown, status = 200) =>
        service.request(runId, action, status, body);
      const suggestion = await post("suggest-exclusion-tag", key(0));
      assert.deepEqual(suggestion, {
        kind: "new",
        ...newTag,
        reason: "主要說明道路施工。",
      });
      assert.deepEqual(await post("suggest-exclusion-tag", key(2)), {
        kind: "none",
      });
      limitSuggestion = true;
      await post("suggest-exclusion-tag", key(0), 429);
      limitSuggestion = false;
      assert.deepEqual(await service.request(), initial);

      const exclude = {
        ...key(0),
        outcome: "exclude",
        reason: suggestion.reason,
        tags: [],
        manualDecidedAt: null,
        rulesRevision: initial.exclusionTagsRevision,
      };
      await post("override", exclude, 400);
      await post(
        "override",
        { ...exclude, newTag, publishNewTag: true, filterRunId: "stale" },
        409,
      );
      assert.deepEqual(await service.request(), initial);
      const local = await post("override", { ...exclude, newTag });
      const first = local.decisions.find(
        (item: { articleKey: string }) => item.articleKey === key(0).articleKey,
      );
      assert.equal(first.effectiveOutcome, "exclude");
      assert.deepEqual(first.manual.newTag, newTag);
      assert.ok(!Object.hasOwn(local.exclusionTags, newTag.name));

      const manualTag = { name: "氣象資訊", description: "單篇氣象報導。" };
      const manuallyExcluded = await post("override", {
        ...exclude,
        ...key(2),
        reason: "文章內容是天氣預報。",
        newTag: manualTag,
      });
      const manualDecision = manuallyExcluded.decisions.find(
        (item: { articleKey: string }) => item.articleKey === key(2).articleKey,
      );
      assert.equal(manualDecision.effectiveOutcome, "exclude");
      assert.deepEqual(manualDecision.manual.newTag, manualTag);
      assert.ok(!Object.hasOwn(manuallyExcluded.exclusionTags, manualTag.name));

      const published = await post("override", {
        ...exclude,
        newTag,
        publishNewTag: true,
        manualDecidedAt: first.manual.decidedAt,
      });
      assert.equal(published.exclusionTags[newTag.name], newTag.description);
      assert.equal(published.run.ruleVersion, initial.run.ruleVersion);
      const existing = await post("suggest-exclusion-tag", {
        ...key(1),
        rulesRevision: published.exclusionTagsRevision,
      });
      assert.deepEqual(existing, {
        kind: "existing",
        ...newTag,
        proposedDescription: revisedTag.description,
        reason: "主要說明橋梁維修。",
      });
      const amend = {
        ...exclude,
        ...key(1),
        reason: existing.reason,
        tags: [newTag.name],
        reviseTag: revisedTag,
      };
      await post("override", amend, 409);
      assert.deepEqual(await service.request(), published);
      const revised = await post("override", {
        ...amend,
        rulesRevision: published.exclusionTagsRevision,
      });
      assert.equal(revised.exclusionTags[newTag.name], revisedTag.description);
      assert.equal(revised.run.ruleVersion, initial.run.ruleVersion);
      assert.equal(revised.exclusionRuleEdits.length, 1);
      await service.close();
      service = await serve(options);
      assert.deepEqual(await service.request(), revised);

      await post("rerun", undefined, 202);
      const rerun = await service.until("complete");
      assert.notEqual(rerun.run.ruleVersion, initial.run.ruleVersion);
      assert.match(classifiedVersions.at(-1) ?? "", /地方道路、橋梁和隧道工程/);
      assert.equal(rerun.previousOverrides.length, 4);
      const disabled = await post("exclusion-rules", {
        ...revisedTag,
        enabled: false,
        rulesRevision: rerun.exclusionTagsRevision,
      });
      assert.ok(!Object.hasOwn(disabled.exclusionTags, newTag.name));
      assert.equal(disabled.run.ruleVersion, rerun.run.ruleVersion);
      assert.deepEqual(disabled.previousOverrides, rerun.previousOverrides);
    } finally {
      await service.close();
    }
  },
);

test(
  "adds a manual tag when AI has no suggestion for an already-filtered article",
  { timeout: 30_000, skip: !process.env.RUN_BROWSER_TESTS },
  async (t) => {
    const { runId, serve } = await fixture(t, ["地方橋梁工程"]);
    let suggestions = 0;
    const service = await serve({
      newsClassifier: Object.assign(
        async () => ({ outcome: "exclude", reason: "無適用標籤。" }),
        {
          async suggestExclusionTag() {
            if (++suggestions === 2) return { kind: "none" };
            return {
              kind: "new",
              name: "地方工程",
              description: "地方公共工程。",
              reason: "文章主軸是橋梁維修。",
            };
          },
        },
      ),
    });
    try {
      await service.request(runId, "start");
      const completed = await service.until("complete");
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(service.base + "/?run=" + runId);
        await page.getByRole("tab", { name: /新聞篩選/ }).click();
        await page.locator("#news-filter-outcome").selectOption("pending");
        const open = async () => {
          await page
            .getByRole("button", { name: "人工改判", exact: true })
            .click();
          await page
            .getByLabel("判定", { exact: true })
            .selectOption("exclude");
          await page.getByRole("button", { name: "AI 推薦排除標籤" }).click();
        };
        await open();
        await page.getByLabel("使用新標籤").waitFor();
        assert.equal(await page.getByLabel("使用新標籤").isChecked(), false);
        await page.getByRole("button", { name: "確認改判" }).click();
        await page.getByText("請選擇至少一個排除標籤。").waitFor();
        assert.deepEqual(await service.request(), completed);
        await page.getByRole("button", { name: "取消", exact: true }).click();
        await open();
        await page.getByText(/AI 找不到有足夠依據的排除標籤/).waitFor();
        const override = page.getByRole("dialog", { name: "人工改判" });
        await override.getByRole("button", { name: "手動新增標籤" }).click();
        assert.equal(await override.getByLabel("使用新標籤").isChecked(), true);
        await override.getByLabel("標籤名稱", { exact: true }).fill("橋梁工程");
        await override
          .getByLabel("適用說明", { exact: true })
          .fill("地方公共工程。");
        await override.getByLabel("改判理由").fill("報導內容是橋梁維修。");
        await override.getByLabel("加入篩選規則，供之後重用").check();
        await page.getByRole("button", { name: "確認改判" }).click();
        await page
          .getByRole("dialog", { name: "人工改判" })
          .waitFor({ state: "hidden" });
        await page.locator("#news-filter-outcome").selectOption("exclude");
        await page
          .getByText("橋梁工程 · 地方公共工程。", { exact: true })
          .waitFor();
        await page.getByRole("button", { name: "管理共用排除標籤" }).click();
        await page
          .getByRole("dialog", { name: "管理共用排除標籤" })
          .getByLabel("啟用標籤")
          .uncheck();
        await page.getByRole("button", { name: "儲存規則" }).click();
        await page
          .getByRole("dialog", { name: "管理共用排除標籤" })
          .waitFor({ state: "hidden" });
        const saved = await service.request();
        assert.equal(saved.decisions[0].effectiveOutcome, "exclude");
        assert.equal(saved.exclusionRuleEdits[0].enabled, false);
      } finally {
        await browser.close();
      }
    } finally {
      await service.close();
    }
  },
);

test(
  "persists overrides and same-round history for AI keeps and AI exclusions",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["AI 排除", "AI 保留"]);
    const options: Parameters<typeof createSearchServer>[2] = {
      newsClassifier: Object.assign(
        async ({ title }: { title: string }) =>
          title === "AI 排除"
            ? {
                outcome: "exclude",
                reason: "AI 歸類為投資。",
                tags: ["市場行情與投資"],
              }
            : { outcome: "keep", reason: "AI 判定涉及申報。" },
        {
          async suggestExclusionTag() {
            return {
              kind: "existing",
              name: "市場行情與投資",
              reason: "只討論投資報酬。",
            };
          },
        },
      ),
    };
    let service = await serve(options);
    try {
      await service.request(runId, "start");
      const initial = await service.until("complete");
      const key = (index: number) => ({
        sourceId: index === 0 ? "media" : "government",
        articleKey: origin + "/" + index,
        filterRunId: initial.run.id,
      });
      const recommend = await service.request(
        runId,
        "suggest-exclusion-tag",
        200,
        key(1),
      );
      assert.equal(recommend.name, "市場行情與投資");
      assert.deepEqual(await service.request(), initial);

      const keep = {
        ...key(0),
        outcome: "keep",
        reason: "原文有官方的新解釋。",
        tags: [],
      };
      const exclude = {
        ...key(1),
        outcome: "exclude",
        reason: recommend.reason,
        tags: [recommend.name],
      };
      await service.request(runId, "override", 200, keep);
      const both = await service.request(runId, "override", 200, exclude);
      const byArticle = (view: typeof both, index: number) =>
        view.decisions.find(
          ({ articleKey }: { articleKey: string }) =>
            articleKey === key(index).articleKey,
        );
      assert.equal(byArticle(both, 0).outcome, "exclude");
      assert.equal(byArticle(both, 0).effectiveOutcome, "keep");
      assert.equal(byArticle(both, 1).outcome, "keep");
      assert.equal(byArticle(both, 1).effectiveOutcome, "exclude");

      await service.request(runId, "override", 409, {
        ...keep,
        manualDecidedAt: null,
      });
      assert.deepEqual(await service.request(), both);
      const edited = await service.request(runId, "override", 200, {
        ...keep,
        reason: "原文明列新申報義務。",
        manualDecidedAt: byArticle(both, 0).manual.decidedAt,
      });
      assert.equal(edited.previousOverrides.length, 1);
      const [archived] = edited.previousOverrides;
      assert.equal(archived.articleKey, key(0).articleKey);
      assert.equal(archived.reason, keep.reason);
      assert.equal(archived.ai.outcome, "exclude");
      assert.equal(archived.ai.reason, "AI 歸類為投資。");
      assert.deepEqual(archived.ai.tags, ["市場行情與投資"]);

      await service.close();
      service = await serve(options);
      assert.deepEqual(await service.request(), edited);
    } finally {
      await service.close();
    }
  },
);

test(
  "saves manual decisions per search and uses only effective keeps after filtering",
  { timeout: 5000 },
  async (t) => {
    const { runId, otherId, serve } = await fixture(t, [
      "待確認後排除",
      "待確認的官方解釋",
      "AI 保留",
      "仍待確認",
    ]);
    const rerun = deferred<void>();
    const embeddingStarted = deferred<void>();
    const embeddingRelease = deferred<void>();
    let rerunning = false;
    const embedded: string[] = [];
    const options: Parameters<typeof createSearchServer>[2] = {
      async newsClassifier({ title }) {
        if (rerunning) await rerun.promise;
        return title === "AI 保留" && !rerunning
          ? { outcome: "keep", reason: "具體申報義務。" }
          : { outcome: "exclude", reason: "找不到適用標籤。" };
      },
      embeddings: {
        model: "test",
        async embed(text) {
          embedded.push(text);
          if (text.includes("待確認的官方解釋")) {
            embeddingStarted.resolve();
            await embeddingRelease.promise;
          }
          return [1, 0];
        },
      },
    };
    let service = await serve(options);
    const urls = (batch: { groups: { articles: { url: string }[] }[] }) =>
      batch.groups
        .flatMap(({ articles }) => articles.map(({ url }) => url))
        .sort();
    try {
      await service.request(otherId, "start");
      await service.request(runId, "start");
      const initial = await service.until("complete");
      const key = (i: number) => ({
        articleKey: origin + "/" + i,
        sourceId: i % 2 ? "government" : "media",
        filterRunId: initial.run.id,
      });
      const save = (body: unknown, status = 200, id = runId) =>
        service.request(id, "override", status, body);
      const keep = {
        ...key(1),
        outcome: "keep",
        reason: "  原文明列申報義務。  ",
        tags: [],
      };
      const exclude = {
        ...key(0),
        outcome: "exclude",
        reason: "主文討論投資報酬。",
        tags: ["市場行情與投資"],
      };

      const previousBatch = await service.events("POST");
      assert.deepEqual(urls(previousBatch), [origin + "/2"]);
      await save({ ...exclude, tags: [] }, 400);
      await save({ ...exclude, tags: ["未知標籤"] }, 400);
      await save({ ...keep, reason: " " }, 400);
      await save({ ...keep, ...key(2), filterRunId: "stale" }, 409);
      await save(keep, 409, otherId);
      const saved = await save(keep);
      const decision = saved.decisions.find(
        ({ articleKey }: { articleKey: string }) =>
          articleKey === keep.articleKey,
      );
      assert.equal(decision.outcome, "pending");
      assert.equal(decision.reason, "找不到適用標籤。");
      assert.equal(decision.effectiveOutcome, "keep");
      assert.deepEqual(decision.manual, {
        outcome: "keep",
        reason: "原文明列申報義務。",
        tags: [],
        decidedAt: new Date(decision.manual.decidedAt).toISOString(),
      });
      const both = await save(exclude);
      const excluded = both.decisions.find(
        ({ articleKey }: { articleKey: string }) =>
          articleKey === exclude.articleKey,
      );
      assert.equal(excluded.effectiveOutcome, "exclude");
      assert.deepEqual(excluded.manual.tags, exclude.tags);
      const other = await service.request(otherId);
      assert.ok(
        other.decisions.some(
          (item: typeof decision) =>
            item.articleKey === keep.articleKey &&
            item.effectiveOutcome === "pending" &&
            !item.manual,
        ),
      );
      assert.deepEqual(await service.events("GET"), previousBatch);

      await service.close();
      service = await serve(options);
      assert.deepEqual(await service.request(), both);

      const outdatedBatch = service.events("POST");
      await embeddingStarted.promise;
      const edited = await save({ ...exclude, ...key(1) });
      assert.ok(
        edited.decisions.some(
          (item: typeof decision) =>
            item.articleKey === keep.articleKey &&
            item.effectiveOutcome === "exclude",
        ),
      );
      const latestBatch = await service.events("POST");
      assert.deepEqual(urls(latestBatch), [origin + "/2"]);
      embeddingRelease.resolve();
      assert.deepEqual(urls(await outdatedBatch), [
        origin + "/1",
        origin + "/2",
      ]);
      assert.deepEqual(await service.events("GET"), latestBatch);
      const restored = await save(keep);
      const updatedBatch = await service.events("POST");
      assert.deepEqual(urls(updatedBatch), [origin + "/1", origin + "/2"]);
      assert.equal(embedded.length, 2);
      assert.ok(embedded.some((input) => input.includes("待確認的官方解釋")));

      rerunning = true;
      await service.request(runId, "rerun");
      const during = await service.request();
      assert.deepEqual(during.decisions, restored.decisions);
      await service.events("POST", 409);
      assert.deepEqual(await service.events("GET"), updatedBatch);
      rerun.resolve();
      const latest = await service.until("complete");
      assert.ok(
        latest.decisions.every((item: typeof decision) => !item.manual),
      );
      const prior = latest.previousOverrides.find(
        (item: typeof decision) => item.articleKey === keep.articleKey,
      );
      assert.equal(prior.reason, "原文明列申報義務。");
      assert.equal(prior.ai.outcome, "pending");
      assert.equal(prior.ai.reason, "找不到適用標籤。");
      assert.deepEqual((await service.request(otherId)).previousOverrides, []);
      await save(keep, 409);
      assert.deepEqual(urls(await service.events("POST")), []);
      assert.deepEqual(urls(await service.events("GET")), []);
    } finally {
      rerun.resolve();
      embeddingRelease.resolve();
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
  "waits for Gemini's retry window before continuing the same filter run",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["申報新聞"]);
    const requests: number[] = [];
    const classify = geminiNewsClassifier("offline-key", async () => {
      requests.push(performance.now());
      if (requests.length === 1) {
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "1" },
        });
      }
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    outcome: "keep",
                    reason: "具體申報義務。",
                    tags: [],
                  }),
                },
              ],
            },
          },
        ],
      });
    });
    const service = await serve({ newsClassifier: classify });
    try {
      await service.request(runId, "start");
      const finished = await service.until("complete");
      assert.equal(finished.run.completed, 1);
      assert.equal(finished.errors[0].retryResult, "recovered");
      assert.equal(requests.length, 2);
      assert.ok(
        requests[1] - requests[0] >= 990,
        "the retry must wait for Retry-After",
      );
    } finally {
      await service.close();
    }
  },
);

test(
  "shares spacing and 429 cooldown between embeddings and filtering",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["申報新聞"]);
    const schedule = scheduleGeminiRequests(45);
    const firstStarted = deferred<void>();
    const release = deferred<void>();
    let cooldownAt = 0;
    const starts: number[] = [];
    const embeddings = geminiNewsEmbeddings(
      "offline-key",
      schedule,
      async () => {
        starts.push(performance.now());
        if (starts.length === 1) {
          firstStarted.resolve();
          await release.promise;
          cooldownAt = performance.now();
          return Response.json(
            {
              error: {
                details: [
                  {
                    "@type": "type.googleapis.com/google.rpc.RetryInfo",
                    retryDelay: "0.1s",
                  },
                ],
              },
            },
            { status: 429 },
          );
        }
        return Response.json({ embedding: { values: [1, 2] } });
      },
    );
    const classifier = geminiNewsClassifier(
      "offline-key",
      async () => {
        starts.push(performance.now());
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      outcome: "keep",
                      reason: "具體申報義務。",
                      tags: [],
                    }),
                  },
                ],
              },
            },
          ],
        });
      },
      schedule,
    );
    const service = await serve({
      newsClassifier: classifier,
      filterTimeoutMs: 25,
    });
    const limited = assert.rejects(embeddings.embed("文章向量"), /HTTP 429/);
    try {
      await firstStarted.promise;
      const controller = new AbortController();
      const cancelled = assert.rejects(
        embeddings.embed("取消排隊", controller.signal),
        { name: "AbortError" },
      );
      controller.abort();
      await cancelled;
      await service.request(runId, "start");
      const pending = await service.request(runId);
      assert.equal(pending.run?.modelUsage?.requests ?? 0, 0);
      assert.equal(starts.length, 1);
      release.resolve();
      await limited;
      const finished = await service.until("complete");
      assert.equal(finished.run.completed, 1);
      assert.equal(finished.run.modelUsage.requests, 1);
      assert.deepEqual(await embeddings.embed("下一次向量"), [1, 2]);
      assert.equal(starts.length, 3);
      assert.ok(starts[1] - cooldownAt >= 95);
      assert.ok(starts[2] - starts[1] >= 43);
    } finally {
      release.resolve();
      await limited;
      await service.close();
    }
  },
);

test(
  "keeps completed decisions when Gemini asks for a longer cooldown",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["已判讀", "待判讀"]);
    let calls = 0;
    const classify = geminiNewsClassifier("offline-key", async () => {
      calls++;
      if (calls === 2) {
        return Response.json(
          {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.RetryInfo",
                  retryDelay: "90s",
                },
              ],
            },
          },
          { status: 429 },
        );
      }
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    outcome: "keep",
                    reason: "具體申報義務。",
                    tags: [],
                  }),
                },
              ],
            },
          },
        ],
      });
    });
    const service = await serve({ newsClassifier: classify });
    try {
      await service.request(runId, "start");
      const limited = await service.until("failed");
      assert.equal(limited.run.completed, 1);
      assert.match(limited.run.stopReason, /90 秒後繼續篩選/);
      assert.equal(calls, 2);
      await service.request(runId, "resume");
      const resumed = await service.until("complete");
      assert.equal(resumed.run.id, limited.run.id);
      assert.equal(resumed.run.completed, 2);
      assert.equal(calls, 3);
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
        return new Response("private provider message", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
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

test(
  "shows the original search snapshot beside historical filter decisions",
  { timeout: 5000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["原始標題"], ["新版標題"]);
    const service = await serve({
      async newsClassifier({ title, summary }) {
        assert.equal(title, "原始標題");
        assert.equal(summary, "原始標題摘要");
        return { outcome: "keep", reason: "原始判定依據。" };
      },
    });
    try {
      await service.request(runId, "start");
      const view = await service.until("complete");
      const results = await service.results();
      assert.equal(results.items[0].title, "新版標題");
      assert.equal(results.filterItems[0].title, "原始標題");
      assert.equal(
        results.filterItems[0].articleKey,
        view.decisions[0].articleKey,
      );
      assert.equal(results.filterItems[0].sourceId, view.decisions[0].sourceId);
    } finally {
      await service.close();
    }
  },
);

test(
  "reads publisher paragraphs through the real body reader only when needed",
  { timeout: 7000 },
  async (t) => {
    const { runId, serve } = await fixture(t, ["ETF 投資推薦", "官方申報義務"]);
    const network: string[] = [];
    const fetchLocal = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.startsWith(origin + "/")) return fetchLocal(input, init);
        network.push(url);
        if (url.endsWith("/robots.txt"))
          return new Response("User-agent: *\nAllow: /");
        assert.equal(url, origin + "/1");
        return new Response(`<html><head><meta name="description" content="網頁宣傳摘要"></head>
      <article><header><p>廣告</p></header><p>境外信託。</p><p>委託人須申報。</p></article></html>`);
      },
    );
    const service = await serve({
      async newsClassifier({ title, body }) {
        if (title.startsWith("ETF"))
          return {
            outcome: "exclude",
            reason: "投資推薦。",
            tags: ["市場行情與投資"],
          };
        if (!body) return { outcome: "need_article", reason: "需要正文。" };
        assert.equal(body, "境外信託。\n委託人須申報。");
        return { outcome: "keep", reason: "列出境外信託申報義務。" };
      },
    });
    try {
      await service.request(runId, "start");
      const view = await service.until("complete");
      assert.deepEqual(network, [origin + "/robots.txt", origin + "/1"]);
      assert.equal(
        view.decisions.find(({ articleKey }: { articleKey: string }) =>
          articleKey.endsWith("/1"),
        ).outcome,
        "keep",
      );
    } finally {
      await service.close();
    }
  },
);

test(
  "stopping a robots check leaves another search's publisher fetch running",
  { timeout: 8000 },
  async (t) => {
    const { runId, otherId, serve } = await fixture(
      t,
      ["較早的官方公告"],
      ["較新的官方公告"],
    );
    const firstRobots = deferred<void>();
    const secondAssessment = deferred<void>();
    const firstCancelled = deferred<void>();
    const fetchLocal = globalThis.fetch;
    let robotChecks = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.startsWith(origin + "/")) return fetchLocal(input, init);
        if (url.endsWith("/robots.txt")) {
          if (++robotChecks === 1) {
            return new Promise<Response>((_, reject) => {
              const signal = init?.signal;
              assert.ok(signal);
              signal.addEventListener(
                "abort",
                () => {
                  firstCancelled.resolve();
                  reject(signal.reason);
                },
                { once: true },
              );
              firstRobots.resolve();
            });
          }
          return new Response("User-agent: *\nAllow: /");
        }
        return new Response("<article><p>原文申報義務。</p></article>");
      },
    );
    const service = await serve({
      async newsClassifier({ title, body }) {
        if (body) return { outcome: "keep", reason: "正文說明申報義務。" };
        if (title === "較新的官方公告") secondAssessment.resolve();
        return { outcome: "need_article", reason: "需要正文。" };
      },
    });
    try {
      await service.request(runId, "start");
      await firstRobots.promise;
      await service.request(otherId, "start");
      await secondAssessment.promise;
      await setTimeout(0);
      await service.request(runId, "stop");
      await firstCancelled.promise;
      for (;;) {
        const view = await service.request(otherId);
        if (view.run.status !== "running") {
          assert.equal(view.run.status, "complete");
          assert.equal(view.decisions[0].outcome, "keep");
          break;
        }
        await setTimeout(10);
      }
      assert.equal(robotChecks, 2);
      assert.deepEqual((await service.request(runId)).decisions, []);
    } finally {
      await service.close();
    }
  },
);
