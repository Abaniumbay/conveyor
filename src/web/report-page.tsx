// The Reports view: what happened over a period. Headline tiles with the trend of each behind it, then
// folding panels on flow, waits, tokens, time per stage, returns, stops, repositories and machines. Charts are drawn
// in SVG or plain HTML bars; the numbers behind the trends are in a table beside them. What stands still
// right now is the board's to show, not the report's.

import { FoldPanel, chevronIcon, type FoldPanelProps } from "./fold-panel";
import { Sparkline, stepLabel, TrendChart, type Tone } from "./report-charts";
import type {
  DeliveryShare, ReportPeriod, ReportProviderRow, ReportTrendPoint, ReportViewModel, RepositoryDashboardSummary,
} from "./types";

export const REPORT_PERIOD_VALUES: readonly ReportPeriod[] = ["7d", "30d", "90d", "12m", "all"];

const PERIOD_LABELS: Record<ReportPeriod, string> = { "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", "12m": "Last 12 months", all: "All time" };
const STEP_WORDS = { day: "day", week: "week", month: "month" } as const;
const PROVIDER_LABELS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi", unknown: "Not known" };

/** The repositories chosen on the page; none when the figures cover every repository. */
function chosen(report: ReportViewModel): readonly string[] {
  return report.selected.length === report.repositories.length ? [] : report.selected;
}

