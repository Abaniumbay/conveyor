import type { NotificationPreferencesViewModel } from "./types";

const categories = [
  { id: "questions", label: "New questions requiring an answer" },
  { id: "stopped", label: "Issues entering blocked, error, needs intervention, or rejected" },
  { id: "done", label: "Issues reaching done" },
] as const;

/** The Notifications tab of Settings: the browser notifications, kept on the server. */
export function Notifications({ preferences, csrfToken }: { preferences: NotificationPreferencesViewModel | null; csrfToken: string }) {
  return (
    <div class="settings-tab-body">
      <section class="settings-section settings-section--form" aria-labelledby="browser-notifications-heading">
        <div>
          <h3 id="browser-notifications-heading">Browser notifications</h3>
          <p>Sent to this device even while Conveyor is closed. Permission is asked only when you turn one on; it needs a supported browser and HTTPS.</p>
          <p id="notification-status" class="settings-status" role="status" aria-live="polite">Checking browser support…</p>
        </div>
        {preferences === null ? <p class="status--loading" role="status">Loading…</p> : (
          <form id="notification-settings" class="settings-form notification-form" data-csrf={csrfToken}>
            <fieldset class="notification-options">
              <legend>Notify me when</legend>
              {categories.map((category) => (
                <label key={category.id}>
                  <input type="checkbox" name={category.id} checked={preferences[category.id]} />
                  <span>{category.label}</span>
                </label>
              ))}
            </fieldset>
            <div class="settings-actions"><button type="submit" class="action-button action-button--primary">Save browser notifications</button></div>
          </form>
        )}
      </section>
    </div>
  );
}
