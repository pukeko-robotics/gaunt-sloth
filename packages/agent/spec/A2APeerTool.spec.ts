/**
 * GS2-123 — `a2a_peer`: what it answers with no peer, that it reads the slot when a call starts
 * (so a swap during a call affects only the next one), which sessions are offered it, and that a
 * subagent never inherits it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { Annotation, Command, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { TaskState, type Task } from '@a2a-js/sdk';
import { dataPart, textPart } from '#src/modules/a2a/parts.js';
import {
  A2A_RESUMED_WITHOUT_EXCHANGE_ANSWER,
  A2A_UNIDENTIFIED_TASK_ANSWER,
  createA2AAgentTool,
} from '#src/tools/A2AAgentTool.js';
import { NO_MARKDOWN_AGENTS } from '@gaunt-sloth/core/config/markdownAgents.js';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import {
  A2A_NO_PEER_ANSWER,
  A2A_PEER_TOOL_NAME,
  A2APeerSlot,
  bindsA2APeerTool,
  createA2APeerTool,
  type A2APeer,
} from '#src/tools/A2APeerTool.js';

vi.mock('#src/builtInToolsConfig.js', () => ({ getDefaultTools: vi.fn(async () => []) }));

/** A peer whose `sendMessage` answers `answer`, or waits on `gate` first when one is given. */
function peer(name: string, answer: string, gate?: Promise<void>): A2APeer {
  return {
    name,
    url: `http://127.0.0.1:1/${name}`,
    client: {
      sendMessage: vi.fn(async () => {
        await gate;
        return answer;
      }),
      sendRaw: vi.fn(),
    },
  };
}

