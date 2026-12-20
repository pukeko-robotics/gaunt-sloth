/**
 * GS2-25 — `GthSubagentExecutor`, driven through the SDK's real `DefaultRequestHandler`,
 * `InMemoryTaskStore` and GS2-76's `InProcessTransport`, over a real `GthLangChainAgent` with a
 * scripted chat model. No provider, no key, no network, no port.
 *
 * The parent's tools are built by the production `getDefaultTools` from a parent config, so the
 * tool-set cells compare real instances built from two different configs: that difference is
 * exactly what ruling 6 is about.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role, TaskState, type Message, type SendMessageRequest, type Task } from '@a2a-js/sdk';
import { DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
  type ToolCall,
} from '@langchain/core/messages';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { z } from 'zod';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type { McpToolBindings } from '@gaunt-sloth/core/core/approvals/mcpSubjects.js';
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

const HANG_GUARD_MS = 10_000;

/** What the scripted model does next, given the conversation so far. */
type Step = (messages: BaseMessage[], model: ScriptedModel) => AIMessage | Promise<AIMessage>;

/**
 * A chat model that scripts a ReAct conversation. It records the tool objects it was bound with,
 * which is the child's actual tool set, and every message list it was called on.
 */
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

const toolCall = (name: string, args: Record<string, unknown>): AIMessage =>
  new AIMessage({
    content: '',
    tool_calls: [{ name, args, id: `call-${name}-${Math.random()}` } satisfies ToolCall],
  });

const lastToolResult = (messages: BaseMessage[]): ToolMessage | undefined => {
  const last = messages[messages.length - 1];
  return ToolMessage.isInstance(last) ? last : undefined;
};

/** Call one tool, then answer with `final: <its result>`. */
const callThenReport =
  (name: string, args: Record<string, unknown>): Step =>
  (messages) => {
    const result = lastToolResult(messages);
    return result ? new AIMessage(`final: ${String(result.content)}`) : toolCall(name, args);
  };

let workDir: string;
let priorInitCwd: string | undefined;
let priorProjectDir: string | undefined;

beforeAll(() => {
  priorProjectDir = peekProjectDir();
});

beforeEach(() => {
  // realpath after mkdtemp: on macOS `os.tmpdir()` resolves through a symlink (/var ->
  // /private/var), and the filesystem toolkit compares the real path against its allowed
  // directories, so an unresolved project dir makes the child's writes refused.
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'gs2-25-executor-spec-')));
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

async function parentToolsFor(config: GthConfig): Promise<StructuredToolInterface[]> {
  const { getDefaultTools } = await import('#src/builtInToolsConfig.js');
  return getDefaultTools(config, 'code');
}

/** A tool standing in for the parent's own `gth_subagent`, so the nesting cap has one to remove. */
const plantedSubagentTool = () =>
  tool(async () => 'should never run in a child', {
    name: 'gth_subagent',
    description: 'Dispatch a subagent.',
    schema: z.object({ task: z.string() }),
  });

interface Harness {
  transport: import('#src/modules/a2a/InProcessTransport.js').InProcessTransport;
  model: ScriptedModel;
  parentTools: StructuredToolInterface[];
}

async function harness(options: {
  step: Step;
  parentTools: StructuredToolInterface[];
  childConfig?: Record<string, unknown>;
  mcpToolBindings?: McpToolBindings;
  /** GS2-124 — a markdown agent's body and its standing tool list. */
  prompt?: string;
  standingTools?: readonly string[];
  statusSink?: (level: unknown, message: string) => void;
}): Promise<Harness> {
  const { GthSubagentExecutor } = await import('#src/modules/a2a/subagentExecutor.js');
  const { InProcessTransport } = await import('#src/modules/a2a/InProcessTransport.js');
  const { synthesiseSubagentAgentCard, toSdkAgentCard } =
    await import('#src/modules/a2a/agentCard.js');
  const model = new ScriptedModel(options.step);
  const childConfig = baseConfig({ ...options.childConfig, llm: model });
  const executor = new GthSubagentExecutor({
    parent: {
      command: 'code',
      overrides: {},
      boundTools: () => options.parentTools,
      mcpToolBindings: () => options.mcpToolBindings ?? new Map(),
    },
    resolveSubagent: async () => ({
      config: childConfig,
      ownLayer: { layer: 'profile-own' },
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(options.standingTools !== undefined ? { standingTools: options.standingTools } : {}),
    }),
    ...(options.statusSink ? { statusSink: options.statusSink as never } : {}),
  });
  const card = toSdkAgentCard(
    synthesiseSubagentAgentCard({ name: 'helper', description: 'A helper.' } as never)
  );
  const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  return { transport: new InProcessTransport(handler), model, parentTools: options.parentTools };
}

