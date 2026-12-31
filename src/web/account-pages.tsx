import type { ComponentChildren } from "preact";
import type { DashboardAccountViewModel } from "./types";

export const PROFILE_AVATARS = ["🐼", "🦊", "🐨", "🐯", "🐸", "🦉", "🐙", "🦁"] as const;

const closeIcon = <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="m5 5 10 10M15 5 5 15" /></svg>;
const plusIcon = <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M10 4v12M4 10h12" /></svg>;
const pencilIcon = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>;

const roleName = (role: DashboardAccountViewModel["role"]) => (role === "superuser" ? "Superuser" : "User");

/** A small dialog over Settings, opened by a button naming its id in `data-full-result-open`; Escape, Cancel or a click beside it closes it. */
function FormDialog({ id, title, children }: { id: string; title: string; children: ComponentChildren }) {
  return (
    <dialog class="app-dialog form-dialog" id={id} aria-labelledby={`${id}-title`}>
      <header class="app-dialog-header">
        <h2 id={`${id}-title`} autoFocus tabIndex={-1}>{title}</h2>
        <button type="button" class="app-dialog-close" data-dialog-close aria-label={`Close ${title}`}>{closeIcon}</button>
      </header>
      {children}
    </dialog>
  );
}

function FormActions({ submit, destructive = false }: { submit: string; destructive?: boolean }) {
  return (
    <div class="form-dialog-actions">
      <span role="status" aria-live="polite" data-form-status />
      <button type="button" class="action-button action-button--secondary" data-dialog-close>Cancel</button>
      <button type="submit" class={`action-button ${destructive ? "action-button--destructive" : "action-button--primary"}`}>{submit}</button>
    </div>
  );
}

