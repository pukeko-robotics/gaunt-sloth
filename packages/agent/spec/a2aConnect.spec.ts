/**
 * GS2-123 — `/a2a connect` and `/a2a disconnect`, against a stand-in client: what each target
 * becomes, that only a gth card fills the slot, that every failure leaves the slot as it was, and
 * what `/a2a status` then reports. The real round trip is `a2aConnect.loopback.spec.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCard } from '@a2a-js/sdk';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type { A2AClientConfig } from '#src/modules/a2a/A2AClientWrapper.js';
import { CALLER_APPROVALS_EXTENSION_URI } from '#src/modules/a2a/callerApprovals.js';
import { A2APeerConnection, type A2APeerClient } from '#src/modules/a2aConnect.js';
import { A2AExposeSession } from '#src/modules/a2aExpose.js';
import { A2APeerSlot } from '#src/tools/A2APeerTool.js';

const ENV_NAME = 'GS2_123_CONNECT_SPEC_PEER_TOKEN';

function gthCard(name: string): AgentCard {
  return {
    name,
    capabilities: { extensions: [{ uri: CALLER_APPROVALS_EXTENSION_URI }] },
  } as unknown as AgentCard;
}

function otherCard(name: string): AgentCard {
  return { name, capabilities: { extensions: [] } } as unknown as AgentCard;
}

/** Records every client config, and answers each card fetch with `card()`. */
function harness(
  config: object = {},
  card: () => Promise<AgentCard> = async () => gthCard('Peer')
) {
  const built: A2AClientConfig[] = [];
  const createClient = vi.fn((clientConfig: A2AClientConfig): A2APeerClient => {
    built.push(clientConfig);
    return { agentCard: vi.fn(card), sendMessage: vi.fn(), sendRaw: vi.fn() };
  });
  const connection = new A2APeerConnection({
    config: config as GthConfig,
    createClient,
    timeoutMs: 200,
  });
  return { connection, built, createClient };
}

beforeEach(() => {
  delete process.env[ENV_NAME];
});

