/**
 * TUI-C113 — the running row's `subagents: N` count.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **The segment**: `subagents: N` follows the interrupt hint while N > 0 and is absent at 0.
 *  2. **The row**: drawn on the running row at a wide terminal, clipped first on a narrow one with
 *     the interrupt hint kept, and never on the idle row, which stays byte-for-byte as it was.
 *  3. **The count**: N is the number of `gth_subagent` nodes still running; it rises on a dispatch,
 *     falls on its result, and a turn's end settles what the turn never saw finish.
 *  4. **The App**: the count shows while a dispatch runs, goes on its result, and does not come
 *     back on the next turn after a dispatch was cancelled with Esc.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { EventEmitter } from 'node:events';
import { render as inkRender } from 'ink';
import { render } from 'ink-testing-library';
import stripAnsi from 'strip-ansi';
import type { AgentStreamEvent } from '@gaunt-sloth/core/core/types.js';
import type { TuiAgent } from '#src/tui/types.js';
import { App } from '#src/tui/components/App.js';
import { StatusBar, runningRowText, subagentSegment } from '#src/tui/components/StatusBar.js';
import { foldSubagentTree, runningSubagentCount, settleSubagentTree } from '#src/tui/viewModel.js';

/** A stdout with a width, so the row's fit is decided at the width the spec names. */
class SizedStdout extends EventEmitter {
  frames: string[] = [];
  rows = 24;
  constructor(public columns: number) {
    super();
  }
  write = (frame: string) => {
    this.frames.push(frame);
  };
  lastFrame = () => this.frames[this.frames.length - 1];
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
  read = () => null;
}

/** The bar's frame at `columns`, ANSI stripped, as rows. */
function barRowsAt(columns: number, node: React.ReactElement): string[] {
  const stdout = new SizedStdout(columns);
  const instance = inkRender(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const rows = stripAnsi(stdout.lastFrame() ?? '').split('\n');
  instance.unmount();
  return rows;
}

const assisted = { rung: 'assisted' as const };
const bypass = { rung: 'bypass' as const };

const runningBar = (
  columns: number,
  subagentCount: number | undefined,
  approvals: { rung: 'assisted' | 'bypass' } = assisted
) => (
  <StatusBar
    running
    mode="code"
    turnCount={2}
    columns={columns}
    subagentCount={subagentCount}
    approvals={approvals}
  />
);

describe('TUI-C113 — the segment', () => {
  it('reads subagents: N after the interrupt hint while N > 0, and is absent at 0', () => {
    expect(subagentSegment(0)).toBeNull();
    expect(subagentSegment(undefined)).toBeNull();
    expect(subagentSegment(2)).toBe('subagents: 2');
    expect(runningRowText(undefined, 1)).toBe('Thinking… (Esc to interrupt)  ·  subagents: 1');
    expect(runningRowText('Rating a command…', 2)).toBe(
      'Rating a command… (Esc to interrupt)  ·  subagents: 2'
    );
    expect(runningRowText(undefined, 0)).toBe('Thinking… (Esc to interrupt)');
    expect(runningRowText(undefined)).toBe('Thinking… (Esc to interrupt)');
  });
});

describe('TUI-C113 — the row', () => {
  it('shows the count on the running row at a wide terminal, and nothing at 0', () => {
    const shown = barRowsAt(120, runningBar(120, 1));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(
      /^. Thinking… \(Esc to interrupt\) {2}· {2}subagents: 1 {2}· {2}approvals: Assisted \(auto-rater\)$/
    );
    const hidden = barRowsAt(120, runningBar(120, 0));
    expect(hidden).toHaveLength(1);
    expect(hidden[0]).not.toContain('subagents');
    expect(hidden[0]).toMatch(
      /^. Thinking… \(Esc to interrupt\) {2}· {2}approvals: Assisted \(auto-rater\)$/
    );
  });

  it('narrow, assisted: the badge goes, then the count is clipped before the interrupt hint', () => {
    // 47 cells of spinner, label, hint and count: at 40 the badge is gone and the count is clipped.
    const narrow = barRowsAt(40, runningBar(40, 1));
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toHaveLength(40);
    expect(narrow[0]).toMatch(/^. Thinking… \(Esc to interrupt\) {2}· {2}suba…$/);
    // At 31 all that is left of the count is the ellipsis, and the interrupt hint holds whole.
    const tight = barRowsAt(31, runningBar(31, 1));
    expect(tight).toHaveLength(1);
    expect(tight[0]).toMatch(/^. Thinking… \(Esc to interrupt\)…$/);
  });

  it('narrow, bypass: the badge holds and the count is what gives way', () => {
    const rows = barRowsAt(45, runningBar(45, 3, bypass));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^. Thinking… \(Esc to interrupt\) {2}· … ⚡ Bypass$/);
    expect(rows[0]).not.toContain('subagents: 3');
    expect(rows[0]).toContain('⚡ Bypass');
  });

  it('is never drawn on the idle row, which stays as it was', () => {
    const idle = (subagentCount?: number) =>
      barRowsAt(
        120,
        <StatusBar
          running={false}
          mode="code"
          turnCount={2}
          columns={120}
          subagentCount={subagentCount}
        />
      );
    expect(idle(2)).toEqual(idle(undefined));
    expect(idle(2)).toEqual(['code  ·  turns: 2  ·  ready']);
  });
});

