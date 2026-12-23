const byId = (id) => document.getElementById(id);
const form = byId("search-form");
const historySelect = byId("history");
const historySource = byId("history-source");
const keywordList = byId("keywords");
const selectAllSources = byId("select-all-sources");
const clearSources = byId("clear-sources");
const selectAllKeywords = byId("select-all-keywords");
const clearKeywords = byId("clear-keywords");
const keywordFilter = byId("keyword-filter");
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
let allKeywords = [];
let selectedKeywords = new Set();
const visibleKeywordInputs = [];
const topicKeywordActions = [];
const expandedKeywordTopics = new Set();
let filteringKeywords = false;
let runId;
let runVersion = 0;
let eventController;
let eventVersions;
let eventView = "current";
let eventDraft;
let eventRevisionRequest;
let eventVersionRead = 0;
let eventScopeRefreshPending = false;
let targetEventOperation;
let hasSavedEvents = false;
let hasLegacyEventArticles = false;
let pollTimer;
let historyRuns = [];
let filterPollTimer;
let filterPollVersion = 0;
let filterView = null;
let filterDecisions = new Map();
let previousOverrides = new Map();
let filterActionPending = false;
let filterHasArticles = false;
let filterArticles = [];
const resultTabs = [...byId("result-tabs").querySelectorAll("[role=tab]")];
const filterOutcome = byId("news-filter-outcome");
const overrideDialog = byId("filter-override");
const overrideForm = byId("filter-override-form");
const overrideOutcome = byId("filter-override-outcome");
const overrideReason = byId("filter-override-reason");
const overrideTags = byId("filter-override-tags");
const overrideError = byId("filter-override-error");
const suggestTagButton = byId("suggest-exclusion-tag");
const suggestionStatus = byId("exclusion-tag-suggestion-status");
const newTagOption = byId("new-exclusion-tag");
const newTagSelected = byId("select-new-exclusion-tag");
const newTagName = byId("new-exclusion-tag-name");
const newTagDescription = byId("new-exclusion-tag-description");
const publishNewTag = byId("publish-new-exclusion-tag");
const reviseTagOption = byId("revise-exclusion-tag");
const reviseTagSelected = byId("confirm-revise-exclusion-tag");
const revisedTagDescription = byId("revised-exclusion-tag-description");
const useSuggestedReason = byId("use-suggested-exclusion-reason");
const ruleDialog = byId("exclusion-rule-dialog");
const ruleName = byId("exclusion-rule-name");
const ruleDescription = byId("exclusion-rule-description");
const ruleEnabled = byId("exclusion-rule-enabled");
const ruleError = byId("exclusion-rule-error");
const manageRules = byId("manage-exclusion-rules");
let overrideTarget;
let overrideRulesRevision;
let revisedTagName;
let suggestedReason;
let suggestionController;
let ruleEditorView;
let ruleSaving = false;
const filterLabels = { keep: "保留", exclude: "明確排除", pending: "待確認" };
const filterEvidenceLabels = {
  title: "標題",
  summary: "已有摘要",
  original: "原文正文",
};

function decisionFor(article) {
  return filterDecisions.get(filterArticleId(article));
}

function filterArticleId({ sourceId, articleKey }) {
  return JSON.stringify([sourceId, articleKey]);
}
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
    error.status = response.status;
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

function updateKeywordActions() {
  byId("keyword-count").textContent = "已選 " + selectedKeywords.size + " 個";
  for (const input of visibleKeywordInputs) {
    input.checked = selectedKeywords.has(input.value);
  }
  selectAllKeywords.disabled = allKeywords.every((word) =>
    selectedKeywords.has(word),
  );
  clearKeywords.disabled = selectedKeywords.size === 0;
  for (const { select, clear, keywords, count } of topicKeywordActions) {
    const selected = keywords.filter((word) =>
      selectedKeywords.has(word),
    ).length;
    count.textContent = `已選 ${selected} / ${keywords.length}`;
    select.disabled = selected === keywords.length;
    clear.disabled = selected === 0;
  }
}

function setKeywords(keywords, checked) {
  for (const keyword of keywords) {
    if (checked) selectedKeywords.add(keyword);
    else selectedKeywords.delete(keyword);
  }
  updateKeywordActions();
  saveDraft();
}

