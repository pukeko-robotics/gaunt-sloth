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
import http, { type Server } from 'node:http';
import { MemorySaver } from '@langchain/langgraph';
import { GthAbstractAgent } from '@gaunt-sloth/core/core/GthAbstractAgent.js';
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

// GS2-124 — the production resolvers with markdown agent discovery seamed out, so this spec never
// reads the agent files of the HOME it runs under (the unit suite's setup fails it if it does).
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

// A pass-through spy, so one cell can stand in for a bound address that is not loopback.
vi.mock('#src/modules/serverAddress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/modules/serverAddress.js')>();
  return { ...actual, isLoopbackAddress: vi.fn(actual.isLoopbackAddress) };
});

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
  // Reset leaves the spy returning undefined; give it the real check back.
  const serverAddress = await import('#src/modules/serverAddress.js');
  const actual = await vi.importActual<typeof import('#src/modules/serverAddress.js')>(
    '#src/modules/serverAddress.js'
  );
  vi.mocked(serverAddress.isLoopbackAddress).mockImplementation(actual.isLoopbackAddress);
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

/** The v1.0 card. Without an `A2A-Version` header the server answers with the v0.3 card. */
const fetchCard = (base: string) =>
  fetch(`${base}/.well-known/agent-card.json`, { headers: { 'a2a-version': '1.0' } });

/** The scheme a verify hook in these specs declares; the server refuses a verify hook without one. */
const VERIFY_SCHEMES = {
  caller: { apiKeySecurityScheme: { location: 'header', name: 'X-Caller' } },
};

