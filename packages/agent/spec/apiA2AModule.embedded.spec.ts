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

async function embedded(
  model: ScriptedModel,
  events: ServedTaskEvent[] = [],
  sink = vi.fn()
): Promise<{ handle: A2AServerHandle; sink: typeof sink }> {
  const { startA2AServerHandle } = await import('#src/modules/apiA2AModule.js');
  const handle = await startA2AServerHandle(config(model), 0, '127.0.0.1', {
    statusCallback: sink,
    onTaskEvent: (event) => events.push(event),
  });
  servers.push(handle.server);
  return { handle, sink };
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
      await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(['started', 'cancelled']));
    } finally {
      release();
      await drained;
    }
  });
});

describe('GS2-123 — gth api a2a is unchanged', () => {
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
