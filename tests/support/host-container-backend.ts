import { localBackend, startProcess } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";

/**
 * An execution backend for tests of the pipeline around a containerized script step (the base tests of a change): the step
 * runs its script on this host, in its working folder, as the container would. What the container gives a step (its mounts,
 * network and variables) is tested against the fake and the real engines, never here.
 */
export const hostContainerBackend: ExecutionBackend = {
  agent: (job) => localBackend.agent(job),
  async script(job) {
    if (job.confinement !== "container") return localBackend.script(job);
    const env = Object.fromEntries(Object.entries({ ...process.env, ...job.environment }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return { close: async () => undefined, start: (input) => startProcess({ argv: [...job.interpreter, job.script], env }, job.folder, input, true) };
  },
};
