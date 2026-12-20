/**
 * GS2-25 — the `gth_subagent` tool: dispatch a task to a declared subagent, run it in an isolated
 * child agent through {@link GthSubagentExecutor}, and return only its final answer.
 *
 * One {@link GthSubagentToolSession} serves one parent session. It owns one `DefaultRequestHandler`
 * with its own task store, one {@link InProcessTransport} to it, the dispatch registry and the
 * serial slot. The resolvers build it during tool resolution, where the command and the parent
 * session are known, and the runner reaches its {@link GthSubagentToolSession.sweep} through
 * `AgentResolvers.onTurnBoundary`.
 *
 * ## How a child's approval reaches the parent
 *
 * A child tool call that needs a decision parks the child's task at `INPUT_REQUIRED`. The tool then
 * raises a LangGraph `interrupt()` in the PARENT graph carrying the child's requests in the shape
 * `humanInTheLoopMiddleware` uses, plus `gthSubagent: { name, taskId, parentToolCallId }`. The
 * parent runner's existing drain loop decides it at the parent's live rung, with the parent's
 * lists, through the same prompt (which names the subagent). The answer comes back as the
 * interrupt's return value and is sent to the child as a follow-up on the same task.
 *
 * ## How a child's activity reaches the TUI
 *
 * The executor publishes each event of the child's own stream as a WORKING status update. The tool
 * reads them off the dispatch stream, and off a resubscription during a follow-up, and puts each on
 * the subagent channel (`core/subagentEventChannel.ts`) keyed by the parent call id. Everything the
 * child runs does so inside a subagent scope for that call, so the parent tools it shares and its
 * status callback route there too, never into the parent's frame.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { Role, TaskState, type Message, type Part, type Task } from '@a2a-js/sdk';
import { DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { interrupt } from '@langchain/langgraph';
import { z } from 'zod';
import type { CommandLineConfigOverrides } from '@gaunt-sloth/core/config/types.js';
import { MAX_INTERRUPT_DRAIN_ROUNDS } from '@gaunt-sloth/core/core/GthAgentRunner.js';
import type { OfferedSubagent } from '@gaunt-sloth/core/core/subagentOffer.js';
import {
  currentSubagentScope,
  emitSubagentEvent,
  runInSubagentScope,
  SUBAGENT_STATUS_NOTICE_NAME,
} from '@gaunt-sloth/core/core/subagentEventChannel.js';
import {
  StatusLevel,
  type AgentStreamEvent,
  type GthCommand,
  type StatusUpdateCallback,
  type ToolResolutionSession,
} from '@gaunt-sloth/core/core/types.js';
import {
  resolveSubagentAgentCard,
  synthesiseSubagentAgentCard,
  toSdkAgentCard,
} from '#src/modules/a2a/agentCard.js';
import { InProcessTransport } from '#src/modules/a2a/InProcessTransport.js';
import { SUBAGENT_TOOL_NAME } from '@gaunt-sloth/core/config/shell-policy.js';
import {
  GthSubagentExecutor,
  SUBAGENT_DISPATCH_DATA_KEY,
  SUBAGENT_EVENT_METADATA_KEY,
  type SubagentDispatchTarget,
} from '#src/modules/a2a/subagentExecutor.js';

/** One pending child call, as the child's `INPUT_REQUIRED` carries it. */
export interface ActionRequest {
  name: string;
  args: Record<string, unknown>;
}

/** One approval round of a dispatch: the child's requests, and whether the answer was sent. */
interface DispatchRound {
  readonly request: readonly ActionRequest[];
  delivered: boolean;
}

/** How a dispatch ended. `ok: false` becomes a tool-error observation. */
interface DispatchOutcome {
  readonly ok: boolean;
  readonly text: string;
}

/** The registry's record of one parent tool call. */
interface DispatchEntry {
  readonly callId: string;
  readonly name: string;
  taskId?: string;
  contextId?: string;
  readonly rounds: DispatchRound[];
  outcome?: DispatchOutcome;
}

