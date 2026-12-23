import { z } from "zod";

/** `placement` was removed: every run goes to a worker. Any value is an error, which `conveyor config migrate` removes. */
export const removedPlacementSchema = z.unknown().superRefine((_value, context) => {
  context.addIssue({ code: "custom", message: "placement was removed: every run now goes to a worker; delete it (`conveyor config migrate` does)" });
});
