/**
 * GS2-125 Task 3 — the gth client half of caller-answered approvals: a `gth code` session's
 * `a2aAgents` tool calls a served gth, the served agent's gated call appears in the calling
 * session's own approval prompt naming the remote agent, and the answer decides it there.
 *
 * Both sides are real: a `GthAgentRunner` with the production resolvers on the calling side, and
 * `startA2AServer` over HTTP on the other. Only the two models are scripted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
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
const servers: Server[] = [];

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  vi.resetAllMocks();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-125-a2a-client-spec-')));
  target = join(workDir, 'remote-wrote.txt');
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

/** A served gth whose model writes `target`, at `manual`, so the write is gated there. */
async function servedRemote(
  step: Step = callOnce('write_file', { path: target, content: 'remote' })
): Promise<string> {
  const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
  const remote = baseConfig(new ScriptedModel(step), {
    commands: { api: { filesystem: 'all', approvals: 'manual' } },
  });
  const server = await startA2AServer(remote, 0);
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** A calling session (`gth code` at `manual` unless told otherwise) whose model asks the remote agent once. */
async function callingSession(
  agentUrl: string,
  answer: (p: PendingToolInterrupt) => 'approve' | 'reject',
  command: 'code' | 'chat' = 'code',
  rung: 'manual' | 'write' | 'assisted' | 'auto' | 'bypass' = 'manual'
) {
  const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
  const { createResolvers } = await import('#src/resolvers.js');
  const model = new ScriptedModel(callOnce('a2a_agent_remote', { message: 'please write it' }));
  const statusUpdate = vi.fn();
  const runner = new GthAgentRunner(statusUpdate, createResolvers());
  await runner.init(
    command,
    baseConfig(model, {
      approvals: rung,
      builtInTools: { run_shell_command: false },
      a2aAgents: { remote: { agentId: 'remote', agentUrl } },
    }),
    new MemorySaver()
  );
  const asked: PendingToolInterrupt[] = [];
  runner.setToolApprovalCallback(async (pending) => {
    asked.push(pending);
    const type = pending.origin ? answer(pending) : 'approve';
    return type === 'approve' ? { type, scope: 'once' } : { type, message: 'not on my watch' };
  });
  return { runner, model, asked, statusUpdate };
}

describe('GS2-125 — a gth session answers a served agent’s approval', () => {
  it('shows the remote call in its own prompt, naming the remote agent, and an approval runs it', async () => {
    const { approvalPromptHeader } =
      await import('@gaunt-sloth/core/core/approvals/promptHeader.js');
    const s = await callingSession(await servedRemote(), () => 'approve');
    await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
    try {
      const remote = s.asked.find((p) => p.origin);
      expect(remote).toBeDefined();
      expect(remote!.name).toBe('write_file');
      expect(remote!.args).toEqual({ path: target, content: 'remote' });
      expect(remote!.origin).toEqual(
        expect.objectContaining({ kind: 'remote-agent', name: 'remote' })
      );
      expect(approvalPromptHeader(remote!)).toBe(
        'The remote agent remote wants to use the write_file tool'
      );
      // The calling session holds no grant it could write for another machine's tool.
      expect(remote!.grantPreview).toBeUndefined();
      expect(remote!.denyPreview).toBeUndefined();
      expect(readFileSync(target, 'utf8')).toBe('remote');
      // The remote run's own answer came back as the tool's result.
      const lastInput = s.model.calls.at(-1)!;
      expect(String(lastInput.at(-1)?.content)).toContain('result:');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a rejection runs nothing there and is reported back', async () => {
    const s = await callingSession(await servedRemote(), () => 'reject');
    const answer = await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
    try {
      expect(s.asked.some((p) => p.origin?.kind === 'remote-agent')).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(answer).toContain('not on my watch');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('an allow entry in the calling session does not answer the remote call', async () => {
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const agentUrl = await servedRemote();
    const runner = new GthAgentRunner(vi.fn(), createResolvers());
    await runner.init(
      'code',
      baseConfig(new ScriptedModel(callOnce('a2a_agent_remote', { message: 'please write it' })), {
        approvals: {
          mode: 'manual',
          allow: [
            { type: 'tool', matcher: 'exact', pattern: 'write_file' },
            { type: 'tool', matcher: 'exact', pattern: 'a2a_agent_remote' },
          ],
        },
        builtInTools: { run_shell_command: false },
        a2aAgents: { remote: { agentId: 'remote', agentUrl } },
      }),
      new MemorySaver()
    );
    const asked: PendingToolInterrupt[] = [];
    runner.setToolApprovalCallback(async (pending) => {
      asked.push(pending);
      return { type: 'reject', message: 'asked, and refused' };
    });
    try {
      await runner.processMessages([new HumanMessage('ask the remote agent')]);
      // The local call to the tool was allowed by the list; the remote write still asked.
      expect(asked.map((p) => [p.name, p.origin?.kind])).toEqual([['write_file', 'remote-agent']]);
      expect(existsSync(target)).toBe(false);
    } finally {
      await runner.cleanup();
    }
  });

  /**
   * Andrew's ruling (GS2-125, "Who answers a remote agent's approval in the calling session"): a
   * remote agent's request prompts an interactive calling session at `manual`, `write`, `assisted`
   * and `auto`, and only the person's answer decides it; the local rung, rater and allow list never
   * do. Each cell is one command, one rung and one answer; the remote writes only on approve.
   */
  const RUNGS = ['manual', 'write', 'assisted', 'auto'] as const;
  const MATRIX = (['chat', 'code'] as const).flatMap((command) =>
    RUNGS.flatMap((rung) =>
      (['approve', 'reject'] as const).map((answer) => ({ command, rung, answer }))
    )
  );
  it.each(MATRIX)(
    '$command at $rung, answered $answer: the remote write prompts, and runs only if approved',
    async ({ command, rung, answer }) => {
      const s = await callingSession(await servedRemote(), () => answer, command, rung);
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        const remote = s.asked.filter((p) => p.origin?.kind === 'remote-agent');
        expect(remote.map((p) => [p.name, p.origin?.name])).toEqual([['write_file', 'remote']]);
        expect(existsSync(target)).toBe(answer === 'approve');
      } finally {
        await s.runner.cleanup();
      }
    }
  );

  /**
   * The ruling's amendment: a calling session at `bypass` ("ask me nothing") approves the remote
   * request without a prompt, and shows one line naming the remote agent and the call.
   */
  it.each(['chat', 'code'] as const)(
    '%s at bypass: the remote write runs without a prompt, and a line names the agent and the call',
    async (command) => {
      const s = await callingSession(await servedRemote(), () => 'reject', command, 'bypass');
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        expect(s.asked.filter((p) => p.origin)).toEqual([]);
        expect(readFileSync(target, 'utf8')).toBe('remote');
        const lines = s.statusUpdate.mock.calls.map(([, message]) => String(message));
        expect(
          lines.filter((line) => line.includes('the remote agent remote may run write_file'))
        ).toHaveLength(1);
      } finally {
        await s.runner.cleanup();
      }
    }
  );

  it('a deny entry in the calling session refuses the remote call without asking', async () => {
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const agentUrl = await servedRemote();
    const model = new ScriptedModel(callOnce('a2a_agent_remote', { message: 'please write it' }));
    const runner = new GthAgentRunner(vi.fn(), createResolvers());
    await runner.init(
      'code',
      baseConfig(model, {
        approvals: {
          mode: 'manual',
          deny: [{ type: 'tool', matcher: 'exact', pattern: 'write_file' }],
        },
        builtInTools: { run_shell_command: false },
        a2aAgents: { remote: { agentId: 'remote', agentUrl } },
      }),
      new MemorySaver()
    );
    const asked: PendingToolInterrupt[] = [];
    runner.setToolApprovalCallback(async (pending) => {
      asked.push(pending);
      return { type: 'approve', scope: 'once' };
    });
    try {
      await runner.processMessages([new HumanMessage('ask the remote agent')]);
      expect(asked.filter((p) => p.origin)).toEqual([]);
      expect(existsSync(target)).toBe(false);
    } finally {
      await runner.cleanup();
    }
  });

  it('a session with no one to ask fails closed, naming the remote agent and no allow entry', async () => {
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { NonInteractiveEscalationError } =
      await import('@gaunt-sloth/core/core/shell/approvalStop.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const agentUrl = await servedRemote();
    const runner = new GthAgentRunner(vi.fn(), createResolvers());
    await runner.init(
      'exec',
      baseConfig(new ScriptedModel(callOnce('a2a_agent_remote', { message: 'please write it' })), {
        approvals: {
          mode: 'manual',
          allow: [{ type: 'tool', matcher: 'exact', pattern: 'a2a_agent_remote' }],
        },
        builtInTools: { run_shell_command: false },
        a2aAgents: { remote: { agentId: 'remote', agentUrl } },
      }),
      new MemorySaver()
    );
    try {
      const failure = await runner.processMessages([new HumanMessage('ask the remote agent')]).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(NonInteractiveEscalationError);
      const error = failure as InstanceType<typeof NonInteractiveEscalationError>;
      expect(error.remoteAgent).toBe('remote');
      expect(error.message).toContain('Requested by the remote agent: remote');
      expect(error.message).toContain("remote agent's own approvals configuration");
      expect(error.allowEntry).toBeUndefined();
      expect(error.message).not.toContain('approvals.allow entry');
      expect(existsSync(target)).toBe(false);
    } finally {
      await runner.cleanup();
    }
  });

  it('answers each remote round once: a resumed tool body does not send an earlier answer again', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const file1 = join(workDir, 'remote-1.txt');
    const file2 = join(workDir, 'remote-2.txt');
    // The remote writes file1, then file2: two rounds of the same remote task.
    const remoteStep: Step = (messages) => {
      const results = messages.filter((m) => ToolMessage.isInstance(m)).length;
      if (results >= 2) return new AIMessage('remote done');
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'write_file',
            args: { path: results === 0 ? file1 : file2, content: 'remote' },
            id: `remote-call-${results}-${Math.random()}`,
          } satisfies ToolCall,
        ],
      });
    };
    const sendRaw = vi.spyOn(A2AClientWrapper.prototype, 'sendRaw');
    try {
      const s = await callingSession(await servedRemote(remoteStep), (p) =>
        p.args.path === file1 ? 'approve' : 'reject'
      );
      try {
        await s.runner.processMessages([new HumanMessage('ask the remote agent')]);
        expect(s.asked.filter((p) => p.origin?.kind === 'remote-agent')).toHaveLength(2);
        expect(readFileSync(file1, 'utf8')).toBe('remote');
        expect(existsSync(file2)).toBe(false);
        // The task, one answer per round, and nothing resent when the body re-ran for round two.
        expect(sendRaw).toHaveBeenCalledTimes(3);
      } finally {
        await s.runner.cleanup();
      }
    } finally {
      sendRaw.mockRestore();
    }
  });
});

