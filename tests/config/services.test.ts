import { describe, expect, test } from "bun:test";

import { resolveStepServices } from "../../src/config/services";
import { load, rejection } from "./run-access-fixture";

const IMAGE = { reference: "docker.io/library/postgres:18" };
const READY = { command: ["pg_isready", "-h", "127.0.0.1"], interval: "1s", timeout: "60s" };
const POSTGRES = {
  image: IMAGE,
  ports: [5432],
  environment: { POSTGRES_PASSWORD: "test" },
  readiness: READY,
  resources: { memory: "1GiB", cpus: 1 },
  values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" },
};
const MAILPIT = { image: { reference: "docker.io/axllent/mailpit:latest" }, ports: [1025, 8025], readiness: READY };
const withServices = (services: unknown) => ({ repositories: { repo: { extra: { services } } } });
const withPostgres = (change: Record<string, unknown>) => withServices({ postgres: { ...POSTGRES, ...change } });

describe("repository services", () => {
  test("AC-1.1: a services block with every field loads and keeps its values", async () => {
    const config = await load(withServices({ postgres: POSTGRES, mailpit: MAILPIT }));
    const { postgres, mailpit } = config.repositories.repo!.services!;
    expect(postgres).toEqual({
      image: IMAGE,
      ports: [5432],
      environment: { POSTGRES_PASSWORD: "test" },
      readiness: { command: ["pg_isready", "-h", "127.0.0.1"], interval: 1000, timeout: 60_000 },
      resources: { memory: "1GiB", cpus: 1 },
      values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" },
    });
    expect(mailpit!.ports).toEqual([1025, 8025]);
    expect(mailpit!.environment).toEqual({});
    expect(mailpit!.values).toEqual({});
    expect(mailpit!.resources).toBeUndefined();
  });

  test("AC-1.3: each invalid declaration is refused with its path", async () => {
    const { image: _image, ...noImage } = POSTGRES;
    const cases: [string, unknown, string][] = [
      ["missing image", withServices({ postgres: noImage }), "services.postgres.image"],
      ["port 0", withPostgres({ ports: [0] }), "services.postgres.ports"],
      ["port 65536", withPostgres({ ports: [65_536] }), "services.postgres.ports"],
      ["fractional port", withPostgres({ ports: [54.5] }), "services.postgres.ports"],
      ["string port", withPostgres({ ports: ["5432"] }), "services.postgres.ports"],
      ["duplicate port", withPostgres({ ports: [5432, 5432] }), "services.postgres.ports"],
      ["unknown key", withPostgres({ volumes: [] }), "services.postgres"],
      ["memory 1GB", withPostgres({ resources: { memory: "1GB" } }), "services.postgres.resources.memory"],
      ["interval soon", withPostgres({ readiness: { ...READY, interval: "soon" } }), "services.postgres.readiness.interval"],
      ["value not a string", withPostgres({ values: { A: 1 } }), "services.postgres.values.A"],
      ["environment not a string", withPostgres({ environment: { A: 1 } }), "services.postgres.environment.A"],
    ];
    for (const [name, levels, path] of cases) expect([name, await rejection(levels as never)]).toEqual([name, expect.stringContaining(path)]);
  });

  test("AC-1.4: service names are validated and services belongs to the repository", async () => {
    expect(await rejection(withServices({ "Not Valid!": POSTGRES }))).toContain("Not Valid!");
    expect(await rejection(withServices({ "": POSTGRES }))).toContain("services");
    expect(await rejection({ root: { services: ["postgres"] } })).toContain("services");
    expect(await rejection({ repositories: { repo: { settings: { services: ["postgres"] } } } })).toContain("services");
    expect(await rejection({ stages: { implementation: { services: { postgres: true } } } })).toContain("services");
    expect(await rejection({ stages: { implementation: { services: ["postgres", "postgres"] } } })).toContain("services");
  });

  test("AC-4.1: a service without readiness is rejected naming it", async () => {
    const { readiness: _readiness, ...noReadiness } = POSTGRES;
    const message = await rejection(withServices({ postgres: noReadiness, mailpit: MAILPIT }));
    expect(message).toContain("services.postgres.readiness");
    expect(message).not.toContain("mailpit");
  });

  test("AC-4.2: an empty or incomplete readiness is rejected naming the service", async () => {
    for (const readiness of [{}, { ...READY, command: [] }, { command: READY.command, interval: "1s" }, { timeout: "60s" }]) {
      expect(await rejection(withPostgres({ readiness }))).toContain("services.postgres.readiness");
    }
  });
});

describe("a step's effective service list", () => {
  const AT = { repositoryId: "repo", stageId: "implementation" };
  const run = (settings?: Record<string, unknown>, id = "check") => ({ id, task: "script.run", with: { script: "/opt/check.ts", recovery: "replay-safe", ...(settings ? { settings } : {}) } });
  const levels = (actions: unknown[]) => ({ ...withServices({ postgres: POSTGRES, mailpit: MAILPIT }), stages: { implementation: { services: ["postgres"] } }, actions });

  test("AC-2.1: step beats stage, stage beats none, as a whole", async () => {
    const config = await load(levels([run({ services: ["mailpit"] }, "a"), run({ services: [] }, "b"), run(undefined, "c")]), { compile: true });
    const steps = config.plans.find((plan) => plan.repositoryId === "repo")!.stages[0]!.actions.map((action) => action.with as { settings?: { services?: string[] } });
    expect(resolveStepServices(config, AT, steps[0])).toEqual(["mailpit"]);
    expect(resolveStepServices(config, AT, steps[1])).toEqual([]);
    expect(resolveStepServices(config, AT, steps[2])).toEqual(["postgres"]);
    expect(resolveStepServices(config, { ...AT, stageId: "review" }, steps[2])).toEqual([]);
    expect(resolveStepServices(config, { repositoryId: "nope", stageId: "nope" }, undefined)).toEqual([]);
    expect(resolveStepServices(config, { ...AT, stageId: "nope" }, undefined)).toEqual([]);
  });

  test("AC-2.2: both settings.services keys load; the root one is rejected", async () => {
    const config = await load(levels([run({ services: ["postgres"] })]), { compile: true });
    const stage = config.plans.find((plan) => plan.repositoryId === "repo")!.stages[0]!;
    expect((stage.actions[0]!.with as { settings: { services: string[] } }).settings.services).toEqual(["postgres"]);
    expect(await rejection({ root: { services: ["postgres"] } }, { compile: true })).toContain("services");
  });
});
