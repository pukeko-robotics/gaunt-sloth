/**
 * GS2-125 Task 4 — `gth api a2a` end to end, over real HTTP with the SDK's own client.
 *
 * ## Two halves, because of what a spawned server can be made to do
 *
 * **The spawned half** runs the real `gaunt-sloth-api a2a` bin as a separate process, with a config
 * file, the `fake` provider and a token given by `fromCommand`: the card fetch, a plain task,
 * streaming, cancel, a v0.3 request as an ADK agent sends it, and a gth session's `a2aAgents` tool
 * authenticating with a `headers` reference (`fromEnv`, then `fromCommand`). Nothing in the test
 * process touches the server but HTTP.
 *
 * **The in-process half** covers caller-answered approve and reject through a gth `a2aAgents` tool.
 * Those need a served model that asks for a gated tool, and the `fake` provider only replays text,
 * so the server is `startA2AServer` in this process with a scripted model. It still listens on a
 * real socket and is reached only by HTTP, through the SDK client the `a2aAgents` tool uses; it is
 * not the in-process transport.
 *
 * ## Hermetic and key-free
 *
 * As `apiBin.spec.ts`: the child's `HOME`/`USERPROFILE` point at an empty temp dir, `INIT_CWD` is
 * dropped, `allowedTools: []` keeps the served agent from resolving tools, the port is one the OS
 * reports free (the bin refuses `--port 0`) and the banner confirms, and a child is SIGKILLed and
 * waited out before its directories are removed. Every secret command is `node -e`, so no cell depends on a keyring.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { Role, TaskState, type Message, type Task } from '@a2a-js/sdk';
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  type Client,
} from '@a2a-js/sdk/client';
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

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(here, '..', 'cli.js'); // packages/agent/cli.js — the `gaunt-sloth-api` bin

const BOOT_TIMEOUT_MS = 25000;
const CELL_TIMEOUT_MS = 60000;
const EXIT_TIMEOUT_MS = 5000;
const CLEANUP_TIMEOUT_MS = 30000;
/** The cancel cell's model wait, and the bound its cancel must return inside. */
const MODEL_WAIT_MS = 30000;
const STOPPED_WITHIN_MS = 10000;
const BANNER = /A2A server listening at http:\/\/127\.0\.0\.1:(\d+)/;
const ENV_NAME = 'GS2_125_E2E_AGENT_AUTHORIZATION';
const SERVED_ENV_NAME = 'GS2_125_E2E_SERVED_TOKEN';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A port nothing is listening on, straight from the OS (the bin refuses `--port 0`). */
function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.on('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolvePort(port) : rejectPort(new Error('no port assigned'))));
    });
  });
}

/** A `fromCommand` that prints `value`, portable to every CI cell (no shell, no keyring). */
const printing = (value: string) => [
  process.execPath,
  '-e',
  `process.stdout.write(${JSON.stringify(value)})`,
];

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

function baseConfig(model: BaseChatModel, extra: object): GthConfig {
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

async function sdkClient(base: string, headers: Record<string, string> = {}): Promise<Client> {
  const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
  const fetchImpl = fetchWithHeaders(headers);
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
      transports: [new JsonRpcTransportFactory({ fetchImpl })],
    })
  );
  return factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
}

const userMessage = (value: string): Message => ({
  messageId: `m-${Math.random()}`,
  contextId: '',
  taskId: '',
  role: Role.ROLE_USER,
  parts: [{ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: '' }],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
});

