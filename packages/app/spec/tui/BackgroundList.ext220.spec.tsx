/**
 * EXT-220 — the interactive `/background` list in the Ink `<App>`.
 *
 * Keys are written to stdin as the RAW bytes a terminal sends (`\x7f` for Backspace, `ESC [3~` for
 * forward Delete), never as synthetic key objects: only the bytes prove that Ink 8's own parse
 * keeps Backspace from stopping a command. A synthetic `{ delete: true }` would pass even if Ink
 * mapped both bytes to one key.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **The key map**: Enter, `v`, `o` view; Delete, `x` stop; nothing else acts.
 *  2. **Bare `/background` opens the list** with one row per command and the hint line, and says
 *     so instead of opening an empty list.
 *  3. **Arrows move; every view key shows the HIGHLIGHTED command's output**, and the list stays
 *     open.
 *  4. **Both stop keys stop the highlighted command as the user**; its row then shows it ended and
 *     stays where it was.
 *  5. **No type-to-filter**: other letters and Backspace leave the rows and the selection as they
 *     were, and stop nothing.
 *  6. **Esc closes the list**, and the harness turn a stop queued waits for that close.
 *  7. **Rows follow the registry live**: a command started while the list is open is appended.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { Key } from 'ink';
import {
  BackgroundCommandRegistry,
  type BackgroundCommand,
  type BackgroundCommandEnd,
  type BackgroundStopper,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import type { TuiAgent } from '#src/tui/types.js';
import { App } from '#src/tui/components/App.js';
import {
  BACKGROUND_LIST_FOOTER,
  BACKGROUND_LIST_TITLE,
  backgroundListKeyAction,
} from '#src/tui/components/BackgroundList.js';

const DOWN = '\x1b[B';
const UP = '\x1b[A';
const DELETE = '\x1b[3~';
const BACKSPACE = '\x7f';
const ESC = '\x1b';

const baseProps = {
  mode: 'code',
  readyMessage: '\nGaunt Sloth is ready to code. Type your prompt.',
  exitMessage: "Type 'exit' to leave code · /help for commands\n",
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

function fakeCommand(registry: BackgroundCommandRegistry, handle: string, output: string) {
  let running = true;
  const stop = vi.fn(async (by: BackgroundStopper = 'agent') => {
    if (!running) return null;
    running = false;
    const end: BackgroundCommandEnd = {
      handle,
      command: `cmd-${handle}`,
      toolName: 'run_shell_command',
      outcome: { kind: 'stopped', by },
      runtimeMs: 2_000,
      body: '',
    };
    registry.recordEnd(end, by === 'user');
    return end;
  });
  const command: BackgroundCommand = {
    handle,
    command: `cmd-${handle}`,
    toolName: 'run_shell_command',
    startedAt: Date.now(),
    isRunning: () => running,
    readOutput: () => ({ running, body: '' }),
    peekOutput: () => output,
    stop,
    killNow: () => {},
    closed: () => Promise.resolve(),
  };
  registry.adopt(command);
  return { stop };
}

/** A real interactive registry with two running commands, and an agent that exposes it. */
function setup(count = 2) {
  const registry = new BackgroundCommandRegistry();
  registry.setMode('interactive');
  const stops: ReturnType<typeof vi.fn>[] = [];
  for (let i = 1; i <= count; i += 1) {
    stops.push(fakeCommand(registry, `bg-${i}`, `output-of-bg-${i}\n`).stop);
  }
  const harnessTurns = vi.fn(() => null);
  const agent: TuiAgent = {
    async *runTurn() {
      yield { type: 'text', delta: 'ok' };
    },
    getBackgroundCommands: () => registry,
    subscribeHarnessNotices: (listener) => registry.onEnd(() => listener()),
    takeHarnessTurn: harnessTurns,
  };
  return { registry, agent, stops, harnessTurns };
}

async function openList(
  stdin: { write: (data: string) => void },
  lastFrame: () => string | undefined
) {
  await vi.waitFor(() => expect(lastFrame()).toContain('>'));
  stdin.write('/background');
  await vi.waitFor(() => expect(lastFrame()).toContain('/background'));
  stdin.write('\r');
  await vi.waitFor(() => expect(lastFrame()).toContain(BACKGROUND_LIST_TITLE));
}

/** The highlighted row's handle. */
const selected = (frame: string | undefined) => /❯ (bg-\d+)/.exec(frame ?? '')?.[1];

const k = (over: Partial<Key>): Key => ({ ...({} as Key), ...over });

describe('EXT-220 — the key map', () => {
  it('Enter, v and o view; Delete and x stop; nothing else acts', () => {
    expect(backgroundListKeyAction('', k({ return: true }))).toBe('view');
    expect(backgroundListKeyAction('v', k({}))).toBe('view');
    expect(backgroundListKeyAction('o', k({}))).toBe('view');
    expect(backgroundListKeyAction('', k({ delete: true }))).toBe('stop');
    expect(backgroundListKeyAction('x', k({}))).toBe('stop');
    expect(backgroundListKeyAction('', k({ backspace: true }))).toBeNull();
    expect(backgroundListKeyAction('q', k({}))).toBeNull();
    expect(backgroundListKeyAction('x', k({ ctrl: true }))).toBeNull();
  });
});

