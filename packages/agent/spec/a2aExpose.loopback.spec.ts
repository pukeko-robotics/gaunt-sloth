/**
 * GS2-123 — `/a2a expose` for real, in process: a session's `A2AExposeSession` serves on
 * 127.0.0.1 port 0, and a second gth session reaches the port the notice printed through an
 * ordinary `a2aAgents` entry, GS2-125's proven client path. A plain turn makes the round trip, and
 * a gated call on the exposed side is answered in the calling session's own approval prompt.
 *
 * Both sides are real runners with the production resolvers; only the two models are scripted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';
import type { A2AExposeSession as Session } from '#src/modules/a2aExpose.js';

// GS2-124 — the production resolvers with markdown agent discovery seamed out, so this spec never
// reads the agent files of the HOME it runs under (the unit suite's setup fails it if it does).
// Both sides take it: the exposed side's server builds its runners through this module too.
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

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  vi.resetAllMocks();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-123-a2a-loopback-spec-')));
  target = join(workDir, 'exposed-wrote.txt');
  priorInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = workDir;
  setProjectDir(workDir);
});

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.shutdown();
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

/**
 * Expose a session's profile the way `/a2a expose` does: through the real `A2AExposeSession`, with
 * no server seam, and read the URL off the notice the user is shown.
 */
async function exposeSession(step: Step, events: ServedTaskEvent[]): Promise<string> {
  const { A2AExposeSession } = await import('#src/modules/a2aExpose.js');
  // A `chat` session's profile; its `api` block puts the served agent at `manual`, so a write is
  // gated on the exposed side.
  const session = new A2AExposeSession({
    config: baseConfig(new ScriptedModel(step), {
      commands: { api: { filesystem: 'all', approvals: 'manual' } },
    }),
  });
  sessions.push(session);
  session.subscribe((event) => events.push(event));
  const notice = await session.apply({ expose: { port: 0 } });
  const url = /^Exposed over A2A at (http:\/\/127\.0\.0\.1:\d+)$/.exec(notice.title)?.[1];
  expect(url, notice.title).toBeDefined();
  return url!;
}

/** A calling `gth code` session at `manual` whose model asks the exposed agent once. */
async function callingSession(
  agentUrl: string,
  message: string,
  answer: (p: PendingToolInterrupt) => 'approve' | 'reject'
) {
  const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
  const { createResolvers } = await import('#src/resolvers.js');
  const model = new ScriptedModel(callOnce('a2a_agent_peer', { message }));
  const runner = new GthAgentRunner(vi.fn(), createResolvers());
  await runner.init(
    'code',
    baseConfig(model, {
      approvals: 'manual',
      builtInTools: { run_shell_command: false },
      a2aAgents: { peer: { agentId: 'peer', agentUrl } },
    }),
    new MemorySaver()
  );
  const asked: PendingToolInterrupt[] = [];
  runner.setToolApprovalCallback(async (pending) => {
    asked.push(pending);
    const type = pending.origin ? answer(pending) : 'approve';
    return type === 'approve' ? { type, scope: 'once' } : { type, message: 'not on my watch' };
  });
  return { runner, model, asked };
}

describe('GS2-123 — /a2a expose, reached by another gth session', () => {
  it('a plain turn makes the round trip, and the exposed side reports it', async () => {
    const events: ServedTaskEvent[] = [];
    const url = await exposeSession(() => new AIMessage('hello from the exposed session'), events);
    const s = await callingSession(url, 'say hello', () => 'reject');
    try {
      const answer = await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(String(s.model.calls.at(-1)!.at(-1)?.content)).toContain(
        'hello from the exposed session'
      );
      expect(answer).toContain('hello from the exposed session');
      expect(s.asked.filter((p) => p.origin)).toEqual([]);
      expect(events.map((e) => e.kind)).toEqual(['started', 'completed']);
      expect(events[0]).toEqual(expect.objectContaining({ text: 'say hello' }));
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a gated call on the exposed side is answered in the calling session’s prompt', async () => {
    const events: ServedTaskEvent[] = [];
    const url = await exposeSession(
      callOnce('write_file', { path: target, content: 'exposed' }),
      events
    );
    const s = await callingSession(url, 'please write it', () => 'approve');
    try {
      await s.runner.processMessages([new HumanMessage('ask the peer')]);
      const remote = s.asked.find((p) => p.origin);
      expect(remote?.name).toBe('write_file');
      expect(remote?.origin).toEqual(
        expect.objectContaining({ kind: 'remote-agent', name: 'peer' })
      );
      expect(readFileSync(target, 'utf8')).toBe('exposed');
      expect(events.map((e) => e.kind)).toEqual(['started', 'parked', 'completed']);
      expect(events[1]).toEqual(expect.objectContaining({ calls: ['write_file'] }));
    } finally {
      await s.runner.cleanup();
    }
  });

  it('a rejection in the calling session runs nothing on the exposed side', async () => {
    const events: ServedTaskEvent[] = [];
    const url = await exposeSession(
      callOnce('write_file', { path: target, content: 'exposed' }),
      events
    );
    const s = await callingSession(url, 'please write it', () => 'reject');
    try {
      const answer = await s.runner.processMessages([new HumanMessage('ask the peer')]);
      expect(s.asked.some((p) => p.origin?.kind === 'remote-agent')).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(answer).toContain('not on my watch');
    } finally {
      await s.runner.cleanup();
    }
  });

  it('after /a2a stop the port no longer answers', async () => {
    const events: ServedTaskEvent[] = [];
    const url = await exposeSession(() => new AIMessage('hi'), events);
    const session = sessions.at(-1)!;
    const notice = await session.apply({ stop: true });
    expect(notice.title).toBe(`Stopped serving A2A at ${url}`);
    await expect(fetch(`${url}/.well-known/agent-card.json`)).rejects.toThrow();
  });
});
