// The name of a stage as the board shows it: its configured `name`, else its id as words.

const ACRONYMS = new Set(["api", "ci", "qa", "sre", "ui", "ux"]);

/** A configured id (a stage, a runner, a state) as words: `needs-input` reads "Needs Input", `ci` reads "CI". */
export function displayName(value: string): string {
  return value
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => ACRONYMS.has(part.toLowerCase()) ? part.toUpperCase() : `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

/** The name the board shows for a stage. */
export function stageNameOf(stage: { id: string; name?: string | undefined }): string {
  return stage.name ?? displayName(stage.id);
}

/** The board name of a stage of the repository's pipeline; a stage the pipeline does not list reads as its id in words. */
export function stageName(
  config: {
    pipelines?: Record<string, { stages: readonly { id: string; name?: string | undefined }[] }> | undefined;
    repositories?: Record<string, { pipeline?: string | undefined }> | undefined;
  },
  repositoryId: string,
  stageId: string,
): string {
  const stages = config.pipelines?.[config.repositories?.[repositoryId]?.pipeline ?? ""]?.stages ?? [];
  const stage = stages.find((candidate) => candidate.id === stageId);
  return stage ? stageNameOf(stage) : displayName(stageId);
}
