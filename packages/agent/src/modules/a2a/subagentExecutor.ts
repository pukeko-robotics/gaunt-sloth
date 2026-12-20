/**
 * GS2-25 — the A2A executor that runs one subagent task: an isolated, nested `GthLangChainAgent`
 * run on a child profile's config, driven through the SDK's `DefaultRequestHandler` and
 * GS2-76's `InProcessTransport`.
 *
 * ## The protocol
 *
 * - **A dispatch** is a user message carrying the task as text and a data part
 *   `{ gthSubagentDispatch: { subagent, tools? } }`. `subagent` names the offered subagent; `tools`,
 *   when given, narrows the child's tool set further.
 * - **A child call that needs a decision** ends the turn at `INPUT_REQUIRED`. The status message
 *   carries a data part `{ actionRequests: [{ name, args }] }`, the child's pending calls in order.
 * - **The answer** is a follow-up message on the same task carrying a data part `{ decisions }`,
 *   which resumes the child exactly where it suspended.
 * - **The result** is `COMPLETED` with one artifact holding only the child's final answer.
 *   A throw becomes `FAILED` (the SDK publishes it), and `cancelTask` aborts the child and
 *   publishes `CANCELED`.
 *
 * ## A child never answers its own approvals
 *
 * The executor drives `GthLangChainAgent` directly, not a child `GthAgentRunner`, so there is no
 * second decision point with a second rung. The child is built with the PARENT's command, which
 * gives it the same interrupt set the parent has, and every interrupt is handed back up as
 * `INPUT_REQUIRED`. The parent decides it at its own live rung. A child runner would decide on a
 * snapshot of the child profile's rung instead, which is the bypass this design exists to avoid.
 *
 * ## Why the child runs the parent's own tool instances (ruling 6)
 *
 * A built-in tool is not a pure function of its name. `getDefaultTools` builds each one from the
 * config it is handed: `read_file` carries that config's `aiignore`, the shell carries its
 * `commandEnv` scrub, a custom tool closes over its command. The gate that judges a child call
 * keys on the tool's name and runs on the parent's predicates. So a child profile with `aiignore`
 * switched off would otherwise get a `read_file` that reads `.aiignore`d files, and `read_file`
 * is read access, so nothing would ever ask. Running the parent's instance for every name the child
 * keeps makes what runs exactly what the gate judged, and it fails closed: a name the parent did
 * not bind is dropped, never rebuilt. The child's own stricter in-tool settings are lost; that is
 * accepted and deferred.
 *
 * The child binds a prototype view of each parent instance (`Object.create(parent)`), not the
 * instance itself. Everything the call runs resolves through to the parent's object, but the
 * child's `init` rewrites tool descriptions in place for its own rung, and a view keeps that write
 * off the parent's tool, whose description the parent model reads.
 *
 * ## Why only the final message returns
 *
 * A subagent exists to keep its working out of the parent's context. The stream carries every
 * intermediate text delta, so the artifact is read from the checkpointed conversation after the
 * run, and only its last AI message is returned.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { Role, TaskState, type Message, type Part, type Task } from '@a2a-js/sdk';
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type { CommandLineConfigOverrides } from '@gaunt-sloth/core/config/types.js';
import { SUBAGENT_TOOL_NAME } from '@gaunt-sloth/core/config/shell-policy.js';
import type { SubagentProfileConfig } from '@gaunt-sloth/core/config/loader.js';
import type { McpToolBindings } from '@gaunt-sloth/core/core/approvals/mcpSubjects.js';
import { GthLangChainAgent } from '@gaunt-sloth/core/core/GthLangChainAgent.js';
import { addToolDisplaySecretConfig } from '@gaunt-sloth/core/core/toolDisplay.js';
import {
  StatusLevel,
  type AgentResolvers,
  type AgentStreamEvent,
  type GthCommand,
  type StatusUpdateCallback,
} from '@gaunt-sloth/core/core/types.js';
import { CHECKLIST_TOOL_NAME } from '@gaunt-sloth/core/core/outstandingWork.js';
import { getNewRunnableConfig } from '@gaunt-sloth/core/utils/llmUtils.js';
import { getDefaultTools } from '#src/builtInToolsConfig.js';
import { isAvailableAsSubagent } from '#src/modules/a2a/agentCard.js';
import { createResolvers } from '#src/resolvers.js';
import { A2A_PEER_TOOL_NAME } from '#src/tools/A2APeerTool.js';
import { dataPart, messageText, readData, readText, textPart } from '#src/modules/a2a/parts.js';

/**
 * The parent's dispatch tool. A child never binds it: that is the nesting cap. Re-exported from
 * core, which holds the one source of the name (see core's `config/shell-policy.ts`).
 */
