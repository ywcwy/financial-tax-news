import { readFileSync } from "node:fs";

const defaultsPath = new URL("../search-sources.json", import.meta.url);

function readSwitches(path: string | URL): Record<string, boolean> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`無法讀取搜尋來源開關設定 ${path}。`, { cause: error });
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some((enabled) => typeof enabled !== "boolean")
  ) {
    throw new Error(
      `搜尋來源設定 ${path} 須為來源 ID 對應 true 或 false 的 JSON 物件。`,
    );
  }
  return value as Record<string, boolean>;
}

export function enabledSources<T extends { id: string }>(
  sources: readonly T[],
) {
  const defaults = readSwitches(defaultsPath);
  const overridePath = process.env.SEARCH_SOURCES_CONFIG;
  const overrides = overridePath ? readSwitches(overridePath) : {};
  const unknown = Object.keys(overrides).filter(
    (id) => !Object.hasOwn(defaults, id),
  );
  if (unknown.length) {
    throw new Error(`搜尋來源設定包含未知的來源 ID：${unknown.join("、")}。`);
  }
  return sources.filter(({ id }) => {
    if (!Object.hasOwn(defaults, id))
      throw new Error(`缺少搜尋來源 ${id} 的開關設定。`);
    return overrides[id] ?? defaults[id];
  });
}
