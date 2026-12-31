// The Status page: every machine that runs work, with its load, versions and what it runs now, and every agent
// harness with its usage left and the versions the workers have installed.

import type { ComponentChildren } from "preact";

import { formatBytes, formatElapsed } from "./app/format";
import { HeadedPanel } from "./fold-panel";
import { formatAge, formatCpuLoad } from "./format";
import { serverStatusHasPressure } from "./server-status";
import type { ActiveRunViewModel, DashboardViewModel, FilesystemStatusViewModel, HarnessQuotaViewModel, WorkerViewModel } from "./types";
import { coordinatorProblems, Problems } from "./worker-load";

const issueHref = (repository: string, number: number) => `/issues/${encodeURIComponent(repository)}/${number}`;
const workerHref = (name: string) => `/workers/${encodeURIComponent(name)}`;

/** A share from numbers only, always finite and within 0 to 1. */
const shareOf = (part: number, whole: number): number => (Number.isFinite(part) && Number.isFinite(whole) && whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0);

/** One labelled bar: what is used of what there is. A bar past 85% shows as a warning. */
function Meter({ label, value, share }: { label: string; value: string; share: number | null }) {
  return (
    <div class={`status-meter${share !== null && share > 0.85 ? " status-meter--high" : ""}`}>
      <span class="status-meter-label">{label}</span>
      <span class="status-meter-value">{value}</span>
      <span class="status-meter-track" aria-hidden="true">{share !== null && <span style={`width:${(share * 100).toFixed(1)}%`} />}</span>
    </div>
  );
}

function filesystemMeter(label: string, measurement: FilesystemStatusViewModel) {
  if (!measurement.available || measurement.usedBytes === undefined || measurement.totalBytes === undefined) return <Meter label={label} value="unavailable" share={null} />;
  return <Meter label={label} value={`${formatBytes(measurement.usedBytes)} of ${formatBytes(measurement.totalBytes)}`} share={shareOf(measurement.usedBytes, measurement.totalBytes)} />;
}