/** The scope of the page as query parameters, for links that keep it. */
/** The Reports page of one repository, in the page's period or dates. */
function repositoryHref(report: ReportViewModel, repository: string): string {
  const query = new URLSearchParams(report.range ? { from: report.range.from, to: report.range.to } : { period: report.period });
  query.append("repository", repository);
  return `/reports?${query.toString()}`;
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
const count = (value: number) => String(Math.round(value));
const sum = (points: readonly ReportTrendPoint[], pick: (point: ReportTrendPoint) => number) => points.reduce((total, point) => total + pick(point), 0);
const providerLabel = (provider: string) => PROVIDER_LABELS[provider] ?? provider;
const providerTokens = (row: ReportProviderRow) => row.inputTokens + row.outputTokens;

/** A folding panel of the report, with the report's padding inside. */
function Panel({ children, ...props }: Omit<FoldPanelProps, "class">) {
  return <FoldPanel {...props} class="report-panel"><div class="report-panel-body">{children}</div></FoldPanel>;
}

function scopeLabel(report: ReportViewModel): string {
  const when = report.range ? `${report.range.from} to ${report.range.to}` : PERIOD_LABELS[report.period];
  const picked = chosen(report);
  return `${when} · ${picked.length === 0 ? "every repository" : picked.join(", ")}`;
}

function RepositoryMenu({ report, colors }: { report: ReportViewModel; colors: ReadonlyMap<string, number> }) {
  const picked = new Set(chosen(report));
  return (
    <details class="filter-menu" data-filter-menu>
      <summary><span class="filter-label">Repository</span><b>{picked.size === 0 ? "All" : [...picked].join(", ")}</b>{chevronIcon}</summary>
      <fieldset class="filter-menu-panel"><legend class="sr-only">Repositories</legend>
        {report.repositories.map((repository) => (
          <label class="repository-filter" key={repository}>
            <input type="checkbox" name="repository" value={repository} checked={picked.has(repository)} data-report-repository />
            <i class={`repository-dot repo-color-${colors.get(repository) ?? 0}`} aria-hidden="true" />
            <span class="repository-filter-name">{repository}</span>
          </label>
        ))}
      </fieldset>
    </details>
  );
}

function DurationMenu({ report }: { report: ReportViewModel }) {
  return (
    <details class="filter-menu" data-filter-menu>
      <summary><span class="filter-label">Duration</span><b>{report.range ? `${report.range.from} – ${report.range.to}` : PERIOD_LABELS[report.period]}</b>{chevronIcon}</summary>
      <fieldset class="filter-menu-panel"><legend class="sr-only">Duration</legend>
        {REPORT_PERIOD_VALUES.map((period) => (
          <label class="repository-filter" key={period}>
            <input type="radio" name="period" value={period} checked={report.range === null && report.period === period} data-report-period />
            <span class="repository-filter-name">{PERIOD_LABELS[period]}</span>
          </label>
        ))}
        <div class="report-dates">
          <label>From <input type="date" name="from" value={report.range?.from ?? ""} data-report-date /></label>
          <label>To <input type="date" name="to" value={report.range?.to ?? ""} data-report-date /></label>
          <button type="submit" class="action-button action-button--secondary">Show these dates</button>
        </div>
      </fieldset>
    </details>
  );
}

/** The filters: a change of repository or period loads the page for it at once; dates load with their button. */
function Filters({ report, colors }: { report: ReportViewModel; colors: ReadonlyMap<string, number> }) {
  return (
    <section class="board-filters report-filters" aria-label="Report filters">
      <form method="get" action="/reports" data-report-filters>
        <RepositoryMenu report={report} colors={colors} />
        <DurationMenu report={report} />
        <p class="board-filter-summary">{scopeLabel(report)}</p>
      </form>
    </section>
  );
}

interface TileProps { label: string; value: string; detail?: string | undefined; trend?: readonly number[] | undefined; tone?: Tone }

function Tile({ label, value, detail, trend, tone = "signal" }: TileProps) {
  return (
    <div class={`report-tile report-tone--${tone}`}>
      {trend && <Sparkline values={trend} />}
      <dt>{label}</dt>
      <dd><span class="report-tile-value">{value}</span>{detail && <span class="report-tile-detail">{detail}</span>}</dd>
    </div>
  );
}

const sharePercent = (value: DeliveryShare) => (value.share === null ? "Unavailable" : percent(value.share));

/** The eight figures that say most about the period, each over the faded shape of its trend. */
function Tiles({ report }: { report: ReportViewModel }) {
  const { totals, trend, delivery } = report;
  const series = (pick: (point: ReportTrendPoint) => number) => trend.map(pick);
  const returns = sum(trend, (point) => point.returns);
  const ciWait = sum(trend, (point) => point.ciWaitMs);
  const stops = sum(trend, (point) => point.stops);
  const questions = sum(trend, (point) => point.questions);
  const moved = sum(trend, (point) => point.moved);
  const cause = delivery.causes[0];
  return (
    <dl class="report-kpis" aria-label="Headline figures">
      <Tile label="Delivered" value={count(totals.delivered)} detail={`${count(moved)} ${moved === 1 ? "move" : "moves"} forward`} trend={series((point) => point.delivered)} tone="run" />
      <Tile label="Lead time per item" value={orDash(totals.avgLeadMs, formatSpan)} detail="enrolled to done" trend={series((point) => point.avgLeadMs ?? 0)} />
      <Tile label="Merged without a stop" value={sharePercent(delivery.stopFree)} detail={`target ${delivery.target}%${delivery.previous ? ` · ${sharePercent(delivery.previous)} the period before` : ""}`} tone="run" />
      <Tile label="Sent back" value={count(returns)} detail={`${orDash(totals.avgReturnsPerItem, (value) => value.toFixed(1))} per delivered item · ${orDash(totals.firstPassRate, percent)} first pass`} trend={series((point) => point.returns)} tone="wait" />
      <Tile label="Stops" value={count(stops)} detail={cause ? `most often ${cause.cause}` : "none in the period"} trend={series((point) => point.stops)} tone="stop" />
      <Tile label="Questions" value={count(questions)} detail="agents asked a person" trend={series((point) => point.questions)} tone="wait" />
      <Tile label="Tokens" value={formatCompact(totals.inputTokens + totals.outputTokens)} detail={`${orDash(totals.avgTokensPerItem, formatCompact)} per delivered item`} trend={series((point) => point.tokens)} />
      <Tile label="Waiting on CI" value={formatSpan(ciWait)} detail={`${formatSpan(sum(trend, (point) => point.otherWaitMs))} on other waits`} trend={series((point) => point.ciWaitMs)} tone="wait" />
    </dl>
  );
}

/** Every step's numbers, for reading the trends exactly. */
function TrendTable({ report }: { report: ReportViewModel }) {
  return (
    <details class="report-numbers">
      <summary>The numbers per {STEP_WORDS[report.granularity]}</summary>
      <div class="report-table-wrap" role="group" aria-label={`The numbers per ${STEP_WORDS[report.granularity]}`} tabIndex={0}>
        <table class="report-table">
          <thead><tr><th scope="col">{report.granularity === "day" ? "Day" : report.granularity === "week" ? "Week" : "Month"}</th><th scope="col">Moves forward</th><th scope="col">Delivered</th><th scope="col">Sent back</th><th scope="col">Stops</th><th scope="col">Blocked at the end</th><th scope="col">Needs input at the end</th><th scope="col">Waiting on CI</th><th scope="col">Other waits</th><th scope="col">Agent time</th><th scope="col">Tokens</th></tr></thead>
          <tbody>
            {[...report.trend].reverse().map((point) => (
              <tr key={point.start}>
                <th scope="row">{stepLabel(point.start, report.granularity)}</th>
                <td>{point.moved}</td><td>{point.delivered}</td><td>{point.returns}</td><td>{point.stops}</td><td>{point.questions}</td>
                <td>{formatSpan(point.ciWaitMs)}</td><td>{formatSpan(point.otherWaitMs)}</td><td>{formatSpan(point.agentMs)}</td><td>{formatCompact(point.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Flow({ report }: { report: ReportViewModel }) {
  const chart = { points: report.trend, granularity: report.granularity, format: count };
  const total = (pick: (point: ReportTrendPoint) => number) => `${sum(report.trend, pick)} in total`;
  return (
    <Panel name="report-flow" title="Flow">
      <div class="report-trends">
        <TrendChart {...chart} title="Moves forward" caption={total((point) => point.moved)} value={(point) => point.moved} tone="signal" />
        <TrendChart {...chart} title="Delivered" caption={total((point) => point.delivered)} value={(point) => point.delivered} tone="run" />
        <TrendChart {...chart} title="Sent back" caption={total((point) => point.returns)} value={(point) => point.returns} tone="wait" />
        <TrendChart {...chart} title="Stops" caption={total((point) => point.stops)} value={(point) => point.stops} tone="stop" />
        <TrendChart {...chart} title="Questions" caption={total((point) => point.questions)} value={(point) => point.questions} tone="wait" />
      </div>
      <TrendTable report={report} />
    </Panel>
  );
}

function Waits({ report }: { report: ReportViewModel }) {
  const { totals } = report;
  const chart = { points: report.trend, granularity: report.granularity, format: formatSpan };
  const total = (pick: (point: ReportTrendPoint) => number) => `${formatSpan(sum(report.trend, pick))} in total`;
  const phases: Bar[] = totals.avgLeadMs === null ? [] : [
    { label: "Agents working", value: totals.avgAgentMs ?? 0, display: formatSpan(totals.avgAgentMs ?? 0) },
    { label: "Waiting on CI and checks", value: totals.avgChecksWaitMs ?? 0, display: formatSpan(totals.avgChecksWaitMs ?? 0) },
    { label: "Waiting for you", value: totals.avgWaitingForYouMs ?? 0, display: formatSpan(totals.avgWaitingForYouMs ?? 0) },
    { label: "Queued and other", value: totals.avgQueuedMs ?? 0, display: formatSpan(totals.avgQueuedMs ?? 0) },
  ];
  return (
    <Panel name="report-waits" title="Waiting">
      <div class="report-trends">
        <TrendChart {...chart} title="Waiting on CI" caption={total((point) => point.ciWaitMs)} value={(point) => point.ciWaitMs} tone="wait" />
        <TrendChart {...chart} title="Other waits" caption={`${total((point) => point.otherWaitMs)}: deploys, scripts, other items`} value={(point) => point.otherWaitMs} tone="wait" />
        <TrendChart {...chart} title="Agent time" caption={total((point) => point.agentMs)} value={(point) => point.agentMs} tone="signal" />
      </div>
      <BarChart title="Where a delivered item's time goes" caption={orDash(totals.avgLeadMs, (lead) => `average lead time ${formatSpan(lead)}`)} bars={phases} />
    </Panel>
  );
}

function ProviderCard({ row, total }: { row: ReportProviderRow; total: number }) {
  const tokens = providerTokens(row);
  const max = Math.max(...row.byRepository.map((entry) => entry.tokens), 1);
  return (
    <article class="report-provider">
      <header>
        <h3>{providerLabel(row.provider)}</h3>
        <span class="report-provider-total">{formatCompact(tokens)}</span>
      </header>
      <span class="report-share" role="img" aria-label={`${percent(total === 0 ? 0 : tokens / total)} of all tokens`}><span style={`width:${total === 0 ? 0 : (tokens / total) * 100}%`} /></span>
      <p class="report-provider-facts">{row.runs} runs · {formatCompact(row.inputTokens)} in · {formatCompact(row.outputTokens)} out{row.inputTokens > 0 ? ` · ${percent(row.cachedTokens / row.inputTokens)} of input cached` : ""}</p>
      <ol class="report-bars">
        {row.byRepository.map((entry) => (
          <li key={entry.id}>
            <span class="report-bar-label">{entry.id}</span>
            <span class="report-bar-track"><span class="report-bar" style={`width:${Math.max(1, (entry.tokens / max) * 100)}%`} /></span>
            <span class="report-bar-value">{formatCompact(entry.tokens)}</span>
          </li>
        ))}
      </ol>
    </article>
  );
}

function Tokens({ report }: { report: ReportViewModel }) {
  const total = report.providers.reduce((all, row) => all + providerTokens(row), 0);
  return (
    <Panel name="report-tokens" title="Tokens">
      {report.providers.length === 0
        ? <p class="report-empty">No agent ran in this period.</p>
        : <div class="report-providers">{report.providers.map((row) => <ProviderCard row={row} total={total} key={row.provider} />)}</div>}
      <div class="report-trends report-trends--wide">
        <TrendChart points={report.trend} granularity={report.granularity} format={formatCompact} title="Tokens" caption={`${formatCompact(total)} in total, input and output`} value={(point) => point.tokens} tone="signal" />
      </div>
    </Panel>
  );
}

function StageTime({ report }: { report: ReportViewModel }) {
  const max = Math.max(...report.stageTime.map((row) => row.avgMs ?? 0), 1);
  return (
    <Panel name="report-stages" title="Time per stage">
      {report.stageTime.length === 0
        ? <p class="report-empty">No item spent time in a stage in this period.</p>
        : (
          <>
            <ol class="report-stage-times">
              {report.stageTime.map((row) => (
                <li key={row.id}>
                  <span class="report-stage-name">{row.name}</span>
                  <span class="report-stage-value">{orDash(row.avgMs, formatSpan)}</span>
                  <span class="report-stage-track" role="img" aria-label={`${row.name}: ${orDash(row.avgMs, formatSpan)} per item, agents ${orDash(row.avgAgentMs, formatSpan)}`}>
                    <span class="report-stage-wall" style={`width:${((row.avgMs ?? 0) / max) * 100}%`}>
                      <span class="report-stage-agent" style={`width:${row.avgMs ? Math.min(100, ((row.avgAgentMs ?? 0) / row.avgMs) * 100) : 0}%`} />
                    </span>
                  </span>
                  <span class="report-stage-facts">{row.items} {row.items === 1 ? "item" : "items"} · agents {orDash(row.avgAgentMs, formatSpan)}{row.returnsFrom > 0 ? ` · sent back ${row.returnsFrom}` : ""}</span>
                </li>
              ))}
            </ol>
            <p class="report-notes">{"The average time an item spent in each stage, from arriving until it moved on; the darker part is the agents' run time in it."}</p>
          </>
        )}
    </Panel>
  );
}

function Returns({ report }: { report: ReportViewModel }) {
  const { distribution, most } = report.returns;
  return (
    <Panel name="report-returns" title="Sent back">
      <div class="report-chart-row">
        <BarChart title="Items by times sent back" caption="items active in the period" bars={distribution.map((row) => ({ label: row.returns === "3+" ? "3 or more" : row.returns === "1" ? "Once" : row.returns === "2" ? "Twice" : "Never", value: row.items, display: String(row.items) }))} />
        <BarChart title="Sent back from" caption="the stage whose gate sent the item back" bars={report.stageTime.filter((row) => row.returnsFrom > 0).map((row) => ({ label: row.name, value: row.returnsFrom, display: String(row.returnsFrom) }))} />
      </div>
      {most.length > 0 && (
        <div class="report-table-wrap" role="group" aria-labelledby="report-most-returned" tabIndex={0}>
          <table class="report-table report-table--items">
            <caption id="report-most-returned">Sent back most</caption>
            <thead><tr><th scope="col">Item</th><th scope="col">Sent back</th><th scope="col">Stops</th><th scope="col">State</th></tr></thead>
            <tbody>
              {most.map((item) => (
                <tr key={`${item.repository}/${item.number}`}>
                  <th scope="row"><a href={issueHref(item.repository, item.number)}>{item.repository}#{item.number}</a> <span class="report-item-title">{item.title}</span></th>
                  <td>{item.returns}</td><td>{item.stops}</td><td>{item.delivered ? "Delivered" : "Open"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Rework report={report} />
    </Panel>
  );
}

function Rework({ report }: { report: ReportViewModel }) {
  const bars = report.delivery.rework.map((row) => ({ label: `${row.stage}: ${row.reason}`, value: row.returns, display: String(row.returns) }));
  return <BarChart title="Why items were sent back" caption="the stage and the gate or step that sent them" bars={bars} />;
}

/** Why work stopped in the period, how long it stayed stopped and who got it going again. */
function Stops({ report }: { report: ReportViewModel }) {
  const { causes, clearedBy } = report.delivery;
  const items = (value: number) => `${value} ${value === 1 ? "item" : "items"}`;
  return (
    <Panel name="report-stops" title="Stops">
      <div class="report-chart-row">
        <BarChart title="Why items stopped" caption="stops that began in the period" bars={causes.map((row) => ({ label: row.cause, value: row.stops, display: String(row.stops), tip: `${row.cause}: ${row.stops} stops, ${items(row.items)}` }))} />
        <BarChart title="Time stopped" caption="the median, per cause" bars={causes.map((row) => ({ label: row.cause, value: row.medianMs ?? 0, display: orDash(row.medianMs, formatSpan) }))} />
        <BarChart title="Who got them going again" bars={clearedBy.map((row) => ({ label: row.actor, value: row.stops, display: String(row.stops) }))} />
      </div>
    </Panel>
  );
}

function Repositories({ report }: { report: ReportViewModel }) {
  const calls = new Map(report.calls.map((row) => [row.id, row]));
  const tokens = (row: { inputTokens: number; outputTokens: number }) => row.inputTokens + row.outputTokens;
  return (
    <Panel name="report-repositories" title="Repositories" count={report.byRepository.length}>
      <div class="report-table-wrap" role="group" aria-label="Repositories" tabIndex={0}>
        <table class="report-table">
          <thead><tr><th scope="col">Repository</th><th scope="col">Delivered</th><th scope="col">Lead time per item</th><th scope="col">Sent back per item</th><th scope="col">First pass</th><th scope="col">Stops</th><th scope="col">Questions</th><th scope="col">Tokens</th><th scope="col">Tokens per item</th></tr></thead>
          <tbody>
            {report.byRepository.map((row) => (
              <tr key={row.id}>
                <th scope="row"><a href={repositoryHref(report, row.id)}>{row.id}</a></th>
                <td>{row.delivered}</td><td>{orDash(row.avgLeadMs, formatSpan)}</td>
                <td>{orDash(row.avgReturnsPerItem, (value) => value.toFixed(1))}</td><td>{orDash(row.firstPassRate, percent)}</td>
                <td>{calls.get(row.id)?.stops ?? 0}</td><td>{calls.get(row.id)?.questions ?? 0}</td>
                <td>{formatCompact(tokens(row))}</td><td>{orDash(row.avgTokensPerItem, formatCompact)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** Each machine that ran steps in the period: how much ran there, how much failed or was lost, and how long a step waited for it. */
function Machines({ report }: { report: ReportViewModel }) {
  return (
    <Panel name="report-machines" title="Machines" count={report.byMachine.length}>
      {report.byMachine.length === 0
        ? <p class="report-empty">Nothing recorded in this period.</p>
        : (
          <div class="report-providers">
            {report.byMachine.map((row) => (
              <article class="report-provider report-machine" key={row.key}>
                <header><h3>{row.name}</h3></header>
                <span class="report-share report-share--stop" role="img" aria-label={`${percent(row.failedShare)} of its steps failed`}><span style={`width:${row.failedShare * 100}%`} /></span>
                <dl class="report-machine-facts">
                  <div><dt>Steps</dt><dd>{row.steps}</dd></div>
                  <div><dt>Run time</dt><dd>{formatSpan(row.runMs)}</dd></div>
                  <div><dt>Failed</dt><dd>{percent(row.failedShare)}</dd></div>
                  <div><dt>Lost with the worker</dt><dd>{percent(row.lostShare)}</dd></div>
                  <div><dt>Average wait for a worker</dt><dd>{orDash(row.avgWaitMs, formatSpan)}</dd></div>
                </dl>
              </article>
            ))}
          </div>
        )}
    </Panel>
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

export function Reports({ report, repositories = [] }: { report: ReportViewModel; repositories?: readonly RepositoryDashboardSummary[] }) {
  const colors = new Map(repositories.map((repository) => [repository.id, repository.color]));
  return (
    <section class="report" aria-labelledby="report-heading">
      <h2 class="sr-only" id="report-heading">Reports</h2>
      <Filters report={report} colors={colors} />
      <Tiles report={report} />
      <Flow report={report} />
      <Waits report={report} />
      <Tokens report={report} />
      <StageTime report={report} />
      <Returns report={report} />
      <Stops report={report} />
      {report.selected.length > 1 && <Repositories report={report} />}
      <Machines report={report} />
      <p class="report-notes">
        {"An item counts as delivered when it finishes its last stage; per-item figures cover its whole life. Agent time is the wall time of runs. Waiting on CI is time a stage spent parked on a CI task; other waits are the rest of the parked time (deploys, scripts, other items). Stops and questions count the stops that began and the questions agents asked in each step; merged without a stop is the share of the period's merged items that reached their merge with no stop since they were enrolled. A machine's steps are the agent runs and script steps that started on it in the period."}
        {report.importedWithoutHistory > 0 && ` ${report.importedWithoutHistory} items imported as done without a recorded delivery are left out.`}
      </p>
    </section>
  );
}
