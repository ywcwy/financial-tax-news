import type { RunSource, ToolOutcome } from "./tools/search-tool.ts";
import type { FollowUp, SearchDiagnostic, SearchWindow } from "./search.ts";

export interface CompletedSource {
  source: RunSource;
  outcome: ToolOutcome;
}

function completedKeywordsForSource({ source, outcome }: CompletedSource) {
  const withFollowUps = new Set<string>();
  const completionByKeyword = new Map<string, boolean>();
  for (const record of outcome.evidence) {
    if ("requested" in record || !record.search) continue;
    const { keyword, collectionMethod, reason } = record.search;
    if (record.followUps.length) withFollowUps.add(keyword);
    // A successful site search still records why the original search needed help.
    completionByKeyword.set(
      keyword,
      !withFollowUps.has(keyword) &&
        collectionMethod !== "not_run" &&
        (collectionMethod === "site_search" || !reason),
    );
  }
  return [...completionByKeyword].flatMap(([keyword, isComplete]) =>
    isComplete ? [{ sourceId: source.id, keyword }] : [],
  );
}

export function buildResults(
  runId: string,
  window: SearchWindow,
  status: ToolOutcome["status"],
  stopReason: ToolOutcome["stopReason"] | null,
  completed: CompletedSource[],
) {
  const sources = completed.map(({ source, outcome }) => {
    const pages = outcome.evidence.filter((record) => "requested" in record);
    return {
      ...source,
      ...(source.publisher?.kind === "government" && {
        governmentDepartment: source.publisher.name,
      }),
      status: outcome.status,
      stopReason: outcome.stopReason,
      lastPage: pages.at(-1)?.requested ?? null,
      pages: pages.map(({ items, followUps, ...page }) => ({
        ...page,
        included: items.length,
        pending: followUps.length,
      })),
    };
  });
  const single = sources.length === 1 ? sources[0] : undefined;
  const items = completed.flatMap(({ source, outcome }) =>
    outcome.evidence.flatMap((record) =>
      record.items.map((item) => ({
        ...item,
        source: {
          id: source.id,
          name: source.name,
          url: source.url,
          ...(source.section && { section: source.section }),
        },
        publisher: item.publisher ?? source.publisher,
      })),
    ),
  );
  const keywordSearches = completed.flatMap(({ source, outcome }) =>
    outcome.evidence.flatMap((record) =>
      "requested" in record || !record.search
        ? []
        : [{ sourceId: source.id, ...record.search }],
    ),
  );
  return {
    runId,
    source: single
      ? {
          name: single.name,
          url: single.url,
          ...(single.section && { section: single.section }),
        }
      : null,
    window,
    status,
    stopReason,
    sources,
    items,
    completedKeywords: completed.flatMap(completedKeywordsForSource),
    keywordSearches,
    // Retain the old export field for existing readers of government results.
    announcements: items
      .filter(({ publisher }) => publisher?.kind !== "media")
      .map(({ publisher, ...item }) => ({
        ...item,
        governmentDepartment: publisher?.name ?? null,
      })),
    followUps: completed.flatMap(({ source, outcome }) =>
      outcome.evidence.flatMap((record) =>
        record.followUps.map((followUp) => ({
          ...followUp,
          ...(followUp.item &&
            source.publisher?.kind !== "media" && {
              announcement: followUp.item,
            }),
          sourceId: source.id,
        })),
      ),
    ),
  };
}

const stopDescriptions: Record<ToolOutcome["stopReason"], string> = {
  before_window: "已讀到嚴格早於起日的內容",
  end_of_listing: "已確認來源可見結果範圍結束",
  read_failed: "頁面讀取或驗證失敗",
  repeated_page: "下一頁回傳相同內容網址",
  wrong_page: "回傳頁碼與要求不符",
  listing_changed: "翻頁期間列表可能變動",
  date_order_changed: "列表日期順序異常",
  interrupted: "搜尋未完成時服務停止",
  coverage_limited: "來源的可查範圍有限",
  coverage_unverified: "無法確認搜尋結果涵蓋整個時間窗",
};

function markdown(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|]/g, "\\$&");
}

