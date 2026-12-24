/** The fixed classification taxonomy for durable review findings. */
export const FINDING_TYPES = [
  "criterion-not-met",
  "test-missing-case",
  "test-not-real",
  "test-not-discriminating",
  "test-not-run",
  "bug",
  "concurrency",
  "security",
  "error-handling",
  "performance",
  "design",
  "docs",
  "style",
  "general",
] as const;

export type FindingType = (typeof FINDING_TYPES)[number];

export const DEFAULT_FINDING_TYPE: FindingType = "general";

export function isFindingType(value: string): value is FindingType {
  return FINDING_TYPES.some((type) => type === value);
}

/** How much a review finding matters: P1 always blocks, P2 blocks in the early rounds by default, P3 never. */
export const FINDING_PRIORITIES = ["P1", "P2", "P3"] as const;

export type FindingPriority = (typeof FINDING_PRIORITIES)[number];

export function isFindingPriority(value: unknown): value is FindingPriority {
  return typeof value === "string" && FINDING_PRIORITIES.some((priority) => priority === value);
}

/** Which priorities block the review, by review round (the `settings.reviewPriorities` block). */
export interface ReviewPriorityPolicy {
  /** Rounds 1..earlyRounds use `early`; later rounds use `later`. */
  earlyRounds: number;
  early: readonly FindingPriority[];
  later: readonly FindingPriority[];
}

export const DEFAULT_REVIEW_PRIORITY_POLICY: ReviewPriorityPolicy = { earlyRounds: 3, early: ["P1", "P2"], later: ["P1"] };

/**
 * Whether an open finding blocks the review in `round`. P1 and a finding without a priority (stored
 * before priorities existed, imported from a person or a bot, or recorded outside review) always block.
 */
export function findingBlocks(priority: FindingPriority | null | undefined, round: number, policy: ReviewPriorityPolicy): boolean {
  if (!priority || priority === "P1") return true;
  return (round <= policy.earlyRounds ? policy.early : policy.later).includes(priority);
}
