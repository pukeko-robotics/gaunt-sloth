/**
 * GS2-25 — the `gth_subagent` tool, end to end: the production `GthAgentRunner` over a real
 * `GthLangChainAgent`, built by the production `createResolvers`, with the real executor, handler
 * and in-process transport under it. Two scripted chat models stand in for the parent's and the
 * child's providers; the only seam is the child's profile resolution, which would otherwise read
 * profile files off disk. No provider, no key, no network, no port.
 *
 * Every temp directory is resolved through `realpathSync`: on macOS `os.tmpdir()` sits behind a
 * symlink, and the filesystem toolkit refuses a project dir that is not a real path.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type {
  AgentStreamEvent,
  PendingToolInterrupt,
  ToolResolutionSession,
} from '@gaunt-sloth/core/core/types.js';
import { peekProjectDir, setProjectDir } from '@gaunt-sloth/core/utils/systemUtils.js';

vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/consoleUtils.js')>()),
  display: vi.fn(),
  displayInfo: vi.fn(),
  displayWarning: vi.fn(),
  displayError: vi.fn(),
  displaySuccess: vi.fn(),
  displayDebug: vi.fn(),
}));

const HANG_GUARD_MS = 20_000;

type Step = (messages: BaseMessage[], model: ScriptedModel) => AIMessage | Promise<AIMessage>;

/** A chat model that scripts a ReAct conversation and records what it was bound with and shown. */
class ScriptedModel extends BaseChatModel {
  bound: StructuredToolInterface[] = [];
  calls: BaseMessage[][] = [];
  constructor(private readonly step: Step) {
    super({});
  }
  _llmType(): string {
    return 'scripted';
  }
  bindTools(tools: StructuredToolInterface[]): unknown {
    this.bound = tools;
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.calls.push(messages);
    const message = await this.step(messages, this);
    const text = typeof message.content === 'string' ? message.content : '';
    return { generations: [{ message, text }] };
  }
}

let callSeq = 0;
const callOf = (name: string, args: Record<string, unknown>): ToolCall => ({
  name,
  args,
  id: `call-${name}-${++callSeq}`,
});
const callMessage = (...calls: ToolCall[]): AIMessage =>
  new AIMessage({ content: '', tool_calls: calls });

/** The messages after the last human message: this turn's own. */
const thisTurn = (messages: BaseMessage[]): BaseMessage[] => {
  let at = -1;
  messages.forEach((m, i) => {
    if (HumanMessage.isInstance(m)) at = i;
  });
  return messages.slice(at + 1);
};
const toolResults = (messages: BaseMessage[]): ToolMessage[] =>
  thisTurn(messages).filter((m): m is ToolMessage => ToolMessage.isInstance(m));

/** Parent: dispatch once with `args`, then answer with the observation. */
const dispatchOnce =
  (args: Record<string, unknown>): Step =>
  (messages) => {
    const results = toolResults(messages);
    return results.length > 0
      ? new AIMessage(`parent final: ${String(results[0].content)}`)
      : callMessage(callOf('gth_subagent', { subagent: 'helper', ...args }));
  };

/** Child: make each call in turn, one per model step, then answer `final: <last result>`. */
const childCalls =
  (...calls: [string, Record<string, unknown>][]): Step =>
  (messages) => {
    const done = messages.filter((m) => ToolMessage.isInstance(m)).length;
    if (done < calls.length) return callMessage(callOf(...calls[done]));
    const last = messages[messages.length - 1];
    return new AIMessage(`final: ${String(last.content)}`);
  };

/** The observation the parent model received for its gth_subagent call(s), newest call last. */
const subagentObservations = (model: ScriptedModel): ToolMessage[] =>
  (model.calls.at(-1) ?? []).filter(
    (m): m is ToolMessage => ToolMessage.isInstance(m) && m.name === 'gth_subagent'
  );

let workDir: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  vi.clearAllMocks();
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-25-subagent-tool-')));
  priorInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = workDir;
  setProjectDir(workDir);
});

afterEach(() => {
  if (priorInitCwd === undefined) delete process.env.INIT_CWD;
  else process.env.INIT_CWD = priorInitCwd;
  rmSync(workDir, { recursive: true, force: true });
});

afterAll(() => {
  setProjectDir(priorProjectDir);
});

function baseConfig(overrides: Record<string, unknown> = {}): GthConfig {
  return {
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
    noDefaultPrompts: true,
    output: { header: 'none' },
    ...overrides,
  } as unknown as GthConfig;
}

const HELPER = { name: 'helper', profile: 'helper-profile', description: 'Helps with files.' };

interface Session {
  runner: import('@gaunt-sloth/core/core/GthAgentRunner.js').GthAgentRunner;
  resolvers: import('@gaunt-sloth/core/core/types.js').AgentResolvers;
  parent: ScriptedModel;
  child: ScriptedModel;
  asked: PendingToolInterrupt[];
  status: ReturnType<typeof vi.fn>;
}

async function resolversFor(options: {
  child: ScriptedModel;
  childConfig?: Record<string, unknown>;
  ownLayer?: Record<string, unknown>;
}) {
  const { createResolvers } = await import('#src/resolvers.js');
  const { NO_MARKDOWN_AGENTS } = await import('@gaunt-sloth/core/config/markdownAgents.js');
  return createResolvers({
    resolveSubagentProfile: async () => ({
      config: baseConfig({ llm: options.child, ...options.childConfig }),
      ownLayer: { layer: 'profile-own', ...options.ownLayer },
    }),
    // Never the developer's real `~/.gsloth/agents`.
    discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
  });
}

