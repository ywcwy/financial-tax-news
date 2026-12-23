import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { filterArticleId } from "./news-filter-store.ts";
import type {
  EventArticle,
  EventGroup,
  NewsBatchArticle,
  NewsEventResult,
} from "./news-events.ts";

type Group = EventGroup & { id: string };
type Result = Omit<NewsEventResult, "groups"> & { groups: Group[] };
type RevisionKind = "ai" | "edit" | "sync" | "adopt" | "restore";
type Summary = {
  id: string;
  kind: RevisionKind;
  createdAt: string | null;
  changes: string[];
};
type Revision = Summary & { result: Result };
type Operation =
  | { kind: "move"; articleId: string; targetId: string }
  | { kind: "split"; articleId: string }
  | { kind: "representative"; articleId: string }
  | { kind: "merge"; groupId: string; targetId: string };
type Plan = {
  expectedVersion: string;
  candidateToken: string;
} & (
  | { kind: "edit"; operations: Operation[] }
  | { kind: "sync" }
  | { kind: "adopt" | "restore"; sourceVersion: string }
);

export class EventRevisionError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function invalidOperation(): never {
  throw new EventRevisionError(
    400,
    "文章或事件群不在這個版本中，或無法執行這項操作。",
  );
}

function parseOperation(value: unknown): Operation {
  const item = value as Record<string, unknown> | null;
  const { kind, articleId, targetId, groupId } = item ?? {};
  if (
    kind === "merge" &&
    typeof groupId === "string" &&
    typeof targetId === "string"
  ) {
    return { kind, groupId, targetId };
  }
  if (typeof articleId === "string") {
    if (kind === "split" || kind === "representative")
      return { kind, articleId };
    if (kind === "move" && typeof targetId === "string")
      return { kind, articleId, targetId };
  }
  return invalidOperation();
}

