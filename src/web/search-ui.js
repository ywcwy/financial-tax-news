const byId = (id) => document.getElementById(id);
const form = byId("search-form");
const historySelect = byId("history");
const historySource = byId("history-source");
const keywordList = byId("keywords");
const selectAllSources = byId("select-all-sources");
const clearSources = byId("clear-sources");
const keywordFilter = byId("keyword-filter");
const topicSelect = byId("topic");
const draftKey = "financial-tax-news-search";
const runPollIntervalMs = 3000;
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
let historyRuns = [];
const expandedSources = new Set();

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

function sourceLabel({ label, name, publisher, section }) {
  return (
    label ?? [publisher?.name ?? name, section].filter(Boolean).join(" · ")
  );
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
      const { label, input } = checkChoice(
        sourceLabel(source),
        source.id,
        "source-choice",
      );
      input.name = "source";
      input.dataset.kind = kind;
      input.disabled = !source.enabled;
      input.checked = source.enabled && selected.has(source.id);
      if (!source.enabled) {
        label.append(element("span", "已停用", "source-state"));
      }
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
  keywordList.replaceChildren(
    ...(choices.length
      ? choices
      : [element("p", "找不到符合的關鍵字。", "hint")]),
  );
  keywordList.scrollTop = 0;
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
  updateSourceControls();
  byId("submit-search").disabled = false;
}

function updateSourceControls() {
  const enabled = [...form.querySelectorAll('input[name="source"]:enabled')];
  selectAllSources.disabled = enabled.every((input) => input.checked);
  clearSources.disabled = !enabled.some((input) => input.checked);
  byId("keyword-section").hidden = !enabled.some(
    (input) => input.dataset.kind === "media" && input.checked,
  );
}

function setSources(checked) {
  for (const input of form.querySelectorAll('input[name="source"]:enabled')) {
    input.checked = checked;
  }
  updateSourceControls();
  saveDraft();
}

function renderStatus(node, state) {
  node.dataset.state = state;
  node.textContent = statusLabels.get(state) ?? state;
}

function partialSourceDetails(run, source, status, index) {
  const panel = element("div", undefined, "partial-reasons");
  panel.id = "source-reason-" + index;
  panel.hidden = !expandedSources.has(source.id);
  const code =
    source.stopReason ?? (run.sources.length === 1 ? run.stopReason : null);
  panel.append(
    element("p", stopLabels.get(code) ?? code ?? "這筆紀錄未保存停止原因。"),
  );

  status.type = "button";
  status.id = "source-status-" + index;
  status.setAttribute("aria-label", source.name + "：部分完成");
  status.setAttribute("aria-controls", panel.id);
  status.setAttribute("aria-expanded", String(!panel.hidden));
  status.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    status.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) expandedSources.delete(source.id);
    else expandedSources.add(source.id);
  });

  const jump = element("button", "查看此來源的待補查項目");
  jump.type = "button";
  jump.dataset.followUpSource = source.id;
  jump.hidden = true;
  jump.addEventListener("click", () => {
    const item = [...byId("follow-up-items").children].find(
      (entry) => entry.dataset.sourceId === source.id,
    );
    if (item) {
      byId("follow-up").open = true;
      item.focus();
    }
  });
  panel.append(jump);
  return panel;
}

function displayProgressLog(messages = []) {
  const panel = byId("search-log");
  const lines = byId("search-log-lines");
  const text = messages.join("\n");
  panel.hidden = !text;
  if (text === lines.textContent) return;

  const followLatest =
    lines.scrollHeight - lines.clientHeight - lines.scrollTop <= 2;
  lines.textContent = text;
  if (followLatest) lines.scrollTop = lines.scrollHeight;
}

function showLastSearchNote(run) {
  if (
    !run.progressLog?.length ||
    !["complete", "partial"].includes(run.status)
  ) {
    return;
  }
  const sources = run.sources.map(sourceLabel).join("、");
  byId("last-search-text").textContent = `上次搜尋（${sources}）已結束，請至`;
  byId("last-search-note").hidden = false;
}

