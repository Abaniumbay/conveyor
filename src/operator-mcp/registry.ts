// The single list of operator MCP tools. A tool module is registered with one line here.

import { itemPause, itemRequireApproval, itemResume, itemRetry, itemSteer, questionAnswer } from "./tools/control";
import { createIssue } from "./tools/create-issue";
import { conveyorStatus } from "./tools/status";
import { stateTools } from "./tools/state";
import type { OperatorTool } from "./tool";

export const OPERATOR_TOOLS: readonly OperatorTool[] = [
  conveyorStatus,
  itemRetry,
  itemSteer,
  itemPause,
  itemRequireApproval,
  itemResume,
  questionAnswer,
  ...stateTools,
  createIssue,
];
