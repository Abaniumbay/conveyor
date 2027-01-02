// Every action a person or the CLI can take, declared once. The dashboard and the control socket
// send commands; nothing outside the command bus calls a service mutation for them.

import { z } from "zod";

import { STOP_CAUSES } from "../core/stop-cause";
import { FINDING_TYPES } from "../engine/finding-types";
import { WORKER_NAME } from "../worker/protocol";

export type CommandRole = "user" | "superuser";

interface Definition<I extends z.ZodType> {
  role: CommandRole;
  description: string;
  input: I;
}

const define = <I extends z.ZodType>(role: CommandRole, description: string, input: I): Definition<I> => ({ role, description, input });

const id = z.string().min(1).max(1_000);
const text = (max: number) => z.string().max(max);
const passwordHash = z.string().min(1).max(1_000);
const preferences = z.object({ questions: z.boolean(), stopped: z.boolean(), done: z.boolean() }).strict();

export const COMMANDS = {
  // Items
  "item.retry": define("superuser", "Retry an item's stopped stage, with an optional note for the agent.", z.object({ issueId: id, note: text(4_000) }).strict()),
  "item.choose": define("superuser", "Choose one of the options of an item's current stop (retry now, retry later, return to an earlier stage or pause), with an optional note for the agent.", z.object({ issueId: id, optionId: id, note: text(4_000) }).strict()),
  "item.answer": define("superuser", "Answer an item's stop in your own words: its stopped stage is retried with the text as the agent's note.", z.object({ issueId: id, text: z.string().trim().min(1).max(4_000) }).strict()),
  "item.resumeRollup": define("superuser", "Resume a stopped roll-up parent waiting for its children without starting a parent stage run.", z.object({ issueId: id }).strict()),
  "stop.correctCause": define("superuser", "Correct the recorded cause of one of an item's stops to one of the fixed causes; Reports count the stop under the new cause.", z.object({ issueId: id, stopId: id, cause: z.enum(STOP_CAUSES) }).strict()),
  "item.pause": define("superuser", "Pause an item by adding the conveyor:paused label; its running agent is stopped.", z.object({ issueId: id }).strict()),
  "item.resume": define("superuser", "Resume a paused item by removing the conveyor:paused label.", z.object({ issueId: id }).strict()),
  "item.promote": define("superuser", "Promote an unfinished enrolled leaf item so that it goes first wherever items wait for a slot, behind the items promoted before it; promoting a promoted item changes nothing.", z.object({ issueId: id }).strict()),
  "item.unpromote": define("superuser", "End an item's promotion so that it competes by its place in the queue again; an item that is not promoted stays as it is.", z.object({ issueId: id }).strict()),
  "item.postMessage": define("user", "Post a message to an item's conversation.", z.object({ issueId: id, message: z.string().trim().min(1).max(4_000) }).strict()),

  // Questions, gates and review
  "question.answer": define("superuser", "Answer an open question.", z.object({ questionId: id, answer: z.string().min(1).max(4_000) }).strict()),
  "group.answer": define("superuser", "Answer every open question of an Operator group with one answer; a question the answer does not fit stays open.", z.object({ groupId: id, answer: z.string().min(1).max(4_000) }).strict()),
  "group.retry": define("superuser", "Retry every stop of an Operator group once, with an optional note for the agents.", z.object({ groupId: id, note: text(4_000) }).strict()),
  "gate.approve": define("superuser", "Approve the configured entry or exit gate, or board approval, the item is waiting on. A gate that waits on a change head (protected paths) accepts the head the approval was given for and refuses it when the gate waits on another.", z.object({ issueId: id, stageId: id, gateId: id.nullable(), headSha: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }).strict()),
  "gate.setItemApproval": define("superuser", "Require or remove a final board approval for one item stage.", z.object({ issueId: id, stageId: id, required: z.boolean() }).strict()),
  "finding.dismiss": define("superuser", "Dismiss an open review finding with a reason.", z.object({ issueId: id, findingId: id, reason: z.string().trim().min(1).max(2_000) }).strict()),
  "finding.reclassify": define("superuser", "Change the type of a stored review finding; the same type again changes nothing.", z.object({ issueId: id, findingId: id, type: z.enum(FINDING_TYPES) }).strict()),

  // Backlog
  "backlog.reorder": define("superuser", "Move a queued item one place up or down.", z.object({ issueId: id, direction: z.enum(["up", "down"]) }).strict()),
  "backlog.move": define("superuser", "Move a queued item before another one, or last.", z.object({ issueId: id, beforeIssueId: id.nullable() }).strict()),

  // Operator
  "decision.change": define("superuser", "Give another option to a question the Operator answered for the owner; the item goes back to the stage that asked and continues with it. Refused once the item is merged.", z.object({ decisionId: z.number().int().positive(), answer: z.string().min(1).max(4_000) }).strict()),
  "decision.withdraw": define("superuser", "Withdraw an approval the Operator gave for the owner; the item goes back to the stage of that gate and the gate waits for a person. Refused once the item is merged.", z.object({ decisionId: z.number().int().positive() }).strict()),
  "steering.start": define("superuser", "Start an operator (steering) run with a prompt.", z.object({ prompt: z.string().max(12_000) }).strict()),

  // Accounts and profile
  "account.create": define("superuser", "Create a dashboard account.", z.object({ username: z.string().min(1).max(64), passwordHash }).strict()),
  "account.setPassword": define("user", "Set an account's password; a user may set only their own.", z.object({ accountId: id, passwordHash }).strict()),
  "account.delete": define("superuser", "Delete a dashboard account that is not a superuser.", z.object({ accountId: id }).strict()),
  "account.setAvatar": define("user", "Choose your avatar.", z.object({ accountId: id, avatar: z.string().min(1).max(64) }).strict()),
  "notifications.updateSettings": define("user", "Choose which push notifications you receive.", z.object({ accountId: id, preferences }).strict()),
  "notifications.subscribe": define("user", "Register a browser for push notifications.", z.object({
    accountId: id, endpoint: z.url().max(2_000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(200) }).strict(),
  }).strict()),
  "notifications.unsubscribe": define("user", "Remove a browser's push subscription.", z.object({ accountId: id, endpoint: z.string().max(2_000) }).strict()),

  // Repositories
  "repository.sync": define("superuser", "Read one repository afresh now: every issue, provenance, permissions, relationships, pull request heads and CI.", z.object({ repositoryId: id }).strict()),
  "repository.pause": define("superuser", "Pause a repository without changing its configured pipeline or enrolled items.", z.object({ repositoryId: id, reason: text(500) }).strict()),
  "repository.resume": define("superuser", "Resume a paused repository from its retained state.", z.object({ repositoryId: id }).strict()),

  // Workers
  "worker.enroll": define("superuser", "Create a single-use token with which another machine joins as a worker; only its hash is sent.", z.object({
    name: z.string().regex(WORKER_NAME, "a worker's name is 1-63 lowercase letters, digits and dashes"), tokenHash: z.string().regex(/^[0-9a-f]{64}$/), ttlMs: z.number().int().positive().max(7 * 24 * 60 * 60_000),
  }).strict()),
  "worker.drain": define("superuser", "Let a worker finish its jobs and take no new ones, until it is resumed.", z.object({ name: z.string().min(1).max(100) }).strict()),
  "worker.resume": define("superuser", "Let a drained worker take jobs again.", z.object({ name: z.string().min(1).max(100) }).strict()),
  "worker.revoke": define("superuser", "Revoke a worker; its connection ends at once and it can never connect again.", z.object({ name: z.string().min(1).max(100) }).strict()),

  // Service
  "admission.drain": define("superuser", "Stop admitting new work; running work continues.", z.object({ reason: text(500) }).strict()),
  "admission.resume": define("superuser", "Admit new work again.", z.object({}).strict()),
  "service.restart": define("superuser", "Restart a supervised Conveyor; `force` interrupts running work.", z.object({ force: z.boolean() }).strict()),
  "service.cleanup": define("superuser", "Apply retention now, or report what it would remove.", z.object({
    dryRun: z.boolean(), runHistoryMs: z.number().int().positive().nullable(), artifactsMs: z.number().int().positive().nullable(),
  }).strict()),
  "release.schedule": define("superuser", "Schedule an upgrade or rollback once running work drains.", z.object({
    kind: z.enum(["upgrade", "rollback"]), prefix: z.string().min(1).max(1_000), version: z.string().max(100).optional(),
    drainTimeoutMs: z.number().int().positive(), restoreBackup: z.boolean(),
  }).strict()),
  "release.cancel": define("superuser", "Cancel a scheduled upgrade or rollback.", z.object({}).strict()),
} as const satisfies Record<string, Definition<z.ZodType>>;

export type CommandName = keyof typeof COMMANDS;
export type CommandInput<N extends CommandName> = z.infer<(typeof COMMANDS)[N]["input"]>;

export function isCommandName(value: string): value is CommandName {
  return Object.hasOwn(COMMANDS, value);
}
