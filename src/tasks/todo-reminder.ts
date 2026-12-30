// The reminder some implementation tool answers carry about the item's todo list. It is plain text built from the
// stored list; it reads the list and never changes it.

import { stageIdHasRole } from "../config/stage-roles";
import type { TodoItem } from "../db/todos";
import { summarizeTodos } from "../db/todos";
import type { TaskDeps, TaskStore } from "./deps";

/** What the reminder reads: the configuration that names the implementation stage, and the item's list. */
export interface TodoReminderDeps extends Pick<TaskDeps, "config" | "repository" | "issueId"> {
  store: Pick<TaskStore, "todos">;
}

/** The reminder text for a list, on one line. */
export function todoReminderText(items: readonly TodoItem[]): string {
  const summary = summarizeTodos(items);
  if (!summary) return "This item has no todo list. Create one with todo.set (give each todo a weight for its share of the work) so the owner can follow progress.";
  const open = items.filter((item) => item.status === "pending" || item.status === "in_progress").length;
  if (open === 0) return "Todos: 0 still open. If more work remains, add it with todo.set under new ids.";
  return `Todos: current "${summary.current}"; ${open} still open. Mark finished todos done with todo.update.`;
}

/** The answer with `todoReminder` added when the call ran in a stage configured as the implementation stage; otherwise the answer itself. */
export function withTodoReminder<T extends object>(deps: TodoReminderDeps, stageId: string | undefined, answer: T): T & { todoReminder?: string } {
  if (!stageIdHasRole(deps.config ?? {}, deps.repository.id, stageId, "implementation")) return answer;
  return { ...answer, todoReminder: todoReminderText(deps.store.todos().get(deps.issueId)?.items ?? []) };
}