const answerOf = (task: Task) =>
  (task.artifacts?.[0]?.parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

/** The text one streamed artifact update carries. */
const textOf = (update: { artifact?: { parts?: Task['artifacts'][number]['parts'] } }) =>
  (update.artifact?.parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

/**
 * A `gth code` session whose model asks the remote agent once, with this `a2aAgents` entry. Every
 * call this session itself is asked about is approved, except as `answer` says for a remote one.
 */
async function callingSession(
  entry: Record<string, unknown>,
  answer: (p: PendingToolInterrupt) => 'approve' | 'reject' = () => 'approve',
  approvals: string = 'assisted'
) {
  const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
  const { createResolvers } = await import('#src/resolvers.js');
  const model = new ScriptedModel(callOnce('a2a_agent_remote', { message: 'please write it' }));
  const runner = new GthAgentRunner(vi.fn(), createResolvers());
  await runner.init(
    'code',
    baseConfig(model, {
      approvals,
      builtInTools: { run_shell_command: false },
      a2aAgents: { remote: { agentId: 'remote', ...entry } },
    }),
    new MemorySaver()
  );
  const asked: PendingToolInterrupt[] = [];
  runner.setToolApprovalCallback(async (pending) => {
    asked.push(pending);
    const type = pending.origin ? answer(pending) : 'approve';
    return type === 'approve'
      ? { type, scope: 'once' }
      : { type, message: 'refused by the caller' };
  });
  return { runner, model, asked };
}

/** What the calling session's model was handed back from its `a2a_agent_remote` call. */
const toolResultOf = (model: ScriptedModel) =>
  String(
    model.calls
      .flat()
      .filter((m) => ToolMessage.isInstance(m))
      .at(-1)?.content ?? ''
  );

let workDir: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  const { clearSecretCache } = await import('@gaunt-sloth/core/config/secretRef.js');
  clearSecretCache();
  priorProjectDir = peekProjectDir();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-125-e2e-')));
  priorInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = workDir;
  setProjectDir(workDir);
});

