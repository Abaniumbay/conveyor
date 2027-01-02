import type { HarnessPlugin } from "../../core/plugins";
import { installedCommandCheck } from "../../harness/doctor";
import { claudeAgentSettingsSchema, claudeCodeRunnerSchema } from "./config";
import { claudeCodeHarness } from "./harness";
import { claudeCodeProfile } from "./profile";

/** The Claude Code CLI as an agent harness. */
export const claudeCodePlugin: HarnessPlugin = {
  role: "harness",
  type: "claude-code",
  executable: "claude",
  configSchema: claudeCodeRunnerSchema,
  agentSettingsSchema: claudeAgentSettingsSchema,
  profile: claudeCodeProfile,
  doctor: installedCommandCheck,
  create: () => claudeCodeHarness,
};
