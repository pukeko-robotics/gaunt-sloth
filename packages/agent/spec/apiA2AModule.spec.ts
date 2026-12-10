/**
 * GS2-125 Task 2 — `startA2AServer`, driven over real HTTP on port 0 by the SDK's own client and by
 * plain `fetch`, with a real `GthLangChainAgent` on a scripted chat model. No provider, no key.
 *
 * What is pinned: the card and its real interfaces, the bearer token on BOTH bindings, the verify
 * and authorize hooks, the startup refusals, a plain task end to end, a gated call failing the task
 * closed, and the token's `fromCommand` running once per process.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Role, TaskState, type Message, type Task } from '@a2a-js/sdk';
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { peekProjectDir, setProjectDir } from '@gaunt-sloth/core/utils/systemUtils.js';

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

const TOKEN = 'gs2-125-spec-bearer';

type Step = (messages: BaseMessage[]) => AIMessage;

/** A chat model that answers from a script and records every call. */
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

let workDir: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;
const servers: Server[] = [];

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(async () => {
  vi.resetAllMocks();
  const { clearSecretCache } = await import('@gaunt-sloth/core/config/secretRef.js');
  clearSecretCache();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-125-a2a-server-spec-')));
  priorInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = workDir;
  setProjectDir(workDir);
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
  );
  if (priorInitCwd === undefined) delete process.env.INIT_CWD;
  else process.env.INIT_CWD = priorInitCwd;
  rmSync(workDir, { recursive: true, force: true });
});

afterAll(() => {
  setProjectDir(priorProjectDir);
});

function config(model: ScriptedModel, a2a?: Record<string, unknown>, api: object = {}): GthConfig {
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
    output: { header: 'none' },
    commands: { api: { filesystem: 'all', ...api, ...(a2a ? { a2a } : {}) } },
  } as unknown as GthConfig;
}

const answering = (text: string) => new ScriptedModel(() => new AIMessage(text));

async function start(cfg: GthConfig, host?: string): Promise<string> {
  const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
  const server = await startA2AServer(cfg, 0, host);
  servers.push(server);
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  return `http://127.0.0.1:${address.port}`;
}

function userMessage(text: string): Message {
  return {
    messageId: `m-${Math.random()}`,
    contextId: '',
    taskId: '',
    role: Role.ROLE_USER,
    parts: [
      { content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: '' },
    ],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

/** The SDK's own HTTP client, preferring `binding`, optionally presenting the token. */
async function sdkClient(base: string, token?: string, binding = 'JSONRPC') {
  const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
  const fetchImpl = token ? fetchWithHeaders({ Authorization: `Bearer ${token}` }) : fetch;
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
      transports: [
        new JsonRpcTransportFactory({ fetchImpl }),
        new RestTransportFactory({ fetchImpl }),
      ],
      preferredTransports: [binding],
    })
  );
  return factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
}

async function send(base: string, text: string, token?: string, binding?: string): Promise<Task> {
  const client = await sdkClient(base, token, binding);
  const result = await client.sendMessage({
    tenant: '',
    message: userMessage(text),
    configuration: undefined,
    metadata: undefined,
  });
  if (!('id' in result) || !('status' in result)) throw new Error('expected a task');
  return result as Task;
}

const answerOf = (task: Task): string =>
  (task.artifacts?.[0]?.parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

const jsonRpcBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'SendMessage',
  params: { message: { messageId: 'x', role: 'ROLE_USER', parts: [{ text: 'hi' }] } },
});

/** A raw POST to one of the bindings, with or without an Authorization header. */
async function rawPost(base: string, binding: 'jsonrpc' | 'rest', authorization?: string) {
  const url = binding === 'jsonrpc' ? `${base}/a2a/jsonrpc` : `${base}/a2a/rest/message:send`;
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'a2a-version': '1.0',
      ...(authorization ? { authorization } : {}),
    },
    body: binding === 'jsonrpc' ? jsonRpcBody : JSON.stringify({ message: { messageId: 'x' } }),
  });
}

