// Reports computed by the running service: the finding-type report.

import type { FindingReport } from "../../app/finding-report";
import { parseSince } from "../../app/finding-report";
import { parseReportDate } from "../../app/delivery-report";
import type { DeliveryReport, DeliveryShare } from "../../web/types";
import { CliError, EXIT } from "../args";
import { printJson, stringOption, type Command, type CommandContext } from "../command";
import { control } from "../control-client";

const percent = (share: number | null) => (share === null ? "n/a" : `${(share * 100).toFixed(1)}%`);

function counts(title: string, values: Record<string, number>): string[] {
  const entries = Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.length === 0 ? [] : ["", `${title}:`, ...entries.map(([key, count]) => `  ${key.padEnd(24)}${count}`)];
}

export function renderFindingReport(report: FindingReport): string {
  return [
    `Findings: ${report.total}`,
    `Review rounds: ${report.reviewRounds}`,
    "",
    "By type (findings, review rounds with the type, share of rounds):",
    ...report.typeShares.map((row) => `  ${row.type.padEnd(24)}${String(row.findings).padStart(5)}${String(row.rounds).padStart(7)}  ${percent(row.share).padStart(6)}`),
    ...counts("By repository", report.byRepository),
    ...counts("By author", report.byAuthor),
    ...counts("By week", report.byWeek),
  ].join("\n");
}

export const reportFindings: Command = {
  name: "report findings",
  summary: "show how many review findings exist by type and how often each type appears in a review round",
  options: {
    repository: { type: "string", value: "<id>", description: "only this configured repository" },
    since: { type: "string", value: "<date>", description: "only findings and review rounds from this ISO 8601 date or timestamp on (inclusive)" },
  },
  async run(context) {
    const repository = stringOption(context, "repository");
    const since = stringOption(context, "since");
    if (context.options.repository === true || repository === "") throw new CliError("--repository needs a repository id", EXIT.usage);
    if (context.options.since === true || (since !== undefined && parseSince(since) === null)) {
      throw new CliError(`--since must be an ISO 8601 date or timestamp, not ${since ?? "empty"}`, EXIT.usage);
    }
    const query = new URLSearchParams();
    if (repository !== undefined) query.set("repository", repository);
    if (since !== undefined) query.set("since", since);
    const report = await control<FindingReport>(context, "GET", `/v1/reports/findings${query.size > 0 ? `?${query}` : ""}`);
    if (context.json) printJson(context, report);
    else context.out(renderFindingReport(report));
  },
};

const shareText = (value: DeliveryShare) => (value.share === null ? "unavailable" : `${Math.round(value.share * 100)}% (${value.count} of ${value.of})`);
const span = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1_000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : ms < 86_400_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${(ms / 86_400_000).toFixed(1)} d`);

export function renderDeliveryReport(report: DeliveryReport): string {
  const change = report.changePoints;
  return [
    `Merges: ${report.from === null ? "all time" : report.from} up to, not including, ${report.to}`,
    `Merged without a stop: ${shareText(report.stopFree)}`,
    `Target: ${report.target}%`,
    `Change from the previous period: ${change === null ? "unavailable" : `${change > 0 ? "+" : ""}${change} pp`}`,
    `Merged without a person: ${shareText(report.withoutPerson)}${report.withoutPersonPartial ? " (based on available records)" : ""}`,
    "",
    "Stops by cause (stops, items, median time stopped):",
    ...(report.causes.length === 0 ? ["  none"] : report.causes.map((row) => `  ${row.cause.padEnd(24)}${String(row.stops).padStart(5)}${String(row.items).padStart(7)}  ${row.medianMs === null ? "unavailable" : span(row.medianMs)}`)),
    "",
    "Cleared by:",
    ...report.clearedBy.map((row) => `  ${row.actor.padEnd(24)}${row.stops}`),
    "",
    "Rework (stage, sent back by, returns):",
    ...(report.rework.length === 0 ? ["  none"] : report.rework.map((row) => `  ${row.stage.padEnd(20)}${row.reason.padEnd(36)}${row.returns}`)),
    "",
    `Time on checks run again on unchanged code: ${span(report.unchangedCodeCheckMs)}`,
  ].join("\n");
}

const PERIODS = ["7d", "30d", "90d", "12m", "all"];

/** A date option as YYYY-MM-DD, or a usage error that names the option. */
function dateOption(context: CommandContext, name: "from" | "to"): string | undefined {
  const value = stringOption(context, name);
  if (context.options[name] === true || (value !== undefined && parseReportDate(value) === null)) {
    throw new CliError(`--${name} must be a date as YYYY-MM-DD, not ${value ?? "empty"}`, EXIT.usage);
  }
  return value;
}

/** The dates the options name, both or neither, the first not after the second. */
function dateRange(context: CommandContext): { from: string; to: string } | null {
  const from = dateOption(context, "from");
  const to = dateOption(context, "to");
  if (from === undefined && to === undefined) return null;
  if (from === undefined || to === undefined) throw new CliError(`--${from === undefined ? "from" : "to"} is needed with --${from === undefined ? "to" : "from"}`, EXIT.usage);
  if (parseReportDate(to)! < parseReportDate(from)!) throw new CliError("--to must not be before --from", EXIT.usage);
  return { from, to };
}

/** The query of the control route for the options of `report delivery`. */
function deliveryQuery(context: CommandContext): string {
  const repository = stringOption(context, "repository");
  if (context.options.repository === true || repository === "") throw new CliError("--repository needs a repository id", EXIT.usage);
  const range = dateRange(context);
  const period = stringOption(context, "period");
  if (context.options.period === true || (period !== undefined && !PERIODS.includes(period))) throw new CliError(`--period must be one of ${PERIODS.join(", ")}`, EXIT.usage);
  if (period !== undefined && range !== null) throw new CliError("--period cannot be combined with --from and --to", EXIT.usage);
  const query = new URLSearchParams();
  if (repository !== undefined) query.set("repository", repository);
  if (range !== null) { query.set("from", range.from); query.set("to", range.to); }
  if (period !== undefined) query.set("period", period);
  return query.size > 0 ? `?${query}` : "";
}

export const reportDelivery: Command = {
  name: "report delivery",
  summary: "show how many merged items got through without a stop or a person, why items stopped, who cleared them and what was sent back",
  options: {
    repository: { type: "string", value: "<id>", description: "only this configured repository" },
    from: { type: "string", value: "<date>", description: "first day of the merges counted, YYYY-MM-DD (UTC); needs --to" },
    to: { type: "string", value: "<date>", description: "last day of the merges counted, YYYY-MM-DD (UTC, included); needs --from" },
    period: { type: "string", value: "<period>", description: "a preset period instead of dates: 7d, 30d (default), 90d, 12m or all" },
  },
  async run(context) {
    const query = deliveryQuery(context);
    const report = await control<DeliveryReport>(context, "GET", `/v1/reports/delivery${query}`);
    if (context.json) printJson(context, report);
    else context.out(renderDeliveryReport(report));
  },
};
