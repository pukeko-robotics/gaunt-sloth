/**
 * GS2-123 — `/a2a connect` for real, in process. One session is exposed with `/a2a expose` (phase
 * 2a's `A2AExposeSession`, on 127.0.0.1 port 0); a second session, a real `code` runner built on
 * the production resolvers with a peer slot, connects to it by port through its own
 * `A2AExposeSession`, exactly as both surfaces do. Its scripted model then calls `a2a_peer`.
 *
 * Covered: a plain round trip; a gated call on the exposed side parked at `input-required` and
 * shown in the calling session's approval prompt named after the peer, run there on approve and
 * reported on reject; a disconnect during that approval, which the call already under way does not
 * see; `bypass` in the calling session; and what connect does with an unreachable port and a card
 * that is not a gth session's. Only the two models are scripted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
  type ToolCall,
} from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type { PendingToolInterrupt } from '@gaunt-sloth/core/core/types.js';
import { peekProjectDir, setProjectDir } from '@gaunt-sloth/core/utils/systemUtils.js';
import type { A2AExposeSession as Session } from '#src/modules/a2aExpose.js';
import type { A2APeerConnection as Connection } from '#src/modules/a2aConnect.js';

// GS2-124 — the production resolvers with markdown agent discovery seamed out, so this spec never
// reads the agent files of the HOME it runs under. Both sides build their runners through it.
vi.mock('#src/resolvers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/resolvers.js')>();
  const { NO_MARKDOWN_AGENTS } = await import('@gaunt-sloth/core/config/markdownAgents.js');
  return {
    ...actual,
    createResolvers: (options?: Parameters<typeof actual.createResolvers>[0]) =>
      actual.createResolvers({ discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS, ...options }),
  };
});

vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/consoleUtils.js')>()),
  display: vi.fn(),
  displayInfo: vi.fn(),
  displayWarning: vi.fn(),
  displayError: vi.fn(),
  displaySuccess: vi.fn(),
  displayDebug: vi.fn(),
  defaultStatusCallback: vi.fn(),
}));

type Step = (messages: BaseMessage[]) => AIMessage;

class ScriptedModel extends BaseChatModel {
  calls: BaseMessage[][] = [];
  constructor(private readonly step: Step) {
    super({});
  }
  _llmType(): string {
    return 'scripted';
  }
  bindTools(_tools: StructuredToolInterface[]): unknown {
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.calls.push(messages);
    const message = this.step(messages);
    const text = typeof message.content === 'string' ? message.content : '';
    return { generations: [{ message, text }] };
  }
}

/** Make one call, then report the tool result once it is in the conversation. */
const callOnce =
  (name: string, args: Record<string, unknown>): Step =>
  (messages) => {
    const last = messages[messages.length - 1];
    if (ToolMessage.isInstance(last)) return new AIMessage(`result: ${String(last.content)}`);
    return new AIMessage({
      content: '',
      tool_calls: [{ name, args, id: `call-${name}-${Math.random()}` } satisfies ToolCall],
    });
  };

let workDir: string;
let target: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;
const sessions: Session[] = [];
const servers: Server[] = [];

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  vi.resetAllMocks();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-123-a2a-connect-spec-')));
  target = join(workDir, 'exposed-wrote.txt');
  priorInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = workDir;
  setProjectDir(workDir);
});

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.shutdown();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (priorInitCwd === undefined) delete process.env.INIT_CWD;
  else process.env.INIT_CWD = priorInitCwd;
  rmSync(workDir, { recursive: true, force: true });
});

afterAll(() => {
  setProjectDir(priorProjectDir);
});

function baseConfig(model: ScriptedModel, extra: object): GthConfig {
  return {
    llm: model,
    streamOutput: false,
    contentSource: 'file',
    requirementSource: 'file',
    filesystem: 'all',
    useColour: false,
    writeOutputToFile: false,
    writeBinaryOutputsToFile: false,
    streamSessionInferenceLog: false,
    canInterruptInferenceWithEsc: false,
    includeCurrentDateAfterGuidelines: false,
    noDefaultPrompts: true,
    output: { header: 'none' },
    ...extra,
  } as unknown as GthConfig;
}

