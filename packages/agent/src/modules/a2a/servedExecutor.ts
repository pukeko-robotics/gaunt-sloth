/**
 * GS2-125 — the A2A executor behind `gth api a2a`: it runs a network caller's message through a
 * served gth session and reports the result as an A2A task.
 *
 * ## Built on the runner, not on the bare agent
 *
 * Every run goes through a `GthAgentRunner`, the same class that drives `gth chat`, `code`
 * and `exec`. Its approval gate (`decideToolApproval`) is the one place that applies, in order:
 * the live rung, the deny list, the allow list and escalate entries, and only then a person. The
 * three approval modes are three answers to that last step, and nothing else:
 *
 * - **headless** (the default): no approval callback. The runner then refuses the call with its
 *   own `NonInteractiveEscalationError`, exactly as `gth exec` does, and the task ends `FAILED`
 *   naming the call. Chosen over handing the model a refused tool result, for the reason the
 *   runner records at that site (§6.2): a model handed a refusal just works around it, while the
 *   operator needs to see what was asked and which `approvals.allow` entry would let it run.
 * - **caller-answered** (the client named the caller-approvals extension, see
 *   `callerApprovals.ts`): the callback parks the task at `INPUT_REQUIRED` with the call, and the
 *   caller's follow-up message on the same task answers it.
 * - **bypass** (`commands.api.a2a.approvalMode: 'bypass'`): the callback approves. This is not the
 *   `bypass` RUNG: the rung still decides what is gated, and the deny list refuses before any
 *   callback is asked.
 *
 * **The rater and the hardline floor take no part in a served run.** Both judge only shell
 * commands, and the shell tool is never bound under the `api` command (it binds only on the
 * developer commands, whatever `builtInTools` says), in a served run or in its `gth_subagent`
 * children. So at `assisted`, `auto` and the `bypass` rung nothing is gated in a served run, and at
 * `manual` and `write` the rung's own grant decides. If the shell is ever bound under `api`, the
 * rater and floor paths become reachable here and need their own served specs.
 *
 * Every answer from the network is `once`: see `readCallerDecision`.
 *
 * The bare agent (as `api ag-ui` drives it) would leave a gated call parked with nobody to answer
 * it. Driving the runner is what makes "never an unanswered call" true.
 *
 * ## Why not the GS2-25 subagent executor
 *
 * `GthSubagentExecutor` serves a parent session in the same process, and returns every child
 * interrupt to that parent, whose runner decides it. A network caller has no runner on this side
 * to decide anything, so the served executor must own the decision; what the two share is the part
 * handling (`parts.ts`) and the request shape a parked call carries.
 *
 * ## Callers, conversations and threads
 *
 * Each authenticated principal gets its own **lane**: its own runner (so its own subagent slot,
 * negotiation state and session grants), its own queue and its own conversations. A conversation
 * is a (principal, contextId) pair on one checkpoint thread ({@link servedThreadId}); the
 * `contextId` is the caller's to choose, so keying on it alone would let two callers who both pick
 * `"default"` read each other's history.
 *
 * - **Starvation.** Lanes run independently. A principal's long task, or an approval it leaves
 *   parked, holds that principal's lane only: its own later tasks wait, nobody else's do.
 * - **Eviction.** Each lane keeps at most `maxContexts` conversations, least recently used
 *   dropped first, so one principal opening many contexts evicts only its own. At most
 *   `maxPrincipals` lanes are kept; past that, the least recently used IDLE lane (nothing queued,
 *   running or parked) is closed, with its conversations. When every lane is busy, a new
 *   principal's task fails with a message saying so, rather than evicting someone's live work.
 * - **The subagent slot is per principal**, because it belongs to the runner's resolvers. The
 *   runner frees it at the end of every turn, however the turn ended.
 * - **The parked approval** is the one way a caller holds its lane indefinitely; a cancel releases
 *   it. Callers sharing a principal (every holder of one bearer token is one principal) share a
 *   lane, as they share one trust level.
 *
 * **What one principal can still grow without bound**, none of which lets it block another: its own
 * lane's queue (every queued task holds an open request and a run entry), the SDK's
 * `InMemoryTaskStore` beside this executor (task records are never dropped), and, across new
 * principals, one full runner per lane (its MCP servers and their processes), up to
 * `maxPrincipals`. Per-principal resource limits belong to GS2-127 (per-principal authorization),
 * and are left to it.
 *
 * ## Cancel
 *
 * A cancel stops a run the way Esc does: it aborts the run's signal, then answers a parked approval
 * with a teardown (in that order, so the refusal does not resume the model for another step), and
 * the runner's end-of-turn sweep cancels any subagent child and frees the slot. A task still queued
 * behind another on its lane has nothing to stop: it is released and reported `CANCELED` at once,
 * rather than after the task ahead of it, which may be an approval parked indefinitely. A conversation that
 * ends with a call still parked in its thread (a failure, a cancel) is deleted, because a provider
 * rejects the next message on a thread holding a tool call with no result.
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
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { GthAgentRunner } from '@gaunt-sloth/core/core/GthAgentRunner.js';
import { NonInteractiveEscalationError } from '@gaunt-sloth/core/core/shell/approvalStop.js';
import type {
  PendingToolInterrupt,
  ToolApprovalCallback,
  ToolApprovalReply,
} from '@gaunt-sloth/core/core/types.js';
import { debugLogError } from '@gaunt-sloth/core/utils/debugUtils.js';
import { randomUUID } from 'node:crypto';
import {
  callerApprovalRequest,
  optsInToCallerApprovals,
  readCallerDecision,
  type CallerApprovalRequest,
} from '#src/modules/a2a/callerApprovals.js';
import { dataPart, messageText, readText, textPart } from '#src/modules/a2a/parts.js';

/** How many conversations each principal keeps before its least recently used one is dropped. */
export const DEFAULT_MAX_CONTEXTS = 100;

