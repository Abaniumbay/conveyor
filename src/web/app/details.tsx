// The details dialog's live tabs: the item's description, the shared conversation, the stage journey and the technical logs.
// Each loads from its JSON endpoint when it is first shown, and reloads only when the item changed.

import { useEffect, useRef, useState } from "preact/hooks";

import { renderSafeMarkdown } from "../markdown";
import { FINDING_TYPES } from "../../engine/finding-types";
import type { FindingViewModel, IssueActivityViewModel, IssueGateEvaluationViewModel, IssueConversationViewModel, IssueDescriptionViewModel, IssueJourneyTransitionViewModel, IssueJourneyViewModel, IssueRunEventViewModel, IssueRunViewModel } from "../types";
import { stageRounds, stageTimes, type RoundCause } from "../stage-time";
import { ESTIMATE_INCOMPLETE, ESTIMATE_NOTE, PRICE_UNKNOWN } from "../format";
import { formatClock, formatDateTime, formatElapsed } from "./format";

type Load<T> = { status: "idle" | "loading" | "ready" | "failed"; data: T | null };

/** Fetches `url` as JSON while `active`, and again whenever `revision` changes. */
function useJson<T>(url: string, active: boolean, revision: unknown): Load<T> {
  const [state, setState] = useState<Load<T>>({ status: "idle", data: null });
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setState((previous) => ({ status: previous.data ? "ready" : "loading", data: previous.data }));
    fetch(url, { headers: { accept: "application/json" }, cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`request failed with ${response.status}`);
        setState({ status: "ready", data: await response.json() as T });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState((previous) => ({ status: "failed", data: previous.data }));
      });
    return () => controller.abort();
  }, [url, active, JSON.stringify(revision)]);
  return state;
}

function Time({ value }: { value: string | null | undefined }) {
  return <time dateTime={value ?? ""}>{formatDateTime(value)}</time>;
}

const humanize = (value: string | null | undefined): string => String(value ?? "")
  .split(/[-_]/)
  .filter(Boolean)
  .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
  .join(" ");

function actorInitials(name: string, type: string): string {
  if (type === "conveyor") return "C";
  const words = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  return words.map((word) => word.charAt(0).toUpperCase()).join("") || "A";
}

function actorTone(name: string): number {
  let hash = 0;
  for (const character of name) hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0;
  return Math.abs(hash) % 6 + 1;
}

function Avatar({ name, type, avatar }: { name: string; type: string; avatar: string | null | undefined }) {
  if (typeof avatar === "string" && avatar.length <= 8) return <span class="agent-avatar" aria-hidden="true">{avatar}</span>;
  return <span class={`agent-avatar agent-avatar--${actorTone(name)}`} aria-hidden="true">{actorInitials(name, type)}</span>;
}

/** What the item is, as its author wrote it; Conveyor's delivery blocks are on the Delivery tab. */
export function DescriptionPanel({ issueId, active, revision }: { issueId: string; active: boolean; revision: unknown }) {
  const { status, data } = useJson<IssueDescriptionViewModel>(`/api/issues/${encodeURIComponent(issueId)}/description`, active, revision);
  if (!data) {
    return <p class={`item-description-status${status === "loading" ? " status--loading" : ""}`} data-description-status>
      {status === "failed" ? "The description is temporarily unavailable." : "Loading the description…"}
    </p>;
  }
  if (data.description.length === 0) return <p class="item-description-status" data-description-status>The issue has no description.</p>;
  return <div class="markdown item-description-text" data-description dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(data.description) }} />;
}

