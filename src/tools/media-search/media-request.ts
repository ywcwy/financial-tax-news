import type { SearchDiagnostic } from "../../search.ts";
import { waitBeforeRequest } from "../request-delay.ts";

export function mediaArticleUrl(
  href: string | undefined,
  base: URL,
): URL | null {
  if (!href?.trim() || href.trim().startsWith("#")) return null;
  const url = URL.parse(href, base);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.host !== base.host ||
    url.username ||
    url.password
  )
    return null;
  url.hash = "";
  return url;
}

export function mediaErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .split("\n", 1)[0]!
    .slice(0, 300);
}

export function pacedFetch(
  request: typeof fetch,
  wait?: (milliseconds: number) => Promise<void>,
  random?: () => number,
): typeof fetch {
  return async (input, init) => {
    await waitBeforeRequest(wait, random);
    return request(input, init);
  };
}

export async function readMediaPage(
  request: typeof fetch,
  url: URL,
  userAgent: string,
  stage: "station_search" | "article_fetch",
  form?: URLSearchParams,
  timeoutMs = 20_000,
) {
  const response = await request(url, {
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
    ...(form && { method: "POST", body: form }),
  });
  const text = await response.text();
  const diagnostic = {
    stage,
    url: url.href,
    httpStatus: response.status,
    contentType: response.headers.get("content-type"),
    responseBytes: new TextEncoder().encode(text).byteLength,
  } satisfies SearchDiagnostic;
  return { response, text, diagnostic };
}
