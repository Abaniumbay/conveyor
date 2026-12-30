// The item page's state card (#1156): one card directly under the item's track, shaped by the item's state.
// All text from the item, the Operator and agents is rendered as text.

import { Fragment } from "preact";
import { useState } from "preact/hooks";

import type { ExplanationOption, StopExplanationView } from "../core/stop-explanation";
import { reasonSummary } from "./format";
import { Icon } from "./header";
import { stateCardKind } from "./state-card-kind";
import { LocalClock, RelativeTime } from "./times";
import type { ActiveRunViewModel, IssueCardViewModel, IssueRelationViewModel, IssueTodosViewModel, ManualGateViewModel, QuestionViewModel } from "./types";

const certaintyLabel = { certain: "Certain", likely: "Likely", unknown: "Not known", reported: "Account, not checked" } as const;

/** The headline of a stop: the cause when one is recorded, else what happened. */
function stopHeadline(issue: IssueCardViewModel): string {
  return issue.stopCause ?? issue.stopExplanation?.whatHappened ?? issue.stopHeadline ?? (issue.reason ? reasonSummary(issue.reason) : "No reason recorded");
}

/** The titles the stop holds up, opened from "Holds up N"; with nothing waiting, the summary as text. */
function HoldsUp({ explanation }: { explanation: StopExplanationView }) {
  const { waiting, summary } = explanation.holdsUp;
  if (waiting.length === 0) return <p class="state-card-holds" data-stop-part="holds-up">{summary}</p>;
  return (
    <details class="state-card-holds" data-stop-part="holds-up">
      <summary>Holds up {waiting.length}</summary>
      <ul>{waiting.map((title) => <li key={title}>{title}</li>)}</ul>
      <p>{summary}</p>
    </details>
  );
}

/**
 * The options as large choices, the recommended one chosen first, with the chosen one's action, cost and reason,
 * a note and one button; or the owner's own words instead. The choice is view state of this open card: a live redraw
 * keeps the component, so it keeps the choice. Each form has its own key, so a button a send disabled is never reused by the other.
 */
function StopChoices({ issue, explanation }: { issue: IssueCardViewModel; explanation: StopExplanationView }) {
  const options = explanation.options;
  const [chosenId, choose] = useState(() => (options.find((option) => option.recommended) ?? options[0])?.id ?? "");
  const [ownWords, setOwnWords] = useState(options.length === 0);
  const chosen: ExplanationOption | undefined = options.find((option) => option.id === chosenId) ?? options[0];
  const route = encodeURIComponent(issue.id);
  if (ownWords || !chosen) {
    return (
      <form key="answer" class="state-card-choices" data-stop-answer-form data-stop-answer-url={`/api/issues/${route}/answer`}>
        <label for={`${issue.id}-stop-answer`}>Your answer</label>
        <textarea id={`${issue.id}-stop-answer`} name="text" rows={3} maxLength={4000} />
        <div class="state-card-submit">
          <button type="submit" class="action-button" data-stop-submit>Send answer</button>
          {options.length > 0 && <button type="button" class="link-button" onClick={() => setOwnWords(false)}>Back to the options</button>}
        </div>
      </form>
    );
  }
  return (
    <form key="choose" class="state-card-choices" data-choose-form data-choose-url={`/api/issues/${route}/choose`}>
      {explanation.retryAt && <p class="state-card-retry">Retries at <LocalClock value={explanation.retryAt} /></p>}
      <fieldset class="stop-choices">
        <legend class="sr-only">Options</legend>
        {options.map((option) => (
          <label key={option.id} class={option.recommended ? "stop-choice stop-choice--recommended" : "stop-choice"} data-stop-option={option.id}>
            <input type="radio" name="optionId" value={option.id} checked={option.id === chosen.id} onChange={() => choose(option.id)} />
            <Icon name={option.kind} />
            <span><strong>{option.label}</strong>{option.recommended && <small data-stop-recommended>Recommended</small>}</span>
          </label>
        ))}
      </fieldset>
      {options.map((option) => (
        <p key={option.id} class="stop-choice-detail" data-stop-option-detail={option.id} hidden={option.id !== chosen.id}>
          {option.action} <strong>Cost:</strong> {option.cost}
          {option.recommendedReason && <> <strong>Why this one:</strong> {option.recommendedReason}</>}
        </p>
      ))}
      <label class="sr-only" for={`${issue.id}-stop-note`}>Note for the agent, optional</label>
      <textarea id={`${issue.id}-stop-note`} name="note" rows={1} maxLength={4000} placeholder="Note for the agent, optional" />
      <div class="state-card-submit">
        <button type="submit" class="action-button" data-stop-submit>{chosen.label}</button>
        <button type="button" class="link-button" onClick={() => setOwnWords(true)}>Answer in my own words</button>
      </div>
    </form>
  );
}