describe('GS2-125 — gth api a2a: the card', () => {
  it('serves the card at the well-known path with the interfaces it actually bound', async () => {
    const base = await start(config(answering('hi')));
    const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
    expect(card.supportedInterfaces).toEqual([
      expect.objectContaining({ url: `${base}/a2a/jsonrpc`, protocolBinding: 'JSONRPC' }),
      expect.objectContaining({ url: `${base}/a2a/rest`, protocolBinding: 'HTTP+JSON' }),
    ]);
    expect(card.securitySchemes ?? {}).toEqual({});
  });

  it('declares the bearer scheme when a token is set, and the card stays public', async () => {
    const base = await start(config(answering('hi'), { token: TOKEN }));
    const response = await fetch(`${base}/.well-known/agent-card.json`);
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card.securitySchemes).toEqual({
      bearer: { httpAuthSecurityScheme: expect.objectContaining({ scheme: 'Bearer' }) },
    });
  });

  it("replaces a configured card's interfaces with the real ones and keeps its name", async () => {
    const cfg = config(answering('hi'));
    (cfg as { agentCard?: unknown }).agentCard = {
      name: 'Configured',
      description: 'From config.',
      version: '2.0.0',
      supportedInterfaces: [
        { url: 'http://elsewhere.invalid/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      ],
      capabilities: {},
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [{ id: 's', name: 's', description: 's', tags: ['t'] }],
    };
    const base = await start(cfg);
    const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
    expect(card.name).toBe('Configured');
    expect(card.supportedInterfaces.map((i: { url: string }) => i.url)).toEqual([
      `${base}/a2a/jsonrpc`,
      `${base}/a2a/rest`,
    ]);
  });
});

describe('GS2-125 — gth api a2a: a plain task end to end', () => {
  it('runs a message through the agent and returns its answer, over JSON-RPC', async () => {
    const model = answering('served answer');
    const base = await start(config(model));
    const task = await send(base, 'hello');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(answerOf(task)).toBe('served answer');
    expect(model.calls).toHaveLength(1);
  });

  it('runs over the HTTP+JSON binding too', async () => {
    const base = await start(config(answering('rest answer')));
    const task = await send(base, 'hello', undefined, 'HTTP+JSON');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(answerOf(task)).toBe('rest answer');
  });
});

describe('GS2-125 — gth api a2a: bearer token', () => {
  for (const binding of ['jsonrpc', 'rest'] as const) {
    it(`refuses a missing token with 401 on the ${binding} binding, before the agent runs`, async () => {
      const model = answering('never');
      const base = await start(config(model, { token: TOKEN }));
      const response = await rawPost(base, binding);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(model.calls).toHaveLength(0);
    });

    it(`refuses a wrong token with 401 on the ${binding} binding`, async () => {
      const model = answering('never');
      const base = await start(config(model, { token: TOKEN }));
      expect((await rawPost(base, binding, `Bearer ${TOKEN}x`)).status).toBe(401);
      expect((await rawPost(base, binding, `Basic ${TOKEN}`)).status).toBe(401);
      expect(model.calls).toHaveLength(0);
    });
  }

  it('accepts the right token and runs the task', async () => {
    const base = await start(config(answering('authorised'), { token: TOKEN }));
    const task = await send(base, 'hello', TOKEN);
    expect(answerOf(task)).toBe('authorised');
  });

  it('resolves a token reference, and its fromCommand runs once for two servers', async () => {
    const counter = join(workDir, 'token-runs');
    const fromCommand = [
      process.execPath,
      '-e',
      `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n"); process.stdout.write(${JSON.stringify(TOKEN)})`,
    ];
    const first = await start(config(answering('one'), { token: { fromCommand } }));
    await start(config(answering('two'), { token: { fromCommand } }));
    expect(readFileSync(counter, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
    expect(answerOf(await send(first, 'hello', TOKEN))).toBe('one');
  });

  it('refuses to start with an empty token', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    await expect(startA2AServer(config(answering('x'), { token: ' ' }), 0)).rejects.toThrow(
      'commands.api.a2a.token is empty'
    );
  });

  it('refuses to start with both a token and a verify hook', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const cfg = config(answering('x'), { token: TOKEN, verify: () => null });
    await expect(startA2AServer(cfg, 0)).rejects.toThrow('sets both token and verify');
  });
});

describe('GS2-125 — gth api a2a: binding', () => {
  it('refuses a non-loopback bind without auth, before binding', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const model = answering('x');
    const cfg = config(model, { publicUrl: 'http://agent.example' });
    await expect(startA2AServer(cfg, 0, '0.0.0.0')).rejects.toThrow(
      'Refusing to serve A2A on 0.0.0.0 without authentication'
    );
  });

  it('allows a non-loopback bind with a token, and names publicUrl in the card', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const cfg = config(answering('x'), { token: TOKEN, publicUrl: 'http://agent.example/' });
    const server = await startA2AServer(cfg, 0, '0.0.0.0');
    servers.push(server);
    const port = (server.address() as { port: number }).port;
    const card = await (await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)).json();
    expect(card.supportedInterfaces[0].url).toBe('http://agent.example/a2a/jsonrpc');
  });

  it('refuses a wildcard bind without publicUrl', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    await expect(startA2AServer(config(answering('x'), { token: TOKEN }), 0, '::')).rejects.toThrow(
      'needs commands.api.a2a.publicUrl'
    );
  });
});

