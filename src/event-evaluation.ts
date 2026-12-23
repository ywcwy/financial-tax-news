import type { FinalizedEvaluationBatch } from "./evaluation-batches.ts";
import { kMeansGroups } from "./evaluation-kmeans.ts";
import {
  clusterEventMembers,
  defaultEventThreshold,
  eventDistances,
  normalizeNewsVector,
} from "./news-events.ts";
import { filterArticleId } from "./news-filter-store.ts";
import { publicationKey } from "./publications.ts";

const targetPercent = 95;
type Batch = FinalizedEvaluationBatch;
type Article = Pick<
  Batch["articles"][number],
  "id" | "title" | "url" | "sourceId" | "articleKey"
>;
type IncludedArticle = Article & { eventId: string };
type Pair = [Article, Article];
type Groups = number[][];

function prepare(batch: Batch, expectedDimensions?: number) {
  const articles: IncludedArticle[] = [];
  const vectors: number[][] = [];
  const humanGroups = new Map<string, number>();
  let originalUnavailable = 0;
  let dimensions = expectedDimensions;
  const events = new Set(batch.events.map(({ id }) => id));
  // Complete linkage breaks ties in the search snapshot's saved article order.
  for (const {
    id,
    title,
    url,
    sourceId,
    articleKey,
    annotation,
    embedding,
  } of batch.articles) {
    if (!annotation) throw new Error(`批次 ${batch.id} 有尚未處理的文章。`);
    if (annotation.kind === "excluded") {
      // Older batches stored the reason as free text.
      if (
        annotation.originalUnavailable ||
        (!annotation.eventId &&
          /(?:無法(?:查閱|讀取|取得|開啟)|找不到)(?:新聞)?原(?:文|始報導)|原文(?:連結)?(?:失效|無法(?:查閱|讀取|取得|開啟))|已下架|(?:連結|網頁).{0,8}\b(?:404|410)\b/.test(
            annotation.reason,
          ))
      ) {
        originalUnavailable++;
      }
      continue;
    }
    if (!events.has(annotation.eventId)) {
      throw new Error(`批次 ${batch.id} 有文章指向不存在的事件群。`);
    }
    const { normalized } = normalizeNewsVector(embedding?.vector, dimensions);
    dimensions ??= normalized.length;
    vectors.push(normalized);
    articles.push({
      id,
      title,
      url,
      sourceId,
      articleKey,
      eventId: annotation.eventId,
    });
    humanGroups.set(
      annotation.eventId,
      (humanGroups.get(annotation.eventId) ?? 0) + 1,
    );
  }
  return {
    batch,
    articles,
    vectors,
    humanGroups,
    dimensions,
    originalUnavailable,
  };
}

type Prepared = ReturnType<typeof prepare>;

function assertIndependent(adjustment: Prepared, validation: Prepared) {
  const adjustmentIds = new Set(adjustment.articles.map(filterArticleId));
  const adjustmentUrls = new Set(
    adjustment.articles.map(({ url }) => publicationKey(url) ?? url),
  );
  if (
    validation.articles.some(
      (article) =>
        adjustment.humanGroups.has(article.eventId) ||
        adjustmentIds.has(filterArticleId(article)) ||
        adjustmentUrls.has(publicationKey(article.url) ?? article.url),
    )
  ) {
    throw new Error("兩批納入評估的文章或事件重疊。請建立事件互不重疊的批次。");
  }
  if (
    validation.batch.articles.some(
      ({ annotation }) =>
        annotation?.kind === "excluded" &&
        annotation.eventId &&
        !adjustment.humanGroups.has(annotation.eventId),
    )
  ) {
    throw new Error("驗證批次標記的跨批重複事件在調整批次中不存在。");
  }
}

function pairCount(size: number) {
  return (size * (size - 1)) / 2;
}

function measure(groups: Groups, data: Prepared) {
  let predicted = 0;
  let correct = 0;
  let preserved = 0;
  for (const group of groups) {
    predicted += pairCount(group.length);
    const counts = new Map<string, number>();
    for (const index of group) {
      const { eventId } = data.articles[index];
      const seen = counts.get(eventId) ?? 0;
      correct += seen;
      counts.set(eventId, seen + 1);
      if (group.length === 1 && data.humanGroups.get(eventId) === 1)
        preserved++;
    }
  }
  let humanPairs = 0;
  let singletons = 0;
  for (const size of data.humanGroups.values()) {
    humanPairs += pairCount(size);
    if (size === 1) singletons++;
  }
  return { predicted, correct, preserved, humanPairs, singletons };
}

function ratio(numerator: number, denominator: number) {
  return {
    numerator,
    denominator,
    value: denominator ? numerator / denominator : null,
  };
}

function hasTarget({ correct, predicted }: ReturnType<typeof measure>) {
  return predicted > 0 && 100 * correct >= targetPercent * predicted;
}

function memberships(groups: Groups, size: number) {
  const membership = new Array<number>(size);
  for (const [group, indices] of groups.entries()) {
    for (const index of indices) membership[index] = group;
  }
  return membership;
}