function Facts({ facts }: { facts: readonly (readonly [string, ComponentChildren] | null)[] }) {
  return <dl class="report-machine-facts status-facts">{facts.filter((fact) => fact !== null).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Running({ runs }: { runs: readonly ActiveRunViewModel[] }) {
  if (runs.length === 0) return <p class="status-idle">Runs nothing right now.</p>;
  return (
    <ul class="status-running" aria-label="Running now">
      {runs.map((run) => (
        <li key={run.id}>
          <a href={issueHref(run.repository, run.issueNumber)}><span class={`repo-color-${run.repositoryColor} status-running-repo`}>{run.repository}</span> #{run.issueNumber} {run.issueTitle}</a>
          <span class="status-running-stage">{run.stageId}</span>
        </li>
      ))}
    </ul>
  );
}

const presenceLabel = { connected: "Connected", draining: "Draining", lost: "Not connected" } as const;

/** The coordinator's load and storage as meters; a filesystem shared with the artifacts' is not repeated. */
function CoordinatorMeters({ status }: { status: NonNullable<DashboardViewModel["status"]> }) {
  const { temporaryDirectory, workspaceScratch } = status.storage;
  const cpuShare = typeof status.cpuLoad === "number" ? shareOf(status.cpuLoad, 1) : null;
  return (
    <div class="status-meters">
      <Meter label="CPU" value={formatCpuLoad(status.cpuLoad) ?? "unknown"} share={cpuShare} />
      <Meter label="Memory" value={`${formatBytes(status.memory.usedBytes)} of ${formatBytes(status.memory.totalBytes)}`} share={shareOf(status.memory.usedBytes, status.memory.totalBytes)} />
      {filesystemMeter("Disk", status.disk)}
      {filesystemMeter("Artifacts", status.storage.artifacts)}
      {!temporaryDirectory.sharesFilesystemWithArtifacts && filesystemMeter("Temporary files", temporaryDirectory)}
      {!workspaceScratch.sharesFilesystemWithArtifacts && filesystemMeter("Agent scratch", workspaceScratch)}
    </div>
  );
}

/** The coordinator's release and build, and how long it has been up, when they are known. */
function coordinatorFacts(model: DashboardViewModel): (readonly [string, ComponentChildren] | null)[] {
  const { build, status } = model;
  const commit = build?.commit === "development" ? "development" : build?.commit.slice(0, 12);
  return [
    ...(build ? [["Release", build.version], ["Build", commit], ["Bun", build.runtime]] as const : []),
    ...(status ? [["Up", formatElapsed(status.uptimeSeconds)], ["Conveyor uses", formatBytes(status.memory.processBytes)]] as const : []),
    ["Runners", `${model.activeWork.runnerCount} of ${model.activeWork.runnerCapacity} in use`],
  ];
}

function Coordinator({ model, runs }: { model: DashboardViewModel; runs: readonly ActiveRunViewModel[] }) {
  const status = model.status;
  const pressure = status ? serverStatusHasPressure(status) : false;
  return (
    <article class="report-provider status-machine" aria-labelledby="status-coordinator">
      <header>
        <h3 id="status-coordinator">Coordinator</h3>
        <span class={`status-chip status-chip--${pressure ? "warn" : "ok"}`}>{pressure ? "Storage running short" : "Running"}</span>
      </header>
      {status ? <CoordinatorMeters status={status} /> : <p class="load-none">{"Waiting for the server's figures…"}</p>}
      <Problems problems={coordinatorProblems(status)} />
      <Facts facts={coordinatorFacts(model)} />
      <Running runs={runs} />
    </article>
  );
}

/** A worker's chip colour: lost stops, draining or taking no new jobs warns. */
function workerTone(worker: WorkerViewModel): "stop" | "warn" | "ok" {
  if (worker.presence === "lost") return "stop";
  return worker.presence === "draining" || worker.drained ? "warn" : "ok";
}

/** What is known of a worker: since when it is connected or lost, its release, machine, containers and jobs. */
function workerFacts(worker: WorkerViewModel, now: string): (readonly [string, ComponentChildren] | null)[] {
  const load = worker.load;
  return [
    [worker.presence === "lost" ? "Lost" : "Connected", <time dateTime={worker.since} data-ago>{formatAge(worker.since, now)}</time>],
    worker.release ? ["Release", worker.release] : null,
    worker.architecture ? ["Architecture", worker.architecture] : null,
    worker.engine !== undefined ? ["Containers", worker.engine ?? "none"] : null,
    worker.slots !== null ? ["Jobs", `${worker.leases} of ${worker.slots}`] : null,
    load ? ["Reported", formatAge(load.at, now)] : null,
  ];
}

function Worker({ worker, runs, now }: { worker: WorkerViewModel; runs: readonly ActiveRunViewModel[]; now: string | undefined }) {
  const load = worker.load;
  const harnesses = Object.entries(worker.harnesses ?? {});
  const state = worker.drained && worker.presence !== "lost" ? "Takes no new jobs" : presenceLabel[worker.presence];
  return (
    <article class={`report-provider status-machine status-machine--${worker.presence}`} aria-labelledby={`status-worker-${worker.id}`}>
      <header>
        <h3 id={`status-worker-${worker.id}`}><a href={workerHref(worker.name)}>{worker.name}</a></h3>
        <span class={`status-chip status-chip--${workerTone(worker)}`}>{state}</span>
      </header>
      {load ? (
        <div class="status-meters">
          <Meter label="CPU" value={formatCpuLoad(load.cpuLoad) ?? "unknown"} share={shareOf(load.cpuLoad, 1)} />
          <Meter label="Memory" value={`${formatBytes(load.memoryUsedBytes)} of ${formatBytes(load.memoryTotalBytes)}`} share={shareOf(load.memoryUsedBytes, load.memoryTotalBytes)} />
          <Meter label="Disk" value={`${formatBytes(load.diskTotalBytes - load.diskFreeBytes)} of ${formatBytes(load.diskTotalBytes)}`} share={shareOf(load.diskTotalBytes - load.diskFreeBytes, load.diskTotalBytes)} />
        </div>
      ) : <p class="load-none">It has not reported its load.</p>}
      <Facts facts={workerFacts(worker, now ?? new Date().toISOString())} />
      {harnesses.length > 0 && <p class="status-versions">{harnesses.map(([type, version]) => <span key={type}><b>{type}</b> {version}</span>)}</p>}
      <Problems problems={worker.problems} />
      <Running runs={runs} />
    </article>
  );
}

const WINDOWS = { fiveHour: "5-hour window", weekly: "Weekly window" } as const;

/** A harness's usage windows that are current: a window whose reset passed says nothing about now and is left out. */
export function currentWindows(harness: HarnessQuotaViewModel, now: number): { key: keyof typeof WINDOWS; label: string; remaining: number; resetsAt: string; reportedAt: string }[] {
  return (Object.keys(WINDOWS) as (keyof typeof WINDOWS)[]).flatMap((key) => {
    const window = harness.windows[key];
    if (!window || Date.parse(window.resetsAt) <= now) return [];
    return [{ key, label: WINDOWS[key], remaining: Math.max(0, Math.min(100, Math.floor(window.remaining))), resetsAt: window.resetsAt, reportedAt: window.reportedAt }];
  });
}

function Agents({ model, now }: { model: DashboardViewModel; now: number }) {
  const workers = model.workers ?? [];
  // The versions the workers have installed, by harness type; the coordinator does not report its own.
  const installed = new Map<string, { version: string; workers: string[] }[]>();
  for (const worker of workers) {
    for (const [type, version] of Object.entries(worker.harnesses ?? {})) {
      const versions = installed.get(type) ?? [];
      const known = versions.find((entry) => entry.version === version);
      if (known) known.workers.push(worker.name);
      else versions.push({ version, workers: [worker.name] });
      installed.set(type, versions);
    }
  }
  const harnesses: { key: string; name: string; type: string | null; usage: HarnessQuotaViewModel | null }[] = model.harnessUsage.map((harness) => ({ key: harness.id, name: harness.name, type: harness.type ?? null, usage: harness }));
  for (const type of installed.keys()) {
    if (!harnesses.some((harness) => harness.type === type || harness.key === type)) harnesses.push({ key: type, name: type, type, usage: null });
  }
  return (
    <HeadedPanel name="status-agents" title="Agents" count={harnesses.length} aside={<p class="status-total">{model.totalUsage}</p>}>
      <div class="report-panel-body">
        {harnesses.length === 0 ? <p class="report-empty">No agent harness reports usage, and no worker has one installed.</p> : (
          <div class="report-providers status-agents">
            {harnesses.map((harness) => {
              const windows = harness.usage ? currentWindows(harness.usage, now) : [];
              const versions = installed.get(harness.type ?? harness.key) ?? [];
              return (
                <article class="report-provider status-agent" key={harness.key} aria-labelledby={`status-agent-${harness.key}`}>
                  <header><h3 id={`status-agent-${harness.key}`}>{harness.name}</h3></header>
                  {windows.length === 0
                    ? <p class="load-none">{harness.usage ? "No current usage report." : "It does not report usage."}</p>
                    : <div class="status-meters">{windows.map((window) => (
                      <div class="status-window" key={window.key}>
                        <Meter label={window.label} value={`${window.remaining}% left`} share={1 - window.remaining / 100} />
                        <span class="status-window-reset">Resets <time dateTime={window.resetsAt} data-until>{window.resetsAt}</time></span>
                      </div>
                    ))}</div>}
                  {versions.length > 0 && (
                    <dl class="report-machine-facts status-facts">
                      {versions.map((entry) => <div key={entry.version}><dt>Version {entry.version}</dt><dd>{entry.workers.join(", ")}</dd></div>)}
                    </dl>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </HeadedPanel>
  );
}

/** How many workers are connected, and how many of their slots are taken; a lost worker's slots and jobs count for nothing. */
function workersLine(workers: readonly WorkerViewModel[]): string {
  const connected = workers.filter(({ presence }) => presence !== "lost");
  const slots = connected.reduce((total, { slots }) => total + (slots ?? 0), 0);
  const taken = connected.reduce((total, { leases }) => total + leases, 0);
  return `${connected.length} of ${workers.length} workers connected, ${taken} of ${slots} slots in use`;
}

/** The Status page: the machines and the agents, from the live model and the server's own figures. */
export function StatusPage({ model }: { model: DashboardViewModel }) {
  const workers = model.workers ?? [];
  const runs = model.activeWork.runs;
  const names = new Set(workers.map(({ name }) => name));
  const now = Date.parse(model.now ?? "") || Date.now();
  return (
    <section class="status-page reports" aria-label="Status">
      <HeadedPanel name="status-machines" title="Machines" count={workers.length + 1} {...(model.workers ? { aside: <p class="status-total" data-workers-line>{workersLine(model.workers)}</p> } : {})}>
        <div class="report-panel-body"><div class="report-providers status-machines">
          <Coordinator model={model} runs={runs.filter((run) => !run.machine || !names.has(run.machine))} />
          {workers.map((worker) => (
            <Worker key={worker.id} worker={worker} runs={runs.filter((run) => run.machine === worker.name)} now={model.now} />
          ))}
        </div></div>
      </HeadedPanel>
      <Agents model={model} now={now} />
    </section>
  );
}
