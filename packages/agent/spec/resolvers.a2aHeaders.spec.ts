import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';
import { NO_MARKDOWN_AGENTS } from '@gaunt-sloth/core/config/markdownAgents.js';

/** GS2-124 — never read the agent files of the HOME the suite runs under. */
const NO_AGENT_FILES = { discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS };

/**
 * GS2-125 — `a2aAgents` entries' `headers` are resolved through the shared secret resolver when
 * the tools are built: the client receives the RESOLVED copy, the config keeps the reference, and
 * an unresolvable header refuses the tool set with an error naming the entry and the reference.
 * The resolver itself runs for real (it is what this wiring exists to call); only the tool factory
 * is stubbed, to see what it was handed.
 */

vi.mock('#src/builtInToolsConfig.js', () => ({
  getDefaultTools: vi.fn(),
}));

const createA2AAgentToolMock = vi.fn();
vi.mock('#src/tools/A2AAgentTool.js', () => ({
  createA2AAgentTool: createA2AAgentToolMock,
}));

const ENV_NAME = 'GS2_125_RESOLVERS_SPEC_PEER_TOKEN';

async function resolveWith(a2aAgents: Record<string, unknown>) {
  const { createResolvers } = await import('#src/resolvers.js');
  const config = { llm: {}, a2aAgents } as unknown as GthConfig;
  const tools = await createResolvers(NO_AGENT_FILES).resolveTools!(config);
  return { config, tools };
}

describe('GS2-125 — resolvers resolve a2aAgents headers', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    const { getDefaultTools } = await import('#src/builtInToolsConfig.js');
    vi.mocked(getDefaultTools).mockResolvedValue([]);
    createA2AAgentToolMock.mockImplementation((cfg: { agentId: string }) => ({
      name: `a2a_agent_${cfg.agentId}`,
    }));
    delete process.env[ENV_NAME];
  });

  it('hands the client the resolved values and leaves the reference in the config', async () => {
    process.env[ENV_NAME] = 'Bearer resolved-value';
    try {
      const { config } = await resolveWith({
        peer: {
          agentId: 'peer',
          agentUrl: 'http://127.0.0.1:1/a2a',
          headers: { Authorization: { fromEnv: ENV_NAME }, 'X-Lit': 'literal' },
        },
      });

      expect(createA2AAgentToolMock).toHaveBeenCalledWith(
        {
          agentId: 'peer',
          agentUrl: 'http://127.0.0.1:1/a2a',
          headers: { Authorization: 'Bearer resolved-value', 'X-Lit': 'literal' },
        },
        { answerRemoteApprovals: true }
      );
      expect(config.a2aAgents?.peer.headers).toEqual({
        Authorization: { fromEnv: ENV_NAME },
        'X-Lit': 'literal',
      });
    } finally {
      delete process.env[ENV_NAME];
    }
  });

  it('passes no headers key for an entry without headers', async () => {
    await resolveWith({ plain: { agentId: 'plain', agentUrl: 'http://127.0.0.1:1/a2a' } });
    expect(createA2AAgentToolMock).toHaveBeenCalledWith(
      { agentId: 'plain', agentUrl: 'http://127.0.0.1:1/a2a' },
      { answerRemoteApprovals: true }
    );
  });

  // Lifting a remote approval into a session that answers none would leave it unanswered.
  it.each([
    ['code', undefined, true],
    ['chat', undefined, true],
    ['api', undefined, false],
    ['api', { answersApprovals: () => true }, true],
  ] as const)(
    'answers remote approvals under %s only when the session answers approvals',
    async (command, session, expected) => {
      const { createResolvers } = await import('#src/resolvers.js');
      const config = {
        llm: {},
        a2aAgents: { plain: { agentId: 'plain', agentUrl: 'http://127.0.0.1:1/a2a' } },
      } as unknown as GthConfig;
      await createResolvers(NO_AGENT_FILES).resolveTools!(config, command, session as never);
      expect(createA2AAgentToolMock).toHaveBeenCalledWith(expect.anything(), {
        answerRemoteApprovals: expected,
      });
    }
  );

  it.each([
    ['agentId', { agentUrl: 'http://127.0.0.1:1/a2a' }, 'a2aAgents.peer: agentId must be set'],
    ['agentUrl', { agentId: 'peer' }, 'a2aAgents.peer: agentUrl must be set'],
    ['both', { headers: { 'X-Lit': 'x' } }, 'a2aAgents.peer: agentId and agentUrl must be set'],
    [
      'an empty agentId',
      { agentId: '', agentUrl: 'http://127.0.0.1:1/a2a' },
      'a2aAgents.peer: agentId must be set',
    ],
    [
      'an empty agentUrl',
      { agentId: 'peer', agentUrl: '' },
      'a2aAgents.peer: agentUrl must be set',
    ],
  ])(
    'a merged entry missing %s refuses the tool set, naming the entry',
    async (_case, entry, message) => {
      await expect(resolveWith({ peer: entry })).rejects.toThrow(message);
      expect(createA2AAgentToolMock).not.toHaveBeenCalled();
    }
  );

  it('an unresolvable header refuses the tool set, naming the entry and the reference', async () => {
    await expect(
      resolveWith({
        peer: {
          agentId: 'peer',
          agentUrl: 'http://127.0.0.1:1/a2a',
          headers: { Authorization: { fromEnv: ENV_NAME } },
        },
      })
    ).rejects.toThrow(
      `a2aAgents.peer.headers.Authorization: fromEnv "${ENV_NAME}" is not set or is empty.`
    );
    expect(createA2AAgentToolMock).not.toHaveBeenCalled();
  });
});