/** A stopped item: the cause, what happened, why with its certainty and who acts; then the options for a person who may act. */
function StopCard({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  const explanation = issue.stopExplanation;
  return (
    <section class="state-card state-card--stopped" data-state-card="stopped" aria-labelledby={`${id}-state`} {...(explanation ? { "data-stop-explanation": true, "data-stop-source": explanation.source } : {})}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>{stopHeadline(issue)}</h3>
        {explanation ? <Fragment>
          <p data-stop-part="what-happened">{explanation.whatHappened}</p>
          <p><strong>{explanation.source === "operator" ? "The Operator says:" : "Why:"}</strong> <span data-stop-part="why">{explanation.why}</span> <span class="stop-certainty">({certaintyLabel[explanation.certainty]})</span></p>
          <p data-stop-part="who-acts">{explanation.whoActs}</p>
        </Fragment> : <p>{issue.reason ? issue.stopHeadline ?? reasonSummary(issue.reason) : "Conveyor received a stopped state, but no reason was recorded. Add the concrete blocker and required action in Conversation before resuming this item."}</p>}
        {issue.stoppedRollup && <p>Children can keep running while this parent waits.</p>}
        <div class="state-card-links">
          {issue.reason && <button type="button" class="link-button" data-full-result-open={`${id}-full-result`} aria-haspopup="dialog">Full result</button>}
          {explanation && <HoldsUp explanation={explanation} />}
        </div>
      </div>
      {explanation && explanation.options.length > 0 && !canManage && <ol class="state-card-side stop-options">
        {explanation.options.map((option) => (
          <li key={option.id} class="stop-option" data-stop-option={option.id}>
            <strong>{option.label}</strong>{option.recommended && <small data-stop-recommended> Recommended</small>} <span>{option.action}</span>
          </li>
        ))}
      </ol>}
      {canManage && explanation && <div class="state-card-side">
        <StopChoices issue={issue} explanation={explanation} />
        <span role="status" aria-live="polite" data-stop-status />
      </div>}
    </section>
  );
}

function PausedCard({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  return (
    <section class="state-card state-card--outline" data-state-card="paused" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>{issue.paused ? "Paused" : "Repository paused"}</h3>
        {!issue.paused && <p>Every item of this repository waits until the repository is resumed.</p>}
      </div>
      {canManage && issue.resumable && <form class="retry-form state-card-side state-card-resume" data-resume-form data-resume-url={`/api/issues/${encodeURIComponent(issue.id)}/resume`}>
        <button type="submit" class="action-button" data-resume-submit>Resume</button>
        <span role="status" aria-live="polite" data-resume-status />
      </form>}
    </section>
  );
}

function BlockedCard({ issue, id }: { issue: IssueCardViewModel; id: string }) {
  const open = issue.dependencies.filter((dependency) => !dependency.satisfied);
  return (
    <section class="state-card state-card--blocked" data-state-card="blocked" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>Blocked by {open.map((dependency) => dependency.number).join(", ")}</h3>
        <ul class="state-card-list">
          {open.map((dependency) => (
            <li key={dependency.id}>
              <a href={`/issues/${encodeURIComponent(dependency.repository)}/${dependency.number}`}>{dependency.repository}:#{dependency.number}</a> {dependency.title}
              {dependency.state && <span class="state-card-note"> · {dependency.state}</span>}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function WaitingCard({ issue, id }: { issue: IssueCardViewModel; id: string }) {
  const waiting = issue.waiting;
  if (!waiting) return null;
  return (
    <section class="state-card state-card--outline" data-state-card="waiting" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>{waiting.missing === undefined ? waiting.reason : "Waiting for a worker"}</h3>
        {waiting.missing !== undefined && <p>{waiting.missing}</p>}
        <dl class="state-card-figures">
          <div><dt>So far</dt><dd><RelativeTime value={waiting.since} /></dd></div>
          {waiting.nextCheckAt && <div><dt>Next check</dt><dd><LocalClock value={waiting.nextCheckAt} /></dd></div>}
          {waiting.deadline && <div><dt>Gives up</dt><dd><LocalClock value={waiting.deadline} /></dd></div>}
        </dl>
      </div>
      <RunningChecks issue={issue} />
    </section>
  );
}

/** How a check's state is drawn as a block: like a todo, and any state not listed here as a failure. */
const CHECK_BLOCKS: Record<string, string> = { passed: "done", running: "in_progress", queued: "pending", skipped: "skipped" };

/** While checks run, one block per check of each running indicator, with its progress. */
function RunningChecks({ issue }: { issue: IssueCardViewModel }) {
  const running = issue.indicators.filter((indicator) => indicator.state === "running" && indicator.entries.length > 0);
  if (running.length === 0) return null;
  return (
    <div class="state-card-side todo-progress">
      {running.map((indicator) => (
        <div key={indicator.id} data-state-checks={indicator.id}>
          <p>{indicator.label} · {indicator.progress}</p>
          <ol class="todo-blocks" aria-label={`${indicator.label}: ${indicator.detail}`}>
            {indicator.entries.map((entry) => <li key={entry.name} class={`todo-block todo-block--${CHECK_BLOCKS[entry.state] ?? "failed"}`} title={`${entry.name}: ${entry.state}`} data-check-block={entry.state} />)}
          </ol>
        </div>
      ))}
    </div>
  );
}

const humanize = (value: string): string => value.replaceAll(/[-_]+/g, " ").replace(/^\w/, (first) => first.toUpperCase());

/** The answer form of an agent's question: its options, a free answer when allowed, and Answer; the recorded error replaces it. */
export function QuestionAnswerForm({ question, csrfToken }: { question: QuestionViewModel; csrfToken: string }) {
  if (question.answerError) return <p role="alert">{question.answerError}</p>;
  return (
    <form method="post" action={`/questions/${encodeURIComponent(question.id)}/answer`} data-answer-form>
      <input type="hidden" name="csrf" value={csrfToken} />
      <div class="question-answer-fields">
        {question.options.length > 0 && <fieldset class="question-options">
          <legend>Choose an answer</legend>
          {question.options.map((option, optionIndex) => (
            <label class="option" key={option.id}>
              <input type="radio" name="answer" value={option.id} data-answer-choice required={!question.allowFreeText && optionIndex === 0} />
              <span class="option-copy"><span>{option.label}</span>{option.description !== undefined && <span class="option-description">{option.description}</span>}</span>
            </label>
          ))}
        </fieldset>}
        {question.allowFreeText && <label class="free-text">Or write your own answer<input name="freeText" data-answer-free-text /></label>}
      </div>
      <button class="answer-button action-button action-button--secondary" type="submit">Answer</button>
      <p class="answer-status" role="status" data-answer-status />
    </form>
  );
}

/** Why a person must approve, the matched files, the change request, and the Approve button (or who may press it). */
export function ApprovalBody({ issue, approval, canManage, csrfToken }: { issue: Pick<IssueCardViewModel, "id">; approval: NonNullable<IssueCardViewModel["approval"]>; canManage: boolean; csrfToken: string }) {
  return (
    <Fragment>
      <span class="approval-reason" data-approval-reason>{approval.reason}</span>
      {approval.paths.length > 0 && <ul class="approval-paths" aria-label="Protected files changed">{approval.paths.map((path) => <li key={path}><code>{path}</code></li>)}</ul>}
      {approval.changeUrl && <span class="approval-change"><a href={approval.changeUrl} target="_blank" rel="noopener noreferrer">Open the change request ↗</a>{approval.headSha && <code class="approval-head"> {approval.headSha.slice(0, 7)}</code>}</span>}
      {canManage
        ? <div class="manual-gate-actions approval-actions">
          <form method="post" action="/manual-gates/approve" data-manual-gate-form>
            <input type="hidden" name="csrf" value={csrfToken} />
            <input type="hidden" name="issueId" value={issue.id} />
            <input type="hidden" name="stageId" value={approval.stageId} />
            {approval.gateId !== null && <input type="hidden" name="gateId" value={approval.gateId} />}
            {approval.headSha !== undefined && <input type="hidden" name="headSha" value={approval.headSha} />}
            <button type="submit" class="approval-approve action-button action-button--primary">Approve</button>
          </form>
          <p class="manual-gate-status" role="status" data-manual-gate-status />
        </div>
        : <span class="approval-notice">A superuser must approve this item.</span>}
    </Fragment>
  );
}

/** Done for a waiting Follow-ups acknowledgement, sent as the gate's approval. */
export function FollowUpDoneForm({ issueId, gate, csrfToken }: { issueId: string; gate: ManualGateViewModel; csrfToken: string }) {
  return (
    <form method="post" action="/manual-gates/approve" data-manual-gate-form>
      <input type="hidden" name="csrf" value={csrfToken} />
      <input type="hidden" name="issueId" value={issueId} />
      <input type="hidden" name="stageId" value={gate.stageId} />
      {gate.gateId !== null && <input type="hidden" name="gateId" value={gate.gateId} />}
      <button type="submit" class="manual-gate-approve action-button action-button--secondary">Done</button>
    </form>
  );
}

/** The item's waiting Follow-ups acknowledgement, if it has one. */
export function waitingFollowUp(issue: Pick<IssueCardViewModel, "manualGates">): ManualGateViewModel | undefined {
  return issue.manualGates?.find((gate) => gate.kind === "follow-up" && gate.waiting);
}

function QuestionCard({ id, question, canManage, csrfToken }: { id: string; question: QuestionViewModel; canManage: boolean; csrfToken: string }) {
  return (
    <section class="state-card state-card--needs" data-state-card="question" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>{question.prompt}</h3>
        <p>{question.reason}</p>
      </div>
      <div class="state-card-side">
        {canManage ? <QuestionAnswerForm question={question} csrfToken={csrfToken} /> : <p class="approval-notice">A superuser must answer.</p>}
      </div>
    </section>
  );
}

/** The approval's headline names what it lets the item do. */
export function approvalHeadline(issue: Pick<IssueCardViewModel, "stage" | "stageBadge">, approval: NonNullable<IssueCardViewModel["approval"]>): string {
  if (approval.kind === "protected-paths") return "Approve protected files";
  const stage = approval.stageId === issue.stage && issue.stageBadge ? issue.stageBadge.name : humanize(approval.stageId);
  return approval.kind === "entry" ? `Approve to start ${stage}` : `Approve to leave ${stage}`;
}

function ApprovalCard({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  const approval = issue.approval;
  if (!approval) return null;
  return (
    <section class="state-card state-card--needs" data-state-card="approval" data-approval-banner aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>{approvalHeadline(issue, approval)}</h3>
        <ApprovalBody issue={issue} approval={approval} canManage={canManage} csrfToken={issue.csrfToken ?? ""} />
      </div>
    </section>
  );
}

function FollowUpCard({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  const gate = waitingFollowUp(issue);
  if (!gate) return null;
  return (
    <section class="state-card state-card--needs" data-state-card="follow-up" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <h3 id={`${id}-state`}>Follow-ups to do</h3>
        {gate.notes && gate.notes.length > 0 && <ul class="state-card-list">{gate.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
      </div>
      {canManage && <div class="state-card-side manual-gate-actions">
        <FollowUpDoneForm issueId={issue.id} gate={gate} csrfToken={issue.csrfToken ?? ""} />
        <p class="manual-gate-status" role="status" data-manual-gate-status />
      </div>}
    </section>
  );
}

/** Up to this many todos are drawn one block each; a longer list is one bar. */
const TODO_BLOCKS = 20;

function TodoProgress({ todos }: { todos: IssueTodosViewModel }) {
  const label = `${todos.finished} of ${todos.total} done${todos.skipped > 0 ? `, ${todos.skipped} skipped` : ""}`;
  return (
    <div class="state-card-side todo-progress" data-todo-progress>
      <p>{label}</p>
      {todos.items.length > TODO_BLOCKS
        ? <div class="todo-bar" role="img" aria-label={label}><span style={{ width: `${Math.round((todos.finished / Math.max(todos.total, 1)) * 100)}%` }} /></div>
        : <ol class="todo-blocks" aria-label={label}>{todos.items.map((item) => <li key={item.id} class={`todo-block todo-block--${item.status}`} title={item.text} data-todo-block={item.status} />)}</ol>}
    </div>
  );
}

/** The run's agent, its time and machine, the todo in progress, and one block per todo. */
function WorkingCard({ issue, id, run }: { issue: IssueCardViewModel; id: string; run: ActiveRunViewModel | undefined }) {
  const todos = issue.todos && issue.todos.total > 0 ? issue.todos : null;
  const agent = run?.agent ?? null;
  return (
    <section class="state-card state-card--working" data-state-card="working" aria-labelledby={`${id}-state`}>
      <div class="state-card-main">
        <p class="state-card-run">
          <span class="state-card-badge" aria-hidden="true">{agent ? agent.slice(0, 1).toUpperCase() : "⚙"}</span>
          <strong>{agent ?? "Conveyor"}</strong>
          {run && <> · <RelativeTime value={run.startedAt} /></>}
          {run?.machine && run.machine !== "coordinator" && <> · on {run.machine}</>}
        </p>
        <h3 id={`${id}-state`}>{todos?.current ?? issue.activity ?? "Working"}</h3>
      </div>
      {todos && <TodoProgress todos={todos} />}
    </section>
  );
}

/** A parent's children: how many are done, then each with its mark, number, title and stage. */
export function ChildrenCard({ issue, id }: { issue: IssueCardViewModel; id: string }) {
  if (issue.children.length === 0 || issue.state === "done") return null;
  const done = issue.children.filter((child) => child.satisfied).length;
  return (
    <section class="state-card state-card--outline" data-state-card="parent" aria-labelledby={`${id}-children`}>
      <div class="state-card-main">
        <h3 id={`${id}-children`}>{done} of {issue.children.length} parts done</h3>
        <ul class="state-card-list state-card-children">{issue.children.map((child) => <ChildRow key={child.id} child={child} />)}</ul>
      </div>
    </section>
  );
}

function ChildRow({ child }: { child: IssueRelationViewModel }) {
  return (
    <li data-child={child.number}>
      <span class={`child-mark child-mark--${child.satisfied ? "done" : child.signal ?? "wait"}`} aria-label={child.satisfied ? "Done" : child.state ?? "Open"} role="img">{child.satisfied ? "✓" : child.signal === "stop" ? "■" : child.signal === "run" ? "●" : "○"}</span>
      <a href={`/issues/${encodeURIComponent(child.repository)}/${child.number}`}>#{child.number}</a> {child.title}
      {child.station && <><ChildTrack index={child.station.index} count={child.station.count} /><span class="state-card-note">{child.station.name}</span></>}
    </li>
  );
}

/** A child's small track: one dot per station, filled up to the child's own. */
function ChildTrack({ index, count }: { index: number; count: number }) {
  return (
    <span class="child-track" aria-hidden="true">
      {Array.from({ length: count }, (_, position) => <span key={position} class={`child-track-dot${position < index ? " child-track-dot--passed" : position === index ? " child-track-dot--here" : ""}`} />)}
    </span>
  );
}

/** What the live page knows besides the item: the agent's open question for it and its run. */
export interface StateCardLive {
  question?: QuestionViewModel;
  run?: ActiveRunViewModel;
}

/** The card for the item's state, or nothing when it has none. */
export function StateCard({ issue, id, canManage, live = {} }: { issue: IssueCardViewModel; id: string; canManage: boolean; live?: StateCardLive }) {
  switch (stateCardKind(issue, live.question !== undefined)) {
    case "question": return live.question ? <QuestionCard id={id} question={live.question} canManage={canManage} csrfToken={issue.csrfToken ?? ""} /> : null;
    case "approval": return <ApprovalCard issue={issue} id={id} canManage={canManage} />;
    case "follow-up": return <FollowUpCard issue={issue} id={id} canManage={canManage} />;
    case "stopped": return <StopCard issue={issue} id={id} canManage={canManage} />;
    case "paused": return <PausedCard issue={issue} id={id} canManage={canManage} />;
    case "blocked": return <BlockedCard issue={issue} id={id} />;
    case "working": return <WorkingCard issue={issue} id={id} run={live.run} />;
    case "waiting": return <WaitingCard issue={issue} id={id} />;
    default: return null;
  }
}
