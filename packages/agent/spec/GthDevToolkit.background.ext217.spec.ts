/**
 * EXT-217 — a long shell command detaches and hands control back to the agent.
 *
 * Driven through a controllable child (the test decides when output arrives and when the process
 * closes) and fake timers, against a REAL `BackgroundCommandRegistry`, so every claim is about the
 * toolkit and the registry together rather than about a stub of either.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **A foreground command running past the detach time returns a handle while the process is
 *     still alive** — the call resolves, the child has not closed, and the registry holds it.
 *  2. **`background: true` returns at once with a handle.**
 *  3. **`timeoutMs` kills, in the foreground and in the background**, and the kill reads
 *     differently from a non-zero exit (asserted differentially, both directions).
 *  4. **A command finishing under the detach time gives a byte-identical result** — pinned as
 *     literals, never rebuilt from the production template.
 *  5. **An end produces exactly one report**: a harness notice when it ended on its own or by a
 *     kill nobody asked for; the stop tool's result when the agent stopped it; nothing when the
 *     session ended.
 *  6. **An unattended run kills a command started without `timeoutMs` at the configured default,
 *     naming that default as the cause; an explicit `timeoutMs` past it is honoured.**
 *  7. **Read-output and stop work on a handle, and stop kills the whole process GROUP.**
 *  8. **Where nothing can deliver a notice, nothing detaches**: `background: true` and a
 *     `timeoutMs` past the detach time are refused before anything spawns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcessMock = { spawn: vi.fn(), spawnSync: vi.fn() };
vi.mock('child_process', () => childProcessMock);

vi.mock('#src/utils/consoleUtils.js', () => ({
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
}));

const FAKE_WORKDIR = '/fake/fs-backend-root';
vi.mock('#src/utils/systemUtils.js', () => ({
  stdout: { write: vi.fn() },
  env: { PATH: '/usr/bin', HOME: '/home/test' },
  getCurrentWorkDir: vi.fn(() => FAKE_WORKDIR),
}));

/**
 * A fake pid for the group-kill assertions. `process.kill` is spied on and never reaches the OS, so
 * no real process group is ever signalled from this spec.
 */
const FAKE_PID = 987_654;

/** A controllable child: the test decides when output arrives and when the process closes. */
function makeChild(pid?: number) {
  const handlers: Record<string, (_arg: unknown) => void> = {};
  const stdoutHandlers: Record<string, (_arg: unknown) => void> = {};
  const stderrHandlers: Record<string, (_arg: unknown) => void> = {};
  return {
    child: {
      pid,
      on: vi.fn((event: string, cb: (_arg: unknown) => void) => {
        handlers[event] = cb;
      }),
      stdout: {
        on: vi.fn((event: string, cb: (_arg: unknown) => void) => {
          stdoutHandlers[event] = cb;
        }),
      },
      stderr: {
        on: vi.fn((event: string, cb: (_arg: unknown) => void) => {
          stderrHandlers[event] = cb;
        }),
      },
      kill: vi.fn(),
    },
    emitStdout: (text: string) => stdoutHandlers.data?.(Buffer.from(text)),
    emitStderr: (text: string) => stderrHandlers.data?.(Buffer.from(text)),
    close: (code: number | null) => handlers.close?.(code),
  };
}

type Toolkit = InstanceType<typeof import('#src/tools/GthDevToolkit.js').default>;
type Registry =
  import('@gaunt-sloth/core/core/shell/backgroundCommands.js').BackgroundCommandRegistry;

/** Invoke the private executeCommand with the EXT-217 arguments. */
const exec = (
  toolkit: Toolkit,
  command: string,
  options: { toolName?: string; timeoutMs?: number; background?: boolean } = {}
) =>
  (
    toolkit as unknown as {
      executeCommand(
        _c: string,
        _n: string,
        _id?: string,
        _t?: number,
        _cwd?: string,
        _bg?: boolean
      ): Promise<string>;
    }
  ).executeCommand(
    command,
    options.toolName ?? 'run_shell_command',
    undefined,
    options.timeoutMs,
    undefined,
    options.background ?? false
  );