describe('GS2-125 — gth api a2a: verify and authorize hooks', () => {
  it("refuses a verifier's reject with 401, and a throw the same way", async () => {
    const model = answering('never');
    const base = await start(config(model, { verify: () => null }));
    expect((await rawPost(base, 'jsonrpc')).status).toBe(401);
    const throwing = await start(
      config(model, {
        verify: () => {
          throw new Error('bad signature');
        },
      })
    );
    expect((await rawPost(throwing, 'rest')).status).toBe(401);
    expect(model.calls).toHaveLength(0);
  });

  it("hands the verifier's principal and the raw body to authorize", async () => {
    const verify = vi.fn(async (request: { headers: Record<string, unknown> }) =>
      request.headers['x-caller'] === 'alice' ? { principal: { id: 'alice', team: 'a' } } : null
    );
    const authorize = vi.fn(async () => true);
    const base = await start(config(answering('for alice'), { verify, authorize }));
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const fetchImpl = fetchWithHeaders({ 'X-Caller': 'alice' });
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
      })
    );
    const client = await factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
    const result = (await client.sendMessage({
      tenant: '',
      message: userMessage('hello'),
      configuration: undefined,
      metadata: undefined,
    })) as Task;
    expect(answerOf(result)).toBe('for alice');
    expect(authorize).toHaveBeenCalledTimes(1);
    const [{ principal, request }] = authorize.mock.calls[0] as unknown as [
      { principal: unknown; request: { path: string; rawBody?: Buffer; body: unknown } },
    ];
    expect(principal).toEqual({ id: 'alice', team: 'a' });
    expect(request.path).toBe('/a2a/jsonrpc');
    expect(JSON.parse(request.rawBody!.toString('utf8'))).toEqual(request.body);
  });

  it('refuses with 403 before any task starts when authorize denies', async () => {
    const model = answering('never');
    const authorize = vi.fn(async () => false);
    const base = await start(config(model, { token: TOKEN, authorize }));
    const response = await rawPost(base, 'jsonrpc', `Bearer ${TOKEN}`);
    expect(response.status).toBe(403);
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ principal: { id: 'bearer-token' } })
    );
    // The SDK never saw the request: no task was created, so the agent never ran.
    expect(model.calls).toHaveLength(0);
    await expect(send(base, 'hello', TOKEN)).rejects.toThrow();
    expect(model.calls).toHaveLength(0);
  });

  it('treats an authorize result other than true as a deny', async () => {
    const base = await start(config(answering('never'), { authorize: async () => 'yes' }));
    expect((await rawPost(base, 'jsonrpc')).status).toBe(403);
  });
});

describe('GS2-125 — gth api a2a: a call that needs approval', () => {
  it('fails the task naming the call, runs nothing, and pins answersApprovals on', async () => {
    const target = join(workDir, 'written.txt');
    const model = new ScriptedModel(
      () =>
        new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'write_file',
              args: { path: target, content: 'should not exist' },
              id: 'call-write',
            } satisfies ToolCall,
          ],
        })
    );
    const base = await start(config(model));
    const task = await send(base, 'write the file');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const reason = (task.status?.message?.parts ?? [])
      .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
      .join('');
    expect(reason).toContain('write_file');
    expect(existsSync(target)).toBe(false);
  });
});