/** The serial slot's holder: the parent tool call whose child is live. */
interface SlotHolder {
  readonly callId: string;
  readonly name: string;
}

export interface GthSubagentToolOptions {
  /** The entries to offer, from `planSubagentOffer`. Must not be empty. */
  offered: readonly OfferedSubagent[];
  /** The parent's command; the child is built with it. */
  command: GthCommand | undefined;
  /** The overrides the child inherits (`global`, `verbose`). */
  overrides: CommandLineConfigOverrides;
  /** The parent agent's bound tools, MCP bindings and checkpointer. */
  session: ToolResolutionSession;
  /**
   * Where the child's status lines go. Never the parent's display; the default puts them on the
   * subagent channel for the parent call.
   */
  statusSink?: StatusUpdateCallback;
}

/** The text of the task's artifacts. */
function artifactText(task: Task): string {
  return (task.artifacts ?? [])
    .flatMap((artifact) => artifact.parts)
    .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
    .join('');
}

/** The text parts of a status message, which is where a FAILED task carries its error. */
function messageText(message: Message | undefined): string {
  return (message?.parts ?? [])
    .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
    .join('');
}

/** Whether `value` is a plain object, not an array and not `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `actionRequests` a child's `INPUT_REQUIRED` status message carries, or `undefined`. A
 * request's missing or non-object `args` becomes `{}`, the shape every reader of a lifted request
 * (the decision, the prompt, the approval record) expects of `PendingToolInterrupt.args`.
 */
export function readActionRequests(message: Message | undefined): ActionRequest[] | undefined {
  for (const part of message?.parts ?? []) {
    if (part.content?.$case !== 'data') continue;
    const value = part.content.value as { actionRequests?: unknown } | undefined;
    if (Array.isArray(value?.actionRequests)) {
      return (value.actionRequests as { name: string; args?: unknown }[]).map((request) => ({
        ...request,
        args: isPlainObject(request?.args) ? request.args : {},
      }));
    }
  }
  return undefined;
}

/** The child event a forwarded WORKING update carries in its metadata, or `undefined`. */
function forwardedEvent(metadata: unknown): AgentStreamEvent | undefined {
  if (!isPlainObject(metadata)) return undefined;
  const event = metadata[SUBAGENT_EVENT_METADATA_KEY];
  return isPlainObject(event) && typeof event.type === 'string'
    ? (event as AgentStreamEvent)
    : undefined;
}

/**
 * The default for a child agent's status callback: route the notice into the subagent channel for
 * the parent call the child runs under, never onto the parent's display. Streamed text arrives as
 * events already, and debug lines are not for this surface, so those two levels are dropped.
 */
function subagentStatusToChannel(level: StatusLevel, message: string): void {
  if (level === StatusLevel.STREAM || level === StatusLevel.DEBUG) return;
  const scope = currentSubagentScope();
  if (!scope) return;
  emitSubagentEvent(scope.parentId, {
    type: 'tool_output',
    name: SUBAGENT_STATUS_NOTICE_NAME,
    chunk: message,
    isNotice: true,
  });
}

const textPart = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

const dataPart = (value: unknown): Part => ({
  content: { $case: 'data', value },
  metadata: undefined,
  filename: '',
  mediaType: 'application/json',
});

/**
 * Run `work` with no LangChain runnable context, so the child graph started inside it is a graph
 * of its own and not a subgraph of the parent.
 *
 * This tool's body runs inside the parent graph's tool node, and LangChain carries the running
 * config in an `AsyncLocalStorage` that every graph invoked beneath it reads. Left in place, the
 * child's graph inherits the parent's checkpointer, namespace and callbacks: measured, the child's
 * approval interrupt was then written under the parent's namespace, the child's own thread showed
 * nothing pending, and the executor reported the parked child as COMPLETED with an empty answer.
 * The parent's callbacks would also receive the child's model stream. Clearing the store for the
 * transport call is what makes the child's context isolated in fact as well as in its messages.
 */