/** Call one of the toolkit's tools by name, the way the agent would. */
const callTool = async (toolkit: Toolkit, name: string, args: Record<string, unknown>) => {
  const tool = toolkit.getTools().find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.invoke(args)) as string;
};

describe('EXT-217 — resolveShellRunPlan (the combinations table)', () => {
  const base = { detachAfterMs: 120_000, unattendedTimeoutMs: 600_000 };

  it('interactive: neither argument detaches at the detach time and is never killed on time', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: undefined,
        background: false,
        mode: 'interactive',
      })
    ).toEqual({ kind: 'run', startDetached: false, detachAfterMs: 120_000, kill: undefined });
  });

  it('timeoutMs at or under the detach time never detaches; over it detaches and kills later', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    const at = resolveShellRunPlan({
      ...base,
      requestedTimeoutMs: 120_000,
      background: false,
      mode: 'interactive',
    });
    expect(at).toEqual({
      kind: 'run',
      startDetached: false,
      detachAfterMs: undefined,
      kill: { kind: 'timeoutMs', limitMs: 120_000 },
    });
    const over = resolveShellRunPlan({
      ...base,
      requestedTimeoutMs: 3_600_000,
      background: false,
      mode: 'interactive',
    });
    // No ceiling: an hour is honoured as given.
    expect(over).toEqual({
      kind: 'run',
      startDetached: false,
      detachAfterMs: 120_000,
      kill: { kind: 'timeoutMs', limitMs: 3_600_000 },
    });
  });

  it('background: true starts detached, with or without a timeoutMs', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: undefined,
        background: true,
        mode: 'interactive',
      })
    ).toEqual({ kind: 'run', startDetached: true, detachAfterMs: undefined, kill: undefined });
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: 5_000,
        background: true,
        mode: 'interactive',
      })
    ).toEqual({
      kind: 'run',
      startDetached: true,
      detachAfterMs: undefined,
      kill: { kind: 'timeoutMs', limitMs: 5_000 },
    });
  });

  it('unattended: no timeoutMs means the unattended default kills it; an explicit one wins', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: undefined,
        background: false,
        mode: 'unattended',
      })
    ).toEqual({
      kind: 'run',
      startDetached: false,
      detachAfterMs: 120_000,
      kill: { kind: 'unattended-default', limitMs: 600_000 },
    });
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: 900_000,
        background: true,
        mode: 'unattended',
      })
    ).toEqual({
      kind: 'run',
      startDetached: true,
      detachAfterMs: undefined,
      kill: { kind: 'timeoutMs', limitMs: 900_000 },
    });
  });

  it('unavailable: the detach time is the kill time, and the two detaching asks are refused', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    expect(
      resolveShellRunPlan({
        ...base,
        requestedTimeoutMs: undefined,
        background: false,
        mode: 'unavailable',
      })
    ).toEqual({
      kind: 'run',
      startDetached: false,
      detachAfterMs: undefined,
      kill: { kind: 'detach-limit', limitMs: 120_000 },
    });
    const bg = resolveShellRunPlan({
      ...base,
      requestedTimeoutMs: undefined,
      background: true,
      mode: 'unavailable',
    });
    expect(bg.kind).toBe('refused');
    const long = resolveShellRunPlan({
      ...base,
      requestedTimeoutMs: 120_001,
      background: false,
      mode: 'unavailable',
    });
    expect(long.kind).toBe('refused');
  });

  it('an argument the schema would have rejected is treated as absent, never as 0 or NaN', async () => {
    const { resolveShellRunPlan } = await import('#src/tools/GthDevToolkit.js');
    for (const requestedTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveShellRunPlan({ ...base, requestedTimeoutMs, background: false, mode: 'interactive' })
      ).toEqual({ kind: 'run', startDetached: false, detachAfterMs: 120_000, kill: undefined });
    }
  });
});