/** How many principals' lanes are kept before the least recently used idle one is closed. */
export const DEFAULT_MAX_PRINCIPALS = 16;

/**
 * The checkpoint thread one caller's A2A context runs on. Both parts are URI-encoded, so no
 * choice of either can produce another pair's thread id.
 */
export const servedThreadId = (principal: string, contextId: string): string =>
  `a2a:${encodeURIComponent(principal)}:${encodeURIComponent(contextId)}`;

/** The principal id the SDK's call context carries: the `UserBuilder` sets it from the caller. */
const principalOf = (ctx: RequestContext): string => ctx.context?.user?.userName || 'anonymous';

/** Who answers a gated call in one task. See the module docs. */
export type ServedApprovalMode = 'headless' | 'caller' | 'bypass';

/** The part of `GthAgentRunner` the served executor drives. */
export type ServedRunner = Pick<
  GthAgentRunner,
  | 'setToolApprovalCallback'
  | 'resumeConversation'
  | 'processMessagesWithEvents'
  | 'getAgent'
  | 'cleanup'
>;

/**
 * GS2-123 — one transition of a served task, for a surface that shows what the served agent is
 * doing (`/a2a expose` draws a transcript line per event). Each task reports `started` once, then
 * any number of `parked`, then exactly one of `completed`, `failed` or `cancelled`.
 *
 * `text` and `reason` are a remote caller's or a model's words: untrusted, and unbounded. A
 * consumer neutralises and clips them before painting them.
 */
export type ServedTaskEvent =
  | { kind: 'started'; taskId: string; principal: string; text: string }
  | { kind: 'parked'; taskId: string; principal: string; calls: string[] }
  | { kind: 'completed'; taskId: string; principal: string }
  | { kind: 'failed'; taskId: string; principal: string; reason: string }
  | { kind: 'cancelled'; taskId: string; principal: string };

/** What the served executor needs. */
export interface GthServedExecutorOptions {
  /**
   * GS2-123 — told of each task transition (see {@link ServedTaskEvent}). A listener that throws
   * is logged and ignored: a display must never change how a task ends.
   */
  onTaskEvent?: (event: ServedTaskEvent) => void;
  /**
   * GS2-123 — runs each task's run, from its start to its end, inside a scope of the server's
   * choosing. `/a2a expose` passes a served-output scope, so the run's tool output reaches its
   * status sink and not the interactive session it shares the process with. Defaults to running
   * the work as it is.
   */
  runScope?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Build and initialise one principal's runner. Called once per lane. */
  createRunner: () => Promise<ServedRunner>;
  /** The saver every runner was built with, for deleting conversations. */
  checkpointer: BaseCheckpointSaver;
  /** `commands.api.a2a.approvalMode`; `headless` when unset. */
  approvalMode?: 'headless' | 'bypass';
  /** Conversations per principal; see {@link DEFAULT_MAX_CONTEXTS}. */
  maxContexts?: number;
  /** Lanes kept; see {@link DEFAULT_MAX_PRINCIPALS}. */
  maxPrincipals?: number;
  /** A runner built ahead of time (at startup, to fail fast), handed to the first lane. */
  spareRunner?: ServedRunner;
}

