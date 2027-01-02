import * as webpush from "web-push";
import type { AccountStore } from "../db/ports";
import type { PushEvent, PushSubscription } from "../db/store";

export interface PushConfiguration {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export type PushSender = (subscription: webpush.PushSubscription, payload: string) => Promise<unknown>;

/** The configured VAPID keys (`web.push`), else the CONVEYOR_VAPID_* variables; null when incomplete or invalid. */
export function pushConfiguration(
  configured?: PushConfiguration,
  environment: NodeJS.ProcessEnv = process.env,
): PushConfiguration | null {
  const publicKey = configured?.publicKey ?? environment.CONVEYOR_VAPID_PUBLIC_KEY ?? "";
  const privateKey = configured?.privateKey ?? environment.CONVEYOR_VAPID_PRIVATE_KEY ?? "";
  const subject = configured?.subject ?? environment.CONVEYOR_VAPID_SUBJECT ?? "";
  if (!publicKey || !privateKey || !subject || !/^https:\/\//.test(subject) && !/^mailto:/.test(subject)) return null;
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

/** Where a notification opens and, for a stop, the item's title and what happened. */
export interface PushTarget { url: string; title: string; body: string }

/** Only a stop and an environment report carry text; every other notification says only that there is an update. */
function textOf(store: AccountStore, event: ReturnType<AccountStore["pendingPushEvents"]>[number], resolved: PushTarget | string): { title?: string; body?: string } {
  if (event.category === "stopped" && typeof resolved !== "string" && resolved.body !== "") return { title: resolved.title, body: resolved.body };
  const environmentText = event.category === "environment" ? store.pushEventText(event) : null;
  return environmentText ? { body: environmentText } : {};
}

export async function deliverPushEvents(
  store: AccountStore,
  resolveTarget: (issueId: string, stopId: string | null) => Promise<PushTarget | string | null> | PushTarget | string | null,
  configuration: PushConfiguration | null,
  send: PushSender = (subscription, payload) => webpush.sendNotification(subscription, payload),
): Promise<void> {
  if (!configuration) return;
  for (const event of store.pendingPushEvents()) {
    // An environment report names the repository and its text is built from the stored problem now, so the row carries none.
    const resolved = event.category === "environment" ? (event.id.startsWith("operator:") ? "/steering" : event.id.startsWith("harness-login:") ? "/" : `/repositories/${encodeURIComponent(event.target)}`) : await resolveTarget(event.target, event.stopId ?? null);
    if (!resolved) continue;
    const target = typeof resolved === "string" ? resolved : resolved.url;
    const text = textOf(store, event, resolved);
    for (const subscription of store.pushEventSubscriptions(event.id)) {
      if (!store.claimPushDelivery(event.id, subscription.id)) continue;
      try {
        await send(toWebPushSubscription(subscription), JSON.stringify({
          category: event.category,
          url: target,
          ...text,
        }));
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) store.deletePushSubscription(subscription.accountId, subscription.endpoint);
      }
    }
  }
}

function toWebPushSubscription(subscription: PushSubscription): webpush.PushSubscription {
  return { endpoint: subscription.endpoint, keys: subscription.keys };
}