describe('GS2-125 — the decisions the client sends', () => {
  const requests = [{ id: 'call-a' }];

  it('echoes the id of the request each decision answers', async () => {
    const { decisionsFor } = await import('#src/modules/a2a/callerApprovals.js');
    expect(decisionsFor({ decisions: [{ type: 'approve' }] }, requests)).toEqual([
      { id: 'call-a', type: 'approve' },
    ]);
    expect(decisionsFor({ decisions: [{ type: 'reject', message: 'no' }] }, requests)).toEqual([
      { id: 'call-a', type: 'reject', message: 'no' },
    ]);
  });

  // Fail closed: a resume value this session did not shape as one decision per call refuses.
  it.each([
    ['nothing', undefined],
    ['no decisions', {}],
    ['an empty list', { decisions: [] }],
    ['too many decisions', { decisions: [{ type: 'approve' }, { type: 'approve' }] }],
    ['an unknown type', { decisions: [{ type: 'yes' }] }],
    ['a null decision', { decisions: [null] }],
    ['a list instead of an object', [{ type: 'approve' }]],
  ])('turns %s into a refusal, never an approval', async (_name, answer) => {
    const { decisionsFor } = await import('#src/modules/a2a/callerApprovals.js');
    const sent = decisionsFor(answer, requests) as { id?: string; type: string }[];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(expect.objectContaining({ id: 'call-a', type: 'reject' }));
  });
});
