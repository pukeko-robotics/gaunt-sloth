/**
 * GS2-125 Task 3 — the served executor's per-caller lanes: one principal's conversations and
 * busy tasks cannot evict or starve another's. Driven directly, with stand-in runners, so the caps
 * can be set small.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, TaskState, type Message } from '@a2a-js/sdk';
import { AIMessage } from '@langchain/core/messages';

beforeEach(() => {
  vi.resetAllMocks();
});

/** A stand-in runner whose every turn waits on `gate` before answering. */
function fakeRunner(gate: () => Promise<void> = async () => undefined) {
  return {
    setToolApprovalCallback: vi.fn(),
    resumeConversation: vi.fn(async () => undefined),
    async *processMessagesWithEvents() {
      await gate();
      yield { type: 'text' as const, delta: 'ok' };
    },
    getAgent: () => ({
      getConversationMessages: async () => [new AIMessage('ok')],
      getPendingToolInterrupts: async () => [],
    }),
    cleanup: vi.fn(async () => undefined),
  };
}

const userMessage = (): Message => ({
  messageId: `m-${Math.random()}`,
  contextId: '',
  taskId: '',
  role: Role.ROLE_USER,
  parts: [
    { content: { $case: 'text', value: 'hi' }, metadata: undefined, filename: '', mediaType: '' },
  ],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
});

let taskSeq = 0;
const ctxFor = (principal: string, contextId: string) =>
  ({
    taskId: `task-${++taskSeq}`,
    contextId,
    userMessage: userMessage(),
    task: undefined,
    context: { user: { isAuthenticated: true, userName: principal } },
  }) as never;

function bus() {
  const states: TaskState[] = [];
  return {
    states,
    publish: vi.fn((event: { kind: string; data: { status?: { state: TaskState } } }) => {
      if (event.kind === 'statusUpdate' && event.data.status) states.push(event.data.status.state);
    }),
  } as unknown as { states: TaskState[] } & Parameters<
    InstanceType<typeof import('#src/modules/a2a/servedExecutor.js').GthServedExecutor>['execute']
  >[1];
}

describe('GS2-125 — served lanes', () => {
  it("evicts only a principal's own oldest conversation past its cap", async () => {
    const { GthServedExecutor, servedThreadId } =
      await import('#src/modules/a2a/servedExecutor.js');
    const checkpointer = { deleteThread: vi.fn(async () => undefined) };
    const executor = new GthServedExecutor({
      createRunner: async () => fakeRunner(),
      checkpointer: checkpointer as never,
      maxContexts: 2,
    });
    await executor.execute(ctxFor('bob', 'b1'), bus());
    for (const context of ['a1', 'a2', 'a3'])
      await executor.execute(ctxFor('alice', context), bus());
    expect(checkpointer.deleteThread.mock.calls).toEqual([[servedThreadId('alice', 'a1')]]);
  });

  it('refuses a new principal when every lane is busy, and then takes an idle one', async () => {
    const { GthServedExecutor } = await import('#src/modules/a2a/servedExecutor.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runners: ReturnType<typeof fakeRunner>[] = [];
    const executor = new GthServedExecutor({
      createRunner: async () => {
        const runner = fakeRunner(() => held);
        runners.push(runner);
        return runner;
      },
      checkpointer: { deleteThread: vi.fn(async () => undefined) } as never,
      maxPrincipals: 2,
    });
    const alice = executor.execute(ctxFor('alice', 'x'), bus());
    const bob = executor.execute(ctxFor('bob', 'x'), bus());
    await vi.waitFor(() => expect(runners).toHaveLength(2));
    await expect(executor.execute(ctxFor('carol', 'x'), bus())).rejects.toThrow(
      'This server is busy'
    );

    release();
    await Promise.all([alice, bob]);
    const carolBus = bus();
    await executor.execute(ctxFor('carol', 'x'), carolBus);
    expect(carolBus.states.at(-1)).toBe(TaskState.TASK_STATE_COMPLETED);
    // The least recently used idle lane (alice's) was closed to make room.
    expect(runners[0].cleanup).toHaveBeenCalledTimes(1);
    expect(runners[1].cleanup).not.toHaveBeenCalled();
  });
});

describe('GS2-125 — a cancelled run is never parked', () => {
  // Over HTTP the run's abort stops the graph before a gated call reaches the callback, so this
  // guard is pinned here, with a runner that asks the callback after the cancel regardless.
  it('the caller callback refuses a call that arrives after the cancel, so the cancel returns', async () => {
    const { GthServedExecutor } = await import('#src/modules/a2a/servedExecutor.js');
    const { CALLER_APPROVALS_EXTENSION_URI } = await import('#src/modules/a2a/callerApprovals.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let callback: ((pending: unknown) => unknown) | null = null;
    const started = vi.fn();
    const replies: unknown[] = [];
    const runner = {
      ...fakeRunner(),
      setToolApprovalCallback: vi.fn((cb: typeof callback) => (callback = cb)),
      async *processMessagesWithEvents() {
        started();
        await held;
        replies.push(await callback!({ name: 'write_file', args: {} }));
        yield { type: 'text' as const, delta: 'ok' };
      },
    };
    const executor = new GthServedExecutor({
      createRunner: async () => runner as never,
      checkpointer: { deleteThread: vi.fn(async () => undefined) } as never,
    });
    const ctx = ctxFor('alice', 'x') as unknown as { userMessage: Message; taskId: string };
    ctx.userMessage.extensions = [CALLER_APPROVALS_EXTENSION_URI];
    const taskBus = bus();
    const running = executor.execute(ctx as never, taskBus);
    await vi.waitFor(() => expect(started).toHaveBeenCalled());

    const cancelBus = bus();
    const cancelling = executor.cancelTask(ctx.taskId, cancelBus);
    release();
    await cancelling;
    await running;
    expect(replies).toEqual([{ type: 'teardown' }]);
    expect(taskBus.states).not.toContain(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(cancelBus.states).toEqual([TaskState.TASK_STATE_CANCELED]);
  }, 5_000);
});

describe('GS2-123 — one terminal task event per task', () => {
  it('a cancel that lands after completion was reported adds no second terminal event', async () => {
    const { GthServedExecutor } = await import('#src/modules/a2a/servedExecutor.js');
    // The run has completed and reported it, and is still letting go of its thread when the
    // cancel arrives: `release` then sees `cancelled` set and would report it too.
    let releaseCleanup!: () => void;
    const cleanupHeld = new Promise<void>((resolve) => (releaseCleanup = resolve));
    const pendingAsked = vi.fn();
    const runner = {
      ...fakeRunner(),
      getAgent: () => ({
        getConversationMessages: async () => [new AIMessage('ok')],
        getPendingToolInterrupts: async () => {
          pendingAsked();
          await cleanupHeld;
          return [];
        },
      }),
    };
    const events: { kind: string }[] = [];
    const executor = new GthServedExecutor({
      createRunner: async () => runner,
      checkpointer: { deleteThread: vi.fn(async () => undefined) } as never,
      onTaskEvent: (event) => events.push(event),
    });
    const ctx = ctxFor('alice', 'x') as unknown as { taskId: string };
    const running = executor.execute(ctx as never, bus());
    await vi.waitFor(() => expect(pendingAsked).toHaveBeenCalled());
    expect(events.map((e) => e.kind)).toEqual(['started', 'completed']);

    const cancelling = executor.cancelTask(ctx.taskId, bus());
    releaseCleanup();
    await Promise.all([running, cancelling]);
    expect(events.map((e) => e.kind)).toEqual(['started', 'completed']);
  });
});
