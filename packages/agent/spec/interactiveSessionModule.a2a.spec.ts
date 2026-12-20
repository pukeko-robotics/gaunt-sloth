/**
 * GS2-123 — `/a2a` on the readline (`--no-tui`) surface: every form reaches the session's
 * `A2AExposeSession` and its notice is printed, a served task's transition prints a line, every
 * exit stops the server before the session's runner is cleaned up, and neither `--resume` nor
 * `/resume` touches an expose.
 *
 * Same scaffold as `interactiveSessionModule.background.spec.ts`, with the expose session replaced
 * by a recorder so the order of teardown can be read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '#src/modules/interactiveSessionModule.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';
import type { A2APeerConnection } from '#src/modules/a2aConnect.js';
import type { A2AConnectTarget } from '#src/modules/a2aSlash.js';

let inputs: string[] = [];
const rlQuestionMock = vi.fn(async () => inputs.shift() ?? 'exit');
vi.mock('@gaunt-sloth/core/history/recordSession.js', () => ({
  openConversationSafe: () => null,
  recordSessionSafe: () => null,
  lookupConversationThreadSafe: () => null,
}));
vi.mock('@gaunt-sloth/core/utils/systemUtils.js', () => ({
  createInterface: vi.fn(() => ({ question: rlQuestionMock, close: vi.fn() })),
  error: vi.fn(),
  exit: vi.fn(),
  getCurrentWorkDir: vi.fn(() => '/proj'),
  getProjectDir: vi.fn(() => '/proj'),
  peekProjectDir: vi.fn(() => '/proj'),
  getUseColour: vi.fn(() => false),
  refStdin: vi.fn(),
  setRawMode: vi.fn(),
  stdin: { isTTY: true },
  stdout: { isTTY: true },
}));

const consoleUtilsMock = {
  defaultStatusCallback: vi.fn(),
  display: vi.fn(),
  displayError: vi.fn(),
  displayInfo: vi.fn(),
  displayLaunchBanner: vi.fn(),
  displayNotice: vi.fn(),
  displayWarning: vi.fn(),
  beginWarningCapture: vi.fn(),
  endWarningCapture: vi.fn(() => []),
  flushSessionLog: vi.fn(),
  formatInputPrompt: vi.fn((v: string) => v),
  initSessionLogging: vi.fn(),
  stopSessionLogging: vi.fn(),
};
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', () => consoleUtilsMock);

const initConfigMock = vi.fn();
vi.mock('@gaunt-sloth/core/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/config.js')>()),
  initConfig: initConfigMock,
}));

vi.mock('@gaunt-sloth/core/utils/fileUtils.js', () => ({
  appendToFile: vi.fn(),
  getCommandOutputFilePath: vi.fn().mockReturnValue(null),
}));

/** Every teardown step, in the order it happened. */
const order: string[] = [];

const runnerInstanceMock = {
  init: vi.fn(),
  processMessages: vi.fn(),
  getAutocompactStatus: vi.fn(),
  setApprovalOutcomeCallback: vi.fn(),
  setToolApprovalCallback: vi.fn(),
  setAttackHaltCallback: vi.fn(),
  setNegotiationDisplay: vi.fn(),
  setSessionApprovalRung: vi.fn(),
  getSessionApprovals: vi.fn(),
  getAllowlistCounts: vi.fn(),
  getRefusals: vi.fn(),
  getGrants: vi.fn(),
  getMcpAnnotationTrust: vi.fn(),
  getAgent: vi.fn(),
  getApprovalCaptures: vi.fn(() => []),
  getTerminationReason: vi.fn(() => null),
  getFinishReasonObservations: vi.fn(() => []),
  cleanup: vi.fn(),
};
vi.mock('@gaunt-sloth/core/core/GthAgentRunner.js', () => ({
  GthAgentRunner: vi.fn(function GthAgentRunnerMock() {
    return runnerInstanceMock;
  }),
}));

/** When set, `apply` goes here instead of answering with a stand-in notice. */
let applyThrough: ((peer: unknown, action: object) => Promise<unknown>) | undefined;