export { SUBAGENT_TOOL_NAME };

/**
 * The status-update metadata key a forwarded child event travels under. The executor publishes
 * each event of the child's own stream as a WORKING status update carrying the event here, and the
 * `gth_subagent` tool puts it on the subagent channel for the parent call.
 */
export const SUBAGENT_EVENT_METADATA_KEY = 'gthSubagentEvent';

/** The data-part key a dispatch message carries its {@link SubagentDispatchRequest} under. */
export const SUBAGENT_DISPATCH_DATA_KEY = 'gthSubagentDispatch';

/**
 * What a dispatch asks for: the offered subagent, by its name, and optionally a narrower tool set.
 *
 * Keyed by the subagent's NAME, never its profile (GS2-124). Names are unique in the tool's enum;
 * profiles are not. Two markdown agents with no profile, or one profile behind two agents, would
 * otherwise resolve to one entry and each would run the other's prompt and tools.
 */
export interface SubagentDispatchRequest {
  subagent: string;
  tools?: string[];
}

/**
 * What a dispatch runs on: the resolved config and its own layer, plus, for a markdown agent, its
 * prompt and its standing tool narrowing.
 */
export interface SubagentDispatchTarget {
  /** The child's merged config, from core's side-effect-free resolution. */
  readonly config: SubagentProfileConfig['config'];
  /** The parts of it the child's profile declares itself; empty for a markdown agent. */
  readonly ownLayer: SubagentProfileConfig['ownLayer'];
  /** Appended to the child's system prompt (`GthAgentInitOptions.subagentPrompt`). */
  readonly prompt?: string;
  /** The agent file's `tools`: it can only drop tools, never add one. */
  readonly standingTools?: readonly string[];
}

/**
 * Tools that hold state of their own but grant no permission, so the child gets a fresh copy, built
 * from its own config, rather than the parent's instance.
 *
 * - `gth_checklist` keeps the session's list in its closure. Sharing it would let a subagent
 *   overwrite the parent's plan. It reads nothing and runs nothing, and its `get` ignores the config
 *   it is given, so the fresh copy is the same definition.
 *
 * Every other tool keeps the parent's instance. A tool whose state is bound up with a permission
 * (the shell and its background-command registry, which the session sweeps on exit) must not be
 * rebuilt, and a tool not listed here is treated as permission-bearing, because that fails closed.
 */
export const FRESH_INSTANCE_TOOL_NAMES: ReadonlySet<string> = new Set([CHECKLIST_TOOL_NAME]);

/** What the executor needs from the parent session it runs inside. */
export interface SubagentParent {
  /** The parent's command. The child is built with it, so it gets the parent's interrupt set. */
  readonly command: GthCommand | undefined;
  /** The parent's command-line overrides, from which the child inherits `global` and `verbose`. */
  readonly overrides: CommandLineConfigOverrides;
  /** The tool objects the parent agent bound, after its `allowedTools` filter. Read per dispatch. */
  boundTools(): readonly StructuredToolInterface[];
  /** The parent's MCP tool name to server map, from its resolvers. */
  mcpToolBindings(): McpToolBindings;
  /**
   * GS2-125 — whether the parent was built with `answersApprovals` (the A2A server's agent is).
   * The command alone does not carry it: a served run's command is `api`, which answers no
   * approvals, so a child built from the command would run its writes unprompted. Read per
   * dispatch. Absent reads as not set.
   */
  answersApprovals?(): boolean;
}

export interface GthSubagentExecutorOptions {
  parent: SubagentParent;
  /** Where the child's status lines go. Never the parent's display; the default drops them. */
  statusSink?: StatusUpdateCallback;
  /**
   * The dispatch's target by subagent name. The `gth_subagent` tool supplies the resolutions its
   * offer was decided on, so what the model was offered is what runs.
   */
  resolveSubagent: (
    subagent: string,
    overrides: CommandLineConfigOverrides
  ) => Promise<SubagentDispatchTarget>;
}

