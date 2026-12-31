// How a machine's load is shown on a worker's page.

import { formatAge, formatCpuLoad } from "./format";
import { formatBytes } from "./app/format";
import { resourceProblems } from "../app/worker-problems";
import type { SystemStatusViewModel, WorkerLoadViewModel, WorkerProblemViewModel } from "./types";

const NO_VALUES = "No values known";

/** A width in percent from numbers only, always finite and within 0 to 100. */
const share = (part: number, whole: number): number => (Number.isFinite(part) && Number.isFinite(whole) && whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0);

function Figures({ cpu, memory, disk }: { cpu: string | null; memory: string; disk: string }) {
  return (
    <dl class="load-figures">
      <div><dt>CPU</dt><dd>{cpu ?? "unknown"}</dd></div>
      <div><dt>Memory</dt><dd>{memory}</dd></div>
      <div><dt>Disk free</dt><dd>{disk}</dd></div>
    </dl>
  );
}

/** A worker's newest report with its age; a worker that never reported says so, never zeros. */
export function LatestLoad({ load, now }: { load: WorkerLoadViewModel | null | undefined; now: string | undefined }) {
  if (!load) return <p class="load-none">{NO_VALUES}</p>;
  return (
    <div class="load-latest">
      <Figures cpu={formatCpuLoad(load.cpuLoad)} memory={formatBytes(load.memoryUsedBytes)} disk={formatBytes(load.diskFreeBytes)} />
      <span class="load-age">Reported {formatAge(load.at, now ?? new Date().toISOString())}</span>
    </div>
  );
}

/** The problems of a machine, one sentence each; nothing when it has none. */
export function Problems({ problems }: { problems: readonly WorkerProblemViewModel[] | undefined }) {
  if (!problems?.length) return null;
  return <ul class="worker-problems" aria-label="Problems">{problems.map(({ kind, text }) => <li key={kind} data-problem={kind}>{text}</li>)}</ul>;
}

function Cell({ value, width }: { value: string; width: number }) {
  return (
    <td class="load-cell">
      <span class="load-value">{value}</span>
      {width > 0 && <span class="report-bar-track load-track"><span class="report-bar" style={`width:${width.toFixed(1)}%`} /></span>}
    </td>
  );
}

/** The reports of a period as a table of the numbers, each with a plain bar. */
export function LoadHistory({ title, rows }: { title: string; rows: readonly WorkerLoadViewModel[] }) {
  return (
    <section class="load-history" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? <p class="report-empty">No values in this period.</p> : (
        <div class="report-table-wrap">
          <table class="report-table load-table">
            <thead><tr><th scope="col">Time</th><th scope="col">CPU</th><th scope="col">Memory</th><th scope="col">Disk free</th></tr></thead>
            <tbody>{rows.map((row) => (
              <tr key={row.at}>
                <th scope="row"><time dateTime={row.at} data-local-time>…</time></th>
                <Cell value={formatCpuLoad(row.cpuLoad) ?? "unknown"} width={share(row.cpuLoad, 1)} />
                <Cell value={formatBytes(row.memoryUsedBytes)} width={share(row.memoryUsedBytes, row.memoryTotalBytes)} />
                <Cell value={formatBytes(row.diskFreeBytes)} width={share(row.diskFreeBytes, row.diskTotalBytes)} />
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The Load part of a worker's page: its latest report and the two periods. */
export function WorkerLoadSections({ load, now, history }: { load: WorkerLoadViewModel | null | undefined; now: string | undefined; history: { day: readonly WorkerLoadViewModel[]; week: readonly WorkerLoadViewModel[] } | null | undefined }) {
  return (
    <>
      <h3>Load</h3>
      <LatestLoad load={load} now={now} />
      <LoadHistory title="Last 24 hours" rows={history?.day ?? []} />
      <LoadHistory title="Last 7 days" rows={history?.week ?? []} />
    </>
  );
}

/** The coordinator's own problems, by the thresholds of the workers. */
export function coordinatorProblems(status: SystemStatusViewModel | null | undefined): WorkerProblemViewModel[] {
  if (!status) return [];
  const disk = status.disk.available && status.disk.availableBytes !== undefined && status.disk.totalBytes !== undefined
    ? { diskFreeBytes: status.disk.availableBytes, diskTotalBytes: status.disk.totalBytes } : { diskFreeBytes: 0, diskTotalBytes: 0 };
  return resourceProblems({ ...disk, memoryUsedBytes: status.memory.usedBytes, memoryTotalBytes: status.memory.totalBytes });
}
