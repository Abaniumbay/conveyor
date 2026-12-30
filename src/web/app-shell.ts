// The page the browser application starts from: the same for every reader, with no data in it. It
// shows a skeleton in the shape of the stage track until the application has loaded the live model.

import { appHeaderCss, dashboardCss, graphCss, quotaHeaderCss, stickyNavigationCss, stickyNavigationOverridesCss } from "./styles";

const skeletonCss = `
.app-skeleton{box-sizing:border-box;min-height:100vh;padding:0 clamp(.75rem,2vw,1.5rem) 1rem;display:grid;gap:1.25rem;align-content:start}
.app-skeleton [data-bone]{background:var(--panel);border:1px solid var(--line);border-radius:8px;opacity:.55;animation:app-skeleton-pulse 1.4s ease-in-out infinite}
.app-skeleton-header{height:64px;margin:0 calc(-1 * clamp(.75rem,2vw,1.5rem));border-width:0 0 1px!important;border-radius:0!important}
.app-skeleton-counts{display:flex;flex-wrap:wrap;gap:.75rem}
.app-skeleton-counts [data-bone]{width:8.5rem;height:2.75rem}
.app-skeleton-track{position:relative;display:grid;grid-template-columns:repeat(7,minmax(0,1fr));padding-top:5rem}
.app-skeleton-track>[data-bone]{position:absolute;left:0;right:0;top:calc(5rem + 10px);height:10px;border-radius:5px}
.app-skeleton-station{position:relative;display:grid;justify-items:center;gap:.6rem}
.app-skeleton-station [data-bone]:first-child{width:30px;height:30px;border-radius:50%}
.app-skeleton-station [data-bone]:nth-child(2){width:60%;height:2.25rem}
.app-skeleton-station [data-bone]:nth-child(3){width:80%;height:2.5rem}
.app-skeleton[data-failed] [data-bone]{animation:none}
.app-skeleton-failed{display:none;margin:0;color:var(--stop-text)}
.app-skeleton[data-failed] .app-skeleton-failed{display:block}
@keyframes app-skeleton-pulse{50%{opacity:.25}}
@media(prefers-reduced-motion:reduce){.app-skeleton [data-bone]{animation:none}}
@media(max-width:760px){.app-skeleton-counts{flex-wrap:nowrap}.app-skeleton-counts [data-bone]{flex:1;width:auto;height:3.5rem}.app-skeleton-track{grid-template-columns:repeat(4,minmax(0,1fr));row-gap:1.5rem;padding-top:0}.app-skeleton-track>[data-bone]{display:none}}
`;

/** A station of the track: its circle, its count and name, and one item below it. */
const station = `<div class="app-skeleton-station"><div data-bone></div><div data-bone></div><div data-bone></div></div>`;

/** The application's page; `scriptVersion` names the script so each version is cached on its own. */
export function dashboardAppShell(scriptVersion: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#F1F4FB" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#0C1122" media="(prefers-color-scheme: dark)"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><title>Conveyor</title><script src="/assets/theme.js"></script><style>${dashboardCss}${graphCss}${quotaHeaderCss}${stickyNavigationCss}${stickyNavigationOverridesCss}${appHeaderCss}${skeletonCss}</style><script type="module" src="/assets/app.js?v=${encodeURIComponent(scriptVersion)}"></script><script src="/assets/notifications.js" defer></script></head><body data-dashboard-view="board"><div id="app"><div class="app-skeleton" data-app-skeleton role="status" aria-live="polite" aria-busy="true"><span class="sr-only">Loading the dashboard…</span><div class="app-skeleton-header" data-bone></div><div class="app-skeleton-counts">${"<div data-bone></div>".repeat(4)}</div><div class="app-skeleton-track"><div data-bone></div>${station.repeat(7)}</div><p class="app-skeleton-failed" role="alert">The dashboard could not load. Reload the page to try again.</p></div></div></body></html>`;
}
