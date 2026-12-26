// The plugin contract (#670). A plugin implements one role (item source, code host, CI, agent harness,
// package or image registry, presentation) for one configuration `type` and hands the core only that role's port. Plugins of one provider share
// resources (an API client, its cache and call meter) through the context, never by importing each
// other. The composition root registers the plugins (src/plugins/index.ts) and builds them here.

import type { z } from "zod";

import type { CiProvider } from "../app/ci-provider";
import type { DashboardSources } from "../app/dashboard-sources";
import type { CodeHost } from "../codehost/types";
import { CodeHostRegistry } from "../codehost/registry";
import type { ConveyorConfig } from "../config/load";
import type { HarnessRunnerConfig, HarnessSettings } from "../config/schema";
import type { EventBus } from "../events/bus";
import type { Observation } from "../events/catalogue";
import type { HarnessDoctorCheck, HarnessDoctorInput } from "../harness/doctor";
import type { Harness, HarnessProfile } from "../harness/types";
import type { ImageRegistry, PackageRegistry } from "../registry/types";
import type { DashboardReads } from "../web/server";

/** What a plugin receives when it is built. */
export interface PluginContext {
  readonly config: ConveyorConfig;
  /** One instance per key for the whole service: what plugins of one provider share. */
  shared<T>(key: string, create: () => T): T;
}

/** A verified webhook delivery, read into what Conveyor understands. */
export interface WebhookDelivery {
  /** The provider's id for the delivery; a repeated delivery is recognised by it. */
  deliveryId: string;
  /** The provider's name for the kind of delivery. */
  eventType: string;
  /** The delivery as received, stored for redelivery checks and diagnostics. */
  payload: unknown;
  /** The repository address the delivery is about, or null when it names none. */
  repositoryAddress: string | null;
  /** What the delivery reports, as neutral observations; recorded only for a configured repository. */
  observations: Observation[];
  /** Runs after the delivery was recorded for a configured repository, before anything reacts to it. */
  recorded?: () => void;
}

export type WebhookReceipt =
  /** A delivery and the secret that verified it. */
  | { kind: "delivery"; secret: string; delivery: WebhookDelivery }
  /** A verified delivery that carries nothing to record (Conveyor's own writes coming back). */
  | { kind: "ignored" };

/** Reads an item source's webhook deliveries. */
export interface WebhookReceiver {
  /** Verifies the request with one of `secrets` and reads it; throws when none verifies it or it is malformed. */
  receive(body: Uint8Array, headers: Headers, secrets: readonly string[]): WebhookReceipt;
}

/** How one configured item source receives webhooks. */
export interface WebhookSettings {
  /** The route its deliveries arrive on. */
  path: string;
  /** The secret that signs its deliveries; empty when none is configured. */
  secret: string;
  /** Whether Conveyor registers the webhook at the provider itself. */
  managed: boolean;
}

/** What an item source plugin provides. Tracker ports (#673) join the webhook receiver here. */
export interface ItemSourceModule {
  webhook?: WebhookReceiver & {
    /** The webhook settings of the configured item source `sourceName`. */
    settings(sourceName: string): WebhookSettings;
  };
}

/** An item source for repositories whose `items` provider has this type. */
export interface ItemsPlugin {
  readonly role: "items";
  readonly type: string;
  /** Validates and completes a configured item source of this type (`providers.items.<name>`). */
  readonly configSchema: z.ZodType;
  create(context: PluginContext): ItemSourceModule;
}

/** A code host for repositories whose `code` (or, without one, `items`) provider has this type. */
export interface CodePlugin {
  readonly role: "code";
  readonly type: string;
  /** Validates and completes a configured code host of this type (`providers.code.<name>`). */
  readonly configSchema: z.ZodType;
  create(context: PluginContext, name: string): CodeHost;
}

export interface CiPluginOptions {
  repositoryId: string;
  /** The configured provider name, or the source-native default when the repository names none. */
  providerName: string;
  /** The named provider's configuration; undefined for the source-native default. */
  provider: { type: string; [key: string]: unknown } | undefined;
  /** Settings the stage gives the CI task (legacy stages configure triggers there). */
  stageInput: Record<string, unknown> | undefined;
}

/** A CI provider for repositories whose CI provider has this type. */
export interface CiPlugin {
  readonly role: "ci";
  readonly type: string;
  /** Validates and completes a configured CI provider of this type (`providers.ci.<name>`). */
  readonly configSchema: z.ZodType;
  create(context: PluginContext, options: CiPluginOptions): CiProvider;
}

/** What a harness's login says: it works, its own endpoint refused it as expired, or nothing could be learned. */
export type LoginState = "valid" | "expired" | "unknown";

/** An agent harness for runners of this type. */
export interface HarnessPlugin {
  readonly role: "harness";
  readonly type: string;
  /** The usual name of its command; a worker looks for it on its PATH to report what it can run. */
  readonly executable?: string;
  /**
   * How a worker starts this harness when it is more than its executable (a script and its interpreter), given the
   * command it found: the launch and what it needs mounted. Throws when it is not installed properly; absent: the executable alone.
   */
  workerLaunch?(command: string): { launched: string[]; mounts: string[] };
  /** Validates and completes a configured runner of this type (`harnesses.<name>`). */
  readonly configSchema: z.ZodType<HarnessRunnerConfig>;
  /** How the core prepares this harness's runs, and which agents it can run (checked when the configuration loads). */
  readonly profile: HarnessProfile;
  /**
   * Validates an agent's `harnessSettings` for this harness when the configuration loads; absent when
   * the harness takes no settings, so an agent that sets any is refused.
   */
  readonly agentSettingsSchema?: z.ZodType<HarnessSettings>;
  /** Deprecated keys of a runner entry, each with what to use instead; the loader warns about them. */
  readonly deprecatedSettings?: Readonly<Record<string, string>>;
  /**
   * Asks, on the coordinator, whether the harness's login still works. Only an answer of the harness's own endpoint that refuses the
   * login says `expired`; anything else claims nothing. Absent when the harness has no login to ask about.
   */
  loginState?(): Promise<LoginState>;
  /** Checks for `conveyor doctor` that a runner of this type can start; absent when there is nothing to check. */
  doctor?(input: HarnessDoctorInput): HarnessDoctorCheck;
  create(context: PluginContext): Harness;
}