afterEach(() => {
  delete process.env[ENV_NAME];
  delete process.env[SERVED_ENV_NAME];
  if (priorInitCwd === undefined) delete process.env.INIT_CWD;
  else process.env.INIT_CWD = priorInitCwd;
  setProjectDir(priorProjectDir);
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('GS2-125 e2e — the gaunt-sloth-api a2a bin, over HTTP', () => {
  const children: { child: ChildProcess; gone: Promise<void> }[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    const failures: string[] = [];
    for (const { child, gone } of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      const outcome = await Promise.race([gone.then(() => 'gone'), sleep(EXIT_TIMEOUT_MS)]);
      if (outcome !== 'gone') failures.push(`the server (pid ${child.pid}) did not exit`);
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (err) {
        failures.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join('\n'));
  }, CLEANUP_TIMEOUT_MS);

  /**
   * Spawn `gaunt-sloth-api a2a` on a free port, with a config with the `fake` provider and a token given by
   * `fromCommand`, and return its base URL once the banner names the port.
   */
  async function serve(token: string, responses: string[], sleepMs = 0): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'gs2-125-e2e-served-'));
    const home = mkdtempSync(join(tmpdir(), 'gs2-125-e2e-home-'));
    tempDirs.push(dir, home);
    const configPath = join(dir, 'gth-fake.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        llm: { type: 'fake', responses, ...(sleepMs ? { sleep: sleepMs } : {}) },
        allowedTools: [],
        commands: { api: { a2a: { token: { fromCommand: printing(token) } } } },
      })
    );
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.INIT_CWD;
    const child = spawn(
      'node',
      [cliEntry, 'a2a', '--port', String(await freePort()), '--config', configPath],
      {
        cwd: dir,
        env,
      }
    );
    children.push({ child, gone: new Promise((done) => child.once('exit', () => done())) });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += String(chunk)));
    child.stderr?.on('data', (chunk) => (output += String(chunk)));
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`the server exited with code ${child.exitCode}; it said:\n${output}`);
      }
      const announced = BANNER.exec(output);
      if (announced) return `http://127.0.0.1:${announced[1]}`;
      await sleep(200);
    }
    throw new Error(`no banner within ${BOOT_TIMEOUT_MS}ms; the server said:\n${output}`);
  }

  it(
    'fetches the card, runs a plain task, and streams one, with the token',
    async () => {
      const base = await serve('e2e-plain-token', ['the served answer']);
      const client = await sdkClient(base, { Authorization: 'Bearer e2e-plain-token' });

      const card = await client.getAgentCard();
      expect(card.supportedInterfaces?.map((i) => i.url)).toContain(`${base}/a2a/jsonrpc`);
      expect(card.capabilities?.streaming).toBe(true);

      const task = (await client.sendMessage({
        tenant: '',
        message: userMessage('hello'),
        configuration: undefined,
        metadata: undefined,
      })) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(answerOf(task)).toBe('the served answer');

      const states: string[] = [];
      const updates: { text: string; append: boolean; lastChunk: boolean }[] = [];
      for await (const event of client.sendMessageStream({
        tenant: '',
        message: userMessage('again'),
        configuration: undefined,
        metadata: undefined,
      })) {
        if (event.payload?.$case === 'statusUpdate') {
          states.push(TaskState[event.payload.value.status!.state]);
        }
        if (event.payload?.$case === 'artifactUpdate') {
          const update = event.payload.value;
          updates.push({
            text: textOf(update),
            append: update.append,
            lastChunk: update.lastChunk,
          });
        }
      }
      expect(states.at(-1)).toBe('TASK_STATE_COMPLETED');
      // The answer streams as it is written: more than one text delta before the final chunk,
      // every delta after the first appended, and together they spell the answer.
      const deltas = updates.filter((u) => !u.lastChunk);
      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.slice(1).every((u) => u.append)).toBe(true);
      expect(deltas.map((u) => u.text).join('')).toBe('the served answer');
      // The final chunk replaces them with the whole answer.
      expect(updates.at(-1)).toEqual({ text: 'the served answer', append: false, lastChunk: true });
    },
    CELL_TIMEOUT_MS
  );

  it(
    'refuses the SDK client without the token, and with a wrong one',
    async () => {
      const base = await serve('e2e-refusal-token', ['never sent']);
      for (const headers of [{}, { Authorization: 'Bearer not-the-token' }]) {
        const client = await sdkClient(base, headers);
        await expect(
          client.sendMessage({
            tenant: '',
            message: userMessage('hello'),
            configuration: undefined,
            metadata: undefined,
          })
        ).rejects.toThrow();
      }
    },
    CELL_TIMEOUT_MS
  );

  it(
    'cancels a running task',
    async () => {
      // The fake model waits this long before each answer, which leaves the task running. The
      // cancel returns once the run has let go of its lane, so it returning well inside this wait
      // is what shows the run was stopped rather than left to finish behind a CANCELED status.
      const base = await serve('e2e-cancel-token', ['too late'], MODEL_WAIT_MS);
      const client = await sdkClient(base, { Authorization: 'Bearer e2e-cancel-token' });
      const stream = client.sendMessageStream({
        tenant: '',
        message: userMessage('take your time'),
        configuration: undefined,
        metadata: undefined,
      });
      const first = await stream.next();
      const taskId =
        first.value?.payload?.$case === 'task' ? first.value.payload.value.id : undefined;
      expect(taskId).toBeDefined();
      const cancelled = await Promise.race([
        client.cancelTask({ tenant: '', id: taskId!, metadata: undefined }),
        sleep(STOPPED_WITHIN_MS).then(() => 'the cancel waited on a run that kept going' as const),
      ]);
      expect(cancelled).not.toBe('the cancel waited on a run that kept going');
      expect((cancelled as Task).status?.state).toBe(TaskState.TASK_STATE_CANCELED);
      const states: string[] = [];
      let answered = '';
      for await (const event of stream) {
        if (event.payload?.$case === 'statusUpdate') {
          states.push(TaskState[event.payload.value.status!.state]);
        }
        if (event.payload?.$case === 'artifactUpdate') answered += textOf(event.payload.value);
      }
      expect(states).not.toContain('TASK_STATE_COMPLETED');
      expect(answered).not.toContain('too late');
      const after = await client.getTask({ tenant: '', id: taskId!, historyLength: 0 });
      expect(after.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    },
    CELL_TIMEOUT_MS
  );

  it(
    'completes a v0.3 request, as an ADK agent sends it, with the token',
    async () => {
      const base = await serve('e2e-legacy-token', ['the v0.3 answer']);
      // An ADK caller reads the card with no A2A-Version header and gets the v0.3 shape.
      const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
      expect(card.url).toBe(`${base}/a2a/jsonrpc`);
      const response = await fetch(card.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer e2e-legacy-token' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: 'adk-1',
              role: 'user',
              parts: [{ kind: 'text', text: 'hello from ADK' }],
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.result.status.state).toBe('completed');
      expect(JSON.stringify(body.result.artifacts)).toContain('the v0.3 answer');
    },
    CELL_TIMEOUT_MS
  );

  it(
    'a gth a2aAgents tool authenticates with a fromEnv header reference',
    async () => {
      const base = await serve('e2e-env-token', ['answered over fromEnv']);
      process.env[ENV_NAME] = 'Bearer e2e-env-token';
      const s = await callingSession({
        agentUrl: base,
        headers: { Authorization: { fromEnv: ENV_NAME } },
      });
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        expect(toolResultOf(s.model)).toContain('answered over fromEnv');
      } finally {
        await s.runner.cleanup();
      }
    },
    CELL_TIMEOUT_MS
  );

  it(
    'a gth a2aAgents tool authenticates with a fromCommand header reference',
    async () => {
      const base = await serve('e2e-command-token', ['answered over fromCommand']);
      const s = await callingSession({
        agentUrl: base,
        headers: { Authorization: { fromCommand: printing('Bearer e2e-command-token') } },
      });
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        expect(toolResultOf(s.model)).toContain('answered over fromCommand');
      } finally {
        await s.runner.cleanup();
      }
    },
    CELL_TIMEOUT_MS
  );

  it(
    'the same a2aAgents entry without the header is refused (the control)',
    async () => {
      const base = await serve('e2e-control-token', ['must not be answered']);
      const s = await callingSession({ agentUrl: base });
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        expect(toolResultOf(s.model)).toContain('Error communicating with agent');
        expect(toolResultOf(s.model)).not.toContain('must not be answered');
      } finally {
        await s.runner.cleanup();
      }
    },
    CELL_TIMEOUT_MS
  );
});

