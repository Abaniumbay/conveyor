// The item page's live tabs: the Story (the shared conversation and the stage journey in one list), the
// review findings and the logs. Each loads from its JSON endpoint once the page opens, and reloads only
// when the item changed.

import { useEffect, useRef, useState } from "preact/hooks";

import { renderSafeMarkdown } from "../markdown";
import { FINDING_TYPES } from "../../engine/finding-types";
import type { FindingViewModel, IssueActivityViewModel, IssueConversationMessageViewModel, IssueConversationViewModel, IssueJourneyTransitionViewModel, IssueJourneyViewModel, IssueRunEventViewModel, IssueRunViewModel, SkippedReviewViewModel } from "../types";
import { SectionScope, SummarySection } from "../disclosure";
import { ConversationCompose, ItemTabList, ItemTabPanel, type DetailTab, type TabCounts } from "../item-tabs";
import { orderedFindings, plainFirstLine, returnArcs, stationTimes, storyRows, type ItemState, type StoryFilter, type StoryRow, type TrackStation } from "./derive";
import { formatDateTime, formatElapsed } from "./format";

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

function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value, location.origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

type MoveSentence = (from: string | null, to: string | null) => string;

const MOVE_SENTENCES: Readonly<Record<string, MoveSentence>> = {
  onboarded: (_from, to) => `Entered ${to ?? "Conveyor"}`,
  correction: (from, to) => `Sent back: ${from ?? "Stage"} to ${to ?? "previous stage"}`,
  stopped: (from, to) => `Stopped in ${from ?? to ?? "its stage"}`,
  resumed: (from, to) => `Resumed in ${to ?? from ?? "its stage"}`,
  restarted: (from, to) => `Restarted in ${to ?? from ?? "its stage"}`,
};

/** A stage move in one sentence, such as "Sent back: Review to Implementation". */
function moveSentence(kind: string, fromStage: string | null, toStage: string | null): string {
  const from = fromStage ? humanize(fromStage) : null;
  const to = toStage ? humanize(toStage) : null;
  const sentence = MOVE_SENTENCES[kind];
  if (sentence) return sentence(from, to);
  return from && to && from !== to ? `Moved on: ${from} to ${to}` : `${to ?? from ?? "Stage"} completed`;
}

/** A sign per kind of move; the sentence beside it says the same in words. */
const MOVE_SIGNS: Readonly<Record<string, string>> = { correction: "↩", stopped: "■", resumed: "▶", restarted: "▶", onboarded: "⇢" };

/** A finding's closed line: its priority, summary and state. */
function FindingSummary({ finding, type }: { finding: FindingViewModel; type: string }) {
  const urgent = finding.state === "open" && finding.priority === "P1";
  return (
    <summary class="finding-summary">
      {finding.priority && <span class={`finding-priority${urgent ? " finding-priority--urgent" : ""}`} data-finding-priority>{finding.priority}</span>}
      <span class="finding-text">{finding.summary || humanize(type)}</span>
      <span class="finding-state" data-finding-status>{finding.advisory ? "Not fixed" : humanize(finding.state)}</span>
    </summary>
  );
}

/** Who raised a finding and where, linking the location to the code host when the link is safe. */
function FindingSource({ finding, type, url }: { finding: FindingViewModel; type: string; url: string | null }) {
  const location = finding.location && (url ? <a href={url} target="_blank" rel="noopener noreferrer">{finding.location}</a> : finding.location);
  return (
    <>
      <p class="journey-meta"><strong class="finding-type" data-finding-type>{humanize(type)}</strong> · {finding.author}{location && <> · {location}</>}</p>
      {url && !finding.location && <a href={url} target="_blank" rel="noopener noreferrer">Open on the code host ↗</a>}
    </>
  );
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
    <li class={`finding finding--${finding.state === "open" ? "open" : "settled"}`} data-finding-id={finding.id}>
      <details>
        <FindingSummary finding={finding} type={type} />
        <FindingSource finding={finding} type={type} url={url} />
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
      </details>
    </li>
  );
}

const payloadText = (value: unknown): string => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

