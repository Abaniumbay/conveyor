// The header of every dashboard page: the logo, the navigation, the usage limits, the theme button and
// the Operator. On a phone the navigation becomes a bar at the bottom of the screen and the header keeps
// only the logo and the theme button. It knows nothing of the views: the page passes in the System
// panel and the counts it shows.

import type { ComponentChildren } from "preact";

import type { DashboardView, DashboardViewModel } from "./types";

export type IconName = "line" | "history" | "reports" | "operator" | "setup" | "moon" | "sun" | "diamond" | "retry-now" | "retry-later" | "return" | "pause";

/** Line icons drawn in the text colour; the word beside each one names it. */
export function Icon({ name, class: className }: { name: IconName; class?: string }) {
  const paths: Record<IconName, ComponentChildren> = {
    line: <><path d="M3 12h18" /><circle cx="12" cy="12" r="3" fill="currentColor" /></>,
    history: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
    reports: <><path d="M5 20V11M12 20V5M19 20v-7" /></>,
    operator: <><path d="M4.5 5.5h15v10h-8l-4.5 3.5v-3.5h-2.5z" /></>,
    setup: <><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>,
    moon: <><path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" /></>,
    sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></>,
    diamond: <><path d="M12 3.5 20.5 12 12 20.5 3.5 12z" fill="currentColor" stroke="none" /></>,
    "retry-now": <><path d="M19 12a7 7 0 1 1-2.05-4.95" /><path d="M19.5 4v4.5H15" /></>,
    "retry-later": <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
    return: <><path d="M19 12H5.5M11 6l-6 6 6 6" /></>,
    pause: <><path d="M9 5.5v13M15 5.5v13" /></>,
  };
  return <svg class={className ? `icon ${className}` : "icon"} viewBox="0 0 24 24" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}

/** The lowest share left of a harness's windows that are not stale; null when every window is stale or none is reported. */
function lowestRemaining(windows: DashboardViewModel["harnessUsage"][number]["windows"], now: number): number | null {
  const fresh = Object.values(windows).filter((window) => Date.parse(window.resetsAt) > now).map((window) => Math.floor(window.remaining));
  return fresh.length === 0 ? null : Math.min(...fresh);
}

/** Every window of every harness with its share left and its reset; the header's rings open it, and a phone shows it in System. */
export function HarnessUsage({ model }: { model: DashboardViewModel }) {
  if (model.harnessUsage.length === 0) return null;
  return (
    <div class="harness-usage" aria-label="Harness usage remaining">
      {model.harnessUsage.map((harness) => <HarnessWindows harness={harness} key={harness.id} />)}
    </div>
  );
}

function HarnessWindows({ harness }: { harness: DashboardViewModel["harnessUsage"][number] }) {
  const names = { fiveHour: "5-hour", weekly: "weekly" } as const;
  return (
    <section class="harness-quota" aria-label={`${harness.name} usage`}>
      <strong>{harness.name}</strong>
      {Object.entries(names).map(([key, label]) => {
        const window = harness.windows[key as keyof typeof names];
        if (!window) return null;
        const remaining = Math.floor(window.remaining);
        const stale = Date.parse(window.resetsAt) <= Date.now();
        return (
          <span
            class={`quota-window${!stale && remaining < 10 ? " quota-window--low" : ""}${stale ? " quota-window--stale" : ""}`}
            data-quota-window
            data-reset-at={window.resetsAt}
            data-reported-at={window.reportedAt}
            data-remaining={remaining}
            data-window-name={label}
            tabIndex={0}
            aria-label={`${harness.name} ${label} usage`}
            key={key}
          >
            <span class="quota-value">{stale ? "Stale" : `${remaining}% left`}</span>
            {!stale && remaining < 10 && <span class="quota-low-label">Low capacity</span>}
            <span class="quota-countdown" data-countdown>{stale ? "stale" : "resets in —"}</span>
            <span class="quota-window-details"><span data-reset-detail></span><br /><span data-reported-detail></span></span>
          </span>
        );
      })}
      {Object.keys(harness.windows).length === 0 && <span class="quota-unavailable">Usage unavailable</span>}
    </section>
  );
}

/** One small ring per harness with the lowest share left; hovering, focusing or clicking it shows every window. */
function UsageRings({ model }: { model: DashboardViewModel }) {
  if (model.harnessUsage.length === 0) return null;
  const circumference = 2 * Math.PI * 8;
  return (
    <div class="usage-rings">
      {model.harnessUsage.map((harness) => {
        const reported = Object.keys(harness.windows).length > 0;
        const lowest = lowestRemaining(harness.windows, Date.now());
        const low = lowest !== null && lowest < 10;
        const word = !reported ? null : lowest === null ? "Stale" : low ? "Low" : null;
        const share = Math.max(0, Math.min(100, lowest ?? 0));
        const label = `${harness.name} usage: ${!reported ? "unavailable" : lowest === null ? "stale" : `${lowest}% left${low ? ", low" : ""}`}`;
        return (
          <div class={`usage-ring${low ? " usage-ring--low" : ""}${word === "Stale" ? " usage-ring--stale" : ""}`} tabIndex={0} aria-label={label} data-usage-ring key={harness.id}>
            <svg class="usage-ring-mark" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
              <circle class="usage-ring-track" cx="10" cy="10" r="8" />
              {lowest !== null && <circle class="usage-ring-value" cx="10" cy="10" r="8" stroke-dasharray={`${(share / 100) * circumference} ${circumference}`} transform="rotate(-90 10 10)" />}
            </svg>
            <span class="usage-ring-name">{harness.name}</span>
            {word && <span class="usage-ring-word">{word}</span>}
            <div class="header-popover usage-popover"><HarnessWindows harness={harness} /></div>
          </div>
        );
      })}
    </div>
  );
}

