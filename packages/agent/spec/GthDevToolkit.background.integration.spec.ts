/**
 * EXT-217 — background commands against REAL processes (no child_process mock).
 *
 * The unit spec proves the kill is SENT to the process group; only a real spawn proves the tree is
 * actually GONE. Each POSIX case starts a shell that forks a grandchild `sleep` and prints its pid,
 * then checks that pid after the kill: a kill that reached only the shell would leave the grandchild
 * reparented and running, which is exactly the leak "nothing outlives the session" forbids.
 *
 * The Windows cell has no portable way to print a grandchild's pid, so it asserts the observable
 * the platform does give: the command's process closes, promptly, after the session-end kill (the
 * `taskkill /T /F` route). It runs on the CI Windows cells only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundCommandRegistry as Registry } from '@gaunt-sloth/core/core/shell/backgroundCommands.js';

vi.mock('#src/utils/consoleUtils.js', () => ({
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
}));
vi.mock('#src/utils/systemUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/systemUtils.js')>();
  return { ...actual, stdout: { write: vi.fn() } };
});

const isWin = process.platform === 'win32';
const posix = isWin ? describe.skip : describe;
const win = isWin ? describe : describe.skip;

type Toolkit = InstanceType<typeof import('#src/tools/GthDevToolkit.js').default>;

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a pid is alive, by signal 0. */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll until `predicate` holds or `ms` passes; returns whether it held. */
async function eventually(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

let GthDevToolkit: typeof import('#src/tools/GthDevToolkit.js').default;
let BackgroundCommandRegistry: typeof import('@gaunt-sloth/core/core/shell/backgroundCommands.js').BackgroundCommandRegistry;
let registry: Registry;
const strays: number[] = [];

beforeEach(async () => {
  ({ default: GthDevToolkit } = await import('#src/tools/GthDevToolkit.js'));
  ({ BackgroundCommandRegistry } =
    await import('@gaunt-sloth/core/core/shell/backgroundCommands.js'));
  registry = new BackgroundCommandRegistry();
  registry.setMode('interactive');
});

afterEach(async () => {
  // Never leave a process behind, whether or not the test's own assertion held.
  await registry.closeAll();
  for (const pid of strays.splice(0)) {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  }
});

/** Start a shell that forks a long grandchild and prints its pid; resolve that pid. */
async function startTreeInBackground(toolkit: Toolkit): Promise<number> {
  const started = await exec(toolkit, 'sleep 300 & echo GRANDCHILD=$!; wait', true);
  expect(started).toContain('in the background as bg-1');
  let output = '';
  const found = await (async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      output += await callTool(toolkit, 'read_background_output', { handle: 'bg-1' });
      if (/GRANDCHILD=\d+/.test(output)) return true;
      await sleep(25);
    }
    return false;
  })();
  expect(found, `the shell never printed its grandchild's pid: ${output}`).toBe(true);
  const pid = Number(/GRANDCHILD=(\d+)/.exec(output)![1]);
  strays.push(pid);
  expect(isAlive(pid)).toBe(true);
  return pid;
}

posix('EXT-217 background commands (real spawn, POSIX)', () => {
  it('a foreground command past the detach time hands back a handle while its process lives on', async () => {
    const toolkit = new GthDevToolkit(
      { shell: { enabled: true, detachAfter: 300 } },
      undefined,
      undefined,
      registry
    );
    const answer = await exec(
      toolkit,
      'echo early-marker; sleep 300 & echo GRANDCHILD=$!; wait',
      false
    );
    expect(answer).toContain('early-marker');
    expect(answer).toContain('moved to the background as bg-1');
    const pid = Number(/GRANDCHILD=(\d+)/.exec(answer)![1]);
    strays.push(pid);
    expect(isAlive(pid)).toBe(true);
    expect(registry.get('bg-1')?.isRunning()).toBe(true);
  }, 15_000);

  it('SESSION END: closeAll kills the whole tree, grandchild included, and reports to nobody', async () => {
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    const pid = await startTreeInBackground(toolkit);

    await registry.closeAll();

    expect(
      await eventually(() => !isAlive(pid), 3_000),
      'the grandchild outlived the session'
    ).toBe(true);
    expect(registry.running()).toEqual([]);
    expect(registry.hasNotices()).toBe(false);
  }, 15_000);

  it('STOP: stop_background_command kills the whole tree and returns the output', async () => {
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    const pid = await startTreeInBackground(toolkit);

    const stopped = await callTool(toolkit, 'stop_background_command', { handle: 'bg-1' });

    expect(stopped).toContain('was stopped by your stop_background_command call');
    expect(await eventually(() => !isAlive(pid), 3_000), 'the grandchild outlived the stop').toBe(
      true
    );
    expect(registry.hasNotices()).toBe(false);
  }, 15_000);

  it('a background command that exits on its own queues exactly one notice', async () => {
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    await exec(toolkit, 'sleep 0.2; echo finished-marker; exit 3', true);
    expect(await eventually(() => registry.hasNotices(), 5_000)).toBe(true);
    const ends = registry.takeNotices();
    expect(ends).toHaveLength(1);
    expect(ends[0].outcome).toEqual({ kind: 'exited', exitCode: 3 });
    expect(ends[0].body).toContain('finished-marker');
    expect(ends[0].body).toContain('exited with code 3');
  }, 15_000);
});

win('EXT-217 background commands (real spawn, Windows)', () => {
  it('SESSION END: closeAll reaps a long background command promptly and reports to nobody', async () => {
    const toolkit = new GthDevToolkit({ shell: { enabled: true } }, undefined, undefined, registry);
    // `ping -n 60` runs ~59s; `timeout`/`pause` read stdin, which is ignored, so ping is safer.
    const started = await exec(toolkit, 'ping -n 60 127.0.0.1', true);
    expect(started).toContain('in the background as bg-1');
    const command = registry.get('bg-1');
    expect(command?.isRunning()).toBe(true);

    const start = Date.now();
    await registry.closeAll();

    expect(command?.isRunning()).toBe(false);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(registry.running()).toEqual([]);
    expect(registry.hasNotices()).toBe(false);
  }, 30_000);
});