function RunEvents({ issueId, run }: { issueId: string; run: IssueRunViewModel }) {
  const [older, setOlder] = useState<IssueRunEventViewModel[]>([]);
  const [next, setNext] = useState<number | null>(run.nextEventBefore);
  const [loading, setLoading] = useState<"idle" | "loading" | "failed">("idle");
  const loadOlder = async () => {
    if (next === null) return;
    setLoading("loading");
    try {
      const url = new URL(`/api/issues/${encodeURIComponent(issueId)}/activity/runs/${encodeURIComponent(run.id)}/events`, location.origin);
      url.searchParams.set("before", String(next));
      const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error("event request failed");
      const page = await response.json() as { events: IssueRunEventViewModel[]; nextEventBefore: number | null };
      setOlder((previous) => [...previous, ...page.events]);
      setNext(page.nextEventBefore);
      setLoading("idle");
    } catch {
      setLoading("failed");
    }
  };
  const events = [...run.events, ...older];
  return <>
    <ol class="activity-events">
      {events.map((event) => (
        <li key={event.sequence}>
          <div><strong>{event.type || "event"}</strong><Time value={event.createdAt} /></div>
          <pre>{payloadText(event.payload)}</pre>
        </li>
      ))}
    </ol>
    {next !== null && <div class="activity-more"><button type="button" class="action-button action-button--secondary" disabled={loading === "loading"} onClick={() => void loadOlder()}>{loading === "failed" ? "Retry loading older events" : "Load older events"}</button></div>}
    {events.length === 0 && (run.result === null || run.result === undefined) && (
      <p class="details-empty">{run.status === "running" ? "Waiting for the first recorded event…" : "No event payloads were recorded."}</p>
    )}
  </>;
}

/**
 * One run or script step as a closed row: its badge (a gear for a script step), what ran, when and where, and how it
 * ended in words. Opened, its result and its events. A run that is still running starts open, so its events show.
 */
function RunRow({ issueId, run }: { issueId: string; run: IssueRunViewModel }) {
  const script = run.kind === "script";
  const status = run.outcome === "lost" ? "lost" : run.status || "unknown";
  const initiallyOpen = useRef(status === "running");
  return (
    <li class="story-row log-row" data-run-id={run.id}>
      <details open={initiallyOpen.current}>
        <summary>
          <span class="story-sign log-badge" aria-hidden="true">{script || !run.agent ? "⚙" : run.agent.slice(0, 1).toUpperCase()}</span>
          <span class="log-line">
            <h3>{runTitle(run)}</h3>
            <span class="log-meta">
              <span class="activity-run-time"><Time value={run.startedAt} /> → {run.finishedAt ? <Time value={run.finishedAt} /> : "now"}</span>
              <RunMachine run={run} />
            </span>
          </span>
          <span class={`run-status run-status--${status.replace(/[^a-z0-9_-]/gi, "")}`}>{status}</span>
        </summary>
        <div class="story-body log-body">
          {run.reusedFrom && <p class="activity-reused" data-run-reused>Reused the result of execution <code>{run.reusedFrom}</code></p>}
          {run.result !== null && run.result !== undefined && <pre class="log-result">{payloadText(run.result)}</pre>}
          {!script && <RunEvents issueId={issueId} run={run} />}
        </div>
      </details>
    </li>
  );
}

/** What ran: the stage and the step of a script step, or the stage, the kind and the attempt of an agent run. */
function runTitle(run: IssueRunViewModel): string {
  const stage = run.stageId || "unknown";
  return run.kind === "script" ? `${stage} · script · ${run.stepId ?? "step"}` : `${stage} · ${run.kind || "run"} · attempt ${run.attempt || 1}`;
}

/** Where a run ran, when that was recorded, and that it was lost with its worker. */
function RunMachine({ run }: { run: IssueRunViewModel }) {
  if (!run.machine) return null;
  const worker = run.machine.kind === "worker" ? run.machine.name : null;
  return <span class="activity-machine" data-run-machine>{" · "}{worker ?? "Coordinator"}{run.outcome === "lost" && worker !== null && " · lost with the worker"}</span>;
}