export function ConversationPanel({ issueId, active, revision, stages = [] }: { issueId: string; active: boolean; revision: number | null; stages?: readonly JourneyStage[] }) {
  const stageNames = new Map(stages.map((stage) => [stage.id, stage.name]));
  const { status, data } = useJson<IssueConversationViewModel>(`/api/issues/${encodeURIComponent(issueId)}/conversation`, active, revision);
  const list = useRef<HTMLOListElement>(null);
  const messages = data?.messages ?? [];
  // The thread opens at its newest message and follows new ones; a reader who scrolled back is left where they are.
  const following = useRef(true);
  useEffect(() => {
    const element = list.current;
    if (active && element && following.current) element.scrollTop = element.scrollHeight;
  }, [messages.length, active]);
  const onScroll = () => {
    const element = list.current;
    if (element) following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 160;
  };
  const summary = status === "failed" && !data
    ? "Conversation is temporarily unavailable. Retrying…"
    : !data
    ? "Loading shared conversation…"
    : messages.length === 0
    ? "No shared messages yet."
    : `${messages.length} shared message${messages.length === 1 ? "" : "s"}.`;
  return <>
    <p class={`conversation-status${status === "loading" ? " status--loading" : ""}`} data-conversation-status>{summary}</p>
    <ol class="conversation-messages" data-conversation-messages ref={list} onScroll={onScroll}>
      {messages.map((message) => {
        const name = message.actorName || (message.actorType === "user" ? "User" : "Agent");
        const stage = message.stageId ? stageNames.get(message.stageId) ?? humanize(message.stageId) : null;
        if (message.actorType === "conveyor") {
          return (
            <li key={message.id} class="conversation-message conversation-message--conveyor">
              <span class="conversation-note"><strong>Conveyor</strong> <span class="markdown conversation-note-text" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(message.message) }} /></span>
              <small>{stage ? `${stage} · ` : ""}<Time value={message.createdAt} /></small>
            </li>
          );
        }
        return (
          <li key={message.id} class={`conversation-message conversation-message--${message.actorType.replace(/[^a-z0-9_-]/gi, "")}`}>
            <Avatar name={name} type={message.actorType} avatar={message.actorAvatar} />
            <div class="conversation-bubble">
              <header class="conversation-actor">
                <strong>{name}</strong>
                {message.actorTitle && <span class="conversation-role">{message.actorTitle}</span>}
                {stage && <span class="conversation-stage">{stage}</span>}
              </header>
              <div class="markdown" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(message.message) }} />
              <small class="conversation-time"><Time value={message.createdAt} /></small>
            </div>
          </li>
        );
      })}
    </ol>
  </>;
}

function transitionTitle(kind: string, fromStage: string | null, toStage: string | null): string {
  const from = fromStage ? humanize(fromStage) : null;
  const to = toStage ? humanize(toStage) : null;
  if (kind === "onboarded") return `Entered ${to ?? "Conveyor"}`;
  if (kind === "correction") return `${from ?? "Stage"} returned to ${to ?? "previous stage"}`;
  if (kind === "stopped") return `${from ?? to ?? "Stage"} stopped`;
  if (kind === "resumed" || kind === "restarted") return `${to ?? from ?? "Stage"} ${kind}`;
  if (from && to && from !== to) return `${from} advanced to ${to}`;
  return `${to ?? from ?? "Stage"} completed`;
}

