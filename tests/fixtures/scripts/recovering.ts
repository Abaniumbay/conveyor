// Test fixture: logs each phase it is called with to ./calls.log and prints ./control.json[phase] as its stdout.
// Each log line also carries the script's NSpid entries: two or more mean it runs in a PID namespace of its own.
import { appendFileSync, readFileSync } from "node:fs";

const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
const nspid = readFileSync("/proc/self/status", "utf8").split("\n").find((line) => line.startsWith("NSpid:"))?.split(/\s+/).slice(1) ?? [];
appendFileSync("calls.log", `${JSON.stringify({ ...input, nspid })}\n`);
const control = JSON.parse(readFileSync("control.json", "utf8"));
console.log(JSON.stringify(control[input.phase ?? "legacy"]));
