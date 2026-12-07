/**
 * EXT-220 — `/background`: the command's parse, and the shared fulfilment both surfaces run.
 *
 * Driven against a REAL `BackgroundCommandRegistry` holding stand-in commands, so "unknown handle"
 * and "already ended" are what the registry actually answers, not what a stub was told to say.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **The command parses** each subcommand into its action, accepts `1` for `bg-1`, and answers
 *     every wrong form with a usage notice instead of an action.
 *  2. **list** shows running and recently ended commands, one row each, with handle, state and
 *     command; it says so when there are none, and when the session cannot run any.
 *  3. **output** shows the command's non-consuming view, for a running and an ended command,
 *     neutralised; an unknown handle is named as unknown.
 *  4. **stop** stops a running command AS THE USER; an unknown handle and an already-ended one
 *     are answered without stopping anything.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  BackgroundCommandRegistry,
  type BackgroundCommand,
  type BackgroundCommandEnd,
  type BackgroundStopper,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import {
  BACKGROUND_USAGE,
  backgroundListNotice,
  backgroundOutputNotice,
  backgroundRowLabel,
  hasBackgroundEntries,
  parseBackgroundArgs,
  stopBackgroundCommandAsUser,
} from '#src/modules/backgroundSlash.js';
import {
  createCommandRegistry,
  dispatchSlashCommand,
  parseSlashCommand,
  type SlashCommandContext,
} from '#src/modules/slashCommands.js';

const NOW = 100_000;

/** A stand-in command whose stop records the end through the registry, as the toolkit's does. */
function fakeCommand(
  registry: BackgroundCommandRegistry,
  handle: string,
  command: string,
  output = ''
) {
  let running = true;
  const stop = vi.fn(async (by: BackgroundStopper = 'agent') => {
    if (!running) return null;
    running = false;
    const end: BackgroundCommandEnd = {
      handle,
      command,
      toolName: 'run_shell_command',
      outcome: { kind: 'stopped', by },
      runtimeMs: 5_000,
      body: '',
    };
    registry.recordEnd(end, by === 'user');
    return end;
  });
  const exit = (exitCode: number) => {
    running = false;
    registry.recordEnd(
      {
        handle,
        command,
        toolName: 'run_shell_command',
        outcome: { kind: 'exited', exitCode },
        runtimeMs: 3_000,
        body: '',
      },
      true
    );
  };
  const readOutput = vi.fn(() => ({ running, body: '' }));
  const control: BackgroundCommand = {
    handle,
    command,
    toolName: 'run_shell_command',
    startedAt: NOW - 42_000,
    isRunning: () => running,
    readOutput,
    peekOutput: () => output,
    stop,
    killNow: () => {},
    closed: () => Promise.resolve(),
  };
  registry.adopt(control);
  return { control, stop, exit, readOutput };
}

function interactiveRegistry(): BackgroundCommandRegistry {
  const registry = new BackgroundCommandRegistry();
  registry.setMode('interactive');
  return registry;
}

const ctx: SlashCommandContext = {
  mode: 'code',
  modelDisplayName: 'test',
  turnCount: 0,
  toolsExpanded: false,
  debugVisible: false,
};

const dispatch = (line: string) =>
  dispatchSlashCommand(parseSlashCommand(line)!, createCommandRegistry(), ctx);

describe('EXT-220 — /background parses its subcommands', () => {
  it('bare opens; list, output and stop carry their handle', () => {
    expect(dispatch('/background').background).toEqual({ open: true });
    expect(dispatch('/background list').background).toEqual({ list: true });
    expect(dispatch('/background output bg-2').background).toEqual({ output: 'bg-2' });
    expect(dispatch('/background stop bg-3').background).toEqual({ stop: 'bg-3' });
  });

  it('a bare number and any case mean the bg- handle', () => {
    expect(parseBackgroundArgs(['stop', '4'])).toEqual({ stop: 'bg-4' });
    expect(parseBackgroundArgs(['OUTPUT', 'BG-5'])).toEqual({ output: 'bg-5' });
  });

  it('every wrong form is a usage notice, never an action', () => {
    for (const line of [
      '/background frobnicate',
      '/background output',
      '/background stop',
      '/background stop bg-1 bg-2',
      '/background list bg-1',
    ]) {
      const result = dispatch(line);
      expect(result.background, line).toBeUndefined();
      expect(result.notice?.tone, line).toBe('warn');
      expect(result.notice?.lines, line).toEqual([BACKGROUND_USAGE]);
    }
    expect(dispatch('/background stop').notice?.title).toBe('/background stop needs a handle');
  });

  it('is available while a turn runs', () => {
    const result = dispatchSlashCommand(
      parseSlashCommand('/background list')!,
      createCommandRegistry(),
      ctx,
      { duringRun: true }
    );
    expect(result.background).toEqual({ list: true });
  });
});