type ActivityLoad = Load<IssueActivityViewModel> & {
  older: { runs: IssueRunViewModel[]; next: string | null; state: "idle" | "loading" | "failed" };
  nextBefore: string | null;
  loadOlder: () => Promise<void>;
};

/** The item's runs and steps, read once the page opens; a running item's log grows without the item changing, so it is read again every few seconds while shown. */
function useActivity(issueId: string, shown: boolean, revision: unknown): ActivityLoad {
  const [tick, setTick] = useState(0);
  const load = useJson<IssueActivityViewModel>(`/api/issues/${encodeURIComponent(issueId)}/activity`, true, [revision, tick]);
  const running = load.data?.runs.some((run) => run.status === "running") ?? false;
  useEffect(() => {
    if (!shown || !running) return;
    const timer = setTimeout(() => setTick((value) => value + 1), 3_000);
    return () => clearTimeout(timer);
  }, [shown, running, load.data]);
  const [older, setOlder] = useState<ActivityLoad["older"]>({ runs: [], next: null, state: "idle" });
  const nextBefore = older.runs.length > 0 ? older.next : load.data?.nextRunBefore ?? null;
  const loadOlder = async () => {
    if (!nextBefore) return;
    setOlder((previous) => ({ ...previous, state: "loading" }));
    try {
      const url = new URL(`/api/issues/${encodeURIComponent(issueId)}/activity`, location.origin);
      url.searchParams.set("before", nextBefore);
      const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error("activity request failed");
      const page = await response.json() as IssueActivityViewModel;
      setOlder((previous) => ({ runs: [...previous.runs, ...page.runs], next: page.nextRunBefore, state: "idle" }));
    } catch {
      setOlder((previous) => ({ ...previous, state: "failed" }));
    }
  };
  return { ...load, older, nextBefore, loadOlder };
}

/** Every run and step loaded so far, the newest first. */
function activityRuns(activity: ActivityLoad): IssueRunViewModel[] {
  const recent = activity.data?.runs ?? [];
  const seen = new Set(recent.map((run) => run.id));
  return [...recent, ...activity.older.runs.filter((run) => !seen.has(run.id))];
}

function ActivityPanel({ issueId, activity }: { issueId: string; activity: ActivityLoad }) {
  const { status, data, older, nextBefore, loadOlder } = activity;
  const runs = activityRuns(activity);
  const summary = status === "failed" && !data
    ? "Activity is temporarily unavailable. Retry by reopening this tab."
    : !data
    ? "Loading recent activity…"
    : runs.length === 0
    ? "No runs have been recorded for this issue."
    : `Showing ${runs.length} recent run${runs.length === 1 ? "" : "s"}.`;
  return <>
    <p class={`activity-status${status === "loading" ? " status--loading" : ""}`} data-activity-status>{summary}</p>
    <div data-activity-runs>
      <ol class="story-list log-list">
        {runs.map((run) => <RunRow key={run.id} issueId={issueId} run={run} />)}
      </ol>
      {nextBefore && <div class="activity-more"><button type="button" class="action-button action-button--secondary" disabled={older.state === "loading"} onClick={() => void loadOlder()}>{older.state === "failed" ? "Retry loading older runs" : "Load older runs"}</button></div>}
    </div>
  </>;
}