/** The Users tab: everyone who may sign in, each with their own reset and delete, and Add user. */
export function Accounts({ accounts, currentId, csrfToken }: { accounts: readonly DashboardAccountViewModel[]; currentId: string; csrfToken: string }) {
  return (
    <div class="settings-tab-body">
      <section class="settings-section" aria-labelledby="account-list-heading">
        <header class="settings-section-header">
          <div>
            <h3 id="account-list-heading">People with access</h3>
            <p>{accounts.length === 1 ? "1 account" : `${accounts.length} accounts`}</p>
          </div>
          <button type="button" class="action-button action-button--primary action-button--icon" data-full-result-open="account-create-dialog">{plusIcon}Add user</button>
        </header>
        <p class="settings-flash" role="status" aria-live="polite" data-account-list-status />
        <ul class="account-list" data-account-list>
          {accounts.map((account) => {
            const passwordId = `account-password-${account.id}`;
            const deleteId = `account-delete-${account.id}`;
            return (
              <li class="account-row" key={account.id}>
                <span class="account-row-avatar" aria-hidden="true">{account.avatar}</span>
                <span class="account-row-name"><strong>{account.username}</strong>{account.id === currentId && <span class="account-row-you">You</span>}</span>
                <span class={`account-role account-role--${account.role}`}>{roleName(account.role)}</span>
                <span class="account-row-actions">
                  <button type="button" class="action-button action-button--secondary" data-full-result-open={passwordId} aria-label={`Reset the password of ${account.username}`}>Reset password</button>
                  {account.role === "user" && <button type="button" class="action-button action-button--quiet-destructive" data-full-result-open={deleteId} aria-label={`Delete ${account.username}`}>Delete</button>}
                </span>
                <FormDialog id={passwordId} title={`Reset ${account.username}'s password`}>
                  <form class="settings-form" method="post" action={`/api/accounts/${encodeURIComponent(account.id)}/password`} data-account-action-form data-account-username={account.username}>
                    <input type="hidden" name="csrf" value={csrfToken} />
                    <label for={`${passwordId}-field`}>New password</label>
                    <input id={`${passwordId}-field`} name="password" type="password" minLength={12} maxLength={1024} autoComplete="new-password" required />
                    <p class="form-dialog-note">At least 12 characters. Their existing sessions end.</p>
                    <FormActions submit="Reset password" />
                  </form>
                </FormDialog>
                {account.role === "user" && (
                  <FormDialog id={deleteId} title={`Delete ${account.username}`}>
                    <form class="settings-form" method="post" action={`/api/accounts/${encodeURIComponent(account.id)}/delete`} data-account-action-form data-account-delete data-account-username={account.username}>
                      <input type="hidden" name="csrf" value={csrfToken} />
                      <p class="form-dialog-note">They can no longer sign in. This cannot be undone.</p>
                      <label for={`${deleteId}-field`}>Type {account.username} to confirm</label>
                      <input id={`${deleteId}-field`} name="confirmation" autoComplete="off" required />
                      <FormActions submit="Delete account" destructive />
                    </form>
                  </FormDialog>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      <FormDialog id="account-create-dialog" title="Add user">
        <form class="settings-form" method="post" action="/api/accounts" data-account-create-form>
          <input type="hidden" name="csrf" value={csrfToken} />
          <label for="account-username">Username</label>
          <input id="account-username" name="username" maxLength={64} autoComplete="off" required />
          <label for="account-password">Initial password</label>
          <input id="account-password" type="password" name="password" minLength={12} autoComplete="new-password" required />
          <p class="form-dialog-note">New accounts start as regular users. Share the initial password securely.</p>
          <FormActions submit="Add user" />
        </form>
      </FormDialog>
    </div>
  );
}

/** The Profile tab: the avatar opens the choice of avatars, and choosing one saves it; the password changes in its own dialog. */
export function Profile({ account, csrfToken }: { account: DashboardAccountViewModel; csrfToken: string }) {
  return (
    <div class="settings-tab-body">
      <section class="profile-summary" aria-label="Your profile">
        <button type="button" class="profile-avatar-button" data-full-result-open="avatar-dialog" aria-label="Change your avatar" title="Change your avatar">
          <span class="profile-avatar" data-profile-avatar aria-hidden="true">{account.avatar}</span>
          <span class="profile-avatar-edit">{pencilIcon}</span>
        </button>
        <div><h3>{account.username}</h3><p>{roleName(account.role)}</p></div>
      </section>
      <section class="settings-section settings-section--card" aria-labelledby="password-heading">
        <header class="settings-section-header">
          <div>
            <h3 id="password-heading">Password</h3>
            <p>Changing it signs out every session, including this one.</p>
          </div>
          <button type="button" class="action-button action-button--secondary" data-full-result-open="password-dialog">Change password</button>
        </header>
      </section>
      <FormDialog id="avatar-dialog" title="Choose your avatar">
        <form class="avatar-form" method="post" action="/api/profile/avatar" data-profile-avatar-form>
          <input type="hidden" name="csrf" value={csrfToken} />
          <div class="avatar-grid" role="group" aria-label="Avatars">
            {PROFILE_AVATARS.map((avatar) => (
              <button type="submit" name="avatar" value={avatar} class="avatar-choice" aria-pressed={avatar === account.avatar ? "true" : "false"} aria-label={`Use ${avatar}`} key={avatar}>{avatar}</button>
            ))}
          </div>
          <p class="form-dialog-note" role="status" aria-live="polite" data-form-status>Choosing one saves it.</p>
        </form>
      </FormDialog>
      <FormDialog id="password-dialog" title="Change password">
        <form class="settings-form" method="post" action="/api/profile/password">
          <input type="hidden" name="csrf" value={csrfToken} />
          <label for="current-password">Current password</label>
          <input id="current-password" name="currentPassword" type="password" autoComplete="current-password" required />
          <label for="new-password">New password</label>
          <input id="new-password" name="newPassword" type="password" minLength={12} autoComplete="new-password" required />
          <p class="form-dialog-note">At least 12 characters. You sign in again afterwards.</p>
          <FormActions submit="Change password" />
        </form>
      </FormDialog>
    </div>
  );
}
