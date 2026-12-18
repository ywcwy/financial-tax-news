import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "./abortable.ts";

export const geminiRequestIntervalMs = 6500;
export const defaultGeminiCooldownMs = 30_000;

export type GeminiSchedule = <T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
) => Promise<T>;

export class GeminiHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, retryAfterMs?: number) {
    super(`Gemini HTTP ${status}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function retryAfterMs(response: Response) {
  const header = response.headers.get("Retry-After")?.trim();
  const headerMs = header
    ? /^\d+$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header) - Date.now()
    : NaN;
  const payload = (await response.json().catch(() => undefined)) as
    | { error?: { details?: { "@type"?: string; retryDelay?: string }[] } }
    | undefined;
  const details = payload?.error?.details;
  const delays = Number.isFinite(headerMs) ? [Math.max(0, headerMs)] : [];
  if (Array.isArray(details)) {
    for (const detail of details) {
      const delay = detail?.retryDelay;
      if (
        detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo" &&
        typeof delay === "string" &&
        /^\d+(?:\.\d{1,9})?s$/.test(delay)
      ) {
        const milliseconds = Number(delay.slice(0, -1)) * 1000;
        if (Number.isFinite(milliseconds)) delays.push(milliseconds);
      }
    }
  }
  return delays.length ? Math.ceil(Math.max(...delays)) : undefined;
}

export async function geminiHttpError(response: Response) {
  return new GeminiHttpError(
    response.status,
    response.status === 429 ? await retryAfterMs(response) : undefined,
  );
}

export function scheduleGeminiRequests(
  intervalMs = geminiRequestIntervalMs,
): GeminiSchedule {
  let tail = Promise.resolve();
  let nextRequestAt = 0;
  return (signal, request) => {
    signal?.throwIfAborted();
    const queued = tail.then(async () => {
      let remaining = Math.ceil(nextRequestAt - performance.now());
      while (remaining > 0) {
        await delay(Math.min(remaining, 2_147_483_647), undefined, { signal });
        remaining = Math.ceil(nextRequestAt - performance.now());
      }
      signal?.throwIfAborted();
      nextRequestAt = performance.now() + intervalMs;
      try {
        return await request();
      } catch (error) {
        if (error instanceof GeminiHttpError && error.status === 429) {
          nextRequestAt = Math.max(
            nextRequestAt,
            performance.now() + (error.retryAfterMs ?? defaultGeminiCooldownMs),
          );
        }
        throw error;
      }
    });
    tail = queued.then(
      () => {},
      () => {},
    );
    return signal ? abortable(() => queued, signal) : queued;
  };
}
