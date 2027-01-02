import { agentRunVariables, scriptRunVariables } from "../config/run-environment";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { ConveyorConfig } from "../config/load";
import { isHarnessRunner, isNativeStage } from "../config/schema";
import type {
  CheckContext,
  CheckResult,
  PipelineDependencies,
  PipelineStage,
  ProducerContext,
} from "../core/pipeline";
import type { ConversationStore, RunLogStore } from "../db/ports";
import type { StoredIssue } from "../db/store";
import type { ToolNameGuidance } from "../mcp/guidance";
import { verifierToolGrant } from "../mcp/tools";
import type { EgressInput } from "../isolation/run-network";
import { resolveRunAccess } from "../config/run-access";
import { agentEgressFor } from "../isolation/agent-egress";
import { ContainerSetupError } from "../isolation/agent-container";
import { coordinatorContainer, mcpContextFile } from "../isolation/coordinator-container";
import { InfrastructureError } from "../tasks/contract";
import type { CheckRunInput, CheckRunResult, Harness, HarnessMcpConfiguration, HarnessRunInput } from "../harness/types";
import { runJsonProcess, runProcess } from "../runner/json-process";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../runner/result";
import {
  agentActor,
  agentMessage,
  concise,
  conversationForPrompt,
  conveyorMessage,
  displayName,
  stageName,
  failedEnvelope,
  finishRun,
  producerConversationMessage,
  prompt,
  sentence,
  startRun,
} from "../tasks/agent-support";
import { scriptCommand } from "../self";
import { ExternalWaitError, type SourceActionOutcome } from "./ci-gate";
import { workspaceScratchPath } from "../workspace/manager";

export interface RuntimeRepository {
  id: string;
  address: string;
  folder: string;
  baseBranch: string;
}

export interface RuntimeIssueContext {
  issue: StoredIssue;
  repository: RuntimeRepository;
  workspace: { path: string; branch: string } | null;
  sourceGuidance: string;
  delivery?: { pullRequest: unknown | null; checks: unknown[] };
}

export type RuntimeDeliveryState = NonNullable<RuntimeIssueContext["delivery"]>;

export interface ScopedMcpLease {
  configuration: HarnessMcpConfiguration;
  close(): Promise<void> | void;
}

export interface ScopedMcpFactory {
  create(input: {
    runId: string;
    stageId: string;
    context: RuntimeIssueContext;
    allowedTools: readonly string[];
    actor: { id: string; name: string; title: string };
    /** The agent's harness's own lines for the tool guidance the MCP server gives it. */
    toolNameGuidance?: ToolNameGuidance | undefined;
  }): Promise<ScopedMcpLease>;
}

export interface SourceActionHandler {
  run(
    action: { sourceAction: string; with?: Record<string, unknown> | undefined },
    context: ProducerContext & { producerResult?: RunEnvelope },
  ): Promise<void | SourceActionOutcome>;
}

export interface RuntimeImplementations {
  /** Agent harnesses by runner type: legacy producers and verifier checks run on the runner's harness. */
  harnesses?: Record<string, Harness>;
  jsonProcess?: typeof runJsonProcess;
}

function issueFrom(context: ProducerContext | CheckContext): StoredIssue {
  const issue = context.issue as Partial<StoredIssue>;
  if (!issue.id || typeof issue.sourceNumber !== "number") {
    throw new Error("runtime issue context is invalid");
  }
  return issue as StoredIssue;
}

function verifierConversationMessage(
  stageName: string,
  phase: "enter" | "exit",
  result: CheckResult,
): string {
  const reason = result.reason ? sentence(result.reason, 700) : "No reason was provided.";
  const fixes = result.requiredFixes.length > 0
    ? ` Required: ${sentence(result.requiredFixes.join("; "), 700)}`
    : "";
  const evidence = result.evidence.length > 0
    ? ` Evidence: ${sentence(result.evidence.join("; "), 700)}`
    : "";
  return `${stageName} ${phase} verification failed: ${reason}${fixes}${evidence}`;
}

