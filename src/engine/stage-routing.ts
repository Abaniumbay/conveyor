import type { Route } from "../tasks/contract";

/** A failed task's route: the result's own, else the instance's `onFail`, else the list default. */
export function resolveRoute(
  fromResult: Route | undefined,
  onFail: Route | null,
  list: "actions" | "exit-gate" | "enter-gate",
): Route {
  const route = fromResult ?? onFail ?? (list === "exit-gate" ? { retry: true } : { stop: "blocked" });
  // Nothing has run when an enter gate fails, so there is nothing to run again.
  return list === "enter-gate" && "retry" in route ? { stop: "blocked" } : route;
}