function displayRun(run) {
  displayProgressLog(run.progressLog);
  byId("run-detail").hidden = false;
  const reason = stopLabels.get(run.stopReason) ?? run.stopReason;
  byId("run-message").textContent = !run.sources.length
    ? [statusLabels.get(run.status), reason].filter(Boolean).join(" · ")
    : run.status === "failed"
      ? (reason ?? "搜尋執行失敗。")
      : "";

  const list = byId("progress");
  const focusedId = list.contains(document.activeElement)
    ? document.activeElement.id
    : "";
  const progress = run.sources.map((source, index) => {
    const row = element("div", undefined, "progress-row");
    const partial = source.status === "partial";
    const status = element(
      partial ? "button" : "span",
      undefined,
      partial ? "status status-toggle" : "status",
    );
    renderStatus(status, source.status);
    row.append(element("span", source.name), status);
    const entry = element("li");
    entry.append(row);
    const details = [
      source.lastPage ? "第 " + source.lastPage + " 頁" : "",
      partial ? "" : stopLabels.get(source.stopReason),
    ].filter(Boolean);
    if (details.length) entry.append(element("p", details.join(" · "), "hint"));
    const total = element("p", undefined, "hint");
    total.dataset.sourceTotal = source.id;
    total.hidden = true;
    entry.append(total);
    if (partial) entry.append(partialSourceDetails(run, source, status, index));
    return entry;
  });
  list.replaceChildren(...progress);
  if (focusedId) byId(focusedId)?.focus({ preventScroll: true });
}

function drawArticles(articles) {
  const rows = articles.map((article) => {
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
    for (const [keywords, label] of [
      [article.keywords, ""],
      [article.contentTags ?? [], "內容標籤"],
    ]) {
      if (!keywords.length) continue;
      const tags = element("p", undefined, "keywords");
      if (label) tags.append(element("span", label, "hint"));
      for (const keyword of keywords)
        tags.append(element("span", keyword, "keyword-tag"));
      row.append(tags);
    }
    return row;
  });
  byId("articles").replaceChildren(
    ...(rows.length ? rows : [element("p", "沒有符合的搜尋結果。", "hint")]),
  );
}

function displayArticleFilters(articles) {
  const eligibleArticles = articles
    .filter(
      (article) =>
        article.publisher?.kind !== "government" || article.contentTags?.length,
    )
    .map((article) => ({
      article,
      tags: [...(article.keywords ?? []), ...(article.contentTags ?? [])],
    }));
  const tags = [...new Set(eligibleArticles.flatMap(({ tags }) => tags))].sort(
    (a, b) => a.localeCompare(b, "zh-Hant-TW"),
  );
  const selected = new Set(tags);
  const filters = byId("result-tags");
  const count = byId("result-count");

  function renderArticles() {
    const matches = eligibleArticles
      .filter(
        ({ tags }) => !tags.length || tags.some((tag) => selected.has(tag)),
      )
      .map(({ article }) => article);
    drawArticles(matches);
    count.textContent = matches.length + " 筆新聞";
  }

  filters.replaceChildren(
    ...tags.map((tag) => {
      const button = element("button", tag);
      button.type = "button";
      button.setAttribute("aria-pressed", "true");
      button.addEventListener("click", () => {
        if (!selected.delete(tag)) selected.add(tag);
        button.setAttribute("aria-pressed", String(selected.has(tag)));
        renderArticles();
      });
      return button;
    }),
  );
  filters.hidden = !tags.length;
  renderArticles();
}

function displayResults(run, results) {
  const sources = new Map(run.sources.map(({ id, name }) => [id, name]));
  const singleSourceId =
    run.sources.length === 1 ? run.sources[0].id : undefined;
  const totals = new Map();
  for (const { source } of results.items) {
    if (source) sources.set(source.id, source.name);
    const id = source?.id ?? singleSourceId;
    totals.set(id, (totals.get(id) ?? 0) + 1);
  }
  for (const total of byId("progress").querySelectorAll(
    "[data-source-total]",
  )) {
    total.textContent =
      "共 " + (totals.get(total.dataset.sourceTotal) ?? 0) + " 筆新聞";
    total.hidden = false;
  }
  displayArticleFilters(results.items);

  const followUp = byId("follow-up");
  followUp.hidden = !results.followUps.length;
  followUp.open = !!results.followUps.length;
  byId("follow-up-summary").textContent =
    "待補查項目 · " + results.followUps.length;
  const followUpSources = new Set();
  byId("follow-up-items").replaceChildren(
    ...results.followUps.map(({ sourceId = singleSourceId, detail, item }) => {
      const source = sources.get(sourceId);
      const entry = element("li", [source, detail].filter(Boolean).join(" · "));
      if (sourceId) {
        followUpSources.add(sourceId);
        entry.dataset.sourceId = sourceId;
        entry.tabIndex = -1;
      }
      if (item?.title) entry.append(" ", trustedLink(item.url, item.title));
      return entry;
    }),
  );
  for (const button of byId("progress").querySelectorAll(
    "[data-follow-up-source]",
  )) {
    button.hidden = !followUpSources.has(button.dataset.followUpSource);
  }
  byId("results").hidden = false;
}