function outsideParentGraph<T>(work: () => Promise<T>): Promise<T> {
  return AsyncLocalStorageProviderSingleton.getInstance().run(undefined, work);
}

const LIVE_STATES: readonly TaskState[] = [
  TaskState.TASK_STATE_SUBMITTED,
  TaskState.TASK_STATE_WORKING,
  TaskState.TASK_STATE_INPUT_REQUIRED,
];

/**
 * The decisions to send for a round. The answer is whatever the parent's drain loop resumed with;
 * anything that is not one decision per request is answered with rejects, so a malformed resume
 * can never approve a call.
 */
function decisionsFor(answer: unknown, round: DispatchRound): unknown[] {
  const decisions = (answer as { decisions?: unknown } | undefined)?.decisions;
  if (Array.isArray(decisions) && decisions.length === round.request.length) return decisions;
  return round.request.map(() => ({
    type: 'reject',
    message: 'The approval answer for this subagent call was malformed.',
  }));
}

/** The tool's description: the contract, then one block per offered subagent from its card. */
export function describeSubagentTool(offered: readonly OfferedSubagent[]): string {
  const blocks = offered.map(({ spec, resolved }) => {
    const card = resolveSubagentAgentCard(resolved.ownLayer, spec);
    const skills = (card.skills ?? [])
      .map((skill) => `${skill.name}: ${skill.description}`)
      .join('; ');
    return `- ${spec.name}: ${card.description}${skills ? `\n  Skills: ${skills}` : ''}`;
  });
  return (
    'Dispatch a task to a subagent. The subagent runs in an isolated context: it sees only the ' +
    'task you give it, never this conversation, and only its final answer returns to you, so ' +
    'state everything it needs in the task. ' +
    'Subagents run one at a time: a second dispatch while one is running is refused. ' +
    `Each approval a subagent's tool call needs uses one of this turn's ` +
    `${MAX_INTERRUPT_DRAIN_ROUNDS} approval rounds, so a dispatch that needs more than that ends ` +
    'the turn.\n\nAvailable subagents:\n' +
    blocks.join('\n')
  );
}

/**
 * The `gth_subagent` tool and the state behind it, for one parent session. See the module docs.
 */
export class GthSubagentToolSession {
  readonly tool: StructuredToolInterface;
  /** How many child tasks this session has dispatched. Read by tests; never decides anything. */
  dispatchCount = 0;
  /** How many approval answers this session has delivered to children. Read by tests. */
  deliveryCount = 0;

  private readonly transport: InProcessTransport;
  private readonly session: ToolResolutionSession;

  /**
   * **The registry, keyed by the parent tool-call id. Why it must exist.** LangGraph re-runs a
   * tool's body from the top on every resume, and each earlier `interrupt()` then returns its stored
   * answer without suspending (measured, design probes P1 and P1b). A body that dispatched or sent
   * a follow-up inline would therefore dispatch a fresh child on every approval round and resend
   * every earlier answer. So the body is a pure walk over this record: a dispatch happens only when
   * the call has no entry, and each round's answer is delivered only when the round is not yet
   * marked delivered. Every replay makes the same `interrupt()` calls in the same order, which keeps
   * LangGraph's index of stored answers aligned with the rounds. Entries are kept after they end,
   * so a late replay of a finished call reads its outcome instead of dispatching again.
   */
  private readonly registry = new Map<string, DispatchEntry>();

