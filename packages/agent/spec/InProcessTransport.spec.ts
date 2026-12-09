/**
 * GS2-76 — the in-process A2A transport, driven against the SDK's real `DefaultRequestHandler`,
 * `InMemoryTaskStore` and event bus, with no network, no HTTP and no port.
 *
 * The only stand-in is {@link StubAgentExecutor}: a STUB `AgentExecutor` that replies by script.
 * The real executor (an isolated nested agent run) is GS2-25's, so a stub is the right boundary
 * here. Everything between the stub and the caller is production code.
 *
 * Every cell that could hang on a regression carries a short timeout, so a hang reads as red.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Role,
  TaskState,
  type AgentCard,
  type Message,
  type SendMessageRequest,
  type StreamResponse,
  type Task,
} from '@a2a-js/sdk';
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import { PushNotificationNotSupportedError, UnsupportedOperationError } from '@a2a-js/sdk/errors';

const HANG_GUARD_MS = 2_000;

const textPart = (value: string) => ({
  content: { $case: 'text' as const, value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

const agentMessage = (text: string, taskId = '', contextId = ''): Message => ({
  messageId: `agent-${text}`,
  contextId,
  taskId,
  role: Role.ROLE_AGENT,
  parts: [textPart(text)],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
});

const userRequest = (text: string, returnImmediately = false): SendMessageRequest => ({
  tenant: '',
  message: {
    messageId: `user-${Math.random()}`,
    contextId: '',
    taskId: '',
    role: Role.ROLE_USER,
    parts: [textPart(text)],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  },
  configuration: returnImmediately
    ? {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      }
    : undefined,
  metadata: undefined,
});

/** How the stub answers the next `execute`. */
type Script = 'message' | 'task' | 'throw' | 'block';

/**
 * STUB AgentExecutor — scripted replies, standing in for GS2-25's real nested agent run.
 * - `message`: one Message echoing the user text.
 * - `task`: a Task through WORKING, one artifact, and COMPLETED.
 * - `throw`: rejects from `execute`.
 * - `block`: a WORKING Task that waits until `cancelTask` publishes CANCELED.
 */
class StubAgentExecutor implements AgentExecutor {
  script: Script = 'message';
  /** The last Message object the stub published, and the last user message it received. */
  published?: Message;
  received?: Message;
  private release?: () => void;

  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const text = (ctx.userMessage.parts[0]?.content as { value: string }).value;
    const { taskId, contextId } = ctx;
    const status = (state: TaskState, message?: Message) =>
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: { state, message, timestamp: new Date().toISOString() },
        metadata: undefined,
      });
    const submitted = (): Task => ({
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
      artifacts: [],
      history: [ctx.userMessage],
      metadata: undefined,
    });

    switch (this.script) {
      case 'message':
        this.received = ctx.userMessage;
        this.published = agentMessage(`echo: ${text}`, taskId, contextId);
        bus.publish(AgentEvent.message(this.published));
        return;
      case 'task':
        bus.publish(AgentEvent.task(submitted()));
        bus.publish(status(TaskState.TASK_STATE_WORKING));
        bus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact: {
              artifactId: 'a1',
              name: 'answer',
              description: '',
              parts: [textPart(`artifact: ${text}`)],
              metadata: undefined,
              extensions: [],
            },
            append: false,
            lastChunk: true,
            metadata: undefined,
          })
        );
        bus.publish(
          status(TaskState.TASK_STATE_COMPLETED, agentMessage(`done: ${text}`, taskId, contextId))
        );
        return;
      case 'throw':
        throw new Error('stub executor exploded');
      case 'block':
        bus.publish(AgentEvent.task(submitted()));
        bus.publish(status(TaskState.TASK_STATE_WORKING));
        await new Promise<void>((resolve) => {
          this.release = resolve;
        });
        return;
    }
  };

  /** Let a `block` execution return without a cancel, so an abort cell can clean up after itself. */
  releaseBlocked(): void {
    this.release?.();
  }

  cancelTask = async (taskId: string, bus: ExecutionEventBus): Promise<void> => {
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
    this.release?.();
  };
}

