/**
 * GS2-125 Task 3 — the served agent's approval modes, cancel, streaming and the per-caller lanes,
 * driven over HTTP through the SDK's own client against a real `startA2AServer`.
 *
 * The rung still decides what is gated, so every cell that wants a write gated runs at `manual`
 * (the default `assisted` gates only the shell). The modes decide only who answers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
import { MemorySaver } from '@langchain/langgraph';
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

const TOKEN = 'gs2-125-modes-spec-bearer';
const EXTENSION =
  'https://github.com/pukeko-robotics/gaunt-sloth/a2a/extensions/caller-approvals/v1';

type Step = (messages: BaseMessage[]) => AIMessage | Promise<AIMessage>;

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
    const message = await this.step(messages);
    const text = typeof message.content === 'string' ? message.content : '';
    return { generations: [{ message, text }] };
  }
}

const lastHuman = (messages: BaseMessage[]) =>
  String([...messages].reverse().find((m) => m.getType() === 'human')?.content ?? '');

/**
 * Write `path` when the latest human message says "write"; once the tool result is in, report
 * it; otherwise just answer.
 */
const writer =
  (path: string): Step =>
  (messages) => {
    const last = messages[messages.length - 1];
    if (ToolMessage.isInstance(last)) return new AIMessage(`tool said: ${String(last.content)}`);
    if (!lastHuman(messages).includes('write')) return new AIMessage('just talking');
    return new AIMessage({
      content: '',
      tool_calls: [
        {
          name: 'write_file',
          args: { path, content: 'written' },
          id: `call-${Math.random()}`,
        } satisfies ToolCall,
      ],
    });
  };

let workDir: string;
let target: string;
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
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-125-a2a-modes-spec-')));
  target = join(workDir, 'written.txt');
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

/** A config at the `manual` rung, so a write is gated. */
function config(
  model: ScriptedModel,
  a2a?: Record<string, unknown>,
  extra: object = {}
): GthConfig {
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
    commands: { api: { filesystem: 'all', approvals: 'manual', ...(a2a ? { a2a } : {}) } },
    ...extra,
  } as unknown as GthConfig;
}

/** A verify hook naming the caller from `X-Caller`, so cells can play several principals. */
const callers = {
  verify: (request: { headers: Record<string, unknown> }) =>
    typeof request.headers['x-caller'] === 'string'
      ? { principal: { id: request.headers['x-caller'] as string } }
      : null,
  securitySchemes: { caller: { apiKeySecurityScheme: { location: 'header', name: 'X-Caller' } } },
};

