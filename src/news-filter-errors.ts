export type ClassificationProblem =
  | { kind: "http"; httpStatus: number }
  | {
      kind: "network" | "timeout" | "invalid_response" | "provider";
      httpStatus?: never;
    };

export class NewsClassifierRequestError extends Error {
  readonly problem: ClassificationProblem;

  constructor(problem: ClassificationProblem) {
    super(classificationProblemLabel(problem));
    this.problem = problem;
  }
}

export function classificationProblemLabel(problem: ClassificationProblem) {
  switch (problem.kind) {
    case "http":
      if (problem.httpStatus === 429)
        return "Gemini 回傳 HTTP 429（請求頻率或配額限制）";
      if (problem.httpStatus >= 500)
        return `Gemini 回傳 HTTP ${problem.httpStatus}（服務端錯誤）`;
      return `Gemini 回傳 HTTP ${problem.httpStatus}`;
    case "network":
      return "連線至 Gemini 或讀取回應時發生網路錯誤";
    case "timeout":
      return "AI 判讀逾時";
    case "invalid_response":
      return "AI 回傳的判定格式無法使用";
    case "provider":
      return "AI 判讀服務無法完成請求";
  }
}
