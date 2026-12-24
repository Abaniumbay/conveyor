import { DEFAULT_REVIEW_PRIORITY_POLICY, type ReviewPriorityPolicy } from "../engine/finding-types";

/** Which review finding priorities block, by round: `settings.reviewPriorities`, or the default policy when a configuration has none. */
export function reviewPolicyOf(config: { settings?: { reviewPriorities?: { earlyRounds: number; blockEarly: readonly ReviewPriorityPolicy["early"][number][]; blockLater: readonly ReviewPriorityPolicy["later"][number][] } } }): ReviewPriorityPolicy {
  const configured = config.settings?.reviewPriorities;
  return configured
    ? { earlyRounds: configured.earlyRounds, early: configured.blockEarly, later: configured.blockLater }
    : DEFAULT_REVIEW_PRIORITY_POLICY;
}