function renderKeywords() {
  const term = keywordFilter.value.trim().toLowerCase();
  const groups = [];
  if (!filteringKeywords) {
    expandedKeywordTopics.clear();
    for (const { id, group } of topicKeywordActions) {
      if (group.open) expandedKeywordTopics.add(id);
    }
  }
  filteringKeywords = term.length > 0;
  visibleKeywordInputs.length = 0;
  topicKeywordActions.length = 0;
  for (const topic of options.topics) {
    const keywords = [...new Set(topic.keywords)];
    const visible = keywords.filter((keyword) =>
      keyword.toLowerCase().includes(term),
    );
    if (!visible.length) continue;
    const group = element("details", undefined, "keyword-topic");
    group.open = filteringKeywords || expandedKeywordTopics.has(topic.id);
    const summary = element("summary", topic.name);
    const count = element("span", undefined, "keyword-topic-count");
    summary.append(count);
    const content = element("div", undefined, "keyword-topic-content");
    const actions = element("div", undefined, "source-actions");
    const select = element("button", "全勾");
    const clear = element("button", "全刪");
    select.type = clear.type = "button";
    select.setAttribute("aria-label", "全勾" + topic.name + "關鍵字");
    clear.setAttribute("aria-label", "全刪" + topic.name + "關鍵字");
    select.addEventListener("click", () => setKeywords(keywords, true));
    clear.addEventListener("click", () => setKeywords(keywords, false));
    topicKeywordActions.push({
      id: topic.id,
      group,
      select,
      clear,
      keywords,
      count,
    });
    actions.append(select, clear);
    const choices = element("div", undefined, "keyword-choices");
    for (const keyword of visible) {
      const { label, input } = checkChoice(keyword, keyword, "keyword-choice");
      input.addEventListener("change", () =>
        setKeywords([keyword], input.checked),
      );
      visibleKeywordInputs.push(input);
      choices.append(label);
    }
    content.append(actions, choices);
    group.append(summary, content);
    groups.push(group);
  }
  keywordList.replaceChildren(
    ...(groups.length
      ? groups
      : [element("p", "找不到符合的關鍵字。", "hint")]),
  );
  updateKeywordActions();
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
  allKeywords = [...available];
  selectedKeywords = Array.isArray(draft.keywords)
    ? new Set(draft.keywords.filter((word) => available.has(word)))
    : new Set(available);
  renderSources(draft);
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
      selectResultView("result-heading");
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

function appendFilterDecision(row, article, decision) {
  if (!decision) {
    row.append(element("p", "尚未篩選", "article-decision"));
    return;
  }
  const panel = element("div", undefined, "decision-panel");
  row.append(panel);
  const { manual } = decision;
  const heading = element("div", undefined, "decision-heading");
  panel.append(heading);
  if (manual) {
    heading.append(
      element(
        "p",
        filterLabels[manual.outcome] + " · 人工改判",
        "article-decision",
      ),
    );
    panel.append(
      element("p", manual.reason, "decision-note"),
      element("p", runDate.format(new Date(manual.decidedAt)), "decision-note"),
    );
    appendDecisionTags(panel, manual.tags, manual.newTag);
  }
  const status = element(
    "p",
    (manual ? "AI 原判定 · " : "") + filterLabels[decision.outcome],
    manual ? "decision-note" : "article-decision",
  );
  (manual ? panel : heading).append(status);
  const button = element("button", manual ? "編輯人工改判" : "人工改判");
  button.type = "button";
  button.addEventListener("click", () => openFilterOverride(article, decision));
  heading.append(button);
  if (decision.pendingReason) {
    status.append(
      decision.pendingReason === "no_exclusion_tag"
        ? " · 沒有適用的排除標籤"
        : " · 資料不足",
    );
  }
  panel.append(element("p", decision.reason, "decision-note"));
  appendDecisionTags(panel, decision.tags);
  const evidence = decision.evidence
    .map((kind) => filterEvidenceLabels[kind])
    .join("、");
  const details = element(
    "p",
    `依據：${evidence} · 規則版本 ${decision.ruleVersion}`,
    "decision-note",
  );
  if (decision.original) {
    details.append(
      " · ",
      trustedLink(decision.original.url, "補讀原文"),
      " · " + runDate.format(new Date(decision.original.readAt)),
    );
  }
  panel.append(details);
  const history = previousOverrides.get(filterArticleId(article));
  if (history?.length) {
    const records = element("details", undefined, "decision-history");
    records.append(element("summary", "歷次人工改判", "decision-note"));
    for (const record of history) {
      const entry = element("div", undefined, "decision-panel");
      entry.append(
        element(
          "p",
          filterLabels[record.outcome] +
            " · " +
            runDate.format(new Date(record.decidedAt)),
          "decision-note",
        ),
        element("p", record.reason, "decision-note"),
      );
      appendDecisionTags(entry, record.tags, record.newTag);
      entry.append(
        element(
          "p",
          "AI 原判定 · " +
            filterLabels[record.ai.outcome] +
            " · " +
            record.ai.reason,
          "decision-note",
        ),
      );
      appendDecisionTags(entry, record.ai.tags ?? []);
      records.append(entry);
    }
    panel.append(records);
  }
}

function appendDecisionTags(panel, values, newTag) {
  if (!values.length) return;
  const tags = element("p", undefined, "decision-tags");
  tags.append(...values.map((tag) => element("span", tag, "decision-tag")));
  panel.append(tags);
  if (newTag) {
    panel.append(
      element("p", newTag.name + " · " + newTag.description, "decision-note"),
    );
  }
}

function showNewExclusionTag(tag, checked = false) {
  newTagOption.hidden = !tag;
  newTagSelected.checked = checked;
  newTagName.value = tag?.name ?? "";
  newTagDescription.value = tag?.description ?? "";
  publishNewTag.checked = false;
}

function showExistingExclusionTag(tag) {
  revisedTagName = tag?.name;
  reviseTagOption.hidden = !tag;
  reviseTagSelected.checked = false;
  byId("existing-exclusion-tag-description").textContent = tag
    ? "原本的說明 · " + tag.description
    : "";
  revisedTagDescription.value =
    tag?.proposedDescription ?? tag?.description ?? "";
}

async function suggestExclusionTag() {
  if (!overrideTarget || suggestionController || filterActionPending) return;
  const { sourceId, articleKey, filterRunId } = overrideTarget;
  const controller = new AbortController();
  suggestionController = controller;
  suggestTagButton.disabled = true;
  suggestionStatus.textContent = "正在取得 AI 推薦…";
  try {
    const suggestion = await request(
      runPath(runId) + "/news-filter/suggest-exclusion-tag",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceId,
          articleKey,
          filterRunId,
          reason: overrideReason.value.trim(),
          rulesRevision: overrideRulesRevision,
        }),
        signal: controller.signal,
      },
    );
    if (controller.signal.aborted) return;
    if (suggestion.kind === "new") {
      showExistingExclusionTag();
      if (newTagSelected.checked) {
        suggestionStatus.textContent =
          "AI 建議「" + suggestion.name + "」 · " + suggestion.description;
      } else {
        showNewExclusionTag(suggestion);
        suggestionStatus.textContent = "AI 建議新標籤。請勾選後確認改判。";
      }
    } else if (suggestion.kind === "existing") {
      if (!newTagSelected.checked) showNewExclusionTag();
      showExistingExclusionTag(suggestion);
      suggestionStatus.textContent =
        "AI 推薦既有標籤「" + suggestion.name + "」。請在下方勾選。";
    } else {
      suggestionStatus.textContent =
        "AI 找不到有足夠依據的排除標籤。你可以選擇既有標籤，或按「手動新增標籤」。";
    }
    suggestedReason = suggestion.reason;
    if (suggestedReason && !overrideReason.value.trim())
      overrideReason.value = suggestedReason;
    useSuggestedReason.hidden =
      !suggestedReason || overrideReason.value === suggestedReason;
  } catch (error) {
    if (!controller.signal.aborted)
      suggestionStatus.textContent = error.message;
  } finally {
    if (suggestionController === controller) {
      suggestionController = undefined;
      suggestTagButton.disabled = false;
    }
  }
}

function cancelTagSuggestion() {
  suggestionController?.abort();
  suggestionController = undefined;
  suggestTagButton.disabled = false;
  suggestionStatus.textContent = "";
}

