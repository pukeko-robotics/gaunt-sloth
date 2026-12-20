/**
 * GS2-123 — `a2a_peer`: what it answers with no peer, that it reads the slot when a call starts
 * (so a swap during a call affects only the next one), which sessions are offered it, and that a
 * subagent never inherits it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StructuredToolInterface } from '@langchain/core/tools';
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