  /**
   * **The serial slot, with its holder recorded.** Two `gth_subagent` calls in one model message
   * would run as two tool tasks, and both could suspend, but the runner resumes the graph with ONE
   * answer value. So one child is live at a time. The slot records which parent call holds it,
   * because the holder's own body re-enters on every resume, and a plain flag would make it refuse
   * itself. Any other call id is refused while it is held.
   *
   * **It is never released in a `finally`.** Every suspension passes LangGraph's `GraphInterrupt`
   * up through the body, so a `finally` would release the slot each time the holder parks, and a
   * second dispatch could start while the first child still waits for its answer. It is released
   * only on the holder's terminal outcome, or by {@link sweep}.
   */
  private slot: SlotHolder | undefined;

  constructor(options: GthSubagentToolOptions) {
    if (options.offered.length === 0) {
      throw new Error('gth_subagent needs at least one subagent to offer.');
    }
    this.session = options.session;
    // WHY THE MAP IS KEYED BY NAME (GS2-124). The name is what the model picks from the enum, and
    // the enum cannot hold a name twice. A profile is not unique: two markdown agents with no
    // profile, or one profile behind two agents, keyed by profile would collapse onto one entry,
    // and each dispatch would run the other agent's prompt and tool list.
    const targetByName = new Map<string, SubagentDispatchTarget>(
      options.offered.map(({ spec, resolved, markdown }) => [
        spec.name,
        {
          ...resolved,
          ...(markdown ? { prompt: markdown.prompt } : {}),
          ...(markdown?.tools ? { standingTools: markdown.tools } : {}),
        },
      ])
    );
    const executor = new GthSubagentExecutor({
      parent: {
        command: options.command,
        overrides: options.overrides,
        boundTools: () => options.session.boundTools(),
        mcpToolBindings: () => options.session.mcpToolBindings(),
        answersApprovals: () => options.session.answersApprovals?.() === true,
      },
      statusSink: options.statusSink ?? subagentStatusToChannel,
      // The dispatch runs on the resolution the offer was decided on, so what the model was
      // offered is what runs.
      resolveSubagent: async (name) => {
        const target = targetByName.get(name);
        if (!target) throw new Error(`Subagent "${name}" is not offered.`);
        return target;
      },
    });
    const handlerCard = toSdkAgentCard(
      synthesiseSubagentAgentCard({
        name: 'gth-subagents',
        profile: '',
        description: 'In-process subagent dispatch for one Gaunt Sloth session.',
      })
    );
    this.transport = new InProcessTransport(
      new DefaultRequestHandler(handlerCard, new InMemoryTaskStore(), executor)
    );

    const names = options.offered.map(({ spec }) => spec.name) as [string, ...string[]];
    this.tool = tool(
      async (args, config) =>
        this.run(args, config as RunnableConfig & { toolCall?: { id?: string } }),
      {
        name: SUBAGENT_TOOL_NAME,
        description: describeSubagentTool(options.offered),
        schema: z.object({
          subagent: z.enum(names).describe('The subagent to dispatch.'),
          task: z
            .string()
            .trim()
            .min(1)
            .describe('The complete task. The subagent sees nothing else from this conversation.'),
          tools: z
            .array(z.string())
            .optional()
            .describe(
              'Optional: narrow the subagent to these tools. A name outside its tools is an error.'
            ),
        }),
      }
    );
  }

  /**
   * **The sweep.** Cancel every child that has not reached a terminal outcome, and free the slot.
   * The runner calls it at each turn boundary and whenever the thread rotates (`/clear`, a reset, a
   * resume), through `AgentResolvers.onTurnBoundary`. A turn can end with a child parked: an
   * approval STOP, the drain bound running out, a reject that ended the turn. Nothing would ever
   * answer that child, and the slot would refuse every later dispatch. A cancelled entry stays in
   * the registry with its outcome, so a replay of that parent call returns an error rather than
   * dispatching again. Fail-soft.
   */
  async sweep(): Promise<void> {
    for (const entry of this.registry.values()) {
      if (!entry.outcome) await this.cancel(entry);
    }
    this.slot = undefined;
  }

