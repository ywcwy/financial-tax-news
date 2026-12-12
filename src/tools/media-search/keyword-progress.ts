import type { SearchProgress } from "../search-tool.ts";

export type PageProgress = (page: number, count?: number) => void;

export function keywordPageProgress(
  progress: SearchProgress | undefined,
  keyword: string,
  index: number,
  total: number,
  unit: "頁" | "批" = "頁",
): PageProgress {
  const label = `關鍵字 ${index + 1}/${total}「${keyword}」`;
  return (page, count) => {
    const position = `第 ${page} ${unit}`;
    const detail =
      count === undefined ? `讀取${position}` : `${position}讀到 ${count} 筆`;
    progress?.(`${label}，${detail}。`);
  };
}
