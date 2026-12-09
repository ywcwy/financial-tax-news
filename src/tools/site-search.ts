export interface SiteSearchResult {
  title: string;
  url: string;
}

export interface SiteSearchTool {
  search(query: string): Promise<SiteSearchResult[]>;
}