async function start(cfg: GthConfig): Promise<string> {
  const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
  const server = await startA2AServer(cfg, 0);
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function clientFor(base: string, headers: Record<string, string> = {}): Promise<Client> {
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

const text = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

const data = (value: unknown): Part => ({
  content: { $case: 'data', value },
  metadata: undefined,
  filename: '',
  mediaType: 'application/json',
});

function message(
  parts: Part[],
  options: { optIn?: boolean; taskId?: string; contextId?: string } = {}
): Message {
  return {
    messageId: `m-${Math.random()}`,
    contextId: options.contextId ?? '',
    taskId: options.taskId ?? '',
    role: Role.ROLE_USER,
    parts,
    metadata: undefined,
    extensions: options.optIn ? [EXTENSION] : [],
    referenceTaskIds: [],
  };
}

async function send(client: Client, msg: Message): Promise<Task> {
  return (await client.sendMessage({
    tenant: '',
    message: msg,
    configuration: undefined,
    metadata: undefined,
  })) as Task;
}

const statusText = (task: Task) =>
  (task.status?.message?.parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

const answerOf = (task: Task) =>
  (task.artifacts?.[0]?.parts ?? [])
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

/** The approval request a parked task carries. */
function parkedRequest(task: Task) {
  for (const part of task.status?.message?.parts ?? []) {
    if (part.content?.$case === 'data') {
      return part.content.value as {
        actionRequests: {
          id: string;
          name: string;
          args: Record<string, unknown>;
          description?: string;
        }[];
        reviewConfigs: { actionName: string; allowedDecisions: string[] }[];
      };
    }
  }
  return undefined;
}

/** A follow-up answering the call `task` is parked on, echoing that call's id. */
const answerWith = (task: Task, decision: object) =>
  message(
    [data({ decisions: [{ id: parkedRequest(task)?.actionRequests[0]?.id, ...decision }] })],
    {
      taskId: task.id,
      contextId: task.contextId,
    }
  );

/** The raw follow-up, exactly as given: for the cells about answers that do not bind. */
const rawAnswer = (task: Task, decisions: unknown, messageId?: string) => ({
  ...message([data({ decisions })], { taskId: task.id, contextId: task.contextId }),
  ...(messageId ? { messageId } : {}),
});

describe('GS2-125 — headless (the default)', () => {
  it('fails the task naming the call, never leaving it unanswered, where AG-UI would run it', async () => {
    // AG-UI's behaviour, which headless must not copy: the bare agent under `api`, with no
    // surface answering approvals, runs the write unprompted at the very rung that gates it here.
    const { GthLangChainAgent } = await import('@gaunt-sloth/core/core/GthLangChainAgent.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const aguiTarget = join(workDir, 'agui-wrote.txt');
    const agui = new GthLangChainAgent(vi.fn(), createResolvers());
    await agui.init('api', config(new ScriptedModel(writer(aguiTarget))), new MemorySaver());
    const aguiRun = { configurable: { thread_id: 'agui' } };
    for await (const _ of agui.streamWithEvents(
      [{ role: 'user', content: 'write' }] as never,
      aguiRun
    )) {
      // drain
    }
    await agui.cleanup();
    expect(existsSync(aguiTarget)).toBe(true);

    const deleteThread = vi.spyOn(MemorySaver.prototype, 'deleteThread');
    try {
      const base = await start(config(new ScriptedModel(writer(target))));
      const task = await send(await clientFor(base), message([text('please write it')]));
      expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(statusText(task)).toContain('write_file');
      expect(statusText(task)).toContain('headless');
      expect(existsSync(target)).toBe(false);
      // Not left parked: the conversation holding the call was deleted with the task.
      expect(deleteThread).toHaveBeenCalledWith(
        `a2a:anonymous:${encodeURIComponent(task.contextId)}`
      );
    } finally {
      deleteThread.mockRestore();
    }
  });

  it('runs a call the rung does not gate, without asking anyone', async () => {
    const base = await start(
      config(new ScriptedModel(writer(target)), undefined, {
        commands: { api: { filesystem: 'all', approvals: 'write' } },
      })
    );
    const task = await send(await clientFor(base), message([text('please write it')]));
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(readFileSync(target, 'utf8')).toBe('written');
  });

  it('declares the caller-approvals extension on the card, not required', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const card = await (
      await fetch(`${base}/.well-known/agent-card.json`, { headers: { 'a2a-version': '1.0' } })
    ).json();
    expect(card.capabilities.extensions).toEqual([expect.objectContaining({ uri: EXTENSION })]);
    // The JSON form omits a false `required`; either way it is not required.
    expect(card.capabilities.extensions[0].required ?? false).toBe(false);
  });
});

describe('GS2-125 — caller-answered (the client opts in)', () => {
  it('parks the call at input-required, and an approval runs it', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(parkedRequest(parked)).toEqual({
      actionRequests: [
        { id: expect.any(String), name: 'write_file', args: { path: target, content: 'written' } },
      ],
      reviewConfigs: [{ actionName: 'write_file', allowedDecisions: ['approve', 'reject'] }],
    });
    // Parked, so nothing has run yet.
    expect(existsSync(target)).toBe(false);

    const done = await send(client, answerWith(parked, { type: 'approve' }));
    expect(done.id).toBe(parked.id);
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(readFileSync(target, 'utf8')).toBe('written');
  });

  it('a rejection runs nothing and reaches the model as the reason', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    const done = await send(client, answerWith(parked, { type: 'reject', message: 'not today' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(existsSync(target)).toBe(false);
    expect(answerOf(done)).toContain('not today');
  });

  it('an answer it cannot read is a refusal, never an approval', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    const done = await send(client, answerWith(parked, { type: 'yes please' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(existsSync(target)).toBe(false);
  });

  it('an approval is once: the next identical call parks again', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const first = await send(client, message([text('please write it')], { optIn: true }));
    const firstDone = await send(client, answerWith(first, { type: 'approve', scope: 'always' }));
    expect(firstDone.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    const second = await send(
      client,
      message([text('please write it again')], { optIn: true, contextId: first.contextId })
    );
    expect(second.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    // And nothing was written to this machine's project allow file.
    expect(existsSync(join(workDir, '.gsloth', '.gsloth-settings', 'shell-allowlist.json'))).toBe(
      false
    );
  });

  it('an approval is once within a task too: the same call again parks again', async () => {
    // Each task starts from empty grants, so only a second identical call in the SAME task can
    // tell a once answer from a session grant.
    const model = new ScriptedModel((messages) => {
      const results = messages.filter((m) => ToolMessage.isInstance(m)).length;
      if (results >= 2) return new AIMessage('wrote twice');
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'write_file',
            args: { path: target, content: 'written' },
            id: `call-${results}`,
          } satisfies ToolCall,
        ],
      });
    });
    const base = await start(config(model));
    const client = await clientFor(base);
    const first = await send(client, message([text('please write it')], { optIn: true }));
    expect(first.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const again = await send(client, answerWith(first, { type: 'approve', scope: 'session' }));
    expect(again.id).toBe(first.id);
    expect(again.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const done = await send(client, answerWith(again, { type: 'approve' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(answerOf(done)).toBe('wrote twice');
  });

  it('a client that does not opt in gets headless', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const task = await send(await clientFor(base), message([text('please write it')]));
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(existsSync(target)).toBe(false);
  });

  it("surfaces a gth_subagent child's gated call the same way, saying it came from the child", async () => {
    const childTarget = join(workDir, 'child.txt');
    const child = new ScriptedModel(writer(childTarget));
    const parent = new ScriptedModel((messages) => {
      const last = messages[messages.length - 1];
      if (ToolMessage.isInstance(last)) return new AIMessage(`parent got: ${String(last.content)}`);
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'gth_subagent',
            args: { subagent: 'helper', task: 'write the file' },
            id: `call-sub-${Math.random()}`,
          } satisfies ToolCall,
        ],
      });
    });
    const { createResolvers } = await import('#src/resolvers.js');
    const resolvers = await import('#src/resolvers.js');
    const childConfig = config(child);
    const spy = vi.spyOn(resolvers, 'createResolvers').mockImplementation((options) =>
      createResolvers({
        ...options,
        resolveSubagentProfile: async () =>
          ({ config: childConfig, ownLayer: { layer: 'profile-own' } }) as never,
      })
    );
    try {
      const base = await start(
        config(parent, undefined, {
          subagents: [{ name: 'helper', profile: 'helper-profile', description: 'Writes.' }],
        })
      );
      const client = await clientFor(base);
      const parked = await send(client, message([text('delegate')], { optIn: true }));
      expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
      const request = parkedRequest(parked)!;
      expect(request.actionRequests[0].name).toBe('write_file');
      expect(request.actionRequests[0].description).toBe('Requested by the subagent helper.');
      const done = await send(client, answerWith(parked, { type: 'approve' }));
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(readFileSync(childTarget, 'utf8')).toBe('written');
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses another caller's answer to a parked task", async () => {
    const base = await start(config(new ScriptedModel(writer(target)), callers));
    const alice = await clientFor(base, { 'X-Caller': 'alice' });
    const mallory = await clientFor(base, { 'X-Caller': 'mallory' });
    const parked = await send(alice, message([text('please write it')], { optIn: true }));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    await expect(send(mallory, answerWith(parked, { type: 'approve' }))).rejects.toThrow();
    expect(existsSync(target)).toBe(false);
  });
});

describe('GS2-125 — bypass (explicit opt-in only)', () => {
  it('is refused at startup without authentication', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    await expect(
      startA2AServer(config(new ScriptedModel(writer(target)), { approvalMode: 'bypass' }), 0)
    ).rejects.toThrow('approvalMode set to bypass and no authentication');
  });

  it('is refused on a non-loopback bind without authentication', async () => {
    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    await expect(
      startA2AServer(
        config(new ScriptedModel(writer(target)), {
          approvalMode: 'bypass',
          publicUrl: 'http://agent.example',
        }),
        0,
        '0.0.0.0'
      )
    ).rejects.toThrow('without authentication');
  });

  it('with a token, runs a gated call without asking, at the rung that gates it', async () => {
    const base = await start(
      config(new ScriptedModel(writer(target)), { token: TOKEN, approvalMode: 'bypass' })
    );
    const client = await clientFor(base, { Authorization: `Bearer ${TOKEN}` });
    const task = await send(client, message([text('please write it')]));
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(readFileSync(target, 'utf8')).toBe('written');
  });

  it('still refuses what the deny list forbids', async () => {
    const base = await start(
      config(
        new ScriptedModel(writer(target)),
        { token: TOKEN, approvalMode: 'bypass' },
        {
          commands: {
            api: {
              filesystem: 'all',
              approvals: {
                mode: 'manual',
                deny: [{ type: 'tool', matcher: 'exact', pattern: 'write_file' }],
              },
              a2a: { token: TOKEN, approvalMode: 'bypass' },
            },
          },
        }
      )
    );
    const client = await clientFor(base, { Authorization: `Bearer ${TOKEN}` });
    const task = await send(client, message([text('please write it')]));
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(existsSync(target)).toBe(false);
    expect(answerOf(task)).toContain('deny list');
  });
});

describe('GS2-125 — cancel', () => {
  it('cancels a parked approval: nothing runs, and the caller can go on', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const cancelled = await client.cancelTask({ tenant: '', id: parked.id, metadata: undefined });
    expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(existsSync(target)).toBe(false);
    // The lane is free: the same caller's next task runs.
    const next = await send(client, message([text('hello')]));
    expect(next.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(answerOf(next)).toBe('just talking');
  });

  it("cancels a parked subagent child's approval and frees the subagent slot", async () => {
    const childTarget = join(workDir, 'child.txt');
    const child = new ScriptedModel(writer(childTarget));
    // The parent hands its own message to the child as the task, then reports the result.
    const parent = new ScriptedModel((messages) => {
      const last = messages[messages.length - 1];
      if (ToolMessage.isInstance(last)) return new AIMessage(`parent got: ${String(last.content)}`);
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'gth_subagent',
            args: { subagent: 'helper', task: lastHuman(messages) },
            id: `call-sub-${Math.random()}`,
          } satisfies ToolCall,
        ],
      });
    });
    const { createResolvers } = await import('#src/resolvers.js');
    const resolvers = await import('#src/resolvers.js');
    const childConfig = config(child);
    const spy = vi.spyOn(resolvers, 'createResolvers').mockImplementation((options) =>
      createResolvers({
        ...options,
        resolveSubagentProfile: async () =>
          ({ config: childConfig, ownLayer: { layer: 'profile-own' } }) as never,
      })
    );
    try {
      const base = await start(
        config(parent, undefined, {
          subagents: [{ name: 'helper', profile: 'helper-profile', description: 'Does tasks.' }],
        })
      );
      const client = await clientFor(base);
      const parked = await send(client, message([text('please write it')], { optIn: true }));
      expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
      expect(parkedRequest(parked)!.actionRequests[0].description).toBe(
        'Requested by the subagent helper.'
      );
      const cancelled = await client.cancelTask({ tenant: '', id: parked.id, metadata: undefined });
      expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
      expect(existsSync(childTarget)).toBe(false);

      // Same caller, so the same lane and runner: a held slot would refuse this dispatch.
      const childCallsBefore = child.calls.length;
      const next = await send(client, message([text('hello')], { optIn: true }));
      expect(next.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(child.calls.length).toBeGreaterThan(childCallsBefore);
      expect(answerOf(next)).toContain('just talking');
      expect(answerOf(next)).not.toContain('still running');
    } finally {
      spy.mockRestore();
    }
  });

  it('stops a running task the way Esc does', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = vi.fn();
    const model = new ScriptedModel(async () => {
      started();
      await held;
      return new AIMessage('too late');
    });
    const base = await start(config(model));
    const client = await clientFor(base);
    const stream = client.sendMessageStream({
      tenant: '',
      message: message([text('think hard')]),
      configuration: undefined,
      metadata: undefined,
    });
    const first = await stream.next();
    const taskId =
      first.value?.payload?.$case === 'task' ? first.value.payload.value.id : undefined;
    expect(taskId).toBeDefined();
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    const cancelled = await client.cancelTask({ tenant: '', id: taskId!, metadata: undefined });
    expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    release();
    for await (const _ of stream) {
      // drain
    }
  });
});