function addManualExclusionTag() {
  if (filterActionPending) return;
  if (suggestionController) cancelTagSuggestion();
  if (newTagOption.hidden) showNewExclusionTag({ name: "", description: "" });
  newTagSelected.checked = true;
  overrideError.textContent = "";
  newTagName.focus();
}

function openFilterOverride(article, decision) {
  overrideTarget = decision;
  overrideRulesRevision = filterView.exclusionTagsRevision;
  byId("filter-override-article").replaceChildren(
    trustedLink(article.url, article.title),
  );
  overrideOutcome.value = decision.manual?.outcome ?? "";
  overrideReason.value = decision.manual?.reason ?? "";
  overrideTags.hidden = overrideOutcome.value !== "exclude";
  cancelTagSuggestion();
  showExistingExclusionTag();
  useSuggestedReason.hidden = true;
  suggestedReason = undefined;
  const savedTag = decision.manual?.newTag;
  const articleTag =
    savedTag && !Object.hasOwn(filterView.exclusionTags, savedTag.name)
      ? savedTag
      : undefined;
  showNewExclusionTag(articleTag, !!articleTag);
  byId("filter-override-tag-options").replaceChildren(
    ...Object.entries(filterView.exclusionTags).map(([tag, description]) => {
      const { label, input } = checkChoice(tag, tag, "override-tag");
      input.checked = decision.manual?.tags.includes(tag) ?? false;
      label.title = description;
      return label;
    }),
  );
  overrideError.textContent = "";
  overrideDialog.showModal();
}

async function saveFilterOverride(event) {
  event.preventDefault();
  if (!overrideTarget || filterActionPending) return;
  const { sourceId, articleKey, filterRunId } = overrideTarget;
  const outcome = overrideOutcome.value;
  const reason = overrideReason.value.trim();
  const tags =
    outcome === "exclude"
      ? [
          ...byId("filter-override-tag-options").querySelectorAll(
            "input:checked",
          ),
        ].map((input) => input.value)
      : [];
  const newTag =
    outcome === "exclude" && newTagSelected.checked
      ? {
          name: newTagName.value.trim(),
          description: newTagDescription.value.trim(),
        }
      : undefined;
  const reviseTag =
    outcome === "exclude" && reviseTagSelected.checked
      ? {
          name: revisedTagName,
          description: revisedTagDescription.value.trim(),
        }
      : undefined;
  if (!reason || (outcome === "exclude" && !tags.length && !newTag)) {
    overrideError.textContent = reason
      ? "請選擇至少一個排除標籤。"
      : "請填寫改判理由。";
    const firstTag = newTagOption.hidden
      ? (byId("filter-override-tag-options").querySelector("input") ??
        suggestTagButton)
      : newTagSelected;
    (reason ? firstTag : overrideReason).focus();
    return;
  }
  if (newTag && (!newTag.name || !newTag.description)) {
    overrideError.textContent = "請填寫新標籤的名稱和適用說明。";
    (newTag.name ? newTagDescription : newTagName).focus();
    return;
  }
  if (
    (reviseTag && (!tags.includes(reviseTag.name) || !reviseTag.description)) ||
    (reviseTag && newTag && publishNewTag.checked)
  ) {
    overrideError.textContent =
      "請選取要更新的標籤並填寫名稱和說明。每次確認可更新一個共用標籤。";
    return;
  }

  const version = runVersion;
  cancelTagSuggestion();
  const save = overrideForm.querySelector("[type=submit]");
  filterActionPending = true;
  save.disabled = true;
  ++filterPollVersion;
  clearTimeout(filterPollTimer);
  try {
    const view = await request(runPath(runId) + "/news-filter/override", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceId,
        articleKey,
        filterRunId,
        outcome,
        reason,
        tags,
        newTag,
        reviseTag,
        publishNewTag: !!newTag && publishNewTag.checked,
        rulesRevision: overrideRulesRevision,
        manualDecidedAt: overrideTarget.manual?.decidedAt ?? null,
      }),
    });
    if (version !== runVersion) return;
    filterActionPending = false;
    overrideDialog.close();
    displayNewsFilter(view, version);
    filterOutcome.focus();
  } catch (error) {
    if (version !== runVersion) return;
    filterActionPending = false;
    overrideError.textContent = error.message;
    void pollNewsFilter(version);
  } finally {
    save.disabled = false;
  }
}

function showRuleEditor(view, selected) {
  ruleEditorView = view;
  const edits = view.exclusionRuleEdits ?? [];
  ruleName.replaceChildren(
    ...edits.map((edit) => {
      const option = element(
        "option",
        edit.name + (edit.enabled ? "" : " · 已停用"),
      );
      option.value = edit.name;
      return option;
    }),
  );
  if (edits.some(({ name }) => name === selected)) ruleName.value = selected;
  byId("exclusion-rule-fields").hidden = !edits.length;
  byId("exclusion-rule-empty").hidden = !!edits.length;
  byId("save-exclusion-rule").hidden = !edits.length;
  showSelectedRule();
}

function showSelectedRule() {
  const edit = ruleEditorView?.exclusionRuleEdits?.find(
    ({ name }) => name === ruleName.value,
  );
  ruleDescription.value = edit?.description ?? "";
  ruleEnabled.checked = edit?.enabled ?? false;
  byId("exclusion-rule-enabled-option").hidden = !edit?.custom;
  ruleError.textContent = "";
}

async function saveExclusionRule(event) {
  event.preventDefault();
  if (!ruleEditorView || ruleSaving) return;
  const name = ruleName.value;
  const description = ruleDescription.value.trim();
  if (!name || !description) {
    ruleError.textContent = "請填寫適用說明。";
    return;
  }
  const save = byId("save-exclusion-rule");
  const version = runVersion;
  ruleSaving = true;
  save.disabled = true;
  try {
    const view = await request(
      runPath(runId) + "/news-filter/exclusion-rules",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          description,
          enabled: ruleEnabled.checked,
          rulesRevision: ruleEditorView.exclusionTagsRevision,
        }),
      },
    );
    if (version !== runVersion) return;
    showRuleEditor(view, name);
    displayNewsFilter(view, version);
    ruleDialog.close();
  } catch (error) {
    if (version === runVersion) {
      ruleError.textContent = error.message;
      void pollNewsFilter(version);
    }
  } finally {
    ruleSaving = false;
    save.disabled = false;
  }
}

