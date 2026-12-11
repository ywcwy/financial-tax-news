const byId = (id) => document.getElementById(id);
const form = byId("search-form");
const historySelect = byId("history");
const keywordFilter = byId("keyword-filter");
const topicSelect = byId("topic");
const resultSource = byId("result-source");
const draftKey = "financial-tax-news-search";
const runPath = (id) => "/search-runs/" + encodeURIComponent(id);
const runLink = (id) => "?run=" + encodeURIComponent(id);
const statusLabels = new Map([
  ["pending", "尚未開始"],
  ["running", "搜尋中"],
  ["complete", "完成"],
  ["partial", "部分完成"],
  ["failed", "執行失敗"],
]);
const stopLabels = new Map([
  ["before_window", "已查到早於起日的內容"],
  ["end_of_listing", "已查至來源結果末頁"],
  ["read_failed", "頁面讀取或驗證失敗"],
  ["repeated_page", "下一頁回傳相同內容"],
  ["wrong_page", "回傳頁碼與要求不符"],
  ["listing_changed", "翻頁期間列表可能變動"],
  ["date_order_changed", "列表日期順序異常"],
  ["interrupted", "搜尋未完成時服務停止"],
  ["coverage_limited", "可查範圍有限"],
  ["coverage_unverified", "時間窗涵蓋範圍待確認"],
  ["internal_error", "服務處理搜尋時發生錯誤"],
]);
const runDate = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  dateStyle: "short",
  timeStyle: "short",
});
let options;
let selectedKeywords = new Set();
let runId;
let runVersion = 0;
let pollTimer;
let articles = [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function trustedLink(url, label) {
  try {
    const link = new URL(url);
    if (link.protocol === "https:" || link.protocol === "http:") {
      const anchor = element("a", label);
      anchor.href = link.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      return anchor;
    }
  } catch {
    // Older exports may not have an absolute article URL.
  }
  return element("span", label);
}

async function request(path, init) {
  const response = await fetch(path, { ...init, cache: "no-store" });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || "無法讀取搜尋資料。");
    error.activeRunId = body.activeRunId;
    throw error;
  }
  return body;
}

function readDraft() {
  try {
    return JSON.parse(sessionStorage.getItem(draftKey)) ?? {};
  } catch {
    return {};
  }
}

function saveDraft() {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify(conditions()));
  } catch {
    // The current page still retains form values if browser storage is blocked.
  }
}

function conditions() {
  return {
    start: form.elements.start.value,
    end: form.elements.end.value,
    sourceIds: [...form.querySelectorAll("input[name=source]:checked")].map(
      (input) => input.value,
    ),
    keywords: [...selectedKeywords],
  };
}

function checkChoice(text, value, className) {
  const label = element("label", undefined, className);
  const input = element("input");
  input.type = "checkbox";
  input.value = value;
  label.append(input, element("span", text));
  return { label, input };
}

function renderSources(draft) {
  const selected = new Set(draft.sourceIds ?? []);
  for (const [kind, title] of [
    ["government", "官方來源"],
    ["media", "媒體來源"],
  ]) {
    const group = element("div", undefined, "source-group");
    group.append(element("h3", title));
    for (const source of options.sources.filter(
      (entry) => entry.kind === kind,
    )) {
      const labelText = [source.name, source.section]
        .filter(Boolean)
        .join(" · ");
      const { label, input } = checkChoice(
        labelText,
        source.id,
        "source-choice",
      );
      input.name = "source";
      input.dataset.kind = kind;
      input.disabled = !source.enabled;
      input.checked = source.enabled && selected.has(source.id);
      label.append(
        element("span", source.enabled ? "已啟用" : "已停用", "source-state"),
      );
      group.append(label);
    }
    byId("sources").append(group);
  }
}

function renderKeywords() {
  byId("keyword-count").textContent = "已選 " + selectedKeywords.size + " 個";
  const term = keywordFilter.value.trim().toLowerCase();
  const keywords = new Set(
    options.topics
      .filter(({ id }) => !topicSelect.value || id === topicSelect.value)
      .flatMap((topic) => topic.keywords),
  );
  const choices = [];
  for (const keyword of keywords) {
    if (!keyword.toLowerCase().includes(term)) continue;
    const { label, input } = checkChoice(keyword, keyword, "keyword-choice");
    input.checked = selectedKeywords.has(keyword);
    input.addEventListener("change", () => {
      if (input.checked) selectedKeywords.add(keyword);
      else selectedKeywords.delete(keyword);
      byId("keyword-count").textContent =
        "已選 " + selectedKeywords.size + " 個";
      saveDraft();
    });
    choices.push(label);
  }
  byId("keywords").replaceChildren(
    ...(choices.length
      ? choices
      : [element("p", "找不到符合的關鍵字。", "hint")]),
  );
}