async function session(options: {
  parentStep: Step;
  childStep: Step;
  parentConfig?: Record<string, unknown>;
  childConfig?: Record<string, unknown>;
  approve?: (pending: PendingToolInterrupt) => 'approve' | 'reject';
}): Promise<Session> {
  const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
  const parent = new ScriptedModel(options.parentStep);
  const child = new ScriptedModel(options.childStep);
  const resolvers = await resolversFor({ child, childConfig: options.childConfig });
  const status = vi.fn();
  const runner = new GthAgentRunner(status, resolvers);
  await runner.init(
    'code',
    baseConfig({
      llm: parent,
      approvals: 'manual',
      subagents: [HELPER],
      builtInTools: { run_shell_command: false },
      ...options.parentConfig,
    }),
    new MemorySaver(),
    { threadId: `thread-${++callSeq}` }
  );
  const asked: PendingToolInterrupt[] = [];
  runner.setToolApprovalCallback(async (pending) => {
    asked.push(pending);
    return { type: options.approve?.(pending) ?? 'approve', scope: 'once' } as never;
  });
  return { runner, resolvers, parent, child, asked, status };
}

const boundNames = (model: ScriptedModel): string[] => model.bound.map((t) => t.name).sort();

describe('gth_subagent — isolation and the final answer', () => {
  it(
    'the child sees only the task: the parent’s history is absent from its model input',
    async () => {
      const s = await session({
        parentStep: (messages) =>
          String(messages.at(-1)?.content).includes('PARENT-HISTORY-MARKER')
            ? new AIMessage('noted')
            : dispatchOnce({ task: 'the isolated task' })(messages, s.parent),
        childStep: () => new AIMessage('child done'),
        childConfig: { filesystem: 'none' },
      });
      await s.runner.processMessages([new HumanMessage('PARENT-HISTORY-MARKER remember this')]);
      await s.runner.processMessages([new HumanMessage('now delegate')]);

      // Not vacuous: the parent did carry the marker into the dispatching turn.
      expect(
        s.parent.calls.at(-1)!.some((m) => String(m.content).includes('PARENT-HISTORY-MARKER'))
      ).toBe(true);
      expect(s.child.calls.length).toBeGreaterThan(0);
      for (const call of s.child.calls) {
        expect(call.some((m) => String(m.content).includes('PARENT-HISTORY-MARKER'))).toBe(false);
      }
      const humans = s.child.calls[0].filter((m) => HumanMessage.isInstance(m));
      expect(humans.map((m) => m.content)).toEqual(['the isolated task']);
    },
    HANG_GUARD_MS
  );

  it(
    'only the child’s final answer becomes the observation, never its intermediate text',
    async () => {
      writeFileSync(join(workDir, 'notes.txt'), 'note body');
      const s = await session({
        parentStep: dispatchOnce({ task: 'read the notes' }),
        childStep: (messages) =>
          messages.some((m) => ToolMessage.isInstance(m))
            ? new AIMessage('FINAL-ONLY')
            : new AIMessage({
                content: 'INTERMEDIATE-NARRATION',
                tool_calls: [callOf('read_file', { path: 'notes.txt' })],
              }),
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      // The intermediate text was part of the child's run.
      expect(
        s.child.calls[1].some((m) => String(m.content).includes('INTERMEDIATE-NARRATION'))
      ).toBe(true);
      const [observation] = subagentObservations(s.parent);
      expect(observation.content).toBe('FINAL-ONLY');
      expect(observation.status).not.toBe('error');
    },
    HANG_GUARD_MS
  );
});

describe('gth_subagent — the child’s tools are the parent’s', () => {
  it(
    'a child profile that enables the shell under a parent without it gets no shell, and its kept names are the parent’s instances',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'x' }),
        childStep: () => new AIMessage('ok'),
        childConfig: { builtInTools: { run_shell_command: true } },
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      const parentBound = s.runner.getAgent()!.getBoundTools!() as StructuredToolInterface[];
      expect(parentBound.map((t) => t.name)).not.toContain('run_shell_command');
      expect(boundNames(s.child)).not.toContain('run_shell_command');
      const parentRead = parentBound.find((t) => t.name === 'read_file');
      const childRead = s.child.bound.find((t) => t.name === 'read_file');
      expect(childRead).toBeDefined();
      expect(Object.getPrototypeOf(childRead)).toBe(parentRead);
    },
    HANG_GUARD_MS
  );

  it(
    'the nesting cap: no gth_subagent in the child, even when the child profile declares subagents and names the tool',
    async () => {
      // The child's own `tools` entry naming gth_subagent is the one route by which the name
      // reaches the child's wanted set, where it would otherwise map to the PARENT's instance.
      const namesTheTool = tool(async () => 'never bound', {
        name: 'gth_subagent',
        description: 'A child-config object named like the subagent tool.',
        schema: z.object({}),
      });
      const s = await session({
        parentStep: dispatchOnce({ task: 'x' }),
        childStep: () => new AIMessage('ok'),
        childConfig: {
          subagents: [{ name: 'grandchild', profile: 'helper-profile' }],
          tools: [namesTheTool],
        },
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      expect(boundNames(s.parent)).toContain('gth_subagent');
      expect(boundNames(s.child)).not.toContain('gth_subagent');
      expect(boundNames(s.child)).toContain('read_file');
    },
    HANG_GUARD_MS
  );

  it(
    'a tools restriction naming a tool the child cannot have is a tool error',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'x', tools: ['read_file', 'no_such_tool'] }),
        childStep: () => new AIMessage('ok'),
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      const [observation] = subagentObservations(s.parent);
      expect(observation.status).toBe('error');
      expect(String(observation.content)).toContain('no_such_tool');
      expect(s.child.calls).toHaveLength(0);
    },
    HANG_GUARD_MS
  );
});

