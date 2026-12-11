/**
 * GS2-125 — the A2A executor behind `gth api a2a`: it runs a network caller's message through the
 * served agent and reports the result as an A2A task.
 *
 * ## Why not the GS2-25 subagent executor
 *
 * `GthSubagentExecutor` serves a parent session in the same process. It reads a
 * `gthSubagentDispatch` data part naming a child profile, builds a fresh child per task with the
 * parent's command and runs the parent's tool instances. A network caller sends no dispatch part,
 * and there is no parent: the served agent is the top-level agent, built once from the serving
 * config. What the two share is the part handling, which lives in `parts.ts`.
 *
 * ## Contexts and threads
 *
 * An A2A conversation is a `contextId` **as one caller uses it**, so each (principal, contextId)
 * pair maps to one checkpoint thread of the agent's saver (see {@link servedThreadId}), and a
 * second message from the same caller in the same context continues it. The `contextId` is chosen
 * by the caller, so keying on it alone would let two callers who both pick `"default"` read each
 * other's history; the principal is the authenticated caller's id (`anonymous` without auth).
 *
 * At most {@link DEFAULT_MAX_CONTEXTS} conversations are kept; past that, the least recently used
 * one is dropped and its thread deleted, so a long-running server does not hold every conversation
 * it was ever sent. The SDK's `InMemoryTaskStore` that sits beside this executor keeps task records
 * without a bound; that is the SDK's store and is left as it is for now.
 *
 * ## One run at a time
 *
 * The served agent is one `GthLangChainAgent`, and runs go through it one after another, in the
 * order they arrive. A task cancelled while it waits never starts.
 *
 * **Open, for GS2-125's thread-mapping work in Task 3 (and GS2-127's per-principal limits):** the
 * eviction cap and the queue are shared by every caller. One caller opening many contexts evicts
 * everyone's oldest conversations, and one long task delays every caller's next one. Neither is
 * per principal yet.
 *
 * ## A call that needs approval (Task 2: fail closed)
 *
 * The agent is built with the full interrupt set (see `GthAgentInitOptions.answersApprovals`), so
 * a call that any approval rung could gate suspends the run instead of executing. Until GS2-125's
 * approval modes exist, every such suspension ends the task `FAILED`, naming the calls. That refuses
 * some calls the configured rung would have allowed: the interrupt set covers every rung, and
 * nothing here decides on the rung yet. It fails closed, never open, and never leaves a call hanging.
 * The context's thread is deleted with it, because a thread parked at an interrupt holds a tool call
 * with no result, and a provider rejects the next message sent on it.
 *
 * ## Subagents
 *
 * A `gth_subagent` child runs inside a task, and its gated call fails that task like the parent's
 * own. The child is then parked with nobody to answer it, still holding the subagent slot. The CLI
 * runner frees both at each turn boundary; here every task end is one: after a task ends COMPLETED,
 * FAILED or CANCELED, or the run throws, and before the next task starts, `onTaskEnd` cancels any
 * child not yet finished and frees the slot. Without it, every later dispatch on the server would be
 * refused as "still running".
 *
 * **Open, for Task 3's thread-mapping work:** there is one subagent slot per server, shared by every
 * principal, as there is one served agent. Runs are serialised, so callers never contend for it
 * mid-task, but it is not per caller.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { TaskState, type Task } from '@a2a-js/sdk';
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { GthAbstractAgent } from '@gaunt-sloth/core/core/GthAbstractAgent.js';
import { debugLogError } from '@gaunt-sloth/core/utils/debugUtils.js';
import { getNewRunnableConfig } from '@gaunt-sloth/core/utils/llmUtils.js';
import { messageText, readText, textPart } from '#src/modules/a2a/parts.js';

/** How many conversations the served executor keeps before dropping the least recently used. */
export const DEFAULT_MAX_CONTEXTS = 100;

/**
 * The checkpoint thread one caller's A2A context runs on. Both parts are URI-encoded, so no
 * choice of either can produce another pair's thread id.
 */
export const servedThreadId = (principal: string, contextId: string): string =>
  `a2a:${encodeURIComponent(principal)}:${encodeURIComponent(contextId)}`;

/** The principal id the SDK's call context carries: the `UserBuilder` sets it from the caller. */
const principalOf = (ctx: RequestContext): string => ctx.context?.user?.userName || 'anonymous';

/** What the served executor needs: the built agent and the saver it was built with. */
export interface GthServedExecutorOptions {
  agent: GthAbstractAgent;
  checkpointer: BaseCheckpointSaver;
  /** The config's `recursionLimit`, for each run's runnable config. */
  recursionLimit?: number;
  /** See {@link DEFAULT_MAX_CONTEXTS}. */
  maxContexts?: number;
  /**
   * Called after every task, however it ended, before the next task starts: the resolvers'
   * `onTurnBoundary`, which ends any `gth_subagent` child still parked or running and frees the
   * subagent slot. See "Subagents" in the module docs.
   */
  onTaskEnd?: () => Promise<void>;
}

