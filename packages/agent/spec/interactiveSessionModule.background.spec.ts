/**
 * EXT-220 — `/background` on the readline (`--no-tui`) surface: the module fulfils the request
 * through the shared helpers against the runner's REAL registry, prints each answer through the
 * single notice writer, and never sends the command to the model.
 *
 * Same scaffold as `interactiveSessionModule.compact.spec.ts`: a scripted readline, a mocked runner,
 * and the REAL slash-command registry.
 *
 * The claims, each with a test that fails if only that claim breaks:
 *
 *  1. **Bare `/background` prints the list**, as `/background list` does (no picker here).
 *  2. **`output` prints the command's output; `stop` stops it as the user** and prints what landed.
 *  3. **A user stop's end is not announced a second time** by the session's end line, while an
 *     exit nobody asked for still is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundCommandRegistry,
  type BackgroundCommand,
  type BackgroundCommandEnd,
  type BackgroundStopper,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import type { SessionConfig } from '#src/modules/interactiveSessionModule.js';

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

let registry = new BackgroundCommandRegistry();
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
  setBackgroundCommandMode: vi.fn((mode: 'interactive') => registry.setMode(mode)),
  getBackgroundCommands: vi.fn(() => registry),
  cleanup: vi.fn(),
};
vi.mock('@gaunt-sloth/core/core/GthAgentRunner.js', () => ({
  GthAgentRunner: vi.fn(function GthAgentRunnerMock() {
    return runnerInstanceMock;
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

// See the sibling compact spec: never open the developer's real history store.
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

const noticeCalls = (): Array<{ title: string; lines: readonly string[] }> =>
  consoleUtilsMock.displayNotice.mock.calls.map((c) => ({
    title: String(c[0]),
    lines: c[1] as readonly string[],
  }));

const runSession = async (...userInputs: string[]) => {
  inputs = [...userInputs];
  const { createInteractiveSession } = await import('#src/modules/interactiveSessionModule.js');
  await createInteractiveSession(sessionConfig, {});
};

/** A stand-in command in the session's registry whose stop records the end as the toolkit does. */
function fakeCommand(handle: string, output: string) {
  let running = true;
  const end = (outcome: BackgroundCommandEnd['outcome']): BackgroundCommandEnd => ({
    handle,
    command: `cmd-${handle}`,
    toolName: 'run_shell_command',
    outcome,
    runtimeMs: 2_000,
    body: '',
  });
  const stop = vi.fn(async (by: BackgroundStopper = 'agent') => {
    running = false;
    const ended = end({ kind: 'stopped', by });
    registry.recordEnd(ended, by === 'user');
    return ended;
  });
  const exit = () => {
    running = false;
    registry.recordEnd(end({ kind: 'exited', exitCode: 0 }), true);
  };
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
  return { stop, exit };
}

beforeEach(() => {
  vi.resetAllMocks();
  inputs = [];
  registry = new BackgroundCommandRegistry();
  initConfigMock.mockResolvedValue({
    streamSessionInferenceLog: false,
    modelDisplayName: 'test-model',
  });
  runnerInstanceMock.init.mockResolvedValue(undefined);
  runnerInstanceMock.processMessages.mockResolvedValue('answer');
  runnerInstanceMock.cleanup.mockResolvedValue(undefined);
  runnerInstanceMock.setBackgroundCommandMode.mockImplementation((mode) => registry.setMode(mode));
  runnerInstanceMock.getBackgroundCommands.mockImplementation(() => registry);
  runnerInstanceMock.getApprovalCaptures.mockReturnValue([]);
});

/**
 * The time the list's running figure is measured against. Held still, so the figure is exactly
 * known and a slow runner cannot push it past a second.
 */
const FROZEN_NOW = Date.UTC(2026, 0, 1);

describe('interactiveSessionModule — /background (EXT-220)', () => {
  it('bare /background prints the list, as /background list does', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_NOW });
    try {
      fakeCommand('bg-1', '');
      vi.setSystemTime(FROZEN_NOW + 250);
      await runSession('/background', '/background list', 'exit');
    } finally {
      vi.useRealTimers();
    }
    const notices = noticeCalls();
    expect(notices.map((n) => n.title)).toEqual([
      'Background commands (1 running)',
      'Background commands (1 running)',
    ]);
    expect(notices[0].lines[0]).toBe('bg-1  running 250ms  cmd-bg-1');
    expect(runnerInstanceMock.processMessages).not.toHaveBeenCalled();
  });

  it('output prints the output; stop stops as the user and prints what landed', async () => {
    const { stop } = fakeCommand('bg-1', 'hello\n');
    await runSession('/background output bg-1', '/background stop 1', 'exit');
    const [output, stopped] = noticeCalls();
    expect(output.title).toMatch(/^Output of bg-1 \(running/);
    expect(output.lines).toEqual(['$ cmd-bg-1', 'hello']);
    expect(stop).toHaveBeenCalledWith('user');
    expect(stopped.title).toBe('Stopped bg-1');
    expect(runnerInstanceMock.processMessages).not.toHaveBeenCalled();
  });

  it('a user stop is not announced twice; an exit nobody asked for still is', async () => {
    fakeCommand('bg-1', '');
    const other = fakeCommand('bg-2', '');
    await runSession('/background stop bg-1', 'exit');
    const ended = () =>
      consoleUtilsMock.displayInfo.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('Background command ended'));
    expect(ended()).toEqual([]);
    other.exit();
    expect(ended()).toHaveLength(1);
    expect(ended()[0]).toContain('bg-2');
  });
});
