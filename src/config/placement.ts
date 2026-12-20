import { z } from "zod";

/** Where a native script step runs: on this host, or on a worker. The most specific level that sets it wins. */
export const placementSchema = z.enum(["local", "remote"]);
export type Placement = z.output<typeof placementSchema>;
