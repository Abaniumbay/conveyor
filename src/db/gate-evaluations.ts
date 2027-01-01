// What each function gate answered, for the item's history: one row per evaluation during a stage.
// A gate's message can quote the item's own text, so it lives here and not in the event log.

import type { Database } from "bun:sqlite";

export type GateEvaluationResult = "passed" | "failed" | "error";

export interface GateEvaluation {
  stage: string;
  list: "enter-gate" | "exit-gate";
  /** The entry's id in the stage. */
  gateId: string;
  /** `<file>#<function>`. */
  gate: string;
  result: GateEvaluationResult;
  message: string;
  evaluatedAt: string;
}

interface Row { stage: string; list: string; gate_id: string; gate: string; result: string; message: string; evaluated_at: string }

export class GateEvaluations {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  record(issueId: string, evaluation: GateEvaluation): void {
    this.#db
      .query("INSERT INTO gate_evaluations(issue_id, stage, list, gate_id, gate, result, message, evaluated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(issueId, evaluation.stage, evaluation.list, evaluation.gateId, evaluation.gate, evaluation.result, evaluation.message, evaluation.evaluatedAt);
  }

  /** The item's evaluations, oldest first. */
  list(issueId: string): GateEvaluation[] {
    const rows = this.#db
      .query("SELECT stage, list, gate_id, gate, result, message, evaluated_at FROM gate_evaluations WHERE issue_id = ? ORDER BY seq")
      .all(issueId) as Row[];
    return rows.map((row) => ({
      stage: row.stage, list: row.list as GateEvaluation["list"], gateId: row.gate_id, gate: row.gate,
      result: row.result as GateEvaluationResult, message: row.message, evaluatedAt: row.evaluated_at,
    }));
  }
}
