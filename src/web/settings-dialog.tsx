// The Settings and About dialogs, which open over whatever page is shown.

import { Accounts, Profile } from "./account-pages";
import { Notifications } from "./notification-page";
import { ThemeOptions } from "./render";
import type { AppDialog, DashboardAccountViewModel, NotificationPreferencesViewModel, SettingsTab } from "./types";
import type { BuildInfo } from "../version";

const closeIcon = <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="m5 5 10 10M15 5 5 15" /></svg>;

function DialogHeader({ id, title }: { id: string; title: string }) {
  return (
    <header class="app-dialog-header">
      <h2 id={id} autoFocus tabIndex={-1}>{title}</h2>
      <button type="button" class="app-dialog-close" data-dialog-close aria-label={`Close ${title}`}>{closeIcon}</button>
    </header>
  );
}

export interface SettingsDialogProps {
  dialog: AppDialog | null;
  account: DashboardAccountViewModel;
  csrfToken: string;
  /** The browser-notification categories, once loaded. */
  preferences: NotificationPreferencesViewModel | null;
  /** The accounts, once loaded; only a superuser has the Users tab. */
  accounts: readonly DashboardAccountViewModel[] | null;
}

const TABS: readonly { id: SettingsTab; label: string; superuser?: true }[] = [
  { id: "notifications", label: "Notifications" },
  { id: "theme", label: "Theme" },
  { id: "users", label: "Users", superuser: true },
  { id: "profile", label: "Profile" },
];

/** Settings: notifications, the theme, the people who may sign in (a superuser only) and the person's own profile. */
export function SettingsDialog({ dialog, account, csrfToken, preferences, accounts }: SettingsDialogProps) {
  if (dialog?.kind !== "settings") return null;
  const tabs = TABS.filter((tab) => !tab.superuser || account.role === "superuser");
  const tab = tabs.some(({ id }) => id === dialog.tab) ? dialog.tab : "notifications";
  return (
    <dialog class="app-dialog settings-dialog" data-app-dialog="settings" aria-labelledby="settings-dialog-title">
      <DialogHeader id="settings-dialog-title" title="Settings" />
      <div class="settings-tabs" role="tablist" aria-label="Settings">
        {tabs.map(({ id, label }) => (
          <button type="button" role="tab" class="settings-tab" id={`settings-tab-${id}`} aria-selected={id === tab ? "true" : "false"} aria-controls="settings-tab-panel" data-settings-tab={id} key={id}>{label}</button>
        ))}
      </div>
      <div class="settings-tab-panel" id="settings-tab-panel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`}>
        {tab === "notifications" && <Notifications preferences={preferences} csrfToken={csrfToken} />}
        {tab === "theme" && (
          <div class="settings-tab-body">
            <section class="settings-section" aria-labelledby="theme-heading">
              <h3 id="theme-heading">Theme</h3>
              <p>System follows this device's light or dark setting. This browser keeps the choice.</p>
              <div class="theme-control" data-theme-control><span class="sr-only">Colour theme: <span data-theme-label>System</span></span><ThemeOptions /></div>
            </section>
          </div>
        )}
        {tab === "users" && (accounts === null ? <p class="status--loading" role="status">Loading…</p> : <Accounts accounts={accounts} currentId={account.id} csrfToken={csrfToken} />)}
        {tab === "profile" && <Profile account={account} csrfToken={csrfToken} />}
      </div>
    </dialog>
  );
}

/** About Conveyor: the running release, when it was built, the source and the licence. */
export function AboutDialog({ dialog, build }: { dialog: AppDialog | null; build: Pick<BuildInfo, "version" | "commit" | "builtAt" | "runtime"> | null }) {
  if (dialog?.kind !== "about") return null;
  if (!build) {
    return (
      <dialog class="app-dialog about-dialog" data-app-dialog="about" aria-labelledby="about-dialog-title">
        <DialogHeader id="about-dialog-title" title="About Conveyor" />
        <p class="status--loading" role="status">Loading…</p>
      </dialog>
    );
  }
  return (
    <dialog class="app-dialog about-dialog" data-app-dialog="about" aria-labelledby="about-dialog-title">
      <DialogHeader id="about-dialog-title" title="About Conveyor" />
      <div class="about-hero">
        <p class="about-wordmark">Conveyor</p>
        <p class="about-version">Version {build.version}</p>
        {build.version.startsWith("0.") && <p class="about-note">Pre-1.0 software: a release can change how things work.</p>}
      </div>
      <dl class="about-facts">
        {build.builtAt && <><dt>Released</dt><dd><time dateTime={build.builtAt} data-local-time>{build.builtAt}</time></dd></>}
        <dt>Build</dt><dd>{build.commit === "development" ? "Development build" : `Commit ${build.commit.slice(0, 12)}`}</dd>
        <dt>Runtime</dt><dd>Bun {build.runtime}</dd>
        <dt>Source</dt><dd><a href="https://github.com/Abaniumbay/conveyor" target="_blank" rel="noopener noreferrer">github.com/Abaniumbay/conveyor</a></dd>
        <dt>Releases</dt><dd><a href={`https://github.com/Abaniumbay/conveyor/releases/tag/v${build.version}`} target="_blank" rel="noopener noreferrer">Notes for {build.version}</a></dd>
        <dt>Licence</dt><dd>MIT licence</dd>
        <dt>Made by</dt><dd>Conveyor contributors</dd>
      </dl>
    </dialog>
  );
}