const tokenNumber = new Intl.NumberFormat("zh-TW");

function displayModelUsage(node, usage, fallbackModel) {
  node.hidden = !usage && !fallbackModel;
  const models = usage?.models?.length
    ? usage.models.join("、")
    : fallbackModel;
  const parts = models ? [`模型 ${models}`] : [];
  if (usage) {
    parts.push(`AI 請求 ${tokenNumber.format(usage.requests)} 次`);
    if (usage.retries)
      parts.push(`重試 ${tokenNumber.format(usage.retries)} 次`);
    const fields = [
      ["inputTokens", "輸入"],
      ["outputTokens", "輸出"],
      ["thinkingTokens", "推理"],
      ["cachedInputTokens", "快取輸入"],
      ["totalTokens", "總計"],
      ["peakInputTokens", "最大單次輸入"],
      ["inputTokenLimit", "模型單次輸入上限"],
    ];
    for (const [key, label] of fields) {
      if (usage[key] !== undefined)
        parts.push(`${label} ${tokenNumber.format(usage[key])} tokens`);
    }
    if (usage.requests > 0 && usage.reportedRequests === 0) {
      parts.push("尚無 token 回報");
    } else if (usage.reportedRequests < usage.requests) {
      parts.push(
        `${usage.reportedRequests} / ${usage.requests} 次請求有 token 回報`,
      );
    }
  } else if (fallbackModel) {
    parts.push("這次分群未記錄 token 用量");
  }
  node.textContent = parts.join(" · ");
}

function updateFilterControls(message) {
  const run = filterView?.run;
  const running = run?.status === "running";
  const canResume = ["failed", "stopped"].includes(run?.status);
  const actions = [
    ["start-news-filter", !run, !filterHasArticles || !filterView],
    ["stop-news-filter", running, false],
    ["resume-news-filter", canResume, false],
    ["rerun-news-filter", !!run && !running, !filterHasArticles],
  ];
  for (const [id, shown, disabled] of actions) {
    byId(id).hidden = !shown;
    byId(id).disabled = disabled || filterActionPending;
  }
  let status = "";
  let keepCount = "";
  if (run) {
    const outcomes = { keep: 0, exclude: 0, pending: 0 };
    for (const { effectiveOutcome } of filterView.decisions) {
      outcomes[effectiveOutcome]++;
    }
    keepCount = ` · 保留 ${tokenNumber.format(outcomes.keep)} 篇`;
    const outcomeTotals = Object.entries(outcomes).map(
      ([outcome, count]) =>
        `${filterLabels[outcome]} ${tokenNumber.format(count)} 篇`,
    );
    const unfiltered = run.total - filterView.decisions.length;
    if (unfiltered > 0)
      outcomeTotals.push(`尚未篩選 ${tokenNumber.format(unfiltered)} 篇`);
    const state = {
      running: "篩選中",
      complete: "篩選完成",
      stopped: "已停止",
      failed: "篩選失敗",
    };
    status = [
      message ?? `${state[run.status]} · ${run.completed} / ${run.total} 篇`,
      ...outcomeTotals,
      run.stopReason,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const tabCount = byId("news-filter-keep-count");
  if (tabCount.textContent !== keepCount) tabCount.textContent = keepCount;
  const node = byId("news-filter-status");
  const statusText = run ? status : (message ?? "");
  if (node.textContent !== statusText) node.textContent = statusText;
  displayModelUsage(byId("news-filter-model-usage"), run?.modelUsage);
}

function displayNewsFilterErrors(errors) {
  const panel = byId("news-filter-errors");
  panel.hidden = errors.length === 0;
  byId("news-filter-errors-summary").textContent =
    `錯誤紀錄 · ${errors.length} 次`;
  byId("news-filter-error-items").replaceChildren(
    ...errors.map((error) => {
      const stage = error.stage === "original" ? "補讀後判讀" : "初次判讀";
      const retryResult =
        error.retryResult === "recovered"
          ? "重試成功"
          : error.retryResult === "failed"
            ? "重試仍失敗"
            : "";
      return element(
        "li",
        [
          runDate.format(new Date(error.occurredAt)),
          error.title,
          `${stage} · 第 ${error.attempt} 次嘗試`,
          error.reason,
          retryResult,
        ]
          .filter(Boolean)
          .join(" · "),
      );
    }),
  );
}

function displayNewsFilter(view, version) {
  const decisionsChanged =
    JSON.stringify(filterView?.decisions) !== JSON.stringify(view.decisions);
  const historyChanged =
    JSON.stringify(filterView?.previousOverrides) !==
    JSON.stringify(view.previousOverrides);
  const statusChanged = filterView?.run?.status !== view.run?.status;
  const scopeChanged =
    statusChanged ||
    JSON.stringify(
      filterView?.decisions
        .filter(({ effectiveOutcome }) => effectiveOutcome === "keep")
        .map(filterArticleId),
    ) !==
      JSON.stringify(
        view.decisions
          .filter(({ effectiveOutcome }) => effectiveOutcome === "keep")
          .map(filterArticleId),
      );
  if (JSON.stringify(filterView?.errors) !== JSON.stringify(view.errors)) {
    displayNewsFilterErrors(view.errors ?? []);
  }
  filterView = view;
  manageRules.hidden = !view.run;
  if (decisionsChanged) {
    filterDecisions = new Map(
      view.decisions.map((decision) => [filterArticleId(decision), decision]),
    );
  }
  if (historyChanged) {
    previousOverrides.clear();
    for (const record of view.previousOverrides ?? []) {
      const id = filterArticleId(record);
      const history = previousOverrides.get(id) ?? [];
      history.push(record);
      previousOverrides.set(id, history);
    }
  }
  if (decisionsChanged || historyChanged || statusChanged)
    drawFilteredArticles();
  updateFilterControls();
  updateEventControls();
  clearTimeout(filterPollTimer);
  if (view.run?.status === "running") {
    filterPollTimer = setTimeout(() => void pollNewsFilter(version), 800);
  }
  if (scopeChanged && hasSavedEvents) {
    if (eventRevisionRequest) eventScopeRefreshPending = true;
    else refreshEventScope(version);
  }
}

async function pollNewsFilter(version) {
  const pollVersion = ++filterPollVersion;
  try {
    const view = await request(runPath(runId) + "/news-filter");
    if (
      version === runVersion &&
      pollVersion === filterPollVersion &&
      !filterActionPending
    )
      displayNewsFilter(view, version);
  } catch (error) {
    if (
      version !== runVersion ||
      pollVersion !== filterPollVersion ||
      filterActionPending
    )
      return;
    updateFilterControls(error.message);
    filterPollTimer = setTimeout(
      () => void pollNewsFilter(version),
      runPollIntervalMs,
    );
  }
}

async function changeNewsFilter(action) {
  if (!runId || !filterView || filterActionPending) return;
  const version = runVersion;
  filterActionPending = true;
  ++filterPollVersion;
  clearTimeout(filterPollTimer);
  updateFilterControls();
  updateEventControls();
  try {
    const view = await request(runPath(runId) + "/news-filter/" + action, {
      method: "POST",
    });
    if (version !== runVersion) return;
    filterActionPending = false;
    displayNewsFilter(view, version);
  } catch (error) {
    if (version !== runVersion) return;
    filterActionPending = false;
    updateFilterControls(error.message);
    updateEventControls();
    if (filterView?.run?.status === "running")
      filterPollTimer = setTimeout(
        () => void pollNewsFilter(version),
        runPollIntervalMs,
      );
  }
}

function drawArticles(list, articles, showDecision = false) {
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
    appendArticleTags(row, article);
    if (showDecision) appendFilterDecision(row, article, decisionFor(article));
    return row;
  });
  list.replaceChildren(
    ...(rows.length ? rows : [element("p", "沒有符合的搜尋結果。", "hint")]),
  );
}

