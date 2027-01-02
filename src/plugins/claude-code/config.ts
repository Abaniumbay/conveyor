import { z } from "zod";

import { absolutePathSchema, controlPlaneHostsSchema, harnessSettingsSchema } from "../../config/schema";
import { resolveFilesystemPath } from "../../core/paths";

/** A Claude Code runner (`harnesses.<name>` with `type: claude-code`). */
export const claudeCodeRunnerSchema = z
  .object({
    type: z.literal("claude-code"),
    command: z.string().min(1).default("claude"),
    /** Claude Code's config directory (login and sessions); defaults to ~/.claude, the service user's login. */
    configDir: absolutePathSchema.transform(resolveFilesystemPath).optional(),
    /** Hosts the Claude Code process itself may reach when egress is enforced (default: Anthropic). */
    controlPlaneHosts: controlPlaneHostsSchema,
    /** The HTTPS base URL the run's relay sends model requests to, such as a gateway in front of the API (default: Anthropic's API). */
    apiUrl: z.url({ protocol: /^https$/, error: "must be an https URL" }).optional(),
  })
  .strict();

/** The keys a Claude Code runner entry or agent takes under `settings`. */
export const claudeAgentSettingsSchema = harnessSettingsSchema.superRefine((settings, context) => {
  for (const [key, value] of Object.entries(settings)) {
    if (key !== "subagents") context.addIssue({ code: "custom", path: [key], message: "is not a Claude Code setting (only `subagents` is)" });
    else if (typeof value !== "boolean") context.addIssue({ code: "custom", path: [key], message: "must be true or false" });
  }
});
