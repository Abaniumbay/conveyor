// The item page's state card (#1156): one card directly under the item's track, shaped by the item's state.
// All text from the item, the Operator and agents is rendered as text.

import { Fragment } from "preact";
import { useState } from "preact/hooks";

import type { ExplanationOption, StopExplanationView } from "../core/stop-explanation";
import { reasonSummary } from "./format";
import { Icon } from "./header";
import { stateCardKind } from "./state-card-kind";
import { LocalClock, RelativeTime } from "./times";
import type { IssueCardViewModel } from "./types";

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
    </section>
  );
}

/** The card for the item's state, or nothing when it has none. */
export function StateCard({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  switch (stateCardKind(issue)) {
    case "stopped": return <StopCard issue={issue} id={id} canManage={canManage} />;
    case "paused": return <PausedCard issue={issue} id={id} canManage={canManage} />;
    case "blocked": return <BlockedCard issue={issue} id={id} />;
    case "waiting": return <WaitingCard issue={issue} id={id} />;
    default: return null;
  }
}