/** Expose a `chat` session's profile through the real `/a2a expose`; returns its port. */
async function exposeSession(step: Step): Promise<number> {
  const { A2AExposeSession } = await import('#src/modules/a2aExpose.js');
  // Its `api` block puts the served agent at `manual`, so a write is gated on the exposed side.
  const session = new A2AExposeSession({
    config: baseConfig(new ScriptedModel(step), {
      commands: { api: { filesystem: 'all', approvals: 'manual' } },
    }),
  });
  sessions.push(session);
  const notice = await session.apply({ expose: { port: 0 } });
  const port = /^Exposed over A2A at http:\/\/127\.0\.0\.1:(\d+)$/.exec(notice.title)?.[1];
  expect(port, notice.title).toBeDefined();
  return Number(port);
}

/**
 * A calling `gth code` session wired as a surface wires it: a peer connection whose slot the
 * resolvers bind `a2a_peer` over, and an `A2AExposeSession` that `/a2a connect` goes through.
 */
async function callingSession(
  step: Step,
  answer: (p: PendingToolInterrupt, peer: Connection) => 'approve' | 'reject',
  rung: 'manual' | 'bypass' = 'manual'
) {
  const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
  const { createResolvers } = await import('#src/resolvers.js');
  const { A2APeerConnection } = await import('#src/modules/a2aConnect.js');
  const { A2AExposeSession } = await import('#src/modules/a2aExpose.js');
  const model = new ScriptedModel(step);
  const config = baseConfig(model, {
    approvals: rung,
    builtInTools: { run_shell_command: false },
  });
  const peer = new A2APeerConnection({ config });
  const surface = new A2AExposeSession({ config, peer });
  sessions.push(surface);
  const statusUpdate = vi.fn();
  const runner = new GthAgentRunner(statusUpdate, createResolvers({ a2aPeer: peer.slot }));
  await runner.init('code', config, new MemorySaver());
  const asked: PendingToolInterrupt[] = [];
  runner.setToolApprovalCallback(async (pending) => {
    asked.push(pending);
    const type = pending.origin ? answer(pending, peer) : 'approve';
    return type === 'approve' ? { type, scope: 'once' } : { type, message: 'not on my watch' };
  });
  return { runner, model, asked, peer, surface, statusUpdate };
}

