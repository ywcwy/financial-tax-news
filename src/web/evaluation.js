const byId = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const runId = params.get("run");
const batchId = params.get("batch");
const status = byId("evaluation-status");
const createForm = byId("batch-create");
const purposeNames = {
  adjustment: "門檻調整批次",
  validation: "獨立驗證批次",
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function label(text, field) {
  const node = element("label", text);
  node.append(field);
  return node;
}

function link(text, href) {
  const node = element("a", text);
  node.href = href;
  return node;
}

function button(text) {
  const node = element("button", text, "primary");
  node.type = "submit";
  return node;
}

function batchPath(id) {
  return "/evaluation-batches/" + encodeURIComponent(id);
}

function batchUrl(id) {
  return "/evaluation?batch=" + encodeURIComponent(id);
}

function runUrl(id) {
  return "/?run=" + encodeURIComponent(id);
}

function dateRange({ start, end }) {
  return start === end ? start : start + " 至 " + end;
}

function batchName(batch) {
  return purposeNames[batch.purpose] + " · " + dateRange(batch.window);
}

async function request(path, body) {
  const response = await fetch(
    path,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "無法載入評估批次。");
  return data;
}

function showList(batches) {
  const dateFormat = new Intl.DateTimeFormat("zh-TW", {
    dateStyle: "short",
    timeStyle: "short",
  });
  byId("batch-list").replaceChildren(
    ...batches.map((batch) => {
      const row = element("li");
      const item = link(batchName(batch), batchUrl(batch.id));
      if (batch.id === batchId) item.setAttribute("aria-current", "page");
      item.append(
        document.createElement("br"),
        element("small", dateFormat.format(new Date(batch.createdAt))),
      );
      row.append(item);
      return row;
    }),
  );
  byId("batch-list-status").textContent = batches.length
    ? ""
    : "目前沒有評估批次。";
}

function showCreateForm(run, filter, batches) {
  byId("evaluation-title").textContent = "建立評估批次";
  byId("back-to-search").href = runUrl(run.runId);
  if (filter.run?.status !== "complete") {
    status.textContent = "請先在歷史查詢完成最新一輪新聞篩選。";
    return;
  }
  const fields = createForm.elements;
  const adjustmentField = byId("adjustment-batch-field");
  const adjustmentSelect = fields.namedItem("adjustmentBatchId");
  for (const batch of batches.filter(
    ({ purpose }) => purpose === "adjustment",
  )) {
    adjustmentSelect.add(
      new Option(
        batchName(batch) +
          " · " +
          new Date(batch.createdAt).toLocaleString("zh-TW"),
        batch.id,
      ),
    );
  }
  const purpose = fields.namedItem("purpose");
  if (!adjustmentSelect.length) {
    purpose.options[1].disabled = true;
    purpose.options[1].textContent += "（請先建立門檻調整批次）";
  }
  purpose.addEventListener("change", () => {
    const validation = purpose.value === "validation";
    adjustmentField.hidden = adjustmentSelect.disabled = !validation;
    adjustmentSelect.required = validation;
  });
  for (const name of ["start", "end"]) {
    const input = fields.namedItem(name);
    input.min = run.window.start;
    input.max = run.window.end;
    input.value = run.window[name];
  }
  for (const source of run.sources) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "sourceIds";
    checkbox.value = source.id;
    checkbox.checked = true;
    const row = element("label", undefined, "source-choice");
    row.append(
      checkbox,
      [source.name, source.section].filter(Boolean).join(" · "),
    );
    byId("batch-sources").append(row);
  }
  createForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fields = new FormData(createForm);
    const submit = createForm.querySelector("button");
    submit.disabled = true;
    status.textContent = "";
    try {
      const batch = await request("/evaluation-batches", {
        searchRunId: run.runId,
        filterRunId: filter.run.id,
        purpose: fields.get("purpose"),
        adjustmentBatchId: fields.get("adjustmentBatchId") ?? undefined,
        start: fields.get("start"),
        end: fields.get("end"),
        sourceIds: fields.getAll("sourceIds"),
      });
      location.assign(batchUrl(batch.id));
    } catch (error) {
      status.textContent = error.message;
      submit.disabled = false;
    }
  });
  createForm.hidden = false;
}

function articleLink(article) {
  try {
    const url = new URL(article.url);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const anchor = link(article.title, url.href);
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      return anchor;
    }
  } catch {
    // Older search results may contain an unusable original link.
  }
  return document.createTextNode(article.title + "（原文連結無法開啟）");
}