/** One principal's runner, queue and conversations. */
interface Lane {
  readonly principal: string;
  readonly runner: Promise<ServedRunner>;
  queue: Promise<void>;
  /** Conversation threads in least-recently-used order (a `Map` keeps insertion order). */
  readonly threads: Map<string, true>;
  /** Tasks queued, running or parked on this lane; an idle lane has none. */
  active: number;
}

/** A settle-once signal: `execute` returns when it fires. */
interface Latch {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function latch(): Latch {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

/** One task's run. */
interface ServedRun {
  readonly taskId: string;
  readonly contextId: string;
  readonly threadId: string;
  readonly lane: Lane;
  /** The caller, as the lane is keyed; carried for {@link ServedTaskEvent}. */
  readonly principal: string;
  readonly mode: ServedApprovalMode;
  readonly controller: AbortController;
  /** The bus of the request currently being answered; a follow-up swaps it in. */
  bus: ExecutionEventBus;
  /** Opened when the current request has its answer: the run parked, or ended. */
  settled: Latch;
  /** Resolved when the run has finished and released its lane. */
  readonly ended: Latch;
  cancelled: boolean;
  /** Set once `drive` has taken the run off its lane's queue. */
  started: boolean;
  /** Set once the run has let go of its lane; releasing is done once. */
  released: boolean;
  /** Set once a terminal {@link ServedTaskEvent} has been reported, so only one ever is. */
  reported: boolean;
  /** Set while the run waits for the caller's answer. */
  parked?: (reply: ToolApprovalReply) => void;
  /** The request the run is parked on, while it is; a follow-up must bind to it. */
  request?: CallerApprovalRequest;
  /** Every `messageId` this task has received, so a replayed message is not read twice. */
  readonly messageIds: Set<string>;
}

/** Runs network callers' tasks on served gth sessions. See the module docs. */
export class GthServedExecutor implements AgentExecutor {
  private readonly createRunner: () => Promise<ServedRunner>;
  private readonly checkpointer: BaseCheckpointSaver;
  private readonly approvalMode: 'headless' | 'bypass';
  private readonly maxContexts: number;
  private readonly maxPrincipals: number;
  private spareRunner: ServedRunner | undefined;
  private readonly onTaskEvent: ((event: ServedTaskEvent) => void) | undefined;
  private readonly runScope: <T>(work: () => Promise<T>) => Promise<T>;
  /** Lanes in least-recently-used order. */
  private readonly lanes = new Map<string, Lane>();
  private readonly runs = new Map<string, ServedRun>();

  constructor(options: GthServedExecutorOptions) {
    this.createRunner = options.createRunner;
    this.checkpointer = options.checkpointer;
    this.approvalMode = options.approvalMode ?? 'headless';
    this.maxContexts = options.maxContexts ?? DEFAULT_MAX_CONTEXTS;
    this.maxPrincipals = options.maxPrincipals ?? DEFAULT_MAX_PRINCIPALS;
    this.spareRunner = options.spareRunner;
    this.onTaskEvent = options.onTaskEvent;
    this.runScope = options.runScope ?? ((work) => work());
  }

  /** Tasks accepted and not yet ended: queued, running or parked. */
  get tasksInFlight(): number {
    return this.runs.size;
  }

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    if (ctx.task) return this.answer(ctx, bus);
    const { taskId, contextId } = ctx;
    const task: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [ctx.userMessage],
      metadata: undefined,
    };
    bus.publish(AgentEvent.task(task));

