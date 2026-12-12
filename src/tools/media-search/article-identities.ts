export const businessTodayOrigin = "https://www.businesstoday.com.tw";
export const cteeOrigin = "https://www.ctee.com.tw";
export const businessWeeklyOrigin = "https://www.businessweekly.com.tw";

export function businessTodayArticleId(url: URL): string | null {
  const match = url.pathname.match(
    /^\/article\/category\/\d+\/post\/(\d+)\/?$/,
  );
  return url.origin === businessTodayOrigin && !url.username && !url.password
    ? (match?.[1] ?? null)
    : null;
}

export function cteeArticleId(url: URL): string | null {
  if (url.origin !== cteeOrigin || url.username || url.password) return null;
  return /^\/news\/(\d{14}-\d+)\/?$/.exec(url.pathname)?.[1] ?? null;
}

export function businessWeeklyArchiveId(url: URL): string | undefined {
  if (url.pathname.toLowerCase() !== "/archive/article") return;
  return [...url.searchParams].find(
    ([name]) => name.toLowerCase() === "strid",
  )?.[1];
}
