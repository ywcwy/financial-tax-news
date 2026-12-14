import type { MediaSearchTopic } from "../media-search-settings.ts";
import type {
  SearchItem,
  KeywordMatch,
  FollowUp,
  PageRecord,
  Publisher,
  SearchOutcome,
  SearchDiagnostic,
  SearchWindow,
} from "../search.ts";

export interface SearchTarget {
  name: string;
  url: string;
}

export type { Publisher } from "../search.ts";

export interface RunSource extends SearchTarget {
  id: string;
  publisher: Publisher | null;
  section?: string;
}

export interface SourceDefinition {
  id: string;
  publisher: Publisher;
  section?: string;
  validateWindow?(window: SearchWindow): void;
  createArticleLeadReader?():
    | ((
        url: string,
        title: string,
        signal?: AbortSignal,
      ) => Promise<string | undefined>)
    | undefined;
  createArticleBodyReader?():
    | ((
        url: string,
        title: string,
        signal?: AbortSignal,
      ) => Promise<string | undefined>)
    | undefined;
  createTool(topics?: readonly MediaSearchTopic[]): SearchTool;
}

export type SearchEvidence =
  | PageRecord
  | {
      items: SearchItem[];
      followUps: FollowUp[];
      search?: {
        keyword: string;
        topicIds: string[];
        collectionMethod: KeywordMatch["collectionMethod"] | "not_run";
        query: string;
        reason?: string;
        diagnostic?: SearchDiagnostic;
      };
    };

export interface ToolOutcome {
  status: SearchOutcome["status"];
  stopReason: SearchOutcome["stopReason"] | "coverage_unverified";
  evidence: SearchEvidence[];
}

export type SearchProgress = (message: string) => void;

export interface SearchTool {
  target: SearchTarget;
  // Each record is persisted before the tool continues, including non-page evidence.
  // Source read failures are partial outcomes. A failed checkpoint must propagate.
  search(
    window: SearchWindow,
    record: (evidence: SearchEvidence) => void,
    progress?: SearchProgress,
  ): Promise<Omit<ToolOutcome, "evidence">>;
}
