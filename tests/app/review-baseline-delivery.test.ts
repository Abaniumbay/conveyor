import { afterEach, expect, test } from "bun:test";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

const worlds: DeliveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((w) => w.close())); });

test("probe", async () => {
  const starts: string[] = [];
  const w = await deliveryWorld({ requireDescription: true, pushOnReturn: true, onAgent: (e) => { if (e.stage === "review") starts.push(e.host.headSha); } });
  worlds.push(w);
  await w.drive();
  console.log(starts, w.prompts.filter((p) => p.stage === "review").map((p) => p.prompt.slice(0, 3000)));
});
