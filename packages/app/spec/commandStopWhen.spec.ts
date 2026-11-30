import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandTarget, EvalCaseResult, EvalSuite } from '@gaunt-sloth/batch';
import type { CommandRunResult, CommandSpawnRequest } from '#src/commands/commandEvalRunner.js';

// BATCH-69 — `stop_when` end to end: the REAL parser, decoder, stop observer, command runner, eval
// runner, output writer and text reporter, against a fake CLI that replays the committed Claude
// Code capture a line at a time. The real `claude` is never started.

const consoleUtilsMock = {
  display: vi.fn(),
  displaySuccess: vi.fn(),
  displayWarning: vi.fn(),
  displayError: vi.fn(),
  displayInfo: vi.fn(),
  displayDebug: vi.fn(),
};
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', () => consoleUtilsMock);
vi.mock('@gaunt-sloth/core/utils/systemUtils.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stdout: { columns: 200 },
}));

const { parseEvalSuite } = await import('@gaunt-sloth/batch/evalSuite.js');
const { classifyEvalExit, runEvalSuite } = await import('@gaunt-sloth/batch/evalRunner.js');
const { writeEvalOutput } = await import('@gaunt-sloth/batch/evalOutput.js');
const { createTextReporter } = await import('@gaunt-sloth/batch/reporters/textReporter.js');
const { decodeClaudeStreamJson } =
  await import('@gaunt-sloth/batch/transcripts/claudeStreamJson.js');
const { buildCommandRunCell, runCommandProcess } =
  await import('#src/commands/commandEvalRunner.js');
const { createStopObserver } = await import('@gaunt-sloth/batch/transcripts/stopWhenObserver.js');
const { readClaudeStreamJsonLine } =
  await import('@gaunt-sloth/batch/transcripts/claudeStreamJson.js');

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FAKE_CLI = resolve(HERE, 'fixtures/commandTarget/fake-cli.mjs');
const CAPTURE_FILE = resolve(HERE, '../../batch/spec/fixtures/claude-stream-json/capture.jsonl');
const CAPTURE = readFileSync(CAPTURE_FILE, 'utf8');
const INTERLEAVED_FILE = resolve(
  HERE,
  '../../batch/spec/fixtures/claude-stream-json/parallel-interleaved.jsonl'
);
const INTERLEAVED = readFileSync(INTERLEAVED_FILE, 'utf8');

// Lines are 1-based, as the `stream` fake numbers them.
//   capture.jsonl: 1 system · 2 Read A · 3 Read B · 4 result A · 5 result B · 6 Bash · 7 result
//     · 8 thinking · 9 text · 10 result. Lines 2–6 share one (anonymised) message id.
//   parallel-interleaved.jsonl, a live run: 1 system · 2 Read alpha · 3 result alpha · 4 Read beta
//     (same message as line 2: a parallel sibling printed after the first result) · 5 result beta
//     · 6 text (the next message) · 7 result.

let scratch: string;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'batch69-stop-when-'));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
});

/** A fresh directory for one `stream` run's markers. */
function markerDir(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A `run` line starting the fake CLI under this node, quoted so a path with spaces survives. */
function fakeRun(...args: string[]): string {
  return [process.execPath, FAKE_CLI, ...args].map((arg) => `"${arg}"`).join(' ');
}

function suiteOf(run: string, cases: string, defaults = ''): EvalSuite {
  return parseEvalSuite(
    `
target:
  type: command
  run: ${JSON.stringify(run)}
  transcript: claude-stream-json
${defaults ? `defaults:\n${defaults}\n` : ''}cases:
${cases}
`,
    join(scratch, 'suite.yaml')
  );
}

function targetOf(suite: EvalSuite): CommandTarget {
  if (suite.target.type !== 'command') throw new Error('not a command suite');
  return suite.target;
}

async function run(suite: EvalSuite, options: Parameters<typeof buildCommandRunCell>[3] = {}) {
  const runCell = buildCommandRunCell(targetOf(suite), suite, decodeClaudeStreamJson, {
    cwd: scratch,
    ...options,
  });
  const started = Date.now();
  const summary = await runEvalSuite(suite, { runCell });
  return {
    summary,
    elapsedMs: Date.now() - started,
    byId: Object.fromEntries(summary.cases.map((c) => [c.id, c])),
  };
}

/** Whether `pid` is gone, giving the OS a moment to reap it. */
async function processGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      return true;
    }
  }
  return false;
}

