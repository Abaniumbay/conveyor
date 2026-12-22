import { z } from "zod";

/**
 * Where a native script step runs: on this host (`local`), on a worker (`remote`), or on a worker when one is free and
 * on this host otherwise (`prefer-remote`). The long form names only `where`; its `labels` were removed. The most
 * specific level that sets it wins as a whole.
 */
export const placementSchema = z
  .unknown()
  .superRefine((value, context) => {
    if (typeof value === "object" && value !== null && "labels" in value) {
      context.addIssue({ code: "custom", path: ["labels"], message: "placement labels were removed: delete it (`conveyor config migrate` does)" });
    }
  })
  .pipe(z.union([z.enum(["local", "remote", "prefer-remote"]), z.object({ where: z.enum(["remote", "prefer-remote"]) }).strict()]));
export type PlacementSetting = z.output<typeof placementSchema>;

export interface Placement {
  where: "local" | "remote" | "prefer-remote";
}

export const placementOf = (setting: PlacementSetting | undefined): Placement => ({ where: typeof setting === "object" ? setting.where : (setting ?? "local") });
