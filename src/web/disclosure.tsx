// One collapsible section of an item's Summary. A native <details> gives keyboard (Enter, Space) and touch
// for free, and keeps the person's choice across redraws: the default is handed over once, when the
// section first appears, and never again, so a live patch cannot re-apply it.

import type { ComponentChildren } from "preact";
import { createContext } from "preact";
import { useContext, useRef } from "preact/hooks";

/** The open item panel's id: sections take their in-page id from it, so two panels never share one. */
export const SectionScope = createContext("");

export function sectionDomId(scope: string, name: string): string {
  return `${scope}-section-${name}`;
}

export function SummarySection({ name, title, meta, open = false, class: className, label, onToggle, children }: {
  name: string;
  title: ComponentChildren;
  /** What is inside, shown in the heading so a collapsed section still says something. */
  meta?: ComponentChildren;
  /** The default, applied only when the section first appears. */
  open?: boolean;
  class?: string;
  label?: string;
  /** Told whenever the reader opens or closes the section. */
  onToggle?: (open: boolean) => void;
  children: ComponentChildren;
}) {
  const initial = useRef(open);
  const scope = useContext(SectionScope);
  return (
    <details id={scope ? sectionDomId(scope, name) : undefined} class={`summary-section${className ? ` ${className}` : ""}`} data-summary-section={name} aria-label={label} open={initial.current} {...(onToggle ? { onToggle: (event: Event) => { if (event.currentTarget instanceof HTMLDetailsElement) onToggle(event.currentTarget.open); } } : {})}>
      <summary class="summary-heading">
        <span class="summary-title">{title}</span>
        {meta !== undefined && meta !== null && meta !== "" && <span class="summary-meta">{meta}</span>}
      </summary>
      <div class="summary-body">{children}</div>
    </details>
  );
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