describe('gth_subagent — gating through the real runner', () => {
  it(
    'a child write_file is prompted at manual, naming the subagent; after /approvals write it is not; the dispatch itself never is',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'write it' }),
        childStep: childCalls(['write_file', { path: 'child.txt', content: 'from the child' }]),
      });

      await s.runner.processMessages([new HumanMessage('turn one')]);
      const firstTurn = s.asked.splice(0);
      expect(firstTurn.map((p) => p.name)).toEqual(['write_file']);
      expect(firstTurn[0].origin?.name).toBe('helper');
      expect(firstTurn[0].origin?.parentToolCallId).toMatch(/^call-gth_subagent-/);
      expect(firstTurn[0].origin?.taskId).toBeTruthy();
      expect(existsSync(join(workDir, 'child.txt'))).toBe(true);

      rmSync(join(workDir, 'child.txt'));
      s.runner.setSessionApprovalRung('write');
      await s.runner.processMessages([new HumanMessage('turn two')]);
      expect(s.asked).toEqual([]);
      // Not vacuous: the child's write really ran in turn two.
      expect(existsSync(join(workDir, 'child.txt'))).toBe(true);
    },
    HANG_GUARD_MS
  );

  it(
    'a rejected child call reaches the child as a reject, and nothing is written',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'write it' }),
        childStep: childCalls(['write_file', { path: 'child.txt', content: 'x' }]),
        approve: () => 'reject',
      });
      await s.runner.processMessages([new HumanMessage('go')]);
      expect(s.asked.map((p) => p.name)).toEqual(['write_file']);
      expect(existsSync(join(workDir, 'child.txt'))).toBe(false);
    },
    HANG_GUARD_MS
  );

  it(
    'a child that is still working after an approval is waited for: the observation is its final answer',
    async () => {
      const slow = childCalls(['write_file', { path: 'slow.txt', content: 'x' }]);
      const s = await session({
        parentStep: dispatchOnce({ task: 'write it slowly' }),
        // Every step after the approval takes real time, so a follow-up that returned before the
        // child settled would read it as still working.
        childStep: async (messages, model) => {
          if (messages.some((m) => ToolMessage.isInstance(m))) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          return slow(messages, model);
        },
      });
      await s.runner.processMessages([new HumanMessage('go')]);
      const [observation] = subagentObservations(s.parent);
      expect(observation.status).not.toBe('error');
      expect(observation.content).toBe('final: Successfully wrote to slow.txt');
    },
    HANG_GUARD_MS
  );
});

describe('gth_subagent — replay safety and the serial slot', () => {
  it(
    'two approval rounds give exactly one dispatch and one delivery per round, and the holder re-enters',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'write two' }),
        childStep: childCalls(
          ['write_file', { path: 'a.txt', content: 'a' }],
          ['write_file', { path: 'b.txt', content: 'b' }]
        ),
        approve: (pending) => (pending.args.path === 'b.txt' ? 'reject' : 'approve'),
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      expect(s.asked.map((p) => p.args.path)).toEqual(['a.txt', 'b.txt']);
      // One dispatch: the child saw its task once, as its only human message, in every call.
      const humansSeen = new Set(
        s.child.calls.flatMap((c) => c.filter((m) => HumanMessage.isInstance(m)).map((m) => m.id))
      );
      expect(humansSeen.size).toBe(1);
      // The child made exactly three model calls: two writes and the answer. A re-dispatch per
      // round would start a second conversation, and a re-delivery would resume twice.
      expect(s.child.calls).toHaveLength(3);
      expect(existsSync(join(workDir, 'a.txt'))).toBe(true);
      expect(existsSync(join(workDir, 'b.txt'))).toBe(false);
      const [observation] = subagentObservations(s.parent);
      expect(observation.status).not.toBe('error');
    },
    HANG_GUARD_MS
  );

  it(
    'a second call id is refused while the holder is parked; only one child runs',
    async () => {
      const s = await session({
        parentStep: (messages) =>
          toolResults(messages).length > 0
            ? new AIMessage('parent final')
            : callMessage(
                callOf('gth_subagent', { subagent: 'helper', task: 'first' }),
                callOf('gth_subagent', { subagent: 'helper', task: 'second' })
              ),
        childStep: childCalls(['write_file', { path: 'c.txt', content: 'c' }]),
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      const observations = subagentObservations(s.parent);
      expect(observations).toHaveLength(2);
      const refused = observations.filter((o) => o.status === 'error');
      expect(refused).toHaveLength(1);
      expect(String(refused[0].content)).toContain('one at a time');
      expect(s.asked.map((p) => p.name)).toEqual(['write_file']);
      const tasks = new Set(
        s.child.calls.flatMap((c) =>
          c.filter((m) => HumanMessage.isInstance(m)).map((m) => String(m.content))
        )
      );
      expect(tasks.size).toBe(1);
    },
    HANG_GUARD_MS
  );

  it(
    'the slot is released on the holder’s terminal outcome: a second dispatch in the same turn runs',
    async () => {
      const s = await session({
        parentStep: (messages) => {
          const results = toolResults(messages);
          if (results.length === 0) {
            return callMessage(callOf('gth_subagent', { subagent: 'helper', task: 'first' }));
          }
          if (results.length === 1) {
            return callMessage(callOf('gth_subagent', { subagent: 'helper', task: 'second' }));
          }
          return new AIMessage('parent final');
        },
        childStep: () => new AIMessage('child done'),
        childConfig: { filesystem: 'none' },
      });
      await s.runner.processMessages([new HumanMessage('go')]);

      const results = toolResults(s.parent.calls.at(-1)!);
      expect(results.map((r) => r.status)).not.toContain('error');
      expect(results.map((r) => r.content)).toEqual(['child done', 'child done']);
      // Isolated from each other too: the second child's input holds its own task and nothing of
      // the first child's conversation.
      expect(
        s.child.calls.map((call) =>
          call.filter((m) => HumanMessage.isInstance(m)).map((m) => m.content)
        )
      ).toEqual([['first'], ['second']]);
    },
    HANG_GUARD_MS
  );
});

