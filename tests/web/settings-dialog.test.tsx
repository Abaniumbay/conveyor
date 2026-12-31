import { describe, expect, test } from "bun:test";
import renderToString from "preact-render-to-string";

import { AboutDialog, SettingsDialog, type SettingsDialogProps } from "../../src/web/settings-dialog";
import type { SettingsTab } from "../../src/web/types";

const admin = { id: "admin", username: "admin", role: "superuser" as const, avatar: "🦊" };
const reader = { id: "reader", username: "reader <safe>", role: "user" as const, avatar: "🐸" };

function settings(tab: SettingsTab, props: Partial<SettingsDialogProps> = {}): string {
  return renderToString(
    <SettingsDialog
      dialog={{ kind: "settings", tab }}
      account={admin}
      csrfToken="csrf-token"
      preferences={{ questions: true, stopped: false, done: true }}
      accounts={[admin, reader]}
      {...props}
    />,
  );
}

const primaryActions = (html: string) => (html.match(/class="[^"]*action-button--primary/g) ?? []).length;
/** The small dialogs a tab opens over Settings, each its own surface, and the tab without them. */
const FORM_DIALOG = /<dialog class="app-dialog form-dialog"[\s\S]*?<\/dialog>/g;
const formDialogs = (html: string) => html.match(FORM_DIALOG) ?? [];
const withoutFormDialogs = (html: string) => html.replaceAll(FORM_DIALOG, "");

describe("the Settings dialog", () => {
  test("is a dialog only while one of its tabs is open", () => {
    expect(settings("theme")).toContain('<dialog class="app-dialog settings-dialog" data-app-dialog="settings"');
    expect(renderToString(<SettingsDialog dialog={{ kind: "about" }} account={admin} csrfToken="c" preferences={null} accounts={null} />)).toBe("");
  });

  test("offers a superuser the Users tab", () => {
    expect(settings("notifications")).toContain('data-settings-tab="users"');
  });

  test("offers another account no Users tab, and shows Notifications for its address", () => {
    const html = settings("users", { account: reader });
    expect(html).not.toContain('data-settings-tab="users"');
    expect(html).not.toContain("data-account-list");
    expect(html).toContain('id="notification-settings"');
  });

  test("marks the open tab as selected", () => {
    expect(settings("profile")).toContain('aria-selected="true" aria-controls="settings-tab-panel" data-settings-tab="profile"');
  });

  test("keeps at most one primary action in each tab", () => {
    for (const tab of ["notifications", "theme", "users", "profile"] as const) {
      expect(primaryActions(withoutFormDialogs(settings(tab))), `${tab} has more than one primary action`).toBeLessThanOrEqual(1);
      for (const dialog of formDialogs(settings(tab))) expect(primaryActions(dialog), `a dialog of ${tab} has more than one primary action`).toBeLessThanOrEqual(1);
    }
  });

  test("the Theme tab offers the three themes as plain buttons, System chosen until the browser says otherwise", () => {
    const html = settings("theme");
    expect(html).toContain("data-theme-control");
    expect(html).toContain('<button type="button" data-theme-choice="system" aria-pressed="true">System</button>');
    expect(html).toContain('<button type="button" data-theme-choice="light" aria-pressed="false">Light</button>');
    expect(html).toContain('<button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>');
  });

  test("the Notifications tab keeps the browser-notification form with the saved categories", () => {
    const html = settings("notifications");
    expect(html).toContain('id="notification-settings" class="settings-form notification-form"');
    expect(html).toContain('name="questions" checked');
    expect(html).toContain('name="done" checked');
    expect(html).not.toContain('name="stopped" checked');
  });

  test("the Notifications tab says the saved categories are loading until they arrive", () => {
    const html = settings("notifications", { preferences: null });
    expect(html).not.toContain('id="notification-settings"');
    expect(html).toContain("Loading…");
  });

  test("the Users tab lists the accounts, each with its reset and delete in a small dialog, names as text", () => {
    const html = settings("users");
    expect(html).toContain('data-account-list="true"');
    expect(html).toContain('data-full-result-open="account-create-dialog">');
    const create = formDialogs(html).find((dialog) => dialog.includes('id="account-create-dialog"'))!;
    expect(create).toContain('data-account-create-form="true"');
    expect(create).toContain('<button type="submit" class="action-button action-button--primary">Add user</button>');
    expect(html).toContain('aria-label="Reset the password of reader &lt;safe>">Reset password</button>');
    expect(html).toContain('<button type="submit" class="action-button action-button--primary">Reset password</button>');
    expect(html).toContain('class="action-button action-button--destructive">Delete account</button>');
    expect(html).toContain('class="action-button action-button--secondary" data-dialog-close="true">Cancel</button>');
    expect(html).toContain('action="/api/accounts/admin/password"');
    expect(html).toContain('action="/api/accounts/reader/delete"');
    expect(html).toContain("Type reader &lt;safe> to confirm");
    expect(html).not.toContain('action="/api/accounts/admin/delete"');
    expect(html).not.toContain("reader <safe>");
  });

  test("the Users tab says the accounts are loading until they arrive", () => {
    const html = settings("users", { accounts: null });
    expect(html).not.toContain("data-account-list");
    expect(html).toContain("Loading…");
  });

  test("the Profile tab changes the avatar with one click and the password in a small dialog", () => {
    const html = settings("profile");
    expect(html).toContain('data-profile-avatar-form="true"');
    // Each avatar is its own submit button: choosing one saves it, so there is no Save button.
    expect(html).toContain('<button type="submit" name="avatar" value="🦊" class="avatar-choice" aria-pressed="true"');
    expect(html).toMatch(/<button type="submit" name="avatar" value="(?!🦊)[^"]+" class="avatar-choice" aria-pressed="false"/);
    expect(html).not.toContain(">Save</button>");
    expect(html).toContain('data-full-result-open="password-dialog">Change password</button>');
    const password = formDialogs(html).find((dialog) => dialog.includes('id="password-dialog"'))!;
    expect(password).toContain('<button type="submit" class="action-button action-button--primary">Change password</button>');
  });
});