function drawFilteredArticles() {
  const outcome = filterOutcome.value;
  const articles = outcome
    ? filterArticles.filter(
        (article) => decisionFor(article)?.effectiveOutcome === outcome,
      )
    : filterArticles;
  const list = byId("news-filter-articles");
  if (!articles.length && filterView?.run?.status === "running") {
    list.replaceChildren(element("p", "篩選中…", "hint"));
    return;
  }
  if (outcome === "pending" && !articles.length) {
    list.replaceChildren(element("p", "目前沒有待確認的文章。", "hint"));
    return;
  }
  drawArticles(list, articles, true);
}

function displayArticleFilters(articles) {
  const taggedArticles = articles.map((article) => ({
    article,
    tags: [...(article.keywords ?? []), ...(article.contentTags ?? [])],
  }));
  const tags = [...new Set(taggedArticles.flatMap(({ tags }) => tags))].sort(
    (a, b) => a.localeCompare(b, "zh-Hant-TW"),
  );
  const selected = new Set(tags);
  const filters = byId("result-tags");
  const count = byId("result-count");

  function renderArticles() {
    const matches = taggedArticles
      .filter(
        ({ tags }) => !tags.length || tags.some((tag) => selected.has(tag)),
      )
      .map(({ article }) => article);
    drawArticles(byId("articles"), matches);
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

function appendArticleTags(row, article) {
  for (const [keywords, label] of [
    [article.keywords ?? [], ""],
    [article.contentTags ?? [], "內容標籤"],
  ]) {
    if (!keywords.length) continue;
    const tags = element("p", undefined, "keywords");
    if (label) tags.append(element("span", label, "hint"));
    for (const keyword of keywords)
      tags.append(element("span", keyword, "keyword-tag"));
    row.append(tags);
  }
}

function selectResultView(id) {
  for (const tab of resultTabs) {
    const selected = tab.id === id;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute("aria-controls")).hidden = !selected;
  }
}

function eventArticle(article, representative) {
  const row = element(representative ? "article" : "li", undefined, "article");
  const title = element(representative ? "h3" : "p");
  title.append(trustedLink(article.url, article.title));
  const metadata = [
    article.publicationDate,
    article.sourceName,
    article.titleOnly && "僅標題",
  ].filter(Boolean);
  row.append(title, element("p", metadata.join(" · "), "hint"));
  appendArticleTags(row, article);
  return row;
}

function displayEventBatch(
  { groups, embeddingUsage, modelUsage, model },
  restored = false,
  label,
) {
  displayModelUsage(byId("event-model-usage"), modelUsage, model);
  hasSavedEvents = true;
  byId("generate-events").textContent = "重新分群";
  const count = groups.reduce((sum, group) => sum + group.articles.length, 0);
  const status = byId("event-batch-status");
  status.textContent =
    (label ? label + " · " : restored ? "上次完成 · " : "") +
    (count
      ? `${count} 篇新聞 · ${groups.length} 個事件`
      : "這次搜尋沒有可分群的新聞。");
  if (embeddingUsage) {
    const { cached, generated, shared } = embeddingUsage;
    const usage = [`重用快取 ${cached} 篇`, `新產生 ${generated} 篇`];
    if (shared) usage.push(`共用進行中的向量請求 ${shared} 篇`);
    if (!restored) appendEventLog(usage.join(" · "));
    if (count) status.textContent += " · " + usage.join(" · ");
  }
  const results = byId("event-results");
  const expanded = new Set(
    [...results.querySelectorAll("details[open][data-event-group]")].map(
      (details) => details.dataset.eventGroup,
    ),
  );
  const editing = eventDraft?.plan.kind === "edit";
  results.replaceChildren(
    ...groups.map(({ id, representative, articles }) => {
      const row = eventArticle(representative, true);
      if (editing) {
        row.append(
          eventArticleEdits(representative, id, articles.length, groups, true),
        );
      }
      const related = articles.filter(
        ({ sourceId, articleKey }) =>
          sourceId !== representative.sourceId ||
          articleKey !== representative.articleKey,
      );
      if (related.length) {
        const details = element("details", undefined, "event-members");
        if (id) details.dataset.eventGroup = id;
        details.open = expanded.has(id);
        details.append(element("summary", `其他報導 · ${related.length} 篇`));
        const list = element("ol");
        list.append(
          ...related.map((article) => {
            const member = eventArticle(article, false);
            if (editing)
              member.append(
                eventArticleEdits(article, id, articles.length, groups, false),
              );
            return member;
          }),
        );
        details.append(list);
        row.append(details);
      }
      if (editing) {
        const merge = eventAction("合併此事件群", () =>
          chooseEventTarget({ kind: "merge", groupId: id }, id),
        );
        merge.disabled = groups.length < 2;
        row.append(merge);
      }
      return row;
    }),
  );
}

const eventVersionLabels = {
  ai: "AI 分群",
  edit: "人工修訂",
  sync: "同步新聞篩選",
  adopt: "採用 AI 結果",
  restore: "恢復舊版本",
};

function eventAction(label, activate) {
  const button = element("button", label);
  button.type = "button";
  button.addEventListener("click", activate);
  return button;
}

function eventArticleEdits(article, groupId, size, groups, representative) {
  const actions = element(
    "div",
    undefined,
    "event-actions event-article-actions",
  );
  const articleId = filterArticleId(article);
  const move = eventAction("移到另一個事件群", () =>
    chooseEventTarget({ kind: "move", articleId }, groupId),
  );
  move.disabled = groups.length < 2;
  actions.append(move);
  if (size > 1)
    actions.append(
      eventAction("獨立成新事件", () =>
        addEventEdit({ kind: "split", articleId }),
      ),
    );
  if (!representative)
    actions.append(
      eventAction("設為代表文章", () =>
        addEventEdit({ kind: "representative", articleId }),
      ),
    );
  return actions;
}

function chooseEventTarget(operation, originId) {
  if (!eventDraft || eventRevisionRequest) return;
  targetEventOperation = operation;
  byId("event-target").replaceChildren(
    ...eventDraft.preview.groups
      .filter(({ id }) => id !== originId)
      .map((group) => {
        const option = element(
          "option",
          group.representative.title + " · " + group.articles.length + " 篇",
        );
        option.value = group.id;
        return option;
      }),
  );
  byId("event-target-dialog").showModal();
}

function addEventEdit(operation) {
  if (!eventDraft || eventDraft.plan.kind !== "edit") return;
  void previewEventRevision({
    ...eventDraft.plan,
    operations: [...eventDraft.plan.operations, operation],
  });
}

function eventRevisionPath() {
  return runPath(runId) + "/news-events/revisions";
}

function showEventNotice(message) {
  const notice = byId("event-revision-notice");
  notice.textContent = message;
  notice.hidden = !message;
}

function drawEventRevision() {
  const revision =
    eventView === "ai" ? eventVersions?.latestAi : eventVersions?.current;
  if (!revision) return;
  const label = eventDraft
    ? "修訂預覽"
    : revision.kind === "ai"
      ? eventVersionLabels.ai
      : "目前使用的人工版";
  const result = eventDraft
    ? { groups: eventDraft.preview.groups }
    : revision.kind === "ai"
      ? revision.result
      : { groups: revision.result.groups };
  displayEventBatch(result, true, label);
  byId("event-revision-preview").hidden = !eventDraft;
  if (eventDraft) {
    const links = [...(eventDraft.preview.scopeChanges ?? [])];
    byId("event-revision-changes").replaceChildren(
      ...eventDraft.preview.changes.map((change) => {
        const index = links.findIndex(({ label }) => label === change);
        const item = element("li");
        if (index !== -1) {
          const [link] = links.splice(index, 1);
          item.append(trustedLink(link.url, change));
        } else item.textContent = change;
        return item;
      }),
    );
  }
  updateEventControls();
}

function showEventVersions(versions, redraw = true) {
  eventVersions = versions;
  if (versions.latestAi?.id === versions.current?.id) eventView = "current";
  const history = byId("event-revision-history");
  history.hidden = !versions.history.some(({ kind }) => kind !== "ai");
  byId("event-revision-history-list").replaceChildren(
    ...versions.history.map((revision) => {
      const active = revision.id === versions.current?.id;
      const item = element("li");
      const timestamp =
        revision.createdAt && runDate.format(new Date(revision.createdAt));
      item.append(
        element(
          "p",
          [eventVersionLabels[revision.kind], timestamp, active && "目前使用"]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      if (revision.changes.length) {
        const changes = element("ul");
        changes.append(
          ...revision.changes.map((change) => element("li", change)),
        );
        item.append(changes);
      }
      if (!active) {
        const restore = eventAction("預覽恢復此版本", () =>
          beginEventRevision("restore", revision.id),
        );
        restore.dataset.restoreEventVersion = revision.id;
        item.append(restore);
      }
      return item;
    }),
  );
  if (redraw || !eventDraft) drawEventRevision();
  else updateEventControls();
}

async function refreshEventVersions(version, redraw = true) {
  const read = ++eventVersionRead;
  const versions = await request(eventRevisionPath());
  if (version !== runVersion || read !== eventVersionRead) return;
  showEventVersions(versions, redraw);
}

function refreshEventScope(version) {
  eventScopeRefreshPending = false;
  void refreshEventVersions(version, false).catch((error) => {
    if (version === runVersion) showEventNotice(error.message);
  });
}

function finishEventRevisionRequest(pending, version) {
  if (eventRevisionRequest !== pending) return;
  eventRevisionRequest = undefined;
  if (eventScopeRefreshPending) refreshEventScope(version);
  updateEventControls();
}

function beginEventRevision(kind, sourceVersion) {
  if (
    !eventVersions?.current ||
    !eventVersions.candidateToken ||
    eventDraft ||
    eventRevisionRequest
  )
    return;
  const expected = {
    kind,
    expectedVersion: eventVersions.current.id,
    candidateToken: eventVersions.candidateToken,
  };
  if (kind === "edit") {
    eventView = "current";
    eventDraft = {
      plan: { ...expected, operations: [] },
      preview: { groups: eventVersions.current.result.groups, changes: [] },
    };
    showEventNotice("");
    drawEventRevision();
    return;
  }
  void previewEventRevision(
    sourceVersion ? { ...expected, sourceVersion } : expected,
  );
}

async function previewEventRevision(plan) {
  if (eventRevisionRequest) return;
  const version = runVersion;
  const pending = Symbol();
  eventRevisionRequest = pending;
  updateEventControls();
  showEventNotice("正在準備修訂預覽…");
  try {
    const preview = await request(eventRevisionPath() + "/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan),
    });
    if (version !== runVersion) return;
    eventView = "current";
    eventDraft = { plan, preview };
    showEventNotice("");
    drawEventRevision();
  } catch (error) {
    showEventRevisionError(error, version);
  } finally {
    finishEventRevisionRequest(pending, version);
  }
}

async function saveEventRevision() {
  if (!eventDraft || eventRevisionRequest) return;
  const version = runVersion;
  const pending = Symbol();
  const { plan } = eventDraft;
  eventRevisionRequest = pending;
  ++eventVersionRead;
  updateEventControls();
  try {
    const versions = await request(eventRevisionPath(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan),
    });
    if (version !== runVersion) return;
    eventDraft = undefined;
    showEventVersions(versions);
    showEventNotice("已儲存分群版本。");
    byId("event-batch-status").focus();
  } catch (error) {
    showEventRevisionError(error, version);
  } finally {
    finishEventRevisionRequest(pending, version);
  }
}

function showEventRevisionError(error, version) {
  if (version !== runVersion) return;
  showEventNotice(error.message);
  if (error.status === 409) {
    void refreshEventVersions(version, false).catch(() => {});
  }
}

function updateEventRevisionControls() {
  const { current, latestAi, needsSync, candidateToken } = eventVersions ?? {};
  const blocked = !!eventRevisionRequest || !!eventController;
  const editing = blocked || !!eventDraft || !candidateToken;
  byId("event-revision-controls").hidden = !current || !!eventDraft;
  byId("edit-event-groups").hidden = eventView !== "current";
  byId("edit-event-groups").disabled = editing || needsSync;
  const compare = byId("compare-event-groups");
  compare.hidden = !latestAi || latestAi.id === current?.id;
  compare.disabled = blocked;
  compare.textContent =
    eventView === "ai" ? "回到目前使用的分群" : "查看 AI 分群";
  byId("adopt-event-groups").hidden = eventView !== "ai" || compare.hidden;
  byId("adopt-event-groups").disabled = editing;
  byId("sync-event-groups").hidden = eventView !== "current" || !needsSync;
  byId("sync-event-groups").disabled = editing;
  byId("save-event-revision").disabled =
    blocked ||
    !eventDraft?.preview.changes.length ||
    eventDraft.plan.expectedVersion !== current?.id ||
    eventDraft.plan.candidateToken !== candidateToken;
  byId("cancel-event-revision").disabled = blocked;
  byId("event-scope-status").hidden =
    !needsSync || eventView !== "current" || !!eventDraft;
  for (const button of byId("event-revision-history-list").querySelectorAll(
    "button",
  ))
    button.disabled = editing;
}

function appendEventLog(message) {
  const log = byId("event-log-lines");
  const following = log.scrollHeight - log.scrollTop - log.clientHeight <= 2;
  log.append(message + "\n");
  if (following) log.scrollTop = log.scrollHeight;
}

async function readEventStream(path, signal, onProgress, onUsage) {
  const response = await fetch(path, {
    method: "POST",
    headers: { Accept: "application/x-ndjson" },
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const body = await response.json();
    throw new Error(body.error || "無法產生事件群。");
  }
  let pending = "";
  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream(),
  )) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const { type, message, result, modelUsage } = JSON.parse(line);
      if (type === "progress") onProgress(message);
      if (type === "usage") onUsage(modelUsage);
      if (type === "error") throw new Error(message);
      if (type === "result") return result;
    }
  }
  throw new Error("分群連線中斷，請重試。");
}

