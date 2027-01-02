import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";

export type GroupMemberKind = "question" | "stop";

/** One item of a group: its open question, or its current stop, and what the owner's last answer or retry of the group did for it. */
export interface GroupMember {
  issueId: string;
  kind: GroupMemberKind;
  /** The question id, or the stop id. */
  ref: string;
  lastResult: string | null;
}

/** Open questions and stops the Operator found to share one cause. */
export interface OperatorGroup {
  id: string;
  cause: string;
  createdAt: string;
  members: GroupMember[];
}

/** The grouping was refused as a whole; `issueId` names the first item that is the reason. */
export class GroupRefusal extends Error {
  constructor(readonly issueId: string, message: string) {
    super(message);
    this.name = "GroupRefusal";
  }
}

interface MemberRow { issue_id: string; group_id: string; kind: string; ref: string; last_result: string | null }

const STOPPED = "('blocked', 'error', 'needs-intervention', 'rejected')";

/** The groups of questions and stops; a member whose question or stop is no longer open leaves its group. */
export class OperatorGroups {
  constructor(private readonly database: Database, private readonly openStopId: (issueId: string) => string | null) {}

  /** The question or stop of an item that is open now; a question comes first, since it parks the item. */
  openOf(issueId: string): { kind: GroupMemberKind; ref: string } | null {
    const question = this.database.query("SELECT id FROM questions WHERE issue_id = ? AND status = 'open'").get(issueId) as { id: string } | null;
    if (question) return { kind: "question", ref: question.id };
    const state = this.database.query(`SELECT 1 FROM issues WHERE id = ? AND projected_state IN ${STOPPED}`).get(issueId);
    const stop = state ? this.openStopId(issueId) : null;
    return stop === null ? null : { kind: "stop", ref: stop };
  }

  /**
   * Puts the items into a group: a new one named `cause`, or the existing `groupId`. Nothing is grouped when any item has nothing open or
   * belongs to another group. An item that joins a group whose first notification is announced or pending keeps no notification of its own.
   */
  join(input: { groupId?: string; cause: string; issueIds: readonly string[]; at: string; id: () => string }): { group: OperatorGroup; added: string[] } {
    return this.database.transaction(() => {
      this.prune();
      let groupId = input.groupId;
      if (groupId !== undefined && this.get(groupId) === null) throw new GroupRefusal(groupId, `Group ${groupId} does not exist (or all its members were resolved).`);
      const opens = new Map<string, { kind: GroupMemberKind; ref: string }>();
      for (const issueId of input.issueIds) {
        const open = this.openOf(issueId);
        if (open === null) throw new GroupRefusal(issueId, `Item ${issueId} has no open question or stop; nothing was grouped.`);
        const existing = this.database.query("SELECT group_id FROM operator_group_members WHERE issue_id = ?").get(issueId) as { group_id: string } | null;
        if (existing && existing.group_id !== groupId) throw new GroupRefusal(issueId, `Item ${issueId} is already in another group; nothing was grouped.`);
        opens.set(issueId, open);
      }
      const added: string[] = [];
      for (const [issueId, open] of opens) {
        if (this.database.query("SELECT 1 FROM operator_group_members WHERE issue_id = ?").get(issueId)) continue;
        if (groupId === undefined) {
          groupId = input.id();
          this.database.query("INSERT INTO operator_groups(id, cause, created_at) VALUES (?, ?, ?)").run(groupId, input.cause, input.at);
          eventLog(this.database).append("operator.groupCreated", { groupId }, { issueId });
        } else if (this.hasNotification(groupId)) {
          this.dropNotifications(issueId, open);
        }
        const position = (this.database.query("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM operator_group_members WHERE group_id = ?").get(groupId) as { next: number }).next;
        this.database.query("INSERT INTO operator_group_members(issue_id, group_id, kind, ref, position) VALUES (?, ?, ?, ?, ?)").run(issueId, groupId, open.kind, open.ref, position);
        eventLog(this.database).append("operator.groupMemberAdded", { groupId, kind: open.kind }, { issueId });
        added.push(issueId);
      }
      return { group: this.get(groupId!)!, added };
    })();
  }

