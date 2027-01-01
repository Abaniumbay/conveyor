// Gate `todos.js#finished`: the round has a todo list, no more todos than the limit and every todo is finished.
// The limit counts every todo of the round, finished and skipped ones included. `with.max` sets it; `with.maxOpen`, its earlier name, still works.
export function finished({ todos }, { max, maxOpen }) {
  const limit = max ?? maxOpen;
  if (!Number.isInteger(limit) || limit < 0) throw new Error("with.max must be a whole number of todos");
  const open = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress");
  if (todos.length === 0) return { pass: false, message: "Write a todo list first." };
  if (todos.length > limit) return { pass: false, message: `${todos.length} todos in this round; the limit is ${limit}. Merge open todos.` };
  if (open.length > 0) return { pass: false, message: `Finish these todos: ${open.map((todo) => todo.text).join(", ")}` };
  return { pass: true };
}
