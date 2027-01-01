// Gate `todos.js#finished`: the item has a todo list and every todo is finished.
export function finished({ todos }, { maxOpen }) {
  if (!Number.isInteger(maxOpen) || maxOpen < 0) throw new Error("with.maxOpen must be a whole number of todos");
  const open = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress");
  if (todos.length === 0) return { pass: false, message: "Write a todo list first." };
  if (open.length > maxOpen) return { pass: false, message: `${open.length} open todos; the limit is ${maxOpen}.` };
  if (open.length > 0) return { pass: false, message: `Finish these todos: ${open.map((todo) => todo.text).join(", ")}` };
  return { pass: true };
}