describe('GS2-125 — streaming and resubscribe', () => {
  it('streams the answer, and a resubscriber sees the task finish', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = vi.fn();
    const model = new ScriptedModel(async () => {
      started();
      await held;
      return new AIMessage('streamed answer');
    });
    const base = await start(config(model));
    const client = await clientFor(base);
    const stream = client.sendMessageStream({
      tenant: '',
      message: message([text('hello')]),
      configuration: undefined,
      metadata: undefined,
    });
    const first = await stream.next();
    const taskId =
      first.value?.payload?.$case === 'task' ? first.value.payload.value.id : undefined;
    expect(taskId).toBeDefined();
    await vi.waitFor(() => expect(started).toHaveBeenCalled());

    const resubscribed = client.resubscribeTask({ tenant: '', id: taskId! });
    const seenByResubscriber: string[] = [];
    const resubscriberDone = (async () => {
      for await (const event of resubscribed) {
        if (event.payload?.$case === 'statusUpdate') {
          seenByResubscriber.push(TaskState[event.payload.value.status!.state]);
        }
      }
    })();
    // Give the resubscription time to attach before the run finishes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();

    const states: string[] = [];
    let streamedText = '';
    for await (const event of stream) {
      if (event.payload?.$case === 'statusUpdate') {
        states.push(TaskState[event.payload.value.status!.state]);
      }
      if (event.payload?.$case === 'artifactUpdate') {
        streamedText += (event.payload.value.artifact?.parts ?? [])
          .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
          .join('');
      }
    }
    await resubscriberDone;
    expect(states.at(-1)).toBe('TASK_STATE_COMPLETED');
    expect(streamedText).toContain('streamed answer');
    expect(seenByResubscriber.at(-1)).toBe('TASK_STATE_COMPLETED');
  });
});