  /** The push events an item's question or stop owns. */
  #eventIds(issueId: string, member: { kind: GroupMemberKind; ref: string }): string[] {
    if (member.kind === "question") {
      return (this.database.query("SELECT id FROM push_events WHERE id = ?").all(`question:${member.ref}`) as Array<{ id: string }>).map((row) => row.id);
    }
    // A stop that came from the source's labels has no transition; its notification is bound to no stop.
    return (this.database.query(
      `SELECT e.id FROM push_events e LEFT JOIN push_event_stops s ON s.event_id = e.id
       WHERE e.target = ? AND e.category = 'stopped' AND (s.stop_id = ? OR (s.stop_id IS NULL AND ? LIKE 'source:%'))`,
    ).all(issueId, member.ref, member.ref) as Array<{ id: string }>).map((row) => row.id);
  }

  /** Whether a member of the group has a notification that was announced or waits to be announced (a withheld one does not count). */
  private hasNotification(groupId: string): boolean {
    const members = this.database.query("SELECT issue_id, kind, ref FROM operator_group_members WHERE group_id = ?").all(groupId) as MemberRow[];
    return members.some((member) => this.#eventIds(member.issue_id, { kind: member.kind as GroupMemberKind, ref: member.ref }).some((id) =>
      this.database.query("SELECT 1 FROM push_withheld WHERE event_id = ?").get(id) === null));
  }

  /** Drops the joining item's own notifications that nobody was sent; one already delivered stays. */
  private dropNotifications(issueId: string, member: { kind: GroupMemberKind; ref: string }): void {
    for (const id of this.#eventIds(issueId, member)) {
      if (this.database.query("SELECT 1 FROM push_deliveries WHERE event_id = ?").get(id)) continue;
      this.database.query("DELETE FROM push_withheld WHERE event_id = ?").run(id);
      this.database.query("DELETE FROM push_event_subscriptions WHERE event_id = ?").run(id);
      this.database.query("DELETE FROM push_events WHERE id = ?").run(id);
    }
  }

  /** Removes members whose question or stop is no longer open, and groups left empty. */
  prune(): void {
    this.database.transaction(() => {
      const rows = this.database.query("SELECT issue_id, group_id, kind, ref, last_result FROM operator_group_members").all() as MemberRow[];
      for (const row of rows) {
        const open = this.openOf(row.issue_id);
        if (open === null || open.kind !== row.kind || open.ref !== row.ref) this.database.query("DELETE FROM operator_group_members WHERE issue_id = ?").run(row.issue_id);
      }
      this.database.query("DELETE FROM operator_groups WHERE NOT EXISTS (SELECT 1 FROM operator_group_members m WHERE m.group_id = operator_groups.id)").run();
    })();
  }

  /** Every group with its members in the order they joined; members that are no longer open are gone. */
  list(): OperatorGroup[] {
    this.prune();
    return (this.database.query("SELECT id FROM operator_groups ORDER BY created_at, id").all() as Array<{ id: string }>).map((row) => this.get(row.id)!);
  }

  get(id: string): OperatorGroup | null {
    const group = this.database.query("SELECT id, cause, created_at FROM operator_groups WHERE id = ?").get(id) as { id: string; cause: string; created_at: string } | null;
    if (group === null) return null;
    const members = this.database.query("SELECT issue_id, group_id, kind, ref, last_result FROM operator_group_members WHERE group_id = ? ORDER BY position").all(id) as MemberRow[];
    return {
      id: group.id, cause: group.cause, createdAt: group.created_at,
      members: members.map((row) => ({ issueId: row.issue_id, kind: row.kind as GroupMemberKind, ref: row.ref, lastResult: row.last_result })),
    };
  }

  /** The group an item is in, if its question or stop is still open. */
  groupOf(issueId: string): OperatorGroup | null {
    this.prune();
    const row = this.database.query("SELECT group_id FROM operator_group_members WHERE issue_id = ?").get(issueId) as { group_id: string } | null;
    return row === null ? null : this.get(row.group_id);
  }

  /** What the owner's answer or retry of the group did for one item. */
  setResult(groupId: string, issueId: string, result: string): void {
    this.database.query("UPDATE operator_group_members SET last_result = ? WHERE group_id = ? AND issue_id = ?").run(result.slice(0, 500), groupId, issueId);
  }
}
