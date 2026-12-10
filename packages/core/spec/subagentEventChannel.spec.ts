import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '#src/core/types.js';

// The tool-output channel's default sink writes through these; a child's output must reach neither.
const consoleUtilsMock = {
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const systemUtilsMock = {
  stdout: {
    write: vi.fn(),
  },
};
vi.mock('#src/utils/systemUtils.js', () => systemUtilsMock);

describe('subagentEventChannel and the tool-output scope (GS2-25)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Fresh module instances, so a subscriber never leaks across cells.
    vi.resetModules();
  });

  it('inside a subagent scope, emitToolOutput goes to the subagent channel, wrapped for the parent call', async () => {
    const { emitToolOutput, subscribeToolOutput } = await import('#src/core/toolOutputChannel.js');
    const { runInSubagentScope, subscribeSubagentEvents } =
      await import('#src/core/subagentEventChannel.js');
    const toolListener = vi.fn();
    const subagentListener = vi.fn();
    subscribeToolOutput(toolListener);
    subscribeSubagentEvents(subagentListener);

    runInSubagentScope('parent-call', () =>
      emitToolOutput({ toolCallId: 'child-call', toolName: 'run', kind: 'output', text: 'x\n' })
    );

    expect(toolListener).not.toHaveBeenCalled();
    expect(subagentListener).toHaveBeenCalledWith({
      type: 'subagent_event',
      parentId: 'parent-call',
      event: { type: 'tool_output', id: 'child-call', name: 'run', chunk: 'x\n' },
    });
  });

  it('the scope reaches code that runs later, from work started inside it', async () => {
    const { emitToolOutput } = await import('#src/core/toolOutputChannel.js');
    const { runInSubagentScope, subscribeSubagentEvents } =
      await import('#src/core/subagentEventChannel.js');
    const subagentListener = vi.fn();
    subscribeSubagentEvents(subagentListener);

    await runInSubagentScope('parent-call', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      emitToolOutput({ toolName: 'run', kind: 'notice', text: 'later' });
    });

    expect(subagentListener).toHaveBeenCalledTimes(1);
    expect(subagentListener.mock.calls[0][0].parentId).toBe('parent-call');
  });

  it('inside a scope with no subagent subscriber, a child chunk is dropped, never written to the parent’s default sink', async () => {
    const { emitToolOutput } = await import('#src/core/toolOutputChannel.js');
    const { runInSubagentScope } = await import('#src/core/subagentEventChannel.js');

    runInSubagentScope('parent-call', () => {
      emitToolOutput({ toolName: 'run', kind: 'output', text: 'child out\n' });
      emitToolOutput({ toolName: 'run', kind: 'notice', text: 'child notice' });
      emitToolOutput({ toolName: 'run', kind: 'warning', text: 'child warning' });
    });

    expect(systemUtilsMock.stdout.write).not.toHaveBeenCalled();
    expect(consoleUtilsMock.displayInfo).not.toHaveBeenCalled();
    expect(consoleUtilsMock.displayWarning).not.toHaveBeenCalled();
  });

  it('outside a scope, emitToolOutput is unchanged: the parent’s own output reaches its listener', async () => {
    const { emitToolOutput, subscribeToolOutput } = await import('#src/core/toolOutputChannel.js');
    const { subscribeSubagentEvents } = await import('#src/core/subagentEventChannel.js');
    const toolListener = vi.fn();
    const subagentListener = vi.fn();
    subscribeToolOutput(toolListener);
    subscribeSubagentEvents(subagentListener);

    emitToolOutput({ toolCallId: 'own', toolName: 'run', kind: 'output', text: 'mine' });

    expect(toolListener).toHaveBeenCalledTimes(1);
    expect(subagentListener).not.toHaveBeenCalled();
  });

  it('mergeToolOutputIntoEvents merges the subagent channel in arrival order, and unsubscribes it after', async () => {
    const { mergeToolOutputIntoEvents } = await import('#src/core/toolOutputChannel.js');
    const { emitSubagentEvent, subscribeSubagentEvents } =
      await import('#src/core/subagentEventChannel.js');

    async function* inner(): AsyncGenerator<AgentStreamEvent> {
      yield { type: 'text', delta: 'a' };
      emitSubagentEvent('p1', { type: 'text', delta: 'child' });
      yield { type: 'text', delta: 'b' };
    }
    const out: AgentStreamEvent[] = [];
    for await (const event of mergeToolOutputIntoEvents(inner())) out.push(event);

    expect(out).toEqual([
      { type: 'text', delta: 'a' },
      { type: 'subagent_event', parentId: 'p1', event: { type: 'text', delta: 'child' } },
      { type: 'text', delta: 'b' },
    ]);

    // After the merge, its subscription is gone: a later event reaches only a new subscriber.
    const later = vi.fn();
    subscribeSubagentEvents(later);
    emitSubagentEvent('p2', { type: 'text', delta: 'after' });
    expect(later).toHaveBeenCalledTimes(1);
    expect(out).toHaveLength(3);
  });

  it('with no subscriber, emitSubagentEvent drops the event', async () => {
    const { emitSubagentEvent } = await import('#src/core/subagentEventChannel.js');
    expect(() => emitSubagentEvent('p', { type: 'text', delta: 'x' })).not.toThrow();
    expect(systemUtilsMock.stdout.write).not.toHaveBeenCalled();
  });
});
