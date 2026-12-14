const tokenFields = {
  inputTokens: "promptTokenCount",
  outputTokens: "candidatesTokenCount",
  thinkingTokens: "thoughtsTokenCount",
  cachedInputTokens: "cachedContentTokenCount",
  totalTokens: "totalTokenCount",
} as const;

export type ModelUsage = Partial<Record<keyof typeof tokenFields, number>> & {
  models: string[];
  requests: number;
  retries: number;
  reportedRequests: number;
  peakInputTokens?: number;
  inputTokenLimit?: number;
};

export function emptyModelUsage(
  model?: string,
  inputTokenLimit?: number,
): ModelUsage {
  return {
    models: model ? [model] : [],
    requests: 0,
    retries: 0,
    reportedRequests: 0,
    ...(inputTokenLimit === undefined ? {} : { inputTokenLimit }),
  };
}

export function recordModelRequest(
  usage: ModelUsage,
  model?: string,
  retry = false,
  inputTokenLimit?: number,
) {
  if (model && !usage.models.includes(model)) usage.models.push(model);
  if (usage.models.length === 1 && inputTokenLimit !== undefined) {
    usage.inputTokenLimit = inputTokenLimit;
  } else if (usage.models.length > 1) {
    delete usage.inputTokenLimit;
  }
  usage.requests++;
  if (retry) usage.retries++;
}

export function recordTokenUsage(usage: ModelUsage, metadata: unknown) {
  if (!metadata || typeof metadata !== "object") return;
  const counts = metadata as Record<string, unknown>;
  let reported = false;
  for (const field of Object.keys(
    tokenFields,
  ) as (keyof typeof tokenFields)[]) {
    const tokens = counts[tokenFields[field]];
    if (
      typeof tokens !== "number" ||
      !Number.isSafeInteger(tokens) ||
      tokens < 0
    )
      continue;
    usage[field] = (usage[field] ?? 0) + tokens;
    if (field === "inputTokens") {
      usage.peakInputTokens = Math.max(usage.peakInputTokens ?? 0, tokens);
    }
    reported = true;
  }
  if (reported) usage.reportedRequests++;
}