async function loadOptions() {
  options = await request("/search-options");
  const draft = readDraft();
  const taipeiToday = new Intl.DateTimeFormat("sv-SE", {
    timeZone: options.timeZone,
    dateStyle: "short",
  }).format(new Date());
  form.elements.start.value = draft.start ?? taipeiToday;
  form.elements.end.value = draft.end ?? taipeiToday;
  const available = new Set(options.topics.flatMap((topic) => topic.keywords));
  selectedKeywords = new Set(
    (draft.keywords ?? []).filter((word) => available.has(word)),
  );
  renderSources(draft);
  topicSelect.add(new Option("全部主題", ""));
  for (const { id, name } of options.topics)
    topicSelect.add(new Option(name, id));
  renderKeywords();
  updateKeywordVisibility();
  byId("submit-search").disabled = false;
}

function updateKeywordVisibility() {
  byId("keyword-section").hidden = !form.querySelector(
    'input[data-kind="media"]:checked',
  );
}

function renderStatus(node, state) {
  node.dataset.state = state;
  node.textContent = statusLabels.get(state) ?? state;
}

function displayRun(run) {
  byId("run-detail").hidden = false;
  byId("run-window").textContent = run.window.start + " 至 " + run.window.end;
  byId("run-start").textContent = run.startedAt
    ? "開始時間 " + runDate.format(new Date(run.startedAt)) + "（台北）"
    : "開始時間未知";
  renderStatus(byId("run-status"), run.status);
  byId("run-message").textContent = stopLabels.get(run.stopReason) ?? "";
  const progress = run.sources.map((source) => {
    const row = element("div", undefined, "progress-row");
    const status = element("span", undefined, "status");
    renderStatus(status, source.status);
    row.append(element("span", source.name), status);
    const entry = element("li");
    entry.append(row);
    const details = [
      source.lastPage ? "第 " + source.lastPage + " 頁" : "",
      stopLabels.get(source.stopReason),
    ].filter(Boolean);
    if (details.length) entry.append(element("p", details.join(" · "), "hint"));
    return entry;
  });
  byId("progress").replaceChildren(...progress);
}

function drawArticles() {
  const filtered = articles.filter(
    ({ source }) => !resultSource.value || source?.id === resultSource.value,
  );
  byId("result-count").textContent = filtered.length + " 筆";
  const rows = filtered.map((article) => {
    const row = element("article", undefined, "article");
    const title = element("h3");
    title.append(trustedLink(article.url, article.title));
    const metadata = [
      article.publicationDate,
      article.publisher?.name,
      article.source?.name,
    ].filter(Boolean);
    row.append(title, element("p", metadata.join(" · "), "hint"));
    if (article.dateBasis) {
      const { field, raw, evidence, sourceUrl, listingUrl, page } =
        article.dateBasis;
      const date = element("p", undefined, "hint");
      const text = [field, raw, evidence, page ? "第 " + page + " 頁" : ""]
        .filter(Boolean)
        .join(" · ");
      date.append("日期依據 ", trustedLink(sourceUrl ?? listingUrl, text));
      row.append(date);
    }
    if (article.keywords.length) {
      const tags = element("p", undefined, "keywords");
      for (const keyword of article.keywords)
        tags.append(element("span", keyword, "keyword-tag"));
      row.append(tags);
    }
    return row;
  });
  byId("articles").replaceChildren(
    ...(rows.length ? rows : [element("p", "沒有符合的搜尋結果。", "hint")]),
  );
}

function displayResults(run, results) {
  articles = results.items;
  const sources = new Map(run.sources.map(({ id, name }) => [id, name]));
  for (const { source } of articles)
    if (source) sources.set(source.id, source.name);
  resultSource.replaceChildren(new Option("全部來源", ""));
  for (const [id, name] of sources) resultSource.add(new Option(name, id));
  drawArticles();

  const downloads = byId("downloads");
  downloads.replaceChildren();
  for (const [available, file, label] of [
    [run.downloads.markdown, "search-report.md", "下載 Markdown"],
    [run.downloads.json, "search-results.json", "下載 JSON"],
  ]) {
    if (!available) continue;
    const anchor = element("a", label);
    anchor.href = runPath(run.runId) + "/" + file;
    downloads.append(anchor);
  }

  const followUp = byId("follow-up");
  followUp.hidden = !results.followUps.length;
  followUp.open = !!results.followUps.length;
  byId("follow-up-summary").textContent =
    "待補查項目 · " + results.followUps.length;
  byId("follow-up-items").replaceChildren(
    ...results.followUps.map(({ sourceId, detail, item }) => {
      const source = sources.get(sourceId);
      const entry = element("li", [source, detail].filter(Boolean).join(" · "));
      if (item?.title) entry.append(" ", trustedLink(item.url, item.title));
      return entry;
    }),
  );
  byId("results").hidden = false;
}