  /** The body. A pure walk over the registry entry; see {@link registry}. */
  private async run(
    args: { subagent: string; task: string; tools?: string[] },
    config: RunnableConfig & { toolCall?: { id?: string } }
  ): Promise<string | ToolMessage> {
    const callId = config.toolCall?.id;
    if (!callId) {
      return 'gth_subagent could not be run: the call carries no id to track it by.';
    }
    let entry = this.registry.get(callId);
    if (!entry) {
      if (this.slot && this.slot.callId !== callId) {
        return this.toolError(
          callId,
          `Subagent "${this.slot.name}" is still running, and subagents run one at a time. ` +
            'Wait for its result before dispatching another.'
        );
      }
      // Taken before the first await: two calls in one model message run as concurrent tool
      // tasks, and a slot taken after an await would let both through.
      this.slot = { callId, name: args.subagent };
      entry = { callId, name: args.subagent, rounds: [] };
      this.registry.set(callId, entry);
      if (await this.resumedAfterRestart(config, callId)) {
        entry.outcome = {
          ok: false,
          text:
            `The subagent "${args.subagent}" run was lost when the session ended. ` +
            'Its pending approval was not sent to any subagent. Dispatch it again if it is still needed.',
        };
        return this.render(entry);
      }
      this.dispatchCount++;
      await this.exchange(entry, this.dispatchMessage(args), config.signal);
    }

    for (let index = 0; ; index++) {
      if (entry.outcome) return this.render(entry);
      const round = entry.rounds[index];
      if (!round) {
        entry.outcome = { ok: false, text: 'The subagent stopped without an answer.' };
        continue;
      }
      // No try/catch around this call: on a first pass it throws LangGraph's GraphInterrupt, which
      // must reach the graph untouched for the parent to suspend.
      const answer = interrupt({
        actionRequests: round.request,
        reviewConfigs: round.request.map((request) => ({
          actionName: request.name,
          allowedDecisions: ['approve', 'reject'],
        })),
        gthSubagent: { name: entry.name, taskId: entry.taskId, parentToolCallId: callId },
      });
      if (!round.delivered) {
        round.delivered = true;
        this.deliveryCount++;
        await this.exchange(
          entry,
          this.followUpMessage(entry, decisionsFor(answer, round)),
          config.signal
        );
      }
    }
  }