/** Kill the process whose pid is in `pidFile`, if the file exists and the process is alive. */
function killQuietly(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** A transcript without its final `result` line, so the `stream` fake hangs where a real agent
 * would still be working: only a stop or the timeout ends it. */
function unfinished(transcript: string, name: string): string {
  const file = join(scratch, `unfinished-${name}.jsonl`);
  const lines = transcript.trimEnd().split('\n');
  writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`);
  return file;
}
const unfinishedCapture = () => unfinished(CAPTURE, 'capture');
const unfinishedInterleaved = () => unfinished(INTERLEAVED, 'interleaved');

describe('stop_when — a run ended at a chosen call, through a real child', () => {
  it('waits for a parallel sibling printed after the first result, then grades the transcript so far', async () => {
    const dir = markerDir('parallel');
    const suite = suiteOf(
      fakeRun('stream', unfinishedInterleaved(), dir),
      `
  - id: reads-first
    prompt: p
    timeout_ms: 20000
    must_call: [Read]
    must_not_call: [Bash]
    stop_when: [{ tool: Read }]
`
    );
    const { summary, byId, elapsedMs } = await run(suite);
    const result = byId['reads-first'];

    expect(result).toMatchObject({
      verdict: 'PASS',
      sutOk: true,
      outcome: 'stopped',
      stoppedOn: 'Read',
    });
    // Both Reads and BOTH their results: the stop waited for the sibling of the matching call,
    // which the agent printed only after the first call's result.
    expect(result.toolCalls?.map((call) => call.name)).toEqual(['Read', 'Read']);
    expect(result.toolResults?.map((r) => r.name)).toEqual(['Read', 'Read']);
    // A stopped run printed no `result` line, so it has no cost and no token counts.
    expect('costUsd' in result).toBe(false);
    expect(result.tokensInput).toBeUndefined();
    expect(result.tokensOutput).toBeUndefined();
    expect(classifyEvalExit(summary)).toBe(0);

    // The process was still running after each call was printed (it waited, then wrote these
    // markers before printing each result), so the stop fired on neither call nor the first result.
    expect(existsSync(join(dir, 'alive-before-line-3'))).toBe(true);
    expect(existsSync(join(dir, 'alive-before-line-5'))).toBe(true);
    // ...and it was ended well before its end and its timeout.
    expect(existsSync(join(dir, 'finished'))).toBe(false);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(await processGone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
  }, 30_000);

  it('stops on the first call matching a path entry, read from the live uncapped arguments', async () => {
    const dir = markerDir('path');
    const suite = suiteOf(
      fakeRun('stream', unfinishedCapture(), dir),
      `
  - id: lists
    prompt: p
    timeout_ms: 20000
    must_call: [Bash]
    stop_when:
      - { tool: Write }
      - { tool: Bash, path: command, equals: ls }
`
    );
    // Arguments are not recorded, and the capture cap is 4 bytes: a matcher reading the recorded
    // copy could never see `command` and would silently never fire.
    const { byId } = await run(suite, { captureMaxBytes: 4, recordToolCallArgs: false });
    expect(byId.lists).toMatchObject({ verdict: 'PASS', outcome: 'stopped', stoppedOn: 'Bash' });
    expect(byId.lists.toolCalls?.map((call) => call.name)).toEqual(['Read', 'Read', 'Bash']);
    expect(byId.lists.toolResults).toHaveLength(3);
    expect(existsSync(join(dir, 'alive-before-line-7'))).toBe(true);
  }, 30_000);

  it('grades only the output up to the stop, even when the agent printed past it before the kill', async () => {
    // `replay` prints the whole transcript, `result` line and cost included, in one write and
    // exits 0 by itself: the stop must still cut the graded transcript before the next message.
    const suite = suiteOf(
      fakeRun('replay', INTERLEAVED_FILE),
      `
  - id: cut
    prompt: p
    must_call: [Read]
    stop_when: [{ tool: Read }]
`
    );
    const { byId } = await run(suite);
    expect(byId.cut).toMatchObject({ verdict: 'PASS', outcome: 'stopped', stoppedOn: 'Read' });
    expect(byId.cut.toolCalls?.map((call) => call.name)).toEqual(['Read', 'Read']);
    expect('costUsd' in byId.cut).toBe(false);
    // No assistant text came before the stop.
    expect(byId.cut.answer).toBe('');
  }, 30_000);

  it('grades the workspace of a stopped run as it was left', async () => {
    const suite = suiteOf(
      fakeRun('stream', unfinishedInterleaved(), '.'),
      `
  - id: in-workspace
    prompt: p
    timeout_ms: 20000
    workspace: {}
    must_call: [Read]
    stop_when: [{ tool: Read }]
    must_not_exist: [finished]
`
    );
    const { byId } = await run(suite);
    expect(byId['in-workspace']).toMatchObject({ verdict: 'PASS', outcome: 'stopped' });
    expect(byId['in-workspace'].reasons).toEqual([]);
  }, 30_000);
});

describe('stop_when — the stop force-kills', () => {
  it('ends an agent that ignores SIGTERM at once, before it can do more work', async () => {
    // An agent that ignores SIGTERM stands in for Windows, where `taskkill` without `/F` cannot end
    // a console process. Under a SIGTERM grace this fake would live on and write `finished` a second
    // after the safe point; the stop must leave it no time to.
    const dir = markerDir('force-kill');
    const result = await runCommandProcess({
      argv: [process.execPath, FAKE_CLI, 'stream', unfinishedInterleaved(), dir, 'ignore-term'],
      prompt: '',
      promptDelivery: 'none',
      timeoutMs: 20_000,
      cwd: scratch,
      env: process.env,
      stopObserver: createStopObserver([{ tool: 'Read' }], {
        readLine: readClaudeStreamJsonLine,
      }),
    });
    expect(result.stop?.tool).toBe('Read');
    expect(await processGone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
    // Give a survivor the time it would need, then check it did nothing more.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(existsSync(join(dir, 'finished'))).toBe(false);
  }, 30_000);
});

describe('stop_when — the stop and the timeout', () => {
  it('a stop owns the run: a timeout falling while the stopped run is still settling is not reported', async () => {
    // The stop force-kills the agent, but a grandchild in its own process group holds the output
    // pipes open, so the run settles only SETTLE_AFTER_KILL_MS (1 s) after the kill. The fake holds
    // its last line, the safe point, until `go`, written 600 ms before the 4 s timeout: the stop
    // fires then, and the timeout falls inside the settling second. It must neither fire nor mark
    // the run timed out.
    const dir = markerDir('stop-owns');
    const timeoutMs = 4_000;
    const started = Date.now();
    const go = setTimeout(() => writeFileSync(join(dir, 'go'), ''), timeoutMs - 600);
    try {
      const result = await runCommandProcess({
        argv: [
          process.execPath,
          FAKE_CLI,
          'stream',
          unfinishedInterleaved(),
          dir,
          'hold-pipes,gated',
        ],
        prompt: '',
        promptDelivery: 'none',
        timeoutMs,
        cwd: scratch,
        env: process.env,
        stopObserver: createStopObserver([{ tool: 'Read' }], {
          readLine: readClaudeStreamJsonLine,
        }),
      });
      expect(result.stop?.tool).toBe('Read');
      expect(result.timedOut).toBe(false);
      // The race really happened: the run settled after the timeout's moment. Not on Windows,
      // where `taskkill /T /F` also ends the grandchild, so the pipes close at once and the run
      // settles before the timeout could fall; there the spec shows only that the stop is reported.
      if (process.platform !== 'win32') {
        expect(Date.now() - started).toBeGreaterThanOrEqual(timeoutMs);
      }
      expect(await processGone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
    } finally {
      clearTimeout(go);
      killQuietly(join(dir, 'grandchild'));
    }
  }, 30_000);

  it('a timeout owns the run: a safe point printed after it fired is not a stop, and the run is a harness error', async () => {
    // The agent ignores SIGTERM, so it lives through the timeout's 3 s grace. It holds back its
    // last line, the safe point after the matching Read, until `go`, written 300 ms after the
    // 2.5 s timeout fell, and prints it inside the grace. The observer must not be fed any more:
    // a stop recorded now would grade a run that blew its timeout.
    const dir = markerDir('timeout-owns');
    const suite = suiteOf(
      fakeRun('stream', unfinishedInterleaved(), dir, 'ignore-term,gated'),
      `
  - id: late
    prompt: p
    timeout_ms: 2500
    must_call: [Read]
    stop_when: [{ tool: Read }]
`
    );
    const go = setTimeout(() => writeFileSync(join(dir, 'go'), ''), 2_800);
    try {
      const { summary, byId } = await run(suite);
      expect(byId.late.sutOk).toBe(false);
      expect(byId.late.reasons[0]).toMatch(/2500ms timeout and its process tree was killed/);
      expect('outcome' in byId.late).toBe(false);
      expect('stoppedOn' in byId.late).toBe(false);
      expect(classifyEvalExit(summary)).toBe(2);
      // The safe point really was printed while the run was alive, so the observer could have
      // fired on it.
      expect(existsSync(join(dir, 'printed-all'))).toBe(true);
      expect(await processGone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
    } finally {
      clearTimeout(go);
    }
  }, 30_000);
});

describe('stop_when — a run that never matches', () => {
  const NEVER = `
  - id: finishes
    prompt: p
    must_call: [Read]
    stop_when: [{ tool: Write }]
  - id: required
    prompt: p
    must_call: [Read]
    stop_when: [{ tool: Edit }, { tool: Write, path: file_path, matches: "\\\\.md$", required: true }]
`;

  it('is graded as a finished run, and FAILs the case when an entry is required (exit 1)', async () => {
    const { summary, byId } = await run(suiteOf(fakeRun('replay', CAPTURE_FILE), NEVER));

    expect(byId.finishes).toMatchObject({ verdict: 'PASS', sutOk: true });
    expect('outcome' in byId.finishes).toBe(false);
    expect('stoppedOn' in byId.finishes).toBe(false);
    // It finished, so it has its cost, unlike a stopped run.
    expect(byId.finishes.costUsd).toBeCloseTo(0.2107308);

    expect(byId.required).toMatchObject({ verdict: 'FAIL', sutOk: true });
    expect(byId.required.reasons).toEqual([
      'stop_when (tool "Write", path "file_path", required): the run ended without a matching ' +
        'call, so it was never stopped',
    ]);
    // The agent never made the call: that is its result, not the harness's.
    expect(classifyEvalExit(summary)).toBe(1);
  }, 30_000);

  it('is still killed and reported by the timeout when it never ends', async () => {
    const dir = markerDir('timeout');
    const suite = suiteOf(
      fakeRun('stream', unfinishedCapture(), dir),
      `
  - id: hangs
    prompt: p
    timeout_ms: 4000
    must_call: [Read]
    stop_when: [{ tool: Write, required: true }]
`
    );
    const { summary, byId } = await run(suite);
    expect(byId.hangs.sutOk).toBe(false);
    expect(byId.hangs.reasons[0]).toMatch(/4000ms timeout and its process tree was killed/);
    expect('outcome' in byId.hangs).toBe(false);
    expect(classifyEvalExit(summary)).toBe(2);
    // It printed all of its output first (about a second in, three seconds before the timeout),
    // so nothing stopped it but the timeout.
    expect(existsSync(join(dir, 'printed-all'))).toBe(true);
    expect(await processGone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
  }, 30_000);
});

describe('stop_when — the stop is visible in every output', () => {
  /** A spawn seam standing in for a run the observer stopped on `Edit`. */
  function stoppedSeam() {
    const prefix = `${CAPTURE.trimEnd().split('\n').slice(0, 5).join('\n')}\n`;
    return async (request: CommandSpawnRequest): Promise<CommandRunResult> => ({
      stdout: request.prompt === 'finished' ? CAPTURE : prefix,
      stderr: '',
      exitCode: request.prompt === 'finished' ? 0 : null,
      timedOut: false,
      ...(request.prompt === 'finished' ? {} : { stop: { tool: 'Edit', stdout: prefix } }),
    });
  }

  it('in the case JSON, results.json, each run of a repeat and the text report', async () => {
    const suite = suiteOf(
      'fake-agent',
      `
  - id: stopped
    prompt: stopped
    must_call: [Read]
  - id: finished
    prompt: finished
    must_call: [Read]
  - id: repeated
    prompt: stopped
    must_call: [Read]
    repeat: 2
  - id: misroutes
    prompt: stopped
    must_call: [Skill]
`,
      '  stop_when: [{ tool: Edit }]'
    );
    const { summary } = await run(suite, { spawnCommand: stoppedSeam() });
    const outputDir = join(scratch, 'visible');
    writeEvalOutput(outputDir, summary);

    const caseJson = JSON.parse(readFileSync(join(outputDir, 'stopped.json'), 'utf8'));
    expect(caseJson).toMatchObject({ outcome: 'stopped', stoppedOn: 'Edit' });
    const results = JSON.parse(readFileSync(join(outputDir, 'results.json'), 'utf8'));
    const byId = Object.fromEntries(
      results.cases.map((c: EvalCaseResult) => [c.id, c] as const)
    ) as Record<string, EvalCaseResult>;
    expect(byId.stopped).toMatchObject({ outcome: 'stopped', stoppedOn: 'Edit' });
    expect('stoppedOn' in byId.finished).toBe(false);
    expect(byId.repeated.runs?.map((r) => r.stoppedOn)).toEqual(['Edit', 'Edit']);

    const reporter = createTextReporter();
    const ctx = { suitePath: 'suite.yaml', outputDir: 'out' };
    for (const result of summary.cases) await reporter.onCellResult?.(result, ctx);
    const printed = consoleUtilsMock.display.mock.calls.map((call) => String(call[0]));
    expect(printed).toContain('PASS  stopped (stopped on Edit)');
    expect(printed).toContain('PASS  finished');
    expect(printed).toContain('      runs 1: PASS (stopped on Edit) · 2: PASS (stopped on Edit)');
    const warned = consoleUtilsMock.displayWarning.mock.calls.map((call) => String(call[0]));
    expect(warned).toContain('FAIL  misroutes (stopped on Edit)');
  });
});