/** The session's expose object, as a recorder. One per session; the latest is `exposed.at(-1)`. */
const exposed: Array<{
  config: unknown;
  peer: unknown;
  apply: ReturnType<typeof vi.fn>;
  shutdown: ReturnType<typeof vi.fn>;
  listeners: Array<(event: ServedTaskEvent) => void>;
}> = [];
vi.mock('#src/modules/a2aExpose.js', () => ({
  A2AExposeSession: vi.fn(function A2AExposeSessionMock(options: {
    config: unknown;
    peer: unknown;
  }) {
    const listeners: Array<(event: ServedTaskEvent) => void> = [];
    const session = {
      config: options.config,
      peer: options.peer,
      apply: vi.fn(async (action: object) =>
        applyThrough
          ? applyThrough(options.peer, action)
          : { title: `applied ${JSON.stringify(action)}`, lines: ['a line'] }
      ),
      shutdown: vi.fn(async () => {
        order.push('a2a shutdown');
      }),
      listeners,
      subscribe: (listener: (event: ServedTaskEvent) => void) => {
        listeners.push(listener);
        return () => {};
      },
    };
    exposed.push(session);
    return session;
  }),
}));

vi.mock('@gaunt-sloth/core/utils/debugDump.js', () => ({
  writeDebugDump: vi.fn(() => ({ archiveDir: '/fake/.gsloth/debug-dumps/stamp' })),
  readTermination: () => ({ reason: null, finishReasons: [] }),
}));
class FakeAbstractAgent {
  lastModelRequest: unknown;
}
vi.mock('@gaunt-sloth/core/core/GthAbstractAgent.js', () => ({
  GthAbstractAgent: FakeAbstractAgent,
}));

vi.mock('@langchain/core/messages', () => ({ HumanMessage: vi.fn() }));
vi.mock('@langchain/langgraph', () => ({ MemorySaver: vi.fn() }));
vi.mock('@gaunt-sloth/core/history/sessionCheckpointer.js', () => ({
  openSessionCheckpointerSafe: () => ({
    saver: {},
    durable: false,
    threadId: 'test-thread-id',
    close: () => {},
  }),
}));
vi.mock('#src/resolvers.js', () => ({ createResolvers: vi.fn(() => ({})) }));
vi.mock('#src/core/resolveAgentFactory.js', () => ({ resolveAgentFactory: vi.fn(() => vi.fn()) }));

// The resume seam, stubbed to succeed, so `--resume` and `/resume` both run to the end.
const resumeTarget = vi.hoisted(() => ({
  conversationId: 7,
  threadId: 'stored-thread',
  summary: {},
  turns: [],
  grants: { allow: [], deny: [] },
}));
vi.mock('#src/modules/sessionResume.js', () => ({
  applyResumeTarget: vi.fn(async () => {}),
  listResumeCandidates: vi.fn(() => []),
  resolveResumeTarget: vi.fn(async () => ({ ok: true, target: resumeTarget })),
  resumableConversationsNotice: vi.fn(() => ({ title: 'none', lines: [] })),
  resumedConversationNotice: vi.fn(() => ({ title: 'Resumed', lines: [] })),
  resumeFailedNotice: vi.fn(() => ({ title: 'failed', lines: [] })),
  resumeRefusalNotice: vi.fn(() => ({ title: 'refused', lines: [] })),
  resumeSameConversationNotice: vi.fn(() => ({ title: 'same', lines: [] })),
}));

// See the sibling specs: never open the developer's real history store.
vi.mock('@gaunt-sloth/core/history/historyStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/history/historyStore.js')>()),
  resolveHistoryDbPath: () => '/gsloth-spec-never-a-real-store/history.db',
  openHistoryStore: () => null,
}));

const sessionConfig = {
  mode: 'code',
  readModePrompt: () => null,
  description: 'code',
  readyMessage: 'ready',
  exitMessage: 'exit hint',
} as unknown as SessionConfig;

const noticeTitles = (): string[] =>
  consoleUtilsMock.displayNotice.mock.calls.map((c) => String(c[0]));

const runSession = async (
  userInputs: string[],
  options: { resumeConversationId?: number } = {}
) => {
  inputs = [...userInputs];
  const { createInteractiveSession } = await import('#src/modules/interactiveSessionModule.js');
  await createInteractiveSession(sessionConfig, {}, undefined, options);
};