describe("the About dialog", () => {
  const release: { version: string; commit: string; builtAt: string | null; runtime: string } = { version: "0.39.0", commit: "0123456789abcdef", builtAt: "2026-12-20T10:00:00.000Z", runtime: "1.5.0" };
  const about = (build: typeof release | null) => renderToString(<AboutDialog dialog={{ kind: "about" }} build={build} />);

  test("shows the running release and when it was built", () => {
    const html = about(release);
    expect(html).toContain("Version 0.39.0");
    expect(html).toContain('<dt>Released</dt><dd><time datetime="2026-12-20T10:00:00.000Z"');
    expect(html).toContain("Commit 0123456789ab");
    expect(html).toContain("Bun 1.5.0");
  });

  test("says a pre-1.0 release can change how things work", () => {
    expect(about(release)).toContain("Pre-1.0 software");
  });

  test("links the source and the release's notes in a new tab", () => {
    const html = about(release);
    expect(html).toContain('href="https://github.com/Abaniumbay/conveyor" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('href="https://github.com/Abaniumbay/conveyor/releases/tag/v0.39.0"');
  });

  test("names the licence and the authors", () => {
    const html = about(release);
    expect(html).toContain("MIT licence");
    expect(html).toContain("Conveyor contributors");
  });

  test("leaves out the release date of a development build", () => {
    const html = about({ ...release, commit: "development", builtAt: null });
    expect(html).toContain("Development build");
    expect(html).not.toContain("Released");
  });

  test("says it is loading until the server's build arrives", () => {
    expect(about(null)).toContain("Loading…");
  });

  test("renders nothing while Settings is the open dialog", () => {
    expect(renderToString(<AboutDialog dialog={{ kind: "settings", tab: "theme" }} build={release} />)).toBe("");
  });
});

