/**
 * GS2-123 — `A2AExposeSession`, the one `/a2a` fulfilment both surfaces share, against a stand-in
 * server: what it asks the server for, when it refuses, what stop and shutdown report, and where
 * the served agent's own status goes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { StatusLevel } from '@gaunt-sloth/core/core/types.js';
import type { A2AServerHandle, A2AServerOptions } from '#src/modules/apiA2AModule.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';

const debugLog = vi.hoisted(() => vi.fn());
vi.mock('@gaunt-sloth/core/utils/debugUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/debugUtils.js')>()),
  debugLog,
}));

const { A2AExposeSession, A2A_EXPOSE_HOST, exposeServerConfig, servedStatusToDebugLog } =
  await import('#src/modules/a2aExpose.js');

interface Started {
  config: GthConfig;
  port: number;
  host: string | undefined;
  options: A2AServerOptions | undefined;
  handle: A2AServerHandle & { stop: ReturnType<typeof vi.fn> };
}

function fakeStart(inFlight = 0) {
  const started: Started[] = [];
  const start = vi.fn(
    async (config: GthConfig, port: number, host?: string, options?: A2AServerOptions) => {
      const bound = port === 0 ? 45678 : port;
      const handle = {
        server: {} as never,
        url: `http://127.0.0.1:${bound}`,
        cardUrl: `http://127.0.0.1:${bound}/.well-known/agent-card.json`,
        auth: 'none' as const,
        approvalMode: 'headless' as const,
        tasksInFlight: () => inFlight,
        stop: vi.fn(async () => ({ cancelled: inFlight })),
      };
      started.push({ config, port, host, options, handle });
      return handle;
    }
  );
  return { start, started };
}

const config = {
  commands: { api: { host: '0.0.0.0', port: 3000, a2a: { publicUrl: 'https://agent.example' } } },
} as unknown as GthConfig;

beforeEach(() => {
  debugLog.mockReset();
});

describe('A2AExposeSession — expose', () => {
  it('binds 127.0.0.1 whatever commands.api.host says, on the port asked for', async () => {
    const { start, started } = fakeStart();
    const session = new A2AExposeSession({ config, start });
    const notice = await session.apply({ expose: { port: 0 } });
    expect(start).toHaveBeenCalledTimes(1);
    expect(started[0].host).toBe('127.0.0.1');
    expect(A2A_EXPOSE_HOST).toBe('127.0.0.1');
    expect(started[0].port).toBe(0);
    expect(notice.title).toBe('Exposed over A2A at http://127.0.0.1:45678');
    expect(notice.lines[0]).toBe('Agent card: http://127.0.0.1:45678/.well-known/agent-card.json');
    expect(notice.lines.join('\n')).toContain('Authentication: none');
    expect(notice.lines.join('\n')).toContain('Approvals: headless');
  });

  it('serves the profile without publicUrl, so the card names the loopback address', async () => {
    const { start, started } = fakeStart();
    await new A2AExposeSession({ config, start }).expose(4100);
    expect(started[0].config.commands?.api?.a2a?.publicUrl).toBeUndefined();
    expect(started[0].port).toBe(4100);
    // The session's own config is not mutated.
    expect(config.commands?.api?.a2a?.publicUrl).toBe('https://agent.example');
  });

  it('a config with no publicUrl is served as it is', () => {
    const plain = { commands: { api: { a2a: { approvalMode: 'bypass' } } } } as GthConfig;
    expect(exposeServerConfig(plain)).toBe(plain);
  });

  it('routes the served agent’s status to the debug log, not the console', async () => {
    const { start, started } = fakeStart();
    await new A2AExposeSession({ config, start }).expose(0);
    expect(started[0].options?.statusCallback).toBe(servedStatusToDebugLog);
  });

  it('refuses a second expose while exposed, naming the URL', async () => {
    const { start } = fakeStart();
    const session = new A2AExposeSession({ config, start });
    await session.expose(0);
    const notice = await session.expose(0);
    expect(notice.tone).toBe('warn');
    expect(notice.title).toBe('Already exposed over A2A at http://127.0.0.1:45678');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('refuses an expose while one is still starting', async () => {
    let release!: () => void;
    const { start: inner } = fakeStart();
    const start = vi.fn(async (...args: Parameters<typeof inner>) => {
      await new Promise<void>((done) => (release = done));
      return inner(...args);
    });
    const session = new A2AExposeSession({ config, start });
    const first = session.expose(0);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect((await session.expose(0)).title).toBe('An A2A expose is still starting');
    release();
    expect((await first).title).toMatch(/^Exposed over A2A/);
  });

  it('reports a server that would not start, and is not left half-exposed', async () => {
    const start = vi.fn(async () => {
      throw new Error('Refusing to serve A2A with commands.api.a2a.approvalMode set to bypass');
    });
    const session = new A2AExposeSession({ config, start });
    const notice = await session.expose(0);
    expect(notice.title).toBe('Could not expose over A2A');
    expect(notice.lines[0]).toContain('approvalMode set to bypass');
    expect(session.state()).toBeUndefined();
  });
});

describe('A2AExposeSession — status, stop and shutdown', () => {
  it('status reports the running expose, with the tasks in flight', async () => {
    const { start } = fakeStart(2);
    const session = new A2AExposeSession({ config, start });
    expect((await session.apply({ show: true })).title).toBe('Not exposed over A2A');
    await session.expose(0);
    const notice = await session.apply({ show: true });
    expect(notice.title).toBe('Exposed over A2A at http://127.0.0.1:45678');
    expect(notice.lines).toContain('2 tasks in progress.');
  });

  it('stop stops the server and says how many tasks it cancelled', async () => {
    const { start, started } = fakeStart(3);
    const session = new A2AExposeSession({ config, start });
    await session.expose(0);
    const notice = await session.apply({ stop: true });
    expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
    expect(notice.title).toBe('Stopped serving A2A at http://127.0.0.1:45678');
    expect(notice.lines).toEqual(['Cancelled 3 tasks in progress.']);
    expect(session.state()).toBeUndefined();
  });

  it('stop with nothing exposed says there is nothing to stop', async () => {
    const notice = await new A2AExposeSession({ config, start: fakeStart().start }).stop();
    expect(notice.lines).toEqual(['Nothing to stop.']);
  });

  it('after a stop, expose serves again', async () => {
    const { start } = fakeStart();
    const session = new A2AExposeSession({ config, start });
    await session.expose(0);
    await session.stop();
    expect((await session.expose(0)).title).toMatch(/^Exposed over A2A/);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('shutdown stops a running expose, and is a no-op otherwise', async () => {
    const { start, started } = fakeStart();
    const idle = new A2AExposeSession({ config, start });
    await idle.shutdown();
    const session = new A2AExposeSession({ config, start });
    await session.expose(0);
    await session.shutdown();
    await session.shutdown();
    expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
  });

  it('shutdown during a starting expose waits for it and stops what it bound', async () => {
    let release!: () => void;
    const { start: inner, started } = fakeStart();
    const start = vi.fn(async (...args: Parameters<typeof inner>) => {
      await new Promise<void>((done) => (release = done));
      return inner(...args);
    });
    const session = new A2AExposeSession({ config, start });
    const exposing = session.expose(0);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    const shutting = session.shutdown();
    release();
    await shutting;
    expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
    expect((await exposing).title).toBe('Could not expose over A2A');
    expect((await session.expose(0)).title).toBe('Could not expose over A2A');
  });

  it('stop while an expose is starting is refused, and leaves the starting server alone', async () => {
    let release!: () => void;
    const { start: inner, started } = fakeStart();
    const start = vi.fn(async (...args: Parameters<typeof inner>) => {
      await new Promise<void>((done) => (release = done));
      return inner(...args);
    });
    const session = new A2AExposeSession({ config, start });
    const exposing = session.expose(0);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect((await session.apply({ stop: true })).title).toBe('An A2A expose is still starting');
    release();
    expect((await exposing).title).toMatch(/^Exposed over A2A/);
    expect(started[0].handle.stop).not.toHaveBeenCalled();
    expect(session.state()?.url).toBe('http://127.0.0.1:45678');
  });

  it('shutdown waits for a stop already in progress before it resolves', async () => {
    let finishStop!: () => void;
    const { start, started } = fakeStart();
    const session = new A2AExposeSession({ config, start });
    await session.expose(0);
    started[0].handle.stop.mockImplementation(
      () =>
        new Promise((done) => {
          finishStop = () => done({ cancelled: 0 });
        })
    );
    const stopping = session.stop();
    await vi.waitFor(() => expect(started[0].handle.stop).toHaveBeenCalled());
    let shutDown = false;
    const shutting = session.shutdown().then(() => (shutDown = true));
    // Give the shutdown every chance to return early while the stop is still running.
    await new Promise((done) => setTimeout(done, 10));
    expect(shutDown).toBe(false);
    finishStop();
    await shutting;
    expect((await stopping).title).toBe('Stopped serving A2A at http://127.0.0.1:45678');
    // The one stop the session started; shutdown found no second server to stop.
    expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
  });
});

describe('A2AExposeSession — task events', () => {
  it('passes each served task event to every subscriber until it unsubscribes', async () => {
    const { start, started } = fakeStart();
    const session = new A2AExposeSession({ config, start });
    const seen: ServedTaskEvent[] = [];
    const unsubscribe = session.subscribe((e) => seen.push(e));
    await session.expose(0);
    const event: ServedTaskEvent = { kind: 'completed', taskId: 't', principal: 'p' };
    started[0].options!.onTaskEvent!(event);
    unsubscribe();
    started[0].options!.onTaskEvent!(event);
    expect(seen).toEqual([event]);
  });
});

describe('servedStatusToDebugLog', () => {
  it('writes status to the debug log and drops the model stream', () => {
    servedStatusToDebugLog(StatusLevel.INFO, 'Model: x');
    servedStatusToDebugLog(StatusLevel.STREAM, 'token');
    expect(debugLog.mock.calls).toEqual([['A2A served agent [INFO]: Model: x']]);
  });
});