export function eventRevisionPlan(value: unknown): Plan {
  const input = value as Record<string, unknown> | null;
  const { expectedVersion, candidateToken, kind, sourceVersion, operations } =
    input ?? {};
  if (
    typeof expectedVersion !== "string" ||
    typeof candidateToken !== "string"
  ) {
    throw new EventRevisionError(400, "請提供分群版本與文章範圍。");
  }
  const expected = { expectedVersion, candidateToken };
  if (kind === "sync") return { ...expected, kind };
  if (
    (kind === "adopt" || kind === "restore") &&
    typeof sourceVersion === "string"
  ) {
    return { ...expected, kind, sourceVersion };
  }
  if (
    kind === "edit" &&
    Array.isArray(operations) &&
    operations.length &&
    operations.length <= 200
  ) {
    return { ...expected, kind, operations: operations.map(parseOperation) };
  }
  return invalidOperation();
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function candidateToken(articles: NewsBatchArticle[]) {
  return digest(articles.map(filterArticleId).sort());
}

function revisionToken(revision: Revision) {
  return candidateToken(
    revision.result.groups.flatMap(({ articles }) => articles),
  );
}

function keepRepresentative(group: Group, articles: EventArticle[]) {
  group.articles = articles;
  group.representative =
    articles.find(
      (article) =>
        filterArticleId(article) === filterArticleId(group.representative),
    ) ?? articles[0];
}

function reconcile(source: Revision, candidates: NewsBatchArticle[]) {
  const eligible = new Map(
    candidates.map((article) => [filterArticleId(article), article]),
  );
  const removed: string[] = [];
  const scopeChanges: { label: string; url: string }[] = [];
  const groups = source.result.groups.flatMap((group) => {
    const articles = group.articles.filter((article) => {
      if (eligible.delete(filterArticleId(article))) return true;
      removed.push(article.title);
      scopeChanges.push({
        label: `移除「${article.title}」`,
        url: article.url,
      });
      return false;
    });
    if (!articles.length) return [];
    const updated = { ...group };
    keepRepresentative(updated, articles);
    if (
      updated.representative !== group.representative &&
      filterArticleId(updated.representative) !==
        filterArticleId(group.representative)
    ) {
      scopeChanges.push({
        label: `代表文章由「${group.representative.title}」改為「${updated.representative.title}」`,
        url: updated.representative.url,
      });
    }
    return [updated];
  });
  const added: string[] = [];
  for (const [articleId, candidate] of eligible) {
    const { description, ...article } = candidate;
    const member = { ...article, lead: description, titleOnly: !description };
    groups.push({
      id: "new-" + digest([source.id, articleId]),
      representative: member,
      articles: [member],
    });
    added.push(member.title);
    scopeChanges.push({
      label: `新增單篇事件「${member.title}」`,
      url: member.url,
    });
  }
  return { groups, added, removed, scopeChanges };
}

function changedAssignments(current: Group[], next: Group[]) {
  const membership = (group: Group) =>
    JSON.stringify(group.articles.map(filterArticleId).sort());
  const previous = new Map(current.map((group) => [membership(group), group]));
  return next.flatMap((group) => {
    const old = previous.get(membership(group));
    if (!old) {
      const titles = group.articles
        .map(({ title }) => `「${title}」`)
        .join("、");
      return [`事件群「${group.representative.title}」包含 ${titles}`];
    }
    return filterArticleId(old.representative) ===
      filterArticleId(group.representative)
      ? []
      : [
          `代表文章由「${old.representative.title}」改為「${group.representative.title}」`,
        ];
  });
}

function applyEventEdits(
  groups: Group[],
  operations: Operation[],
  baseId: string,
) {
  return operations.map((operation, index) => {
    const group = groups.find((candidate) =>
      operation.kind === "merge"
        ? operation.groupId === candidate.id
        : candidate.articles.some(
            (article) => filterArticleId(article) === operation.articleId,
          ),
    );
    if (!group) return invalidOperation();

    if (operation.kind === "merge" || operation.kind === "move") {
      const target = groups.find(({ id }) => id === operation.targetId);
      if (!target || target === group) return invalidOperation();
      if (operation.kind === "merge") {
        target.articles = [...target.articles, ...group.articles];
        groups.splice(groups.indexOf(group), 1);
        return `「${group.representative.title}」併入「${target.representative.title}」`;
      }
      const article = group.articles.find(
        (item) => filterArticleId(item) === operation.articleId,
      )!;
      target.articles = [...target.articles, article];
      removeArticle(groups, group, article);
      return `「${article.title}」移到「${target.representative.title}」`;
    }

    const article = group.articles.find(
      (item) => filterArticleId(item) === operation.articleId,
    )!;
    if (operation.kind === "representative") {
      group.representative = article;
      return `指定「${article.title}」為代表文章`;
    }
    if (group.articles.length < 2) return invalidOperation();
    removeArticle(groups, group, article);
    groups.push({
      id: "split-" + digest([baseId, index, operation.articleId]),
      representative: article,
      articles: [article],
    });
    return `「${article.title}」獨立成新事件`;
  });
}

function removeArticle(groups: Group[], group: Group, article: EventArticle) {
  const remaining = group.articles.filter((item) => item !== article);
  if (remaining.length) keepRepresentative(group, remaining);
  else groups.splice(groups.indexOf(group), 1);
}

export function eventClusteringStore(
  db: DatabaseSync,
  transaction: <T>(write: () => T) => T,
) {
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS event_clustering_versions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('ai', 'edit', 'sync', 'adopt', 'restore')),
        created_at TEXT,
        changes TEXT NOT NULL CHECK (json_valid(changes)),
        result TEXT NOT NULL CHECK (json_valid(result))
      );
      CREATE INDEX IF NOT EXISTS event_clustering_versions_by_run
        ON event_clustering_versions (run_id, kind);
      INSERT INTO event_clustering_versions (id, run_id, kind, changes, result)
      SELECT lower(hex(randomblob(16))), legacy.run_id, 'ai', '[]', legacy.result
      FROM search_event_results AS legacy
      WHERE NOT EXISTS (
        SELECT 1 FROM event_clustering_versions AS version WHERE version.run_id = legacy.run_id
      );
    `);
  });

  function summary(row: Record<string, unknown>): Summary {
    return {
      id: String(row.id),
      kind: row.kind as RevisionKind,
      createdAt: typeof row.created_at === "string" ? row.created_at : null,
      changes: JSON.parse(String(row.changes)) as string[],
    };
  }

  function revision(row: Record<string, unknown> | undefined): Revision | null {
    if (!row) return null;
    const result = JSON.parse(String(row.result)) as Result;
    result.groups = result.groups.map((group, index) => ({
      ...group,
      id:
        group.id && !/^group-\d+$/.test(group.id)
          ? group.id
          : "group-" + digest([row.id, index]),
    }));
    return { ...summary(row), result };
  }

  function latestAi(runId: string) {
    return revision(
      db
        .prepare(
          `
      SELECT * FROM event_clustering_versions WHERE run_id = ? AND kind = 'ai' ORDER BY rowid DESC LIMIT 1
    `,
        )
        .get(runId),
    );
  }

  function active(runId: string) {
    return revision(
      db
        .prepare(
          `
      SELECT * FROM event_clustering_versions WHERE run_id = ? ORDER BY kind = 'ai', rowid DESC LIMIT 1
    `,
        )
        .get(runId),
    );
  }

  function view(runId: string, articles: NewsBatchArticle[] | null) {
    const current = active(runId);
    const token = articles && candidateToken(articles);
    return {
      current,
      latestAi: current?.kind === "ai" ? current : latestAi(runId),
      candidateToken: token,
      needsSync: !!(current && token && revisionToken(current) !== token),
      history: db
        .prepare(
          `
        SELECT id, kind, created_at, changes FROM event_clustering_versions WHERE run_id = ? ORDER BY rowid DESC
      `,
        )
        .all(runId)
        .map(summary),
    };
  }

  function save(
    runId: string,
    kind: RevisionKind,
    result: NewsEventResult,
    changes: string[],
  ) {
    db.prepare(
      `
      INSERT INTO event_clustering_versions (id, run_id, kind, created_at, changes, result)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    ).run(
      randomUUID(),
      runId,
      kind,
      new Date().toISOString(),
      JSON.stringify(changes),
      JSON.stringify(result),
    );
  }

  function prepare(
    runId: string,
    plan: Plan,
    articles: NewsBatchArticle[] | null,
  ) {
    const current = active(runId);
    if (
      !current ||
      current.id !== plan.expectedVersion ||
      !articles ||
      candidateToken(articles) !== plan.candidateToken
    ) {
      throw new EventRevisionError(
        409,
        "分群版本或篩選範圍已變更。請重新載入後再預覽。",
      );
    }
    let source = current;
    if (plan.kind === "adopt" || plan.kind === "restore") {
      const historical = revision(
        db
          .prepare(
            `
        SELECT * FROM event_clustering_versions WHERE run_id = ? AND id = ?
      `,
          )
          .get(runId, plan.sourceVersion),
      );
      if (!historical || (plan.kind === "adopt" && historical.kind !== "ai"))
        return invalidOperation();
      source = historical;
    }
    const { groups, added, removed, scopeChanges } = reconcile(
      source,
      articles,
    );
    const changes = scopeChanges.map(({ label }) => label);
    if (plan.kind === "edit") {
      if (added.length || removed.length) {
        throw new EventRevisionError(409, "請先同步最新的新聞篩選結果。");
      }
      changes.push(...applyEventEdits(groups, plan.operations, current.id));
    }
    if (plan.kind === "adopt") changes.unshift("採用 AI 分群");
    if (plan.kind === "restore") changes.unshift("恢復先前的分群版本");
    if (plan.kind === "adopt" || plan.kind === "restore") {
      if (source.createdAt) changes.push(`來源版本 · ${source.createdAt}`);
      changes.push(...changedAssignments(current.result.groups, groups));
    }
    return { groups, added, removed, changes, source, scopeChanges };
  }

  return {
    view,
    currentResult(runId: string) {
      const current = active(runId);
      if (!current) return null;
      return {
        ...current.result,
        groups: current.result.groups.map(({ representative, articles }) => ({
          representative,
          articles,
        })),
      };
    },
    saveAi(runId: string, result: NewsEventResult) {
      save(runId, "ai", result, []);
    },
    preview(runId: string, plan: Plan, articles: NewsBatchArticle[] | null) {
      const { source, ...preview } = prepare(runId, plan, articles);
      return preview;
    },
    confirm(
      runId: string,
      plan: Plan,
      candidates: () => NewsBatchArticle[] | null,
    ) {
      return transaction(() => {
        const articles = candidates();
        const { source, groups, changes } = prepare(runId, plan, articles);
        if (!changes.length)
          throw new EventRevisionError(400, "這個版本已使用最新的文章範圍。");
        save(
          runId,
          plan.kind,
          {
            ...source.result,
            groups,
            sourceIds: [
              ...new Set(
                groups.flatMap(({ articles }) =>
                  articles.map(({ sourceId }) => sourceId),
                ),
              ),
            ],
          } satisfies Result,
          changes,
        );
        return view(runId, articles);
      });
    },
  };
}