const start = (id: string): AgentStreamEvent => ({ type: 'tool_start', id, name: 'gth_subagent' });
const result = (id: string): AgentStreamEvent => ({
  type: 'tool_result',
  id,
  content: 'finished',
});

describe('TUI-C113 — the count', () => {
  it('rises on a dispatch and falls back to 0 on completion', () => {
    expect(runningSubagentCount(foldSubagentTree([]))).toBe(0);
    expect(runningSubagentCount(foldSubagentTree([start('a')]))).toBe(1);
    expect(runningSubagentCount(foldSubagentTree([start('a'), start('b')]))).toBe(2);
    expect(runningSubagentCount(foldSubagentTree([start('a'), start('b'), result('a')]))).toBe(1);
    expect(
      runningSubagentCount(foldSubagentTree([start('a'), start('b'), result('a'), result('b')]))
    ).toBe(0);
  });

  it('does not count another tool', () => {
    const tree = foldSubagentTree([{ type: 'tool_start', id: 'x', name: 'read_file' }]);
    expect(runningSubagentCount(tree)).toBe(0);
  });

  it('falls back to 0 on cancellation: the turn end settles a dispatch as stopped', () => {
    const cancelled = foldSubagentTree([start('a'), start('b'), result('b')]);
    expect(runningSubagentCount(cancelled)).toBe(1);
    const settled = settleSubagentTree(cancelled);
    expect(runningSubagentCount(settled)).toBe(0);
    expect(settled.nodes.map((n) => n.status)).toEqual(['stopped', 'done']);
  });
});

/**
 * A turn that dispatches one subagent, optionally ends it, then blocks until aborted, so the
 * running row stays up while the frame is read.
 */
function dispatchingAgent(script: AgentStreamEvent[][]): TuiAgent {
  let turn = 0;
  return {
    async *runTurn(_input, signal) {
      const events = script[Math.min(turn, script.length - 1)];
      turn += 1;
      for (const event of events) {
        yield event;
        await Promise.resolve();
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve());
      });
    },
  };
}

const baseProps = {
  mode: 'chat',
  readyMessage: '\nGaunt Sloth is ready to chat. Type your prompt.',
  exitMessage: "Type 'exit' to leave chat · /help for commands\n",
};
const ESC = String.fromCharCode(27);

describe('TUI-C113 — the App', () => {
  it('shows the count while a dispatch runs and drops it on its result', async () => {
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const agent: TuiAgent = {
      async *runTurn(_input, signal) {
        yield start('s1');
        await gate;
        yield result('s1');
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve());
        });
      },
    };
    const { stdin, lastFrame, unmount } = render(
      <App {...baseProps} agent={agent} initialMessage="go" />
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('subagents: 1'));
    finish();
    await vi.waitFor(() => expect(lastFrame()).not.toContain('subagents:'));
    expect(lastFrame()).toContain('(Esc to interrupt)');
    stdin.write(ESC);
    unmount();
  });

  it('a dispatch cancelled with Esc does not come back on the next turn', async () => {
    // Turn 1 dispatches and is cancelled with no result; turn 2 dispatches nothing.
    const agent = dispatchingAgent([[start('s1')], [{ type: 'text', delta: 'second' }]]);
    const { stdin, lastFrame, unmount } = render(
      <App {...baseProps} agent={agent} initialMessage="go" />
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('subagents: 1'));
    stdin.write(ESC);
    // No assertion on the idle frame here: the idle row never draws the count, so one would pass
    // with or without the settle. Nothing on screen today tells a settle at this turn's end from
    // one at the next turn's start (the debug panel draws `running` and `stopped` alike), so this
    // test proves only that the settle lands before turn 2's running row, asserted below.
    await vi.waitFor(() => expect(lastFrame()).toContain('turns: 1'));

    stdin.write('again');
    await vi.waitFor(() => expect(lastFrame()).toContain('> again'));
    stdin.write('\r');
    await vi.waitFor(() => expect(lastFrame()).toContain('second'));
    expect(lastFrame()).toContain('(Esc to interrupt)');
    expect(lastFrame()).not.toContain('subagents:');
    stdin.write(ESC);
    unmount();
  });
});