describe('EXT-217 — the toolkit seam', () => {
  let GthDevToolkit: typeof import('#src/tools/GthDevToolkit.js').default;
  let BackgroundCommandRegistry: typeof import('@gaunt-sloth/core/core/shell/backgroundCommands.js').BackgroundCommandRegistry;
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetAllMocks();
    ({ default: GthDevToolkit } = await import('#src/tools/GthDevToolkit.js'));
    ({ BackgroundCommandRegistry } =
      await import('@gaunt-sloth/core/core/shell/backgroundCommands.js'));
    childProcessMock.spawnSync.mockReturnValue({ status: 0 });
    // Never let a group kill reach the OS from a unit test.
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    killSpy.mockRestore();
  });

  const registryIn = (mode: 'interactive' | 'unattended' | 'unavailable'): Registry => {
    const registry = new BackgroundCommandRegistry();
    registry.setMode(mode);
    return registry;
  };

  /** Expect the whole tree of FAKE_PID to have been SIGKILLed, by the platform's own route. */
  const expectGroupKilled = () => {
    if (process.platform === 'win32') {
      expect(childProcessMock.spawnSync).toHaveBeenCalledWith(
        'taskkill',
        ['/PID', String(FAKE_PID), '/T', '/F'],
        expect.anything()
      );
    } else {
      expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL');
    }
  };

  it('DETACH: past the detach time the call returns a handle while the process is still alive', async () => {
    const registry = registryIn('interactive');
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 1_000 } },
      undefined,
      undefined,
      registry
    );
    let settled: string | undefined;
    void exec(toolkit, 'npm run build').then((r) => (settled = r));
    mock.emitStdout('compiling\n');

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    // The turn continues: the call has answered…
    expect(settled).toBe(
      "Executing 'npm run build'...\n\n<COMMAND_OUTPUT>\ncompiling\n</COMMAND_OUTPUT>\n" +
        "\n\nCommand 'npm run build' is still running after 1000ms, so it has moved to the " +
        'background as bg-1 and you have your turn back. It has not finished and has no exit code ' +
        'yet. Nothing will kill it on time: it runs until it exits, you stop it, or the session ' +
        'ends. You will get a harness notice when it ends, so there is no need to wait or poll. To ' +
        'see its output so far call read_background_output with handle "bg-1"; to end it call ' +
        'stop_background_command with handle "bg-1".'
    );
    // …and the process is still running: nothing closed it and the registry holds it.
    expect(registry.running().map((c) => c.handle)).toEqual(['bg-1']);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
    expect(killSpy).not.toHaveBeenCalled();
    expect(registry.hasNotices()).toBe(false);
  });

  it('EXACTLY ONE NOTICE: a detached command that exits queues one notice with the unread output', async () => {
    const registry = registryIn('interactive');
    const ends: unknown[] = [];
    registry.onEnd((end) => ends.push(end));
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 10 } },
      undefined,
      undefined,
      registry
    );
    void exec(toolkit, 'npm test');
    mock.emitStdout('before-detach\n');
    await vi.advanceTimersByTimeAsync(10);
    mock.emitStdout('after-detach\n');
    mock.close(1);
    // A second close (Node can emit 'error' and 'close') must not produce a second report.
    mock.close(1);

    expect(ends).toHaveLength(1);
    const notices = registry.takeNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].handle).toBe('bg-1');
    expect(notices[0].outcome).toEqual({ kind: 'exited', exitCode: 1 });
    expect(notices[0].body).toBe(
      "Executing 'npm test'...\n\n<COMMAND_OUTPUT>\nafter-detach\n</COMMAND_OUTPUT>\n" +
        "\n\nCommand 'npm test' exited with code 1"
    );
    expect(registry.takeNotices()).toEqual([]);
    expect(registry.running()).toEqual([]);
  });

  it('BACKGROUND: background: true returns at once with a handle, before any output', async () => {
    const registry = registryIn('interactive');
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit({ run_tests: 'npm test' }, undefined, undefined, registry);

    const result = await exec(toolkit, 'npm test', { toolName: 'run_tests', background: true });

    expect(result).toBe(
      "Started 'npm test' in the background as bg-1. Nothing will kill it on time: it runs until " +
        'it exits, you stop it, or the session ends. You will get a harness notice when it ends, ' +
        'so there is no need to wait or poll. To see its output so far call ' +
        'read_background_output with handle "bg-1"; to end it call stop_background_command with ' +
        'handle "bg-1".'
    );
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
  });

  it('KILL IN THE BACKGROUND: timeoutMs past the detach time kills the detached command, said as a kill', async () => {
    const registry = registryIn('interactive');
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 100 } },
      undefined,
      undefined,
      registry
    );
    const answer = await (async () => {
      const p = exec(toolkit, 'npm run e2e', { timeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(100);
      return p;
    })();
    expect(answer).toContain('moved to the background as bg-1');
    expect(answer).toContain('Its timeoutMs will kill it 500ms after it started');

    await vi.advanceTimersByTimeAsync(399);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    // The kill was sent to the whole group, measured from SPAWN (500ms), not from the detach.
    if (process.platform !== 'win32') expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, 'SIGTERM');
    mock.close(null);

    const [end] = registry.takeNotices();
    expect(end.outcome).toEqual({ kind: 'killed', cause: { kind: 'timeoutMs', limitMs: 500 } });
    expect(end.body).toContain(
      "Command 'npm run e2e' was killed by gaunt-sloth when the 500ms timeoutMs set on this call ran out."
    );
    expect(end.body).not.toContain('exited with code');
  });

  it('KILL IN THE FOREGROUND, and THE DISTINCTION from a non-zero exit', async () => {
    const registry = registryIn('interactive');
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 120_000 } },
      undefined,
      undefined,
      registry
    );

    const killed = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(killed.child as never);
    const killCaptured = exec(toolkit, 'long-thing', { timeoutMs: 50 }).catch((e) => e);
    killed.emitStdout('progress-line\n');
    await vi.advanceTimersByTimeAsync(50);
    killed.close(null);
    const killError = (await killCaptured) as { output: string; exitCode: number | null };

    const exited = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(exited.child as never);
    const exitCaptured = exec(toolkit, 'long-thing', { timeoutMs: 50 }).catch((e) => e);
    exited.emitStdout('progress-line\n');
    exited.close(7);
    const exitError = (await exitCaptured) as { output: string; exitCode: number | null };

    // Never detached (timeoutMs ≤ detach time), and the kill rejects like before.
    expect(registry.running()).toEqual([]);
    expect(killError.exitCode).toBeNull();
    expect(killError.output).toContain('progress-line');
    expect(killError.output).toContain('when the 50ms timeoutMs set on this call ran out');
    expect(killError.output).toContain('It did not fail and it did not finish');
    expect(killError.output).toContain('no exit code exists');
    // The cause's move, and NOT the retired maxTimeout move.
    expect(killError.output).toContain('call it again with a larger timeoutMs, or with none');
    expect(killError.output).not.toContain('maxTimeout');
    expect(exitError.output).toContain('exited with code 7');
    // The differential, one leg per direction.
    expect(killError.output).not.toContain('exited with code');
    expect(exitError.output).not.toContain('was killed by gaunt-sloth');
  });

  it('UNATTENDED DEFAULT: a command started without timeoutMs is killed at unattendedTimeout, naming it', async () => {
    const registry = registryIn('unattended');
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 100, unattendedTimeout: 1_000 } },
      undefined,
      undefined,
      registry
    );
    const answer = await exec(toolkit, 'npm run dev', { background: true });
    expect(answer).toContain('This unattended run will kill it 1000ms after it started');

    await vi.advanceTimersByTimeAsync(999);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    mock.close(null);

    const [end] = registry.takeNotices();
    expect(end.outcome).toEqual({
      kind: 'killed',
      cause: { kind: 'unattended-default', limitMs: 1_000 },
    });
    expect(end.body).toContain('the default lifetime this unattended run gives a command');
    expect(end.body).toContain('builtInTools.run_shell_command.unattendedTimeout');
    expect(end.body).toContain('It was not killed by a timeout you set.');
    expect(end.body).toContain('call it again with an explicit timeoutMs');
  });

  it('UNATTENDED: an explicit timeoutMs past the default is honoured as given', async () => {
    const registry = registryIn('unattended');
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 100, unattendedTimeout: 600_000 } },
      undefined,
      undefined,
      registry
    );
    await exec(toolkit, 'npm run soak', { background: true, timeoutMs: 900_000 });

    // Past the ten-minute default it is still running: the explicit budget governs.
    await vi.advanceTimersByTimeAsync(600_001);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(299_999);
    mock.close(null);
    const [end] = registry.takeNotices();
    expect(end.outcome).toEqual({ kind: 'killed', cause: { kind: 'timeoutMs', limitMs: 900_000 } });
  });

  it('BYTE-IDENTICAL: a command finishing under the detach time answers exactly as before', async () => {
    for (const mode of ['interactive', 'unattended', 'unavailable'] as const) {
      const registry = registryIn(mode);
      const toolkit = new GthDevToolkit(
        { shell: { enabled: true }, run_tests: 'npm test' },
        undefined,
        undefined,
        registry
      );

      const ok = makeChild();
      childProcessMock.spawn.mockReturnValueOnce(ok.child as never);
      const okPromise = exec(toolkit, 'echo hi');
      ok.emitStdout('out-1\n');
      ok.emitStderr('err-1\n');
      ok.close(0);
      // Literals, NOT rebuilt from the production template.
      expect(await okPromise).toBe(
        "Executing 'echo hi'...\n\n<COMMAND_OUTPUT>\nout-1\nerr-1\n</COMMAND_OUTPUT>\n" +
          "\n\nCommand 'echo hi' completed successfully"
      );

      const bad = makeChild();
      childProcessMock.spawn.mockReturnValueOnce(bad.child as never);
      const badCaptured = exec(toolkit, 'npm test', { toolName: 'run_tests' }).catch((e) => e);
      bad.emitStdout('1 failing\n');
      bad.close(1);
      const error = (await badCaptured) as { output: string; exitCode: number | null };
      expect(error.output).toBe(
        "Executing 'npm test'...\n\n<COMMAND_OUTPUT>\n1 failing\n</COMMAND_OUTPUT>\n" +
          "\n\nCommand 'npm test' exited with code 1"
      );
      expect(error.exitCode).toBe(1);
      expect(registry.running()).toEqual([]);
    }

    // And the spawn options are unchanged: key set and values.
    const [spawnCommand, spawnOptions] = childProcessMock.spawn.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(spawnCommand).toBe('echo hi');
    expect(Object.keys(spawnOptions).sort()).toEqual(['cwd', 'detached', 'env', 'shell', 'stdio']);
    expect(spawnOptions.cwd).toBe(FAKE_WORKDIR);
    expect(spawnOptions.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(spawnOptions.detached).toBe(process.platform !== 'win32');
  });

  it('READ-OUTPUT returns the output since the last read; STOP kills the whole group and reports the end itself', async () => {
    const registry = registryIn('interactive');
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    // [[EXT-219]] — the change signal the status bar counts from, heard through a real toolkit.
    const counts: number[] = [];
    registry.onChange(() => counts.push(registry.running().length));
    await exec(toolkit, 'npm run dev', { background: true });
    expect(counts).toEqual([1]);

    mock.emitStdout('listening on 5173\n');
    const first = await callTool(toolkit, 'read_background_output', { handle: 'bg-1' });
    expect(first).toContain('<COMMAND_OUTPUT>\nlistening on 5173\n</COMMAND_OUTPUT>');
    expect(first).toContain('Background command bg-1 is still running');
    const second = await callTool(toolkit, 'read_background_output', { handle: 'bg-1' });
    expect(second).toContain('<COMMAND_OUTPUT>\n</COMMAND_OUTPUT>');
    expect(second).not.toContain('listening on 5173');

    mock.emitStdout('GET /\n');
    const stopping = callTool(toolkit, 'stop_background_command', { handle: 'bg-1' });
    await vi.advanceTimersByTimeAsync(0);
    expectGroupKilled();
    // Killed but not yet closed: still running, so the count has not moved.
    expect(counts).toEqual([1]);
    mock.close(null);
    const stopped = await stopping;
    expect(counts).toEqual([1, 0]);
    expect(stopped).toBe(
      "Executing 'npm run dev'...\n\n<COMMAND_OUTPUT>\nGET /\n</COMMAND_OUTPUT>\n" +
        "\n\nCommand 'npm run dev' was stopped by your stop_background_command call. It did not " +
        'finish and has no exit code.'
    );
    // Reported by the stop's own result, so NO harness notice as well.
    expect(registry.hasNotices()).toBe(false);
    expect(registry.running()).toEqual([]);
    expect(await callTool(toolkit, 'read_background_output', { handle: 'bg-1' })).toContain(
      'has already ended'
    );
    expect(await callTool(toolkit, 'stop_background_command', { handle: 'bg-9' })).toContain(
      'no background command with handle "bg-9"'
    );
  });

  it('SESSION END: closeAll kills every background tree at once and reports to nobody', async () => {
    const registry = registryIn('interactive');
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    mock.child.on.mockImplementation((event: string, cb: (_arg: unknown) => void) => {
      if (event === 'close') {
        // Close as soon as the kill lands, the way a real killed process does.
        killSpy.mockImplementation(() => {
          queueMicrotask(() => cb(null));
          return true;
        });
        childProcessMock.spawnSync.mockImplementation(() => {
          queueMicrotask(() => cb(null));
          return { status: 0 };
        });
      }
    });
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    // [[EXT-219]] — `/clear` and session end reach the status bar's count through the close.
    const counts: number[] = [];
    registry.onChange(() => counts.push(registry.running().length));
    await exec(toolkit, 'npm run dev', { background: true });
    expect(registry.running()).toHaveLength(1);

    await registry.closeAll();

    expect(counts).toEqual([1, 0]);
    expectGroupKilled();
    expect(registry.running()).toEqual([]);
    expect(registry.hasNotices()).toBe(false);
  });

  it('UNAVAILABLE: background: true and a timeoutMs past the detach time spawn NOTHING', async () => {
    for (const registry of [undefined, registryIn('unavailable')]) {
      const toolkit = new GthDevToolkit(
        { shell: { enabled: true, detachAfter: 1_000 } },
        undefined,
        undefined,
        registry
      );
      const bg = await exec(toolkit, 'npm run dev', { background: true });
      expect(bg).toContain('this session cannot run commands in the background');
      expect(bg).toContain('No command was executed');
      const long = await exec(toolkit, 'npm test', { timeoutMs: 1_001 });
      expect(long).toContain('no command here may run longer than 1000ms');
      expect(long).toContain('No command was executed');
    }
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('UNAVAILABLE: a command still running at the detach time is killed there, naming that cause', async () => {
    const mock = makeChild();
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 50 } },
      undefined,
      undefined,
      undefined
    );
    const captured = exec(toolkit, 'sleep 999').catch((e) => e);
    await vi.advanceTimersByTimeAsync(50);
    mock.close(null);
    const error = (await captured) as { output: string };
    expect(error.output).toContain('was killed by gaunt-sloth after 50ms');
    expect(error.output).toContain('this session cannot run commands in the background');
    expect(error.output).toContain('builtInTools.run_shell_command.detachAfter');
  });
});