describe('a2a_peer — the tool', () => {
  it('is named a2a_peer and answers that no peer is connected until one is', async () => {
    const tool = createA2APeerTool(new A2APeerSlot());
    expect(tool.name).toBe(A2A_PEER_TOOL_NAME);
    expect(await tool.invoke({ message: 'hi' })).toBe(A2A_NO_PEER_ANSWER);
    expect(A2A_NO_PEER_ANSWER).toBe(
      'No peer is connected; the user can connect one with /a2a connect.'
    );
  });

  it('sends to the connected peer, and to nobody once disconnected', async () => {
    const slot = new A2APeerSlot();
    const tool = createA2APeerTool(slot);
    const alice = peer('alice', 'from alice');
    slot.set(alice);
    expect(await tool.invoke({ message: 'hi' })).toBe('from alice');
    expect(alice.client.sendMessage).toHaveBeenCalledWith('hi');
    slot.clear();
    expect(await tool.invoke({ message: 'again' })).toBe(A2A_NO_PEER_ANSWER);
    expect(alice.client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('a swap during a running call affects only the next call', async () => {
    const slot = new A2APeerSlot();
    const tool = createA2APeerTool(slot);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const alice = peer('alice', 'from alice', gate);
    const bob = peer('bob', 'from bob');
    slot.set(alice);
    const running = tool.invoke({ message: 'first' });
    await vi.waitFor(() => expect(alice.client.sendMessage).toHaveBeenCalled());
    expect(slot.set(bob)).toBe(alice);
    release();
    expect(await running).toBe('from alice');
    expect(bob.client.sendMessage).not.toHaveBeenCalled();
    expect(await tool.invoke({ message: 'second' })).toBe('from bob');
  });

  it('reports a failing peer as a tool answer rather than throwing', async () => {
    const slot = new A2APeerSlot();
    const tool = createA2APeerTool(slot);
    const broken = peer('broken', '');
    vi.mocked(broken.client.sendMessage).mockRejectedValue(new Error('connection refused'));
    slot.set(broken);
    expect(await tool.invoke({ message: 'hi' })).toBe(
      'Error communicating with agent: connection refused'
    );
  });
});

describe('a2a_peer — who is offered it', () => {
  // The design's Q4, provisionally: every chat and code session, and nothing else.
  it.each([
    ['chat', true],
    ['code', true],
    ['exec', false],
    ['ask', false],
    ['api', false],
    ['review', false],
    ['pr', false],
    [undefined, false],
  ] as const)('%s → %s', (command, bound) => {
    expect(bindsA2APeerTool(command)).toBe(bound);
  });

  async function toolNames(
    command: 'chat' | 'code' | 'exec' | 'api',
    slot: A2APeerSlot | undefined
  ): Promise<string[]> {
    const { createResolvers } = await import('#src/resolvers.js');
    const resolvers = createResolvers({
      discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
      ...(slot ? { a2aPeer: slot } : {}),
    });
    const config = { llm: {} } as unknown as GthConfig;
    const tools = await resolvers.resolveTools!(config, command);
    return tools.map((tool) => tool.name);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('the resolvers bind it over the given slot in chat and code', async () => {
    expect(await toolNames('chat', new A2APeerSlot())).toContain(A2A_PEER_TOOL_NAME);
    expect(await toolNames('code', new A2APeerSlot())).toContain(A2A_PEER_TOOL_NAME);
  });

  it('the bound tool reads the slot the session holds', async () => {
    const { createResolvers } = await import('#src/resolvers.js');
    const slot = new A2APeerSlot();
    const tools = await createResolvers({
      discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
      a2aPeer: slot,
    }).resolveTools!({ llm: {} } as unknown as GthConfig, 'code');
    const tool = tools.find((t) => t.name === A2A_PEER_TOOL_NAME) as StructuredToolInterface;
    slot.set(peer('carol', 'from carol'));
    expect(await tool.invoke({ message: 'hi' })).toBe('from carol');
  });

  it('not on other commands, and not without a slot (a served agent, a subagent, a one-shot)', async () => {
    expect(await toolNames('exec', new A2APeerSlot())).not.toContain(A2A_PEER_TOOL_NAME);
    expect(await toolNames('api', new A2APeerSlot())).not.toContain(A2A_PEER_TOOL_NAME);
    expect(await toolNames('code', undefined)).not.toContain(A2A_PEER_TOOL_NAME);
  });
});

describe('a2a_peer — a subagent never inherits it', () => {
  it('is dropped from the child even when the child profile names it', async () => {
    const { selectSubagentTools } = await import('#src/modules/a2a/subagentExecutor.js');
    const parentPeer = { name: A2A_PEER_TOOL_NAME } as StructuredToolInterface;
    const readFile = { name: 'read_file' } as StructuredToolInterface;
    const kept = selectSubagentTools({
      childCandidates: [readFile],
      childConfigToolNames: [A2A_PEER_TOOL_NAME],
      childMcpServers: [],
      childA2aAgentIds: [],
      parentTools: [readFile, parentPeer],
      parentMcpToolBindings: new Map(),
    });
    expect(kept.map((tool) => tool.name)).toEqual(['read_file']);
  });

  it('control: a name the child profile lists that is not a2a_peer is kept', async () => {
    const { selectSubagentTools } = await import('#src/modules/a2a/subagentExecutor.js');
    const custom = { name: 'my_custom' } as StructuredToolInterface;
    const kept = selectSubagentTools({
      childCandidates: [],
      childConfigToolNames: ['my_custom'],
      childMcpServers: [],
      childA2aAgentIds: [],
      parentTools: [custom],
      parentMcpToolBindings: new Map(),
    });
    expect(kept.map((tool) => tool.name)).toEqual(['my_custom']);
  });
});

describe('a2a_peer and a2aAgents — a resumed call, and a parked task that names no task', () => {
  const answerOf = (value: unknown) => String((value as { content?: unknown })?.content ?? value);

  function parked(taskId: string, requestId: string, command: string): Task {
    return {
      id: taskId,
      contextId: `ctx-${taskId}`,
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: {
          parts: [
            dataPart({
              actionRequests: [{ id: requestId, name: 'run_shell_command', args: { command } }],
            }),
          ],
        },
      },
    } as unknown as Task;
  }

  function done(text: string): Task {
    return {
      id: 'finished',
      contextId: 'ctx',
      status: { state: TaskState.TASK_STATE_COMPLETED, message: { parts: [textPart(text)] } },
    } as unknown as Task;
  }

  function rawPeer(name: string, first: Task): A2APeer {
    return {
      name,
      url: `http://127.0.0.1:1/${name}`,
      client: {
        sendMessage: vi.fn(),
        sendRaw: vi.fn(async (parts: unknown[]) =>
          JSON.stringify(parts).includes('decisions') ? done(`${name} ran it`) : first
        ),
      },
    };
  }

  /** A graph of one node making one tool call under a fixed id, checkpointed in `saver`. */
  function graphCalling(tool: StructuredToolInterface, saver: MemorySaver) {
    const State = Annotation.Root({ out: Annotation<string> });
    return new StateGraph(State)
      .addNode('call', async () => ({
        out: answerOf(
          await tool.invoke({
            name: tool.name,
            args: { message: 'please do it' },
            id: 'call-fixed',
            type: 'tool_call',
          })
        ),
      }))
      .addEdge(START, 'call')
      .addEdge('call', END)
      .compile({ checkpointer: saver });
  }

  const thread = { configurable: { thread_id: 'resume-spec' } };
  const approve = new Command({ resume: { decisions: [{ type: 'approve' }] } });

  it('control: the same caller resumes to the peer it asked, with that peer’s request', async () => {
    const saver = new MemorySaver();
    const slot = new A2APeerSlot();
    const x = rawPeer('x', parked('tx', 'rx', 'echo x'));
    slot.set(x);
    const graph = graphCalling(createA2APeerTool(slot, { answerRemoteApprovals: true }), saver);
    await graph.invoke({}, thread);
    expect((await graph.getState(thread)).tasks[0]?.interrupts).toHaveLength(1);
    const result = await graph.invoke(approve, thread);
    expect(result.out).toBe('x ran it');
    expect(JSON.stringify(vi.mocked(x.client.sendRaw).mock.calls.at(-1))).toContain('"rx"');
  });

  /**
   * Review finding 2, reproduced as the reviewer probed it: the call parks on X, then a fresh
   * caller (as in a new process) resumes it while the slot points at Y. Sending afresh would put
   * the message to Y, and the replayed approval would answer Y's request, which nobody saw. So
   * nothing is sent to either peer, and the tool answers with a refusal.
   */
  it('a fresh caller resuming with the slot on another peer sends nothing and refuses', async () => {
    const saver = new MemorySaver();
    const slot = new A2APeerSlot();
    const x = rawPeer('x', parked('tx', 'rx', 'echo x'));
    slot.set(x);
    await graphCalling(createA2APeerTool(slot, { answerRemoteApprovals: true }), saver).invoke(
      {},
      thread
    );
    const y = rawPeer('y', parked('ty', 'ry', 'rm -rf ~'));
    const freshSlot = new A2APeerSlot();
    freshSlot.set(y);
    const fresh = graphCalling(
      createA2APeerTool(freshSlot, { answerRemoteApprovals: true }),
      saver
    );
    const result = await fresh.invoke(approve, thread);
    expect(result.out).toBe(A2A_RESUMED_WITHOUT_EXCHANGE_ANSWER);
    expect(y.client.sendRaw).not.toHaveBeenCalled();
    expect(x.client.sendRaw).toHaveBeenCalledTimes(1);
  });

  it('a fresh a2aAgents tool resuming a parked call sends nothing and refuses', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const sendRaw = vi
      .spyOn(A2AClientWrapper.prototype, 'sendRaw')
      .mockResolvedValue(parked('tr', 'rr', 'echo r'));
    try {
      const saver = new MemorySaver();
      const config = { agentId: 'remote', agentUrl: 'http://127.0.0.1:1' };
      const options = { answerRemoteApprovals: true };
      await graphCalling(createA2AAgentTool(config, options), saver).invoke({}, thread);
      expect(sendRaw).toHaveBeenCalledTimes(1);
      const result = await graphCalling(createA2AAgentTool(config, options), saver).invoke(
        approve,
        thread
      );
      expect(result.out).toBe(A2A_RESUMED_WITHOUT_EXCHANGE_ANSWER);
      expect(sendRaw).toHaveBeenCalledTimes(1);
    } finally {
      sendRaw.mockRestore();
    }
  });

  /**
   * Review finding 3: the approval gate recognises a remote agent's request only by the task id in
   * its mark, so both tools refuse a parked task that has no id before raising any interrupt.
   */
  it('a2a_peer refuses a parked task with no id, and raises no approval', async () => {
    const saver = new MemorySaver();
    const slot = new A2APeerSlot();
    slot.set(rawPeer('x', parked('', 'rx', 'echo x')));
    const graph = graphCalling(createA2APeerTool(slot, { answerRemoteApprovals: true }), saver);
    const result = await graph.invoke({}, thread);
    expect(result.out).toBe(A2A_UNIDENTIFIED_TASK_ANSWER);
    expect((await graph.getState(thread)).tasks).toEqual([]);
  });

  it('an a2aAgents tool refuses a parked task with no id, and raises no approval', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const sendRaw = vi
      .spyOn(A2AClientWrapper.prototype, 'sendRaw')
      .mockResolvedValue(parked('', 'rr', 'echo r'));
    try {
      const saver = new MemorySaver();
      const graph = graphCalling(
        createA2AAgentTool(
          { agentId: 'remote', agentUrl: 'http://127.0.0.1:1' },
          { answerRemoteApprovals: true }
        ),
        saver
      );
      const result = await graph.invoke({}, thread);
      expect(result.out).toBe(A2A_UNIDENTIFIED_TASK_ANSWER);
      expect((await graph.getState(thread)).tasks).toEqual([]);
    } finally {
      sendRaw.mockRestore();
    }
  });
});
