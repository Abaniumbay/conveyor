import type { Route } from "../tasks/contract";

/**
 * A failed task's route: the result's own, else the instance's `onFail`, else the list default. A task that has its own
 * default route for a failure (or for its wait running out) takes it unless the instance's `onFail` says otherwise.
 */
export function resolveRoute(
  fromResult: Route | undefined,
  onFail: Route | null,
  list: "actions" | "exit-gate" | "enter-gate",
  taskDefault?: Route,
): Route {
  const route = taskDefault !== undefined
    ? onFail ?? fromResult ?? taskDefault
    : fromResult ?? onFail ?? (list === "exit-gate" ? { retry: true } : { stop: "blocked" });
  // Nothing has run when an enter gate fails, so there is nothing to run again.
  return list === "enter-gate" && "retry" in route ? { stop: "blocked" } : route;
}