function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value, location.origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** One stored finding with its type; a superuser also gets the control that changes the type. */
function FindingRow({ issueId, finding, csrfToken, canReclassify, onDismissed }: { issueId: string; finding: FindingViewModel; csrfToken: string; canReclassify: boolean; onDismissed: () => void }) {
  const [reason, setReason] = useState("");
  const [dismissStatus, setDismissStatus] = useState<"idle" | "saving" | "failed">("idle");
  const [type, setType] = useState(finding.type);
  const [choice, setChoice] = useState(finding.type);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  useEffect(() => { setType(finding.type); setChoice(finding.type); }, [finding.type]);
  const url = safeExternalUrl(finding.url);
  const save = async (event: Event) => {
    event.preventDefault();
    setStatus("saving");
    try {
      const response = await fetch(`/api/issues/${encodeURIComponent(issueId)}/findings/${encodeURIComponent(finding.id)}/type`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ type: choice }),
      });
      if (!response.ok) throw new Error(`request failed with ${response.status}`);
      setType(choice);
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  };
  const dismiss = async (event: Event) => {
    event.preventDefault();
    const trimmed = reason.trim();
    if (trimmed.length === 0 || reason.length > 2000) return;
    setDismissStatus("saving");
    try {
      const response = await fetch(`/api/issues/${encodeURIComponent(issueId)}/findings/${encodeURIComponent(finding.id)}/dismiss`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ reason: trimmed }),
      });
      if (!response.ok) throw new Error(`request failed with ${response.status}`);
      setDismissStatus("idle");
      setReason("");
      onDismissed();
    } catch {
      setDismissStatus("failed");
    }
  };
  return (
    <li class="finding" data-finding-id={finding.id}>
      <header>
        <strong class="finding-type" data-finding-type>{humanize(type)}</strong>
        {finding.priority && <span class="journey-kind" data-finding-priority>{finding.priority}</span>}
        <span class="journey-kind" data-finding-status>{finding.state === "wontfix" ? "Won't fix" : finding.advisory ? "Not fixed" : humanize(finding.state)}</span>
      </header>
      <p class="journey-meta">{finding.author}{finding.location && ` · ${finding.location}`}</p>
      {finding.summary && <p class="journey-reason">{finding.summary}</p>}
      {url && <a href={url} target="_blank" rel="noopener noreferrer">Open on the code host ↗</a>}
      {finding.state === "dismissed" && finding.dismissal && <p class="journey-reason" data-finding-dismissal>Dismissed by {finding.dismissal.actor}: {finding.dismissal.reason}</p>}
      {canReclassify && finding.state === "open" && (
        <form class="finding-dismiss-form" data-finding-dismiss onSubmit={(event) => void dismiss(event)}>
          <label>Dismiss reason <textarea name="reason" value={reason} maxLength={2000} required onInput={(event) => setReason(event.currentTarget.value)} /></label>
          <button type="submit" class="action-button action-button--secondary" disabled={dismissStatus === "saving" || reason.trim().length === 0}>Dismiss</button>
          {dismissStatus === "failed" && <small class="journey-lifecycle" role="alert">The finding could not be dismissed.</small>}
        </form>
      )}
      {canReclassify && (
        <form class="finding-type-form" onSubmit={(event) => void save(event)}>
          <label>Type <select name="type" value={choice} onChange={(event) => setChoice(event.currentTarget.value)}>
            {FINDING_TYPES.map((value) => <option key={value} value={value}>{humanize(value)}</option>)}
          </select></label>
          <button type="submit" class="action-button action-button--secondary" disabled={status === "saving" || choice === type}>Change type</button>
          {status === "failed" && <small class="journey-lifecycle" role="alert">The type could not be changed.</small>}
        </form>
      )}
    </li>
  );
}

/** A stage of the line, as the journey draws it. */
export interface JourneyStage {
  id: string;
  name: string;
  icon: string | null;
}

type StepStatus = "passed" | "current" | "ahead";

/** How long the item spent in each stage, how often a stage sent it back, and where it is now. */
function journeySteps(stages: readonly JourneyStage[], data: IssueJourneyViewModel, nowMs: number) {
  const finished = data.now.state === "done" || data.now.state === "completed";
  const current = finished ? stages.length : stages.findIndex((stage) => stage.id === data.now.stage);
  const { seconds: spent, waited } = stageTimes(data.transitions, data.now, nowMs);
  const rounds = stageRounds(data.transitions, data.now, nowMs);
  return stages.map((stage, index) => ({
    ...stage,
    status: (index < current ? "passed" : index === current ? "current" : "ahead") as StepStatus,
    seconds: spent.get(stage.id) ?? null,
    waited: waited?.stage === stage.id ? waited.seconds : null,
    rounds: rounds.get(stage.id) ?? [],
    returns: data.transitions.filter((transition) => transition.kind === "correction" && transition.fromStage === stage.id).length,
  }));
}

function tokens(value: number): string {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value);
}

/** What sent the item back into a stage, in a few words. */
function causeText(cause: RoundCause): string {
  const detail = (text: string) => (text ? `: ${text}` : "");
  if (cause.kind === "review-finding") return `sent back by a review finding${detail(cause.text)}`;
  if (cause.kind === "failed-gate") return `sent back by ${cause.gate ? `the failed gate ${cause.gate}` : "a failed check"}${detail(cause.text)}`;
  return `returned by ${cause.actor}${detail(cause.text ?? "")}`;
}

const OUTPUT_INCOMPLETE = "This output count is incomplete: a run ended without a final report, or was recorded before counts were exact. The real number is higher.";

