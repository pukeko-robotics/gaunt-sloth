import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';

/**
 * GS2-25 — the core plumbing for a subagent's approval request lifted into the parent graph.
 *
 * - The interrupt reader carries the lift's origin and claims no tool-call id for it.
 * - The approval prompt's sentence names the subagent (the two surfaces are compared in
 *   `packages/app/spec/approvalHeaderCrossSurface.e2e.spec.tsx`).
 * - A child config's inline secrets are redacted on a tool panel.
 * - Dispatching `gth_subagent` is never gated, at any rung.
 */

const systemUtilsMock = {
  waitForEscape: vi.fn(),
  stopWaitingForEscape: vi.fn(),
  getUseColour: vi.fn(() => false),
  stdout: { isTTY: false, write: vi.fn() },
  env: {} as Record<string, string | undefined>,
};
vi.mock('#src/utils/systemUtils.js', () => systemUtilsMock);

const consoleUtilsMock = {
  displayInfo: vi.fn(),
  displayToolIndication: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const runConfig: RunnableConfig = { configurable: { thread_id: 't1' } };

const LIFT_MARK = { name: 'reviewer', taskId: 'task-1', parentToolCallId: 'call_sub' };
const WRITE_ARGS = { path: 'a.txt', content: 'x' };

/**
 * A parent graph suspended on two interrupts: the `gth_subagent` tool's lifted request for the
 * child's `write_file`, and the parent's own `write_file` with the SAME arguments. The parent's last
 * AI message holds both calls, so a reader that matched the lifted request by name and arguments
 * would take the parent call's id for it.
 */
const suspendedState = (mark: unknown) => ({
  tasks: [
    {
      interrupts: [
        {
          value: {
            actionRequests: [{ name: 'write_file', args: WRITE_ARGS }],
            gthSubagent: mark,
          },
        },
      ],
    },
    { interrupts: [{ value: { actionRequests: [{ name: 'write_file', args: WRITE_ARGS }] } }] },
  ],
  values: {
    messages: [
      new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'gth_subagent',
            args: { subagent: 'reviewer' },
            id: 'call_sub',
            type: 'tool_call',
          },
          { name: 'write_file', args: WRITE_ARGS, id: 'call_write', type: 'tool_call' },
        ],
      }),
    ],
  },
});

async function makeAgent(state: unknown) {
  const { GthAbstractAgent } = await import('#src/core/GthAbstractAgent.js');
  class TestAgent extends GthAbstractAgent {
    async init(): Promise<void> {
      /* graph injected directly */
    }
  }
  const agent = new TestAgent(() => {});
  (agent as any).config = { writeBinaryOutputsToFile: false };
  (agent as any).agent = {
    async getState() {
      return state;
    },
  };
  return agent as any;
}

