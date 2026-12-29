/** The states of an item that stopped and waits for a person. */
export const STOPPED_ISSUE_STATES: ReadonlySet<string> = new Set(["blocked", "error", "needs-input", "needs-intervention", "rejected"]);

export interface LabelConfiguration {
  enrollment: string;
  stageTemplate: string;
  states: Record<string, string>;
  metadata: {
    closable: string;
    noSplit: string;
    paused: string;
    orderTemplate: string;
  };
  /** Each stage's approval label; a stage missing here has the default label of its id. */
  approvals?: Readonly<Record<string, string>>;
  /** The workflow label of every configured stage: such a label is never an approval label, even of the approval form. */
  stageLabels?: readonly string[];
}

/** What an item shows for an approval label that names no configured stage. */
export function unknownApprovalWarning(label: string): string {
  return `unknown approval label ${label}: it names no configured stage`;
}

const APPROVAL_SUFFIX = ":approval-required";

/** The label that requires a person's approval at `stageId`. */
export function approvalLabelOf(labels: Pick<LabelConfiguration, "enrollment" | "approvals">, stageId: string): string {
  return labels.approvals?.[stageId] ?? `${labels.enrollment}:${stageId}${APPROVAL_SUFFIX}`;
}

/** The stages among `stages` whose approval label is in `sourceLabels`, in `stages` order. */
export function approvalRequiredStages(
  labels: Pick<LabelConfiguration, "enrollment" | "approvals">,
  stages: readonly string[],
  sourceLabels: readonly string[],
): string[] {
  return stages.filter((stage) => sourceLabels.includes(approvalLabelOf(labels, stage)));
}

/** Labels of the approval form `<enrollment>:<x>:approval-required` whose `<x>` is no stage of the pipeline and that are no stage's alias. */
export function unknownApprovalLabels(
  labels: Pick<LabelConfiguration, "enrollment" | "approvals" | "stageTemplate">,
  stages: readonly string[],
  sourceLabels: readonly string[],
): string[] {
  const prefix = `${labels.enrollment}:`;
  // Only a workflow label of this pipeline's stages is no approval label: another pipeline's stage cannot select a stage here.
  const known = new Set([...stages.map((stage) => labels.stageTemplate.replace("{stage}", stage)), ...stages.map((stage) => approvalLabelOf(labels, stage)), ...Object.values(labels.approvals ?? {})]);
  return sourceLabels.filter((label) =>
    label.startsWith(prefix) && label.endsWith(APPROVAL_SUFFIX) && label.length > prefix.length + APPROVAL_SUFFIX.length && !known.has(label));
}

/** The approval labels among an item's labels: each stage's own, and any of the approval form. */
export function approvalLabelsAmong(labels: Pick<LabelConfiguration, "enrollment" | "approvals" | "stageLabels">, itemLabels: readonly string[]): string[] {
  const prefix = `${labels.enrollment}:`;
  const own = new Set(Object.values(labels.approvals ?? {}));
  const workflow = new Set(labels.stageLabels ?? []);
  // The item's own workflow label is the one stage label it carries; with several, the others are approval labels of another pipeline's stage.
  const stageLabelsOnItem = itemLabels.filter((label) => workflow.has(label));
  const ownWorkflow = stageLabelsOnItem.length === 1 ? stageLabelsOnItem[0] : undefined;
  return itemLabels.filter((label) => own.has(label) || (label !== ownWorkflow && label.startsWith(prefix) && label.endsWith(APPROVAL_SUFFIX)));
}

/** Labels a Conveyor label write leaves as they are on the source, whatever the write requests: the ones a person owns besides the workflow. */
export function preservedLabels(labels: Pick<LabelConfiguration, "enrollment" | "metadata" | "approvals" | "stageLabels">, itemLabels: readonly string[] = []): string[] {
  return [...new Set([
    labels.metadata.noSplit, labels.metadata.paused,
    ...Object.values(labels.approvals ?? {}),
    ...approvalLabelsAmong(labels, itemLabels),
  ])];
}
export type IssueMode =
  | "left"
  | "paused"
  | "closed"
  | "stopped"
  | "inconsistent"
  | "active";

export interface EvaluatedIssueState {
  mode: IssueMode;
  visible: boolean;
  eligible: boolean;
  stage: string | null;
  state: string | null;
  warnings: string[];
}

export interface IssueStateInput {
  sourceState: "open" | "closed" | string;
  sourceLabels: readonly string[];
  labels: LabelConfiguration;
  stages: readonly string[];
  expectedPostMergeClosure: boolean;
}