async function evidenceScript(
  script: string,
  interpreter: readonly string[] | undefined,
  cwd: string,
  input: unknown,
  env: Record<string, string>,
): Promise<unknown> {
  const { stdout } = await runProcess({
    command: scriptCommand(script, interpreter),
    cwd,
    input,
    env,
  });
  try {
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    throw new Error(
      `evidence script ${script} must return one JSON value: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * A run that could not get its container (no runtime or image, the engine missing or silent, the image not preparable) is
 * an infrastructure error that names the cause, not a harness that ran and failed: it never falls through to another agent.
 */
function asInfrastructure(error: unknown): unknown {
  for (let link: unknown = error, depth = 0; link instanceof Error && depth < 8; link = link.cause, depth++) {
    if (link instanceof InfrastructureError) return link;
    if (link instanceof ContainerSetupError) return new InfrastructureError(link.message, { cause: error });
  }
  return error;
}

export class ConfiguredStageRuntime implements PipelineDependencies {
  readonly #harnesses: Record<string, Harness>;
  readonly #jsonProcess: typeof runJsonProcess;

  constructor(
    private readonly config: ConveyorConfig,
    private readonly store: RunLogStore & ConversationStore,
    private readonly context: RuntimeIssueContext,
    private readonly mcp: ScopedMcpFactory,
    private readonly actions: SourceActionHandler,
    private readonly refreshDeliveryState?: () => Promise<RuntimeDeliveryState>,
    implementations: RuntimeImplementations = {},
    private readonly signal?: AbortSignal,
  ) {
    this.#harnesses = implementations.harnesses ?? {};
    this.#jsonProcess = implementations.jsonProcess ?? runJsonProcess;
  }

  /** The runner's harness; throws when none is available for its type. */
  private harness(runnerType: string): Harness {
    const harness = this.#harnesses[runnerType];
    if (!harness) throw new Error(`no harness is available for runner type ${runnerType}`);
    return harness;
  }

  /** The agent's harness, run ephemeral for a legacy producer, when it runs legacy stages. */
  private producer(agentId: string, runnerType: string): { harness: Harness; produce: (input: HarnessRunInput) => Promise<RunEnvelope> } {
    const harness = this.harness(runnerType);
    if (!harness.runEphemeral) throw new Error(`agent ${agentId} runs on ${harness.profile.name}, which cannot run legacy stages`);
    return { harness, produce: harness.runEphemeral.bind(harness) };
  }

  /** The verifier's harness, for a legacy verifier check, when it runs legacy checks. */
  private checker(verifierId: string, runnerType: string): { harness: Harness; check: (input: CheckRunInput) => Promise<CheckRunResult> } {
    const harness = this.harness(runnerType);
    if (!harness.check) throw new Error(`verifier ${verifierId} runs on ${harness.profile.name}, which cannot run legacy checks`);
    return { harness, check: harness.check.bind(harness) };
  }

  private egressInput(runner: { controlPlaneHosts?: string[] | undefined }, agentId: string, stageId: string, sandboxed = false): { egress?: EgressInput } {
    const { httpsHosts } = resolveRunAccess(this.config, { repositoryId: this.context.repository.id, stageId, agentId });
    const egress = agentEgressFor(this.config, this.context.repository.id, { ...runner, resolvedHttpsHosts: httpsHosts, sandboxed });
    return egress ? { egress } : {};
  }

  /**
   * The container and network route of a legacy agent or verifier run. It starts in a container on the coordinator; without a
   * runtime and an image the run fails here and starts nothing.
   */
  private legacyLaunch(runner: { controlPlaneHosts?: string[] | undefined }, agentId: string, stageId: string, label: string, mcpArgs: readonly string[]) {
    const container = coordinatorContainer(this.config, { repositoryId: this.context.repository.id, stageId }, {
      label, signal: this.signal, mcpContext: mcpContextFile(mcpArgs),
    });
    return { container, ...this.egressInput(runner, agentId, stageId, true) };
  }

  private configuredStatuses(stageId: string): {
    allowedSuccessStatuses: string[];
    allowedFailureStatuses: string[];
  } {
    const repository = this.config.repositories[this.context.repository.id];
    const pipeline = repository ? this.config.pipelines[repository.pipeline] : undefined;
    const found = pipeline?.stages.find((candidate) => candidate.id === stageId);
    const stage = found && !isNativeStage(found) ? found : undefined;
    return {
      allowedSuccessStatuses: [...(stage?.successStatuses ?? pipeline?.successStatuses ?? [])],
      allowedFailureStatuses: [...(stage?.failureStatuses ?? pipeline?.failureStatuses ?? [])],
    };
  }

  async runProducer(stage: PipelineStage, context: ProducerContext): Promise<RunEnvelope> {
    const issue = issueFrom(context);
    if (stage.run.type === "source-action") {
      const started = performance.now();
      try {
        const outcome = await this.actions.run(
          {
            sourceAction: stage.run.action,
            ...(stage.run.input ? { with: stage.run.input } : {}),
          },
          context,
        );
        const stageResult = outcome
          ? {
              outcome: outcome.outcome,
              status: outcome.status,
              summary: outcome.summary,
              reason: outcome.reason,
              metrics: {},
            }
          : {
              outcome: "success" as const,
              status: stage.successStatuses?.[0] ?? "done",
              summary: `Completed source action ${stage.run.action}`,
              reason: null,
              metrics: {},
            };
        this.conveyorMessage(
          issue.id,
          stage.id,
          null,
          outcome ? outcome.summary : `${this.stageName(stage.id)} completed.`,
        );
        return {
          stageResult,
          sessionId: null,
          usage: { ...EMPTY_USAGE },
          cost: { ...UNAVAILABLE_COST },
          durationMs: Math.max(0, Math.round(performance.now() - started)),
          exitCode: 0,
          artifacts: [],
          stderr: "",
        };
      } catch (error) {
        // A pending external condition is polled quietly, apart from its one-off announcement.
        if (error instanceof ExternalWaitError) {
          if (error.announcement) this.conveyorMessage(issue.id, stage.id, null, error.announcement);
        } else {
          this.conveyorMessage(issue.id, stage.id, null, `${this.stageName(stage.id)} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      }
    }

    const kind = "producer";
    const runId = startRun(this.store, { issueId: issue.id, stageId: stage.id, kind, configHash: this.config.hash });
    const started = performance.now();
    let producerAgentId: string | null = null;

    try {
      let result: RunEnvelope;
      if (stage.run.type === "script") {
        this.conveyorMessage(issue.id, stage.id, runId, `${this.stageName(stage.id)} script started.`);
        result = await this.#jsonProcess({
          command: scriptCommand(stage.run.script, stage.run.interpreter),
          cwd: this.context.workspace?.path ?? this.context.repository.folder,
          input: { ...context, runId, repository: this.context.repository },
          env: scriptRunVariables(this.config, { runId, repositoryId: this.context.repository.id, itemId: String(issue.id), stageId: stage.id }),
          interruptGraceMs: this.config.settings.interruptGraceMs,
          ...(this.signal ? { signal: this.signal } : {}),
        });
      } else {
        producerAgentId = stage.run.agent;
        const agent = this.config.agents[stage.run.agent];
        if (!agent) throw new Error(`unknown agent: ${stage.run.agent}`);
        const runner = this.config.runners[agent.runner];
        if (!runner || !isHarnessRunner(runner)) {
          throw new Error(`agent ${stage.run.agent} must use a runner with an agent harness`);
        }
        const { harness, produce } = this.producer(stage.run.agent, runner.type);
        const workspace = this.context.workspace?.path;
        if (!workspace) throw new Error(`agent stage ${stage.id} requires a workspace`);
        this.conveyorMessage(
          issue.id,
          stage.id,
          runId,
          `${this.stageName(stage.id)} started with ${agent.name ?? displayName(stage.run.agent)}, ${agent.title ?? "AI Agent"}.`,
        );
        const lease = await this.mcp.create({
          runId,
          stageId: stage.id,
          context: this.context,
          allowedTools: agent.tasks,
          actor: this.agentActor(stage.run.agent),
          toolNameGuidance: harness.profile.toolNameGuidance,
        });
        try {
          const instructions = await readFile(agent.instructions, "utf8");
          result = await produce({
            command: runner.command,
            workspace,
            temporaryDirectory: workspaceScratchPath(workspace),
            artifactsDirectory: path.join(this.config.settings.artifacts, runId),
            prompt: prompt(
              {
                issue,
                repository: this.context.repository,
                stageId: stage.id,
                attempt: context.attempt,
                feedback: context.feedback,
                ...this.configuredStatuses(stage.id),
                conversation: conversationForPrompt(this.store, issue.id),
              },
              instructions,
              {
                progressReporting: agent.tasks.includes("agent.reportProgress"),
                grantedTools: agent.tasks,
                toolNameGuidance: harness.profile.toolNameGuidance,
              },
            ),
            ...(agent.model ? { model: agent.model } : {}),
            ...(agent.effort ? { effort: agent.effort } : {}),
            // A harness plugin that runs legacy stages sets both; an entry no plugin completed runs read-only, without approvals.
            sandbox:
              agent.workspaceAccess === "read-only" ? "read-only" : runner.sandbox ?? "read-only",
            automaticApprovals: runner.automaticApprovals ?? false,
            mcp: lease.configuration,
            ...this.legacyLaunch(runner, stage.run.agent, stage.id, `The legacy agent stage ${stage.id}`, lease.configuration.args),
            interruptGraceMs: this.config.settings.interruptGraceMs,
            ...(this.signal ? { signal: this.signal } : {}),
            onEvent: (event) => {
              this.store.appendRunEvent(runId, "harness", event);
            },
          });
        } finally {
          await lease.close();
        }
      }
      this.finishRun(runId, "succeeded", result);
      if (producerAgentId) {
        this.agentMessage(
          issue.id,
          stage.id,
          runId,
          producerAgentId,
          producerConversationMessage(this.stageName(stage.id), result),
        );
      } else {
        this.conveyorMessage(
          issue.id,
          stage.id,
          runId,
          `${this.stageName(stage.id)} script completed: ${sentence(result.stageResult.summary)}`,
        );
      }
      return result;
    } catch (error) {
      const failure = failedEnvelope(
        error,
        Math.max(0, Math.round(performance.now() - started)),
      );
      this.finishRun(runId, "failed", failure);
      this.conveyorMessage(
        issue.id,
        stage.id,
        runId,
        `${this.stageName(stage.id)} ${stage.run.type === "script" ? "script" : "runner"} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw asInfrastructure(error);
    }
  }

  async runCheck(
    checkId: string,
    phase: "enter" | "exit",
    context: CheckContext,
  ): Promise<CheckResult> {
    const definition = this.config.checks[checkId];
    if (!definition) throw new Error(`unknown check: ${checkId}`);
    const agent = this.config.agents[definition.verifier];
    if (!agent) throw new Error(`unknown verifier agent: ${definition.verifier}`);
    const runner = this.config.runners[agent.runner];
    if (!runner || !isHarnessRunner(runner)) {
      throw new Error(`verifier ${definition.verifier} must use a runner with an agent harness`);
    }
    const { harness, check } = this.checker(definition.verifier, runner.type);
    const issue = issueFrom(context);
    const workspace = this.context.workspace?.path ?? this.context.repository.folder;
    if (this.refreshDeliveryState) {
      try {
        this.context.delivery = await this.refreshDeliveryState();
      } catch (error) {
        this.conveyorMessage(
          issue.id,
          context.stageId,
          null,
          `${this.stageName(context.stageId)} delivery refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    }
    let evidence: unknown = null;
    if (definition.script) {
      try {
        evidence = await evidenceScript(definition.script, definition.interpreter, workspace, {
          phase,
          stageId: context.stageId,
          issue,
          producerResult: context.producerResult,
          workspace,
          repository: this.context.repository,
        }, scriptRunVariables(this.config, { repositoryId: this.context.repository.id, itemId: String(issue.id), stageId: context.stageId }));
      } catch (error) {
        this.conveyorMessage(issue.id, context.stageId, null, `${this.stageName(context.stageId)} check script failed: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
    }
    const kind = `${phase}-verifier`;
    const runId = startRun(this.store, { issueId: issue.id, stageId: context.stageId, kind, configHash: this.config.hash });
    const started = performance.now();
    let lease: ScopedMcpLease | null = null;
    try {
      lease = await this.mcp.create({
        runId,
        stageId: context.stageId,
        context: this.context,
        allowedTools: verifierToolGrant(agent.tasks),
        actor: this.agentActor(definition.verifier),
        toolNameGuidance: harness.profile.toolNameGuidance,
      });
      const instructions = await readFile(agent.instructions, "utf8");
      const result = await check({
        command: runner.command,
        workspace,
        ...(this.context.workspace ? { temporaryDirectory: workspaceScratchPath(this.context.workspace.path) } : {}),
        artifactsDirectory: path.join(this.config.settings.artifacts, runId),
        prompt: prompt(
          {
            issue,
            repository: this.context.repository,
            phase,
            stageId: context.stageId,
            attempt: context.attempt,
            feedback: context.feedback,
            producerResult: context.producerResult,
            evidence,
            ...this.configuredStatuses(context.stageId),
            conversation: conversationForPrompt(this.store, issue.id),
          },
          instructions,
          {
            progressReporting: agent.tasks.includes("agent.reportProgress"),
            grantedTools: verifierToolGrant(agent.tasks),
            toolNameGuidance: harness.profile.toolNameGuidance,
          },
        ),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.effort ? { effort: agent.effort } : {}),
        sandbox: "read-only",
        automaticApprovals: false,
        mcp: lease.configuration,
        ...agentRunVariables(this.config, { runId, repositoryId: this.context.repository.id, itemId: String(issue.id), stageId: context.stageId, agentId: definition.verifier }),
        ...this.legacyLaunch(runner, definition.verifier, context.stageId, `The legacy verifier check ${checkId}`, lease.configuration.args),
        interruptGraceMs: this.config.settings.interruptGraceMs,
        ...(this.signal ? { signal: this.signal } : {}),
        onEvent: (event) => {
          this.store.appendRunEvent(runId, "harness", event);
        },
      });
      this.store.finishRun(runId, {
        status: "succeeded",
        exitCode: result.exitCode,
        result,
        sessionId: result.sessionId,
        usage: {
          ...result.usage,
          amount: 0,
          currency: "USD",
          source: "unavailable",
          durationMs: result.durationMs,
        },
      });
      if (result.decision === "fail") {
        this.agentMessage(
          issue.id,
          context.stageId,
          runId,
          definition.verifier,
          verifierConversationMessage(this.stageName(context.stageId), phase, result),
        );
      }
      return result;
    } catch (error) {
      const failure = failedEnvelope(
        error,
        Math.max(0, Math.round(performance.now() - started)),
      );
      this.finishRun(runId, "failed", failure);
      this.conveyorMessage(
        issue.id,
        context.stageId,
        runId,
        `${phase === "enter" ? "Entry" : "Exit"} verifier could not complete: ${concise(error instanceof Error ? error.message : String(error), 700)}`,
      );
      throw asInfrastructure(error);
    } finally {
      await lease?.close();
    }
  }

  async runAction(
    action: PipelineStage["afterSuccess"][number],
    context: ProducerContext & { producerResult: RunEnvelope },
  ): Promise<void> {
    const issue = issueFrom(context);
    const actionName = displayName(action.sourceAction.replaceAll(".", "-"));
    this.conveyorMessage(issue.id, context.stageId, null, `${actionName} started.`);
    try {
      await this.actions.run(action, context);
      this.conveyorMessage(issue.id, context.stageId, null, `${actionName} completed.`);
    } catch (error) {
      this.conveyorMessage(issue.id, context.stageId, null, `${actionName} failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  private finishRun(runId: string, status: string, result: RunEnvelope): void {
    finishRun(this.store, runId, status, result);
  }

  private agentActor(agentId: string): { id: string; name: string; title: string } {
    return agentActor(this.config, agentId);
  }

  /** The name the board shows for a stage of this repository's pipeline. */
  private stageName(stageId: string): string {
    return stageName(this.config, this.context.repository.id, stageId);
  }

  private conveyorMessage(
    issueId: string,
    stageId: string,
    runId: string | null,
    message: string,
  ): void {
    conveyorMessage(this.store, issueId, stageId, runId, message);
  }

  private agentMessage(
    issueId: string,
    stageId: string,
    runId: string,
    agentId: string,
    message: string,
  ): void {
    agentMessage(this.store, this.config, issueId, stageId, runId, agentId, message);
  }
}

export async function ensureRuntimeDirectories(config: ConveyorConfig): Promise<void> {
  await Promise.all([
    mkdir(config.settings.logs, { recursive: true }),
    mkdir(config.settings.artifacts, { recursive: true }),
    mkdir(config.settings.workspaces, { recursive: true }),
  ]);
}