describe('/a2a connect — targets', () => {
  it('a port connects to http://127.0.0.1:<port> and names the agent from its card', async () => {
    const { connection, built } = harness({}, async () => gthCard('Reviewer'));
    const notice = await connection.connect({ port: 4100 });
    expect(built).toEqual([{ agentId: 'a2a_peer', agentUrl: 'http://127.0.0.1:4100' }]);
    expect(notice.title).toBe('Connected to Reviewer at http://127.0.0.1:4100');
    expect(notice.tone).toBeUndefined();
    expect(connection.slot.current()).toEqual(
      expect.objectContaining({ name: 'Reviewer', url: 'http://127.0.0.1:4100' })
    );
  });

  it('host:port connects over plain http', async () => {
    const { connection, built } = harness();
    await connection.connect({ host: 'devbox.local', port: 8080 });
    expect(built[0].agentUrl).toBe('http://devbox.local:8080');
    expect(built[0]).not.toHaveProperty('headers');
  });

  it('a name connects through that a2aAgents entry, with its headers resolved and its origins', async () => {
    process.env[ENV_NAME] = 'Bearer resolved';
    const entry = {
      agentId: 'reviewer',
      agentUrl: 'https://agents.example.com/a2a',
      headers: { Authorization: { fromEnv: ENV_NAME } },
      allowedOrigins: ['https://agents.example.com'],
    };
    const { connection, built } = harness({ a2aAgents: { rev: entry } });
    const notice = await connection.connect({ agent: 'rev' });
    expect(built).toEqual([
      {
        agentId: 'reviewer',
        agentUrl: 'https://agents.example.com/a2a',
        headers: { Authorization: 'Bearer resolved' },
        allowedOrigins: ['https://agents.example.com'],
      },
    ]);
    expect(notice.title).toBe('Connected to Peer at https://agents.example.com/a2a');
    // The config keeps the reference; only the client got the value.
    expect(entry.headers).toEqual({ Authorization: { fromEnv: ENV_NAME } });
    expect(JSON.stringify(notice)).not.toContain('Bearer resolved');
  });

  it('an unresolvable header names the reference, never connects, and leaves the slot', async () => {
    const { connection, createClient } = harness({
      a2aAgents: {
        rev: {
          agentId: 'rev',
          agentUrl: 'http://127.0.0.1:1',
          headers: { X: { fromEnv: ENV_NAME } },
        },
      },
    });
    const notice = await connection.connect({ agent: 'rev' });
    expect(notice.tone).toBe('warn');
    expect(notice.title).toBe('Could not connect to http://127.0.0.1:1');
    expect(notice.lines.join(' ')).toContain(ENV_NAME);
    expect(createClient).not.toHaveBeenCalled();
    expect(connection.slot.current()).toBeUndefined();
  });

  it('an unknown name lists the configured entries and leaves the slot', async () => {
    const { connection, createClient } = harness({
      a2aAgents: { alpha: { agentId: 'a', agentUrl: 'http://127.0.0.1:1' } },
    });
    const notice = await connection.connect({ agent: 'beta' });
    expect(notice.title).toBe('No a2aAgents entry has that name');
    expect(notice.lines[0]).toBe('Configured: alpha.');
    expect(createClient).not.toHaveBeenCalled();
  });

  // Review finding 1: a token pasted where a name belongs parses as a name, and the notice reaches
  // the session log, so it lists the keys instead of repeating the name. Fake values.
  it.each([
    ['GitHub-token-shaped', 'ghp' + '_' + 'G'.repeat(36)],
    ['JWT-shaped', 'eyJ' + 'hbGciOiJub25lIn0' + '.' + 'eyJzdWIiOiJ4In0' + '.' + 'S'.repeat(20)],
  ])('an unknown %s name is not repeated, and the keys are listed', async (_kind, secret) => {
    const { connection, createClient } = harness({
      a2aAgents: { alpha: { agentId: 'a', agentUrl: 'http://127.0.0.1:1' } },
    });
    const notice = await connection.connect({ agent: secret });
    expect(JSON.stringify(notice)).not.toContain(secret.slice(-16));
    expect(notice.lines[0]).toBe('Configured: alpha.');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('a name inherited from Object.prototype is not an entry', async () => {
    const { connection, createClient } = harness({ a2aAgents: {} });
    const notice = await connection.connect({ agent: 'constructor' });
    expect(notice.title).toBe('No a2aAgents entry has that name');
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe('/a2a connect — what leaves the slot as it was', () => {
  async function connectedTo(name: string) {
    let card = gthCard(name);
    const h = harness({}, async () => card);
    await h.connection.connect({ port: 4100 });
    return { ...h, setCard: (next: () => AgentCard) => (card = next()) };
  }

  it('a card that is not a gth session’s is refused by name', async () => {
    const { connection } = await connectedTo('First');
    const before = connection.slot.current();
    const other = harness({}, async () => otherCard('ADK Helper'));
    // Same slot, second connection object: the refusal must not touch it.
    const second = new A2APeerConnection({
      config: {} as GthConfig,
      slot: connection.slot,
      createClient: other.createClient,
    });
    const notice = await second.connect({ port: 4200 });
    expect(notice.title).toBe('ADK Helper at http://127.0.0.1:4200 is not a Gaunt Sloth session');
    expect(notice.tone).toBe('warn');
    expect(connection.slot.current()).toBe(before);
  });

  it('an unreachable peer is reported with its cause, and the slot is unchanged', async () => {
    const { connection } = await connectedTo('First');
    const before = connection.slot.current();
    const refused = new Error('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    const failing = new A2APeerConnection({
      config: {} as GthConfig,
      slot: connection.slot,
      createClient: () => ({
        agentCard: vi.fn(async () => {
          throw refused;
        }),
        sendMessage: vi.fn(),
        sendRaw: vi.fn(),
      }),
    });
    const notice = await failing.connect({ port: 4300 });
    expect(notice.title).toBe('Could not connect to http://127.0.0.1:4300');
    expect(notice.lines).toEqual([
      'fetch failed: connect ECONNREFUSED',
      'The connected peer, if any, is unchanged.',
    ]);
    expect(connection.slot.current()).toBe(before);
  });

  it('a client that cannot even be built is reported, and the slot is unchanged', async () => {
    const connection = new A2APeerConnection({
      config: {} as GthConfig,
      createClient: () => {
        throw new Error('the agentUrl origin is not in allowedOrigins');
      },
    });
    const notice = await connection.connect({ port: 4300 });
    expect(notice.lines[0]).toBe('the agentUrl origin is not in allowedOrigins');
    expect(connection.slot.current()).toBeUndefined();
  });

  it('a peer that never answers times out', async () => {
    const { connection } = harness({}, () => new Promise<AgentCard>(() => {}));
    const notice = await connection.connect({ port: 4400 });
    expect(notice.lines[0]).toBe(
      'http://127.0.0.1:4400 did not answer with an agent card within 0.2 s.'
    );
    expect(connection.slot.current()).toBeUndefined();
  });

  it('a connect overtaken by a disconnect does not fill the slot', async () => {
    let answer!: (card: AgentCard) => void;
    const { connection } = harness(
      {},
      () => new Promise<AgentCard>((resolve) => (answer = resolve))
    );
    const pending = connection.connect({ port: 4500 });
    await vi.waitFor(() => expect(answer).toBeDefined());
    connection.disconnect();
    answer(gthCard('Late'));
    expect((await pending).title).toBe('Did not connect to http://127.0.0.1:4500');
    expect(connection.slot.current()).toBeUndefined();
  });

  it('a card name is neutralised to one line and clipped', async () => {
    const { connection } = harness({}, async () =>
      gthCard(`Evil\n\u001b[2Jname${'x'.repeat(100)}`)
    );
    const notice = await connection.connect({ port: 4600 });
    const name = connection.slot.current()!.name;
    expect(name).not.toMatch(/[\n\u001b]/);
    expect(name.length).toBeLessThanOrEqual(60);
    expect(notice.title).toBe(`Connected to ${name} at http://127.0.0.1:4600`);
  });

  it('a card with no name is named after its host', async () => {
    const { connection } = harness({}, async () => gthCard(''));
    await connection.connect({ port: 4700 });
    expect(connection.slot.current()!.name).toBe('127.0.0.1:4700');
  });
});

describe('/a2a connect — replacing, disconnecting and status', () => {
  it('a second connect replaces the first and says so', async () => {
    let name = 'First';
    const { connection } = harness({}, async () => gthCard(name));
    await connection.connect({ port: 4100 });
    name = 'Second';
    const notice = await connection.connect({ port: 4200 });
    expect(notice.title).toBe('Connected to Second at http://127.0.0.1:4200');
    expect(notice.lines[0]).toBe('Replaced First at http://127.0.0.1:4100.');
  });

  it('disconnect clears the slot, and a second disconnect has nothing to do', async () => {
    const { connection } = harness({}, async () => gthCard('Peer'));
    await connection.connect({ port: 4100 });
    expect(connection.disconnect().title).toBe('Disconnected from Peer at http://127.0.0.1:4100');
    expect(connection.slot.current()).toBeUndefined();
    expect(connection.disconnect().title).toBe('No peer connected');
  });

  it('status reports the connected peer, and that none is connected', async () => {
    const { connection } = harness({}, async () => gthCard('Peer'));
    const session = new A2AExposeSession({ config: {} as GthConfig, peer: connection });
    expect((await session.apply({ show: true })).lines.at(-1)).toBe(
      'No peer connected. /a2a connect <port | host:port | name> connects one.'
    );
    await session.apply({ connect: { target: { port: 4100 } } });
    expect((await session.apply({ show: true })).lines.at(-1)).toBe(
      'Connected peer: Peer at http://127.0.0.1:4100, reached by the a2a_peer tool. ' +
        '/a2a disconnect disconnects it.'
    );
    expect((await session.apply({ disconnect: true })).title).toBe(
      'Disconnected from Peer at http://127.0.0.1:4100'
    );
  });

  it('the expose session hands connect and disconnect to the connection it was given', async () => {
    const slot = new A2APeerSlot();
    const connect = vi.fn(async () => ({ title: 'connected', lines: [] }));
    const disconnect = vi.fn(() => ({ title: 'disconnected', lines: [] }));
    const peer = { slot, connect, disconnect, peer: () => undefined };
    const session = new A2AExposeSession({
      config: {} as GthConfig,
      peer: peer as unknown as A2APeerConnection,
    });
    await session.apply({ connect: { target: { agent: 'rev' } } });
    await session.apply({ disconnect: true });
    expect(connect).toHaveBeenCalledWith({ agent: 'rev' });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('without a connection, connect and disconnect say it is unavailable', async () => {
    const session = new A2AExposeSession({ config: {} as GthConfig });
    for (const action of [{ connect: { target: { port: 1 } } }, { disconnect: true }] as const) {
      const notice = await session.apply(action);
      expect(notice.title).toBe('A2A connect is unavailable in this session');
    }
  });
});