function templatePattern(template: string, token: string): RegExp {
  const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(`\\{${token}\\}`, "(.+)")}$`);
}

/** Control-form labels that name no stage, state or metadata of the configuration; an approval label of no stage is no such label. */
function unknownStageLabelsOf(input: IssueStateInput, relevantLabels: readonly string[], stageLabels: ReadonlyMap<string, string>): string[] {
  const knownControlLabels = new Set([
    ...input.stages.map((stage) => approvalLabelOf(input.labels, stage)),
    ...Object.values(input.labels.approvals ?? {}),
    input.labels.enrollment,
    ...stageLabels.keys(),
    ...Object.values(input.labels.states),
    input.labels.metadata.closable,
    input.labels.metadata.noSplit,
    input.labels.metadata.paused,
  ]);
  const orderPattern = templatePattern(input.labels.metadata.orderTemplate, "number");
  const stagePattern = templatePattern(input.labels.stageTemplate, "stage");
  const unknownApproval = unknownApprovalLabels(input.labels, input.stages, input.sourceLabels);
  return relevantLabels.filter(
    (label) => !knownControlLabels.has(label) && !unknownApproval.includes(label) && !orderPattern.test(label) && stagePattern.test(label),
  );
}

export function evaluateIssueState(input: IssueStateInput): EvaluatedIssueState {
  const sourceLabels = new Set(input.sourceLabels);
  const relevantLabels = input.sourceLabels.filter(
    (label) =>
      (label === input.labels.enrollment ||
        label.startsWith(`${input.labels.enrollment}:`)) &&
      label !== input.labels.metadata.noSplit,
  );

  if (relevantLabels.length === 0) {
    return {
      mode: "left",
      visible: false,
      eligible: false,
      stage: null,
      state: null,
      warnings: [],
    };
  }

  const stageLabels = new Map(
    input.stages.map((stage) => [
      input.labels.stageTemplate.replace("{stage}", stage),
      stage,
    ]),
  );
  const selectedStages = input.sourceLabels.flatMap((label) => {
    const stage = stageLabels.get(label);
    return stage ? [stage] : [];
  });
  const selectedStates = Object.entries(input.labels.states).flatMap(
    ([state, label]) => (sourceLabels.has(label) ? [state] : []),
  );
  const warnings: string[] = [];

  if (selectedStages.length > 1) {
    warnings.push(`multiple stage labels are present: ${selectedStages.join(", ")}`);
  }
  if (selectedStates.length > 1) {
    warnings.push(`multiple exclusive state labels are present: ${selectedStates.join(", ")}`);
  }

  const unknownStageLabels = unknownStageLabelsOf(input, relevantLabels, stageLabels);
  // An approval label of no configured stage only warns: it never makes the item inconsistent.
  const approvalWarnings = unknownApprovalLabels(input.labels, input.stages, input.sourceLabels).map(unknownApprovalWarning);
  if (unknownStageLabels.length > 0) {
    warnings.push(`unknown stage label(s): ${unknownStageLabels.join(", ")}`);
  }

  const stage = selectedStages[0] ?? null;
  const state = selectedStates[0] ?? null;
  const hasBaseLabel = sourceLabels.has(input.labels.enrollment);

  // Without the base label the item has left Conveyor.
  if (!hasBaseLabel) {
    return { mode: "left", visible: false, eligible: false, stage: null, state: null, warnings: [] };
  }

  if (sourceLabels.has(input.labels.metadata.paused)) {
    return { mode: "paused", visible: true, eligible: false, stage, state, warnings: [...warnings, ...approvalWarnings] };
  }

  if (warnings.length > 0) {
    return {
      mode: "inconsistent",
      visible: true,
      eligible: false,
      stage,
      state,
      warnings,
    };
  }

  if (input.sourceState === "closed" && !input.expectedPostMergeClosure) {
    return {
      mode: "closed",
      visible: true,
      eligible: false,
      stage,
      state,
      warnings: ["issue was closed before a correlated Conveyor PR merge"],
    };
  }

  if (state) {
    return {
      mode: "stopped",
      visible: true,
      eligible: false,
      stage,
      state,
      warnings: [...warnings, ...approvalWarnings],
    };
  }

  return {
    mode: "active",
    visible: true,
    eligible: true,
    stage: stage ?? input.stages[0] ?? null,
    state: null,
    warnings: approvalWarnings,
  };
}