async function generateEvents() {
  const version = runVersion;
  const button = byId("generate-events");
  if (button.disabled || !runId) return;
  const stop = byId("stop-events");
  const controller = new AbortController();
  eventController = controller;
  selectResultView("events-after");
  button.disabled = true;
  stop.hidden = false;
  byId("event-log").hidden = false;
  byId("event-log").open = true;
  byId("event-log-lines").replaceChildren();
  displayModelUsage(byId("event-model-usage"));
  byId("event-batch-status").textContent = hasSavedEvents
    ? "正在重新分群…下方為上次完成的結果。"
    : "正在產生事件群…";
  try {
    const result = await readEventStream(
      runPath(runId) + "/news-events",
      controller.signal,
      (message) => {
        if (version === runVersion) appendEventLog(message);
      },
      (usage) => {
        if (version === runVersion)
          displayModelUsage(byId("event-model-usage"), usage);
      },
    );
    if (version !== runVersion) return;
    eventView = "current";
    showEventNotice("");
    if (result.embeddingUsage) {
      const { cached, generated, shared } = result.embeddingUsage;
      appendEventLog(
        `重用快取 ${cached} 篇 · 新產生 ${generated} 篇` +
          (shared ? ` · 共用進行中的向量請求 ${shared} 篇` : ""),
      );
    }
    await refreshEventVersions(version);
    if (
      version === runVersion &&
      eventVersions?.current?.kind !== "ai" &&
      !eventVersions?.needsSync
    )
      showEventNotice("新的 AI 分群已完成，可以切換查看。");
  } catch (error) {
    if (version === runVersion) {
      const message = controller.signal.aborted
        ? "分群已停止。"
        : error.message;
      appendEventLog(message);
      byId("event-batch-status").textContent = hasSavedEvents
        ? `${message} 下方為上次完成的結果。`
        : message;
    }
  } finally {
    if (version === runVersion) {
      eventController = undefined;
      updateEventControls();
      if (document.activeElement === stop) button.focus();
      stop.hidden = true;
    }
  }
}