/** A plain HTTP server on 127.0.0.1 port 0 that serves `card` at the well-known path. */
async function cardServer(card: (base: string) => object): Promise<number> {
  const server = createServer((request, response) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (request.url === '/.well-known/agent-card.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(card(base)));
      return;
    }
    response.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('GS2-123 — /a2a connect, to another gth session exposed with /a2a expose', () => {
  it('connects by port, names the peer, and a plain turn makes the round trip', async () => {
    const port = await exposeSession(() => new AIMessage('hello from the exposed session'));
    const s = await callingSession(callOnce('a2a_peer', { message: 'say hello' }), () => 'reject');
    try {
      const notice = await s.surface.apply({ connect: { target: { port } } });
      expect(notice.title).toBe(`Connected to Gaunt Sloth at http://127.0.0.1:${port}`);
      // The notice the user guide quotes, word for word.
      expect(notice.lines).toEqual([
        'Ask the agent to talk to it: it reaches the peer with the a2a_peer tool. A request from ' +
          'the peer to approve a call on its side comes to your approval prompt, named Gaunt Sloth.',
        'A call already running keeps the peer it started with. /a2a disconnect disconnects. A2A ' +
          'support is experimental.',
      ]);
      const status = await s.surface.apply({ show: true });
      expect(status.lines.at(-1)).toMatch(
        new RegExp(`^Connected peer: Gaunt Sloth at http://127\\.0\\.0\\.1:${port}, `)
      );
      const answer = await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(answer).toContain('hello from the exposed session');
      expect(s.asked.filter((p) => p.origin)).toEqual([]);
    } finally {
      await s.runner.cleanup();
    }
  });

  it('before a connect, a2a_peer answers that no peer is connected', async () => {
    const s = await callingSession(callOnce('a2a_peer', { message: 'hi' }), () => 'reject');
    try {
      const answer = await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(answer).toBe(
        'result: No peer is connected; the user can connect one with /a2a connect.'
      );
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a gated call on the peer is shown in this session’s prompt named after the peer, and runs on approve', async () => {
    const port = await exposeSession(callOnce('write_file', { path: target, content: 'exposed' }));
    const s = await callingSession(
      callOnce('a2a_peer', { message: 'please write it' }),
      () => 'approve'
    );
    try {
      await s.surface.apply({ connect: { target: { port } } });
      await s.runner.processMessages([new HumanMessage('ask the peer')]);
      const remote = s.asked.filter((p) => p.origin);
      expect(remote).toHaveLength(1);
      expect(remote[0].name).toBe('write_file');
      expect(remote[0].origin).toEqual(
        expect.objectContaining({ kind: 'remote-agent', name: 'Gaunt Sloth' })
      );
      expect(readFileSync(target, 'utf8')).toBe('exposed');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a rejection in this session runs nothing on the peer and is reported', async () => {
    const port = await exposeSession(callOnce('write_file', { path: target, content: 'exposed' }));
    const s = await callingSession(
      callOnce('a2a_peer', { message: 'please write it' }),
      () => 'reject'
    );
    try {
      await s.surface.apply({ connect: { target: { port } } });
      const answer = await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(s.asked.some((p) => p.origin?.kind === 'remote-agent')).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(answer).toContain('not on my watch');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a disconnect while an approval is open does not touch the call under way', async () => {
    const port = await exposeSession(callOnce('write_file', { path: target, content: 'exposed' }));
    const s = await callingSession(
      callOnce('a2a_peer', { message: 'please write it' }),
      (_pending, peer) => {
        peer.disconnect();
        return 'approve';
      }
    );
    try {
      await s.surface.apply({ connect: { target: { port } } });
      await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(s.peer.slot.current()).toBeUndefined();
      // The answer went back to the peer the call started with, which ran the write.
      expect(readFileSync(target, 'utf8')).toBe('exposed');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('at bypass the peer’s call runs without a prompt, and one line names the peer and the call', async () => {
    const port = await exposeSession(callOnce('write_file', { path: target, content: 'exposed' }));
    const s = await callingSession(
      callOnce('a2a_peer', { message: 'please write it' }),
      () => 'reject',
      'bypass'
    );
    try {
      await s.surface.apply({ connect: { target: { port } } });
      await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(s.asked.filter((p) => p.origin)).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe('exposed');
      const lines = s.statusUpdate.mock.calls.map(([, message]) => String(message));
      expect(
        lines.filter((line) => line.includes('the remote agent Gaunt Sloth may run write_file'))
      ).toHaveLength(1);
    } finally {
      await s.runner.cleanup();
    }
  });
});

describe('GS2-123 — /a2a connect refusals leave the connected peer as it was', () => {
  it('an unreachable port', async () => {
    const port = await exposeSession(() => new AIMessage('hi'));
    const closed = await cardServer(() => ({}));
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const s = await callingSession(
      () => new AIMessage('unused'),
      () => 'reject'
    );
    try {
      await s.surface.apply({ connect: { target: { port } } });
      const before = s.peer.slot.current();
      const notice = await s.surface.apply({ connect: { target: { port: closed } } });
      expect(notice.title).toBe(`Could not connect to http://127.0.0.1:${closed}`);
      expect(notice.tone).toBe('warn');
      expect(s.peer.slot.current()).toBe(before);
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a card that is not a gth session’s', async () => {
    const plain = await cardServer((base) => ({
      name: 'Plain Agent',
      description: 'not gth',
      version: '1.0.0',
      supportedInterfaces: [
        { url: `${base}/a2a/jsonrpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      ],
      capabilities: { streaming: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
    }));
    const s = await callingSession(
      () => new AIMessage('unused'),
      () => 'reject'
    );
    try {
      const notice = await s.surface.apply({ connect: { target: { port: plain } } });
      expect(notice.title).toBe(
        `Plain Agent at http://127.0.0.1:${plain} is not a Gaunt Sloth session`
      );
      expect(s.peer.slot.current()).toBeUndefined();
    } finally {
      await s.runner.cleanup();
    }
  });
});