/** The item's tabs with their counts: the Story, the findings and the logs. */
export function ItemTabsLive({ id, issueId, tab, filter, revisions, csrfToken, canReclassify, phone = false }: {
  id: string;
  issueId: string;
  tab: DetailTab;
  /** The Story filter the page opens with; the reader's own choice then stays while the page is open. */
  filter: StoryFilter;
  revisions: { conversation: number | null; journey: unknown; activity: unknown };
  csrfToken: string;
  canReclassify: boolean;
  /** Draw the tabs as closed rows, for the one column of a phone. */
  phone?: boolean;
}) {
  const [logsOpen, setLogsOpen] = useState(tab === "activity");
  const conversation = useJson<IssueConversationViewModel>(`/api/issues/${encodeURIComponent(issueId)}/conversation`, true, revisions.conversation);
  const [reloads, setReloads] = useState(0);
  const journey = useJson<IssueJourneyViewModel>(`/api/issues/${encodeURIComponent(issueId)}/journey`, true, [revisions.journey, reloads]);
  const activity = useActivity(issueId, phone ? logsOpen : tab === "activity", revisions.activity);
  const counts: TabCounts = {};
  if (conversation.data && journey.data) counts.story = { count: conversation.data.messages.length + journey.data.transitions.length + journey.data.skippedReviews.length };
  if (journey.data) counts.findings = { count: journey.data.findings.length };
  if (activity.data) counts.activity = { count: activityRuns(activity).length, more: activity.nextBefore !== null };
  const story = <StoryPanel conversation={conversation} journey={journey} initialFilter={filter} />;
  const findings = <FindingsPanel issueId={issueId} journey={journey} csrfToken={csrfToken} canReclassify={canReclassify} onDismissed={() => setReloads((count) => count + 1)} />;
  if (phone) {
    // The address that named a part of the item opens its row; every other row starts closed.
    return (
      <SectionScope.Provider value={id}>
        <SummarySection name="story" class="item-row" title="Story" meta={countText(counts.story)} open={filter !== "all"}>{story}</SummarySection>
        <SummarySection name="findings" class="item-row" title="Findings" meta={countText(counts.findings)} open={tab === "findings"}>{findings}</SummarySection>
        <SummarySection name="activity" class="item-row" title="Logs" meta={countText(counts.activity)} open={tab === "activity"} onToggle={setLogsOpen}><ActivityPanel issueId={issueId} activity={activity} /></SummarySection>
        <ConversationCompose id={id} />
      </SectionScope.Provider>
    );
  }
  return (
    <>
      <ItemTabList id={id} shown={tab} counts={counts} />
      <ItemTabPanel id={id} tab="story" shown={tab}>
        {story}
        <ConversationCompose id={id} />
      </ItemTabPanel>
      <ItemTabPanel id={id} tab="findings" shown={tab}>
        {findings}
      </ItemTabPanel>
      <ItemTabPanel id={id} tab="activity" shown={tab}>
        <ActivityPanel issueId={issueId} activity={activity} />
      </ItemTabPanel>
    </>
  );
}

/** A row's count as its tab shows it, or nothing before it has loaded. */
function countText(count: TabCounts[DetailTab]): string | undefined {
  return count ? `${count.count}${count.more ? "+" : ""}` : undefined;
}

const STORY_FILTERS: readonly { filter: StoryFilter; label: string }[] = [{ filter: "all", label: "All" }, { filter: "messages", label: "Messages" }, { filter: "moves", label: "Moves" }];

/** The conversation and the journey in one list, newest first; every row starts closed except the newest message. */
function StoryPanel({ conversation, journey, initialFilter }: { conversation: Load<IssueConversationViewModel>; journey: Load<IssueJourneyViewModel>; initialFilter: StoryFilter }) {
  const [filter, setFilter] = useState(initialFilter);
  useEffect(() => setFilter(initialFilter), [initialFilter]);
  const messages = conversation.data?.messages ?? [];
  const rows = storyRows(messages, journey.data?.transitions ?? [], journey.data?.skippedReviews ?? [], filter);
  const newest = storyRows(messages, [], [], "messages")[0]?.key ?? null;
  const summary = storyStatus(conversation, journey, rows.length, filter);
  return (
    <>
      <div class="story-filters" role="group" aria-label="Show in the story">
        {STORY_FILTERS.map((option) => (
          <button type="button" class="story-filter" aria-pressed={filter === option.filter ? "true" : "false"} data-story-filter={option.filter} key={option.filter} onClick={() => setFilter(option.filter)}>{option.label}</button>
        ))}
      </div>
      {summary && <p class="story-status" data-story-status>{summary}</p>}
      <ol class="story-list" data-story-list>
        {rows.map((row) => <StoryRowView key={row.key} row={row} open={row.key === newest} />)}
      </ol>
    </>
  );
}

const EMPTY_STORY: Readonly<Record<StoryFilter, string>> = { all: "No messages or stage changes yet.", messages: "No shared messages yet.", moves: "No stage changes have been recorded yet." };

