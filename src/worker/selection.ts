// Which worker runs a job. Every rule is a filter with its own reason, so a job that no worker fits says what is missing.

import type { WorkerFacts } from "./protocol";

/** What the operator allows on one worker. */
export interface MachineSettings {
  /** Also the public repositories, and those whose visibility is not known. */
  publicRepositories: boolean;
  /** At most as many jobs at once as the worker itself offers. */
  slots?: number | undefined;
  /** What one job may ask for: bytes and CPUs. */
  memory?: number | undefined;
  cpus?: number | undefined;
}

/** What a job asks of the machine it runs on. */
export interface WorkerNeeds {
  repository: { id: string; visibility: "public" | "private" | "unknown" };
  architecture?: WorkerFacts["architecture"] | undefined;
  memory?: number | undefined;
  cpus?: number | undefined;
  /** The type of the harness an agent run starts. */
  harness?: string | undefined;
  /** The image the job runs in. */
  image?: string | undefined;
  /** Commands that the worker or the image must have. */
  commands?: { image: string; names: readonly string[] } | undefined;
}

/** A connected worker, as the choice sees it. */
export interface Candidate {
  id: string;
  facts: WorkerFacts;
  /** Absent: the configuration does not name this worker, so it has no operator limits and takes no public repository. */
  machine: MachineSettings | undefined;
  jobs: number;
  /** What the jobs it runs asked for: memory in bytes and CPUs. A job that asked for nothing holds nothing. */
  held: { memory: number; cpus: number };
  /** It finishes its jobs and takes no new ones. */
  draining: boolean;
  /** It ran a job of the repository before, so it has the code and the caches. */
  knowsRepository: boolean;
  /** The commands neither it nor this image had. */
  lacks: (image: string) => ReadonlySet<string> | undefined;
  /** Whether a pull of the image failed here because it has no build for this architecture. */
  unbuilt: (image: string) => boolean;
}

const PLATFORM = { arm64: "linux/arm64", x64: "linux/amd64" } as const;
const mebibytes = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MiB`;

export const slotsOf = ({ facts, machine }: Pick<Candidate, "facts" | "machine">): number => Math.min(facts.slots, machine?.slots ?? facts.slots);

/** The workers that may run the job now, the best one first, or why there is none. */
export function selectWorkers(candidates: readonly Candidate[], needs: WorkerNeeds): { workers: Candidate[] } | { reason: string } {
  const { repository, architecture, memory, cpus, harness, image, commands } = needs;
  const lacked = commands?.names.filter((name) => candidates.some((candidate) => candidate.lacks(commands.image)?.has(name))) ?? [];
  const rules: [reason: string, fits: (candidate: Candidate) => boolean][] = [
    ["no worker is connected", () => true],
    [
      repository.visibility === "public"
        ? `no worker for the public repository ${repository.id}: set publicRepositories on a worker that may run it`
        : `no worker for the repository ${repository.id}, whose visibility is not known yet: only a worker with publicRepositories may run it`,
      ({ machine }) => repository.visibility === "private" || (machine?.publicRepositories ?? false),
    ],
    ["no worker has Podman", ({ facts }) => facts.engine?.name === "podman"],
    [`no worker for ${architecture ? PLATFORM[architecture] : "this platform"}`, ({ facts }) => !architecture || facts.architecture === architecture],
    [`no worker has a build of the image ${image} for its architecture`, ({ unbuilt }) => image === undefined || !unbuilt(image)],
    [
      `no worker gives a job ${mebibytes(memory ?? 0)} of memory`,
      // A worker that does not say how much it has cannot promise any; what it offers is free only beyond what its running jobs asked for.
      ({ facts, machine, held }) => memory === undefined || (facts.memory !== undefined && memory <= Math.min(facts.memory, machine?.memory ?? Infinity) - held.memory),
    ],
    [`no worker gives a job ${cpus} CPUs`, ({ facts, machine, held }) => cpus === undefined || (facts.cpus !== undefined && cpus <= Math.min(facts.cpus, machine?.cpus ?? Infinity) - held.cpus)],
    [`no worker has the harness ${harness}`, ({ facts }) => harness === undefined || facts.harnesses[harness] !== undefined],
    [
      `no worker has the command${lacked.length > 1 ? "s" : ""} ${lacked.join(", ")}, and neither has the image ${commands?.image}`,
      ({ lacks }) => !commands?.names.some((name) => lacks(commands.image)?.has(name)),
    ],
    ["every worker that fits is draining", ({ draining }) => !draining],
    ["every worker that fits is busy", (candidate) => candidate.jobs < slotsOf(candidate)],
  ];
  let workers = [...candidates];
  for (const [reason, fits] of rules) {
    workers = workers.filter(fits);
    if (workers.length === 0) return { reason };
  }
  // Most free slots first; only between equally free workers does the one that has the repository's code come first.
  const free = (candidate: Candidate) => slotsOf(candidate) - candidate.jobs;
  return { workers: workers.sort((left, right) => free(right) - free(left) || Number(right.knowsRepository) - Number(left.knowsRepository)) };
}