describe('EXT-220 — list', () => {
  it('shows running and recently ended commands in start order, with state and command', () => {
    const registry = interactiveRegistry();
    fakeCommand(registry, 'bg-1', 'npm run dev');
    fakeCommand(registry, 'bg-2', 'npm test').exit(1);
    const notice = backgroundListNotice(registry, NOW);
    expect(notice.title).toBe('Background commands (1 running)');
    expect(notice.lines.slice(0, 2)).toEqual([
      'bg-1  running 42s  npm run dev',
      'bg-2  exited with code 1 after 3s  npm test',
    ]);
    expect(hasBackgroundEntries(registry)).toBe(true);
  });

  it('a user stop reads differently from the agent’s in the row', async () => {
    const registry = interactiveRegistry();
    const a = fakeCommand(registry, 'bg-1', 'a');
    const b = fakeCommand(registry, 'bg-2', 'b');
    await a.stop('user');
    await b.stop('agent');
    const [rowA, rowB] = registry.entries().map((entry) => backgroundRowLabel(entry, NOW));
    expect(rowA).toBe('bg-1  stopped by you after 5s  a');
    expect(rowB).toBe('bg-2  stopped by the agent after 5s  b');
  });

  it('says so when there is nothing, and when the session cannot run background commands', () => {
    const empty = interactiveRegistry();
    expect(backgroundListNotice(empty).title).toBe('No background commands');
    expect(hasBackgroundEntries(empty)).toBe(false);
    const unavailable = new BackgroundCommandRegistry(); // mode defaults to unavailable
    expect(backgroundListNotice(unavailable).title).toBe('No background commands here');
    expect(backgroundListNotice(undefined).title).toBe('No background commands here');
    expect(hasBackgroundEntries(undefined)).toBe(false);
  });

  it('a command line carrying control characters is neutralised onto one row', () => {
    const registry = interactiveRegistry();
    fakeCommand(registry, 'bg-1', 'echo \u001b[2J hi');
    const [row] = backgroundListNotice(registry, NOW).lines;
    expect(row).not.toContain('\u001b');
    expect(row).toContain('\\x1b[2J');
  });
});

describe('EXT-220 — output', () => {
  it('shows a running command’s output so far without consuming the agent’s read', () => {
    const registry = interactiveRegistry();
    const { readOutput } = fakeCommand(registry, 'bg-1', 'npm run dev', 'listening\nGET /\n');
    const notice = backgroundOutputNotice(registry, 'bg-1', NOW);
    expect(notice.title).toBe('Output of bg-1 (running, 42s so far)');
    expect(notice.lines).toEqual(['$ npm run dev', 'listening', 'GET /']);
    // The user's view must never take text away from what the agent reads next.
    expect(readOutput).not.toHaveBeenCalled();
  });

  it('shows an ended command’s output with its end reason', () => {
    const registry = interactiveRegistry();
    fakeCommand(registry, 'bg-1', 'npm test', 'FAIL x\n').exit(1);
    const notice = backgroundOutputNotice(registry, 'bg-1', NOW);
    expect(notice.title).toBe('Output of bg-1 (exited with code 1 after 3s)');
    expect(notice.lines).toEqual(['$ npm test', 'FAIL x']);
  });

  it('says when there is no output yet, and neutralises escapes in what there is', () => {
    const registry = interactiveRegistry();
    fakeCommand(registry, 'bg-1', 'quiet');
    fakeCommand(registry, 'bg-2', 'loud', 'a\u001b[31mred\n');
    expect(backgroundOutputNotice(registry, 'bg-1', NOW).lines).toEqual([
      '$ quiet',
      '(no output yet)',
    ]);
    const [, line] = backgroundOutputNotice(registry, 'bg-2', NOW).lines;
    expect(line).not.toContain('\u001b');
    expect(line).toBe('a\\x1b[31mred');
  });

  it('names an unknown handle', () => {
    const registry = interactiveRegistry();
    const notice = backgroundOutputNotice(registry, 'bg-9');
    expect(notice.title).toBe('No background command bg-9');
    expect(notice.tone).toBe('warn');
  });
});

describe('EXT-220 — stop', () => {
  it('stops a running command as the user and says the agent is told', async () => {
    const registry = interactiveRegistry();
    const { stop } = fakeCommand(registry, 'bg-1', 'npm run dev');
    const notice = await stopBackgroundCommandAsUser(registry, 'bg-1');
    expect(stop).toHaveBeenCalledWith('user');
    expect(notice.title).toBe('Stopped bg-1');
    expect(notice.lines).toEqual([
      'npm run dev — stopped by you after 5s.',
      'The agent is told that you stopped it.',
    ]);
    // A user stop is queued as a harness notice: no tool call of the agent's carries it.
    expect(registry.hasNotices()).toBe(true);
    // The stopped command stays listed, with its end reason.
    expect(backgroundListNotice(registry, NOW).lines[0]).toBe(
      'bg-1  stopped by you after 5s  npm run dev'
    );
  });

  it('answers an unknown handle without stopping anything', async () => {
    const registry = interactiveRegistry();
    const { stop } = fakeCommand(registry, 'bg-1', 'x');
    const notice = await stopBackgroundCommandAsUser(registry, 'bg-2');
    expect(notice.title).toBe('No background command bg-2');
    expect(stop).not.toHaveBeenCalled();
  });

  it('answers an already-ended command without stopping it again', async () => {
    const registry = interactiveRegistry();
    const cmd = fakeCommand(registry, 'bg-1', 'npm test');
    cmd.exit(0);
    const notice = await stopBackgroundCommandAsUser(registry, 'bg-1');
    expect(notice.title).toBe('bg-1 has already ended');
    expect(notice.lines).toEqual(['bg-1: finished after 3s. There is nothing to stop.']);
    expect(cmd.stop).not.toHaveBeenCalled();
  });

  it('says the session cannot, where it cannot', async () => {
    expect((await stopBackgroundCommandAsUser(undefined, 'bg-1')).title).toBe(
      'No background commands here'
    );
  });
});
