/**
 * EXT-219 — the registry's change signal, which the TUI status bar's background count hangs off.
 *
 * The claims: a listener hears a start (`adopt`) and every kind of end — the command exiting, the
 * agent stopping it, and the session's kill on `/clear` or session end — and each time it is
 * called, `running()` already says what is true.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  BackgroundCommandRegistry,
  type BackgroundCommand,
  type BackgroundCommandEnd,
} from '#src/core/shell/backgroundCommands.js';

const endOf = (handle: string): BackgroundCommandEnd => ({
  handle,
  command: `cmd-${handle}`,
  toolName: 'run_shell_command',
  outcome: { kind: 'exited', exitCode: 0 },
  runtimeMs: 1_000,
  body: '',
});

/** A stand-in command whose `killNow` records the end the way the toolkit's close does. */
function fakeCommand(registry: BackgroundCommandRegistry, handle: string) {
  let running = true;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const finish = (notify: boolean) => {
    if (!running) return;
    running = false;
    registry.recordEnd(endOf(handle), notify);
    resolveClosed();
  };
  const command: BackgroundCommand = {
    handle,
    command: `cmd-${handle}`,
    toolName: 'run_shell_command',
    startedAt: 0,
    isRunning: () => running,
    readOutput: () => ({ running, body: '' }),
    peekOutput: () => '',
    stop: async () => null,
    killNow: () => finish(false),
    closed: () => closed,
  };
  return { command, finish };
}

/** Subscribe and record the running count each time the signal fires. */
function countsHeard(registry: BackgroundCommandRegistry) {
  const counts: number[] = [];
  const off = registry.onChange(() => counts.push(registry.running().length));
  return { counts, off };
}

describe('EXT-219 — the registry signals every change in what is running', () => {
  it('a start signals, with the new command already counted', () => {
    const registry = new BackgroundCommandRegistry();
    const { counts } = countsHeard(registry);
    registry.adopt(fakeCommand(registry, 'bg-1').command);
    registry.adopt(fakeCommand(registry, 'bg-2').command);
    expect(counts).toEqual([1, 2]);
  });

  it('an end signals whether it is notified (an exit) or not (the agent stopped it)', () => {
    const registry = new BackgroundCommandRegistry();
    const a = fakeCommand(registry, 'bg-1');
    const b = fakeCommand(registry, 'bg-2');
    registry.adopt(a.command);
    registry.adopt(b.command);
    const { counts } = countsHeard(registry);
    a.finish(true); // exited on its own: a harness notice
    b.finish(false); // stop_background_command: its own result reports it
    expect(counts).toEqual([1, 0]);
  });

  it('the session kill (/clear, session end) signals each command as it closes', async () => {
    const registry = new BackgroundCommandRegistry();
    registry.adopt(fakeCommand(registry, 'bg-1').command);
    registry.adopt(fakeCommand(registry, 'bg-2').command);
    const { counts } = countsHeard(registry);
    await registry.closeAll();
    expect(counts).toEqual([1, 0]);
    expect(registry.running()).toEqual([]);
  });

  it('a throwing listener does not stop the adopt, the end, or the other listeners', () => {
    const registry = new BackgroundCommandRegistry();
    registry.onChange(() => {
      throw new Error('listener failed');
    });
    const heard = vi.fn();
    registry.onChange(heard);
    const a = fakeCommand(registry, 'bg-1');
    registry.adopt(a.command);
    a.finish(true);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(registry.running()).toEqual([]);
    expect(registry.hasNotices()).toBe(true);
  });

  it('unsubscribing stops the signal', () => {
    const registry = new BackgroundCommandRegistry();
    const { counts, off } = countsHeard(registry);
    off();
    registry.adopt(fakeCommand(registry, 'bg-1').command);
    expect(counts).toEqual([]);
  });
});