describe('EXT-220 — the /background list in the App', () => {
  it('opens with a row per command and the hint line; with nothing to list it says so instead', async () => {
    const { agent } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await openList(stdin, lastFrame);
    const frame = lastFrame()!;
    expect(frame).toContain('bg-1  running');
    expect(frame).toContain('cmd-bg-1');
    expect(frame).toContain('bg-2  running');
    expect(frame).toContain(BACKGROUND_LIST_FOOTER);
    expect(selected(frame)).toBe('bg-1');
    unmount();

    const empty = setup(0);
    const second = render(<App {...baseProps} agent={empty.agent} />);
    await vi.waitFor(() => expect(second.lastFrame()).toContain('>'));
    second.stdin.write('/background');
    await vi.waitFor(() => expect(second.lastFrame()).toContain('/background'));
    second.stdin.write('\r');
    await vi.waitFor(() => expect(second.lastFrame()).toContain('No background commands'));
    expect(second.lastFrame()).not.toContain(BACKGROUND_LIST_TITLE);
    second.unmount();
  });

  it.each([
    ['Enter', '\r'],
    ['v', 'v'],
    ['o', 'o'],
  ])('%s shows the highlighted command’s output and leaves the list open', async (_name, keys) => {
    const { agent } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await openList(stdin, lastFrame);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(selected(lastFrame())).toBe('bg-2'));
    stdin.write(keys);
    await vi.waitFor(() => expect(lastFrame()).toContain('output-of-bg-2'));
    expect(lastFrame()).toContain('Output of bg-2');
    expect(lastFrame()).not.toContain('output-of-bg-1');
    expect(lastFrame()).toContain(BACKGROUND_LIST_TITLE);
    unmount();
  });

  it.each([
    ['Delete', DELETE],
    ['x', 'x'],
  ])(
    '%s stops the highlighted command as the user; its row shows it ended, in place',
    async (_name, keys) => {
      const { agent, stops } = setup();
      const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
      await openList(stdin, lastFrame);
      stdin.write(DOWN);
      await vi.waitFor(() => expect(selected(lastFrame())).toBe('bg-2'));
      stdin.write(keys);
      await vi.waitFor(() => expect(lastFrame()).toContain('bg-2  stopped by you after 2s'));
      expect(stops[1]).toHaveBeenCalledWith('user');
      expect(stops[0]).not.toHaveBeenCalled();
      // Still in the list, still second, still highlighted.
      expect(lastFrame()).toContain(BACKGROUND_LIST_TITLE);
      expect(selected(lastFrame())).toBe('bg-2');
      expect(lastFrame()!.indexOf('bg-1  running')).toBeLessThan(
        lastFrame()!.indexOf('bg-2  stopped')
      );
      unmount();
    }
  );

  it('other letters and Backspace neither filter, move, view nor stop', async () => {
    const { agent, stops } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await openList(stdin, lastFrame);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(selected(lastFrame())).toBe('bg-2'));
    // `2` would narrow a filtered list to bg-2 alone, and `b`/`g` match every row.
    for (const keys of ['q', '2', 'b', 'g', BACKSPACE, 'z']) {
      stdin.write(keys);
      await tick();
    }
    const frame = lastFrame()!;
    expect(frame).toContain('bg-1  running');
    expect(frame).toContain('bg-2  running');
    expect(frame).not.toContain('filter:');
    expect(frame).not.toContain('Output of');
    expect(selected(frame)).toBe('bg-2');
    expect(stops[0]).not.toHaveBeenCalled();
    expect(stops[1]).not.toHaveBeenCalled();
    stdin.write(UP);
    await vi.waitFor(() => expect(selected(lastFrame())).toBe('bg-1'));
    unmount();
  });

  it('Esc closes the list; a stop’s harness turn waits for the close', async () => {
    const { agent, harnessTurns } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await openList(stdin, lastFrame);
    stdin.write('x');
    await vi.waitFor(() => expect(lastFrame()).toContain('bg-1  stopped by you'));
    await tick();
    // The stop queued a notice; the list is open, so nothing was taken to start a turn.
    expect(harnessTurns).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).not.toContain(BACKGROUND_LIST_TITLE));
    await vi.waitFor(() => expect(harnessTurns).toHaveBeenCalled());
    // The prompt is back.
    await vi.waitFor(() => expect(lastFrame()).toContain('>'));
    unmount();
  });

  it('a command started while the list is open is appended as a row', async () => {
    const { agent, registry } = setup(1);
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    await openList(stdin, lastFrame);
    expect(lastFrame()).not.toContain('bg-2');
    fakeCommand(registry, 'bg-2', '');
    await vi.waitFor(() => expect(lastFrame()).toContain('bg-2  running'));
    expect(selected(lastFrame())).toBe('bg-1');
    unmount();
  });
});