function updateEventControls() {
  const run = filterView?.run;
  const unfinished = !!run && run.status !== "complete";
  byId("event-filter-status").hidden = !unfinished;
  byId("generate-events").disabled =
    !!eventController ||
    !!eventDraft ||
    !!eventRevisionRequest ||
    filterActionPending ||
    !filterView ||
    unfinished ||
    (!run && !hasLegacyEventArticles);
  updateEventRevisionControls();
}

function displayResults(run, results) {
  byId("evaluation-run-link").href = "/evaluation" + runLink(run.runId);
  byId("evaluation-run-link-row").hidden = false;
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
  filterArticles = results.filterItems;
  drawFilteredArticles();
  filterHasArticles = filterArticles.length > 0;
  updateFilterControls();
  hasLegacyEventArticles = results.items.some(
    (article) =>
      article.publisher?.kind !== "government" || article.contentTags?.length,
  );
  updateEventControls();
  if (!hasLegacyEventArticles && !filterHasArticles) {
    byId("event-batch-status").textContent = "這次搜尋沒有可分群的新聞。";
  }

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
      const [results, versions] = await Promise.all([
        request(runPath(id) + "/results?news-filter"),
        request(runPath(id) + "/news-events/revisions").catch((error) => ({
          error: error.message,
        })),
      ]);
      if (version !== runVersion) return;
      displayResults(run, results);
      void pollNewsFilter(version);
      if (versions.current) {
        showEventVersions(versions);
        selectResultView("events-after");
      } else if (versions.error) {
        byId("event-batch-status").textContent = versions.error;
      }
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
  clearTimeout(filterPollTimer);
  filterView = null;
  overrideDialog.close();
  ruleDialog.close();
  manageRules.hidden = true;
  overrideTarget = undefined;
  byId("news-filter-errors").open = false;
  displayNewsFilterErrors([]);
  filterDecisions.clear();
  previousOverrides.clear();
  filterActionPending = false;
  filterHasArticles = false;
  filterArticles = [];
  filterOutcome.value = filterOutcome.querySelector("option[selected]").value;
  updateFilterControls();
  expandedSources.clear();
  const version = ++runVersion;
  eventController?.abort();
  eventController = undefined;
  ++eventVersionRead;
  eventVersions = undefined;
  eventView = "current";
  eventDraft = undefined;
  eventRevisionRequest = undefined;
  eventScopeRefreshPending = false;
  byId("event-target-dialog").close();
  byId("event-revision-preview").hidden = true;
  byId("event-revision-history").hidden = true;
  byId("event-revision-history").open = false;
  byId("event-revision-history-list").replaceChildren();
  showEventNotice("");
  hasSavedEvents = false;
  hasLegacyEventArticles = false;
  runId = id || undefined;
  selectResultView("result-heading");
  updateEventControls();
  byId("generate-events").textContent = "產生事件群";
  byId("stop-events").hidden = true;
  byId("event-log").hidden = true;
  byId("event-results").replaceChildren();
  displayModelUsage(byId("event-model-usage"));
  byId("event-batch-status").textContent = "按「產生事件群」查看分群結果。";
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
  byId("evaluation-run-link-row").hidden = true;
  byId("run-message").textContent = id
    ? "載入搜尋執行…"
    : "尚無顯示的搜尋執行。";
  if (id) void loadRun(id, version);
}

