/**
 * GS2-123 — `startA2AServerHandle`'s embedding options, against a real server on 127.0.0.1 port 0:
 * the status sink takes everything the server and its runners would print, `onTaskEvent` fires on
 * each transition, `stop` completes with a streaming request open, and `gth api a2a`, which passes
 * no options, prints exactly what it printed before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Role, TaskState, type Message, type Part, type Task } from '@a2a-js/sdk';
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  type Client,
} from '@a2a-js/sdk/client';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { peekProjectDir, setProjectDir } from '@gaunt-sloth/core/utils/systemUtils.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';
import type { A2AServerHandle } from '#src/modules/apiA2AModule.js';
import { StatusLevel } from '@gaunt-sloth/core/core/types.js';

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

// The two process-wide registrations a runner makes at init, watched so the served runner can be
// shown to leave them to the session (finding 4) and `gth api a2a`'s runner to make them.
const processState = vi.hoisted(() => ({
  setToolDisplayConfig: vi.fn(),
  updateCrashContext: vi.fn(),
}));
vi.mock('@gaunt-sloth/core/core/toolDisplay.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/core/toolDisplay.js')>()),
  setToolDisplayConfig: processState.setToolDisplayConfig,
}));
vi.mock('@gaunt-sloth/core/utils/crashHandler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/crashHandler.js')>()),
  updateCrashContext: processState.updateCrashContext,
}));

const consoleUtils = vi.hoisted(() => ({
  display: vi.fn(),
  displayInfo: vi.fn(),
  displayWarning: vi.fn(),
  displayError: vi.fn(),
  displaySuccess: vi.fn(),
  displayDebug: vi.fn(),
  defaultStatusCallback: vi.fn(),
}));
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/consoleUtils.js')>()),
  ...consoleUtils,
}));

type Step = (messages: BaseMessage[]) => AIMessage | Promise<AIMessage>;

class ScriptedModel extends BaseChatModel {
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
    const message = await this.step(messages);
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

beforeEach(() => {
  vi.resetAllMocks();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-123-a2a-embedded-spec-')));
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

/** At `manual`, so a write is gated; the header at its fullest, so the runner has things to say. */
function config(model: ScriptedModel): GthConfig {
  return {
    llm: model,
    streamOutput: true,
    contentSource: 'file',
    requirementSource: 'file',
    filesystem: 'all',
    useColour: false,
    writeOutputToFile: false,
    writeBinaryOutputsToFile: false,
    streamSessionInferenceLog: false,
    canInterruptInferenceWithEsc: false,
    includeCurrentDateAfterGuidelines: false,
    output: { header: 'debug' },
    commands: { api: { filesystem: 'all', approvals: 'manual' } },
  } as unknown as GthConfig;
}

/** {@link config} with `extra` laid over it, and `api` over its `commands.api`. */
function configWith(
  model: ScriptedModel,
  extra: Record<string, unknown>,
  api: Record<string, unknown> = {}
): GthConfig {
  const base = config(model) as unknown as { commands: { api: Record<string, unknown> } };
  return {
    ...base,
    ...extra,
    commands: { ...base.commands, api: { ...base.commands.api, ...api } },
  } as unknown as GthConfig;
}

async function embedded(
  model: ScriptedModel,
  events: ServedTaskEvent[] = [],
  sink = vi.fn(),
  cfg: GthConfig = config(model)
): Promise<{ handle: A2AServerHandle; sink: typeof sink }> {
  const { startA2AServerHandle } = await import('#src/modules/apiA2AModule.js');
  const handle = await startA2AServerHandle(cfg, 0, '127.0.0.1', {
    statusCallback: sink,
    onTaskEvent: (event) => events.push(event),
  });
  servers.push(handle.server);
  return { handle, sink };
}