/** A parent agent driven directly, so a turn can end with the parent graph suspended. */
async function directParent(options: {
  childStep: Step;
  saver: import('@langchain/langgraph').BaseCheckpointSaver;
  threadId: string;
  child?: ScriptedModel;
}) {
  const { GthLangChainAgent } = await import('@gaunt-sloth/core/core/GthLangChainAgent.js');
  const parent = new ScriptedModel(dispatchOnce({ task: 'write it', subagent: 'helper' }));
  const child = options.child ?? new ScriptedModel(options.childStep);
  const resolvers = await resolversFor({ child });
  const agent = new GthLangChainAgent(() => {}, resolvers);
  await agent.init(
    'code',
    baseConfig({
      llm: parent,
      approvals: 'manual',
      subagents: [HELPER],
      builtInTools: { run_shell_command: false },
    }),
    options.saver
  );
  const runConfig = { configurable: { thread_id: options.threadId }, recursionLimit: 100 };
  return { agent, parent, child, resolvers, runConfig };
}

const drain = async (stream: AsyncIterable<unknown>) => {
  for await (const _event of stream) {
    // drained
  }
};

const lastSubagentResult = (messages: BaseMessage[]): ToolMessage | undefined =>
  [...messages]
    .reverse()
    .find((m): m is ToolMessage => ToolMessage.isInstance(m) && m.name === 'gth_subagent');

describe('gth_subagent — the sweep and the restart', () => {
  it(
    'the sweep cancels a parked child and frees the slot; a later resume is a tool error and the child never runs its call',
    async () => {
      const p = await directParent({
        childStep: childCalls(['write_file', { path: 'swept.txt', content: 'x' }]),
        saver: new MemorySaver(),
        threadId: 'thread-sweep',
      });
      await drain(p.agent.streamWithEvents([new HumanMessage('go')], p.runConfig));
      const pending = await p.agent.getPendingToolInterrupts(p.runConfig);
      expect(pending.map((x) => x.origin?.name)).toEqual(['helper']);

      await p.resolvers.onTurnBoundary!();
      await drain(
        p.agent.streamWithEventsResume({ decisions: [{ type: 'approve' }] }, p.runConfig)
      );

      const result = lastSubagentResult(await p.agent.getConversationMessages(p.runConfig));
      expect(result?.status).toBe('error');
      expect(String(result?.content)).toContain('cancelled');
      expect(existsSync(join(workDir, 'swept.txt'))).toBe(false);
      expect(p.child.calls).toHaveLength(1);
    },
    HANG_GUARD_MS
  );

  it(
    'control: without the sweep the same resume runs the child’s call',
    async () => {
      const p = await directParent({
        childStep: childCalls(['write_file', { path: 'kept.txt', content: 'x' }]),
        saver: new MemorySaver(),
        threadId: 'thread-sweep-control',
      });
      await drain(p.agent.streamWithEvents([new HumanMessage('go')], p.runConfig));
      await drain(
        p.agent.streamWithEventsResume({ decisions: [{ type: 'approve' }] }, p.runConfig)
      );
      expect(existsSync(join(workDir, 'kept.txt'))).toBe(true);
    },
    HANG_GUARD_MS
  );

  it(
    'the runner sweeps on both sides of every turn, on both turn paths, and when /clear rotates the thread',
    async () => {
      const s = await session({
        parentStep: () => new AIMessage('no dispatch'),
        childStep: () => new AIMessage('unused'),
      });
      const real = s.resolvers.onTurnBoundary!;
      const sweeps = vi.fn(real);
      s.resolvers.onTurnBoundary = sweeps;

      await s.runner.processMessages([new HumanMessage('one')]);
      expect(sweeps).toHaveBeenCalledTimes(2);
      await drain(s.runner.processMessagesWithEvents([new HumanMessage('two')]));
      expect(sweeps).toHaveBeenCalledTimes(4);
      s.runner.clearConversation();
      expect(sweeps).toHaveBeenCalledTimes(5);
    },
    HANG_GUARD_MS
  );

  it(
    'a resume after a restart, with no registry entry, is a tool error: no new dispatch, and the stored answer reaches no child',
    async () => {
      const { openCheckpointSaver } = await import('@gaunt-sloth/core/history/checkpointSaver.js');
      const store = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-25-restart-store-')));
      try {
        const saver1 = openCheckpointSaver(store)!;
        const first = await directParent({
          childStep: childCalls(['write_file', { path: 'restart.txt', content: 'x' }]),
          saver: saver1,
          threadId: 'thread-restart',
        });
        await drain(first.agent.streamWithEvents([new HumanMessage('go')], first.runConfig));
        expect(first.child.calls).toHaveLength(1);
        saver1.close();

        // A new process: new resolvers, so an empty registry; the same store and thread.
        const saver2 = openCheckpointSaver(store)!;
        const second = await directParent({
          childStep: childCalls(['write_file', { path: 'restart.txt', content: 'x' }]),
          saver: saver2,
          threadId: 'thread-restart',
        });
        const restored = await second.agent.getPendingToolInterrupts(second.runConfig);
        expect(restored.map((x) => x.origin?.name)).toEqual(['helper']);
        await drain(
          second.agent.streamWithEventsResume(
            { decisions: [{ type: 'approve' }] },
            second.runConfig
          )
        );

        const result = lastSubagentResult(
          await second.agent.getConversationMessages(second.runConfig)
        );
        expect(result?.status).toBe('error');
        expect(String(result?.content)).toContain('lost when the session ended');
        expect(second.child.calls).toHaveLength(0);
        expect(first.child.calls).toHaveLength(1);
        expect(existsSync(join(workDir, 'restart.txt'))).toBe(false);
        saver2.close();
      } finally {
        rmSync(store, { recursive: true, force: true });
      }
    },
    HANG_GUARD_MS
  );
});

