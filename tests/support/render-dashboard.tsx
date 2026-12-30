import renderToString from "preact-render-to-string";

import { dashboardAppShell } from "../../src/web/app-shell";
import { boardSelectionFromUrl, boardViewModel } from "../../src/web/app/derive";
import { normalizeDashboard } from "../../src/web/model";
import { DashboardBody, prepareDashboardRender } from "../../src/web/render";
import type { DashboardViewModel } from "../../src/web/types";

/**
 * The page the browser shows for a view model: the application's shell (its styles and scripts)
 * with the dashboard the application draws into it, for assertions on the rendered page.
 */
export function renderDashboard(model: DashboardViewModel): string {
  prepareDashboardRender(model);
  const body = renderToString(<DashboardBody model={model} />);
  const shell = dashboardAppShell("test");
  const start = shell.indexOf('<div id="app">');
  const end = shell.lastIndexOf("</body>");
  return `${shell.slice(0, start)}<div id="app">${body}</div>${shell.slice(end)}`;
}

/** The board the browser draws from the live model of `model`, for a superuser: with each item's state and the Needs you cards. */
export function renderLiveBoard(model: DashboardViewModel): string {
  return renderDashboard(boardViewModel({
    model: normalizeDashboard(model), account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" }, csrfToken: model.csrfToken,
    selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/board")),
  }));
}
