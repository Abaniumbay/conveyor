import { setDefaultTimeout } from "bun:test";

// The per-test timeout guards against hangs; it is not a speed requirement. Agent checks run on a
// slow, shared host where a delivery test that takes under a second locally can exceed Bun's
// 5-second default. A test that needs its own limit still passes it explicitly.
// In Bun 1.5 this reaches only the first file of a run, so the package scripts and CI also pass `--timeout 60000`;
// it stays for a single file run with plain `bun test`.
setDefaultTimeout(60_000);
