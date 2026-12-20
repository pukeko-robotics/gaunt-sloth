/**
 * GS2-123 — `/a2a` in the Ink TUI's session module: the agent handed to <App> fulfils `/a2a` and
 * reports served tasks through the session's `A2AExposeSession`, and both teardowns, `onExit` (every
 * deliberate exit, Ctrl+C included) and the render-phase `catch`, stop the server before
 * `runner.cleanup()`.
 *
 * The scaffold is `tuiSessionModule.spec.tsx`'s, trimmed to what these cells reach, with the expose
 * session replaced by a recorder.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import type { SessionConfig } from '@gaunt-sloth/agent/modules/interactiveSessionModule.js';
import type { CommandLineConfigOverrides } from '@gaunt-sloth/core/config.js';
import type { ServedTaskEvent } from '@gaunt-sloth/agent/modules/a2a/servedExecutor.js';
import type { TuiAgent } from '#src/tui/types.js';

const renderMock = vi.fn();
vi.mock('ink', () => ({ render: renderMock }));

const initConfigMock = vi.fn();
vi.mock('@gaunt-sloth/core/config.js', () => ({ initConfig: initConfigMock }));

const order: string[] = [];

const runnerCleanupMock = vi.fn();
vi.mock('@gaunt-sloth/core/core/GthAgentRunner.js', () => {
  const GthAgentRunner = vi.fn();
  GthAgentRunner.prototype.init = vi.fn(async () => {});
  GthAgentRunner.prototype.getAgent = vi.fn(() => ({}));
  GthAgentRunner.prototype.cleanup = runnerCleanupMock;
  GthAgentRunner.prototype.processMessagesWithEvents = vi.fn();
  GthAgentRunner.prototype.setToolApprovalCallback = vi.fn();
  GthAgentRunner.prototype.setApprovalOutcomeCallback = vi.fn();
  GthAgentRunner.prototype.setAttackHaltCallback = vi.fn();
  GthAgentRunner.prototype.setNegotiationDisplay = vi.fn();
  GthAgentRunner.prototype.getSessionApprovals = vi.fn(() => ({ mode: 'ask' }));
  return { GthAgentRunner };
});

vi.mock('@gaunt-sloth/core/core/types.js', () => ({ StatusLevel: {} }));
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', () => ({
  flushSessionLog: vi.fn(),
  initSessionLogging: vi.fn(),
  stopSessionLogging: vi.fn(),
  beginWarningCapture: vi.fn(),
  endWarningCapture: vi.fn(() => []),
  displayNotice: vi.fn(),
}));
vi.mock('@gaunt-sloth/core/utils/fileUtils.js', () => ({
  appendToFile: vi.fn(),
  getCommandOutputFilePath: vi.fn(() => undefined),
}));
const systemUtilsMock = {
  env: {} as Record<string, string | undefined>,
  getProjectDir: vi.fn(() => '/proj'),
  stdout: { isTTY: true, rows: 24, write: vi.fn() },
  stdin: Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  }),
};
vi.mock('@gaunt-sloth/core/utils/systemUtils.js', () => systemUtilsMock);
vi.mock('@langchain/core/messages', () => ({ HumanMessage: vi.fn() }));
vi.mock('@langchain/langgraph', () => ({ MemorySaver: vi.fn() }));
vi.mock('@gaunt-sloth/core/history/sessionCheckpointer.js', () => ({
  openSessionCheckpointerSafe: () => ({
    saver: {},
    durable: false,
    threadId: 'session-thread-id',
    close: () => {},
  }),
}));
vi.mock('@gaunt-sloth/core/history/recordSession.js', () => ({
  openConversationSafe: () => null,
  recordSessionSafe: () => null,
  lookupConversationThreadSafe: () => null,
}));
// Never open the developer's real history store (see the sibling spec).
vi.mock('@gaunt-sloth/core/history/historyStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/history/historyStore.js')>()),
  resolveHistoryDbPath: () => '/gsloth-spec-never-a-real-store/history.db',
  openHistoryStore: () => null,
}));
vi.mock('@gaunt-sloth/agent/resolvers.js', () => ({ createResolvers: vi.fn() }));
vi.mock('@gaunt-sloth/agent/core/resolveAgentFactory.js', () => ({
  resolveAgentFactory: vi.fn(),
}));
vi.mock('#src/tui/components/App.js', () => ({ App: vi.fn(() => null) }));
vi.mock('#src/tui/fixtureAgent.js', () => ({ createFixtureTuiAgent: vi.fn() }));
vi.mock('#src/tui/debugRender.js', () => ({
  renderHistory: vi.fn(),
  renderSystemDetails: vi.fn(),
  renderToolDetails: vi.fn(),
  renderResponse: vi.fn(),
  collectMcpOverview: vi.fn(() => ({ servers: [], instructions: [], failures: [] })),
  renderMcpDetails: vi.fn(),
}));

// The resume seam, stubbed to succeed, so `--resume` and `/resume` both run to the end.
const resumeTarget = vi.hoisted(() => ({
  conversationId: 7,
  threadId: 'stored-thread',
  summary: {},
  turns: [],
  grants: { allow: [], deny: [] },
}));
vi.mock('@gaunt-sloth/agent/modules/sessionResume.js', () => ({
  applyResumeTarget: vi.fn(async () => {}),
  listResumeCandidates: vi.fn(() => []),
  resolveResumeTarget: vi.fn(async () => ({ ok: true, target: resumeTarget })),
  resumeRefusalNotice: vi.fn(() => ({ title: 'refused', lines: [] })),
}));

const exposed: Array<{
  config: unknown;
  peer: unknown;
  apply: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  shutdown: ReturnType<typeof vi.fn>;
}> = [];
vi.mock('@gaunt-sloth/agent/modules/a2aExpose.js', () => ({
  A2AExposeSession: vi.fn(function A2AExposeSessionMock(options: {
    config: unknown;
    peer: unknown;
  }) {
    const session = {
      config: options.config,
      peer: options.peer,
      apply: vi.fn(async () => ({ title: 'applied', lines: [] })),
      subscribe: vi.fn(() => () => {}),
      shutdown: vi.fn(async () => {
        order.push('a2a shutdown');
      }),
    };
    exposed.push(session);
    return session;
  }),
}));

const sessionConfig = {
  mode: 'chat',
  readyMessage: 'ready',
  exitMessage: 'exit hint',
} as SessionConfig;
const overrides = {} as CommandLineConfigOverrides;
const resolvedConfig = { modelDisplayName: 'm' };

type AppProps = { agent: TuiAgent; onExit: () => Promise<void> };

/** Render the session, run `during` while <App> is mounted, and return <App>'s props. */
async function session(during: (props: AppProps) => Promise<void>): Promise<AppProps> {
  let props!: AppProps;
  renderMock.mockImplementation((element: { props: AppProps }) => {
    props = element.props;
    return {
      clear: vi.fn(),
      waitUntilExit: vi.fn(async () => during(props)),
    };
  });
  const { createTuiSession } = await import('#src/tui/tuiSessionModule.js');
  await createTuiSession(sessionConfig, overrides);
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  exposed.length = 0;
  systemUtilsMock.env = {};
  initConfigMock.mockResolvedValue(resolvedConfig);
  runnerCleanupMock.mockImplementation(async () => {
    order.push('runner cleanup');
  });
});

