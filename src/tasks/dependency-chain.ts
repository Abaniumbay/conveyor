// Dependency chains: the shared finder behind the long-chain warning and item.get's dependencyChain.

import type { ConversationStore } from "../db/ports";
import { conveyorMessage } from "./agent-support";

export const DEFAULT_CHAIN_LIMIT = 3;

/** The configured chain limit; a hand-built config without settings gets the default. */
export function chainLimit(config: { settings?: { dependencyChainWarning?: number } }): number {
  return config.settings?.dependencyChainWarning ?? DEFAULT_CHAIN_LIMIT;
}

/**
 * The longest simple path that starts at `start` and follows `next`. Each node is on the path at most once,
 * so cyclic edges are ignored rather than followed forever.
 */
function longestFrom<T>(start: T, next: (node: T) => readonly T[]): T[] {
  const memo = new Map<T, T[]>();
  const onPath = new Set<T>();
  const visit = (node: T): T[] => {
    const known = memo.get(node);
    if (known) return known;
    onPath.add(node);
    let best: T[] = [];
    for (const candidate of next(node)) {
      if (onPath.has(candidate)) continue;
      const path = visit(candidate);
      if (path.includes(node)) continue;
      if (path.length > best.length) best = path;
    }
    onPath.delete(node);
    const result = [node, ...best];
    memo.set(node, result);
    return result;
  };
  return visit(start);
}

/** The longest chain among `nodes`, blocker first, counting only dependencies between those nodes. */
export function longestChain(nodes: readonly string[], blockersOf: (node: string) => readonly string[]): string[] {
  const members = new Set(nodes);
  const within = (node: string) => blockersOf(node).filter((blocker) => members.has(blocker));
  let best: string[] = [];
  for (const node of nodes) {
    const path = longestFrom(node, within);
    if (path.length > best.length) best = path;
  }
  return best.reverse();
}

/** The longest chain through `node` over every blocker and dependent, blocker first. */
export function longestChainThrough(
  node: string,
  blockersOf: (node: string) => readonly string[],
  dependentsOf: (node: string) => readonly string[],
): string[] {
  const before = longestFrom(node, blockersOf).reverse();
  const seen = new Set(before);
  const after = longestFrom(node, dependentsOf).slice(1).filter((candidate) => !seen.has(candidate));
  return [...before, ...after];
}

/**
 * Posts one warning when `chain` is longer than the limit. A warning only: it never throws and never blocks.
 * The text names the chain, so the same chain is not warned about twice.
 */
export function warnOnLongChain(
  store: Pick<ConversationStore, "appendConversationMessage" | "listConversationMessages">,
  issueId: string,
  stageId: string,
  chain: readonly string[],
  limit: number,
): void {
  if (chain.length <= limit) return;
  try {
    const message = `These ${chain.length} children form a dependency chain, longer than the limit of ${limit}: ${chain.join(" → ")}. Each waits for the one before it to merge. Would a foundation item or a stable interface let the children start together?`;
    const posted = store.listConversationMessages(issueId, 100).some((existing) => existing.actorType === "conveyor" && existing.message === message);
    if (!posted) conveyorMessage(store, issueId, stageId, null, message);
  } catch {
    // The warning is advisory; failing to post it must not fail the task.
  }
}