    const principal = principalOf(ctx);
    // Throws when every lane is busy; the SDK turns that into FAILED with the message.
    const lane = await this.laneFor(principal);
    const mode: ServedApprovalMode =
      this.approvalMode === 'bypass'
        ? 'bypass'
        : optsInToCallerApprovals(ctx.userMessage, ctx.context?.requestedExtensions)
          ? 'caller'
          : 'headless';
    const run: ServedRun = {
      taskId,
      contextId,
      threadId: servedThreadId(principal, contextId),
      lane,
      principal,
      mode,
      controller: new AbortController(),
      bus,
      settled: latch(),
      ended: latch(),
      cancelled: false,
      started: false,
      released: false,
      reported: false,
      messageIds: new Set(ctx.userMessage?.messageId ? [ctx.userMessage.messageId] : []),
    };
    this.runs.set(taskId, run);
    lane.active++;
    const text = readText(ctx.userMessage);
    this.report({ kind: 'started', taskId, principal, text });
    lane.queue = lane.queue.then(() => this.runScope(() => this.drive(run, text)));
    await run.settled.promise;
  };

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
    const run = this.runs.get(taskId);
    if (run) {
      run.cancelled = true;
      // Abort first, then release the parked approval: a refusal delivered to a live run would
      // resume the model for one more step before it noticed the abort.
      run.controller.abort();
      const parked = run.parked;
      run.parked = undefined;
      parked?.({ type: 'teardown' });
    }
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId: run?.contextId ?? '',
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: undefined,
          timestamp: new Date().toISOString(),
        },
        metadata: undefined,
      })
    );
    if (!run) return;
    // Still queued behind another task on its lane: nothing has started, so release it now rather
    // than after the task ahead, which may be an approval parked indefinitely. `drive` skips it.
    if (!run.started) {
      this.release(run);
      return;
    }
    // The cancel returns once the run has let go of its lane, its thread and its subagent.
    await run.ended.promise;
  };

  /**
   * Cancel every run, wait for each to let go, then close every lane's runner. For the server's
   * shutdown.
   *
   * GS2-123 — it waits for the runs, not only for the runners, so that when it resolves every
   * cancelled run has reported `cancelled` and left `tasksInFlight`. `/a2a stop` prints its
   * "Stopped serving" notice when the stop resolves, and the transcript's `cancelled` lines must
   * come before it, not after.
   */
  async close(): Promise<void> {
    const ending: Promise<void>[] = [];
    for (const run of [...this.runs.values()]) {
      run.cancelled = true;
      run.controller.abort();
      const parked = run.parked;
      run.parked = undefined;
      parked?.({ type: 'teardown' });
      // Still queued behind another run: nothing has started that could let go, so release it
      // now, as `cancelTask` does. `drive` skips it when its turn comes.
      if (!run.started) this.release(run);
      ending.push(run.ended.promise);
    }
    await Promise.all(ending);
    const runners = [...this.lanes.values()].map((lane) => lane.runner);
    this.lanes.clear();
    if (this.spareRunner) runners.push(Promise.resolve(this.spareRunner));
    this.spareRunner = undefined;
    for (const runner of runners) {
      await runner.then((r) => r.cleanup()).catch(() => undefined);
    }
  }

  /** A follow-up message: the caller's answer to a parked approval. */
  private async answer(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    const run = this.runs.get(taskId);
    // The SDK refuses a follow-up on a terminal task, so a task that reaches here and is not parked
    // is one this executor has nothing to continue: a new message in the same context continues the
    // conversation instead.
    if (!run?.parked) {
      throw new Error(
        `Task ${taskId} is not waiting for an answer; send a new message in context ${contextId} ` +
          `to continue the conversation.`
      );
    }
    if (servedThreadId(principalOf(ctx), contextId) !== run.threadId) {
      throw new Error(`Task ${taskId} belongs to another caller.`);
    }
    run.bus = bus;
    const messageId = ctx.userMessage?.messageId ?? '';
    const reading = run.messageIds.has(messageId)
      ? {
          notAnswer: `Message ${messageId} was already received on this task, so it was not applied.`,
        }
      : readCallerDecision(ctx.userMessage, run.request!);
    run.messageIds.add(messageId);
    if ('notAnswer' in reading) {
      // Not an answer: the call stays parked, and the caller is shown the request again.
      this.status(
        run,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        this.agentMessage(run, [textPart(reading.notAnswer), dataPart(run.request)])
      );
      return;
    }
    const resume = run.parked;
    run.parked = undefined;
    run.request = undefined;
    run.settled = latch();
    this.status(run, TaskState.TASK_STATE_WORKING);
    resume(reading.reply);
    await run.settled.promise;
  }

  /** Run one task on its lane, from start to end, however it ends. */
  private async drive(run: ServedRun, text: string): Promise<void> {
    const { lane } = run;
    let runner: ServedRunner | undefined;
    let failure: string | undefined;
    try {
      // Cancelled while it waited: `cancelTask` has already published CANCELED.
      if (run.cancelled) return;
      run.started = true;
      runner = await lane.runner;
      await this.touchThread(lane, run.threadId);
      await runner.resumeConversation({ threadId: run.threadId, grants: { allow: [], deny: [] } });
      runner.setToolApprovalCallback(this.callbackFor(run));
      this.status(run, TaskState.TASK_STATE_WORKING);

      let streamed = '';
      for await (const event of runner.processMessagesWithEvents(
        [new HumanMessage(text)],
        run.controller.signal
      )) {
        if (event.type !== 'text' || event.delta.length === 0) continue;
        this.publishAnswer(run, event.delta, streamed.length > 0, false);
        streamed += event.delta;
      }
      if (run.cancelled) return;

      const messages =
        (await runner.getAgent()?.getConversationMessages?.(this.runConfig(run))) ?? [];
      const last = [...messages].reverse().find((m) => AIMessage.isInstance(m));
      // The whole final answer replaces whatever was streamed, so a client that only reads the
      // finished task gets the answer, not every intermediate word the model said on the way.
      this.publishAnswer(run, last ? messageText(last) : '', false, true);
      this.status(run, TaskState.TASK_STATE_COMPLETED);
      this.reportEnd(run, { kind: 'completed', taskId: run.taskId, principal: run.principal });
    } catch (error) {
      if (!run.cancelled) failure = await this.describeFailure(run, runner, error);
    } finally {
      runner?.setToolApprovalCallback(null);
      await this.dropThreadIfParked(run, runner, failure !== undefined);
      if (failure !== undefined) {
        this.status(run, TaskState.TASK_STATE_FAILED, this.agentMessage(run, [textPart(failure)]));
        this.reportEnd(run, {
          kind: 'failed',
          taskId: run.taskId,
          principal: run.principal,
          reason: failure,
        });
      }
      this.release(run);
    }
  }

  /** Let go of the run's lane and open its latches. Once only: a cancel and `drive` may both ask. */
  private release(run: ServedRun): void {
    if (run.released) return;
    run.released = true;
    // A run that ends without a completion or a failure was cancelled: by the caller's cancel, or
    // by `close` when the server stops. Both set `cancelled` before the run lets go.
    if (run.cancelled) {
      this.reportEnd(run, { kind: 'cancelled', taskId: run.taskId, principal: run.principal });
    }
    this.runs.delete(run.taskId);
    run.lane.active--;
    run.parked = undefined;
    run.request = undefined;
    run.settled.open();
    run.ended.open();
  }

  /** The approval callback for one task's mode. See the module docs. */
  private callbackFor(run: ServedRun): ToolApprovalCallback | null {
    if (run.mode === 'headless') return null;
    if (run.mode === 'bypass') return () => ({ type: 'approve', scope: 'once' });
    return (pending: PendingToolInterrupt) => {
      if (run.cancelled) return { type: 'teardown' };
      const reply = new Promise<ToolApprovalReply>((resolve) => (run.parked = resolve));
      // A fresh id per park, so an answer binds to this call and no other (see callerApprovals.ts).
      run.request = callerApprovalRequest(pending, randomUUID());
      this.status(
        run,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        this.agentMessage(run, [dataPart(run.request)])
      );
      this.report({
        kind: 'parked',
        taskId: run.taskId,
        principal: run.principal,
        calls: [pending.name],
      });
      // The request is answered for now: the task is parked, and the caller's follow-up resumes it.
      run.settled.open();
      return reply;
    };
  }

  /** The text a FAILED task carries. Reads the parked calls before the thread is deleted. */
  private async describeFailure(
    run: ServedRun,
    runner: ServedRunner | undefined,
    error: unknown
  ): Promise<string> {
    const detail = error instanceof Error ? error.message : String(error);
    if (!(error instanceof NonInteractiveEscalationError)) return detail;
    const pending =
      (await runner
        ?.getAgent()
        ?.getPendingToolInterrupts?.(this.runConfig(run))
        .catch(() => [])) ?? [];
    const calls = pending
      .map((p) => (p.origin ? `${p.name} (from subagent ${p.origin.name})` : p.name))
      .join(', ');
    return (
      `The agent asked to run ${calls || 'a call'}, which needs approval, and nobody can answer it ` +
      `on this server (headless mode). Nothing was run, and the conversation in this context was ` +
      `reset. To answer approvals yourself, name the caller-approvals extension on your message.\n\n` +
      detail
    );
  }

  /**
   * Delete the conversation when its thread still holds a parked call, or the run failed: a
   * provider rejects the next message on a thread holding a tool call with no result.
   */
  private async dropThreadIfParked(
    run: ServedRun,
    runner: ServedRunner | undefined,
    failed: boolean
  ): Promise<void> {
    try {
      const pending = failed
        ? []
        : ((await runner?.getAgent()?.getPendingToolInterrupts?.(this.runConfig(run))) ?? []);
      if (failed || pending.length > 0) await this.dropThread(run.lane, run.threadId);
    } catch (error) {
      debugLogError('A2A served conversation cleanup', error);
    }
  }

  private runConfig(run: ServedRun) {
    return { configurable: { thread_id: run.threadId } };
  }

  /** The lane for `principal`, opening one (and closing an idle one past the cap) when needed. */
  private async laneFor(principal: string): Promise<Lane> {
    const existing = this.lanes.get(principal);
    if (existing) {
      this.lanes.delete(principal);
      this.lanes.set(principal, existing);
      return existing;
    }
    if (this.lanes.size >= this.maxPrincipals) {
      const idle = [...this.lanes.values()].find((lane) => lane.active === 0);
      if (!idle) {
        throw new Error(
          `This server is busy: ${this.maxPrincipals} other callers have tasks in progress. ` +
            `Try again when one has finished.`
        );
      }
      await this.closeLane(idle);
    }
    const spare = this.spareRunner;
    this.spareRunner = undefined;
    const runner = spare ? Promise.resolve(spare) : this.createRunner();
    // A runner that failed to build must not leave its lane behind for the next task to wait on.
    runner.catch(() => {
      if (this.lanes.get(principal)?.runner === runner) this.lanes.delete(principal);
    });
    const lane: Lane = {
      principal,
      runner,
      queue: Promise.resolve(),
      threads: new Map(),
      active: 0,
    };
    this.lanes.set(principal, lane);
    return lane;
  }

  private async closeLane(lane: Lane): Promise<void> {
    this.lanes.delete(lane.principal);
    for (const threadId of [...lane.threads.keys()]) await this.dropThread(lane, threadId);
    await lane.runner.then((runner) => runner.cleanup()).catch(() => undefined);
  }

  /** Mark `threadId` most recently used on its lane, dropping the lane's oldest past the cap. */
  private async touchThread(lane: Lane, threadId: string): Promise<void> {
    lane.threads.delete(threadId);
    lane.threads.set(threadId, true);
    while (lane.threads.size > this.maxContexts) {
      const oldest = lane.threads.keys().next().value as string;
      await this.dropThread(lane, oldest);
    }
  }

  private async dropThread(lane: Lane, threadId: string): Promise<void> {
    lane.threads.delete(threadId);
    await this.checkpointer.deleteThread(threadId);
  }

  /** Tell the listener, if any, of one transition. See {@link GthServedExecutorOptions.onTaskEvent}. */
  private report(event: ServedTaskEvent): void {
    if (!this.onTaskEvent) return;
    try {
      this.onTaskEvent(event);
    } catch (error) {
      debugLogError('A2A served task event listener', error);
    }
  }

  /** Report a run's one terminal transition; a second (a cancel racing a completion) is dropped. */
  private reportEnd(run: ServedRun, event: ServedTaskEvent): void {
    if (run.reported) return;
    run.reported = true;
    this.report(event);
  }

  private status(run: ServedRun, state: TaskState, message?: Message): void {
    run.bus.publish(
      AgentEvent.statusUpdate({
        taskId: run.taskId,
        contextId: run.contextId,
        status: { state, message, timestamp: new Date().toISOString() },
        metadata: undefined,
      })
    );
  }

  /**
   * One chunk of the answer artifact. A streaming client sees each text delta as it arrives
   * (`append`); the final chunk replaces them all with the finished answer.
   */
  private publishAnswer(run: ServedRun, text: string, append: boolean, lastChunk: boolean): void {
    run.bus.publish(
      AgentEvent.artifactUpdate({
        taskId: run.taskId,
        contextId: run.contextId,
        artifact: {
          artifactId: `${run.taskId}-answer`,
          name: 'answer',
          description: '',
          parts: [textPart(text)],
          metadata: undefined,
          extensions: [],
        },
        append,
        lastChunk,
        metadata: undefined,
      })
    );
  }

  private agentMessage(run: ServedRun, parts: Part[]): Message {
    return {
      messageId: `${run.taskId}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      contextId: run.contextId,
      taskId: run.taskId,
      role: Role.ROLE_AGENT,
      parts,
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
  }
}