/** The inputs to {@link selectSubagentTools}. */
export interface SubagentToolSelection {
  /** The tools the child config would build without connecting anything (`getDefaultTools`). */
  childCandidates: readonly StructuredToolInterface[];
  /** Names from the child config's own `tools` entry. */
  childConfigToolNames: readonly string[];
  /** The child config's MCP server keys and A2A agents, which name tools without building them. */
  childMcpServers: readonly string[];
  childA2aAgentIds: readonly string[];
  parentTools: readonly StructuredToolInterface[];
  parentMcpToolBindings: McpToolBindings;
  /** The per-dispatch restriction. A name in it that the child cannot have is an error. */
  restriction?: readonly string[];
  /**
   * GS2-124 — a markdown agent's standing narrowing (its `tools`). A name in it that the child
   * cannot have is dropped, not an error: the parent's bound set differs by command (`ask` binds
   * no `write_file`), and an agent file is written once for every command.
   */
  standingTools?: readonly string[];
}

/**
 * The names the child profile asks for. Built without connecting to anything: an MCP name counts
 * when the parent loaded it from a server key the child also declares, and an A2A name when the
 * child declares that agent.
 */
export function childToolNames(input: SubagentToolSelection): Set<string> {
  const names = new Set<string>();
  for (const tool of input.childCandidates) if (tool?.name) names.add(tool.name);
  for (const name of input.childConfigToolNames) names.add(name);
  for (const agentId of input.childA2aAgentIds) names.add(`a2a_agent_${agentId}`);
  const servers = new Set(input.childMcpServers);
  for (const [name, binding] of input.parentMcpToolBindings) {
    if (servers.has(binding.server)) names.add(name);
  }
  return names;
}

/**
 * The tool object the child binds for one kept name: a fresh child-built copy for a
 * {@link FRESH_INSTANCE_TOOL_NAMES} tool, otherwise a prototype view of the parent's instance.
 * `undefined` drops the name.
 */
export function childInstanceFor(
  parentTool: StructuredToolInterface,
  childCandidate: StructuredToolInterface | undefined
): StructuredToolInterface | undefined {
  if (FRESH_INSTANCE_TOOL_NAMES.has(parentTool.name)) return childCandidate;
  return Object.create(parentTool) as StructuredToolInterface;
}

/**
 * The child's tool set: the names the child asks for, intersected with the tools the parent bound
 * and with the optional restriction, always without {@link SUBAGENT_TOOL_NAME} and without
 * `a2a_peer`. Each kept name maps to {@link childInstanceFor}.
 *
 * GS2-123 — `a2a_peer` reaches whatever agent the user connected with `/a2a connect`, for this
 * conversation. A child the model dispatched was not part of that choice, so it never inherits the
 * tool, whatever its profile's `tools` names. A child's request for a peer's approval would also
 * have to be lifted twice, through `gth_subagent` and then through the peer, which nothing tests.
 *
 * @throws Error when the restriction names a tool the child cannot have, so a typo is reported
 *   instead of silently narrowing the run to nothing.
 */
export function selectSubagentTools(input: SubagentToolSelection): StructuredToolInterface[] {
  const wanted = childToolNames(input);
  const candidates = new Map<string, StructuredToolInterface>();
  for (const tool of input.childCandidates) if (tool?.name) candidates.set(tool.name, tool);
  const restriction = input.restriction ? new Set(input.restriction) : undefined;
  const standing = input.standingTools ? new Set(input.standingTools) : undefined;

  // WHY A SPEC'S TOOL LIST CAN ONLY FILTER (GS2-124, rulings 2 and 6). Every kept object is drawn
  // from `parentTools`, the tools the parent bound; the agent file's list and the per-dispatch list
  // are only consulted to skip one. No path turns a listed name into a tool, so a file naming
  // `run_shell_command` in a session that did not bind it gets nothing, and a name the parent did
  // bind still runs the parent's own instance, judged by the parent's rules.
  const kept: StructuredToolInterface[] = [];
  for (const parentTool of input.parentTools) {
    const name = parentTool?.name;
    if (!name || name === SUBAGENT_TOOL_NAME || name === A2A_PEER_TOOL_NAME) continue;
    if (!wanted.has(name)) continue;
    if (standing && !standing.has(name)) continue;
    if (restriction && !restriction.has(name)) continue;
    const instance = childInstanceFor(parentTool, candidates.get(name));
    if (instance) kept.push(instance);
  }

  if (restriction) {
    const keptNames = new Set(kept.map((tool) => tool.name));
    const unavailable = [...restriction].filter((name) => !keptNames.has(name));
    if (unavailable.length > 0) {
      throw new Error(
        `Tools not available to this subagent: ${unavailable.join(', ')}. ` +
          `Available: ${[...keptNames].join(', ') || 'none'}.`
      );
    }
  }
  return kept;
}