/** A raw v1.0 JSON-RPC `message/send` to `server`, with no credentials. */
function postJsonRpc(server: Server): Promise<globalThis.Response> {
  const { port } = server.address() as { port: number };
  return fetch(`http://127.0.0.1:${port}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] } },
    }),
  });
}

async function clientFor(base: string): Promise<Client> {
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({}),
      transports: [new JsonRpcTransportFactory({})],
    })
  );
  return factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
}

const text = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

const message = (value: string): Message => ({
  messageId: `m-${Math.random()}`,
  contextId: '',
  taskId: '',
  role: Role.ROLE_USER,
  parts: [text(value)],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
});

async function send(client: Client, value: string): Promise<Task> {
  return (await client.sendMessage({
    tenant: '',
    message: message(value),
    configuration: undefined,
    metadata: undefined,
  })) as Task;
}

const consoleCalls = () =>
  Object.entries(consoleUtils).flatMap(([name, fn]) =>
    fn.mock.calls.map((args) => `${name}: ${String(args.at(-1))}`)
  );

describe('GS2-123 — the served runner shares the session’s process', () => {
  it('reports an MCP configuration the client rejects to the sink, not the console', async () => {
    const model = new ScriptedModel(() => new AIMessage('x'));
    // A key the MCP client does not know makes it reject the whole configuration at once, with no
    // connection attempted; the resolvers then warn that MCP tools could not be loaded.
    const cfg = configWith(model, {
      mcpServers: { broken: { url: 'http://127.0.0.1:9/mcp', notAKey: true } },
    });
    const { sink } = await embedded(model, [], vi.fn(), cfg);
    expect(consoleCalls()).toEqual([]);
    const warnings = sink.mock.calls
      .filter(([level]) => level === StatusLevel.WARNING)
      .map(([, line]) => String(line));
    expect(
      warnings.some((line) => line.startsWith('MCP integration tools could not be fully loaded'))
    ).toBe(true);
  });

  it('leaves the tool-display and crash-report registrations to the session', async () => {
    await embedded(new ScriptedModel(() => new AIMessage('x')));
    expect(processState.setToolDisplayConfig).not.toHaveBeenCalled();
    expect(processState.updateCrashContext).not.toHaveBeenCalled();
  });

  it('gth api a2a’s runner still makes them, as the only agent in its process (control)', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const cfg = config(new ScriptedModel(() => new AIMessage('x')));
    servers.push(await startA2AServer(cfg, 0));
    expect(processState.setToolDisplayConfig).toHaveBeenCalledWith(cfg, 'api');
    expect(processState.updateCrashContext).toHaveBeenCalledWith(
      expect.objectContaining({ config: cfg })
    );
  });
});

describe('GS2-123 — the status sink', () => {
  it('takes the banner and the runners’ status, and nothing reaches the console', async () => {
    // The process streams themselves, as well as the console helpers: a write that bypasses
    // consoleUtils (a progress indicator, a raw stream) would scribble over the TUI just the same.
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    let task: Task;
    let handle: A2AServerHandle;
    let sink: ReturnType<typeof vi.fn>;
    try {
      ({ handle, sink } = await embedded(new ScriptedModel(() => new AIMessage('hello back'))));
      task = await send(await clientFor(handle.url), 'hello');
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);

    expect(consoleCalls()).toEqual([]);
    const lines = sink.mock.calls.map(([, line]) => String(line));
    expect(lines).toContain(`A2A server listening at ${handle.url}`);
    expect(lines).toContain(`A2A agent card: ${handle.cardUrl}`);
    // The runner's own output, its run header at init, arrives here too.
    expect(lines).toContain(`Workdir: ${workDir}`);
    expect(lines.some((line) => line.startsWith('Loaded tools: '))).toBe(true);
  });

  it('describes what it serves on the handle', async () => {
    const { handle } = await embedded(new ScriptedModel(() => new AIMessage('x')));
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(handle.cardUrl).toBe(`${handle.url}/.well-known/agent-card.json`);
    expect(handle.auth).toBe('none');
    expect(handle.approvalMode).toBe('headless');
    expect(handle.tasksInFlight()).toBe(0);
  });
});

describe('GS2-123 — onTaskEvent', () => {
  it('reports a plain turn as started, with the caller and the text, then completed', async () => {
    const events: ServedTaskEvent[] = [];
    const { handle } = await embedded(new ScriptedModel(() => new AIMessage('hello back')), events);
    const task = await send(await clientFor(handle.url), 'hello there');
    expect(events).toEqual([
      { kind: 'started', taskId: task.id, principal: 'anonymous', text: 'hello there' },
      { kind: 'completed', taskId: task.id, principal: 'anonymous' },
    ]);
  });

  it('reports a headless gated call as failed, with the reason the task carries', async () => {
    const target = join(workDir, 'never.txt');
    const events: ServedTaskEvent[] = [];
    const { handle } = await embedded(
      new ScriptedModel((messages) =>
        ToolMessage.isInstance(messages.at(-1))
          ? new AIMessage('done')
          : new AIMessage({
              content: '',
              tool_calls: [
                {
                  name: 'write_file',
                  args: { path: target, content: 'x' },
                  id: `c-${Math.random()}`,
                } satisfies ToolCall,
              ],
            })
      ),
      events
    );
    const task = await send(await clientFor(handle.url), 'write it');
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(events.map((e) => e.kind)).toEqual(['started', 'failed']);
    const failed = events[1] as Extract<ServedTaskEvent, { kind: 'failed' }>;
    expect(failed.reason).toContain('write_file');
    expect(failed.reason).toContain('headless mode');
    expect(existsSync(target)).toBe(false);
  });
});

describe('GS2-123 — stop', () => {
  it('completes with a streaming request open, cancels the task and reports it', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = vi.fn();
    const events: ServedTaskEvent[] = [];
    const { handle } = await embedded(
      new ScriptedModel(async () => {
        started();
        await held;
        return new AIMessage('too late');
      }),
      events
    );
    const client = await clientFor(handle.url);
    const stream = client.sendMessageStream({
      tenant: '',
      message: message('think hard'),
      configuration: undefined,
      metadata: undefined,
    });
    // Drain in the background; the stream ends (or errors) when the server drops the connection.
    const drained = (async () => {
      try {
        for await (const _ of stream) {
          // drain
        }
      } catch {
        // The connection was closed under it, which is the point.
      }
    })();
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalled());
      expect(handle.tasksInFlight()).toBe(1);
      const outcome = await Promise.race([
        handle.stop(),
        new Promise<'hung'>((done) => setTimeout(() => done('hung'), 5_000)),
      ]);
      expect(outcome).toEqual({ cancelled: 1 });
      expect(handle.server.listening).toBe(false);
      // Read at once, not waited for: when the stop resolves, the cancelled run has already let
      // go and reported, so `/a2a stop`'s notice can never precede the transcript's line.
      expect(events.map((e) => e.kind)).toEqual(['started', 'cancelled']);
      expect(handle.tasksInFlight()).toBe(0);
    } finally {
      release();
      await drained;
    }
  });
});

describe('GS2-123 — stop releases the served runners before it resolves', () => {
  it('waits for every runner’s cleanup, once, however many ask', async () => {
    // Slow cleanups: a stop that returned on a second, empty close (the server's `close` event
    // asks for the release too) would resolve while these are still running.
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const original = GthAgentRunner.prototype.cleanup;
    let begun = 0;
    let finished = 0;
    const cleanup = vi
      .spyOn(GthAgentRunner.prototype, 'cleanup')
      .mockImplementation(async function (this: InstanceType<typeof GthAgentRunner>) {
        begun++;
        await new Promise((done) => setTimeout(done, 30));
        await original.call(this);
        finished++;
      });
    try {
      const { handle } = await embedded(new ScriptedModel(() => new AIMessage('hello back')));
      await send(await clientFor(handle.url), 'hello');
      await handle.stop();
      expect(begun).toBeGreaterThan(0);
      expect(finished).toBe(begun);
    } finally {
      cleanup.mockRestore();
    }
  });
});

describe('GS2-123 — the handle states what was opened', () => {
  it('names a bearer token and the bypass approval mode when the profile sets them', async () => {
    const model = new ScriptedModel(() => new AIMessage('x'));
    const { handle } = await embedded(
      model,
      [],
      vi.fn(),
      configWith(model, {}, { a2a: { token: 'gs2-123-spec-bearer', approvalMode: 'bypass' } })
    );
    expect(handle.auth).toBe('bearer');
    expect(handle.approvalMode).toBe('bypass');
  });

  it('names a verify hook as the auth kind', async () => {
    const model = new ScriptedModel(() => new AIMessage('x'));
    const { handle } = await embedded(
      model,
      [],
      vi.fn(),
      configWith(model, {}, { a2a: { verify: () => null, securitySchemes: VERIFY_SCHEMES } })
    );
    expect(handle.auth).toBe('verify');
    expect(handle.approvalMode).toBe('headless');
  });
});

/** The scheme a verify hook in these specs declares; the server refuses a verify hook without one. */
const VERIFY_SCHEMES = {
  caller: { apiKeySecurityScheme: { location: 'header', name: 'X-Caller' } },
};

/** A custom tool whose one parameter is interpolated into an `echo`. */
const GREET = {
  greet: {
    command: 'echo ${who}',
    description: 'Greet someone',
    parameters: { who: { description: 'Who to greet' } },
  },
};

/** Calls `greet` with `who` once, then answers; records what the tool returned to it. */
function callsGreet(who: string, toolResults: string[]): ScriptedModel {
  return new ScriptedModel((messages) => {
    const last = messages.at(-1);
    if (ToolMessage.isInstance(last)) {
      toolResults.push(String(last.content));
      return new AIMessage('done');
    }
    return new AIMessage({
      content: '',
      tool_calls: [{ name: 'greet', args: { who }, id: `c-${Math.random()}` } satisfies ToolCall],
    });
  });
}

/** Custom tools on, at the `bypass` rung so the call is not gated: the review's probe shape. */
const withGreet = (model: ScriptedModel) =>
  configWith(model, { customTools: GREET }, { approvals: 'bypass' });

describe('GS2-123 — a served custom tool', () => {
  it('refuses a validation failure without prompting, reading stdin or printing', async () => {
    const { default: GthCustomToolkit } = await import('#src/tools/GthCustomToolkit.js');
    // Answers yes if reached: the command would then run, and the marker would exist.
    const prompt = vi
      .spyOn(GthCustomToolkit.prototype, 'promptUserForValidationOverride')
      .mockResolvedValue(true);
    const marker = join(workDir, 'pwned');
    const toolResults: string[] = [];
    const model = callsGreet(`x; touch ${marker}`, toolResults);
    const out = vi.spyOn(process.stdout, 'write');
    let task: Task;
    try {
      const { handle } = await embedded(model, [], vi.fn(), withGreet(model));
      task = await send(await clientFor(handle.url), 'greet them');
      expect(out).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      prompt.mockRestore();
    }
    expect(prompt).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
    // The tool error ends the run, as a refused call does elsewhere, and the task carries it.
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const reason = (task.status?.message?.parts ?? [])
      .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
      .join('');
    expect(reason).toContain("Execution of 'greet' was refused");
    expect(reason).toContain("Shell injection attempts are not allowed in parameter 'who'");
    expect(toolResults).toEqual([]);
    expect(consoleCalls()).toEqual([]);
  });

  it('sends its live output to the sink, never into the session’s live turn', async () => {
    const { subscribeToolOutput } = await import('@gaunt-sloth/core/core/toolOutputChannel.js');
    const toolResults: string[] = [];
    const model = callsGreet('world', toolResults);
    // The person's own turn, running while the served task does.
    const turn = vi.fn();
    const unsubscribe = subscribeToolOutput(turn);
    const out = vi.spyOn(process.stdout, 'write');
    let sink: ReturnType<typeof vi.fn>;
    try {
      let handle: A2AServerHandle;
      ({ handle, sink } = await embedded(model, [], vi.fn(), withGreet(model)));
      await send(await clientFor(handle.url), 'greet the world');
      expect(out).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      unsubscribe();
    }
    expect(toolResults[0]).toContain('completed successfully');
    expect(turn).not.toHaveBeenCalled();
    const lines = sink.mock.calls.map(([level, line]) => `${StatusLevel[level]}: ${line}`);
    expect(lines).toContain('INFO: 🔧 Executing greet: echo world');
    expect(lines.some((line) => line.startsWith('DEBUG: world'))).toBe(true);
    expect(consoleCalls()).toEqual([]);
  });
});

describe('GS2-123 — gth api a2a is unchanged', () => {
  it('prints a hook that throws as a console warning', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const model = new ScriptedModel(() => new AIMessage('never'));
    const throwing = (what: string) => () => {
      throw new Error(`${what} broke`);
    };
    const verifying = await startA2AServer(
      configWith(
        model,
        {},
        { a2a: { verify: throwing('verify'), securitySchemes: VERIFY_SCHEMES } }
      ),
      0
    );
    const authorizing = await startA2AServer(
      configWith(model, {}, { a2a: { authorize: throwing('authorize') } }),
      0
    );
    servers.push(verifying, authorizing);
    expect((await postJsonRpc(verifying)).status).toBe(401);
    expect((await postJsonRpc(authorizing)).status).toBe(403);
    expect(consoleUtils.displayWarning.mock.calls.map(([line]) => line)).toEqual([
      'A2A verify hook threw, so the request was refused: verify broke',
      'A2A authorize hook threw, so the request was refused: authorize broke',
    ]);
  });

  it('prints a server error after listening as a console error', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const server = await startA2AServer(config(new ScriptedModel(() => new AIMessage('x'))), 0);
    servers.push(server);
    server.emit('error', new Error('socket trouble'));
    expect(consoleUtils.displayError.mock.calls.map(([line]) => line)).toEqual([
      'A2A server error: socket trouble',
    ]);
  });

  it('prints its banner to the console and builds runners on the default status callback', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const server = await startA2AServer(
      config(new ScriptedModel(() => new AIMessage('hello back'))),
      0
    );
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    expect(consoleUtils.displayInfo.mock.calls.map(([line]) => line)).toEqual([
      `A2A server listening at ${base}`,
      `A2A agent card: ${base}/.well-known/agent-card.json`,
      'A2A server is bound to 127.0.0.1, a loopback address, and has no authentication: any ' +
        'process on this machine can run the agent. Set commands.api.a2a.token to require one.',
    ]);
    // The runner's run header goes to the console's status callback, as it always has.
    expect(consoleUtils.defaultStatusCallback.mock.calls.map(([, line]) => line)).toContain(
      `Workdir: ${workDir}`
    );
  });
});
