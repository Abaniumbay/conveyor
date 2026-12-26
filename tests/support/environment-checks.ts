/** The part of a stubbed store that script and agent steps read for their environment: no open problems and no checks. */
export const NO_ENVIRONMENT = {
  environmentChecks: () => ({ openProblems: () => [], checkedWorkers: () => [], wait: () => undefined }),
};
