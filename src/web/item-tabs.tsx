// The item page's tab list and panels: Story, Findings and Logs. The server draws them empty, and the
// browser application fills them from their endpoints; both use this markup so the tabs stay the same.

import type { ComponentChildren } from "preact";

export type DetailTab = "story" | "findings" | "activity";

const TABS: readonly { tab: DetailTab; label: string; panel: string }[] = [
  { tab: "story", label: "Story", panel: "story" },
  { tab: "findings", label: "Findings", panel: "findings" },
  { tab: "activity", label: "Logs", panel: "activity" },
];

/** How many rows each tab holds, once its data has loaded; `more` marks a list that has older entries still to load. */
export type TabCounts = Partial<Record<DetailTab, { count: number; more?: boolean }>>;

export function ItemTabList({ id, shown, counts = {} }: { id: string; shown: DetailTab; counts?: TabCounts }) {
  return (
    <nav class="details-tabs" aria-label="Issue detail sections" role="tablist">
      {TABS.map(({ tab, label, panel }) => {
        const count = counts[tab];
        return (
          <button type="button" role="tab" id={`${id}-${panel}-tab`} aria-controls={`${id}-${panel}`} aria-selected={shown === tab ? "true" : "false"} tabIndex={shown === tab ? 0 : -1} data-detail-tab={tab} key={tab}>
            {label}{count && <span class="tab-count" data-tab-count> {count.count}{count.more ? "+" : ""}</span>}
          </button>
        );
      })}
    </nav>
  );
}

export function ItemTabPanel({ id, tab, shown, children }: { id: string; tab: DetailTab; shown: DetailTab; children?: ComponentChildren }) {
  const panel = TABS.find((candidate) => candidate.tab === tab)?.panel ?? tab;
  return (
    <section id={`${id}-${panel}`} role="tabpanel" aria-labelledby={`${id}-${panel}-tab`} data-detail-panel={tab} hidden={shown !== tab}>
      {children}
    </section>
  );
}

/** The message field under the Story: what is written goes to the current or next agent. */
export function ConversationCompose({ id }: { id: string }) {
  return (
    <form class="conversation-compose" data-conversation-form>
      <label for={`${id}-message`}>Message the agents</label>
      <textarea id={`${id}-message`} name="message" rows={3} maxLength={4000} required placeholder="Add context or steer the work…" />
      <div class="conversation-compose-actions">
        <span>Goes to the current or next run. Up to 4,000 characters.</span>
        <button type="submit" class="action-button action-button--secondary">Send</button>
      </div>
      <p class="conversation-compose-status" role="status" data-conversation-status />
    </form>
  );
}

/** The tabs as the server draws them, before the application has loaded anything. */
export function EmptyItemTabs({ id }: { id: string }) {
  return (
    <>
      <ItemTabList id={id} shown="story" />
      <ItemTabPanel id={id} tab="story" shown="story"><ConversationCompose id={id} /></ItemTabPanel>
      <ItemTabPanel id={id} tab="findings" shown="story" />
      <ItemTabPanel id={id} tab="activity" shown="story" />
    </>
  );
}