describe('GS2-125 e2e — caller-answered approvals through a gth a2aAgents tool', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
    );
  });

  /** A served gth at `manual`, its token by `fromEnv`, whose model writes `target`. */
  async function servedRemote(target: string): Promise<string> {
    process.env[SERVED_ENV_NAME] = 'e2e-approvals-token';
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const remote = baseConfig(
      new ScriptedModel(callOnce('write_file', { path: target, content: 'remote' })),
      {
        commands: {
          api: {
            filesystem: 'all',
            approvals: 'manual',
            a2a: { token: { fromEnv: SERVED_ENV_NAME } },
          },
        },
      }
    );
    const server = await startA2AServer(remote, 0);
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  it.each(['approve', 'reject'] as const)(
    'the remote call reaches the calling session, which answers %s',
    async (decision) => {
      const target = join(workDir, 'remote-wrote.txt');
      const agentUrl = await servedRemote(target);
      const s = await callingSession(
        {
          agentUrl,
          headers: { Authorization: { fromCommand: printing('Bearer e2e-approvals-token') } },
        },
        () => decision,
        'manual'
      );
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        const remote = s.asked.find((p) => p.origin?.kind === 'remote-agent');
        expect(remote?.name).toBe('write_file');
        expect(remote?.origin?.name).toBe('remote');
        if (decision === 'approve') {
          expect(readFileSync(target, 'utf8')).toBe('remote');
        } else {
          expect(existsSync(target)).toBe(false);
          expect(toolResultOf(s.model)).toContain('refused by the caller');
        }
      } finally {
        await s.runner.cleanup();
      }
    },
    CELL_TIMEOUT_MS
  );
});