function diagnosticSummary(diagnostic?: SearchDiagnostic): string {
  if (!diagnostic) return "";
  const details = [`階段 ${diagnostic.stage}`];
  if (diagnostic.url) details.push(`URL ${diagnostic.url}`);
  if (diagnostic.httpStatus !== undefined)
    details.push(`HTTP ${diagnostic.httpStatus}`);
  if (diagnostic.contentType)
    details.push(`Content-Type ${diagnostic.contentType}`);
  if (diagnostic.responseBytes !== undefined)
    details.push(`回應 ${diagnostic.responseBytes} bytes`);
  if (diagnostic.selector) {
    details.push(
      `selector ${diagnostic.selector} 命中 ${diagnostic.matchedElements ?? 0} 個元素`,
    );
  }
  if (diagnostic.parsedTitle)
    details.push(`解析標題「${diagnostic.parsedTitle}」`);
  if (diagnostic.rawDateText)
    details.push(`原始日期文字「${diagnostic.rawDateText}」`);
  if (diagnostic.errorMessage)
    details.push(`錯誤「${diagnostic.errorMessage}」`);
  if (diagnostic.initialResponse) {
    details.push(
      `初始回應 HTTP ${diagnostic.initialResponse.httpStatus}、${diagnostic.initialResponse.responseBytes} bytes、${diagnostic.initialResponse.matchedElements} 個候選連結`,
    );
  }
  if (diagnostic.browser) {
    details.push(
      `瀏覽器操作 ${diagnostic.browser.actions} 次、載入 ${diagnostic.browser.loadedCount} 筆、停止原因 ${diagnostic.browser.stopReason}`,
    );
  }
  if (diagnostic.pagination) {
    details.push(
      `分頁 ${diagnostic.pagination.pages.length} 頁（${diagnostic.pagination.pages.map(({ page, matchedElements, overlap, contentType, unmatchedKeywordRows }) => `第 ${page} 頁 ${matchedElements} 筆、重複 ${overlap} 筆${unmatchedKeywordRows ? `、排除未命中候選 ${unmatchedKeywordRows} 筆` : ""}、${contentType ?? "未知 Content-Type"}`).join("；")}）；${diagnostic.pagination.dateOrderChanged ? "日期順序不一致，未使用日期提早停止；" : ""}停止原因 ${diagnostic.pagination.stopReason}`,
    );
  }
  if (diagnostic.missingItems?.length) {
    details.push(
      `列表有 ${diagnostic.missingItems.length} 筆文章缺少可解析日期`,
    );
  }
  return details.join("；");
}

export function buildReport(
  results: ReturnType<typeof buildResults>,
  completed: CompletedSource[],
): string {
  const lines = [
    "# 財稅情報員搜尋報告",
    "",
    `- 執行 ID：\`${results.runId}\``,
    `- 時間窗：${results.window.start} 至 ${results.window.end}（${results.window.timeZone}，含首尾）`,
    `- 狀態：**${statusLabel(results.status)}**`,
    `- 找到結果：${results.items.length} 筆`,
    `- 待補查：${results.followUps.length} 項`,
  ];
  for (const source of completed) lines.push(...sourceReport(source));
  return lines.join("\n") + "\n";
}

function statusLabel(status: ToolOutcome["status"]) {
  return status === "complete" ? "完成" : "部分完成";
}

const collectionMethodLabels = {
  station_search: "站內搜尋",
  browser_search: "瀏覽器續載",
  site_search: "site 搜尋",
  api_search: "Free News API",
};

const matchedFieldLabels = { title: "標題", description: "摘要", text: "內文" };