/** The names a config's `tools` entry contributes, toolkits flattened. */
function configToolNames(tools: GthConfig['tools']): string[] {
  const names: string[] = [];
  for (const entry of (tools ?? []) as unknown[]) {
    const toolkit = entry as { getTools?: () => { name?: unknown }[] };
    const items = typeof toolkit?.getTools === 'function' ? toolkit.getTools() : [entry];
    for (const item of items) {
      const name = (item as { name?: unknown })?.name;
      if (typeof name === 'string' && name.length > 0) names.push(name);
    }
  }
  return names;
}

/** The A2A agent ids a config declares, as `getA2ATools` names them. */
function a2aAgentIds(config: GthConfig): string[] {
  return Object.values(config.a2aAgents ?? {})
    .map((entry) => (entry as { agentId?: unknown })?.agentId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** One live subagent task: its agent and saver survive across both `execute` calls. */
interface SubagentRun {
  readonly agent: GthLangChainAgent;
  readonly controller: AbortController;
  readonly runConfig: ReturnType<typeof getNewRunnableConfig>;
  readonly unregisterSecrets: () => void;
  finished: boolean;
}

/**
 * Runs subagent tasks for one parent session. See the module docs for the protocol and the
 * reasoning behind the tool set.
 */
export class GthSubagentExecutor implements AgentExecutor {
  private readonly runs = new Map<string, SubagentRun>();
  private readonly parent: SubagentParent;
  private readonly statusSink: StatusUpdateCallback;
  private readonly resolveSubagent: GthSubagentExecutorOptions['resolveSubagent'];

  constructor(options: GthSubagentExecutorOptions) {
    this.parent = options.parent;
    this.statusSink = options.statusSink ?? (() => {});
    this.resolveSubagent = options.resolveSubagent;
  }

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const { taskId, contextId } = ctx;
    const status = (state: TaskState, message?: Message, metadata?: Record<string, unknown>) =>
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state, message, timestamp: new Date().toISOString() },
          metadata,
        })
      );
    // Each event of the child's own stream goes out as a WORKING update carrying the event in its
    // metadata, never in the status message, which the SDK would append to the task's history.
    const forward = (event: AgentStreamEvent) =>
      status(TaskState.TASK_STATE_WORKING, undefined, { [SUBAGENT_EVENT_METADATA_KEY]: event });
    const agentMessage = (parts: Part[]): Message => ({
      messageId: `${taskId}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      contextId,
      taskId,
      role: Role.ROLE_AGENT,
      parts,
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    });

    let run = this.runs.get(taskId);
    try {
      if (!ctx.task) {
        const task: Task = {
          id: taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [ctx.userMessage],
          metadata: undefined,
        };
        bus.publish(AgentEvent.task(task));
        run = await this.startRun(taskId, ctx.userMessage);
        status(TaskState.TASK_STATE_WORKING);
        const stream = run.agent.streamWithEvents(
          [new HumanMessage(readText(ctx.userMessage))],
          run.runConfig,
          run.controller.signal
        );
        for await (const event of stream) forward(event);
      } else {
        // A follow-up resumes a parked child. With no live run there is nothing to resume, and a
        // fresh run here would dispatch the task a second time.
        if (!run) throw new Error(`No live subagent run for task ${taskId}.`);
        const decisions = readData(ctx.userMessage, 'decisions');
        if (!Array.isArray(decisions)) {
          throw new Error('A subagent follow-up must carry a data part with a decisions array.');
        }
        status(TaskState.TASK_STATE_WORKING);
        const stream = run.agent.streamWithEventsResume(
          { decisions },
          run.runConfig,
          undefined,
          run.controller.signal
        );
        for await (const event of stream) forward(event);
      }

      // `streamWithEvents` swallows `AbortError` and returns normally, so the signal is the only
      // record of a cancel. `cancelTask` has already published CANCELED and finished the run.
      if (run.controller.signal.aborted || run.finished) return;

      const pending = await run.agent.getPendingToolInterrupts(run.runConfig);
      if (pending.length > 0) {
        const actionRequests = pending.map((p) => ({ name: p.name, args: p.args }));
        status(TaskState.TASK_STATE_INPUT_REQUIRED, agentMessage([dataPart({ actionRequests })]));
        return;
      }

      const messages = await run.agent.getConversationMessages(run.runConfig);
      const last = [...messages].reverse().find((m) => AIMessage.isInstance(m));
      const answer = last ? messageText(last) : '';
      this.finish(taskId);
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId: `${taskId}-answer`,
            name: 'answer',
            description: '',
            parts: [textPart(answer)],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        })
      );
      status(TaskState.TASK_STATE_COMPLETED);
    } catch (error) {
      // The SDK turns the rethrow into FAILED, carrying the message.
      this.finish(taskId);
      throw error;
    }
  };

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
    this.runs.get(taskId)?.controller.abort();
    this.finish(taskId);
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId: '',
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: undefined,
          timestamp: new Date().toISOString(),
        },
        metadata: undefined,
      })
    );
  };

  private async startRun(taskId: string, message: Message): Promise<SubagentRun> {
    const request = readData(message, SUBAGENT_DISPATCH_DATA_KEY) as
      SubagentDispatchRequest | undefined;
    if (!request || typeof request.subagent !== 'string' || request.subagent.length === 0) {
      throw new Error(`A subagent dispatch must carry ${SUBAGENT_DISPATCH_DATA_KEY}.subagent.`);
    }
    const target = await this.resolveSubagent(request.subagent, this.parent.overrides);
    const resolved = target.config;
    // The tool never offers such a profile. The executor refuses it as well, so a caller that
    // reaches the transport some other way still cannot spawn a profile that opted out. Checked
    // before anything is built or registered, and the throw becomes a FAILED task.
    if (!isAvailableAsSubagent(resolved)) {
      throw new Error(
        `Subagent "${request.subagent}": its config is not available as a subagent ` +
          '(availableAsSubagent: false).'
      );
    }
    // The child's own `tools` objects never bind: `init` would add them beside the resolver's.
    // Their names still count as what the child asks for.
    const { tools: childOwnTools, ...childConfig } = resolved;
    const childOwnToolNames = configToolNames(childOwnTools);
    const parent = this.parent;
    const statusSink = this.statusSink;
    const base = createResolvers();
    const resolvers: AgentResolvers = {
      resolveTools: async (config, command) => {
        const parentTools = parent.boundTools();
        const kept = selectSubagentTools({
          childCandidates: await getDefaultTools(config, command),
          childConfigToolNames: childOwnToolNames,
          childMcpServers: Object.keys(config.mcpServers ?? {}),
          childA2aAgentIds: a2aAgentIds(config),
          parentTools,
          parentMcpToolBindings: parent.mcpToolBindings(),
          restriction: request.tools,
          standingTools: target.standingTools,
        });
        // Measured against what the parent bound, not against what was kept: a name the model's
        // per-dispatch `tools` left out is the model's choice, not something this session lacks.
        const parentNames = new Set(parentTools.map((tool) => tool?.name));
        const dropped = (target.standingTools ?? []).filter((name) => !parentNames.has(name));
        if (dropped.length > 0) {
          statusSink(
            StatusLevel.INFO,
            `Subagent "${request.subagent}": tools listed in its agent file that this session ` +
              `does not provide were left out: ${dropped.join(', ')}.`
          );
        }
        return kept;
      },
      // The kept MCP tools are the parent's, so the parent's client owns them and the child's
      // cleanup must never close it.
      cleanupTools: async () => {},
      resolveMiddleware: base.resolveMiddleware,
      cleanupMiddleware: base.cleanupMiddleware,
      getMcpToolBindings: () => parent.mcpToolBindings(),
    };

    const unregisterSecrets = addToolDisplaySecretConfig(resolved);
    const agent = new GthLangChainAgent(this.statusSink, resolvers);
    const run: SubagentRun = {
      agent,
      controller: new AbortController(),
      runConfig: {
        ...getNewRunnableConfig(childConfig.recursionLimit),
        configurable: { thread_id: taskId },
      },
      unregisterSecrets,
      finished: false,
    };
    this.runs.set(taskId, run);
    // The parent's interrupt posture as well as its command (see `SubagentParent.answersApprovals`).
    await agent.init(parent.command, childConfig as GthConfig, new MemorySaver(), {
      ...(parent.answersApprovals?.() === true ? { answersApprovals: true as const } : {}),
      ...(target.prompt !== undefined ? { subagentPrompt: target.prompt } : {}),
    });
    return run;
  }

  /** Release a task's run once. Safe to call from both `execute` and `cancelTask`. */
  private finish(taskId: string): void {
    const run = this.runs.get(taskId);
    if (!run || run.finished) return;
    run.finished = true;
    this.runs.delete(taskId);
    run.unregisterSecrets();
    void run.agent.cleanup().catch(() => undefined);
  }
}
