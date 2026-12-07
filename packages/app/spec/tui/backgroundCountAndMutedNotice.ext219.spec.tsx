/**
 * EXT-219 — the TUI status bar's background-command count, and the muted harness notice.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **The segment**: `bg: N` sits after `turns: N` while N > 0 and is absent at 0, so it is the
 *     part of the row truncation reaches before the turn counter.
 *  2. **The App counts what the agent reports**: a start shows the segment, an end takes it away,
 *     and a `/clear` whose kill reaches the registry takes it away too — the App never zeroes the
 *     count on its own.
 *  3. **The bridge**: `tuiSessionModule`'s subscription reports the current count at once and on
 *     every registry change, through a real `BackgroundCommandRegistry`.
 *  4. **The harness notice is muted while an ordinary info notice is not**: grey title and lines,
 *     no bold and no dim; the info notice keeps its bold cyan title and dim lines. With colour off
 *     the muted notice is plain readable text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import { render } from 'ink-testing-library';
import type { HarnessTurn, TuiAgent } from '#src/tui/types.js';
import { App } from '#src/tui/components/App.js';
import { CommandNotice } from '#src/tui/components/CommandNotice.js';
import { backgroundSegment, statusBarSegments } from '#src/tui/components/StatusBar.js';

const baseProps = {
  mode: 'chat',
  readyMessage: '\nGaunt Sloth is ready to chat. Type your prompt.',
  exitMessage: "Type 'exit' to leave chat · /help for commands\n",
};

/** SGR codes as Ink (through chalk) emits them at level 3. */
const SGR = {
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
};

describe('EXT-219 — the status bar segment', () => {
  it('reads bg: N after the turn counter while something runs, and is absent at zero', () => {
    const at = (backgroundCount?: number) =>
      statusBarSegments({ mode: 'code', turnCount: 3, backgroundCount, columns: 200 });
    expect(at(2)).toBe('code  ·  turns: 3  ·  bg: 2  ·  ready');
    expect(at(1)).toBe('code  ·  turns: 3  ·  bg: 1  ·  ready');
    expect(at(0)).toBe('code  ·  turns: 3  ·  ready');
    expect(at(undefined)).toBe('code  ·  turns: 3  ·  ready');
    expect(backgroundSegment(0)).toBeNull();
    expect(backgroundSegment(4)).toBe('bg: 4');
  });
});

/** A fake agent that reports a background count the test controls, and may run a /clear. */
function agentWithCount() {
  let report: (count: number) => void = () => {};
  const clearConversation = vi.fn();
  const agent: TuiAgent = {
    async *runTurn() {
      yield { type: 'text', delta: 'started it' };
    },
    subscribeBackgroundCount(listener) {
      report = listener;
      listener(0);
      return () => {
        report = () => {};
      };
    },
    clearConversation,
  };
  return { agent, set: (count: number) => report(count), clearConversation };
}

