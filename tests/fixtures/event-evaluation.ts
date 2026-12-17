import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openEvaluationBatches } from "../../src/evaluation-batches.ts";

export type Sample = [
  title: string,
  event: string | null,
  vector?: number[],
  url?: string,
  legacyExclusionReason?: string,
];

export function seedEvaluation(
  directory: string,
  adjustment: Sample[],
  validation: Sample[],
) {
  const store = openEvaluationBatches(directory);
  try {
    function batch(
      purpose: "adjustment" | "validation",
      samples: Sample[],
      adjustmentBatchId?: string,
    ) {
      const day = purpose === "adjustment" ? "2026-12-04" : "2026-12-08";
      const draft = store.create(
        {
          purpose,
          adjustmentBatchId,
          searchRunId: "synthetic-" + purpose,
          filterRunId: "synthetic-" + purpose,
          window: { start: day, end: day, timeZone: "Asia/Taipei" },
          sources: [{ id: "fixture", name: "合成新聞" }],
        },
        samples.map(([title, , , original], index) => {
          const url = original ?? `https://example.com/${purpose}/${index}`;
          return {
            sourceId: "fixture",
            articleKey: url,
            title,
            url,
            publicationDate: day,
          };
        }),
      );
      for (const [index, [, event, , , legacyReason]] of samples.entries()) {
        const group = store
          .get(draft.id)
          .events.find(({ name }) => name === event);
        const action =
          event === null
            ? legacyReason
              ? { action: "exclude", reason: legacyReason }
              : { action: "original-unavailable" }
            : group
              ? { action: "join-event", eventId: group.id }
              : { action: "create-event", name: event };
        store.annotate(draft.id, draft.articles[index].id, action);
      }
      const preparation = store.beginFinalization(
        draft.id,
        "synthetic-vectors",
      );
      for (const [index, [title, event, vector]] of samples.entries()) {
        if (event !== null && vector) {
          store.saveVector(draft.id, draft.articles[index].id, {
            input: title,
            vector,
          });
        }
      }
      return store.finishFinalization(preparation.batch).id;
    }
    const adjustmentId = batch("adjustment", adjustment);
    const validationId = batch("validation", validation, adjustmentId);
    return { adjustmentId, validationId };
  } finally {
    store.close();
  }
}

export const adjustmentSample: Sample[] = [
  ["統計發布", "調整事件甲", [1, 0]],
  ["統計發布的媒體報導", "調整事件甲", [1, 0]],
  ["申報說明", "調整事件乙", [0, 1]],
  ["連結失效文章", null],
];

export const validationSample: Sample[] = [
  ["年度說明", "驗證事件甲", [1, 0]],
  ["同一說明的媒體報導", "驗證事件甲", [0, 1]],
  ["另一件事", "驗證事件乙", [1, 0]],
];

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const directory = process.argv[2];
  if (!directory) throw new Error("請指定存放合成評估批次的目錄。");
  const { adjustmentId, validationId } = seedEvaluation(
    directory,
    adjustmentSample,
    validationSample,
  );
  console.log(adjustmentId, validationId);
}