function ThemeOptions() {
  return <div class="theme-options">
    {(["system", "light", "dark"] as const).map((theme) => (
      <button type="button" data-theme-choice={theme} aria-pressed={theme === "system" ? "true" : "false"} key={theme}>
        {theme[0]!.toUpperCase()}{theme.slice(1)}
      </button>
    ))}
  </div>;
}

/** The views that the Setup menu holds, so that its entry is marked while one of them is open. */
const SETUP_VIEWS: ReadonlySet<DashboardView> = new Set(["repositories", "repository", "team", "graph", "attention", "worker", "notifications", "profile", "about", "accounts"]);

function current(active: boolean): { "aria-current"?: "page" } {
  return active ? { "aria-current": "page" } : {};
}

export interface AppHeaderProps {
  model: DashboardViewModel;
  /** How many items need the owner; linked from every view but the board. */
  needsYou: number;
  /** Whether the reader may manage accounts. */
  superuser: boolean;
  /** What System shows: server metrics, active work, workers and total usage. */
  system: ComponentChildren;
  /** What the board's filters keep, shown while they are scrolled away. */
  filters?: ComponentChildren;
}

/** The sticky header of every page, with the navigation that a phone moves to the bottom of the screen. */
export function AppHeader({ model, needsYou, superuser, system, filters }: AppHeaderProps) {
  const view = model.view;
  const operator = model.steering.enabled;
  const link = (href: string, label: string, icon: IconName, active: boolean, extra = "") => (
    <a href={href} class={`app-nav-link${extra}`} {...current(active)}><Icon name={icon} /><span>{label}</span></a>
  );
  return (
    <header class="dashboard-header app-header" data-app-header>
      <h1 class="wordmark"><a href="/board">Conveyor</a></h1>
      <nav class="app-nav" aria-label="Dashboard views">
        {link("/board", "Line", "line", view === "board")}
        {link("/recent", "History", "history", view === "recent")}
        {link("/reports", "Reports", "reports", view === "reports", " app-nav-link--wide")}
        {operator && link("/operator", "Operator", "operator", view === "agent", " app-nav-link--phone")}
        <details class="setup-menu" data-theme-control data-setup-menu>
          <summary class="app-nav-link" {...current(SETUP_VIEWS.has(view))}><Icon name="setup" /><span>Setup</span></summary>
          <div class="header-popover setup-popover">
            {model.account && <p class="setup-account"><span class="account-avatar" aria-hidden="true">{model.account.avatar ?? "🐼"}</span><span class="account-username">{model.account.username}</span></p>}
            <ul class="setup-links">
              <li class="setup-phone-only"><a href="/reports" {...current(view === "reports")}>Reports</a></li>
              {(model.counts.attention > 0 || view === "attention") && <li><a href="/attention" {...current(view === "attention")}>Label problems <span class="tab-count">{model.counts.attention}</span></a></li>}
              <li><a href="/repositories" {...current(view === "repositories" || view === "repository")}>Repositories</a></li>
              <li><a href="/team" {...current(view === "team")}>Team</a></li>
              <li><a href="/graph" {...current(view === "graph")}>Graph</a></li>
            </ul>
            <details class="server-status setup-system" data-server-status>
              <summary aria-label="Connection state: Connecting"><span class="setup-system-name">System</span><span class="server-dot" aria-hidden="true" /><strong class="connection-state" data-connection-state>Connecting</strong></summary>
              <div class="setup-system-panel">{system}</div>
            </details>
            <ul class="setup-links">
              <li><a href="/settings/notifications" {...current(view === "notifications")}>Notifications</a></li>
              <li><a href="/profile" {...current(view === "profile")}>Profile</a></li>
              <li><a href="/about" {...current(view === "about")}>About Conveyor</a></li>
              {superuser && <li><a href="/accounts" {...current(view === "accounts")}>Accounts</a></li>}
            </ul>
            <section class="setup-theme" aria-label="Theme"><h2>Theme</h2><ThemeOptions /></section>
            <form class="logout-form" method="post" action="/logout"><input type="hidden" name="csrf" value={model.csrfToken} /><input type="hidden" name="pushEndpoint" value="" /><button class="logout action-button action-button--secondary" type="submit">Sign out</button></form>
          </div>
        </details>
      </nav>
      <span class="app-header-space" />
      {filters}
      <span class="connection-alert" data-connection-alert hidden><span data-connection-alert-text>Reconnecting…</span> <a data-session-sign-in hidden>Sign in again</a></span>
      <span class="server-storage-warning" data-storage-warning title="Storage pressure: see System in Setup" hidden><span aria-hidden="true">!</span><span class="sr-only">Storage pressure warning</span></span>
      {view !== "board" && <a href="/board#needs-you-heading" class="needs-you-link app-header-wide"><Icon name="diamond" class="needs-you-mark" /><span><strong>{needsYou}</strong> Needs you</span></a>}
      <span class="app-header-wide"><UsageRings model={model} /></span>
      <button type="button" class="icon-button theme-toggle" data-theme-toggle aria-label="Switch between light and dark"><Icon name="moon" class="theme-icon-moon" /><Icon name="sun" class="theme-icon-sun" /></button>
      {operator && <a href="/operator" class="icon-button operator-button app-header-wide" aria-label="Ask the Operator" title="Ask the Operator" {...current(view === "agent")}><Icon name="operator" /></a>}
    </header>
  );
}
