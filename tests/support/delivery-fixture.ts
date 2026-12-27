import type { DeliveryReport } from "../../src/web/types";

/** A delivery section of a period with no merged items, for view models that are written by hand. */
export const EMPTY_DELIVERY: DeliveryReport = {
  from: "2026-09-03T00:00:00.000Z", to: "2026-10-03T00:00:01.000Z", previous: null,
  stopFree: { count: 0, of: 0, share: null }, changePoints: null, target: 90,
  withoutPerson: { count: 0, of: 0, share: null }, withoutPersonPartial: false,
  causes: [], clearedBy: [{ actor: "Conveyor", stops: 0 }, { actor: "Operator", stops: 0 }, { actor: "Person", stops: 0 }, { actor: "Not recorded", stops: 0 }],
  rework: [], unchangedCodeCheckMs: 0,
};
