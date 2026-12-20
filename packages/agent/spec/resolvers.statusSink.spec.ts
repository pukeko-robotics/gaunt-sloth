import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';
import { mcpToolRegisteredName } from '@gaunt-sloth/core/core/approvals/mcpSubjects.js';
import { StatusLevel } from '@gaunt-sloth/core/core/types.js';
import { MCP_SERVER_SEPARATOR } from '@gaunt-sloth/core/constants.js';

/**
 * GS2-123 — `createResolvers({ statusSink })` sends every line the resolvers would print to the
 * sink instead of the console: MCP progress, an OAuth start, an OAuth failure, a server that fails
 * to connect, a configuration the client rejects, and a tool-name collision. The agent
 * `/a2a expose` serves passes its sink here, because it resolves its tools in the same process as
 * the person's interactive session, at any time during it.
 *
 * Every site is driven in one resolution, against the same stubs as the EXT-31 specs, and each run
 * has a control without the sink, so a site that stopped printing altogether would not pass here.
 */

const consoleUtilsMock = {
  display: vi.fn(),
  displayError: vi.fn(),
  displayInfo: vi.fn(),
  displayWarning: vi.fn(),
  displaySuccess: vi.fn(),
  displayDebug: vi.fn(),
};
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', () => consoleUtilsMock);

vi.mock('#src/builtInToolsConfig.js', () => ({
  getDefaultTools: vi.fn().mockResolvedValue([]),
}));

// prepareMcpTools: report one progress line through the callback it is handed, as the Vertex
// conversion does, then pass the tools through.
vi.mock('#src/utils/mcpUtils.js', () => ({
  prepareMcpTools: vi.fn(
    (callback: (level: unknown, message: string) => void, _config: unknown, raw: unknown[]) => {
      callback('info', 'MCP progress line');
      return raw;
    }
  ),
}));

const createAuthProviderAndAuthenticateMock = vi.fn();
vi.mock('#src/mcp/OAuthClientProviderImpl.js', () => ({
  createAuthProviderAndAuthenticate: createAuthProviderAndAuthenticateMock,
}));

/** How the stub client behaves for one resolution. */
let mode: 'connect-failure' | 'rejected' | 'collision' = 'connect-failure';

class MultiServerMCPClientStub {
  constructor(
    public _config: { mcpServers: Record<string, unknown>; onConnectionError?: unknown }
  ) {
    if (mode === 'rejected') throw new Error('unknown key in mcpServers.local');
  }
  listToolsets = async () => {
    if (mode === 'collision') {
      // Two servers registering one name: the bindings refuse it, and every MCP tool is dropped.
      // The second server's key carries the separator, which is how two names can meet.
      const sep = MCP_SERVER_SEPARATOR;
      return {
        local: [{ name: mcpToolRegisteredName('local', `x${sep}y`) }],
        [`local${sep}x`]: [{ name: mcpToolRegisteredName(`local${sep}x`, 'y') }],
      };
    }
    const cb = this._config.onConnectionError as
      ((_a: { serverName: string; error: unknown }) => void) | undefined;
    cb?.({ serverName: 'flaky', error: new Error('ECONNREFUSED') });
    return { local: [{ name: mcpToolRegisteredName('local', 'tool') }] };
  };
  getClient = async () => ({ getInstructions: () => undefined, getServerCapabilities: () => ({}) });
  close = vi.fn().mockResolvedValue(undefined);
}
vi.mock('@langchain/mcp-adapters', () => ({
  MultiServerMCPClient: MultiServerMCPClientStub,
}));

const servers = {
  local: { url: 'https://local.example/mcp' },
  flaky: { url: 'https://flaky.example/mcp' },
  oauth: { url: 'https://oauth.example/mcp', authProvider: 'OAuth' },
};
const config = { llm: {}, mcpServers: servers } as unknown as GthConfig;

const consoleLines = () =>
  Object.values(consoleUtilsMock).flatMap((fn) => fn.mock.calls.map(([line]) => String(line)));

async function resolveWith(statusSink?: ReturnType<typeof vi.fn>) {
  const { createResolvers } = await import('#src/resolvers.js');
  const resolvers = createResolvers(statusSink ? { statusSink } : {});
  await resolvers.resolveTools!(config, 'api');
}

describe('GS2-123 — createResolvers statusSink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createAuthProviderAndAuthenticateMock.mockRejectedValue(new Error('OAuth refused'));
  });

  it.each(['connect-failure', 'rejected', 'collision'] as const)(
    'sends the %s lines to the sink and nothing to the console',
    async (which) => {
      mode = which;
      const sink = vi.fn();
      await resolveWith(sink);
      expect(consoleLines()).toEqual([]);

      const lines = sink.mock.calls.map(([level, line]) => `${StatusLevel[level]}: ${line}`);
      expect(lines).toContain('INFO: Starting OAuth for https://oauth.example/mcp');
      expect(lines.some((l) => l.startsWith('WARNING: ') && l.includes('"oauth"'))).toBe(true);
      if (which === 'connect-failure') {
        expect(lines).toContain('INFO: MCP progress line');
        expect(lines.some((l) => l.startsWith('WARNING: ') && l.includes('"flaky"'))).toBe(true);
      } else {
        expect(
          lines.some(
            (l) =>
              l.startsWith('WARNING: MCP integration tools could not be fully loaded') &&
              l.includes(which === 'rejected' ? 'unknown key' : 'local')
          )
        ).toBe(true);
      }
    }
  );

  it.each(['connect-failure', 'rejected', 'collision'] as const)(
    'prints the %s lines on the console without a sink (control)',
    async (which) => {
      mode = which;
      await resolveWith();
      const info = consoleUtilsMock.displayInfo.mock.calls.map(([line]) => String(line));
      const warnings = consoleUtilsMock.displayWarning.mock.calls.map(([line]) => String(line));
      expect(info).toContain('Starting OAuth for https://oauth.example/mcp');
      expect(warnings.some((l) => l.includes('"oauth"'))).toBe(true);
      if (which === 'connect-failure') {
        expect(info).toContain('MCP progress line');
        expect(warnings.some((l) => l.includes('"flaky"'))).toBe(true);
      } else {
        expect(
          warnings.some((l) => l.startsWith('MCP integration tools could not be fully loaded'))
        ).toBe(true);
      }
    }
  );
});