/** The line above the Story while it loads, when it failed, or when the filter leaves nothing; null otherwise. */
function storyStatus(conversation: Load<IssueConversationViewModel>, journey: Load<IssueJourneyViewModel>, rows: number, filter: StoryFilter): string | null {
  if ((conversation.status === "failed" && !conversation.data) || (journey.status === "failed" && !journey.data)) return "The story is temporarily unavailable. Retrying…";
  if (!conversation.data || !journey.data) return "Loading the story…";
  return rows === 0 ? EMPTY_STORY[filter] : null;
}

/** One Story row; `open` is its first state only, so a live reload never closes what the reader opened. */
function StoryRowView({ row, open }: { row: StoryRow; open: boolean }) {
  if (row.kind === "message") return <MessageRow message={row.message} open={open} />;
  if (row.kind === "ignored-review") return <IgnoredReviewRow review={row.review} />;
  return <MoveRow transition={row.transition} />;
}

function MessageRow({ message, open }: { message: IssueConversationMessageViewModel; open: boolean }) {
  const initial = useRef(open);
  const name = message.actorName || (message.actorType === "user" ? "User" : "Agent");
  return (
    <li class="story-row story-row--message" data-story-row="message">
      <details open={initial.current}>
        <summary>
          <Avatar name={name} type={message.actorType} avatar={message.actorAvatar} />
          <span class="story-line">{plainFirstLine(message.message) || name}</span>
          <span class="story-author"><strong>{name}{message.actorTitle ? ` · ${message.actorTitle}` : ""}</strong>{message.stageId ? ` · ${message.stageId}` : ""}</span>
          <Time value={message.createdAt} />
        </summary>
        <div class={`story-body conversation-message conversation-message--${message.actorType.replace(/[^a-z0-9_-]/gi, "")}`}>
          <div class="markdown" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(message.message) }} />
        </div>
      </details>
    </li>
  );
}

function IgnoredReviewRow({ review }: { review: SkippedReviewViewModel }) {
  const url = safeExternalUrl(review.url);
  return (
    <li class="story-row story-row--move journey-entry--ignored-review" data-story-row="move">
      <details>
        <summary><span class="story-sign" aria-hidden="true">⊘</span><span class="story-line">Native review ignored by trust safeguards{review.active ? "" : " (earlier)"}</span><Time value={review.skippedAt} /></summary>
        <div class="story-body">
          <p class="journey-meta">{review.author ?? "Unknown author"}</p>
          {url && <a href={url} target="_blank" rel="noopener noreferrer">Open review ↗</a>}
        </div>
      </details>
    </li>
  );
}

function MoveRow({ transition }: { transition: IssueJourneyTransitionViewModel }) {
  const kind = (transition.kind || "observed").replace(/[^a-z0-9_-]/gi, "");
  return (
    <li class={`story-row story-row--move journey-entry--${kind}`} data-story-row="move">
      <details>
        <summary><span class="story-sign" aria-hidden="true">{MOVE_SIGNS[kind] ?? "→"}</span><span class="story-line">{moveSentence(kind, transition.fromStage, transition.toStage)}</span><Time value={transition.createdAt} /></summary>
        <div class="story-body">
          {transition.reason && <p class="journey-reason">{transition.reason}</p>}
          {transition.requiredFixes.length > 0 && <ul>{transition.requiredFixes.map((fix) => <li key={fix}>{fix}</li>)}</ul>}
          <p class="journey-meta">By {transition.actor || "Conveyor"}{transition.status !== "completed" ? ` · transition ${transition.status || "pending"}` : ""}</p>
        </div>
      </details>
    </li>
  );
}