  /**
   * **Restart detection, measured.** After a process restart the registry is empty, while the
   * parent's durable checkpointer still holds the suspended call. On `--resume` the user answers the
   * restored prompt, the body replays, and a naive registry miss would dispatch a FRESH child and
   * then hand it the stored answer through the replayed `interrupt()`: an approval for a request
   * that child never made.
   *
   * The record that tells the two apart is already in the session's own store. When the body
   * suspends, LangGraph writes the lifted value as an `__interrupt__` pending write on the thread's
   * checkpoint, and that value carries this call's `parentToolCallId`. So: no registry entry, and an
   * `__interrupt__` write for this call id on the thread's latest checkpoint, means a resume of a
   * call this process never dispatched. Read through the saver's public `getTuple`.
   *
   * Measured against the real `GthSqliteSaver`, closed and reopened between the suspension and the
   * resume (handoff probe `gs2-25-p2b-restart-probe.mjs`): absent on a first run, present on the
   * resume after the restart, and absent on a first body run inside a run that resumed a co-issued
   * gated call. The private `__pregel_resuming` flag gave the same answers there, but it is not a
   * public contract, so it is not read.
   *
   * The gap, accepted: a process that dies between the dispatch and the first suspension leaves no
   * write, and a replay would dispatch again. No answer is stored at that point, so no approval can
   * reach the new child; it asks afresh.
   */
  private async resumedAfterRestart(config: RunnableConfig, callId: string): Promise<boolean> {
    const saver = this.session.checkpointer();
    const threadId = (config.configurable as { thread_id?: unknown } | undefined)?.thread_id;
    if (!saver || typeof threadId !== 'string') return false;
    const tuple = await saver.getTuple({
      configurable: { thread_id: threadId, checkpoint_ns: '' },
    });
    for (const [, channel, value] of tuple?.pendingWrites ?? []) {
      if (channel !== '__interrupt__') continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        const origin = (item as { value?: { gthSubagent?: { parentToolCallId?: unknown } } })?.value
          ?.gthSubagent;
        if (origin?.parentToolCallId === callId) return true;
      }
    }
    return false;
  }

  /**
   * Send one message to the child and record where it stopped: a new round, or the outcome. A user
   * stop reaches the child through `signal`: the abort listener asks the executor to cancel the
   * task, and the transport releases this call at once.
   */
  private async exchange(
    entry: DispatchEntry,
    message: Message,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const onAbort = () => void this.cancel(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw signal.reason;
      const request = { tenant: '', message, configuration: undefined, metadata: undefined };
      // Everything the child does during this call runs in the subagent scope for this parent
      // call, so the shared tools and the status callback route to the subagent channel. See
      // `core/subagentEventChannel.ts`; the scope survives the LangChain context clearing below.
      await runInSubagentScope(entry.callId, () =>
        outsideParentGraph(async () => {
          if (entry.taskId) {
            await this.followUp(entry, request, signal);
            return;
          }
          // The dispatch streams, so the task id is recorded as soon as the task exists and a stop
          // that arrives while the child is still running can cancel it by id.
          for await (const event of this.transport.sendMessageStream(request, { signal })) {
            const payload = event.payload;
            if (payload?.$case === 'task') {
              entry.taskId = payload.value.id;
              entry.contextId = payload.value.contextId;
            } else if (payload?.$case === 'statusUpdate') {
              this.forward(entry, payload.value.metadata);
            }
          }
        })
      );
      if (!entry.taskId) throw new Error('The subagent task was never created.');
      this.record(entry, await this.transport.getTask({ tenant: '', id: entry.taskId }));
    } catch (error) {
      if (signal?.aborted) {
        await this.cancel(entry);
        throw error;
      }
      entry.outcome = {
        ok: false,
        text: `The subagent could not be run: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Send a follow-up, forwarding the child's events while it resumes.
   *
   * The follow-up itself goes unary: the SDK's streaming path requires every stream to open with a
   * Task event, and the executor publishes one only for a new task. A unary call returns only the
   * final task, so the child's events are read from a resubscription to the parked task, opened
   * before the follow-up is sent. The handler attaches its queue to the task's event bus before it
   * yields the task snapshot, so once that first event has arrived no later event can be missed
   * (measured, handoff probe `gs2-25-p2c-probe-als-resubscribe.mjs`). The SDK's queue stops at
   * INPUT_REQUIRED and at a terminal state, which is where the follow-up's own run ends, so the
   * resubscription ends with it.
   */
  private async followUp(
    entry: DispatchEntry,
    request: Parameters<InProcessTransport['sendMessage']>[0],
    signal: AbortSignal | undefined
  ): Promise<void> {
    const updates = this.transport
      .resubscribeTask({ tenant: '', id: entry.taskId! }, { signal })
      [Symbol.asyncIterator]();
    let attached = false;
    try {
      attached = !(await updates.next()).done;
    } catch {
      // No live bus to attach to. The follow-up still runs; only its events go unseen.
    }
    const pump = attached
      ? (async () => {
          for (;;) {
            const next = await updates.next();
            if (next.done) return;
            const payload = next.value.payload;
            if (payload?.$case === 'statusUpdate') this.forward(entry, payload.value.metadata);
          }
        })().catch(() => undefined)
      : Promise.resolve();
    try {
      await this.transport.sendMessage(request, { signal });
    } catch (error) {
      // The run may never have started, and then nothing would end the resubscription.
      void updates.return?.(undefined).catch(() => undefined);
      throw error;
    }
    await pump;
  }

  /** Put the child event a WORKING update carries onto the subagent channel for this call. */
  private forward(entry: DispatchEntry, metadata: unknown): void {
    const event = forwardedEvent(metadata);
    if (event) emitSubagentEvent(entry.callId, event);
  }

  private record(entry: DispatchEntry, task: Task): void {
    const state = task.status?.state;
    if (state === TaskState.TASK_STATE_INPUT_REQUIRED) {
      const request = readActionRequests(task.status?.message);
      if (request && request.length > 0) {
        entry.rounds.push({ request, delivered: false });
        return;
      }
      entry.outcome = { ok: false, text: 'The subagent asked for input it did not describe.' };
      return;
    }
    if (state === TaskState.TASK_STATE_COMPLETED) {
      entry.outcome = { ok: true, text: artifactText(task) };
      return;
    }
    if (state === TaskState.TASK_STATE_FAILED) {
      entry.outcome = {
        ok: false,
        text: `The subagent failed: ${messageText(task.status?.message) || 'no reason given'}`,
      };
      return;
    }
    if (state === TaskState.TASK_STATE_CANCELED) {
      entry.outcome = { ok: false, text: 'The subagent run was cancelled.' };
      return;
    }
    entry.outcome = {
      ok: false,
      text: `The subagent ended in an unexpected state (${state === undefined ? 'none' : TaskState[state]}).`,
    };
  }

  /** Cancel a live child, set its outcome and free the slot. Never throws. */
  private async cancel(entry: DispatchEntry): Promise<void> {
    if (!entry.outcome) {
      entry.outcome = { ok: false, text: 'The subagent run was cancelled.' };
      // Without a signal: the caller's signal may already be aborted, and an aborted signal would
      // stop the cancel before it reached the executor.
      try {
        if (entry.taskId) {
          await this.transport.cancelTask({ tenant: '', id: entry.taskId, metadata: undefined });
        } else {
          await this.cancelEveryLiveTask();
        }
      } catch {
        // A task already terminal refuses a cancel; that is the outcome wanted.
      }
    }
    if (this.slot?.callId === entry.callId) this.slot = undefined;
  }

  /** A stop before the task id arrived: cancel whatever is live. One child is live at a time. */
  private async cancelEveryLiveTask(): Promise<void> {
    for (const status of LIVE_STATES) {
      const listed = await this.transport.listTasks({
        tenant: '',
        contextId: '',
        status,
        pageToken: '',
        statusTimestampAfter: undefined,
      });
      for (const task of listed.tasks) {
        await this.transport
          .cancelTask({ tenant: '', id: task.id, metadata: undefined })
          .catch(() => undefined);
      }
    }
  }

  private render(entry: DispatchEntry): string | ToolMessage {
    if (this.slot?.callId === entry.callId) this.slot = undefined;
    const outcome = entry.outcome!;
    return outcome.ok ? outcome.text : this.toolError(entry.callId, outcome.text);
  }

  private toolError(callId: string, text: string): ToolMessage {
    return new ToolMessage({
      content: text,
      tool_call_id: callId,
      name: SUBAGENT_TOOL_NAME,
      status: 'error',
    });
  }

  private dispatchMessage(args: { subagent: string; task: string; tools?: string[] }): Message {
    return {
      messageId: `gth-subagent-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [
        textPart(args.task),
        dataPart({
          [SUBAGENT_DISPATCH_DATA_KEY]: {
            subagent: args.subagent,
            ...(args.tools ? { tools: args.tools } : {}),
          },
        }),
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
  }

  private followUpMessage(entry: DispatchEntry, decisions: unknown[]): Message {
    return {
      messageId: `gth-subagent-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      contextId: entry.contextId ?? '',
      taskId: entry.taskId ?? '',
      role: Role.ROLE_USER,
      parts: [dataPart({ decisions })],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
  }
}