function historySourceKey(source) {
  return (
    source.historySourceId ?? (source.id === "legacy" ? source.url : source.id)
  );
}

function visibleHistory() {
  return historyRuns.filter(
    (run) =>
      !historySource.value ||
      run.sources?.some(
        (source) => historySourceKey(source) === historySource.value,
      ),
  );
}

function renderHistory() {
  const runs = visibleHistory();
  historySelect.disabled = !runs.length;
  historySelect.replaceChildren(
    new Option(runs.length ? "選擇搜尋執行" : "沒有符合的搜尋紀錄", ""),
    ...runs.map((run) => {
      const started = run.startedAt
        ? runDate.format(new Date(run.startedAt))
        : "執行時間未知";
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
  return runs;
}

async function loadHistory() {
  historyRuns = await request("/search-runs");
  const sourceFilter = historySource.value;
  const sources = new Map();
  for (const run of historyRuns) {
    for (const source of run.sources ?? []) {
      const key = historySourceKey(source);
      if (!sources.has(key)) sources.set(key, source.name);
    }
  }
  const sortedSources = [...sources].sort((a, b) =>
    a[1].localeCompare(b[1], "zh-Hant-TW"),
  );
  historySource.replaceChildren(
    new Option("全部來源", ""),
    ...sortedSources.map(([id, name]) => new Option(name, id)),
  );
  historySource.disabled = !sources.size;
  historySource.value = sources.has(sourceFilter) ? sourceFilter : "";
  byId("history-message").textContent = "";
  return renderHistory()[0]?.runId;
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
      pollTimer = setTimeout(
        () => void loadRun(id, version, true),
        runPollIntervalMs,
      );
      return;
    }
    if (run.downloads.json) {
      const results = await request(runPath(id) + "/results");
      if (version !== runVersion) return;
      displayResults(run, results);
      showLastSearchNote(run);
    }
    if (refreshHistory) void loadHistory().catch(showHistoryError);
  } catch (error) {
    if (version === runVersion) {
      byId("run-message").textContent = error.message;
      if (refreshHistory) {
        pollTimer = setTimeout(
          () => void loadRun(id, version, true),
          runPollIntervalMs,
        );
      }
    }
  }
}

function selectRun(id, navigation = "push") {
  clearTimeout(pollTimer);
  expandedSources.clear();
  const version = ++runVersion;
  runId = id || undefined;
  displayProgressLog();
  byId("last-search-note").hidden = true;
  if (navigation === "push" && location.search !== (id ? runLink(id) : "")) {
    history.pushState({}, "", id ? runLink(id) : location.pathname);
  }
  if (
    id &&
    historySource.value &&
    !visibleHistory().some((run) => run.runId === id)
  ) {
    historySource.value = "";
    renderHistory();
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
  updateSourceControls();
  saveDraft();
});
selectAllSources.addEventListener("click", () => setSources(true));
clearSources.addEventListener("click", () => setSources(false));
topicSelect.addEventListener("change", renderKeywords);
keywordFilter.addEventListener("input", renderKeywords);
byId("last-search-link").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  byId("result-heading").focus();
});
historySelect.addEventListener("change", () => selectRun(historySelect.value));
historySource.addEventListener("change", () => {
  const runs = renderHistory();
  if (!runs.some((run) => run.runId === runId)) selectRun(runs[0]?.runId);
});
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
