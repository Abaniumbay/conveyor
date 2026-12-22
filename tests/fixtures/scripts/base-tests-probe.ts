// The probe of the base-test tests. It is both the base-test command (request `{ tests, report }` on stdin) and a
// `script.run` script (request with `phase`), so the two can be compared. What it does is set by the JSON in $PROBE.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const plan = JSON.parse(process.env.PROBE ?? "{}");
const request = JSON.parse(await Bun.stdin.text());
const attempt = (action: () => unknown) => { try { action(); return true; } catch { return false; } };

const seen: Record<string, string | null> = {};
for (const file of plan.read ?? []) seen[file] = existsSync(file) ? readFileSync(file, "utf8") : null;
const readable: Record<string, boolean> = {};
for (const file of plan.readable ?? []) readable[file] = attempt(() => readFileSync(file));
const ownWrite = plan.probeOwn ? attempt(() => { writeFileSync("own.txt", "x"); readFileSync("own.txt"); }) : null;
const connected = plan.connect
  ? await new Promise<boolean>((resolve) => {
    const socket = net.connect(plan.connect, "127.0.0.1");
    socket.on("connect", () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
    setTimeout(() => resolve(false), 2000);
  })
  : null;
const observed = { request, cwd: process.cwd(), seen, readable, ownWrite, connected };
if (plan.log) appendFileSync(plan.log, `${JSON.stringify(observed)}\n`);

if (request.phase) {
  console.log(JSON.stringify({ outcome: "success", summary: JSON.stringify(observed) }));
  process.exit(0);
}

if (plan.marker) writeFileSync(plan.marker, "ran");
if (plan.started) writeFileSync(plan.started, "1");
if (plan.sleepMs) await Bun.sleep(plan.sleepMs);
if (plan.gate) while (!existsSync(plan.gate)) await Bun.sleep(20);
for (const [file, content] of Object.entries(plan.write ?? {})) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content as string); }
if (plan.report !== undefined || plan.symlinkTo) {
  mkdirSync(path.dirname(request.report), { recursive: true });
  rmSync(request.report, { force: true });
  if (plan.symlinkTo) symlinkSync(plan.symlinkTo, request.report);
  else writeFileSync(request.report, plan.report);
}
process.exit(plan.exit ?? 0);