/** The item's review findings, open ones first and then by priority. */
function FindingsPanel({ issueId, journey, csrfToken, canReclassify, onDismissed }: { issueId: string; journey: Load<IssueJourneyViewModel>; csrfToken: string; canReclassify: boolean; onDismissed: () => void }) {
  const findings = orderedFindings(journey.data?.findings ?? []);
  const summary = journey.status === "failed" && !journey.data
    ? "Findings are temporarily unavailable. Retrying…"
    : !journey.data
    ? "Loading review findings…"
    : findings.length === 0
    ? "No review findings recorded."
    : null;
  return (
    <>
      {summary && <p class="story-status" data-findings-status>{summary}</p>}
      {findings.length > 0 && <ul class="finding-list" data-findings>{findings.map((finding) => <FindingRow key={finding.id} issueId={issueId} finding={finding} csrfToken={csrfToken} canReclassify={canReclassify} onDismissed={onDismissed} />)}</ul>}
    </>
  );
}

const ARC_BASE = 46;

/** One return drawn as up to three nested arcs from the stage that sent the item back to the stage it went to. */
function ReturnArc({ from, to, count }: { from: number; to: number; count: number }) {
  const [left, right] = from < to ? [from, to] : [to, from];
  const x = (index: number) => index * 100 + 50;
  return (
    <g>
      {Array.from({ length: Math.min(count, 3) }, (_, round) => {
        const top = ARC_BASE - 18 - round * 8;
        return <path d={`M ${x(left)} ${ARC_BASE} C ${x(left)} ${top}, ${x(right)} ${top}, ${x(right)} ${ARC_BASE}`} vector-effect="non-scaling-stroke" />;
      })}
    </g>
  );
}

/**
 * The item's own track: its stations with the time it spent at each, and the returns between them, from its Journey.
 * `tone` colours the station it is at.
 */
export function ItemTrack({ issueId, stations, children = [], tone, revision }: {
  issueId: string;
  stations: readonly TrackStation[];
  /** For a parent: how many of its children stand at each station. */
  children?: readonly number[];
  tone: ItemState;
  revision: unknown;
}) {
  const { data } = useJson<IssueJourneyViewModel>(`/api/issues/${encodeURIComponent(issueId)}/journey`, true, revision);
  const times = stationTimes(data?.transitions ?? [], Date.now());
  const index = (stageId: string) => stations.findIndex((station) => station.kind === "stage" && station.stageId === stageId);
  const arcs = returnArcs(data?.transitions ?? [])
    .map((arc) => ({ ...arc, fromIndex: index(arc.from), toIndex: index(arc.to) }))
    .filter((arc) => arc.fromIndex >= 0 && arc.toIndex >= 0);
  const name = (stageId: string) => stations.find((station) => station.stageId === stageId)?.name ?? stageId;
  const centre = (position: number) => `${((position + 0.5) / stations.length) * 100}%`;
  return (
    <section class={`item-track item-track--${tone}`} aria-label="Stages" data-item-track style={`--stations:${stations.length}`}>
      {arcs.length > 0 ? (
        <div class="item-track-returns">
          <svg viewBox={`0 0 ${stations.length * 100} ${ARC_BASE}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
            {arcs.map((arc) => <ReturnArc from={arc.fromIndex} to={arc.toIndex} count={arc.count} />)}
          </svg>
          {arcs.map((arc) => (
            <span class="item-track-return" style={`left:${centre((arc.fromIndex + arc.toIndex) / 2)}`} data-item-return={`${arc.from}:${arc.to}`}>
              {arc.count}×<span class="sr-only"> sent back from {name(arc.from)} to {name(arc.to)}</span>
            </span>
          ))}
        </div>
      ) : null}
      <ol>
        {stations.map((station, position) => {
          const spent = station.stageId === null ? undefined : times.get(station.stageId);
          const parts = children[position] ?? 0;
          return (
            <li class={`item-station item-station--${station.status}`} aria-current={station.status === "current" ? "step" : undefined} data-item-station={station.stageId ?? station.kind}>
              <span class="item-station-dot" aria-hidden="true" />
              {spent === undefined ? null : <strong class="item-station-time">{formatElapsed(spent / 1000)}</strong>}
              <span class="item-station-name">{station.name}</span>
              {parts > 0 && <span class="item-station-parts" data-station-parts>{parts === 1 ? "1 part" : `${parts} parts`}</span>}
            </li>
          );
        })}
      </ol>
      <p class="item-track-here" aria-hidden="true">{stations.find((station) => station.status === "current")?.name ?? ""}</p>
    </section>
  );
}
