// Whether the coordinator's storage runs short, for the Status page.

import type { SystemStatusViewModel } from "./types";

/** Whether a storage area Conveyor writes to is more than 85% full. */
export function serverStatusHasPressure(status: SystemStatusViewModel): boolean {
  return Object.values(status.storage).some((measurement) => measurement.available
    && measurement.usedBytes !== undefined
    && measurement.totalBytes !== undefined
    && measurement.totalBytes > 0
    && measurement.usedBytes / measurement.totalBytes > 0.85);
}