/** A raw v0.3 JSON-RPC `message/send` (no `A2A-Version` header), as an ADK agent sends it. */
async function legacyPost(base: string, authorization?: string) {
  return fetch(`${base}/a2a/jsonrpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: {
        message: {
          kind: 'message',
          messageId: 'legacy-1',
          role: 'user',
          parts: [{ kind: 'text', text: 'hello from v0.3' }],
        },
      },
    }),
  });
}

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
    const card = await (await fetchCard(base)).json();
    expect(card.supportedInterfaces).toEqual([
      { url: `${base}/a2a/jsonrpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: `${base}/a2a/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      { url: `${base}/a2a/jsonrpc`, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
      { url: `${base}/a2a/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '0.3' },
    ]);
    expect(card.securitySchemes ?? {}).toEqual({});
  });

  it('picks the card by the SDK version rule: 0.3 up to 1.0 is v0.3, 0.2 and 1.x are v1.0', async () => {
    // With a token, so the card carries a security scheme: the SDK's own handler, which a request
    // it does not treat as v0.3 would reach, writes that scheme in its internal form, so only this
    // server's v1.0 card is byte-for-byte the card a `1.0` request gets.
    const base = await start(config(answering('hi'), { token: TOKEN }));
    const cardFor = async (version: string) =>
      (
        await fetch(`${base}/.well-known/agent-card.json`, { headers: { 'a2a-version': version } })
      ).json();
    const v1 = await cardFor('1.0');
    const v03 = await cardFor('0.3');
    // Not vacuous: the two cards differ (the v0.3 card names one primary `url`).
    expect(v03.url).toBe(`${base}/a2a/jsonrpc`);
    expect(v1.url).toBeUndefined();
    expect(await cardFor('0.2')).toEqual(v1);
    expect(await cardFor('0.9')).toEqual(v03);
    expect(await cardFor('1.1')).toEqual(v1);
  });

  it('serves the v0.3 card to a request with no A2A-Version header, as an ADK caller sends', async () => {
    const base = await start(config(answering('hi'), { token: TOKEN }));
    const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
    // The v0.3 shape: one primary `url` and its transport, and the scheme in OpenAPI form.
    expect(card.url).toBe(`${base}/a2a/jsonrpc`);
    expect(card.preferredTransport).toBe('JSONRPC');
    expect(card.securitySchemes.bearer).toEqual(
      expect.objectContaining({ type: 'http', scheme: 'Bearer' })
    );
  });

  it('declares the bearer scheme when a token is set, and the card stays public', async () => {
    const base = await start(config(answering('hi'), { token: TOKEN }));
    const response = await fetchCard(base);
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
    const card = await (await fetchCard(base)).json();
    expect(card.name).toBe('Configured');
    expect(card.supportedInterfaces.map((i: { url: string }) => i.url)).toEqual([
      `${base}/a2a/jsonrpc`,
      `${base}/a2a/rest`,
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

  it('refuses the right token presented without the Bearer scheme', async () => {
    const model = answering('never');
    const base = await start(config(model, { token: TOKEN }));
    expect((await rawPost(base, 'jsonrpc', TOKEN)).status).toBe(401);
    expect((await rawPost(base, 'rest', `Token ${TOKEN}`)).status).toBe(401);
    expect(model.calls).toHaveLength(0);
  });

  it('refuses a token-less v0.3 request with 401, so the compat path is behind auth', async () => {
    const model = answering('never');
    const base = await start(config(model, { token: TOKEN }));
    const response = await legacyPost(base);
    expect(response.status).toBe(401);
    expect(model.calls).toHaveLength(0);
  });

  it('runs a v0.3 request that presents the token', async () => {
    const base = await start(config(answering('v0.3 answer'), { token: TOKEN }));
    const response = await legacyPost(base, `Bearer ${TOKEN}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.status.state).toBe('completed');
    expect(JSON.stringify(body.result.artifacts)).toContain('v0.3 answer');
  });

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
    const card = await (await fetchCard(`http://127.0.0.1:${port}`)).json();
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
    const base = await start(
      config(model, { verify: () => null, securitySchemes: VERIFY_SCHEMES })
    );
    expect((await rawPost(base, 'jsonrpc')).status).toBe(401);
    const throwing = await start(
      config(model, {
        verify: () => {
          throw new Error('bad signature');
        },
        securitySchemes: VERIFY_SCHEMES,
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
    const base = await start(
      config(answering('for alice'), { verify, authorize, securitySchemes: VERIFY_SCHEMES })
    );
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

  it('refuses a verdict whose principal id is empty with 401, instead of reading it as anonymous', async () => {
    const model = answering('never');
    const base = await start(
      config(model, { verify: () => ({ principal: { id: '' } }), securitySchemes: VERIFY_SCHEMES })
    );
    expect((await rawPost(base, 'jsonrpc')).status).toBe(401);
    expect((await legacyPost(base)).status).toBe(401);
    expect(model.calls).toHaveLength(0);
  });

  it('refuses to start a verify hook with no securitySchemes for the card to declare', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const cfg = config(answering('x'), { verify: () => ({ principal: { id: 'p' } }) });
    await expect(startA2AServer(cfg, 0)).rejects.toThrow(
      'commands.api.a2a.verify is set but commands.api.a2a.securitySchemes is not'
    );
  });

  it('declares the configured schemes on the card when verify is set', async () => {
    const base = await start(
      config(answering('x'), { verify: () => null, securitySchemes: VERIFY_SCHEMES })
    );
    const card = await (await fetchCard(base)).json();
    expect(card.securitySchemes).toEqual({
      caller: { apiKeySecurityScheme: expect.objectContaining({ name: 'X-Caller' }) },
    });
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
    const base = await start(config(model, undefined, { approvals: 'manual' }));
    const task = await send(base, 'write the file');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const reason = (task.status?.message?.parts ?? [])
      .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
      .join('');
    expect(reason).toContain('write_file');
    expect(existsSync(target)).toBe(false);
  });

  it("deletes the caller's thread after the FAILED run, so the parked call cannot poison it", async () => {
    const deleteThread = vi.spyOn(MemorySaver.prototype, 'deleteThread');
    try {
      const model = new ScriptedModel(
        () =>
          new AIMessage({
            content: '',
            tool_calls: [
              {
                name: 'write_file',
                args: { path: join(workDir, 'x.txt'), content: 'x' },
                id: 'call-write',
              } satisfies ToolCall,
            ],
          })
      );
      const base = await start(config(model, undefined, { approvals: 'manual' }));
      const task = await send(base, 'write it');
      expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(deleteThread).toHaveBeenCalledWith(
        `a2a:anonymous:${encodeURIComponent(task.contextId)}`
      );
    } finally {
      deleteThread.mockRestore();
    }
  });
});

describe('GS2-125 — servedThreadId', () => {
  it('gives every distinct (principal, contextId) pair its own thread, whatever the separators', async () => {
    const { servedThreadId } = await import('#src/modules/a2a/servedExecutor.js');
    // Pairs that collide under a plain join, or under an encoding that escapes `:` but not `%`.
    const pairs: [string, string][] = [
      ['a', 'b:c'],
      ['a:b', 'c'],
      ['a:', 'x'],
      ['a%3A', 'x'],
      ['a', '%3Ax'],
      ['a%', '3Ax'],
      ['anonymous', 'shared'],
      ['alice', 'shared'],
      ['', 'anonymous:shared'],
    ];
    const ids = pairs.map(([principal, contextId]) => servedThreadId(principal, contextId));
    expect(new Set(ids).size).toBe(pairs.length);
  });
});

describe('GS2-125 — gth api a2a: conversations are per caller', () => {
  /** Send `text` as `caller` (the verify hook below reads X-Caller) in context `contextId`. */
  async function sendAs(base: string, caller: string, text: string, contextId: string) {
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const fetchImpl = fetchWithHeaders({ 'X-Caller': caller });
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
      })
    );
    const client = await factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
    return (await client.sendMessage({
      tenant: '',
      message: { ...userMessage(text), contextId },
      configuration: undefined,
      metadata: undefined,
    })) as Task;
  }

  const humanTexts = (messages: BaseMessage[]): string[] =>
    messages
      .filter((m) => m.getType() === 'human')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

  it('keeps two callers apart on one contextId, and continues each caller own conversation', async () => {
    const model = answering('ok');
    const base = await start(
      config(model, {
        verify: (request: { headers: Record<string, unknown> }) =>
          typeof request.headers['x-caller'] === 'string'
            ? { principal: { id: request.headers['x-caller'] as string } }
            : null,
        securitySchemes: VERIFY_SCHEMES,
      })
    );
    await sendAs(base, 'alice', 'alice first', 'shared');
    await sendAs(base, 'bob', 'bob first', 'shared');
    await sendAs(base, 'alice', 'alice second', 'shared');
    expect(humanTexts(model.calls[1])).toEqual(['bob first']);
    expect(humanTexts(model.calls[2])).toEqual(['alice first', 'alice second']);
  });
});

describe('GS2-125 — gth api a2a: a refused start releases the agent', () => {
  it('cleans the agent up when the port is taken', async () => {
    const cleanup = vi.spyOn(GthAbstractAgent.prototype, 'cleanup');
    const blocker = http.createServer();
    await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', done));
    try {
      const port = (blocker.address() as { port: number }).port;
      const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
      await expect(startA2AServer(config(answering('x')), port)).rejects.toThrow(
        'A2A server failed to listen'
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      cleanup.mockRestore();
      await new Promise<void>((done) => blocker.close(() => done()));
    }
  });

  it('refuses, closes and cleans up when the bound address turns out not to be loopback', async () => {
    // `localhost` passes the check before binding by name. Here the check after binding is told
    // the bound address is not loopback, standing in for a `localhost` that resolves elsewhere,
    // which no portable test can arrange.
    const serverAddress = await import('#src/modules/serverAddress.js');
    vi.mocked(serverAddress.isLoopbackAddress).mockReturnValue(false);
    const cleanup = vi.spyOn(GthAbstractAgent.prototype, 'cleanup');
    try {
      const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
      await expect(startA2AServer(config(answering('x')), 0, 'localhost')).rejects.toThrow(
        'which is not a loopback address'
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      cleanup.mockRestore();
    }
  });
});
