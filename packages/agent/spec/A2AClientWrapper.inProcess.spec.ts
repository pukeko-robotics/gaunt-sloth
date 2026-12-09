/**
 * GS2-76 — `A2AClientWrapper` built from a transport instead of a url: the same client contract an
 * external A2A agent is reached through, carried over the in-process transport to the SDK's real
 * `DefaultRequestHandler`. Nothing is mocked (the url path's spec, `A2AClientWrapper.spec.ts`, mocks
 * the SDK client and is left untouched). The one stand-in is the STUB `AgentExecutor` below; the
 * real executor is GS2-25's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, TaskState, type AgentCard, type Message } from '@a2a-js/sdk';
import { Client } from '@a2a-js/sdk/client';
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';

const textPart = (value: string) => ({
  content: { $case: 'text' as const, value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

/** STUB AgentExecutor: replies to every message with a completed Task whose status echoes it. */
class StubAgentExecutor implements AgentExecutor {
  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const text = (ctx.userMessage.parts[0]?.content as { value: string }).value;
    const { taskId, contextId } = ctx;
    bus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: undefined },
        artifacts: [],
        history: [ctx.userMessage],
        metadata: undefined,
      })
    );
    const reply: Message = {
      messageId: `reply-${taskId}`,
      taskId,
      contextId,
      role: Role.ROLE_AGENT,
      parts: [textPart(`echo: ${text}`)],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, message: reply, timestamp: undefined },
        metadata: undefined,
      })
    );
  };

  cancelTask = async (): Promise<void> => undefined;
}

describe('GS2-76 — A2AClientWrapper over the in-process transport', () => {
  let agentCard: AgentCard;
  let handler: DefaultRequestHandler;

  beforeEach(async () => {
    vi.resetAllMocks();
    const { resolveSubagentAgentCard } = await import('#src/modules/a2a/agentCard.js');
    agentCard = resolveSubagentAgentCard({}, { name: 'echoer', profile: 'p' });
    handler = new DefaultRequestHandler(
      agentCard,
      new InMemoryTaskStore(),
      new StubAgentExecutor()
    );
  });

  it('sendMessage returns the subagent reply text', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    const wrapper = new A2AClientWrapper({
      agentId: 'echoer',
      transport: new InProcessTransport(handler),
      agentCard,
    });
    await expect(wrapper.sendMessage('hello')).resolves.toBe('echo: hello');
  });

  it('sendMessageWithContext threads the contextId into a follow-up turn', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    const wrapper = new A2AClientWrapper({
      agentId: 'echoer',
      transport: new InProcessTransport(handler),
      agentCard,
    });
    const first = await wrapper.sendMessageWithContext('one');
    expect(first.text).toBe('echo: one');
    expect(first.contextId).toBeTruthy();
    expect(first.taskId).toBeTruthy();

    const second = await wrapper.sendMessageWithContext('two', { contextId: first.contextId });
    expect(second.text).toBe('echo: two');
    expect(second.contextId).toBe(first.contextId);
  });

  it('the SDK Client streams through the transport when the synthesised card advertises it', async () => {
    const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
    const transport = new InProcessTransport(handler);
    const streamSpy = vi.spyOn(transport, 'sendMessageStream');
    const client = new Client(transport, agentCard);
    const kinds: Array<string | undefined> = [];
    for await (const event of client.sendMessageStream({
      tenant: '',
      message: {
        messageId: 'm1',
        contextId: '',
        taskId: '',
        role: Role.ROLE_USER,
        parts: [textPart('stream me')],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    })) {
      kinds.push(event.payload?.$case);
    }
    // Without streaming on the card the SDK Client silently falls back to one non-streaming send.
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(kinds).toEqual(['task', 'statusUpdate']);
  });
});
