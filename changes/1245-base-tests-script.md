---
section: Added
---

This repository has `scripts/base-tests.ts`, a base-test command for Bun repositories: it installs the dependencies from the frozen lock file, runs exactly an item's linked tests with `bun test` and writes the JUnit report. The "Base-test run" section of docs/configuration.md shows it as the example; its step's network must reach the package registry.
