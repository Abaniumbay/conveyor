import { describe, expect, test } from "bun:test";

import { serviceWorker } from "../../src/web/pwa";

/** Evaluates the service-worker script against a stub `self` and returns what its push listener shows. */
function notificationFor(data: unknown): { title: string; options: { body: string; data: { url: string } } } {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Array<{ title: string; options: { body: string; data: { url: string } } }> = [];
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener); },
    registration: { showNotification: (title: string, options: { body: string; data: { url: string } }) => { shown.push({ title, options }); return Promise.resolve(); } },
    location: { origin: "https://conveyor.example.com" },
  };
  new Function("self", serviceWorker)(self);
  listeners.get("push")!({ data: { json: () => data }, waitUntil: () => {} });
  return shown[0]!;
}

describe("service worker push notifications", () => {
  test("AC-10.3: a stop shows the pushed title and sentence; other categories keep the generic text", () => {
    const stopped = notificationFor({ category: "stopped", url: "/issues/app/1", title: "Add search", body: "The builder stopped." });
    expect(stopped.title).toBe("Add search");
    expect(stopped.options.body).toBe("The builder stopped.");
    expect(stopped.options.data.url).toBe("/issues/app/1");
    const done = notificationFor({ category: "done", url: "/board" });
    expect(done.title).toBe("Conveyor update");
    expect(done.options.body).toBe("There is an update in Conveyor.");
    const sneaky = notificationFor({ category: "done", url: "/board", title: "Injected", body: "Injected text" });
    expect(sneaky.title).toBe("Conveyor update");
  });
});