const card = (): AgentCard => ({
  name: 'stub',
  description: 'Stub subagent.',
  supportedInterfaces: [
    {
      url: 'gth-in-process://stub',
      protocolBinding: 'GTH_IN_PROCESS',
      tenant: '',
      protocolVersion: '1.0',
    },
  ],
  provider: undefined,
  version: '1.0.0',
  capabilities: { streaming: true, extensions: [] },
  securitySchemes: {},
  securityRequirements: [],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [],
  signatures: [],
});

const collect = async (stream: AsyncGenerator<StreamResponse>) => {
  const events: StreamResponse[] = [];
  for await (const event of stream) events.push(event);
  return events;
};

describe('GS2-76 — InProcessTransport', () => {
  let executor: StubAgentExecutor;
  let handler: DefaultRequestHandler;

  beforeEach(() => {
    vi.resetAllMocks();
    // The SDK logs a throwing executor with console.error; keep the run output readable.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    executor = new StubAgentExecutor();
    handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), executor);
  });

  const makeTransport = async () => {
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    return new InProcessTransport(handler);
  };

  it('names its in-process binding and the A2A 1.0 protocol version', async () => {
    const transport = await makeTransport();
    expect(transport.protocolName).toBe('GTH_IN_PROCESS');
    expect(transport.protocolVersion).toBe('1.0');
  });

  it(
    'non-streaming: carries a message to the executor and returns its Message reply',
    async () => {
      const transport = await makeTransport();
      const result = (await transport.sendMessage(userRequest('hello'))) as Message;
      expect(result.role).toBe(Role.ROLE_AGENT);
      expect(result.parts[0].content).toEqual({ $case: 'text', value: 'echo: hello' });
    },
    HANG_GUARD_MS
  );

  it(
    'non-streaming: returns a completed Task with its artifact and status message',
    async () => {
      executor.script = 'task';
      const transport = await makeTransport();
      const task = (await transport.sendMessage(userRequest('soup'))) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(task.status?.message?.parts[0].content).toEqual({
        $case: 'text',
        value: 'done: soup',
      });
      expect(task.artifacts.map((a) => a.parts[0].content)).toEqual([
        { $case: 'text', value: 'artifact: soup' },
      ]);
    },
    HANG_GUARD_MS
  );

  it(
    'streaming: events arrive in order, in the v1.0 payload shape, and the stream ends',
    async () => {
      executor.script = 'task';
      const transport = await makeTransport();
      const events = await collect(transport.sendMessageStream(userRequest('soup')));
      expect(events.map((e) => e.payload?.$case)).toEqual([
        'task',
        'statusUpdate',
        'artifactUpdate',
        'statusUpdate',
      ]);
      const states = events
        .filter((e) => e.payload?.$case === 'statusUpdate')
        .map((e) => (e.payload as { value: { status: { state: TaskState } } }).value.status.state);
      expect(states).toEqual([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_COMPLETED]);
    },
    HANG_GUARD_MS
  );

  it(
    'getTask and cancelTask: a running task is found, and cancelling it reaches CANCELED',
    async () => {
      executor.script = 'block';
      const transport = await makeTransport();
      const first = (await transport.sendMessage(userRequest('long job', true))) as Task;
      expect(first.id).toBeTruthy();

      const running = await transport.getTask({ tenant: '', id: first.id });
      // `returnImmediately` hands back the first Task event, so the store may not have seen WORKING
      // yet; either way the task is live and not terminal.
      expect([TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING]).toContain(
        running.status?.state
      );

      const cancelled = await transport.cancelTask({
        tenant: '',
        id: first.id,
        metadata: undefined,
      });
      expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);

      const after = await transport.getTask({ tenant: '', id: first.id });
      expect(after.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    },
    HANG_GUARD_MS
  );

  it(
    'a throwing executor: non-streaming returns a FAILED task carrying the error, never hangs',
    async () => {
      executor.script = 'throw';
      const transport = await makeTransport();
      const task = (await transport.sendMessage(userRequest('boom'))) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(task.status?.message?.parts[0].content).toEqual({
        $case: 'text',
        value: 'Agent execution error: stub executor exploded',
      });
    },
    HANG_GUARD_MS
  );

  it(
    'a throwing executor: the stream yields FAILED and then ends',
    async () => {
      executor.script = 'throw';
      const transport = await makeTransport();
      const events = await collect(transport.sendMessageStream(userRequest('boom')));
      const last = events.at(-1)?.payload;
      expect(last?.$case).toBe('statusUpdate');
      expect((last as { value: { status: { state: TaskState } } }).value.status.state).toBe(
        TaskState.TASK_STATE_FAILED
      );
    },
    HANG_GUARD_MS
  );

  it(
    'a request the handler refuses rejects with the SDK error, and unknown tasks are not found',
    async () => {
      const transport = await makeTransport();
      const malformed = userRequest('x');
      malformed.message!.messageId = '';
      await expect(transport.sendMessage(malformed)).rejects.toThrow(/messageId is required/);
      await expect(transport.getTask({ tenant: '', id: 'no-such-task' })).rejects.toThrow(
        /Task not found/
      );
    },
    HANG_GUARD_MS
  );

  it('stays isolated even over a handler that shares its own objects', async () => {
    // DefaultRequestHandler happens to copy on its own, so it cannot show whether the TRANSPORT
    // isolates. A handler that hands out the very object it keeps, and keeps the very request it
    // was given, can — and an A2ARequestHandler is free to behave that way.
    const kept = agentMessage('kept');
    let received: SendMessageRequest | undefined;
    const sharing = {
      sendMessage: async (params: SendMessageRequest) => {
        received = params;
        return kept;
      },
    } as unknown as DefaultRequestHandler;
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    const transport = new InProcessTransport(sharing);
    const request = userRequest('hello');
    const reply = (await transport.sendMessage(request)) as Message;
    expect(reply).toEqual(kept);
    expect(reply).not.toBe(kept);
    expect(received).toEqual(request);
    expect(received).not.toBe(request);
  });

  // The next two cells pin the END-TO-END property over the SDK's own handler and store, which
  // copy on their own: they stay green with the transport's copies removed. The transport's own
  // copying is pinned by the sharing-handler cell above.
  it('end to end over DefaultRequestHandler, the caller and the executor share no objects', async () => {
    const transport = await makeTransport();
    const request = userRequest('hello');
    const reply = (await transport.sendMessage(request)) as Message;
    expect(reply).toEqual(executor.published);
    expect(reply).not.toBe(executor.published);
    expect(executor.received?.parts).not.toBe(request.message!.parts);
    reply.parts.length = 0;
    expect(executor.published?.parts).toHaveLength(1);
  });

  it('end to end over InMemoryTaskStore, a task read back after the caller mutates its copy is unchanged', async () => {
    executor.script = 'task';
    const transport = await makeTransport();
    const task = (await transport.sendMessage(userRequest('soup'))) as Task;
    task.status!.state = TaskState.TASK_STATE_REJECTED;
    task.artifacts.length = 0;
    const again = await transport.getTask({ tenant: '', id: task.id });
    expect(again.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(again.artifacts).toHaveLength(1);
  });

  it('rejects push-notification configs and the extended card as not supported in-process', async () => {
    const transport = await makeTransport();
    const config = {
      tenant: '',
      id: 'c',
      taskId: 't',
      url: 'https://example.com',
      token: '',
      authentication: undefined,
    };
    const pushCalls = [
      () => transport.createTaskPushNotificationConfig(config),
      () => transport.getTaskPushNotificationConfig({ tenant: '', taskId: 't', id: 'c' }),
      () =>
        transport.listTaskPushNotificationConfig({
          tenant: '',
          taskId: 't',
          pageSize: 1,
          pageToken: '',
        }),
      () => transport.deleteTaskPushNotificationConfig({ tenant: '', taskId: 't', id: 'c' }),
    ];
    for (const call of pushCalls) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PushNotificationNotSupportedError);
      expect((error as Error).message).toContain('not supported in-process');
    }
    const cardError = await transport.getExtendedAgentCard({ tenant: '' }).catch((e: unknown) => e);
    expect(cardError).toBeInstanceOf(UnsupportedOperationError);
    expect((cardError as Error).message).toContain('not supported in-process');
  });

  it('honours an aborted signal before calling the handler', async () => {
    const transport = await makeTransport();
    const sendSpy = vi.spyOn(handler, 'sendMessage');
    const controller = new AbortController();
    controller.abort();
    await expect(
      transport.sendMessage(userRequest('x'), { signal: controller.signal })
    ).rejects.toThrow();
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

/** How long an aborted call may take to settle. Generous for CI, far below the hang guard. */
const ABORT_BOUND_MS = 250;

/** `'pending'` if `promise` has not settled within `ms`, else how it settled. */
const settledWithin = (promise: Promise<unknown>, ms: number): Promise<string> =>
  Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => `rejected ${(error as Error)?.name}`
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);

/**
 * GS2-25 — an abort releases a call that is already waiting, not only one that has not started.
 * Each cell first shows the call really is waiting on the handler (so the release is the abort's
 * doing), then aborts and requires an `AbortError` within {@link ABORT_BOUND_MS}.
 */
describe('GS2-25 — InProcessTransport releases a waiting caller on abort', () => {
  let executor: StubAgentExecutor;
  let handler: DefaultRequestHandler;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    executor = new StubAgentExecutor();
    handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), executor);
  });

  const makeTransport = async () => {
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    return new InProcessTransport(handler);
  };

  it(
    'a pending sendMessage rejects with AbortError when its signal aborts',
    async () => {
      executor.script = 'block';
      const transport = await makeTransport();
      const controller = new AbortController();
      const call = transport.sendMessage(userRequest('long job'), { signal: controller.signal });
      expect(await settledWithin(call, 50)).toBe('pending');
      controller.abort();
      expect(await settledWithin(call, ABORT_BOUND_MS)).toBe('rejected AbortError');
      executor.releaseBlocked();
    },
    HANG_GUARD_MS
  );

  it(
    'a pending stream next() rejects with AbortError when its signal aborts',
    async () => {
      executor.script = 'block';
      const transport = await makeTransport();
      const controller = new AbortController();
      const stream = transport.sendMessageStream(userRequest('long job'), {
        signal: controller.signal,
      });
      expect((await stream.next()).value?.payload?.$case).toBe('task');
      expect((await stream.next()).value?.payload?.$case).toBe('statusUpdate');
      const waiting = stream.next();
      expect(await settledWithin(waiting, 50)).toBe('pending');
      controller.abort();
      expect(await settledWithin(waiting, ABORT_BOUND_MS)).toBe('rejected AbortError');
      executor.releaseBlocked();
    },
    HANG_GUARD_MS
  );

  it(
    'listTasks passes through to the handler and returns isolated copies',
    async () => {
      executor.script = 'task';
      const transport = await makeTransport();
      const first = (await transport.sendMessage(userRequest('one'))) as Task;
      const second = (await transport.sendMessage(userRequest('two'))) as Task;
      const listed = await transport.listTasks({
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_COMPLETED,
        pageToken: '',
        statusTimestampAfter: undefined,
      });
      expect(listed.tasks.map((t) => t.id).sort()).toEqual([first.id, second.id].sort());
      listed.tasks[0].status!.state = TaskState.TASK_STATE_FAILED;
      const again = await transport.getTask({ tenant: '', id: listed.tasks[0].id });
      expect(again.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    },
    HANG_GUARD_MS
  );

  it(
    'resubscribeTask yields the live task, follows it to CANCELED, and is released by an abort',
    async () => {
      executor.script = 'block';
      const transport = await makeTransport();
      const first = (await transport.sendMessage(userRequest('long job', true))) as Task;

      // Follows the task to its end.
      const followed = transport.resubscribeTask({ tenant: '', id: first.id });
      const head = await followed.next();
      expect(head.value?.payload?.$case).toBe('task');
      expect((head.value?.payload as { value: Task }).value.id).toBe(first.id);

      // A second subscriber is released by its own abort while the task is still running.
      const controller = new AbortController();
      const aborted = transport.resubscribeTask(
        { tenant: '', id: first.id },
        { signal: controller.signal }
      );
      expect((await aborted.next()).value?.payload?.$case).toBe('task');
      const waiting = aborted.next();
      expect(await settledWithin(waiting, 50)).toBe('pending');
      controller.abort();
      expect(await settledWithin(waiting, ABORT_BOUND_MS)).toBe('rejected AbortError');

      await transport.cancelTask({ tenant: '', id: first.id, metadata: undefined });
      const rest: StreamResponse[] = [];
      for await (const event of followed) rest.push(event);
      const states = rest
        .filter((e) => e.payload?.$case === 'statusUpdate')
        .map((e) => (e.payload as { value: { status: { state: TaskState } } }).value.status.state);
      expect(states.at(-1)).toBe(TaskState.TASK_STATE_CANCELED);
    },
    HANG_GUARD_MS
  );
});