/** Where an item's time and tokens went, stage by stage: time in each stage from its moves, tokens from its agents' runs. */
export function StageUsagePanel({ issueId, active, revision, stages = [] }: { issueId: string; active: boolean; revision: unknown; stages?: readonly JourneyStage[] }) {
  const { status, data } = useJson<IssueJourneyViewModel>(`/api/issues/${encodeURIComponent(issueId)}/journey`, active, revision);
  if (!data) return <p class={`stage-usage-status${status === "loading" ? " status--loading" : ""}`} data-stage-usage-status>{status === "failed" ? "Usage by stage is temporarily unavailable." : "Loading usage by stage…"}</p>;
  const usage = new Map(data.usage.map((entry) => [entry.stageId, entry]));
  const rows = journeySteps(stages, data, Date.now()).filter((step) => step.seconds !== null || usage.has(step.id));
  if (rows.length === 0) return <p class="stage-usage-status" data-stage-usage-status>No stage has recorded time or usage yet.</p>;
  const longest = Math.max(1, ...rows.map((row) => row.seconds ?? 0));
  return (
    <>
    <p class="stage-usage-note">Each stage's time and usage cover all its rounds. A stage entered more than once lists its rounds. Amounts are estimates at API prices, not what a subscription pays.</p>
    <ol class="stage-usage" data-stage-usage>
      {rows.map((row, index) => {
        const used = usage.get(row.id);
        return (
          <li key={row.id} class={`stage-usage-row stage-usage-row--${row.status}`} style={`--i:${index};--share:${((row.seconds ?? 0) / longest).toFixed(3)}`}>
            <span class="stage-usage-name"><span aria-hidden="true">{row.icon ?? "•"}</span> {row.name}</span>
            <span class="stage-usage-time">
              <span class="stage-usage-bar" aria-hidden="true"><span /></span>
              <span>{row.seconds === null ? "—" : formatElapsed(Math.round(row.seconds))}{row.status === "current" && row.seconds !== null && row.waited === null ? " so far" : ""}</span>
              {row.waited !== null && <span class="stage-usage-wait">Waiting for you {formatElapsed(Math.round(row.waited))}</span>}
            </span>
            {used
              ? <span class="stage-usage-tokens">
                <strong>{tokens(used.inputTokens)} in · {tokens(used.outputTokens)} out{used.outputIncomplete && <abbr class="stage-usage-incomplete" title={OUTPUT_INCOMPLETE}>incomplete</abbr>}</strong>
                <small>{used.cachedTokens > 0 ? `${tokens(used.cachedTokens)} cached · ` : ""}{used.runs} run{used.runs === 1 ? "" : "s"} · {formatElapsed(used.runSeconds)} working</small>
              </span>
              : <span class="stage-usage-tokens stage-usage-tokens--none"><small>No agent tokens</small></span>}
            {used && used.amount === null
              ? <span class="stage-usage-cost">{PRICE_UNKNOWN}</span>
              : used
                ? <span class="stage-usage-cost" title={used.unpricedRuns > 0 ? ESTIMATE_INCOMPLETE : ESTIMATE_NOTE}>{`$${used.amount!.toFixed(2)}`}<small>{used.unpricedRuns > 0 ? "incomplete" : "estimate"}</small></span>
                : <span class="stage-usage-cost" />}
            {row.rounds.length > 1 && (
              <ol class="stage-usage-rounds" data-stage-rounds>
                {row.rounds.map((round, number) => <li key={number}>Round {number + 1}: {formatElapsed(Math.round(round.seconds))}{round.cause ? ` · ${causeText(round.cause)}` : ""}</li>)}
              </ol>
            )}
          </li>
        );
      })}
    </ol>
    </>
  );
}

/** The tone of where the item is now: a stop is red, a wait amber, work green. */
function nowTone(state: string): "run" | "wait" | "stop" {
  if (["needs-intervention", "blocked", "error", "rejected"].includes(state)) return "stop";
  if (["needs-input", "waiting", "queued", "paused"].includes(state)) return "wait";
  return "run";
}

const EVENT_MARKS: Record<string, string> = { correction: "↺", stopped: "■", resumed: "▶", restarted: "▶", onboarded: "＋" };

