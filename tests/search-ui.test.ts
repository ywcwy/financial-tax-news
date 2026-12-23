import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(
  new URL("../src/web/search-ui.js", import.meta.url),
  "utf8",
);

class Element extends EventTarget {
  value = "";
  type = "";
  textContent = "";
  disabled = false;
  checked = false;
  open = false;
  children: Element[] = [];
  elements = { start: { value: "" }, end: { value: "" } };
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  querySelectorAll() {
    return [];
  }
  setAttribute() {}
}

async function openSearchForm(draft: string | null) {
  const elements = new Map<string, Element>();
  function getElementById(id: string) {
    const element = elements.get(id) ?? new Element();
    elements.set(id, element);
    return element;
  }
  const { appendFilterDecision, showFilterStatus } = runInNewContext(
    script +
      `\n({ appendFilterDecision, showFilterStatus: (status) =>
        displayNewsFilter({ run: { status, total: 1, completed: 0 }, decisions: [] }, runVersion)
      });`,
    {
      document: { getElementById, createElement: () => new Element() },
      fetch: (path: string) =>
        path === "/search-options"
          ? Promise.resolve({
              ok: true,
              json: () => ({
                sources: [],
                timeZone: "Asia/Taipei",
                topics: [
                  {
                    id: "property",
                    name: "財產",
                    keywords: ["遺產稅", "財產移轉"],
                  },
                  {
                    id: "gifts",
                    name: "贈與",
                    keywords: ["財產移轉", "贈與稅"],
                  },
                ],
              }),
            })
          : new Promise(() => {}),
      location: { search: "" },
      sessionStorage: {
        getItem: () => draft,
        setItem: (_key: string, value: string) => (draft = value),
      },
      URLSearchParams,
      window: new EventTarget(),
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
  ) as {
    appendFilterDecision: (
      row: Element,
      article: { articleKey: string; sourceId: string },
      decision:
        | {
            outcome: string;
            reason: string;
            tags: string[];
            evidence: string[];
            ruleVersion: string;
          }
        | undefined,
    ) => void;
    showFilterStatus: (status: string) => void;
  };
  await setImmediate();
  function choices(element: Element): Element[] {
    return element.type === "checkbox"
      ? [element]
      : element.children.flatMap(choices);
  }
  return {
    get choices() {
      return choices(getElementById("keywords"));
    },
    get topics() {
      return getElementById("keywords").children;
    },
    element: getElementById,
    showFilterStatus,
    savedDraft: () => draft,
    renderDecision: (outcome?: string) => {
      const row = new Element();
      appendFilterDecision(
        row,
        { articleKey: "article", sourceId: "source" },
        outcome
          ? {
              outcome,
              reason: "AI 理由",
              tags: [],
              evidence: ["title"],
              ruleVersion: "1",
            }
          : undefined,
      );
      return row;
    },
  };
}

test("shows filtering in an empty outcome list until the run finishes", async () => {
  const form = await openSearchForm(null);
  const outcome = form.element("news-filter-outcome");
  const list = form.element("news-filter-articles");
  outcome.value = "keep";
  outcome.dispatchEvent(new Event("change"));
  assert.equal(list.children[0].textContent, "沒有符合的搜尋結果。");

  form.showFilterStatus("running");
  assert.equal(list.children[0].textContent, "篩選中…");
  outcome.value = "pending";
  outcome.dispatchEvent(new Event("change"));
  assert.equal(list.children[0].textContent, "篩選中…");

  form.showFilterStatus("complete");
  assert.equal(list.children[0].textContent, "目前沒有待確認的文章。");
  outcome.value = "keep";
  outcome.dispatchEvent(new Event("change"));
  assert.equal(list.children[0].textContent, "沒有符合的搜尋結果。");
});

function checked({ choices }: Awaited<ReturnType<typeof openSearchForm>>) {
  return [
    ...new Set(
      choices.filter((choice) => choice.checked).map((choice) => choice.value),
    ),
  ];
}

test("offers manual override for all AI outcomes and waits for a decision", async () => {
  const form = await openSearchForm(null);
  function containsOverride(element: Element): boolean {
    return (
      (element.type === "button" && element.textContent === "人工改判") ||
      element.children.some(containsOverride)
    );
  }
  for (const outcome of ["keep", "exclude", "pending"]) {
    assert.ok(containsOverride(form.renderDecision(outcome)), outcome);
  }
  assert.equal(containsOverride(form.renderDecision()), false);
});

test("defaults to all media keywords and restores explicit selections", async () => {
  const first = await openSearchForm(null);
  assert.deepEqual(checked(first), ["遺產稅", "財產移轉", "贈與稅"]);
  assert.deepEqual(
    first.topics.map(({ children }) => children[0].textContent),
    ["財產", "贈與"],
  );

  first.topics[0].open = true;
  first.choices[1].checked = false;
  first.choices[1].dispatchEvent(new Event("change"));
  assert.ok(
    first.choices
      .filter(({ value }) => value === "財產移轉")
      .every(({ checked }) => !checked),
  );
  assert.deepEqual(checked(await openSearchForm(first.savedDraft())), [
    "遺產稅",
    "贈與稅",
  ]);
  assert.deepEqual(checked(await openSearchForm('{"keywords":[]}')), []);
});

test("changes all keywords in a topic or the whole catalogue even while filtered", async () => {
  const form = await openSearchForm(null);
  const filter = form.element("keyword-filter");
  const selectAll = form.element("select-all-keywords");
  const clearAll = form.element("clear-keywords");
  const count = form.element("keyword-count");
  assert.equal(count.textContent, "已選 3 個");
  assert.equal(selectAll.disabled, true);

  filter.value = "贈與稅";
  filter.dispatchEvent(new Event("input"));
  assert.equal(form.topics.length, 1);
  const [selectTopic, clearTopic] =
    form.topics[0].children[1].children[0].children;
  assert.equal(selectTopic.disabled, true);
  clearTopic.dispatchEvent(new Event("click"));
  assert.equal(clearTopic.disabled, true);
  assert.deepEqual(JSON.parse(form.savedDraft()!).keywords, ["遺產稅"]);
  selectTopic.dispatchEvent(new Event("click"));
  assert.equal(selectTopic.disabled, true);
  assert.deepEqual(JSON.parse(form.savedDraft()!).keywords, [
    "遺產稅",
    "財產移轉",
    "贈與稅",
  ]);

  clearAll.dispatchEvent(new Event("click"));
  assert.equal(clearAll.disabled, true);
  assert.equal(count.textContent, "已選 0 個");
  assert.deepEqual(checked(await openSearchForm(form.savedDraft())), []);
  selectAll.dispatchEvent(new Event("click"));
  assert.deepEqual(checked(form), ["贈與稅"]);
  assert.equal(count.textContent, "已選 3 個");
  assert.deepEqual(checked(await openSearchForm(form.savedDraft())), [
    "遺產稅",
    "財產移轉",
    "贈與稅",
  ]);
});

test("keeps media topics collapsed until opened or matched by a keyword filter", async () => {
  const form = await openSearchForm(null);
  const filter = form.element("keyword-filter");
  assert.deepEqual(
    form.topics.map(({ open }) => open),
    [false, false],
  );

  form.element("clear-keywords").dispatchEvent(new Event("click"));
  assert.deepEqual(
    form.topics.map(({ open }) => open),
    [false, false],
  );
  assert.equal(
    form.topics[0].children[0].children[0].textContent,
    "已選 0 / 2",
  );

  form.topics[0].open = true;
  filter.value = "贈與稅";
  filter.dispatchEvent(new Event("input"));
  assert.equal(form.topics[0].children[0].textContent, "贈與");
  assert.equal(form.topics[0].open, true);

  filter.value = "";
  filter.dispatchEvent(new Event("input"));
  assert.deepEqual(
    form.topics.map(({ open }) => open),
    [true, false],
  );
  assert.deepEqual(checked(form), []);
});