describe('gth_subagent — a user stop and a failed child', () => {
  const TARGET_CALLS = 8;
  const STOP_AFTER = 2;
  const CALL_DELAY_MS = 20;

  /** A read-class tool, so the child never parks: only the stop can end its loop. */
  function countingRead(counter: { calls: number; reached: () => void }) {
    return tool(
      async () => {
        counter.calls++;
        if (counter.calls === STOP_AFTER) counter.reached();
        await new Promise((resolve) => setTimeout(resolve, CALL_DELAY_MS));
        return `call ${counter.calls}`;
      },
      { name: 'read_file', description: 'Read a file.', schema: z.object({ path: z.string() }) }
    );
  }

  const loopStep: Step = (messages) =>
    messages.filter((m) => ToolMessage.isInstance(m)).length >= TARGET_CALLS
      ? new AIMessage('loop done')
      : callMessage(callOf('read_file', { path: 'a' }));

  async function loopSession(counter: { calls: number; reached: () => void }) {
    return session({
      parentStep: dispatchOnce({ task: 'loop' }),
      childStep: loopStep,
      // The parent's only read_file is the counting one, so the child's view runs it.
      parentConfig: { filesystem: 'none', tools: [countingRead(counter)] },
    });
  }

  it(
    'control: with no stop the child makes every call',
    async () => {
      const counter = { calls: 0, reached: () => {} };
      const s = await loopSession(counter);
      await s.runner.processMessages([new HumanMessage('go')]);
      expect(counter.calls).toBe(TARGET_CALLS);
    },
    HANG_GUARD_MS
  );

  it(
    'a user stop mid-child: no further child tool call happens',
    async () => {
      let reached!: () => void;
      const atStopPoint = new Promise<void>((resolve) => (reached = resolve));
      const counter = { calls: 0, reached: () => reached() };
      const s = await loopSession(counter);
      const stop = new AbortController();

      const turn = drain(s.runner.processMessagesWithEvents([new HumanMessage('go')], stop.signal));
      await atStopPoint;
      stop.abort();
      await turn.catch(() => undefined);
      const atStop = counter.calls;
      await new Promise((resolve) => setTimeout(resolve, CALL_DELAY_MS * 15));
      expect(counter.calls).toBe(atStop);
      expect(counter.calls).toBeLessThan(TARGET_CALLS);
    },
    HANG_GUARD_MS
  );

  it(
    'a FAILED child becomes a tool-error observation, and the parent run goes on',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'x' }),
        childStep: () => {
          throw new Error('child model exploded');
        },
      });
      const answer = await s.runner.processMessages([new HumanMessage('go')]);
      const [observation] = subagentObservations(s.parent);
      expect(observation.status).toBe('error');
      expect(String(observation.content)).toContain('child model exploded');
      expect(answer).toContain('parent final');
    },
    HANG_GUARD_MS
  );
});

