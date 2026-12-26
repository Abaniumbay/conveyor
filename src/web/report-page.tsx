// The Reports view: delivery, usage and time per repository, month, stage and item. Charts are plain
// HTML bars (one series, one hue each) with a focusable tooltip; every chart sits beside a table of
// the same numbers.

import { STOP_CAUSES } from "../core/stop-cause";
import type { DeliveryDrilldown, DeliveryEntry, DeliveryShare, ReportFindingCountRow, ReportItemRow, ReportPeriod, ReportTotals, ReportViewModel } from "./types";

export const REPORT_PERIOD_VALUES: readonly ReportPeriod[] = ["7d", "30d", "90d", "12m", "all"];

const PERIOD_LABELS: Record<ReportPeriod, string> = { "7d": "7 days", "30d": "30 days", "90d": "90 days", "12m": "12 months", all: "All time" };

export function reportHref(repository: string | null, period: ReportPeriod): string {
  const base = repository ? `/reports/${encodeURIComponent(repository)}` : "/reports";
  return `${base}?period=${period}`;
}

/** The address of the Reports page for chosen dates (`YYYY-MM-DD`, both included). */
export function reportDatesHref(repository: string | null, from: string, to: string): string {
  const base = repository ? `/reports/${encodeURIComponent(repository)}` : "/reports";
  return `${base}?from=${from}&to=${to}`;
}

/** The scope of the page as query parameters, for links that keep it. */
function scopeQuery(report: ReportViewModel): string {
  return report.range ? `from=${report.range.from}&to=${report.range.to}` : `period=${report.period}`;
}

/** The address that opens the items or stops behind a delivery figure, in the page's scope. */
export function drilldownHref(report: ReportViewModel, figure: string, value?: string): string {
  const base = report.repository ? `/reports/${encodeURIComponent(report.repository)}` : "/reports";
  return `${base}?${scopeQuery(report)}&figure=${encodeURIComponent(figure)}${value === undefined ? "" : `&value=${encodeURIComponent(value)}`}`;
}

function issueHref(repository: string, number: number): string {
  return `/issues/${encodeURIComponent(repository)}/${number}`;
}

export function formatCompact(value: number): string {
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (value >= size) {
      const scaled = value / size;
      return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1)}${unit}`;
    }
  }
  return String(Math.round(value));
}

/** A duration at a glance: 45 s, 12 min, 3.4 h, 2.1 d. */
export function formatSpan(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1_000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / 86_400_000).toFixed(1)} d`;
}

const orDash = <T,>(value: T | null, format: (value: T) => string) => (value === null ? "–" : format(value));
const percent = (value: number) => `${Math.round(value * 100)}%`;
const tokensOf = (totals: Pick<ReportTotals, "inputTokens" | "outputTokens">) => totals.inputTokens + totals.outputTokens;

function Tile({ label, value, detail }: { label: string; value: string; detail?: string | undefined }) {
  return (
    <div class="report-tile">
      <dt>{label}</dt>
      <dd><span class="report-tile-value">{value}</span>{detail && <span class="report-tile-detail">{detail}</span>}</dd>
    </div>
  );
}

function Kpis({ totals }: { totals: ReportTotals }) {
  const tokens = tokensOf(totals);
  return (
    <dl class="report-kpis" aria-label="Headline figures">
      <Tile label="Items delivered" value={String(totals.delivered)} detail={`${totals.inProgress} in progress`} />
      <Tile label="Tokens" value={formatCompact(tokens)} detail={totals.inputTokens > 0 ? `${percent(totals.cachedTokens / totals.inputTokens)} of input cached` : undefined} />
      <Tile label="Runs" value={String(totals.runs)} detail={totals.failedRuns > 0 ? `${totals.failedRuns} did not succeed` : undefined} />
      <Tile label="Agent time" value={formatSpan(totals.agentMs)} />
      <Tile label="Tokens per item" value={orDash(totals.avgTokensPerItem, formatCompact)} detail={orDash(totals.avgRunsPerItem, (runs) => `${runs.toFixed(1)} runs`)} />
      <Tile label="Lead time per item" value={orDash(totals.avgLeadMs, formatSpan)} detail="enrolled to done" />
      <Tile label="Waiting for you per item" value={orDash(totals.avgWaitingForYouMs, formatSpan)} detail="while stopped" />
      <Tile label="First-pass rate" value={orDash(totals.firstPassRate, percent)} detail={orDash(totals.avgReturnsPerItem, (returns) => `${returns.toFixed(1)} returns per item`)} />
    </dl>
  );
}

