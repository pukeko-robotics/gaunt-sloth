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
