/**
 * GS2-125 Task 2 review C1 — a served run's `gth_subagent` child is gated like its parent.
 *
 * Under `gth api a2a` the served agent runs as `api` with `answersApprovals: true`. A child built
 * from the command alone would be `api` without the option, whose interrupt set is the shell only,
 * so the child's writes would run unprompted and the task would end COMPLETED. These cells drive a
 * real `startA2AServer` over HTTP, with the production resolvers; only the child profile lookup is
 * stubbed, to hand the child a scripted model.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Role, TaskState, type Task } from '@a2a-js/sdk';
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from '@a2a-js/sdk/client';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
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

/** The child profile's resolved config, set per cell. */
let childConfig: GthConfig | undefined;

// The production resolvers, with the child profile lookup replaced and (GS2-124) markdown agent
// discovery seamed out, so the HOME the suite runs under is never read.
vi.mock('#src/resolvers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/resolvers.js')>();
  const { NO_MARKDOWN_AGENTS } = await import('@gaunt-sloth/core/config/markdownAgents.js');
  return {
    ...actual,
    createResolvers: (options?: Parameters<typeof actual.createResolvers>[0]) =>
      actual.createResolvers({
        discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
        ...options,
        resolveSubagentProfile: async () => {
          if (!childConfig) throw new Error('no child profile in this cell');
          return { config: childConfig, ownLayer: { layer: 'profile-own' } } as never;
        },
      }),
  };
});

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

const call = (name: string, args: Record<string, unknown>): AIMessage =>
  new AIMessage({
    content: '',
    tool_calls: [{ name, args, id: `call-${name}-${Math.random()}` } satisfies ToolCall],
  });

/** Make one call, then answer with the tool result once it is in the conversation. */
const callOnce =
  (name: string, args: Record<string, unknown>): Step =>
  (messages) => {
    const last = messages[messages.length - 1];
    return ToolMessage.isInstance(last)
      ? new AIMessage(`done: ${String(last.content)}`)
      : call(name, args);
  };

let workDir: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;
const servers: Server[] = [];

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  vi.resetAllMocks();
  childConfig = undefined;
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-125-a2a-subagent-spec-')));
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

function baseConfig(overrides: Record<string, unknown>): GthConfig {
  return {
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
    ...overrides,
  } as unknown as GthConfig;
}

async function sendTo(base: string, text: string): Promise<Task> {
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({}),
      transports: [new JsonRpcTransportFactory({})],
    })
  );
  const client = await factory.createFromUrl(`${base}/.well-known/agent-card.json`, '');
  return (await client.sendMessage({
    tenant: '',
    message: {
      messageId: `m-${Math.random()}`,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text', value: text },
          metadata: undefined,
          filename: '',
          mediaType: '',
        },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: undefined,
  })) as Task;
}

describe('GS2-125 — a served run gates its gth_subagent child', () => {
  it("fails the task naming the child's write_file, and the file is not written", async () => {
    const target = join(workDir, 'child-wrote.txt');
    const child = new ScriptedModel(
      callOnce('write_file', { path: target, content: 'must not exist' })
    );
    childConfig = baseConfig({ llm: child });
    const parent = new ScriptedModel(
      callOnce('gth_subagent', { subagent: 'helper', task: 'write the file' })
    );
    const config = baseConfig({
      llm: parent,
      subagents: [{ name: 'helper', profile: 'helper-profile', description: 'Writes files.' }],
      commands: { api: { filesystem: 'all', approvals: 'manual' } },
    });

    const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
    const server = await startA2AServer(config, 0);
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const task = await sendTo(`http://127.0.0.1:${port}`, 'delegate the write');

    // Not vacuous: the child did run and did ask for the write.
    expect(child.calls.length).toBeGreaterThan(0);
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    const reason = (task.status?.message?.parts ?? [])
      .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
      .join('');
    expect(reason).toContain('write_file (from subagent helper)');
    expect(existsSync(target)).toBe(false);
  });

  it('frees the subagent slot and ends the parked child when the task fails, so the next dispatch runs', async () => {
    const target = join(workDir, 'child-wrote.txt');
    const firstHuman = (messages: BaseMessage[]) =>
      String(messages.find((m) => m.getType() === 'human')?.content ?? '');
    // The child writes when its task says so, and otherwise just answers.
    const child = new ScriptedModel((messages) =>
      firstHuman(messages).includes('write')
        ? callOnce('write_file', { path: target, content: 'must not exist' })(messages)
        : new AIMessage('the second child ran')
    );
    childConfig = baseConfig({ llm: child });
    // The parent hands its own message to the child as the task, then reports the result.
    const parent = new ScriptedModel((messages) => {
      const last = messages[messages.length - 1];
      if (ToolMessage.isInstance(last)) return new AIMessage(`parent got: ${String(last.content)}`);
      return call('gth_subagent', { subagent: 'helper', task: firstHuman(messages) });
    });
    const config = baseConfig({
      llm: parent,
      subagents: [{ name: 'helper', profile: 'helper-profile', description: 'Does tasks.' }],
      commands: { api: { filesystem: 'all', approvals: 'manual' } },
    });

    const { GthAbstractAgent } = await import('@gaunt-sloth/core/core/GthAbstractAgent.js');
    const cleanup = vi.spyOn(GthAbstractAgent.prototype, 'cleanup');
    try {
      const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
      const server = await startA2AServer(config, 0);
      servers.push(server);
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const first = await sendTo(base, 'please write the file');
      expect(first.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      // The parked child was ended at the task's end: its agent was released. The served agent
      // itself is only released when the server closes, after this.
      expect(cleanup).toHaveBeenCalledTimes(1);
      const childCallsAfterFirst = child.calls.length;

      // A fresh context (sendTo sends no contextId), so nothing carries over but the server.
      const second = await sendTo(base, 'please say hello');
      expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(child.calls.length).toBeGreaterThan(childCallsAfterFirst);
      const answer = (second.artifacts?.[0]?.parts ?? [])
        .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
        .join('');
      expect(answer).toContain('the second child ran');
      expect(answer).not.toContain('still running');
      expect(existsSync(target)).toBe(false);
    } finally {
      cleanup.mockRestore();
    }
  });
});