interface Bar { label: string; value: number; display: string; tip?: string }

/** Horizontal bars, one series: label, bar, value at the tip. */
function BarChart({ title, caption, bars }: { title: string; caption?: string; bars: readonly Bar[] }) {
  const max = Math.max(...bars.map((bar) => bar.value), 0);
  return (
    <figure class="report-chart">
      <figcaption><strong>{title}</strong>{caption && <span>{caption}</span>}</figcaption>
      {bars.length === 0 || max === 0
        ? <p class="report-empty">Nothing recorded in this period.</p>
        : (
          <ol class="report-bars">
            {bars.map((bar) => (
              <li key={bar.label}>
                <span class="report-bar-label">{bar.label}</span>
                <span class="report-bar-track">
                  {bar.value > 0 && <span class="report-bar" style={`width:${Math.max(1, (bar.value / max) * 100)}%`} tabIndex={0} role="img" data-tip={bar.tip ?? `${bar.label}: ${bar.display}`} aria-label={bar.tip ?? `${bar.label}: ${bar.display}`} />}
                </span>
                <span class="report-bar-value">{bar.display}</span>
              </li>
            ))}
          </ol>
        )}
    </figure>
  );
}

/** Columns over time, one series, with three hairline gridlines and the value on each cap. */
function ColumnChart({ title, caption, columns, format }: { title: string; caption?: string; columns: readonly Bar[]; format: (value: number) => string }) {
  const max = Math.max(...columns.map((column) => column.value), 0);
  const ticks = max === 0 ? [] : [max, max / 2, 0];
  return (
    <figure class="report-chart">
      <figcaption><strong>{title}</strong>{caption && <span>{caption}</span>}</figcaption>
      {columns.length === 0 || max === 0
        ? <p class="report-empty">Nothing recorded in this period.</p>
        : (
          <div class="report-columns-frame">
            <ol class="report-ticks" aria-hidden="true">{ticks.map((tick) => <li key={tick}>{format(tick)}</li>)}</ol>
            <ol class="report-columns">
              {columns.map((column) => (
                <li key={column.label}>
                  <span class="report-column-plot">
                    {column.value > 0 && (
                      <span class="report-column" style={`height:${Math.max(1, (column.value / max) * 100)}%`} tabIndex={0} role="img" data-tip={column.tip ?? `${column.label}: ${column.display}`} aria-label={column.tip ?? `${column.label}: ${column.display}`}>
                        <span class="report-column-value">{column.display}</span>
                      </span>
                    )}
                  </span>
                  <span class="report-column-label">{column.label}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
    </figure>
  );
}

function monthLabel(month: string): string {
  const [year, number] = month.split("-");
  const name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(number) - 1] ?? month;
  return `${name} ${year}`;
}

function Filters({ report }: { report: ReportViewModel }) {
  const preset = (period: ReportPeriod) => report.range === null && period === report.period;
  return (
    <div class="report-filters">
      <nav aria-label="Period">
        {(Object.keys(PERIOD_LABELS) as ReportPeriod[]).map((period) => (
          <a key={period} href={reportHref(report.repository, period)} class={preset(period) ? "report-chip report-chip--active" : "report-chip"} aria-current={preset(period) ? "page" : undefined}>{PERIOD_LABELS[period]}</a>
        ))}
      </nav>
      <form class="report-dates" method="get" action={report.repository ? `/reports/${encodeURIComponent(report.repository)}` : "/reports"} aria-label="Dates">
        <label>From <input type="date" name="from" value={report.range?.from ?? ""} required /></label>
        <label>To <input type="date" name="to" value={report.range?.to ?? ""} required /></label>
        <button type="submit" class={report.range ? "report-chip report-chip--active" : "report-chip"}>Show dates</button>
      </form>
      <nav aria-label="Repository">
        <a href={reportHref(null, report.period)} class={report.repository === null ? "report-chip report-chip--active" : "report-chip"} aria-current={report.repository === null ? "page" : undefined}>All repositories</a>
        {report.repositories.map((repository) => (
          <a key={repository} href={reportHref(repository, report.period)} class={repository === report.repository ? "report-chip report-chip--active" : "report-chip"} aria-current={repository === report.repository ? "page" : undefined}>{repository}</a>
        ))}
      </nav>
    </div>
  );
}

function RepositoryTable({ report }: { report: ReportViewModel }) {
  return (
    <section class="report-section" aria-labelledby="report-repositories">
      <h3 id="report-repositories">By repository</h3>
      <div class="report-table-wrap" role="group" aria-labelledby="report-repositories" tabIndex={0}>
        <table class="report-table">
          <thead><tr><th scope="col">Repository</th><th scope="col">Delivered</th><th scope="col">In progress</th><th scope="col">Runs</th><th scope="col">Tokens</th><th scope="col">Agent time</th><th scope="col">Tokens per item</th><th scope="col">Lead time per item</th><th scope="col">Returns per item</th><th scope="col">First pass</th></tr></thead>
          <tbody>
            {report.byRepository.map((row) => (
              <tr key={row.id}>
                <th scope="row"><a href={reportHref(row.id, report.period)}>{row.id}</a></th>
                <td>{row.delivered}</td><td>{row.inProgress}</td><td>{row.runs}</td>
                <td>{formatCompact(tokensOf(row))}</td><td>{formatSpan(row.agentMs)}</td>
                <td>{orDash(row.avgTokensPerItem, formatCompact)}</td><td>{orDash(row.avgLeadMs, formatSpan)}</td>
                <td>{orDash(row.avgReturnsPerItem, (value) => value.toFixed(1))}</td><td>{orDash(row.firstPassRate, percent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Machines({ report }: { report: ReportViewModel }) {
  return (
    <section class="report-section" aria-labelledby="report-machines">
      <h3 id="report-machines">By machine</h3>
      {report.byMachine.length === 0
        ? <p class="report-empty">Nothing recorded in this period.</p>
        : (
          <div class="report-table-wrap" role="group" aria-labelledby="report-machines" tabIndex={0}>
            <table class="report-table report-table--machines">
              <thead><tr><th scope="col">Machine</th><th scope="col">Steps</th><th scope="col">Run time</th><th scope="col">Failed</th><th scope="col">Lost with the worker</th><th scope="col">Average wait for a worker</th></tr></thead>
              <tbody>
                {report.byMachine.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.name}</th>
                    <td data-label="Steps">{row.steps}</td><td data-label="Run time">{formatSpan(row.runMs)}</td>
                    <td data-label="Failed">{percent(row.failedShare)}</td><td data-label="Lost with the worker">{percent(row.lostShare)}</td>
                    <td data-label="Average wait for a worker">{orDash(row.avgWaitMs, formatSpan)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

function Weeks({ report }: { report: ReportViewModel }) {
  return (
    <section class="report-section" aria-labelledby="report-weeks">
      <h3 id="report-weeks">By week</h3>
      {report.byWeek.length === 0
        ? <p class="report-empty">No item was delivered in this period.</p>
        : (
          <div class="report-table-wrap" role="group" aria-labelledby="report-weeks" tabIndex={0}>
            <table class="report-table">
              <thead><tr><th scope="col">Week</th><th scope="col">Delivered</th><th scope="col">First-pass rate</th><th scope="col">Average returns per item</th></tr></thead>
              <tbody>
                {report.byWeek.map((row) => (
                  <tr key={row.week}><th scope="row">{row.week}</th><td>{row.delivered}</td><td>{percent(row.firstPassRate)}</td><td>{row.avgReturnsPerItem.toFixed(1)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

function Months({ report }: { report: ReportViewModel }) {
  const months = report.byMonth;
  return (
    <section class="report-section" aria-labelledby="report-months">
      <h3 id="report-months">By month</h3>
      <div class="report-chart-row">
        <ColumnChart title="Items delivered" columns={months.map((row) => ({ label: monthLabel(row.month), value: row.delivered, display: String(row.delivered) }))} format={(value) => String(Math.round(value))} />
        <ColumnChart title="Tokens" caption="input and output" columns={months.map((row) => ({ label: monthLabel(row.month), value: row.tokens, display: formatCompact(row.tokens) }))} format={formatCompact} />
        <ColumnChart title="Tokens per delivered item" columns={months.flatMap((row) => row.avgTokensPerItem === null ? [] : [{ label: monthLabel(row.month), value: row.avgTokensPerItem, display: formatCompact(row.avgTokensPerItem) }])} format={formatCompact} />
      </div>
      <div class="report-table-wrap" role="group" aria-labelledby="report-months" tabIndex={0}>
        <table class="report-table">
          <thead><tr><th scope="col">Month</th><th scope="col">Delivered</th><th scope="col">Runs</th><th scope="col">Tokens</th><th scope="col">Agent time</th><th scope="col">Tokens per item</th><th scope="col">Lead time per item</th></tr></thead>
          <tbody>
            {months.map((row) => (
              <tr key={row.month}>
                <th scope="row">{monthLabel(row.month)}</th><td>{row.delivered}</td><td>{row.runs}</td><td>{formatCompact(row.tokens)}</td>
                <td>{formatSpan(row.agentMs)}</td><td>{orDash(row.avgTokensPerItem, formatCompact)}</td><td>{orDash(row.avgLeadMs, formatSpan)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function TimeAndStages({ report }: { report: ReportViewModel }) {
  const totals = report.totals;
  const phases: Bar[] = totals.avgLeadMs === null ? [] : [
    { label: "Agents working", value: totals.avgAgentMs ?? 0, display: formatSpan(totals.avgAgentMs ?? 0) },
    { label: "Waiting on CI and checks", value: totals.avgChecksWaitMs ?? 0, display: formatSpan(totals.avgChecksWaitMs ?? 0) },
    { label: "Waiting for you", value: totals.avgWaitingForYouMs ?? 0, display: formatSpan(totals.avgWaitingForYouMs ?? 0) },
    { label: "Queued and other", value: totals.avgQueuedMs ?? 0, display: formatSpan(totals.avgQueuedMs ?? 0) },
  ];
  return (
    <section class="report-section" aria-labelledby="report-time">
      <h3 id="report-time">Where the time and tokens go</h3>
      <div class="report-chart-row">
        <BarChart title="Time per delivered item" caption={orDash(totals.avgLeadMs, (lead) => `average lead time ${formatSpan(lead)}`)} bars={phases} />
        <BarChart title="Tokens by stage" bars={report.byStage.map((stage) => ({ label: stage.name, value: stage.tokens, display: formatCompact(stage.tokens) }))} />
        <BarChart title="Agent time by stage" bars={report.byStage.map((stage) => ({ label: stage.name, value: stage.agentMs, display: formatSpan(stage.agentMs) }))} />
      </div>
      <div class="report-table-wrap" role="group" aria-labelledby="report-time" tabIndex={0}>
        <table class="report-table">
          <thead><tr><th scope="col">Stage</th><th scope="col">Runs</th><th scope="col">Did not succeed</th><th scope="col">Tokens</th><th scope="col">Agent time</th><th scope="col">Average run</th></tr></thead>
          <tbody>
            {report.byStage.map((stage) => (
              <tr key={stage.id}>
                <th scope="row">{stage.name}</th><td>{stage.runs}</td><td>{stage.failedRuns}</td><td>{formatCompact(stage.tokens)}</td>
                <td>{formatSpan(stage.agentMs)}</td><td>{orDash(stage.avgRunMs, formatSpan)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function stateLabel(item: ReportItemRow): string {
  if (item.state === "done") return "Done";
  return item.state.replaceAll(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function Items({ report }: { report: ReportViewModel }) {
  return (
    <section class="report-section" aria-labelledby="report-items">
      <h3 id="report-items">Items</h3>
      {report.items.length === 0
        ? <p class="report-empty">No item was active in this period.</p>
        : (
          <div class="report-table-wrap" role="group" aria-labelledby="report-items" tabIndex={0}>
            <table class="report-table report-table--items">
              <thead><tr><th scope="col">Item</th><th scope="col">State</th><th scope="col">Lead time</th><th scope="col">Agent time</th><th scope="col">Waiting on checks</th><th scope="col">Waiting for you</th><th scope="col">Runs</th><th scope="col">Tokens</th><th scope="col">Returns</th><th scope="col">Stops</th></tr></thead>
              <tbody>
                {report.items.map((item) => (
                  <tr key={item.number}>
                    <th scope="row"><a href={issueHref(item.repository, item.number)}>#{item.number}</a> <span class="report-item-title">{item.title}</span></th>
                    <td>{stateLabel(item)}</td><td>{orDash(item.leadMs, formatSpan)}</td><td>{formatSpan(item.agentMs)}</td>
                    <td>{formatSpan(item.checksWaitMs)}</td><td>{formatSpan(item.waitingForYouMs)}</td><td>{item.runs}</td>
                    <td>{formatCompact(item.tokens)}</td><td>{item.returns}</td><td>{item.stops}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

function FindingCounts({ id, title, label, rows }: { id: string; title: string; label: string; rows: readonly ReportFindingCountRow[] }) {
  return (
    <div class="report-table-wrap" role="group" aria-labelledby={id} tabIndex={0}>
      <table class="report-table report-table--findings">
        <caption id={id}>{title}</caption>
        <thead><tr><th scope="col">{label}</th><th scope="col">Findings</th></tr></thead>
        <tbody>{rows.map((row) => <tr key={row.key}><th scope="row">{row.key}</th><td>{row.count}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function Findings({ report }: { report: ReportViewModel }) {
  const findings = report.findings;
  return (
    <section class="report-section" aria-labelledby="report-findings">
      <h3 id="report-findings">Review findings</h3>
      {findings.total === 0
        ? <p class="report-empty">No review findings{report.repository ? ` for ${report.repository}` : ""} in this period.</p>
        : (
          <>
            <p class="report-notes">{findings.total} {findings.total === 1 ? "finding" : "findings"} across {findings.reviewRounds} review {findings.reviewRounds === 1 ? "round" : "rounds"}. Each counts once by its stored type; a type's share is the review rounds that raised at least one finding of it.</p>
            <div class="report-table-wrap" role="group" aria-labelledby="report-finding-types" tabIndex={0}>
              <table class="report-table report-table--findings">
                <caption id="report-finding-types">By type</caption>
                <thead><tr><th scope="col">Type</th><th scope="col">Findings</th><th scope="col">Rounds</th><th scope="col">Share of rounds</th></tr></thead>
                <tbody>
                  {findings.byType.map((row) => (
                    <tr key={row.type}><th scope="row">{row.type}</th><td>{row.findings}</td><td>{row.rounds}</td><td>{orDash(row.share, percent)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div class="report-chart-row">
              {report.repository === null && <FindingCounts id="report-finding-repositories" title="By repository" label="Repository" rows={findings.byRepository} />}
              <FindingCounts id="report-finding-authors" title="By author" label="Author" rows={findings.byAuthor} />
              <FindingCounts id="report-finding-weeks" title="By UTC ISO week" label="Week" rows={findings.byWeek} />
            </div>
          </>
        )}
    </section>
  );
}

const UNAVAILABLE = "Unavailable";
const sharePercent = (value: DeliveryShare) => (value.share === null ? UNAVAILABLE : percent(value.share));

function Delivery({ report, csrfToken, canCorrect }: { report: ReportViewModel; csrfToken: string; canCorrect: boolean }) {
  const delivery = report.delivery;
  const change = delivery.changePoints;
  const href = (figure: string, value?: string) => drilldownHref(report, figure, value);
  return (
    <section class="report-section" aria-labelledby="report-delivery">
      <h3 id="report-delivery">Delivery without help</h3>
      <dl class="report-kpis" aria-label="Delivery without help">
        <div class="report-tile">
          <dt>Merged without a stop</dt>
          <dd>
            <span class="report-tile-value">{sharePercent(delivery.stopFree)}</span>
            <span class="report-tile-detail"><a href={href("stop-free")}>{delivery.stopFree.count}</a> of <a href={href("cohort")}>{delivery.stopFree.of}</a> merged items</span>
          </dd>
        </div>
        <Tile label="Target" value={`${delivery.target}%`} />
        <div class="report-tile">
          <dt>Change from the previous period</dt>
          <dd>
            <span class="report-tile-value">{change === null ? UNAVAILABLE : `${change > 0 ? "+" : ""}${change} pp`}</span>
            {delivery.previous !== null && <span class="report-tile-detail"><a href={href("comparison")}>Previous period: {sharePercent(delivery.previous)}</a></span>}
          </dd>
        </div>
        <div class="report-tile">
          <dt>Merged without a person</dt>
          <dd>
            <span class="report-tile-value">{sharePercent(delivery.withoutPerson)}</span>
            <span class="report-tile-detail"><a href={href("without-person")}>{delivery.withoutPerson.count}</a> of {delivery.withoutPerson.of} merged items</span>
            {delivery.withoutPersonPartial && <span class="report-tile-detail">Based on available records: some items' history does not reach back to their enrolment.</span>}
          </dd>
        </div>
      </dl>
      <div class="report-table-wrap" role="group" aria-labelledby="report-causes" tabIndex={0}>
        <table class="report-table">
          <caption id="report-causes">Stops by cause</caption>
          <thead><tr><th scope="col">Cause</th><th scope="col">Stops</th><th scope="col">Items</th><th scope="col">Median time stopped</th></tr></thead>
          <tbody>
            {delivery.causes.length === 0 && <tr><th scope="row">No stops began in this period</th><td /><td /><td /></tr>}
            {delivery.causes.map((row) => (
              <tr key={row.cause}>
                <th scope="row">{row.cause}</th>
                <td><a href={href("cause-stops", row.cause)}>{row.stops}</a></td>
                <td><a href={href("cause-items", row.cause)}>{row.items}</a></td>
                <td>{orDash(row.medianMs, formatSpan)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="report-table-wrap" role="group" aria-labelledby="report-cleared" tabIndex={0}>
        <table class="report-table">
          <caption id="report-cleared">Who cleared the stops</caption>
          <thead><tr><th scope="col">Cleared by</th><th scope="col">Stops</th></tr></thead>
          <tbody>{delivery.clearedBy.map((row) => <tr key={row.actor}><th scope="row">{row.actor}</th><td><a href={href("actor-stops", row.actor)}>{row.stops}</a></td></tr>)}</tbody>
        </table>
      </div>
      <div class="report-table-wrap" role="group" aria-labelledby="report-rework" tabIndex={0}>
        <table class="report-table">
          <caption id="report-rework">Rework: items sent back</caption>
          <thead><tr><th scope="col">Stage</th><th scope="col">Sent back by</th><th scope="col">Returns</th></tr></thead>
          <tbody>
            {delivery.rework.length === 0 && <tr><th scope="row">No item was sent back in this period</th><td /><td /></tr>}
            {delivery.rework.map((row) => <tr key={`${row.stage}/${row.reason}`}><th scope="row">{row.stage}</th><td>{row.reason}</td><td>{row.returns}</td></tr>)}
          </tbody>
        </table>
      </div>
      <p class="report-notes">Time on checks that ran again on unchanged code: {formatSpan(delivery.unchangedCodeCheckMs)}.</p>
      {report.drilldown && <Drilldown drilldown={report.drilldown} csrfToken={canCorrect ? csrfToken : null} />}
    </section>
  );
}

function Drilldown({ drilldown, csrfToken }: { drilldown: DeliveryDrilldown; csrfToken: string | null }) {
  return (
    <div class="report-drilldown" role="group" aria-labelledby="report-drilldown-title" tabIndex={0}>
      <table class="report-table">
        <caption id="report-drilldown-title">{drilldown.title} ({drilldown.entries.length})</caption>
        <thead><tr><th scope="col">Item</th><th scope="col">When</th><th scope="col">Details</th></tr></thead>
        <tbody>
          {drilldown.entries.length === 0 && <tr><th scope="row">Nothing behind this figure</th><td /><td /></tr>}
          {drilldown.entries.map((entry, index) => <tr key={`${entry.stopId ?? entry.number}/${index}`}>
            <th scope="row"><a href={issueHref(entry.repository, entry.number)}>#{entry.number}</a> <span class="report-item-title">{entry.title}</span></th>
            <td>{entry.at.slice(0, 16).replace("T", " ")}</td>
            <td>{entryDetails(entry)}{csrfToken !== null && entry.issueId !== undefined && entry.stopId !== undefined && <CauseForm entry={entry} csrfToken={csrfToken} />}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
  );
}

function CauseForm({ entry, csrfToken }: { entry: DeliveryEntry; csrfToken: string }) {
  return (
    <form class="report-cause-form" data-stop-cause-form data-stop-cause-url={`/api/issues/${encodeURIComponent(entry.issueId ?? "")}/stops/${encodeURIComponent(entry.stopId ?? "")}/cause`}>
      <input type="hidden" name="csrf" value={csrfToken} />
      <label>Cause <select name="cause">{STOP_CAUSES.map((cause) => <option key={cause} value={cause} selected={cause === entry.cause}>{cause}</option>)}</select></label>
      <button type="submit" class="action-button action-button--secondary" data-stop-cause-submit>Correct</button>
      <span role="status" aria-live="polite" data-stop-cause-status />
    </form>
  );
}

function entryDetails(entry: DeliveryEntry): string {
  if (entry.period !== undefined) return entry.period === "selected" ? "Selected period" : "Preceding period";
  if (entry.stopId === undefined) return "Merged";
  return entry.open ? `${entry.cause}; Open` : `${entry.cause}; cleared by ${entry.clearedBy ?? "Not recorded"}`;
}

export function Reports({ report, csrfToken = "", canCorrect = false }: { report: ReportViewModel; csrfToken?: string; canCorrect?: boolean }) {
  return (
    <section class="report" aria-labelledby="report-heading">
      <header class="section-heading report-heading">
        <div>
          <h2 id="report-heading">{report.repository ? `Reports · ${report.repository}` : "Reports"}</h2>
          <p>Delivery, usage and time{report.range ? ` for ${report.range.from} to ${report.range.to}; the figures below the delivery section start at the first date` : report.since ? ` over the last ${PERIOD_LABELS[report.period]}` : ""}. An item counts as delivered when it finishes its last stage; per-item figures cover its whole life.</p>
        </div>
      </header>
      <Filters report={report} />
      <Delivery report={report} csrfToken={csrfToken} canCorrect={canCorrect} />
      <Kpis totals={report.totals} />
      {report.repository === null && <RepositoryTable report={report} />}
      {report.repository !== null && <Items report={report} />}
      <TimeAndStages report={report} />
      <Machines report={report} />
      <Findings report={report} />
      <Weeks report={report} />
      <Months report={report} />
      <p class="report-notes">
        Agent time is the wall time of runs. A machine's steps are the agent runs and script steps that started on it in the period; steps with no recorded machine are not counted, and the wait is of steps that waited for a worker before starting on it. Waiting on CI and checks is time a stage spent parked on CI, a deploy or a dependency; waiting for you is time an item spent stopped (blocked, needs input, error) until it resumed; queued and other is the rest of the lead time.
        {report.importedWithoutHistory > 0 && ` ${report.importedWithoutHistory} items imported as done without a recorded delivery are left out.`}
      </p>
    </section>
  );
}
