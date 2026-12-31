// The one folding panel of the dashboard: a bordered section whose heading is a button that folds its
// body with the same animation everywhere. The browser application keeps whether each panel is open
// (see `applyFoldPanels` in app/behaviour.ts), so a redraw never unfolds what the reader folded.

import type { ComponentChildren } from "preact";

export const chevronIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>;

export interface FoldPanelProps {
  /** Names the panel: its toggle, its remembered state and the ids of its heading and body. */
  name: string;
  title: ComponentChildren;
  /** A count beside the title, in the panel count style. */
  count?: number;
  /** Whether the panel starts open, before the reader chooses. */
  open?: boolean;
  /** Extra classes of the section. */
  class?: string;
  /** The body's id, when another part of the page already names it. */
  bodyId?: string;
  /** Shown in the header beside the title. */
  aside?: ComponentChildren;
  /** Data attributes of the section, such as the board's own markers. */
  data?: Record<`data-${string}`, string | number | boolean>;
  children: ComponentChildren;
}

export function FoldPanel({ name, title, count, open = true, class: extra, bodyId, aside, data, children }: FoldPanelProps) {
  const body = bodyId ?? `${name}-body`;
  return (
    <section class={extra ? `fold-panel ${extra}` : "fold-panel"} id={name} aria-labelledby={`${name}-heading`} data-fold-panel={name} data-fold-default={open ? "open" : "closed"} {...data}>
      <header>
        <h2 id={`${name}-heading`}>
          <button type="button" class="line-toggle" data-fold-toggle={name} aria-expanded={open ? "true" : "false"} aria-controls={body}>
            <span>{title}{count !== undefined && <> <span class="fold-panel-count">({count})</span></>}</span>
            {chevronIcon}
          </button>
        </h2>
        {aside}
      </header>
      <div class="fold-body" id={body}><div class="fold-inner">{children}</div></div>
    </section>
  );
}

/** A panel that does not fold: the same bordered section with a heading, its content always shown. */
export function HeadedPanel({ name, title, count, class: extra, aside, children }: Pick<FoldPanelProps, "name" | "title" | "count" | "class" | "aside" | "children">) {
  return (
    <section class={`fold-panel fold-panel--static${extra ? ` ${extra}` : ""}`} id={name} aria-labelledby={`${name}-heading`}>
      <header>
        <h2 id={`${name}-heading`}>{title}{count !== undefined && <> <span class="fold-panel-count">({count})</span></>}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}