describe('EXT-219 — the App shows the count the agent reports', () => {
  it('a start shows the segment and the end takes it away', async () => {
    const { agent, set } = agentWithCount();
    const { lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await vi.waitFor(() => expect(lastFrame()).toContain('ready'));
    expect(lastFrame()).not.toContain('bg:');

    set(1);
    await vi.waitFor(() => expect(lastFrame()).toContain('turns: 0  ·  bg: 1  ·  ready'));
    set(2);
    await vi.waitFor(() => expect(lastFrame()).toContain('bg: 2'));
    set(0);
    await vi.waitFor(() => expect(lastFrame()).not.toContain('bg:'));
    unmount();
  });

  it('/clear does not zero the count itself: it goes when the agent reports the kill', async () => {
    const { agent, set, clearConversation } = agentWithCount();
    const { lastFrame, stdin, unmount } = render(<App {...baseProps} agent={agent} />);
    await vi.waitFor(() => expect(lastFrame()).toContain('ready'));
    set(1);
    await vi.waitFor(() => expect(lastFrame()).toContain('bg: 1'));

    stdin.write('/clear');
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdin.write('\r');
    await vi.waitFor(() => expect(clearConversation).toHaveBeenCalledTimes(1));
    // Killed, but its process has not closed yet: it is still running, and the bar says so.
    expect(lastFrame()).toContain('bg: 1');

    set(0); // the registry's change signal on the close
    await vi.waitFor(() => expect(lastFrame()).not.toContain('bg:'));
    unmount();
  });
});

describe('EXT-219 — the bridge reports the registry through a real registry', () => {
  it('reports the current count at once, then on every start and end', async () => {
    const { BackgroundCommandRegistry } =
      await import('@gaunt-sloth/core/core/shell/backgroundCommands.js');
    const registry = new BackgroundCommandRegistry();
    const fake = (handle: string) => ({
      handle,
      command: `cmd-${handle}`,
      toolName: 'run_shell_command',
      startedAt: 0,
      isRunning: () => true,
      readOutput: () => ({ running: true, body: '' }),
      peekOutput: () => '',
      stop: async () => null,
      killNow: () => {},
      closed: () => Promise.resolve(),
    });
    registry.adopt(fake('bg-1'));

    const { subscribeBackgroundCountFor } = await import('#src/tui/backgroundCount.js');
    const counts: number[] = [];
    const off = subscribeBackgroundCountFor(registry, (count) => counts.push(count));
    expect(counts).toEqual([1]);
    registry.adopt(fake('bg-2'));
    registry.recordEnd(
      {
        handle: 'bg-1',
        command: 'cmd-bg-1',
        toolName: 'run_shell_command',
        outcome: { kind: 'exited', exitCode: 0 },
        runtimeMs: 1,
        body: '',
      },
      true
    );
    expect(counts).toEqual([1, 2, 1]);
    off();
    registry.adopt(fake('bg-3'));
    expect(counts).toEqual([1, 2, 1]);
    // No registry (a runner stand-in that predates background commands): nothing, and no throw.
    expect(() => subscribeBackgroundCountFor(undefined, () => {})()).not.toThrow();
  });
});

describe('EXT-219 — the harness notice is muted, an ordinary info notice is not', () => {
  let priorChalkLevel: typeof chalk.level;
  beforeEach(() => {
    priorChalkLevel = chalk.level;
    chalk.level = 3;
  });
  afterEach(() => {
    chalk.level = priorChalkLevel;
  });

  /** The rendered row carrying `text`, ANSI intact. */
  const rawRowWith = (frame: string, text: string): string => {
    const row = frame.split('\n').find((line) => stripAnsi(line).includes(text));
    if (row === undefined) throw new Error(`no row with ${text}`);
    return row;
  };

  it('muted: grey title and grey lines, with no bold and no dim', () => {
    const { lastFrame } = render(
      <CommandNotice
        title="Harness notice: background command ended"
        lines={['bg-1 (run_tests: npm test) completed successfully after 2s.']}
        tone="muted"
      />
    );
    const frame = lastFrame() ?? '';
    for (const text of ['Harness notice', 'bg-1 (run_tests']) {
      const row = rawRowWith(frame, text);
      expect(row).toContain(SGR.gray);
      expect(row).not.toContain(SGR.bold);
      expect(row).not.toContain(SGR.dim);
      expect(row).not.toContain(SGR.cyan);
    }
  });

  it('info: bold cyan title and dim lines, and no grey', () => {
    const { lastFrame } = render(
      <CommandNotice title="Tool details: on" lines={['Tool output is shown.']} tone="info" />
    );
    const frame = lastFrame() ?? '';
    const title = rawRowWith(frame, 'Tool details: on');
    expect(title).toContain(SGR.bold);
    expect(title).toContain(SGR.cyan);
    expect(title).not.toContain(SGR.gray);
    const line = rawRowWith(frame, 'Tool output is shown.');
    expect(line).toContain(SGR.dim);
    expect(line).not.toContain(SGR.gray);
  });

  it('the App renders the harness turn muted', async () => {
    const queue: HarnessTurn[] = [
      {
        lines: ['bg-1 (run_tests: npm test) completed successfully after 2s.'],
        async *run() {
          yield { type: 'text', delta: 'All tests passed.' };
        },
      },
    ];
    let announce: () => void = () => {};
    const agent: TuiAgent = {
      async *runTurn() {
        yield { type: 'text', delta: 'ok' };
      },
      subscribeHarnessNotices(listener) {
        announce = listener;
        return () => {};
      },
      takeHarnessTurn: () => queue.shift() ?? null,
    };
    const { frames, unmount } = render(<App {...baseProps} agent={agent} />);
    await vi.waitFor(() => expect(stripAnsi(frames.join('\n'))).toContain('ready'));
    announce();
    await vi.waitFor(() =>
      expect(stripAnsi(frames.join('\n'))).toContain('Harness notice: background command ended')
    );
    const frame = frames[frames.length - 1] ?? '';
    const title = rawRowWith(frame, 'Harness notice: background command ended');
    expect(title).toContain(SGR.gray);
    expect(title).not.toContain(SGR.cyan);
    unmount();
  });
});

describe('EXT-219 — colour off', () => {
  it('the muted notice is plain, readable text with no escape at all', () => {
    // The unit suite runs with colour off (vitest.setup.ts), which is the `applyTuiColour(false)`
    // state; assert it rather than assume it.
    expect(chalk.level).toBe(0);
    const { lastFrame } = render(
      <CommandNotice
        title="Harness notice: background command ended"
        lines={['bg-1 ended.']}
        tone="muted"
      />
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Harness notice: background command ended');
    expect(frame).toContain('bg-1 ended.');
    expect(frame).not.toContain('\u001b[');
  });
});