export function JourneyPanel({ issueId, active, revision, csrfToken, canReclassify, stages = [] }: { issueId: string; active: boolean; revision: unknown; csrfToken: string; canReclassify: boolean; stages?: readonly JourneyStage[] }) {
  const [reloads, setReloads] = useState(0);
  const { status, data } = useJson<IssueJourneyViewModel>(`/api/issues/${encodeURIComponent(issueId)}/journey`, active, [revision, reloads]);
  const findings = data?.findings ?? [];
  const transitions = data?.transitions ?? [];
  const skipped = data?.skippedReviews ?? [];
  const names = new Map(stages.map((stage) => [stage.id, stage.name]));
  const nameOf = (id: string | null) => id ? names.get(id) ?? humanize(id) : null;
  if (!data) {
    return <p class={`journey-status${status === "loading" ? " status--loading" : ""}`} data-journey-status>
      {status === "failed" ? "Journey is temporarily unavailable. Retry by reopening this tab." : "Loading stage journey…"}
    </p>;
  }
  const now = data.now;
  const finished = now.state === "done" || now.state === "completed";
  const steps = journeySteps(stages, data, Date.now());
  const tone = nowTone(now.state);
  const history = [...transitions].reverse();
  return <>
    {steps.length > 0 && <ol class="journey-track" data-journey-track aria-label="Stages">
      {steps.map((step, index) => (
        <li key={step.id} class={`journey-step journey-step--${step.status}${step.status === "current" ? ` journey-step--${tone}` : ""}`} style={{ "--i": index }} aria-current={step.status === "current" ? "step" : undefined}>
          <span class="journey-step-icon" aria-hidden="true">{step.status === "passed" ? "✓" : step.icon ?? "•"}</span>
          <span class="journey-step-name">{step.name}</span>
          <span class="journey-step-time">{step.waited !== null && step.seconds !== null ? formatElapsed(Math.round(step.seconds)) : step.status === "current" ? humanize(now.state || "active") : step.seconds !== null ? formatElapsed(Math.round(step.seconds)) : step.status === "ahead" ? "" : "—"}</span>
          {step.waited !== null && <span class="journey-step-wait">Waiting for you {formatElapsed(Math.round(step.waited))}</span>}
          {step.returns > 0 && <span class="journey-step-returns" title={`Sent the item back ${step.returns} time${step.returns === 1 ? "" : "s"}`}>↺ {step.returns}</span>}
        </li>
      ))}
      <li class={`journey-step journey-step--end journey-step--${finished ? "passed" : "ahead"}`} style={{ "--i": steps.length }}>
        <span class="journey-step-icon" aria-hidden="true">{finished ? "✓" : "⚑"}</span>
        <span class="journey-step-name">Done</span>
        <span class="journey-step-time" />
      </li>
    </ol>}
    {now.reason && !finished && <p class={`journey-now journey-now--${tone}`} data-journey-status><strong>Now</strong> {now.reason}</p>}
    {!now.reason && <p class="sr-only" data-journey-status>{transitions.length} recorded stage changes.</p>}
    {findings.length > 0 && (
      <section class="findings" data-findings>
        <h3>Review findings</h3>
        <ul class="finding-list">{findings.map((finding) => <FindingRow key={finding.id} issueId={issueId} finding={finding} csrfToken={csrfToken} canReclassify={canReclassify} onDismissed={() => setReloads((count) => count + 1)} />)}</ul>
      </section>
    )}
    <h3 class="journey-history-title">History</h3>
    {history.length === 0 && skipped.length === 0 && <p class="journey-status">No stage changes recorded yet.</p>}
    <ol class="journey-list" data-journey-list>
      {history.map((transition, index) => <JourneyEvent key={transition.id} transition={transition} index={index} nameOf={nameOf} />)}
      {skipped.map((review) => {
        const url = safeExternalUrl(review.url);
        return (
          <li key={`${review.url}:${review.skippedAt}`} class="journey-event journey-event--ignored-review">
            <span class="journey-event-mark" aria-hidden="true">⊘</span>
            <span class="journey-event-text"><strong>Native review ignored</strong> <span class="journey-event-kind">{review.active ? "by trust safeguards" : "earlier, by trust safeguards"}</span></span>
            <span class="journey-event-meta">{review.author ?? "Unknown author"} · <Time value={review.skippedAt} />{url && <> · <a href={url} target="_blank" rel="noopener noreferrer">Open ↗</a></>}</span>
          </li>
        );
      })}
    </ol>
    <GateEvaluations entries={data.gateEvaluations} />
  </>;
}

const GATE_MARKS: Record<string, string> = { passed: "✓", failed: "✗", error: "!" };

