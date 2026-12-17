import type { EvaluationReport } from "./event-evaluation.ts";

type BatchReport = EvaluationReport["adjustment"];
type Score = BatchReport["hierarchical"]["metrics"]["mergePrecision"];
type Pair = BatchReport["hierarchical"]["falseMerges"][number];
type Article = Pair[number];

function text(value: string) {
  return value.replace(/\s+/g, " ").replace(/[\\`*_{}\[\]()<>|!]/g, "\\$&");
}

function articleLink(article: Article) {
  const title = text(article.title);
  try {
    const url = new URL(article.url);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return `[${title}](<${url.href}>)`;
    }
  } catch {
    // Keep the saved title visible even when a legacy article URL is invalid.
  }
  return title;
}

function score(value: Score) {
  const counts = `${value.numerator} / ${value.denominator}`;
  return value.value === null
    ? `${counts}（無法計算）`
    : `${counts}（${(value.value * 100).toFixed(2)}%）`;
}

function pairList(title: string, pairs: Pair[]) {
  return [
    `#### ${title}（${pairs.length} 對）`,
    "",
    ...(pairs.length
      ? pairs.map(([a, b]) => `- ${articleLink(a)} ／ ${articleLink(b)}`)
      : ["無"]),
    "",
  ];
}

function groupList(title: string, groups: Article[][]) {
  return [
    `#### ${title}（${groups.length} 群）`,
    "",
    ...(groups.length
      ? groups.map((articles) => `- ${articles.map(articleLink).join(" ／ ")}`)
      : ["無"]),
    "",
  ];
}

function batchSection(title: string, batch: BatchReport, target: number) {
  const statuses: Record<BatchReport["status"], string> = {
    "meets-target": `達到 ${target}%`,
    "below-target": `低於 ${target}%`,
    "no-predicted-merges": "無預測合併配對，無法計算合併正確率",
    "insufficient-evidence": "證據不足，沒有人工同事件配對",
  };
  const { hierarchical, kMeans, differences } = batch;
  const metrics = [
    ["合併正確率", "mergePrecision"],
    ["同事件配對召回率", "sameEventRecall"],
    ["單篇事件保留率", "singletonRetention"],
  ] as const;
  return [
    `## ${title}`,
    "",
    `- 批次 ID：${text(batch.id)}`,
    `- 刊登日期：${text(batch.window.start)} 至 ${text(batch.window.end)}`,
    `- 納入 ${batch.included} 篇，排除 ${batch.excluded} 篇，其中 ${batch.originalUnavailable} 篇無法查閱原文。`,
    `- 階層式分群的合併正確率：${statuses[batch.status]}。`,
    "",
    "| 指標 | 階層式分群 | K-means |",
    "| --- | --- | --- |",
    ...metrics.map(
      ([label, key]) =>
        `| ${label} | ${score(hierarchical.metrics[key])} | ${score(kMeans.metrics[key])} |`,
    ),
    "",
    "### 階層式分群",
    "",
    ...groupList("分組", hierarchical.groups),
    ...pairList("錯誤合併", hierarchical.falseMerges),
    ...pairList("同事件拆分", hierarchical.falseSplits),
    "### K-means",
    "",
    ...groupList("分組", kMeans.groups),
    ...pairList("錯誤合併", kMeans.falseMerges),
    ...pairList("同事件拆分", kMeans.falseSplits),
    "### 兩種方法的分組差異",
    "",
    ...pairList("只有階層式分群合併", differences.hierarchicalOnly),
    ...pairList("只有 K-means 合併", differences.kMeansOnly),
  ];
}

export function evaluationMarkdown(report: EvaluationReport) {
  const { threshold } = report;
  const explanation =
    threshold.selected !== null
      ? `選定距離門檻 ${threshold.selected}，並用於獨立驗證。`
      : threshold.fallbackReason === "no-human-pairs"
        ? `調整批次沒有人工同事件配對，未選出門檻。兩批使用 ${threshold.applied} 提供診斷比較。`
        : `沒有候選門檻達到 ${threshold.targetPercent}%，未選出門檻。兩批使用 ${threshold.applied} 提供診斷比較。`;
  return [
    "# 新聞事件分群評估",
    "",
    `- 向量模型：${text(report.model)}`,
    `- 候選門檻數：${threshold.candidateCount}`,
    `- ${explanation}`,
    "",
    ...batchSection("門檻調整批次", report.adjustment, threshold.targetPercent),
    ...batchSection("獨立驗證批次", report.validation, threshold.targetPercent),
  ].join("\n");
}