form.addEventListener("change", () => {
  updateSourceControls();
  saveDraft();
});
for (const action of ["start", "stop", "resume", "rerun"]) {
  byId(action + "-news-filter").addEventListener(
    "click",
    () => void changeNewsFilter(action),
  );
}
filterOutcome.addEventListener("change", drawFilteredArticles);
byId("generate-events").addEventListener("click", generateEvents);
overrideOutcome.addEventListener("change", () => {
  overrideTags.hidden = overrideOutcome.value !== "exclude";
  if (overrideTags.hidden) cancelTagSuggestion();
  overrideError.textContent = "";
});
suggestTagButton.addEventListener("click", suggestExclusionTag);
byId("add-manual-exclusion-tag").addEventListener(
  "click",
  addManualExclusionTag,
);
useSuggestedReason.addEventListener("click", () => {
  if (!suggestedReason) return;
  overrideReason.value = suggestedReason;
  useSuggestedReason.hidden = true;
  overrideReason.focus();
});
manageRules.addEventListener("click", () => {
  if (!filterView || ruleSaving) return;
  showRuleEditor(filterView);
  ruleDialog.showModal();
});
ruleName.addEventListener("change", showSelectedRule);
byId("exclusion-rule-form").addEventListener("submit", saveExclusionRule);
byId("close-exclusion-rules").addEventListener("click", () => {
  if (!ruleSaving) ruleDialog.close();
});
ruleDialog.addEventListener("cancel", (event) => {
  if (ruleSaving) event.preventDefault();
});
overrideForm.addEventListener("submit", saveFilterOverride);
byId("cancel-filter-override").addEventListener("click", () => {
  if (!filterActionPending) overrideDialog.close();
});
overrideDialog.addEventListener("cancel", (event) => {
  if (filterActionPending) event.preventDefault();
});
overrideDialog.addEventListener("close", () => {
  if (!overrideDialog.open) cancelTagSuggestion();
});
byId("stop-events").addEventListener("click", () => eventController?.abort());
byId("edit-event-groups").addEventListener("click", () =>
  beginEventRevision("edit"),
);
byId("compare-event-groups").addEventListener("click", () => {
  eventView = eventView === "current" ? "ai" : "current";
  showEventNotice("");
  drawEventRevision();
});
byId("adopt-event-groups").addEventListener("click", () =>
  beginEventRevision("adopt", eventVersions.latestAi.id),
);
byId("sync-event-groups").addEventListener("click", () =>
  beginEventRevision("sync"),
);
byId("save-event-revision").addEventListener("click", saveEventRevision);
byId("cancel-event-revision").addEventListener("click", () => {
  if (eventRevisionRequest) return;
  eventDraft = undefined;
  showEventNotice("");
  drawEventRevision();
  const version = runVersion;
  void refreshEventVersions(version).catch((error) => {
    if (version === runVersion) showEventNotice(error.message);
  });
});
byId("event-target-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!targetEventOperation) return;
  const targetId = byId("event-target").value;
  if (!targetId) return;
  byId("event-target-dialog").close();
  addEventEdit({ ...targetEventOperation, targetId });
});
byId("cancel-event-target").addEventListener("click", () =>
  byId("event-target-dialog").close(),
);
for (const tab of resultTabs) {
  tab.addEventListener("click", () => selectResultView(tab.id));
}
byId("result-tabs").addEventListener("keydown", (event) => {
  const index = resultTabs.indexOf(event.target);
  if (index < 0) return;
  const last = resultTabs.length - 1;
  const nextIndex = {
    ArrowLeft: index === 0 ? last : index - 1,
    ArrowRight: index === last ? 0 : index + 1,
    Home: 0,
    End: last,
  }[event.key];
  if (nextIndex === undefined) return;
  event.preventDefault();
  const tab = resultTabs[nextIndex];
  selectResultView(tab.id);
  tab.focus();
});
selectAllSources.addEventListener("click", () => setSources(true));
clearSources.addEventListener("click", () => setSources(false));
selectAllKeywords.addEventListener("click", () =>
  setKeywords(allKeywords, true),
);
clearKeywords.addEventListener("click", () => setKeywords(allKeywords, false));
keywordFilter.addEventListener("input", renderKeywords);
byId("last-search-link").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  selectResultView("result-heading");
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
