/**
 * EXT-220 — the toolkit's half of `/background`: the user's view of a command's output, and the
 * user's stop.
 *
 * Driven through a controllable child against a REAL `BackgroundCommandRegistry`, as the EXT-217
 * spec is, so each claim is about the toolkit and the registry together.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **The user's view never consumes**: after `peekOutput`, the agent's `read_background_output`
 *     still returns every byte, and the view includes what the command wrote before it detached.
 *  2. **A user stop kills the whole group the same way**, is QUEUED as a harness notice (no tool
 *     call carries it), and its wording names the user — never "your stop_background_command call".
 *  3. **The agent's own stop is unchanged**: not queued, and worded as its call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcessMock = { spawn: vi.fn(), spawnSync: vi.fn() };
vi.mock('child_process', () => childProcessMock);

vi.mock('#src/utils/consoleUtils.js', () => ({
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
}));

vi.mock('#src/utils/systemUtils.js', () => ({
  stdout: { write: vi.fn() },
  env: { PATH: '/usr/bin', HOME: '/home/test' },
  getCurrentWorkDir: vi.fn(() => '/fake/fs-backend-root'),
}));

const FAKE_PID = 987_655;

function makeChild(pid?: number) {
  const handlers: Record<string, (_arg: unknown) => void> = {};
  const stdoutHandlers: Record<string, (_arg: unknown) => void> = {};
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
      stderr: { on: vi.fn() },
      kill: vi.fn(),
    },
    emitStdout: (text: string) => stdoutHandlers.data?.(Buffer.from(text)),
    close: (code: number | null) => handlers.close?.(code),
  };
}

type Toolkit = InstanceType<typeof import('#src/tools/GthDevToolkit.js').default>;
type Registry =
  import('@gaunt-sloth/core/core/shell/backgroundCommands.js').BackgroundCommandRegistry;

const exec = (toolkit: Toolkit, command: string, background: boolean) =>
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
  ).executeCommand(command, 'run_shell_command', undefined, undefined, undefined, background);

const callTool = async (toolkit: Toolkit, name: string, args: Record<string, unknown>) => {
  const tool = toolkit.getTools().find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.invoke(args)) as string;
};

describe('EXT-220 — the user’s view and the user’s stop', () => {
  let GthDevToolkit: typeof import('#src/tools/GthDevToolkit.js').default;
  let BackgroundCommandRegistry: typeof import('@gaunt-sloth/core/core/shell/backgroundCommands.js').BackgroundCommandRegistry;
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetAllMocks();
    ({ default: GthDevToolkit } = await import('#src/tools/GthDevToolkit.js'));
    ({ BackgroundCommandRegistry } =
      await import('@gaunt-sloth/core/core/shell/backgroundCommands.js'));
    childProcessMock.spawnSync.mockReturnValue({ status: 0 });
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    killSpy.mockRestore();
  });

  const interactive = (): Registry => {
    const registry = new BackgroundCommandRegistry();
    registry.setMode('interactive');
    return registry;
  };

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

  it('PEEK: the user’s view holds everything, before and after the detach, and consumes nothing', async () => {
    const registry = interactive();
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 1_000 } },
      undefined,
      undefined,
      registry
    );
    const call = exec(toolkit, 'npm run dev', false);
    mock.emitStdout('booting\n');
    await vi.advanceTimersByTimeAsync(1_000);
    await call; // detached
    mock.emitStdout('listening\n');

    const command = registry.entry('bg-1')!.command;
    expect(command.peekOutput()).toBe('booting\nlistening\n');
    expect(command.peekOutput()).toBe('booting\nlistening\n');

    // The agent still reads everything written since the detach: the peeks took nothing.
    const read = await callTool(toolkit, 'read_background_output', { handle: 'bg-1' });
    expect(read).toContain('<COMMAND_OUTPUT>\nlistening\n</COMMAND_OUTPUT>');
    // And the view does not shrink once the agent has read.
    expect(command.peekOutput()).toBe('booting\nlistening\n');
  });

  it('USER STOP: kills the group, is queued as a notice, and names the user', async () => {
    const registry = interactive();
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    await exec(toolkit, 'npm run dev', true);
    mock.emitStdout('GET /\n');

    const stopping = registry.entry('bg-1')!.command.stop('user');
    await vi.advanceTimersByTimeAsync(0);
    expectGroupKilled();
    mock.close(null);
    const end = await stopping;

    expect(end?.outcome).toEqual({ kind: 'stopped', by: 'user' });
    expect(end?.body).toBe(
      "Executing 'npm run dev'...\n\n<COMMAND_OUTPUT>\nGET /\n</COMMAND_OUTPUT>\n" +
        "\n\nCommand 'npm run dev' was stopped by the user from the /background command, not " +
        'by you. It did not finish and has no exit code.'
    );
    expect(end?.body).not.toContain('stop_background_command');
    // No tool call of the agent's carries it, so a harness notice does — exactly one.
    expect(registry.takeNotices()).toEqual([end]);
    expect(registry.entry('bg-1')?.end).toEqual(end);
  });

  it('AGENT STOP: unchanged — not queued, and worded as the agent’s call', async () => {
    const registry = interactive();
    const mock = makeChild(FAKE_PID);
    childProcessMock.spawn.mockReturnValueOnce(mock.child as never);
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    await exec(toolkit, 'npm run dev', true);
    const stopping = callTool(toolkit, 'stop_background_command', { handle: 'bg-1' });
    await vi.advanceTimersByTimeAsync(0);
    mock.close(null);
    const stopped = await stopping;
    expect(stopped).toContain('was stopped by your stop_background_command call');
    expect(registry.hasNotices()).toBe(false);
    expect(registry.entry('bg-1')?.end?.outcome).toEqual({ kind: 'stopped', by: 'agent' });
  });
});
