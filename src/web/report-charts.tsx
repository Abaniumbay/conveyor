// The Reports view's charts: the faded sparkline behind a headline tile and the small column chart of
// one series over the period's steps. Both are inline SVG drawn in `currentColor`, so a tone class picks
// the colour from the theme's variables and both themes work.

import type { ReportTrendPoint, ReportViewModel } from "./types";

export type Tone = "signal" | "run" | "stop" | "wait";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A step's name: `Dec 30` for a day, `Week of Dec 28` for a week, `Dec 2026` for a month. */
export function stepLabel(start: string, granularity: ReportViewModel["granularity"]): string {
  const [year, month, day] = start.split("-");
  const name = MONTHS[Number(month) - 1] ?? month;
  if (granularity === "month") return `${name} ${year}`;
  return granularity === "week" ? `Week of ${name} ${Number(day)}` : `${name} ${Number(day)}`;
}

/** The faded area chart behind a tile: the shape of the series, no axes, hidden from assistive technology. */
export function Sparkline({ values: raw }: { values: readonly number[] }) {
  if (raw.length < 2) return null;
  // A long series is smoothed over three steps, so the tile shows the direction rather than every spike.
  const values = raw.length > 12 ? raw.map((_, index) => {
    const window = raw.slice(Math.max(0, index - 1), index + 2);
    return window.reduce((total, value) => total + value, 0) / window.length;
  }) : raw;
  const max = Math.max(...values, 0);
  const x = (index: number) => (index / (values.length - 1)) * 100;
  const y = (value: number) => (max === 0 ? 29 : 29 - (value / max) * 26);
  // A curve through the midpoints between steps.
  const line = values.map((value, index) => {
    if (index === 0) return `M0,${y(value).toFixed(2)}`;
    const midX = (x(index - 1) + x(index)) / 2;
    return `Q${x(index - 1).toFixed(2)},${y(values[index - 1]!).toFixed(2)} ${midX.toFixed(2)},${((y(values[index - 1]!) + y(value)) / 2).toFixed(2)}`;
  }).join(" ") + ` L100,${y(values.at(-1)!).toFixed(2)}`;
  return (
    <svg class="report-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <path class="report-spark-area" d={`${line} L100,30 L0,30 Z`} />
      <path class="report-spark-line" d={line} />
    </svg>
  );
}

interface TrendChartProps {
  title: string;
  /** What the total means, beside the title: `12 in total`, `3.4 h in total`. */
  caption: string;
  points: readonly ReportTrendPoint[];
  granularity: ReportViewModel["granularity"];
  value: (point: ReportTrendPoint) => number;
  format: (value: number) => string;
  tone: Tone;
}

const MIN_COLUMNS = 14;

/** One series over the period's steps as columns, with its highest value and the first and last step named. */
export function TrendChart({ title, caption, points, granularity, value, format, tone }: TrendChartProps) {
  const values = points.map(value);
  const max = Math.max(...values, 0);
  // A short period keeps narrow columns at the right, the newest end, instead of stretching one across the chart.
  const width = Math.max(points.length, MIN_COLUMNS) * 10;
  const offset = width - points.length * 10;
  const peak = values.indexOf(max);
  const summary = max === 0 ? `${title}: nothing in this period` : `${title}: ${caption}; highest ${format(max)}, ${stepLabel(points[peak]!.start, granularity)}`;
  return (
    <figure class={`report-trend report-tone--${tone}`}>
      <figcaption><strong>{title}</strong><span>{caption}</span></figcaption>
      {max === 0
        ? <p class="report-empty">Nothing in this period.</p>
        : (
          <>
            <span class="report-trend-max" aria-hidden="true">{format(max)}</span>
            <svg class="report-trend-plot" viewBox={`0 0 ${width} 40`} preserveAspectRatio="none" role="img" aria-label={summary}>
              {points.map((point, index) => {
                const height = (values[index]! / max) * 38;
                return (
                  <rect key={point.start} x={offset + index * 10 + 1.5} y={40 - height} width={7} height={height} rx={1}>
                    <title>{`${stepLabel(point.start, granularity)}: ${format(values[index]!)}`}</title>
                  </rect>
                );
              })}
            </svg>
            <span class="report-trend-axis" aria-hidden="true">
              <span>{offset === 0 ? stepLabel(points[0]!.start, granularity) : ""}</span>
              <span>{offset > 0 && points.length > 1 ? `${stepLabel(points[0]!.start, granularity)} – ` : ""}{stepLabel(points.at(-1)!.start, granularity)}</span>
            </span>
          </>
        )}
    </figure>
  );
}