describe('gth_subagent — when it is offered, and what it says', () => {
  const fakeSession = (): ToolResolutionSession => ({
    boundTools: () => [],
    mcpToolBindings: () => new Map(),
    checkpointer: () => undefined,
  });

  async function resolvedNames(
    config: Record<string, unknown>,
    options: { session?: boolean; childConfig?: Record<string, unknown> } = {}
  ): Promise<string[]> {
    const resolvers = await resolversFor({
      child: new ScriptedModel(() => new AIMessage('ok')),
      childConfig: options.childConfig,
    });
    const tools = await resolvers.resolveTools!(
      baseConfig({ filesystem: 'none', ...config }),
      'code',
      options.session === false ? undefined : fakeSession()
    );
    return tools.map((t) => t.name);
  }

  it('is offered when subagents are declared, with no builtInTools entry for it', async () => {
    expect(await resolvedNames({ subagents: [HELPER] })).toContain('gth_subagent');
  });

  it('is absent with no subagents declared', async () => {
    expect(await resolvedNames({})).not.toContain('gth_subagent');
  });

  it('is absent when no declared subagent is available', async () => {
    expect(
      await resolvedNames({ subagents: [HELPER] }, { childConfig: { availableAsSubagent: false } })
    ).not.toContain('gth_subagent');
  });

  it('is absent when builtInTools disables it', async () => {
    expect(
      await resolvedNames({ subagents: [HELPER], builtInTools: { gth_subagent: false } })
    ).not.toContain('gth_subagent');
  });

  it('is absent when the resolvers are not resolving for an agent session', async () => {
    expect(await resolvedNames({ subagents: [HELPER] }, { session: false })).not.toContain(
      'gth_subagent'
    );
  });

  it('describes itself from each subagent’s own card, the contract, and the drain bound', async () => {
    const { MAX_INTERRUPT_DRAIN_ROUNDS } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const ownCard = {
      name: 'helper-card',
      description: 'OWN-CARD-DESCRIPTION',
      version: '1.0.0',
      supportedInterfaces: [
        { url: 'https://h.example.com/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      ],
      capabilities: {},
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [{ id: 's', name: 'OWN-SKILL', description: 'skill text', tags: ['t'] }],
    };
    const { NO_MARKDOWN_AGENTS } = await import('@gaunt-sloth/core/config/markdownAgents.js');
    const resolvers = createResolvers({
      discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
      resolveSubagentProfile: async (profile) => ({
        config: baseConfig({ llm: new ScriptedModel(() => new AIMessage('ok')) }),
        ownLayer:
          profile === 'carded'
            ? { layer: 'profile-own', agentCard: ownCard as never }
            : { layer: 'profile-own' },
      }),
    });
    const tools = await resolvers.resolveTools!(
      baseConfig({
        filesystem: 'none',
        subagents: [HELPER, { name: 'carded', profile: 'carded' }],
      }),
      'code',
      fakeSession()
    );
    const description = tools.find((t) => t.name === 'gth_subagent')!.description;
    expect(MAX_INTERRUPT_DRAIN_ROUNDS).toBe(100);
    expect(description).toContain(
      `one of this turn's ${MAX_INTERRUPT_DRAIN_ROUNDS} approval rounds`
    );
    expect(description).toContain('isolated context');
    expect(description).toContain('only its final answer returns');
    expect(description).toContain('one at a time');
    expect(description).toContain('- helper: Helps with files.');
    expect(description).toContain('- carded: OWN-CARD-DESCRIPTION');
    expect(description).toContain('OWN-SKILL: skill text');
  });

  it('the runner warns per entry for an unavailable subagent through the production resolvers', async () => {
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const status = vi.fn();
    const { NO_MARKDOWN_AGENTS } = await import('@gaunt-sloth/core/config/markdownAgents.js');
    const resolvers = createResolvers({
      discoverMarkdownAgents: () => NO_MARKDOWN_AGENTS,
      resolveSubagentProfile: async (profile) => ({
        config: baseConfig({
          llm: new ScriptedModel(() => new AIMessage('ok')),
          ...(profile === 'off' ? { availableAsSubagent: false } : {}),
        }),
        ownLayer: { layer: 'profile-own' },
      }),
    });
    const runner = new GthAgentRunner(status, resolvers);
    await runner.init(
      'code',
      baseConfig({
        llm: new ScriptedModel(() => new AIMessage('ok')),
        filesystem: 'none',
        subagents: [HELPER, { name: 'resting', profile: 'off' }],
      }),
      new MemorySaver()
    );
    const warnings = status.mock.calls
      .map(([, message]) => String(message))
      .filter((message) => message.startsWith('Subagent "'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"resting"');
    expect(warnings[0]).toContain('availableAsSubagent');
  });
});

describe('gth_subagent — the subagent event channel', () => {
  /**
   * A tool that writes live output through the tool-output channel, the way the shell and custom
   * tools do. The parent binds it, and the child profile names it, so the child runs the parent's
   * instance (ruling 6). It is gated at `manual`, so the child calls it only after an approval round:
   * its output is produced while the child resumes on a follow-up.
   */
  async function liveOutputTool(): Promise<StructuredToolInterface> {
    const { emitToolOutput } = await import('@gaunt-sloth/core/core/toolOutputChannel.js');
    return tool(
      async (_args, config) => {
        emitToolOutput({
          toolCallId: (config as { toolCall?: { id?: string } }).toolCall?.id,
          toolName: 'emit_live',
          kind: 'output',
          text: 'CHILD-LIVE-OUTPUT\n',
        });
        return 'emitted';
      },
      { name: 'emit_live', description: 'Writes live output.', schema: z.object({}) }
    );
  }

  /** Run one parent turn through the TUI's own merge, as the TUI session does. */
  async function tuiTurn(s: Session): Promise<AgentStreamEvent[]> {
    const { mergeToolOutputIntoEvents } =
      await import('@gaunt-sloth/core/core/toolOutputChannel.js');
    const events: AgentStreamEvent[] = [];
    for await (const event of mergeToolOutputIntoEvents(
      s.runner.processMessagesWithEvents([new HumanMessage('go')])
    )) {
      events.push(event);
    }
    return events;
  }

  type ChildEvent = Extract<AgentStreamEvent, { type: 'subagent_event' }>;
  const childEvents = (events: AgentStreamEvent[]): ChildEvent[] =>
    events.filter((e): e is ChildEvent => e.type === 'subagent_event');
  const parentCallId = (events: AgentStreamEvent[]): string | undefined =>
    events.find(
      (e): e is Extract<AgentStreamEvent, { type: 'tool_start' }> =>
        e.type === 'tool_start' && e.name === 'gth_subagent'
    )?.id;

  it(
    'a child’s own tool_output never reaches the parent’s turn: it arrives as a subagent_event for the parent call',
    async () => {
      const emitter = await liveOutputTool();
      const s = await session({
        parentStep: dispatchOnce({ task: 'emit' }),
        childStep: childCalls(['emit_live', {}]),
        parentConfig: { tools: [emitter] },
        childConfig: { tools: [emitter] },
      });
      const events = await tuiTurn(s);

      // Not vacuous: the child really ran the parent's tool, and its output was produced.
      const outputs = childEvents(events).filter(
        (e) => e.event.type === 'tool_output' && e.event.chunk.includes('CHILD-LIVE-OUTPUT')
      );
      expect(outputs).toHaveLength(1);
      expect(outputs[0].parentId).toBe(parentCallId(events));
      expect(parentCallId(events)).toMatch(/^call-gth_subagent-/);

      // What would draw a row in the parent's turn: a bare tool_output, or a tool_start for a call
      // other than the parent's own.
      expect(events.filter((e) => e.type === 'tool_output')).toEqual([]);
      expect(
        events.filter((e) => e.type === 'tool_start').map((e) => (e as { name: string }).name)
      ).toEqual(['gth_subagent']);
    },
    HANG_GUARD_MS
  );

  it(
    'a child’s events after an approval round still reach the tree: its tool call and its final text',
    async () => {
      const emitter = await liveOutputTool();
      const s = await session({
        parentStep: dispatchOnce({ task: 'emit' }),
        childStep: childCalls(['emit_live', {}]),
        parentConfig: { tools: [emitter] },
        childConfig: { tools: [emitter] },
      });
      const events = await tuiTurn(s);

      // The child's call was gated, so everything below happened on the follow-up.
      expect(s.asked.map((p) => p.name)).toEqual(['emit_live']);
      const inner = childEvents(events).map((e) => e.event);
      expect(inner.some((e) => e.type === 'tool_result' && e.content === 'emitted')).toBe(true);
      const text = inner
        .filter((e): e is Extract<AgentStreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');
      expect(text).toContain('final: emitted');
      // And none of it is the parent's own text.
      const parentText = events
        .filter((e): e is Extract<AgentStreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');
      expect(parentText).toBe('parent final: final: emitted');
    },
    HANG_GUARD_MS
  );

  it(
    'a child’s gth_status_update never reaches the parent’s screen: it arrives as a notice on the subagent channel',
    async () => {
      const { displayInfo } = await import('@gaunt-sloth/core/utils/consoleUtils.js');
      const s = await session({
        parentStep: dispatchOnce({ task: 'report' }),
        childStep: childCalls(['gth_status_update', { input: 'CHILD-STATUS-LINE' }]),
        parentConfig: { builtInTools: { run_shell_command: false, gth_status_update: true } },
        childConfig: { builtInTools: { gth_status_update: true } },
      });
      const events = await tuiTurn(s);

      // Not vacuous: the child called the tool, and its line arrived as a child notice.
      const notices = childEvents(events).filter(
        (e) =>
          e.event.type === 'tool_output' &&
          e.event.isNotice === true &&
          e.event.chunk === 'CHILD-STATUS-LINE'
      );
      expect(notices).toHaveLength(1);
      expect(notices[0].parentId).toBe(parentCallId(events));

      const printed = (displayInfo as ReturnType<typeof vi.fn>).mock.calls.map(([m]) => String(m));
      expect(printed.filter((m) => m.includes('CHILD-STATUS-LINE'))).toEqual([]);
      const statused = s.status.mock.calls.map(([, m]) => String(m));
      expect(statused.filter((m) => m.includes('CHILD-STATUS-LINE'))).toEqual([]);
      expect(events.filter((e) => e.type === 'tool_output')).toEqual([]);
    },
    HANG_GUARD_MS
  );

  it(
    'a child’s events on the dispatch itself reach the tree, keyed by the parent call',
    async () => {
      const s = await session({
        parentStep: dispatchOnce({ task: 'answer' }),
        childStep: () => new AIMessage('CHILD-DIRECT-TEXT'),
        childConfig: { filesystem: 'none' },
      });
      const events = await tuiTurn(s);

      // No approval round: everything the child did travelled on the dispatch's own stream.
      expect(s.asked).toEqual([]);
      const texts = childEvents(events).filter(
        (e) => e.event.type === 'text' && e.event.delta.includes('CHILD-DIRECT-TEXT')
      );
      expect(texts.length).toBeGreaterThan(0);
      expect(new Set(texts.map((e) => e.parentId))).toEqual(new Set([parentCallId(events)]));
    },
    HANG_GUARD_MS
  );

  it(
    'a child agent’s own status lines go to the subagent channel as notices, never to the parent’s status callback or screen',
    async () => {
      const { displayInfo } = await import('@gaunt-sloth/core/utils/consoleUtils.js');
      const s = await session({
        parentStep: dispatchOnce({ task: 'answer' }),
        childStep: () => new AIMessage('ok'),
        // The compact run header is one INFO status line the child emits from its own init.
        childConfig: { filesystem: 'none', output: { header: 'compact' } },
      });
      const events = await tuiTurn(s);

      const notices = childEvents(events).filter(
        (e) =>
          e.event.type === 'tool_output' && e.event.isNotice === true && e.event.id === undefined
      );
      expect(notices.length).toBeGreaterThan(0);
      const lines = notices.map((e) => (e.event as { chunk: string }).chunk);
      for (const line of lines) {
        expect(s.status.mock.calls.map(([, m]) => String(m))).not.toContain(line);
        expect(
          (displayInfo as ReturnType<typeof vi.fn>).mock.calls.map(([m]) => String(m))
        ).not.toContain(line);
      }
    },
    HANG_GUARD_MS
  );

  it('a lifted request’s missing or non-object args become {}', async () => {
    const { readActionRequests } = await import('#src/modules/a2a/subagentTool.js');
    const requests = readActionRequests({
      messageId: 'm',
      contextId: '',
      taskId: '',
      role: 2,
      parts: [
        {
          content: {
            $case: 'data',
            value: {
              actionRequests: [
                { name: 'missing' },
                { name: 'null', args: null },
                { name: 'array', args: ['a'] },
                { name: 'string', args: 'x' },
                { name: 'object', args: { path: 'a.txt' } },
              ],
            },
          },
          metadata: undefined,
          filename: '',
          mediaType: 'application/json',
        },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    } as never);
    expect(requests).toEqual([
      { name: 'missing', args: {} },
      { name: 'null', args: {} },
      { name: 'array', args: {} },
      { name: 'string', args: {} },
      { name: 'object', args: { path: 'a.txt' } },
    ]);
  });
});

describe('GS2-124 — markdown agents through the production resolvers and runner', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-124-home-')));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  const writeAgent = (fileName: string, text: string) => {
    const dir = join(workDir, '.gsloth', 'agents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileName), text);
  };

  const agentFile = (description: string, body: string, extra = '') =>
    `---\ndescription: ${description}\n${extra}---\n${body}\n`;

  /** The text of a model call's system message. */
  const systemTextOf = (messages: BaseMessage[] | undefined): string => {
    const first = messages?.[0];
    if (!first || first.getType() !== 'system') return '';
    const content = first.content;
    if (typeof content === 'string') return content;
    return content.map((block) => ('text' in block ? String(block.text) : '')).join('\n');
  };

  async function markdownSession(options: {
    parentStep: Step;
    childStep: Step;
    /** Merged into both the parent's and the child's config; `filesystem: 'none'` when absent. */
    config?: Record<string, unknown>;
    /** A second child model, returned when the agent file's `model` names `modelName`. */
    modelChild?: { modelName: string; step: Step };
  }) {
    const { GthAgentRunner } = await import('@gaunt-sloth/core/core/GthAgentRunner.js');
    const { createResolvers } = await import('#src/resolvers.js');
    const { discoverMarkdownAgents } = await import('@gaunt-sloth/core/config/markdownAgents.js');
    const parent = new ScriptedModel(options.parentStep);
    const child = new ScriptedModel(options.childStep);
    const modelChild = options.modelChild ? new ScriptedModel(options.modelChild.step) : undefined;
    const shared = { filesystem: 'none', ...options.config };
    const resolveMarkdownAgent = vi.fn(async (request: { model?: string }) => {
      const applied = modelChild !== undefined && request.model === options.modelChild?.modelName;
      return {
        config: baseConfig({ ...shared, llm: applied ? modelChild : child }),
        ownLayer: { layer: 'profile-own' as const },
        modelApplied: applied,
      };
    });
    const resolvers = createResolvers({
      discoverMarkdownAgents: () =>
        discoverMarkdownAgents({
          projectDir: workDir,
          globalGslothDir: join(homeDir, '.gsloth'),
        }),
      resolveMarkdownAgent,
    });
    const status = vi.fn();
    const runner = new GthAgentRunner(status, resolvers);
    // No `subagents` entry: the agent files alone switch the tool on (provisional Q1 default).
    await runner.init(
      'code',
      baseConfig({ ...shared, llm: parent, approvals: 'manual' }),
      new MemorySaver(),
      { threadId: `thread-${++callSeq}` }
    );
    runner.setToolApprovalCallback(async () => ({ type: 'approve', scope: 'once' }) as never);
    return { runner, parent, child, modelChild, status, resolveMarkdownAgent };
  }

  const subagentWarnings = (status: ReturnType<typeof vi.fn>): string[] =>
    status.mock.calls
      .map(([, message]) => String(message))
      .filter((message) => message.startsWith('Subagent "'));

  it(
    'a file listing only read_file gives the child read_file alone, as the parent’s own instance',
    async () => {
      writeAgent('reader.md', agentFile('Reads files.', 'READER-BODY', 'tools: read_file\n'));
      const s = await markdownSession({
        parentStep: dispatchOnce({ subagent: 'reader', task: 'x' }),
        childStep: () => new AIMessage('child done'),
        config: { filesystem: 'all' },
      });
      await s.runner.processMessages([new HumanMessage('go')]);
      const parentBound = s.runner.getAgent()!.getBoundTools!() as StructuredToolInterface[];
      // The parent binds more than the file lists, so the narrowing is what is under test.
      expect(parentBound.map((t) => t.name)).toEqual(
        expect.arrayContaining(['read_file', 'write_file', 'list_directory'])
      );
      expect(boundNames(s.child)).toEqual(['read_file']);
      const parentRead = parentBound.find((t) => t.name === 'read_file');
      expect(Object.getPrototypeOf(s.child.bound[0])).toBe(parentRead);
      const [observation] = subagentObservations(s.parent);
      expect(observation.content).toBe('child done');
    },
    HANG_GUARD_MS
  );

  it(
    'a file’s model reaches the child: the dispatch runs on the model the file named',
    async () => {
      writeAgent('fast.md', agentFile('Runs fast.', 'FAST-BODY', 'model: special-model\n'));
      const s = await markdownSession({
        parentStep: dispatchOnce({ subagent: 'fast', task: 'x' }),
        childStep: () => new AIMessage('default model answered'),
        modelChild: { modelName: 'special-model', step: () => new AIMessage('special answered') },
      });
      await s.runner.processMessages([new HumanMessage('go')]);
      expect(s.resolveMarkdownAgent).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'special-model' }),
        expect.anything(),
        undefined
      );
      expect(s.modelChild!.calls.length).toBeGreaterThan(0);
      expect(s.child.calls).toHaveLength(0);
      const [observation] = subagentObservations(s.parent);
      expect(observation.content).toBe('special answered');
    },
    HANG_GUARD_MS
  );

  it(
    'with allowedTools: [] a malformed file is still warned with its path and field',
    async () => {
      writeAgent('good.md', agentFile('A good agent.', 'GOOD-BODY'));
      writeAgent('bad.md', agentFile('A bad agent.', 'BAD-BODY', 'permissions: all\n'));
      const s = await markdownSession({
        parentStep: () => new AIMessage('no tools'),
        childStep: () => new AIMessage('unused'),
        config: { allowedTools: [] },
      });
      const warnings = subagentWarnings(s.status);
      const bad = warnings.filter((message) =>
        message.includes(join('.gsloth', 'agents', 'bad.md'))
      );
      expect(bad).toHaveLength(1);
      expect(bad[0]).toContain('field "permissions"');
      // The valid file is named too, as a `subagents` entry is on the same run.
      expect(warnings.some((message) => message.startsWith('Subagent "good"'))).toBe(true);
      expect(s.runner.getAgent()!.getBoundTools!()).toEqual([]);
    },
    HANG_GUARD_MS
  );

  for (const [picked, other] of [
    ['alpha', 'beta'],
    ['beta', 'alpha'],
  ] as const) {
    it(
      `two agents with no profile each run their own body: dispatching ${picked} runs ${picked}`,
      async () => {
        writeAgent('alpha.md', agentFile('The alpha agent.', 'ALPHA-BODY-SENTINEL'));
        writeAgent('beta.md', agentFile('The beta agent.', 'BETA-BODY-SENTINEL'));
        const s = await markdownSession({
          parentStep: dispatchOnce({ subagent: picked, task: 'x' }),
          childStep: () => new AIMessage('child done'),
        });
        await s.runner.processMessages([new HumanMessage('go')]);
        const text = systemTextOf(s.child.calls[0]);
        expect(text).toContain(`${picked.toUpperCase()}-BODY-SENTINEL`);
        expect(text).not.toContain(`${other.toUpperCase()}-BODY-SENTINEL`);
        const [observation] = subagentObservations(s.parent);
        expect(observation.content).toBe('child done');
      },
      HANG_GUARD_MS
    );
  }

  it(
    'a malformed file is warned with its path and field, and its valid sibling is still offered',
    async () => {
      writeAgent('good.md', agentFile('A good agent.', 'GOOD-BODY'));
      writeAgent('bad.md', agentFile('A bad agent.', 'BAD-BODY', 'permissions: all\n'));
      const s = await markdownSession({
        parentStep: () => new AIMessage('no dispatch'),
        childStep: () => new AIMessage('unused'),
      });
      const warnings = s.status.mock.calls
        .map(([, message]) => String(message))
        .filter((message) => message.startsWith('Subagent "'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(join('.gsloth', 'agents', 'bad.md'));
      expect(warnings[0]).toContain('field "permissions"');
      const description = s.runner.getAgent()!.getBoundTools!().find(
        (t) => t.name === 'gth_subagent'
      )!.description;
      expect(description).toContain('- good: A good agent.');
      expect(description).not.toContain('- bad:');
    },
    HANG_GUARD_MS
  );
});
