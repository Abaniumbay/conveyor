// The contract of one kind of release source. A kind is one module with its input schema and its
// lookup; `index.ts` lists them, and the `release.latest` tool takes its `source` input from that list.

import type { z } from "zod";

import type { ReleaseLookupOptions, ReleaseVersion } from "../../db/release-lookups";
import type { TaskDeps } from "../deps";

/** The ports a source may reach its upstream through. */
export type ReleaseSourcePorts = Pick<TaskDeps, "codeHost" | "packageRegistries" | "imageRegistries">;

/** The upstream answered, and the answer is that there is nothing to return. The message goes to the agent. */
export class ReleaseLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseLookupError";
  }
}

type SourceSchema = z.ZodObject<{ kind: z.ZodLiteral<string> } & z.ZodRawShape>;

export interface ReleaseSourceKind {
  kind: string;
  /** The `source` input of this kind, discriminated by `kind`. */
  input: SourceSchema;
  /** Names a parsed source in text. */
  name(source: unknown): string;
  /**
   * Asks the upstream, newest version first. Throws `ReleaseLookupError` when the upstream has no such
   * release, and lets any other error through when it could not be asked.
   */
  lookup(source: unknown, options: ReleaseLookupOptions, ports: ReleaseSourcePorts): Promise<ReleaseVersion[]>;
}

/** Declares a kind with its source typed by its own schema. */
export function defineReleaseSource<S extends SourceSchema>(definition: {
  input: S;
  name: (source: z.output<S>) => string;
  lookup: (source: z.output<S>, options: ReleaseLookupOptions, ports: ReleaseSourcePorts) => Promise<ReleaseVersion[]>;
}): ReleaseSourceKind {
  const { input } = definition;
  return {
    kind: input.shape.kind.value,
    input,
    name: (source) => definition.name(input.parse(source)),
    lookup: (source, options, ports) => definition.lookup(input.parse(source), options, ports),
  };
}