/** A public package registry. Always available: it takes no configuration, and no repository selects it. */
export interface PackagesPlugin {
  readonly role: "packages";
  readonly type: string;
  create(context: PluginContext): PackageRegistry;
}

/** A public container image registry, by the host its image references name. Always available, like a package registry. */
export interface ImagesPlugin {
  readonly role: "images";
  readonly type: string;
  create(context: PluginContext): ImageRegistry;
}

/** What a presentation plugin is built from: the committed changes, and what it may read. */
export interface PresentationOptions {
  events: EventBus;
  sources: DashboardSources;
}

/** What a presentation plugin provides: the reads its web routes serve. */
export interface PresentationModule {
  readonly reads: DashboardReads;
}

/** A presentation of Conveyor's state (the dashboard), fed by events and reads, never part of the core. */
export interface PresentationPlugin {
  readonly role: "presentation";
  readonly type: string;
  create(context: PluginContext, options: PresentationOptions): PresentationModule;
}

export type Plugin = ItemsPlugin | CodePlugin | CiPlugin | HarnessPlugin | PackagesPlugin | ImagesPlugin | PresentationPlugin;

/** The CI type a repository uses when it names no CI provider. */
export const DEFAULT_CI_TYPE = "github-actions";

export function pluginContext(config: ConveyorConfig): PluginContext {
  const shared = new Map<string, unknown>();
  return {
    config,
    shared<T>(key: string, create: () => T): T {
      if (!shared.has(key)) shared.set(key, create());
      return shared.get(key) as T;
    },
  };
}

/** The registered plugins, looked up by role and configuration type. */
export class PluginRegistry {
  readonly #plugins = new Map<string, Plugin>();

  constructor(plugins: readonly Plugin[], readonly context: PluginContext) {
    for (const plugin of plugins) {
      const key = `${plugin.role}:${plugin.type}`;
      if (this.#plugins.has(key)) throw new Error(`two ${plugin.role} plugins have the type "${plugin.type}"`);
      this.#plugins.set(key, plugin);
    }
  }

  #find<R extends Plugin["role"]>(role: R, type: string): Extract<Plugin, { role: R }> | undefined {
    return this.#plugins.get(`${role}:${type}`) as Extract<Plugin, { role: R }> | undefined;
  }

  /** A CI provider for a repository; throws when no plugin handles the configured type. */
  ciProvider(type: string, options: CiPluginOptions): CiProvider {
    const plugin = this.#find("ci", type);
    if (!plugin) throw new Error(`unsupported CI provider type "${type}" (${options.providerName}): no plugin is registered for it`);
    return plugin.create(this.context, options);
  }

  /** The item source module of a provider type, or null when no plugin provides it. */
  itemSource(type: string): ItemSourceModule | null {
    const plugin = this.#find("items", type);
    return plugin ? this.context.shared(`items:${type}`, () => plugin.create(this.context)) : null;
  }

  /** The presentation of a type, built from `options`, or null when no plugin provides it. */
  presentation(type: string, options: PresentationOptions): PresentationModule | null {
    return this.#find("presentation", type)?.create(this.context, options) ?? null;
  }

  /** The state of a harness's login; `unknown` for a harness that cannot say. */
  async loginState(type: string): Promise<LoginState> {
    return (await this.#find("harness", type)?.loginState?.()) ?? "unknown";
  }

  /** Every harness by runner type. */
  harnesses(): Record<string, Harness> {
    const harnesses: Record<string, Harness> = {};
    for (const plugin of this.#plugins.values()) {
      if (plugin.role === "harness") harnesses[plugin.type] = plugin.create(this.context);
    }
    return harnesses;
  }

  /** Every package registry by plugin type. */
  packageRegistries(): Record<string, PackageRegistry> {
    const registries: Record<string, PackageRegistry> = {};
    for (const plugin of this.#plugins.values()) {
      if (plugin.role === "packages") registries[plugin.type] = plugin.create(this.context);
    }
    return registries;
  }

  /** Every image registry by the host it answers for. */
  imageRegistries(): Record<string, ImageRegistry> {
    const registries: Record<string, ImageRegistry> = {};
    for (const plugin of this.#plugins.values()) {
      if (plugin.role === "images") registries[plugin.type] = plugin.create(this.context);
    }
    return registries;
  }

  /**
   * The named code hosts: every configured code host, and for each item source without a code host
   * of the same name, one of the source's own type when a code plugin provides it.
   */
  codeHosts(): CodeHostRegistry {
    const registry = new CodeHostRegistry();
    const config = this.context.config;
    for (const [name, definition] of Object.entries(config.codeHosts ?? {})) {
      const plugin = this.#find("code", definition.type);
      if (plugin) registry.register(name, plugin.create(this.context, name));
    }
    for (const [name, source] of Object.entries(config.sources ?? {})) {
      const plugin = this.#find("code", source.type);
      if (plugin && !registry.get(name)) registry.register(name, plugin.create(this.context, name));
    }
    return registry;
  }
}