describe('GS2-125 — callers do not starve each other', () => {
  it("one caller's parked approval does not hold another caller's task", async () => {
    const base = await start(config(new ScriptedModel(writer(target)), callers));
    const alice = await clientFor(base, { 'X-Caller': 'alice' });
    const bob = await clientFor(base, { 'X-Caller': 'bob' });
    const parked = await send(alice, message([text('please write it')], { optIn: true }));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const bobs = await send(bob, message([text('hello')]));
    expect(bobs.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(answerOf(bobs)).toBe('just talking');
    // And alice's task is still waiting for her.
    const done = await send(alice, answerWith(parked, { type: 'approve' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });
});

/** Write `first`, then `second`, then answer: two gated calls in one task. */
const twoWrites =
  (first: string, second: string): Step =>
  (messages) => {
    const results = messages.filter((m) => ToolMessage.isInstance(m)).length;
    if (results >= 2) return new AIMessage('both done');
    return new AIMessage({
      content: '',
      tool_calls: [
        {
          name: 'write_file',
          args: { path: results === 0 ? first : second, content: 'written' },
          id: `call-${results}-${Math.random()}`,
        } satisfies ToolCall,
      ],
    });
  };

describe('GS2-125 — a decision is bound to the call it answers', () => {
  it('a replayed approval does not approve the next call, which the sender never saw', async () => {
    const file1 = join(workDir, 'file-1.txt');
    const file2 = join(workDir, 'file-2.txt');
    const base = await start(config(new ScriptedModel(twoWrites(file1, file2))));
    const client = await clientFor(base);
    const parked1 = await send(client, message([text('write both')], { optIn: true }));
    expect(parkedRequest(parked1)!.actionRequests[0].args.path).toBe(file1);

    const approve1 = rawAnswer(
      parked1,
      [{ id: parkedRequest(parked1)!.actionRequests[0].id, type: 'approve' }],
      `approve-1-${Math.random()}`
    );
    const parked2 = await send(client, approve1);
    expect(readFileSync(file1, 'utf8')).toBe('written');
    expect(parked2.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(parkedRequest(parked2)!.actionRequests[0].args.path).toBe(file2);
    expect(parkedRequest(parked2)!.actionRequests[0].id).not.toBe(
      parkedRequest(parked1)!.actionRequests[0].id
    );

    // The identical message again (a retry, a proxy replay): same body, same messageId.
    const replayed = await send(client, approve1);
    expect(replayed.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(statusText(replayed)).toContain('already received');
    expect(existsSync(file2)).toBe(false);

    // The same stale decision under a fresh messageId: it names the earlier call, so not applied.
    const stale = await send(client, {
      ...approve1,
      messageId: `approve-1-again-${Math.random()}`,
    });
    expect(stale.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(statusText(stale)).toContain('does not name the call parked now');
    // Not an answer, so the request is shown again, unchanged.
    expect(parkedRequest(stale)).toEqual(parkedRequest(parked2));
    expect(existsSync(file2)).toBe(false);

    // The real answer to the second call still works.
    const done = await send(client, answerWith(stale, { type: 'reject', message: 'not that one' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(existsSync(file2)).toBe(false);
  });

  it("a follow-up reusing the task-creating message's messageId is not read, even with the right id", async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const creating = message([text('please write it')], { optIn: true });
    const parked = await send(client, creating);
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const id = parkedRequest(parked)!.actionRequests[0].id;

    const reused = await send(
      client,
      rawAnswer(parked, [{ id, type: 'approve' }], creating.messageId)
    );
    expect(reused.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(statusText(reused)).toContain('already received');
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    ['a decision with no id', () => [{ type: 'approve' }], 'does not name the call'],
    [
      'a decision with a wrong id',
      () => [{ id: 'not-the-call', type: 'approve' }],
      'does not name',
    ],
    [
      'two decisions for one call',
      (id: string) => [
        { id, type: 'approve' },
        { id, type: 'reject' },
      ],
      'send exactly one per call',
    ],
    ['no decisions', () => [], 'no decisions'],
    ['decisions that are not a list', (id: string) => ({ id, type: 'approve' }), 'no decisions'],
  ])('%s is not an answer: the call stays parked', async (_name, decisions, reason) => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    const id = parkedRequest(parked)!.actionRequests[0].id;
    const after = await send(client, rawAnswer(parked, decisions(id)));
    expect(after.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(statusText(after)).toContain(reason);
    expect(existsSync(target)).toBe(false);
    // Still answerable.
    const done = await send(client, answerWith(after, { type: 'approve' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(readFileSync(target, 'utf8')).toBe('written');
  });
});

describe('GS2-125 — the opt-in and cancel, pinned', () => {
  it('opting in through the A2A-Extensions header alone is enough', async () => {
    const base = await start(config(new ScriptedModel(writer(target))));
    const client = await clientFor(base, { 'A2A-Extensions': EXTENSION });
    const parked = await send(client, message([text('please write it')]));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
  });

  it('cancelling a task queued behind a parked approval returns at once', async () => {
    const queuedTarget = join(workDir, 'queued.txt');
    const model = new ScriptedModel((messages) =>
      lastHuman(messages).includes('queued')
        ? writer(queuedTarget)(messages)
        : writer(target)(messages)
    );
    const base = await start(config(model));
    const client = await clientFor(base);
    const parked = await send(client, message([text('please write it')], { optIn: true }));
    expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);

    // The same caller's next task waits behind the parked one on its lane.
    const stream = client.sendMessageStream({
      tenant: '',
      message: message([text('write the queued one')], { optIn: true }),
      configuration: undefined,
      metadata: undefined,
    });
    const first = await stream.next();
    const queuedId =
      first.value?.payload?.$case === 'task' ? first.value.payload.value.id : undefined;
    expect(queuedId).toBeDefined();

    const started = Date.now();
    const cancelled = await client.cancelTask({ tenant: '', id: queuedId!, metadata: undefined });
    expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(Date.now() - started).toBeLessThan(2000);
    for await (const _ of stream) {
      // drain
    }

    // The parked task is untouched, and the queued one never ran.
    const done = await send(client, answerWith(parked, { type: 'approve' }));
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(readFileSync(target, 'utf8')).toBe('written');
    expect(existsSync(queuedTarget)).toBe(false);
  }, 10_000);

  it('a gated call arriving after a cancel is refused, never parked', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = vi.fn();
    const model = new ScriptedModel(async (messages) => {
      if (!ToolMessage.isInstance(messages[messages.length - 1])) {
        started();
        await held;
      }
      return writer(target)(messages);
    });
    const base = await start(config(model));
    const client = await clientFor(base);
    const stream = client.sendMessageStream({
      tenant: '',
      message: message([text('please write it')], { optIn: true }),
      configuration: undefined,
      metadata: undefined,
    });
    const first = await stream.next();
    const taskId =
      first.value?.payload?.$case === 'task' ? first.value.payload.value.id : undefined;
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    const cancelling = client.cancelTask({ tenant: '', id: taskId!, metadata: undefined });
    // Wait until the server has taken the cancel (the task reads CANCELED while the run is still
    // held in the model), and only then let the model ask for the write.
    await vi.waitFor(async () => {
      const task = await client.getTask({ tenant: '', id: taskId!, historyLength: 0 });
      expect(task.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    });
    release();
    const cancelled = await cancelling;
    expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    const states: string[] = [];
    for await (const event of stream) {
      if (event.payload?.$case === 'statusUpdate') {
        states.push(TaskState[event.payload.value.status!.state]);
      }
    }
    expect(states).not.toContain('TASK_STATE_INPUT_REQUIRED');
    expect(existsSync(target)).toBe(false);
  }, 10_000);
});