const resolvedConfig = { streamSessionInferenceLog: false, modelDisplayName: 'test-model' };

beforeEach(() => {
  vi.clearAllMocks();
  inputs = [];
  order.length = 0;
  exposed.length = 0;
  applyThrough = undefined;
  initConfigMock.mockResolvedValue(resolvedConfig);
  runnerInstanceMock.init.mockResolvedValue(undefined);
  runnerInstanceMock.processMessages.mockResolvedValue('answer');
  runnerInstanceMock.cleanup.mockImplementation(async () => {
    order.push('runner cleanup');
  });
});

describe('interactiveSessionModule — /a2a (GS2-123)', () => {
  it('fulfils every form through the expose session and prints its notice', async () => {
    await runSession([
      '/a2a',
      '/a2a status',
      '/a2a expose 4100',
      '/a2a stop',
      '/a2a connect 4200',
      '/a2a connect reviewer',
      '/a2a disconnect',
      'exit',
    ]);
    const session = exposed.at(-1)!;
    expect(session.apply.mock.calls.map(([action]) => action)).toEqual([
      { show: true },
      { show: true },
      { expose: { port: 4100 } },
      { stop: true },
      { connect: { target: { port: 4200 } } },
      { connect: { target: { agent: 'reviewer' } } },
      { disconnect: true },
    ]);
    expect(noticeTitles()).toEqual([
      'applied {"show":true}',
      'applied {"show":true}',
      'applied {"expose":{"port":4100}}',
      'applied {"stop":true}',
      'applied {"connect":{"target":{"port":4200}}}',
      'applied {"connect":{"target":{"agent":"reviewer"}}}',
      'applied {"disconnect":true}',
    ]);
    expect(runnerInstanceMock.processMessages).not.toHaveBeenCalled();
  });

  it('binds a2a_peer over the slot that /a2a connect fills', async () => {
    await runSession(['exit']);
    const { createResolvers } = await import('#src/resolvers.js');
    const { A2APeerConnection } = await import('#src/modules/a2aConnect.js');
    const peer = exposed.at(-1)!.peer;
    expect(peer).toBeInstanceOf(A2APeerConnection);
    expect(vi.mocked(createResolvers)).toHaveBeenCalledWith({
      a2aPeer: (peer as InstanceType<typeof A2APeerConnection>).slot,
    });
  });

  it('a connect with a second argument prints the refusal and reaches nothing', async () => {
    await runSession(['/a2a connect 4200 Bearer-sk-secret', 'exit']);
    expect(exposed.at(-1)!.apply).not.toHaveBeenCalled();
    expect(noticeTitles()).toEqual([
      '/a2a connect takes one target; a token or header goes in an a2aAgents entry, never on ' +
        'the command line',
    ]);
  });

  /**
   * Review finding 1: no `/a2a connect` notice repeats a target that did not parse as a port or
   * host:port. The session log gets exactly the rows `displayNotice` is handed (`consoleUtils.ts`),
   * so every argument of every console and file write is read here, with the connect going through
   * the session's real `A2APeerConnection`. Fake, credential-shaped values, built at run time.
   */
  it('a credential-shaped connect target never reaches the console, the session log or the chat log', async () => {
    const secrets = [
      'ghp' + '_' + 'R'.repeat(36),
      'eyJ' + 'hbGciOiJub25lIn0' + '.' + 'eyJzdWIiOiJ4In0' + '.' + 'J'.repeat(20),
      'Authorization:Bearer_' + 'H'.repeat(24),
      'token=' + 'T'.repeat(24),
    ];
    initConfigMock.mockResolvedValue({
      ...resolvedConfig,
      a2aAgents: { alpha: { agentId: 'alpha', agentUrl: 'http://127.0.0.1:1' } },
    });
    applyThrough = (peer, action) =>
      (peer as A2APeerConnection).connect(
        (action as { connect: { target: A2AConnectTarget } }).connect.target
      );
    await runSession([...secrets.map((s) => `/a2a connect ${s}`), 'exit']);
    // The two name-shaped ones reach the real connection; the other two are refused as they parse.
    expect(exposed.at(-1)!.apply).toHaveBeenCalledTimes(2);
    const titles = noticeTitles();
    expect(titles.filter((t) => t === 'No a2aAgents entry has that name')).toHaveLength(2);
    expect(titles).toHaveLength(4);
    const { appendToFile } = await import('@gaunt-sloth/core/utils/fileUtils.js');
    const written = JSON.stringify([
      ...Object.values(consoleUtilsMock).map((fn) => fn.mock.calls),
      vi.mocked(appendToFile).mock.calls,
    ]);
    for (const secret of secrets) expect(written).not.toContain(secret.slice(-16));
  });

  /**
   * The user guide says `/resume` keeps the connected peer. That holds because the session builds
   * its peer connection and its resolvers once; a refactor that rebuilt either on `/resume` would
   * drop the peer silently. A `/a2a connect` here fills the slot with a stand-in peer, and the
   * `/a2a status` typed after `/resume` reads what the slot holds then.
   */
  it('/resume keeps the connected peer, in the same slot the a2a_peer tool reads', async () => {
    const seen: unknown[] = [];
    const standIn = { name: 'Reviewer', url: 'http://127.0.0.1:4200', client: {} };
    applyThrough = async (peer, action) => {
      const connection = peer as A2APeerConnection;
      if ('connect' in action) connection.slot.set(standIn as never);
      seen.push(connection.slot.current());
      return { title: 'ok', lines: [] };
    };
    await runSession(['/a2a connect 4200', '/resume 3', '/a2a status', 'exit']);
    expect(seen).toEqual([standIn, standIn]);
    const { createResolvers } = await import('#src/resolvers.js');
    expect(vi.mocked(createResolvers)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createResolvers)).toHaveBeenCalledWith({
      a2aPeer: (exposed.at(-1)!.peer as A2APeerConnection).slot,
    });
    const { applyResumeTarget } = await import('#src/modules/sessionResume.js');
    expect(vi.mocked(applyResumeTarget)).toHaveBeenCalledTimes(1);
  });

  it('serves the session’s own resolved config', async () => {
    await runSession(['exit']);
    expect(exposed.at(-1)!.config).toEqual(resolvedConfig);
  });

  it('a malformed form prints the usage notice and reaches nothing', async () => {
    await runSession(['/a2a expose 99999', 'exit']);
    expect(exposed.at(-1)!.apply).not.toHaveBeenCalled();
    expect(noticeTitles()).toEqual(['/a2a expose needs a port from 0 to 65535, not 99999']);
  });

  it('prints a line for each served task transition', async () => {
    await runSession(['exit']);
    const [listener] = exposed.at(-1)!.listeners;
    listener({ kind: 'started', taskId: 'abcdef0123', principal: 'anonymous', text: 'hi' });
    listener({ kind: 'failed', taskId: 'abcdef0123', principal: 'anonymous', reason: 'nope' });
    expect(consoleUtilsMock.displayInfo).toHaveBeenCalledWith(
      '\nA2A task abcdef01 from anonymous started: "hi"'
    );
    expect(consoleUtilsMock.displayWarning).toHaveBeenCalledWith(
      '\nA2A task abcdef01 from anonymous failed: nope'
    );
  });

  it('exit stops the server before the session’s runner is cleaned up', async () => {
    await runSession(['/a2a expose', 'exit']);
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });

  it('/exit stops it in the same order', async () => {
    await runSession(['/a2a expose', '/exit']);
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });

  it('a session that fails stops it before cleaning up too', async () => {
    runnerInstanceMock.init.mockRejectedValue(new Error('init broke'));
    await runSession([]);
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });

  it('--resume never exposes, and /resume does not stop an active expose', async () => {
    await runSession(['/a2a expose', '/resume 3', 'exit'], { resumeConversationId: 7 });
    const session = exposed.at(-1)!;
    // The one apply is the user's own expose; booting on --resume asked for nothing.
    expect(session.apply.mock.calls.map(([action]) => action)).toEqual([{ expose: { port: 0 } }]);
    // Both resumes ran through the seam (the boot one and /resume 3), and the server was stopped
    // only by the exit.
    const { resolveResumeTarget, applyResumeTarget } =
      await import('#src/modules/sessionResume.js');
    expect(vi.mocked(resolveResumeTarget)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(applyResumeTarget)).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['a2a shutdown', 'runner cleanup']);
  });
});