function showBatch(initial, adjustment) {
  let batch = initial;
  const rows = new Map();
  let saving = false;
  let finalizing = false;
  const finalizeButton = byId("batch-finalize");
  const finalizeStatus = byId("batch-finalized-status");
  const finalizeError = byId("batch-finalize-error");
  byId("evaluation-title").textContent = batchName(batch);
  byId("back-to-search").href = runUrl(batch.searchRunId);
  byId("batch-window").textContent = batch.sources
    .map(({ name }) => name)
    .join("、");

  function update() {
    const completed = batch.articles.filter(
      ({ annotation }) => annotation,
    ).length;
    byId("batch-progress").textContent =
      "已處理 " + completed + " / " + batch.articles.length + " 篇";
    const progress = batch.finalization;
    const frozen = !!progress?.finalizedAt;
    finalizeButton.hidden = frozen;
    finalizeButton.disabled =
      saving || finalizing || completed !== batch.articles.length;
    finalizeStatus.textContent = finalizing
      ? "正在準備向量…"
      : frozen
        ? "已定版 · " + progress.prepared + " 篇 · " + progress.model
        : progress
          ? "已取得 " + progress.prepared + " / " + progress.total + " 篇向量。"
          : completed !== batch.articles.length
            ? "完成所有文章的標註或排除後即可定版。"
            : "定版會保存目前的標註和向量。";
    for (const article of batch.articles) {
      const row = rows.get(article.id);
      const annotation = article.annotation;
      const group = (
        annotation?.kind === "event" ? batch : adjustment
      )?.events.find(({ id }) => id === annotation?.eventId);
      row.result.textContent =
        annotation?.kind === "event"
          ? "已標註 · " + group?.name
          : annotation?.kind === "excluded"
            ? "排除 · " +
              [group?.name, annotation.reason].filter(Boolean).join(" · ")
            : "待標註";
      const selected = row.event.value;
      row.event.replaceChildren(
        new Option("請選擇事件群", ""),
        ...batch.events.map(({ id, name }) => new Option(name, id)),
      );
      row.event.value = selected || "";
      row.action.querySelector('[value="join-event"]').disabled =
        !batch.events.length;
      row.submit.disabled = saving || finalizing;
      row.form.hidden = frozen;
    }
  }

  finalizeButton.addEventListener("click", async () => {
    if (saving || finalizing) return;
    finalizing = true;
    finalizeError.textContent = "";
    update();
    try {
      batch = await request(batchPath(batch.id) + "/finalize", {});
    } catch (error) {
      finalizeError.textContent = error.message;
      try {
        batch = await request(batchPath(batch.id));
      } catch {
        // Keep the previous batch visible if refreshing its progress fails.
      }
    } finally {
      finalizing = false;
      update();
    }
  });

  for (const article of batch.articles) {
    const row = element("article", undefined, "evaluation-article");
    const heading = element("h3");
    heading.append(articleLink(article));
    const result = element("p", undefined, "hint");
    const form = document.createElement("form");
    form.setAttribute("aria-label", "標註 " + article.title);
    const action = document.createElement("select");
    action.name = "action";
    action.required = true;
    const actionOptions = [
      ["", "請選擇"],
      ["create-event", "建立事件群"],
      ["join-event", "加入既有事件群"],
      ["exclude", "排除文章"],
      ["original-unavailable", "排除（無法查閱原文）"],
    ];
    if (adjustment?.events.length) {
      actionOptions.push(["duplicate", "排除跨批重複事件"]);
    }
    for (const [value, name] of actionOptions)
      action.add(new Option(name, value));
    const name = document.createElement("input");
    name.name = "name";
    name.maxLength = 120;
    const event = document.createElement("select");
    event.name = "eventId";
    const reason = document.createElement("input");
    reason.name = "reason";
    reason.maxLength = 500;
    const duplicate = document.createElement("select");
    duplicate.name = "duplicateEventId";
    duplicate.add(new Option("請選擇調整批次中的事件", ""));
    for (const { id, name } of adjustment?.events ?? []) {
      duplicate.add(new Option(name, id));
    }
    const inputs = [
      ["create-event", label("事件名稱", name), name],
      ["join-event", label("事件群", event), event],
      ["exclude", label("排除原因", reason), reason],
      ["duplicate", label("重複事件群", duplicate), duplicate],
    ];
    function updateFields() {
      for (const [type, fieldLabel, field] of inputs) {
        const active = action.value === type;
        fieldLabel.hidden = field.disabled = !active;
        field.required = active;
      }
    }
    action.addEventListener("change", updateFields);
    updateFields();
    const submit = button("儲存標註");
    const feedback = element(
      "p",
      undefined,
      "annotation-feedback form-message",
    );
    feedback.setAttribute("role", "status");
    form.append(
      label("標註方式", action),
      ...inputs.map(([, field]) => field),
      submit,
      feedback,
    );
    form.addEventListener("submit", async (submitEvent) => {
      submitEvent.preventDefault();
      if (saving || finalizing) return;
      saving = true;
      update();
      feedback.textContent = "";
      try {
        batch = await request(
          batchPath(batch.id) + "/articles/" + encodeURIComponent(article.id),
          Object.fromEntries(new FormData(form)),
        );
        form.reset();
        updateFields();
        feedback.textContent = "已儲存。";
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        saving = false;
        update();
      }
    });
    rows.set(article.id, { action, event, form, result, submit });
    row.append(
      heading,
      element("p", article.publicationDate, "hint"),
      result,
      form,
    );
    byId("batch-articles").append(row);
  }
  update();
  byId("batch-detail").hidden = false;
}

async function load() {
  const batches = await request("/evaluation-batches");
  showList(batches);
  if (batchId) {
    const batch = await request(batchPath(batchId));
    const adjustment = batch.adjustmentBatchId
      ? await request(batchPath(batch.adjustmentBatchId))
      : undefined;
    showBatch(batch, adjustment);
  } else if (runId) {
    const path = "/search-runs/" + encodeURIComponent(runId);
    const [run, filter] = await Promise.all([
      request(path),
      request(path + "/news-filter"),
    ]);
    showCreateForm(run, filter, batches);
  } else {
    status.replaceChildren(
      element("span", "選擇已建立的批次，或從"),
      link("歷史查詢", "/"),
      element("span", "建立新批次。"),
    );
  }
}

load().catch((error) => {
  status.textContent = error.message;
});