describe('createTuiSession — /a2a (GS2-123)', () => {
  it('serves the session’s resolved config, not the header-forced copy the runner gets', async () => {
    await session(async () => {});
    expect(exposed).toHaveLength(1);
    const served = exposed[0].config as { modelDisplayName?: string; output?: { header?: string } };
    expect(served.modelDisplayName).toBe('m');
    // The runner's copy forces the debug run header for the TUI's notice surface; the served
    // profile is the user's own.
    expect(served.output?.header).toBeUndefined();
  });

  it('binds a2a_peer over the slot that /a2a connect fills, and hands connect to the session', async () => {
    const props = await session(async () => {});
    const { createResolvers } = await import('@gaunt-sloth/agent/resolvers.js');
    const { A2APeerConnection } = await import('@gaunt-sloth/agent/modules/a2aConnect.js');
    const peer = exposed[0].peer;
    expect(peer).toBeInstanceOf(A2APeerConnection);
    expect(vi.mocked(createResolvers)).toHaveBeenCalledWith({
      a2aPeer: (peer as InstanceType<typeof A2APeerConnection>).slot,
    });
    await props.agent.applyA2A!({ connect: { target: { port: 4200 } } });
    await props.agent.applyA2A!({ disconnect: true });
    expect(exposed[0].apply.mock.calls.map(([action]) => action)).toEqual([
      { connect: { target: { port: 4200 } } },
      { disconnect: true },
    ]);
  });

  it('hands <App> an agent that fulfils /a2a and reports served tasks through the session', async () => {
    const props = await session(async () => {});
    const notice = await props.agent.applyA2A!({ expose: { port: 0 } });
    expect(exposed[0].apply).toHaveBeenCalledWith({ expose: { port: 0 } });
    expect(notice.title).toBe('applied');
    const listener = (_event: ServedTaskEvent) => {};
    props.agent.subscribeA2ATaskEvents!(listener);
    expect(exposed[0].subscribe).toHaveBeenCalledWith(listener);
  });

  it('--resume never exposes, and /resume does not stop an active expose', async () => {
    let props!: AppProps;
    renderMock.mockImplementation((element: { props: AppProps }) => {
      props = element.props;
      return {
        clear: vi.fn(),
        waitUntilExit: vi.fn(async () => {
          await props.agent.applyA2A!({ expose: { port: 0 } });
          await props.agent.resumeConversation!({ kind: 'id', id: 3 } as never);
          expect(exposed[0].shutdown).not.toHaveBeenCalled();
          await props.onExit();
        }),
      };
    });
    const { createTuiSession } = await import('#src/tui/tuiSessionModule.js');
    await createTuiSession(sessionConfig, overrides, undefined, undefined, {
      resumeConversationId: 7,
    });
    const { resolveResumeTarget, applyResumeTarget } =
      await import('@gaunt-sloth/agent/modules/sessionResume.js');
    expect(vi.mocked(resolveResumeTarget)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(applyResumeTarget)).toHaveBeenCalledTimes(2);
    // The one apply is the user's own expose; booting on --resume asked for nothing.
    expect(exposed[0].apply.mock.calls).toEqual([[{ expose: { port: 0 } }]]);
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });

  it('onExit stops the server before the runner is cleaned up', async () => {
    await session(async (props) => {
      await props.onExit();
    });
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });

  it('the render-phase catch stops the server before the runner is cleaned up', async () => {
    renderMock.mockImplementation(() => ({
      clear: vi.fn(),
      waitUntilExit: vi.fn(async () => {
        throw new Error('boom');
      }),
    }));
    const { createTuiSession } = await import('#src/tui/tuiSessionModule.js');
    await expect(createTuiSession(sessionConfig, overrides)).rejects.toThrow('boom');
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });
});