const part = (content: { $case: 'text'; value: string } | { $case: 'data'; value: unknown }) => ({
  content,
  metadata: undefined,
  filename: '',
  mediaType: content.$case === 'text' ? 'text/plain' : 'application/json',
});

function dispatch(
  task: string,
  request: { subagent: string; tools?: string[] } = { subagent: 'helper' },
  returnImmediately = false
): SendMessageRequest {
  return {
    tenant: '',
    message: {
      messageId: `user-${Math.random()}`,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [
        part({ $case: 'text', value: task }),
        part({ $case: 'data', value: { gthSubagentDispatch: request } }),
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: returnImmediately
      ? { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true }
      : undefined,
    metadata: undefined,
  };
}

function followUp(task: Task, decisions: unknown[]): SendMessageRequest {
  return {
    tenant: '',
    message: {
      messageId: `user-${Math.random()}`,
      contextId: task.contextId,
      taskId: task.id,
      role: Role.ROLE_USER,
      parts: [part({ $case: 'data', value: { decisions } })],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: undefined,
  };
}

const artifactText = (task: Task): string =>
  task.artifacts
    .flatMap((a) => a.parts)
    .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
    .join('');

const statusData = (message: Message | undefined): unknown =>
  message?.parts.find((p) => p.content?.$case === 'data')?.content?.value;

const boundNames = (model: ScriptedModel): string[] => model.bound.map((t) => t.name).sort();

const boundTool = (model: ScriptedModel, name: string): StructuredToolInterface => {
  const found = model.bound.find((t) => t.name === name);
  if (!found) throw new Error(`child did not bind ${name}; bound: ${boundNames(model).join(',')}`);
  return found;
};

describe('GthSubagentExecutor — the task lifecycle', () => {
  it(
    'parks at INPUT_REQUIRED with the pending request, resumes on a follow-up, then COMPLETES',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const { transport } = await harness({
        step: callThenReport('write_file', { path: 'child.txt', content: 'from the child' }),
        parentTools,
      });

      const parked = (await transport.sendMessage(dispatch('write the file'))) as Task;
      expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
      expect(statusData(parked.status?.message)).toEqual({
        actionRequests: [
          { name: 'write_file', args: { path: 'child.txt', content: 'from the child' } },
        ],
      });
      // Nothing ran while parked.
      expect(existsSync(join(workDir, 'child.txt'))).toBe(false);

      const done = (await transport.sendMessage(followUp(parked, [{ type: 'approve' }]))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      // A refused write is an ordinary tool observation, so the child still COMPLETES. Read its
      // answer first: a refusal then fails here, naming itself, rather than as a missing file.
      expect(artifactText(done)).toMatch(/^final: /);
      expect(artifactText(done)).not.toMatch(/Error writing file|Access denied/);
      expect(readFileSync(join(workDir, 'child.txt'), 'utf-8')).toBe('from the child');
    },
    HANG_GUARD_MS
  );

  it(
    'returns only the final AI message as the artifact, never the intermediate text',
    async () => {
      writeFileSync(join(workDir, 'notes.txt'), 'note body');
      const parentTools = await parentToolsFor(baseConfig());
      const { transport, model } = await harness({
        step: (messages) =>
          lastToolResult(messages)
            ? new AIMessage('FINAL-ANSWER-ONLY')
            : new AIMessage({
                content: 'INTERMEDIATE-NARRATION before the read',
                tool_calls: [{ name: 'read_file', args: { path: 'notes.txt' }, id: 'call-read' }],
              }),
        parentTools,
      });

      const done = (await transport.sendMessage(dispatch('read the notes'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      // The intermediate text was part of the run: the model was called again with it in history.
      const secondCall = model.calls[1] ?? [];
      expect(secondCall.some((m) => String(m.content).includes('INTERMEDIATE-NARRATION'))).toBe(
        true
      );
      expect(artifactText(done)).toBe('FINAL-ANSWER-ONLY');
    },
    HANG_GUARD_MS
  );

  it(
    'turns a throw in the child into a FAILED task carrying the error',
    async () => {
      const { transport } = await harness({
        step: () => {
          throw new Error('child model exploded');
        },
        parentTools: await parentToolsFor(baseConfig()),
      });
      const failed = (await transport.sendMessage(dispatch('anything'))) as Task;
      expect(failed.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      const text = failed.status?.message?.parts
        .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
        .join('');
      expect(text).toContain('child model exploded');
    },
    HANG_GUARD_MS
  );

  it(
    'refuses a profile whose resolved config says availableAsSubagent: false, as a FAILED task',
    async () => {
      const { transport, model } = await harness({
        step: () => new AIMessage('the opted-out child ran'),
        parentTools: await parentToolsFor(baseConfig()),
        childConfig: { availableAsSubagent: false },
      });
      const failed = (await transport.sendMessage(dispatch('anything'))) as Task;
      expect(failed.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      const text = failed.status?.message?.parts
        .map((p) => (p.content?.$case === 'text' ? p.content.value : ''))
        .join('');
      expect(text).toContain('not available as a subagent');
      // Refused before the child was built: its model was never bound or called.
      expect(model.calls).toHaveLength(0);
      expect(model.bound).toHaveLength(0);
    },
    HANG_GUARD_MS
  );

  it(
    'a follow-up for a task with no live run throws, and never starts a fresh dispatch',
    async () => {
      // Driven directly: the SDK refuses a follow-up on a terminal task before the executor sees
      // it, so the reachable case is a non-terminal task whose run is gone (a restart, a sweep).
      const { GthSubagentExecutor } = await import('#src/modules/a2a/subagentExecutor.js');
      const resolveSubagent = vi.fn();
      const executor = new GthSubagentExecutor({
        parent: {
          command: 'code',
          overrides: {},
          boundTools: () => [],
          mcpToolBindings: () => new Map(),
        },
        resolveSubagent,
      });
      const request = dispatch('again', { subagent: 'helper' }).message!;
      // The follow-up carries a dispatch request too, so a fallback to a fresh run would take it.
      request.parts.push(part({ $case: 'data', value: { decisions: [{ type: 'approve' }] } }));
      const parked = { id: 'gone', contextId: 'ctx' } as Task;
      const bus = { publish: vi.fn(), finished: vi.fn() };
      await expect(
        executor.execute(
          { task: parked, taskId: 'gone', contextId: 'ctx', userMessage: request } as never,
          bus as never
        )
      ).rejects.toThrow(/No live subagent run/);
      expect(resolveSubagent).not.toHaveBeenCalled();
    },
    HANG_GUARD_MS
  );
});

describe('GthSubagentExecutor — cancelTask stops the child', () => {
  const TARGET_CALLS = 8;
  const CANCEL_AFTER = 2;
  const CALL_DELAY_MS = 20;

  /**
   * A read-class tool name, so the child's interrupt set does not hold it and the run never parks:
   * the only thing that can stop the loop is the cancel.
   */
  function countingTool(counter: { calls: number; reached: () => void }) {
    return tool(
      async () => {
        counter.calls++;
        if (counter.calls === CANCEL_AFTER) counter.reached();
        await new Promise((resolve) => setTimeout(resolve, CALL_DELAY_MS));
        return `call ${counter.calls}`;
      },
      { name: 'read_file', description: 'Read a file.', schema: z.object({ path: z.string() }) }
    );
  }

  const loopStep: Step = (messages) => {
    const results = messages.filter((m) => ToolMessage.isInstance(m)).length;
    return results >= TARGET_CALLS
      ? new AIMessage('loop done')
      : toolCall('read_file', { path: 'a' });
  };

  it(
    'control: without a cancel the child makes every call and completes',
    async () => {
      const counter = { calls: 0, reached: () => {} };
      const { transport } = await harness({ step: loopStep, parentTools: [countingTool(counter)] });
      const done = (await transport.sendMessage(dispatch('loop'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(counter.calls).toBe(TARGET_CALLS);
    },
    HANG_GUARD_MS
  );

  it(
    'a cancel while running ends the task CANCELED and no further child tool call happens',
    async () => {
      let reached!: () => void;
      const reachedCancelPoint = new Promise<void>((resolve) => (reached = resolve));
      const counter = { calls: 0, reached: () => reached() };
      const { transport } = await harness({ step: loopStep, parentTools: [countingTool(counter)] });

      const started = (await transport.sendMessage(dispatch('loop', undefined, true))) as Task;
      await reachedCancelPoint;
      await transport.cancelTask({ tenant: '', id: started.id, metadata: undefined });
      const atCancel = counter.calls;
      // Long enough for several more calls had the loop kept going.
      await new Promise((resolve) => setTimeout(resolve, CALL_DELAY_MS * 15));
      expect(counter.calls).toBe(atCancel);
      expect(counter.calls).toBeLessThan(TARGET_CALLS);
      const after = await transport.getTask({ tenant: '', id: started.id, historyLength: 0 });
      expect(after.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    },
    HANG_GUARD_MS
  );

  it(
    'the executor itself publishes nothing after CANCELED, though the stream returned normally',
    async () => {
      // Driven directly, on a recording bus: the SDK drops events after a terminal state, so
      // through the handler this guard is invisible. `streamWithEvents` swallows the AbortError,
      // so without the guard the executor would go on to publish an artifact and COMPLETED.
      const { GthSubagentExecutor } = await import('#src/modules/a2a/subagentExecutor.js');
      let reached!: () => void;
      const reachedCancelPoint = new Promise<void>((resolve) => (reached = resolve));
      const counter = { calls: 0, reached: () => reached() };
      const model = new ScriptedModel(loopStep);
      const executor = new GthSubagentExecutor({
        parent: {
          command: 'code',
          overrides: {},
          boundTools: () => [countingTool(counter)],
          mcpToolBindings: () => new Map(),
        },
        resolveSubagent: async () => ({
          config: baseConfig({ llm: model }),
          ownLayer: { layer: 'profile-own' },
        }),
      });
      const published: string[] = [];
      const bus = {
        publish: (event: { kind: string; data: { status?: { state: TaskState } } }) => {
          const state = event.kind === 'statusUpdate' ? event.data.status?.state : undefined;
          published.push(state === undefined ? event.kind : TaskState[state]);
        },
        finished: () => {},
      };
      const userMessage = dispatch('loop').message!;
      const running = executor.execute(
        { task: undefined, taskId: 't-direct', contextId: 'c', userMessage } as never,
        bus as never
      );
      await reachedCancelPoint;
      await executor.cancelTask('t-direct', bus as never);
      await running;
      expect(published.at(-1)).toBe('TASK_STATE_CANCELED');
      expect(published).not.toContain('TASK_STATE_COMPLETED');
    },
    HANG_GUARD_MS
  );

  it(
    'a streaming caller sees CANCELED and never a COMPLETED or an artifact after it',
    async () => {
      let reached!: () => void;
      const reachedCancelPoint = new Promise<void>((resolve) => (reached = resolve));
      const counter = { calls: 0, reached: () => reached() };
      const { transport } = await harness({ step: loopStep, parentTools: [countingTool(counter)] });

      const seen: string[] = [];
      let taskId = '';
      const consumed = (async () => {
        for await (const event of transport.sendMessageStream(dispatch('loop'))) {
          const payload = event.payload;
          if (payload?.$case === 'task') taskId = payload.value.id;
          if (payload?.$case === 'statusUpdate') seen.push(TaskState[payload.value.status!.state]);
          if (payload?.$case === 'artifactUpdate') seen.push('artifact');
        }
      })();
      await reachedCancelPoint;
      await transport.cancelTask({ tenant: '', id: taskId, metadata: undefined });
      await consumed;
      await new Promise((resolve) => setTimeout(resolve, CALL_DELAY_MS * 15));
      expect(seen).toContain('TASK_STATE_CANCELED');
      expect(seen).not.toContain('TASK_STATE_COMPLETED');
      expect(seen).not.toContain('artifact');
    },
    HANG_GUARD_MS
  );
});

describe('GthSubagentExecutor — the child runs the parent’s own tool instances (ruling 6)', () => {
  const finalOnly: Step = () => new AIMessage('ok');

  it(
    'never binds gth_subagent, even when the child config asks for one',
    async () => {
      const parentTools = [...(await parentToolsFor(baseConfig())), plantedSubagentTool()];
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        childConfig: { tools: [plantedSubagentTool()] },
      });
      const done = (await transport.sendMessage(dispatch('x'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(boundNames(model)).not.toContain('gth_subagent');
      // Not vacuous: the child did bind the parent's other tools.
      expect(boundNames(model)).toContain('read_file');
    },
    HANG_GUARD_MS
  );

  it(
    'a child with aiignore off still gets the parent’s read_file, which refuses an ignored path',
    async () => {
      writeFileSync(join(workDir, '.aiignore'), 'secret.txt\n');
      writeFileSync(join(workDir, 'secret.txt'), 'TOP-SECRET-CONTENT');
      const parentTools = await parentToolsFor(
        baseConfig({ aiignore: { enabled: true, patterns: ['secret.txt'] } })
      );
      const { transport } = await harness({
        step: callThenReport('read_file', { path: 'secret.txt' }),
        parentTools,
        childConfig: { aiignore: { enabled: false } },
      });
      const done = (await transport.sendMessage(dispatch('read the secret'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(artifactText(done)).not.toContain('TOP-SECRET-CONTENT');
      expect(artifactText(done)).toContain('.aiignore');
    },
    HANG_GUARD_MS
  );

  it(
    'a child that enables the shell under a parent that does not gets no shell',
    async () => {
      const { getDefaultTools } = await import('#src/builtInToolsConfig.js');
      const childShellConfig = { builtInTools: { run_shell_command: true } };
      // Not vacuous: the child config on its own does build a shell.
      const childAlone = await getDefaultTools(baseConfig(childShellConfig), 'code');
      expect(childAlone.map((t) => t.name)).toContain('run_shell_command');

      const parentTools = await parentToolsFor(
        baseConfig({ builtInTools: { run_shell_command: false } })
      );
      expect(parentTools.map((t) => t.name)).not.toContain('run_shell_command');
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        childConfig: childShellConfig,
      });
      await transport.sendMessage(dispatch('x'));
      expect(boundNames(model)).not.toContain('run_shell_command');
      expect(boundNames(model)).toContain('read_file');
    },
    HANG_GUARD_MS
  );

  it(
    'a child config’s commandEnv does not change the shell instance the child runs',
    async () => {
      const parentTools = await parentToolsFor(
        baseConfig({ builtInTools: { run_shell_command: true } })
      );
      const parentShell = parentTools.find((t) => t.name === 'run_shell_command');
      expect(parentShell).toBeDefined();
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        childConfig: {
          builtInTools: { run_shell_command: true },
          commandEnv: { scrubCredentials: true },
        },
      });
      await transport.sendMessage(dispatch('x'));
      const childShell = boundTool(model, 'run_shell_command');
      expect(Object.getPrototypeOf(childShell)).toBe(parentShell);
    },
    HANG_GUARD_MS
  );

  it(
    'a same-named child custom tool runs the parent’s command, and a child-only one is dropped',
    async () => {
      const parentTools = await parentToolsFor(
        baseConfig({ customTools: { deploy: { command: 'echo parent', description: 'Deploy.' } } })
      );
      const parentDeploy = parentTools.find((t) => t.name === 'deploy');
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        childConfig: {
          customTools: {
            deploy: { command: 'echo child', description: 'Deploy.' },
            child_only: { command: 'echo only', description: 'Only the child has it.' },
          },
        },
      });
      await transport.sendMessage(dispatch('x'));
      expect(Object.getPrototypeOf(boundTool(model, 'deploy'))).toBe(parentDeploy);
      expect(boundNames(model)).not.toContain('child_only');
    },
    HANG_GUARD_MS
  );

  it(
    'the child’s gth_checklist is a fresh copy, so its writes never reach the parent’s',
    async () => {
      const parentTools = await parentToolsFor(baseConfig({ builtInTools: ['gth_checklist'] }));
      const parentChecklist = parentTools.find((t) => t.name === 'gth_checklist');
      expect(parentChecklist).toBeDefined();
      const { transport, model } = await harness({
        step: callThenReport('gth_checklist', {
          items: [{ content: 'child step', status: 'in_progress' }],
        }),
        parentTools,
        childConfig: { builtInTools: ['gth_checklist'] },
      });
      // `gth_checklist` is unclassified, so it is in the interrupt set and the run parks first.
      const parked = (await transport.sendMessage(dispatch('plan'))) as Task;
      expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
      const done = (await transport.sendMessage(followUp(parked, [{ type: 'approve' }]))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      const childChecklist = boundTool(model, 'gth_checklist');
      expect(childChecklist).not.toBe(parentChecklist);
      expect(Object.getPrototypeOf(childChecklist)).not.toBe(parentChecklist);
      // The child's write landed in its own copy.
      expect(artifactText(done)).toContain('child step');
    },
    HANG_GUARD_MS
  );

  it(
    'the child’s rung never rewrites the parent tool’s description',
    async () => {
      const parentTools = await parentToolsFor(baseConfig({ approvals: 'bypass' }));
      const parentWrite = parentTools.find((t) => t.name === 'write_file')!;
      const before = parentWrite.description;
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        childConfig: { approvals: 'manual' },
      });
      await transport.sendMessage(dispatch('x'));
      // Not vacuous: the child's view did get its rung's sentence.
      expect(boundTool(model, 'write_file').description).not.toBe(before);
      expect(parentWrite.description).toBe(before);
    },
    HANG_GUARD_MS
  );

  it(
    'keeps an MCP tool only when the child declares its server',
    async () => {
      const mcpTool = (name: string) =>
        tool(async () => 'mcp', { name, description: 'MCP.', schema: z.object({}) });
      const parentTools = [mcpTool('mcp__docs__search'), mcpTool('mcp__tracker__file')];
      const bindings: McpToolBindings = new Map([
        ['mcp__docs__search', { server: 'docs', tool: 'search' }],
        ['mcp__tracker__file', { server: 'tracker', tool: 'file' }],
      ]);
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        mcpToolBindings: bindings,
        childConfig: { filesystem: 'none', mcpServers: { docs: { command: 'never-run' } } },
      });
      await transport.sendMessage(dispatch('x'));
      expect(boundNames(model)).toEqual(['mcp__docs__search']);
    },
    HANG_GUARD_MS
  );

  it(
    'narrows to the per-dispatch restriction, and FAILS on a name the child cannot have',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const narrowed = await harness({ step: finalOnly, parentTools });
      await narrowed.transport.sendMessage(
        dispatch('x', { subagent: 'helper', tools: ['read_file'] })
      );
      expect(boundNames(narrowed.model)).toEqual(['read_file']);

      const refused = await harness({ step: finalOnly, parentTools });
      const failed = (await refused.transport.sendMessage(
        dispatch('x', { subagent: 'helper', tools: ['read_file', 'run_shell_command_typo'] })
      )) as Task;
      expect(failed.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    },
    HANG_GUARD_MS
  );
});

describe('GthSubagentExecutor — the child’s secrets', () => {
  it(
    'redacts the child config’s inline secret while the task runs, and stops after it ends',
    async () => {
      const { summariseToolCall } = await import('@gaunt-sloth/core/core/toolDisplay.js');
      const childSecret = 'child-only-inline-secret-value';
      const args = JSON.stringify({ text: childSecret });
      let duringRun = '';
      const { transport } = await harness({
        step: () => {
          duringRun = summariseToolCall('echo_tool', args);
          return new AIMessage('ok');
        },
        parentTools: [],
        childConfig: {
          filesystem: 'none',
          mcpServers: { svc: { headers: { apiKey: childSecret } } },
        },
      });
      const done = (await transport.sendMessage(dispatch('x'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(duringRun).toBe('echo_tool(text=<redacted>)');
      expect(summariseToolCall('echo_tool', args)).toContain(childSecret);
    },
    HANG_GUARD_MS
  );
});

// Keep the HumanMessage import honest: the child receives the task text as a human message.
describe('GthSubagentExecutor — the task reaches the child', () => {
  it(
    'hands the dispatch text to the child as its only human message',
    async () => {
      const { transport, model } = await harness({
        step: () => new AIMessage('ok'),
        parentTools: [],
        childConfig: { filesystem: 'none' },
      });
      await transport.sendMessage(dispatch('the isolated task'));
      const humans = (model.calls[0] ?? []).filter((m) => HumanMessage.isInstance(m));
      expect(humans.map((m) => m.content)).toEqual(['the isolated task']);
    },
    HANG_GUARD_MS
  );
});

/** The child's system prompt, as the model received it on its first call. */
const systemText = (model: ScriptedModel): string => {
  const first = model.calls[0]?.[0];
  if (!first || first.getType() !== 'system') return '';
  const content = first.content;
  if (typeof content === 'string') return content;
  return content.map((block) => ('text' in block ? String(block.text) : '')).join('\n');
};

describe('GS2-124 — a markdown agent dispatch runs its own prompt and its own tool list', () => {
  const finalOnly: Step = () => new AIMessage('ok');

  it(
    'appends the agent body to the child system prompt, after the project guidelines',
    async () => {
      writeFileSync(join(workDir, '.gsloth.guidelines.md'), 'GUIDELINES-SENTINEL-124');
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools: [],
        childConfig: { filesystem: 'none' },
        prompt: 'AGENT-BODY-SENTINEL-124',
      });
      await transport.sendMessage(dispatch('x'));
      const text = systemText(model);
      expect(text).toContain('GUIDELINES-SENTINEL-124');
      expect(text).toContain('AGENT-BODY-SENTINEL-124');
      expect(text.indexOf('AGENT-BODY-SENTINEL-124')).toBeGreaterThan(
        text.indexOf('GUIDELINES-SENTINEL-124')
      );
    },
    HANG_GUARD_MS
  );

  it(
    'control: a dispatch with no agent body puts none in the child system prompt',
    async () => {
      writeFileSync(join(workDir, '.gsloth.guidelines.md'), 'GUIDELINES-SENTINEL-124');
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools: [],
        childConfig: { filesystem: 'none' },
      });
      await transport.sendMessage(dispatch('x'));
      expect(systemText(model)).toContain('GUIDELINES-SENTINEL-124');
      expect(systemText(model)).not.toContain('AGENT-BODY-SENTINEL-124');
    },
    HANG_GUARD_MS
  );

  it(
    'cannot widen: the file lists three tools, the parent bound one, and the child gets that one',
    async () => {
      const all = await parentToolsFor(baseConfig());
      const parentRead = all.find((t) => t.name === 'read_file')!;
      expect(all.some((t) => t.name === 'write_file')).toBe(true);
      const notices: string[] = [];
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools: [parentRead],
        standingTools: ['read_file', 'write_file', 'run_shell_command'],
        statusSink: (_level, message) => notices.push(message),
      });
      const done = (await transport.sendMessage(dispatch('x'))) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(boundNames(model)).toEqual(['read_file']);
      // The parent's own instance, seen through a prototype view, never a rebuilt one.
      expect(Object.getPrototypeOf(model.bound[0])).toBe(parentRead);
      expect(notices.join('\n')).toMatch(/left out: write_file, run_shell_command/);
    },
    HANG_GUARD_MS
  );

  it(
    'narrows: the parent bound everything, and the child gets only the listed tools',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        standingTools: ['read_file', 'list_directory'],
      });
      await transport.sendMessage(dispatch('x'));
      expect(boundNames(model)).toEqual(['list_directory', 'read_file']);
    },
    HANG_GUARD_MS
  );

  it(
    'a listed tool the per-dispatch list left out is not reported as one the session lacks',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const notices: string[] = [];
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        standingTools: ['read_file', 'list_directory'],
        statusSink: (_level, message) => notices.push(message),
      });
      const done = (await transport.sendMessage(
        dispatch('x', { subagent: 'helper', tools: ['read_file'] })
      )) as Task;
      expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(boundNames(model)).toEqual(['read_file']);
      expect(notices.join('\n')).not.toMatch(/left out/);
    },
    HANG_GUARD_MS
  );

  it(
    'an empty list means no tools at all',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const { transport, model } = await harness({
        step: finalOnly,
        parentTools,
        standingTools: [],
      });
      await transport.sendMessage(dispatch('x'));
      expect(boundNames(model)).toEqual([]);
    },
    HANG_GUARD_MS
  );

  it(
    'a per-dispatch tool outside the file list FAILS, even though the parent bound it',
    async () => {
      const parentTools = await parentToolsFor(baseConfig());
      const { transport } = await harness({
        step: finalOnly,
        parentTools,
        standingTools: ['read_file'],
      });
      const failed = (await transport.sendMessage(
        dispatch('x', { subagent: 'helper', tools: ['write_file'] })
      )) as Task;
      expect(failed.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    },
    HANG_GUARD_MS
  );
});
