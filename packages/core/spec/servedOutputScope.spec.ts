import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusLevel } from '#src/core/types.js';

/**
 * GS2-123 — inside a served-output scope (the agent `/a2a expose` serves from inside an
 * interactive session), live tool output and subagent events go to the served agent's status sink
 * and never to the process's single listener, which is the person's own TUI turn, nor to the
 * console. Outside the scope nothing changes, and each cell has that control.
 */

const consoleUtilsMock = {
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const systemUtilsMock = { stdout: { write: vi.fn() } };
vi.mock('#src/utils/systemUtils.js', () => systemUtilsMock);

describe('GS2-123 — servedOutputScope', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  const load = async () => ({
    ...(await import('#src/core/toolOutputChannel.js')),
    ...(await import('#src/core/servedOutputScope.js')),
    ...(await import('#src/core/subagentEventChannel.js')),
  });

  it('sends every kind of tool output to the sink, past the live turn, at its level', async () => {
    const { emitToolOutput, subscribeToolOutput, runInServedOutputScope } = await load();
    const turn = vi.fn();
    subscribeToolOutput(turn);
    const sink = vi.fn();

    runInServedOutputScope(sink, () => {
      emitToolOutput({ toolCallId: 'c1', toolName: 'greet', kind: 'notice', text: 'Executing' });
      emitToolOutput({ toolCallId: 'c1', toolName: 'greet', kind: 'output', text: 'hi\n' });
      emitToolOutput({ toolCallId: 'c1', toolName: 'greet', kind: 'warning', text: 'careful' });
      emitToolOutput({ toolCallId: 'c1', toolName: 'greet', kind: 'error', text: 'failed' });
    });

    expect(turn).not.toHaveBeenCalled();
    expect(sink.mock.calls).toEqual([
      [StatusLevel.INFO, 'Executing'],
      [StatusLevel.DEBUG, 'hi\n'],
      [StatusLevel.WARNING, 'careful'],
      [StatusLevel.ERROR, 'failed'],
    ]);
    expect(systemUtilsMock.stdout.write).not.toHaveBeenCalled();
    expect(consoleUtilsMock.displayInfo).not.toHaveBeenCalled();
  });

  it('reaches the live turn outside the scope (control)', async () => {
    const { emitToolOutput, subscribeToolOutput } = await load();
    const turn = vi.fn();
    subscribeToolOutput(turn);
    emitToolOutput({ toolName: 'greet', kind: 'notice', text: 'Executing' });
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it('keeps output that arrives later, from work the scope started, in the scope', async () => {
    const { emitToolOutput, subscribeToolOutput, runInServedOutputScope } = await load();
    const turn = vi.fn();
    subscribeToolOutput(turn);
    const sink = vi.fn();
    let late!: Promise<void>;
    runInServedOutputScope(sink, () => {
      late = new Promise<void>((done) =>
        setTimeout(() => {
          emitToolOutput({ toolName: 'greet', kind: 'output', text: 'late\n' });
          done();
        }, 1)
      );
    });
    await late;
    expect(turn).not.toHaveBeenCalled();
    expect(sink).toHaveBeenCalledWith(StatusLevel.DEBUG, 'late\n');
  });

  it('is checked before the subagent scope: a served agent’s subagent is the served agent’s', async () => {
    const { emitToolOutput, runInServedOutputScope, runInSubagentScope, subscribeSubagentEvents } =
      await load();
    const tree = vi.fn();
    subscribeSubagentEvents(tree);
    const sink = vi.fn();
    runInServedOutputScope(sink, () =>
      runInSubagentScope('parent-call', () =>
        emitToolOutput({ toolName: 'greet', kind: 'notice', text: 'child' })
      )
    );
    expect(tree).not.toHaveBeenCalled();
    expect(sink).toHaveBeenCalledWith(StatusLevel.INFO, 'child');
  });

  it('drops a subagent event emitted in the scope, and delivers it outside (control)', async () => {
    const { emitSubagentEvent, runInServedOutputScope, subscribeSubagentEvents } = await load();
    const tree = vi.fn();
    subscribeSubagentEvents(tree);
    const event = { type: 'tool_output' as const, name: 'status', chunk: 'x', isNotice: true };

    runInServedOutputScope(vi.fn(), () => emitSubagentEvent('parent-call', event));
    expect(tree).not.toHaveBeenCalled();

    emitSubagentEvent('parent-call', event);
    expect(tree).toHaveBeenCalledWith({ type: 'subagent_event', parentId: 'parent-call', event });
  });
});
