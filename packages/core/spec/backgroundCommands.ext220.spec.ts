/**
 * EXT-220 — what the registry keeps for `/background` to list.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **`entries()` lists running and recently ended commands in start order**, and an end does
 *     not move a command's place.
 *  2. **Only the last few ended commands are kept** (each holds its output view).
 *  3. **`/clear` and session end forget their commands**: what `closeAll` killed is not listed,
 *     even when the kill's end is recorded after `closeAll` has moved on.
 *  4. **`entry(handle)`** finds a running or a recently ended command, and nothing else.
 */
import { describe, expect, it } from 'vitest';
import {
  BackgroundCommandRegistry,
  RECENTLY_ENDED_LIMIT,
  type BackgroundCommand,
} from '#src/core/shell/backgroundCommands.js';

function fakeCommand(registry: BackgroundCommandRegistry, handle: string) {
  let running = true;
  const finish = (notify = true) => {
    if (!running) return;
    running = false;
    registry.recordEnd(
      {
        handle,
        command: `cmd-${handle}`,
        toolName: 'run_shell_command',
        outcome: { kind: 'exited', exitCode: 0 },
        runtimeMs: 1,
        body: '',
      },
      notify
    );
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
    killNow: () => {},
    closed: () => Promise.resolve(),
  };
  registry.adopt(command);
  return { command, finish };
}

const handles = (registry: BackgroundCommandRegistry) =>
  registry.entries().map((entry) => `${entry.command.handle}${entry.end ? ':ended' : ''}`);

describe('EXT-220 — the registry lists running and recently ended commands', () => {
  it('in start order, an end updating its row in place', () => {
    const registry = new BackgroundCommandRegistry();
    const a = fakeCommand(registry, registry.nextHandle());
    fakeCommand(registry, registry.nextHandle());
    const c = fakeCommand(registry, registry.nextHandle());
    expect(handles(registry)).toEqual(['bg-1', 'bg-2', 'bg-3']);
    c.finish();
    a.finish();
    expect(handles(registry)).toEqual(['bg-1:ended', 'bg-2', 'bg-3:ended']);
  });

  it('keeps only the last RECENTLY_ENDED_LIMIT ended commands', () => {
    const registry = new BackgroundCommandRegistry();
    for (let i = 0; i < RECENTLY_ENDED_LIMIT + 2; i += 1) {
      fakeCommand(registry, registry.nextHandle()).finish();
    }
    const listed = handles(registry);
    expect(listed).toHaveLength(RECENTLY_ENDED_LIMIT);
    expect(listed[0]).toBe('bg-3:ended');
    // Dropped from the list, but a handle the agent asks about still reads as ended.
    expect(registry.entry('bg-1')).toBeUndefined();
    expect(registry.getEnded('bg-1')).toBeDefined();
  });

  it('closeAll forgets what it killed, including an end recorded after it returned', async () => {
    const registry = new BackgroundCommandRegistry();
    fakeCommand(registry, registry.nextHandle()).finish(); // ended before the /clear
    const late = fakeCommand(registry, registry.nextHandle());
    await registry.closeAll(); // its fake never closes: closeAll gives up waiting
    late.finish(false); // ...and the kill's end arrives afterwards
    expect(handles(registry)).toEqual([]);
    // A command started after the /clear is listed as usual.
    fakeCommand(registry, registry.nextHandle());
    expect(handles(registry)).toEqual(['bg-3']);
  }, 10_000);

  it('entry() finds a running or a recently ended command, and nothing else', () => {
    const registry = new BackgroundCommandRegistry();
    const a = fakeCommand(registry, 'bg-1');
    expect(registry.entry('bg-1')?.end).toBeUndefined();
    a.finish();
    expect(registry.entry('bg-1')?.end?.outcome).toEqual({ kind: 'exited', exitCode: 0 });
    expect(registry.entry('bg-2')).toBeUndefined();
  });
});