function sourceReport({ source, outcome }: CompletedSource): string[] {
  const pages = outcome.evidence.filter((record) => "requested" in record);
  const followUps = outcome.evidence.flatMap((record) => record.followUps);
  const items = outcome.evidence.flatMap((record) => record.items);
  const keywordSearches = outcome.evidence.flatMap((record) =>
    "requested" in record || !record.search ? [] : [record.search],
  );
  const lastPage = pages.at(-1)?.requested;
  const stopPage =
    followUps.find((item) => item.reason === "interrupted")?.page ?? lastPage;
  const oldest =
    pages.flatMap((page) => page.oldestDate ?? []).sort()[0] ?? "無";
  const excluded = pages.reduce(
    (total, page) => ({
      before: total.before + page.excluded.beforeWindow,
      after: total.after + page.excluded.afterWindow,
      duplicate: total.duplicate + page.excluded.duplicate,
    }),
    { before: 0, after: 0, duplicate: 0 },
  );
  const lines = [
    "",
    `## ${markdown(source.name)}`,
    "",
    `- 來源：[${markdown(source.name)}](${source.url})`,
    ...(source.publisher
      ? [`- 發布者：${markdown(source.publisher.name)}`]
      : []),
    ...(source.section ? [`- 欄目：${markdown(source.section)}`] : []),
    `- 狀態：**${statusLabel(outcome.status)}**`,
    `- 停止原因：${stopPage === undefined ? "" : `第 ${stopPage} 頁，`}${stopDescriptions[outcome.stopReason]}。`,
    `- 找到結果：${outcome.evidence.reduce((total, record) => total + record.items.length, 0)} 筆`,
    `- 待補查：${followUps.length} 項`,
  ];
  if (pages.length) {
    lines.push(
      `- 最早讀到的列表日期：${oldest}`,
      `- 排除：早於起日 ${excluded.before} 筆、晚於訖日 ${excluded.after} 筆、重複 ${excluded.duplicate} 筆`,
      "",
      "### 查頁紀錄",
      "",
      "| 要求頁 | 回傳頁 | 網站總頁數 | 網站總筆數 | 讀到筆數 | 不同網址 | 與已查頁重疊網址 | 列表日期（最早至最新） | 收錄 |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: |",
    );
    for (const page of pages) {
      const range = page.oldestDate
        ? `${page.oldestDate} 至 ${page.newestDate}`
        : "—";
      lines.push(
        `| ${page.requested} | ${page.returned ?? "—"} | ${page.reportedLastPage ?? "—"} | ${page.reportedTotal ?? "—"} | ${page.rows ?? "—"} | ${page.urls ?? "—"} | ${page.overlap ?? "—"} | ${range} | ${page.items.length} |`,
      );
    }
    lines.push(
      "",
      "完成判準：分頁與日期順序通過檢查、沒有待補查項目，且已讀到嚴格早於起日的內容或確認列表末頁已涵蓋時間窗。",
    );
  }
  if (keywordSearches.length) {
    lines.push(
      "",
      "### 關鍵字搜尋紀錄",
      "",
      "| 關鍵字 | 主題 ID | 採集方式 | 實際查詢 | 原因 | 診斷 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
    );
    for (const search of keywordSearches) {
      lines.push(
        `| ${markdown(search.keyword)} | ${search.topicIds.map(markdown).join("、")} | ${search.collectionMethod} | ${markdown(search.query)} | ${markdown(search.reason ?? "—")} | ${markdown(diagnosticSummary(search.diagnostic) || "—")} |`,
      );
    }
  }
  const matchedItems = items.filter(
    ({ keywordMatches }) => keywordMatches?.length,
  );
  if (matchedItems.length) {
    lines.push(
      "",
      "### 媒體搜尋結果與查詢方式",
      "",
      "| 標題 | 原文網址 | 刊登日期 | 日期依據 | 搜尋關鍵字 | 主題 ID | 採集方式 | 實際查詢 | 補查原因 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
    );
    for (const item of matchedItems) {
      const { dateBasis } = item;
      const dateSource =
        "sourceUrl" in dateBasis ? dateBasis.sourceUrl : dateBasis.listingUrl;
      for (const match of item.keywordMatches ?? []) {
        const keyword = match.matchedIn
          ? `${match.keyword}（${matchedFieldLabels[match.matchedIn]}）`
          : match.keyword;
        lines.push(
          `| ${markdown(item.title)} | ${markdown(item.url)} | ${item.publicationDate} | ${markdown(dateBasis.field)}：${markdown(dateBasis.raw)}${dateBasis.evidence ? `（${markdown(dateBasis.evidence)}）` : ""}（${markdown(dateSource)}） | ${markdown(keyword)} | ${match.topicIds.map(markdown).join("、")} | ${collectionMethodLabels[match.collectionMethod]} | ${markdown(match.query ?? match.keyword)} | ${markdown(match.reason ?? "—")} |`,
        );
      }
    }
  }
  lines.push("", "### 待補查", "");
  if (!followUps.length) lines.push("無。");
  for (const item of followUps) {
    const reference = [item.item?.title, item.item?.url]
      .filter(Boolean)
      .join("／");
    lines.push(
      `- ${item.page === undefined ? "" : `第 ${item.page} 頁：`}${markdown(item.detail)}${reference ? `（${markdown(reference)}）` : ""}`,
    );
    const diagnostic = diagnosticSummary(item.diagnostic);
    if (diagnostic) lines.push(`  - 診斷：${markdown(diagnostic)}`);
  }
  return lines;
}