async function loadHistory() {
  const runs = await request("/search-runs");
  historySelect.replaceChildren(
    new Option(runs.length ? "選擇搜尋執行" : "尚無搜尋紀錄", ""),
    ...runs.map((run) => {
      const started = run.startedAt
        ? runDate.format(new Date(run.startedAt))
        : "時間未知";
      const dates = run.window.start + " 至 " + run.window.end;
      return new Option(
        [started, dates, statusLabels.get(run.status) ?? run.status].join(
          " · ",
        ),
        run.runId,
      );
    }),
  );
  historySelect.value = runId ?? "";
  byId("history-message").textContent = "";
  return runs[0]?.runId;
}

function showHistoryError(error) {
  byId("history-message").textContent = error.message;
}

async function loadRun(id, version, refreshHistory = false) {
  try {
    const run = await request(runPath(id));
    if (version !== runVersion) return;
    displayRun(run);
    if (run.active) {
      pollTimer = setTimeout(() => void loadRun(id, version, true), 1200);
      return;
    }
    if (run.downloads.json) {
      const results = await request(runPath(id) + "/results");
      if (version !== runVersion) return;
      displayResults(run, results);
    }
    if (refreshHistory) void loadHistory().catch(showHistoryError);
  } catch (error) {
    if (version === runVersion) {
      byId("run-message").textContent = error.message;
      if (refreshHistory) {
        pollTimer = setTimeout(() => void loadRun(id, version, true), 2400);
      }
    }
  }
}

function selectRun(id, navigation = "push") {
  clearTimeout(pollTimer);
  const version = ++runVersion;
  runId = id || undefined;
  if (navigation === "push" && location.search !== (id ? runLink(id) : "")) {
    history.pushState({}, "", id ? runLink(id) : location.pathname);
  }
  historySelect.value = id ?? "";
  byId("results").hidden = true;
  byId("run-detail").hidden = true;
  byId("run-message").textContent = id
    ? "載入搜尋執行…"
    : "尚無顯示的搜尋執行。";
  if (id) void loadRun(id, version);
}

form.addEventListener("change", () => {
  updateKeywordVisibility();
  saveDraft();
});
topicSelect.addEventListener("change", renderKeywords);
keywordFilter.addEventListener("input", renderKeywords);
resultSource.addEventListener("change", drawArticles);
historySelect.addEventListener("change", () => selectRun(historySelect.value));
window.addEventListener("popstate", () => {
  selectRun(
    new URLSearchParams(location.search).get("run") ||
      historySelect.options[1]?.value,
    "none",
  );
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = byId("submit-search");
  const message = byId("form-message");
  const data = conditions();
  message.replaceChildren();
  if (!data.sourceIds.length) {
    message.textContent = "請選擇至少一個搜尋來源。";
    return;
  }
  if (data.start > data.end) {
    message.textContent = "起日不得晚於訖日。";
    return;
  }
  if (!byId("keyword-section").hidden && !data.keywords.length) {
    message.textContent = "選擇媒體來源時，請勾選至少一個關鍵字。";
    return;
  }
  saveDraft();
  submit.disabled = true;
  try {
    const run = await request("/search-runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    selectRun(run.runId);
    void loadHistory().catch(showHistoryError);
  } catch (error) {
    message.textContent = error.message;
    if (error.activeRunId) {
      const link = element("a", "查看執行進度");
      link.href = runLink(error.activeRunId);
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        selectRun(error.activeRunId);
        void loadHistory().catch(showHistoryError);
      });
      message.append(" ", link);
    }
  } finally {
    submit.disabled = false;
  }
});

void loadOptions().catch((error) => {
  byId("form-message").textContent = error.message;
});
const requestedRun = new URLSearchParams(location.search).get("run");
if (requestedRun) selectRun(requestedRun, "none");
void loadHistory()
  .then((latest) => {
    if (!runVersion) selectRun(latest, "none");
  })
  .catch(showHistoryError);
