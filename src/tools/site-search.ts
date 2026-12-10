export interface SiteSearchResult {
  title: string;
  url: string;
}

export interface SiteSearchTool {
  search(query: string): Promise<SiteSearchResult[]>;
}

export function createEndpointSiteSearch(endpoint: string): SiteSearchTool {
  const base = URL.parse(endpoint);
  if (
    !base ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.hash
  ) {
    throw new Error("網路搜尋端點須為 HTTP(S) 網址。");
  }
  return {
    async search(query) {
      const url = new URL(base);
      url.searchParams.set("q", query);
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        throw new Error(`網路搜尋端點回傳 HTTP ${response.status}。`);
      }
      const hits: unknown = await response.json();
      if (!Array.isArray(hits) || !hits.every(isSearchResult)) {
        throw new Error("網路搜尋端點須回傳含 title 和 url 的 JSON 陣列。");
      }
      return hits;
    },
  };
}

function isSearchResult(hit: unknown): hit is SiteSearchResult {
  return (
    typeof hit === "object" &&
    hit !== null &&
    "title" in hit &&
    typeof hit.title === "string" &&
    "url" in hit &&
    typeof hit.url === "string"
  );
}