/** The function gates' answers during the item's stages: stage, gate, result and the gate's message as text. */
export function GateEvaluations({ entries }: { entries?: readonly IssueGateEvaluationViewModel[] | undefined }) {
  if (!entries?.length) return null;
  return <>
    <h3 class="journey-history-title">Gates</h3>
    <ol class="journey-list" data-gate-list>
      {entries.map((entry, index) => (
        <li key={`${entry.evaluatedAt}:${index}`} class={`journey-event journey-event--gate-${entry.result}`}>
          <span class="journey-event-mark" aria-hidden="true">{GATE_MARKS[entry.result] ?? "•"}</span>
          <span class="journey-event-text"><strong>{entry.gateId}</strong> <span>{entry.gate}</span> <span class="journey-event-kind">{entry.result}</span> <span>{entry.stage} · {entry.list === "enter-gate" ? "enter" : "exit"}</span></span>
          <span class="journey-event-meta"><Time value={entry.evaluatedAt} /></span>
          {entry.message && <p class="journey-reason">{entry.message}</p>}
        </li>
      ))}
    </ol>
  </>;
}

/** One stage change in the History list: where it went, who moved it and why. */
function JourneyEvent({ transition, index, nameOf }: { transition: IssueJourneyTransitionViewModel; index: number; nameOf: (stage: string | null) => string | null }) {
  const kind = (transition.kind || "observed").replace(/[^a-z0-9_-]/gi, "");
  const from = nameOf(transition.fromStage);
  const to = nameOf(transition.toStage);
  const moved = from !== null && to !== null && from !== to;
  return (
    <li class={`journey-event journey-event--${kind}`} style={{ "--i": index }}>
      <span class="journey-event-mark" aria-hidden="true">{EVENT_MARKS[kind] ?? (moved ? "→" : "✓")}</span>
      <span class="journey-event-text">
        {moved ? <><span>{from}</span><span class="journey-event-arrow" aria-label="to"> → </span><strong>{to}</strong></> : <strong>{transitionTitle(kind, from, to)}</strong>}
        {kind === "correction" && <span class="journey-event-kind"> sent back</span>}
      </span>
      <span class="journey-event-meta">{transition.actor || "Conveyor"} · <Time value={transition.createdAt} /></span>
      {kind !== "advance" && transition.reason && <p class="journey-reason">{transition.reason}</p>}
      {transition.requiredFixes.length > 0 && <ul class="journey-fixes">{transition.requiredFixes.map((fix) => <li key={fix}>{fix}</li>)}</ul>}
      {transition.status !== "completed" && <small class="journey-lifecycle">Transition {transition.status || "pending"}</small>}
    </li>
  );
}

const payloadText = (value: unknown): string => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

/** One line that says what an event carried: its text, the tool it used or its result, else its JSON. */
function eventPreview(payload: unknown): string {
  const oneLine = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 220);
  if (typeof payload === "string") return oneLine(payload);
  if (payload && typeof payload === "object") {
    const message = (payload as { message?: { content?: unknown } }).message;
    const content = Array.isArray(message?.content) ? message.content : null;
    if (content) {
      const parts = content.map((part: unknown) => {
        if (!part || typeof part !== "object") return "";
        const entry = part as { type?: unknown; text?: unknown; name?: unknown; content?: unknown };
        if (entry.type === "text" && typeof entry.text === "string") return entry.text;
        if (entry.type === "tool_use" && typeof entry.name === "string") return `→ ${entry.name}`;
        if (entry.type === "tool_result") return `← ${typeof entry.content === "string" ? entry.content : "result"}`;
        return "";
      }).filter(Boolean);
      if (parts.length > 0) return oneLine(parts.join(" · "));
    }
  }
  return oneLine(payloadText(payload));
}

type EventPage = { events: readonly IssueRunEventViewModel[]; nextEventBefore: number | null };