function summarize(
  data: Prepared,
  groups: Groups,
  score = measure(groups, data),
) {
  const { correct, predicted, humanPairs, preserved, singletons } = score;
  return {
    metrics: {
      mergePrecision: ratio(correct, predicted),
      sameEventRecall: ratio(correct, humanPairs),
      singletonRetention: ratio(preserved, singletons),
    },
    groups: groups.map((indices) =>
      [...indices].sort((a, b) => a - b).map((i) => data.articles[i]),
    ),
    falseMerges: [] as Pair[],
    falseSplits: [] as Pair[],
  };
}

async function compare(
  data: Prepared,
  distances: number[][],
  threshold: number,
) {
  const { groups } = await clusterEventMembers(distances, threshold);
  const order = data.articles
    .map((article, index) => ({ key: filterArticleId(article), index }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const kMeans = kMeansGroups(
    order.map(({ index }) => data.vectors[index]),
    groups.length,
  ).map((group) => group.map((index) => order[index].index));
  const hierarchicalMembership = memberships(groups, data.articles.length);
  const kMeansMembership = memberships(kMeans, data.articles.length);
  const score = measure(groups, data);
  const hierarchicalSummary = summarize(data, groups, score);
  const kMeansSummary = summarize(data, kMeans);
  const hierarchicalOnly: Pair[] = [];
  const kMeansOnly: Pair[] = [];
  for (const [i, left] of data.articles.entries()) {
    for (let j = i + 1; j < data.articles.length; j++) {
      const hierarchical =
        hierarchicalMembership[i] === hierarchicalMembership[j];
      const kMeansTogether = kMeansMembership[i] === kMeansMembership[j];
      const pair: Pair = [left, data.articles[j]];
      const sameEvent = left.eventId === data.articles[j].eventId;
      if (hierarchical !== sameEvent) {
        (hierarchical
          ? hierarchicalSummary.falseMerges
          : hierarchicalSummary.falseSplits
        ).push(pair);
      }
      if (kMeansTogether !== sameEvent) {
        (kMeansTogether
          ? kMeansSummary.falseMerges
          : kMeansSummary.falseSplits
        ).push(pair);
      }
      if (hierarchical !== kMeansTogether) {
        (hierarchical ? hierarchicalOnly : kMeansOnly).push(pair);
      }
    }
  }
  const status =
    score.humanPairs === 0
      ? "insufficient-evidence"
      : score.predicted === 0
        ? "no-predicted-merges"
        : hasTarget(score)
          ? "meets-target"
          : "below-target";
  return {
    id: data.batch.id,
    window: data.batch.window,
    included: data.articles.length,
    excluded: data.batch.articles.length - data.articles.length,
    originalUnavailable: data.originalUnavailable,
    status,
    hierarchical: hierarchicalSummary,
    kMeans: kMeansSummary,
    differences: { hierarchicalOnly, kMeansOnly },
  };
}

function candidateThresholds(distances: number[][]) {
  const thresholds = new Set([0, defaultEventThreshold, 2]);
  for (const [i, row] of distances.entries()) {
    for (let j = i + 1; j < row.length; j++) thresholds.add(row[j]);
  }
  return [...thresholds].sort((a, b) => a - b);
}

export async function evaluateBatches(adjustment: Batch, validation: Batch) {
  if (
    adjustment.purpose !== "adjustment" ||
    validation.purpose !== "validation" ||
    validation.adjustmentBatchId !== adjustment.id
  ) {
    throw new Error("請選擇門檻調整批次，以及建立時與之配對的獨立驗證批次。");
  }
  if (!adjustment.model || adjustment.model !== validation.model) {
    throw new Error("兩個定版批次須使用相同的向量模型。");
  }
  const tuning = prepare(adjustment);
  const verification = prepare(validation, tuning.dimensions);
  assertIndependent(tuning, verification);
  const tuningDistances = await eventDistances(tuning.vectors);
  const candidates = candidateThresholds(tuningDistances);
  const humanPairs = [...tuning.humanGroups.values()].reduce(
    (total, size) => total + pairCount(size),
    0,
  );
  let selected: number | null = null;
  let bestCorrect = 0;
  if (humanPairs) {
    let nextThreshold = 0;
    for (const candidate of candidates) {
      if (candidate < nextThreshold) continue;
      const partition = await clusterEventMembers(tuningDistances, candidate);
      nextThreshold = partition.nextThreshold;
      const score = measure(partition.groups, tuning);
      if (hasTarget(score) && score.correct > bestCorrect) {
        selected = candidate;
        bestCorrect = score.correct;
        if (bestCorrect === humanPairs) break;
      }
    }
  }
  const applied = selected ?? defaultEventThreshold;
  return {
    model: adjustment.model,
    threshold: {
      selected,
      applied,
      candidateCount: candidates.length,
      targetPercent,
      fallbackReason:
        selected !== null
          ? null
          : humanPairs
            ? "no-threshold-met-target"
            : "no-human-pairs",
    },
    adjustment: await compare(tuning, tuningDistances, applied),
    validation: await compare(
      verification,
      await eventDistances(verification.vectors),
      applied,
    ),
  };
}

export type EvaluationReport = Awaited<ReturnType<typeof evaluateBatches>>;