describe('GS2-25 — a lifted subagent request', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
    systemUtilsMock.getUseColour.mockReturnValue(false);
    systemUtilsMock.env = {};
  });

  it('carries its origin and claims no id, even beside a parent sibling with the same name and args', async () => {
    const agent = await makeAgent(suspendedState(LIFT_MARK));
    const pending = await agent.getPendingToolInterrupts(runConfig);
    expect(pending).toEqual([
      { name: 'write_file', args: WRITE_ARGS, origin: LIFT_MARK },
      // The parent's own request still gets its own call's id: the lift used nothing up.
      { name: 'write_file', args: WRITE_ARGS, id: 'call_write' },
    ]);
  });

  it('treats a malformed mark as no mark at all', async () => {
    // Each fixture is the valid mark with exactly one field broken.
    for (const mark of [
      { ...LIFT_MARK, name: '' },
      { ...LIFT_MARK, taskId: 7 },
      { name: LIFT_MARK.name, taskId: LIFT_MARK.taskId },
      'reviewer',
    ]) {
      const agent = await makeAgent(suspendedState(mark));
      const pending = await agent.getPendingToolInterrupts(runConfig);
      expect(pending[0]).toEqual({ name: 'write_file', args: WRITE_ARGS, id: 'call_write' });
    }
  });

  /**
   * GS2-123, review finding 3: a malformed REMOTE mark is not "no mark". Read as none, the remote
   * agent's request would be judged as this session's own call; it stays remote and is marked
   * unattributed, for the gate to refuse.
   */
  it('keeps a malformed remote mark remote, unattributed, and claims no id for it', async () => {
    for (const mark of [
      { ...LIFT_MARK, taskId: '' },
      { name: LIFT_MARK.name, parentToolCallId: LIFT_MARK.parentToolCallId },
      { ...LIFT_MARK, name: 42 },
      null,
      'remote',
    ]) {
      const state = suspendedState(undefined);
      const value = state.tasks[0].interrupts[0].value as Record<string, unknown>;
      delete value.gthSubagent;
      value.gthRemoteAgent = mark;
      const agent = await makeAgent(state);
      const pending = await agent.getPendingToolInterrupts(runConfig);
      expect(pending[0]).toEqual({
        name: 'write_file',
        args: WRITE_ARGS,
        origin: {
          kind: 'remote-agent',
          name: '',
          taskId: '',
          parentToolCallId: '',
          unattributed: true,
        },
      });
      // The parent's own call keeps its id.
      expect(pending[1]).toEqual({ name: 'write_file', args: WRITE_ARGS, id: 'call_write' });
    }
  });

  it('control: a well-formed remote mark is attributed', async () => {
    const state = suspendedState(undefined);
    const value = state.tasks[0].interrupts[0].value as Record<string, unknown>;
    delete value.gthSubagent;
    value.gthRemoteAgent = LIFT_MARK;
    const pending = await (await makeAgent(state)).getPendingToolInterrupts(runConfig);
    expect(pending[0].origin).toEqual({ kind: 'remote-agent', ...LIFT_MARK });
  });

  it('is announced in the prompt sentence as the subagent, on every arm', async () => {
    const { approvalPromptHeader } = await import('#src/core/approvals/promptHeader.js');
    expect(
      approvalPromptHeader({
        name: 'write_file',
        subject: { kind: 'tool', name: 'write_file' },
        origin: LIFT_MARK,
      })
    ).toBe('The subagent reviewer wants to use the write_file tool');
    expect(
      approvalPromptHeader({
        name: 'run_shell_command',
        subject: { kind: 'shell', command: 'ls' },
        origin: LIFT_MARK,
      })
    ).toBe('The subagent reviewer wants to run a shell command via run_shell_command');
    // A name carrying a newline cannot lay down a second row in the dialog.
    expect(
      approvalPromptHeader({ name: 'write_file', origin: { ...LIFT_MARK, name: 'rev\niewer' } })
    ).not.toContain('\n');
    // The parent's own request is unchanged.
    expect(approvalPromptHeader({ name: 'write_file' })).toBe(
      'The agent wants to use the write_file tool'
    );
  });
});

describe('GS2-25 — a child config’s inline secrets on a tool panel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
    systemUtilsMock.env = {};
  });

  it('redacts a secret only the child config holds, and stops when the child is removed', async () => {
    const { summariseToolCall, setToolDisplayConfig, addToolDisplaySecretConfig } =
      await import('#src/core/toolDisplay.js');
    // Matches no provider pattern, and lives only in the CHILD config: the seam is the only path.
    const childSecret = 'child-profile-inline-secret';
    setToolDisplayConfig({ llm: { apiKey: 'parent-profile-inline-secret' } });
    const args = JSON.stringify({ text: childSecret });
    expect(summariseToolCall('echo_tool', args)).toContain(childSecret);

    const remove = addToolDisplaySecretConfig({ llm: { apiKey: childSecret } });
    expect(summariseToolCall('echo_tool', args)).toBe('echo_tool(text=<redacted>)');
    // The parent's own secret is still withheld beside it.
    expect(
      summariseToolCall('echo_tool', JSON.stringify({ text: 'parent-profile-inline-secret' }))
    ).toBe('echo_tool(text=<redacted>)');

    remove();
    expect(summariseToolCall('echo_tool', args)).toContain(childSecret);
  });
});

describe('GS2-25 — dispatching a subagent is free', () => {
  it('is not gated at manual, nor at any other rung', async () => {
    const { isToolGatedAtRung } = await import('#src/config/shell-policy.js');
    for (const rung of ['manual', 'write', 'assisted', 'auto'] as const) {
      expect(isToolGatedAtRung({ toolName: 'gth_subagent', rung, gateShell: true })).toBe(false);
    }
    // A tool with no access class is gated at manual, so the cell can tell the difference.
    expect(
      isToolGatedAtRung({ toolName: 'gth_unclassified', rung: 'manual', gateShell: true })
    ).toBe(true);
  });
});