/** A run's older events, read a page at a time from the given cursor on request. */
function useOlderEvents(eventsUrl: string, firstCursor: number | null) {
  const [older, setOlder] = useState<IssueRunEventViewModel[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState<"idle" | "loading" | "failed">("idle");
  const cursor = older.length > 0 ? next : firstCursor;
  const loadOlder = async () => {
    if (cursor === null) return;
    setLoading("loading");
    try {
      const url = new URL(eventsUrl, location.origin);
      url.searchParams.set("before", String(cursor));
      const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error("event request failed");
      const page = await response.json() as EventPage;
      setOlder((previous) => [...previous, ...page.events]);
      setNext(page.nextEventBefore);
      setLoading("idle");
    } catch {
      setLoading("failed");
    }
  };
  return { older, cursor, loading, loadOlder };
}

/** A run's events as log lines, each opening to its full payload. */
function EventLog({ events }: { events: readonly IssueRunEventViewModel[] }) {
  return <ol class="activity-events log-events">
    {events.map((event) => (
      <li key={event.sequence} class="log-event">
        <details>
          <summary>
            <time class="log-time" dateTime={event.createdAt} data-local-clock title={formatDateTime(event.createdAt)}>{formatClock(event.createdAt)}</time>
            <span class="log-type">{event.type || "event"}</span>
            <span class="log-preview">{eventPreview(event.payload)}</span>
          </summary>
          <pre>{payloadText(event.payload)}</pre>
        </details>
      </li>
    ))}
  </ol>;
}

/** A run's events, read when the run is opened and again while it runs; older pages load on request. */
function RunEvents({ issueId, run, open, revision }: { issueId: string; run: IssueRunViewModel; open: boolean; revision: unknown }) {
  const preloaded = run.events.length > 0;
  const eventsUrl = `/api/issues/${encodeURIComponent(issueId)}/activity/runs/${encodeURIComponent(run.id)}/events`;
  const { status, data } = useJson<EventPage>(eventsUrl, open && !preloaded, revision);
  const first: EventPage | null = preloaded ? { events: run.events, nextEventBefore: run.nextEventBefore } : data;
  const { older, cursor, loading, loadOlder } = useOlderEvents(eventsUrl, first?.nextEventBefore ?? null);
  if (!open) return null;
  if (!first) return <p class="details-empty status--loading">{status === "failed" ? "The events could not be loaded." : "Loading events…"}</p>;
  const seen = new Set(first.events.map((event) => event.sequence));
  const events = [...first.events, ...older.filter((event) => !seen.has(event.sequence))];
  const resultless = run.result === null || run.result === undefined;
  return <>
    {events.length > 0 && <EventLog events={events} />}
    {cursor !== null && <div class="activity-more"><button type="button" class="action-button action-button--secondary" disabled={loading === "loading"} onClick={() => void loadOlder()}>{loading === "failed" ? "Retry loading older events" : "Load older events"}</button></div>}
    {events.length === 0 && resultless && (
      <p class="details-empty">{run.status === "running" ? "Waiting for the first recorded event…" : "No event payloads were recorded."}</p>
    )}
  </>;
}

/** How long a run took, or has taken so far, in whole seconds; null when its times cannot be read. */
function runSeconds(run: IssueRunViewModel): number | null {
  const started = Date.parse(run.startedAt);
  const ended = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  return Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : null;
}

/** What kind of run it was: a script step by name, or an agent run with its attempt. */
function runKindLabel(run: IssueRunViewModel): string {
  return run.kind === "script" ? `script · ${run.stepId ?? "step"}` : `${run.kind || "run"} · attempt ${run.attempt || 1}`;
}

/** Where a run ran: the worker by name, or the coordinator; a run lost with its worker says so. */
function machineLabel(run: IssueRunViewModel): string {
  if (run.machine?.kind !== "worker") return "Coordinator";
  return run.outcome === "lost" ? `${run.machine.name} · lost with the worker` : run.machine.name;
}

/** One run in the list: a row that says what ran, where, how long and how it ended; opening it reads its events. */
function RunRow({ issueId, run, stageName, initiallyOpen, revision }: { issueId: string; run: IssueRunViewModel; stageName: string; initiallyOpen: boolean; revision: unknown }) {
  const [open, setOpen] = useState(initiallyOpen);
  const script = run.kind === "script";
  const status = run.outcome === "lost" ? "lost" : run.status || "unknown";
  const tone = status.replace(/[^a-z0-9_-]/gi, "");
  const seconds = runSeconds(run);
  return (
    <details class={`activity-run log-run log-run--${tone}`} data-run-id={run.id} open={open} onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span class={`log-run-dot run-status--${tone}`} aria-hidden="true" />
        <span class="log-run-title">
          <strong>{stageName}</strong>
          <span>{runKindLabel(run)}</span>
        </span>
        {run.machine && <span class="log-run-machine" data-run-machine>{machineLabel(run)}</span>}
        <span class="log-run-time"><time dateTime={run.startedAt} title={formatDateTime(run.startedAt)}>{formatClock(run.startedAt)}</time>{seconds !== null && <> · {run.finishedAt ? formatElapsed(seconds) : `${formatElapsed(seconds)} so far`}</>}</span>
        <span class={`run-status run-status--${tone}`}>{status}</span>
      </summary>
      <div class="log-run-body">
        {run.reusedFrom && <p class="activity-reused" data-run-reused>Reused the result of execution <code>{run.reusedFrom}</code></p>}
        {run.result !== null && run.result !== undefined && <details class="log-result"><summary>Final result</summary><pre>{payloadText(run.result)}</pre></details>}
        {!script && <RunEvents issueId={issueId} run={run} open={open} revision={revision} />}
        {script && !run.reusedFrom && <p class="details-empty">A script step records no events; its result is above when it has one.</p>}
      </div>
    </details>
  );
}

export function ActivityPanel({ issueId, active, revision, stages = [] }: { issueId: string; active: boolean; revision: unknown; stages?: readonly JourneyStage[] }) {
  // A running item's log grows without the item changing, so it is read again every few seconds while shown.
  const [tick, setTick] = useState(0);
  const { status, data } = useJson<IssueActivityViewModel>(`/api/issues/${encodeURIComponent(issueId)}/activity?runs=only`, active, [revision, tick]);
  const running = data?.runs.some((run) => run.status === "running") ?? false;
  useEffect(() => {
    if (!active || !running) return;
    const timer = setTimeout(() => setTick((value) => value + 1), 3_000);
    return () => clearTimeout(timer);
  }, [active, running, data]);
  const [older, setOlder] = useState<{ runs: IssueRunViewModel[]; next: string | null; state: "idle" | "loading" | "failed" }>({ runs: [], next: null, state: "idle" });
  const nextBefore = older.runs.length > 0 ? older.next : data?.nextRunBefore ?? null;
  const loadOlder = async () => {
    if (!nextBefore) return;
    setOlder((previous) => ({ ...previous, state: "loading" }));
    try {
      const url = new URL(`/api/issues/${encodeURIComponent(issueId)}/activity`, location.origin);
      url.searchParams.set("before", nextBefore);
      url.searchParams.set("runs", "only");
      const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error("activity request failed");
      const page = await response.json() as IssueActivityViewModel;
      setOlder((previous) => ({ runs: [...previous.runs, ...page.runs], next: page.nextRunBefore, state: "idle" }));
    } catch {
      setOlder((previous) => ({ ...previous, state: "failed" }));
    }
  };
  const names = new Map(stages.map((stage) => [stage.id, stage.name]));
  const recent = data?.runs ?? [];
  const seen = new Set(recent.map((run) => run.id));
  const runs = [...recent, ...older.runs.filter((run) => !seen.has(run.id))];
  const summary = status === "failed" && !data
    ? "Activity is temporarily unavailable. Retry by reopening this tab."
    : !data
    ? "Loading runs…"
    : runs.length === 0
    ? "No runs have been recorded for this issue."
    : `${runs.length} run${runs.length === 1 ? "" : "s"}, newest first. Open one to read its log.`;
  return <>
    <p class={`activity-status${status === "loading" ? " status--loading" : ""}`} data-activity-status>{summary}</p>
    <div class="log-runs" data-activity-runs>
      {runs.map((run, index) => (
        <RunRow key={run.id} issueId={issueId} run={run} stageName={names.get(run.stageId) ?? humanize(run.stageId || "unknown")} initiallyOpen={index === 0 && run.status === "running"} revision={run.status === "running" ? tick : run.finishedAt} />
      ))}
      {nextBefore && <div class="activity-more"><button type="button" class="action-button action-button--secondary" disabled={older.state === "loading"} onClick={() => void loadOlder()}>{older.state === "failed" ? "Retry loading older runs" : "Load older runs"}</button></div>}
    </div>
  </>;
}