/** Consume a stream to its end, discarding what it yields. */
async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  const iterator = stream[Symbol.asyncIterator]();
  while (!(await iterator.next()).done);
}

interface QueuedRun {
  readonly controller: AbortController;
  cancelled: boolean;
}

/** Runs network callers' tasks on the served agent. See the module docs. */
export class GthServedExecutor implements AgentExecutor {
  private readonly agent: GthAbstractAgent;
  private readonly checkpointer: BaseCheckpointSaver;
  private readonly recursionLimit: number | undefined;
  private readonly maxContexts: number;
  private readonly onTaskEnd: (() => Promise<void>) | undefined;
  /** Conversation threads in least-recently-used order (a `Map` keeps insertion order). */
  private readonly threads = new Map<string, true>();
  private readonly runs = new Map<string, QueuedRun>();
  private queue: Promise<void> = Promise.resolve();

  constructor(options: GthServedExecutorOptions) {
    this.agent = options.agent;
    this.checkpointer = options.checkpointer;
    this.recursionLimit = options.recursionLimit;
    this.maxContexts = options.maxContexts ?? DEFAULT_MAX_CONTEXTS;
    this.onTaskEnd = options.onTaskEnd;
  }

  /** Run `onTaskEnd`. Fail-soft: a cleanup that throws must not change how the task ended. */
  private async endTask(): Promise<void> {
    try {
      await this.onTaskEnd?.();
    } catch (error) {
      debugLogError('A2A served task end', error);
    }
  }

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const { taskId, contextId } = ctx;
    if (ctx.task) {
      // Every task this executor runs ends COMPLETED, FAILED or CANCELED, so a follow-up on an
      // existing task has nothing to continue. A new message in the same context continues the
      // conversation instead.
      throw new Error(
        `Task ${taskId} has finished; send a new message in context ${contextId} to continue.`
      );
    }
    const task: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [ctx.userMessage],
      metadata: undefined,
    };
    bus.publish(AgentEvent.task(task));

    const run: QueuedRun = { controller: new AbortController(), cancelled: false };
    this.runs.set(taskId, run);
    const turn = this.queue.then(async () => {
      try {
        await this.runTask(ctx, bus, run);
      } finally {
        await this.endTask();
      }
    });
    // The queue only orders runs; one run's failure must not stop the next.
    this.queue = turn.catch(() => undefined);
    try {
      await turn;
    } finally {
      this.runs.delete(taskId);
    }
  };

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
    const run = this.runs.get(taskId);
    if (run) {
      run.cancelled = true;
      run.controller.abort();
    }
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

  private async runTask(ctx: RequestContext, bus: ExecutionEventBus, run: QueuedRun) {
    const { taskId, contextId } = ctx;
    // Cancelled while it waited: `cancelTask` has already published CANCELED.
    if (run.cancelled) return;
    const status = (state: TaskState) =>
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state, message: undefined, timestamp: new Date().toISOString() },
          metadata: undefined,
        })
      );

    const threadId = servedThreadId(principalOf(ctx), contextId);
    await this.touchThread(threadId);
    const runConfig = {
      ...getNewRunnableConfig(this.recursionLimit),
      configurable: { thread_id: threadId },
    };
    status(TaskState.TASK_STATE_WORKING);
    const stream = this.agent.streamWithEvents(
      [new HumanMessage(readText(ctx.userMessage))],
      runConfig,
      run.controller.signal
    );
    // Task 2 reports the final answer only; streaming the run's events is a later task.
    await drain(stream);
    // `streamWithEvents` swallows `AbortError` and returns normally, so the flag is the only
    // record of a cancel, and `cancelTask` has published CANCELED already.
    if (run.cancelled) return;

    const pending = await this.agent.getPendingToolInterrupts(runConfig);
    if (pending.length > 0) {
      await this.dropThread(threadId);
      const calls = pending
        .map((p) => (p.origin ? `${p.name} (from subagent ${p.origin.name})` : p.name))
        .join(', ');
      // The SDK turns the throw into FAILED, carrying the message.
      throw new Error(
        `The agent asked to run ${calls}, which needs approval, and this server does not grant ` +
          `approvals yet. Nothing was run. The conversation in this context was reset.`
      );
    }

    const messages = await this.agent.getConversationMessages(runConfig);
    const last = [...messages].reverse().find((m) => AIMessage.isInstance(m));
    bus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: {
          artifactId: `${taskId}-answer`,
          name: 'answer',
          description: '',
          parts: [textPart(last ? messageText(last) : '')],
          metadata: undefined,
          extensions: [],
        },
        append: false,
        lastChunk: true,
        metadata: undefined,
      })
    );
    status(TaskState.TASK_STATE_COMPLETED);
  }

  /** Mark `threadId` most recently used, dropping the oldest conversation past the cap. */
  private async touchThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
    this.threads.set(threadId, true);
    while (this.threads.size > this.maxContexts) {
      const oldest = this.threads.keys().next().value as string;
      await this.dropThread(oldest);
    }
  }

  private async dropThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
    await this.checkpointer.deleteThread(threadId);
  }
}
