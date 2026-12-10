import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from './fixtures/harness.mjs';
import type { Terminal } from './fixtures/harness.mjs';
import { settleSessionsAfterEach } from './fixtures/tmpHome.mjs';
import { expectPromptTypedInto, typeAtPrompt } from './fixtures/readlinePrompt.mjs';

// [[GS2-20]] The fixture-agent sessions here return before the checkpointer opens, so they hold no
// database — but they are still killed without a wait, and the suites below remove their throwaway
// directories with a bare rmSync that would take the worker down with it if one ever failed.
// Settling the session first removes the race rather than relying on it being lost harmlessly.
settleSessionsAfterEach(test);

// The runner runs the suite with this folder as process.cwd(); the cli lives one level up.
const e2eDir = process.cwd();
const cli = path.resolve(e2eDir, '..', 'cli.js');
const fixture = (name: string): string => path.resolve(e2eDir, 'fixtures', name);

/**
 * Build the child env. Program mode does NOT merge process.env, so we spread it in full.
 * Crucially we *delete* `CI` rather than blanking it: Ink's CI detection keys off the
 * presence of the `CI` key (not its value), so `CI=""` would force Ink's non-interactive
 * renderer and the frame would never paint. `--tui` then forces the TUI past any other gate.
 */
const envFor = (fixtureName: string): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CI;
  delete env.GTH_NO_TUI;
  env.TERM = 'xterm-256color';
  env.GTH_TUI_E2E_FIXTURE = fixture(fixtureName);
  return env;
};

/**
 * Windows has no POSIX signals: `process.kill` there terminates the target outright, so nothing
 * the process would have done on its way out can be observed. The cases gated on this measure the
 * platform's signal delivery rather than our code when run there — the Ctrl+C case below covers
 * the same restore on every platform. Same gating shape, and the same reason, as
 * `mouse.tui.test.ts`.
 */
const SIGNALS_REACH_THE_PROGRAM = os.platform() !== 'win32';

/**
 * Windows ConPTY parses and re-encodes input escape sequences rather than passing raw bytes to the
 * application, so a test cannot hand it half a sequence and have the other half arrive: the
 * incomplete first write is swallowed and the remainder is delivered as literal text. A case that
 * writes a split key measures the platform there rather than our code. Same gating shape, and the
 * same reason, as `mouse.tui.test.ts` — and the behaviour is not untested on Windows, because the
 * chunk-boundary cases are asserted deterministically in `spec/tui/mouseStdin.spec.ts`, which runs
 * on both Windows cells of the unit matrix.
 */
const PTY_PASSES_RAW_BYTES = os.platform() !== 'win32';

/**
 * The pid of the program the harness spawned in the pty.
 *
 * The harness spawns the program directly (no shell in between), so this is the `gth` process
 * itself and a signal sent to it is the signal a user's Ctrl+C or `kill` would deliver. It is sent
 * with `process.kill`, not through the terminal engine, whose `signal('TERM')` delivers SIGHUP and
 * then kills (measured on OPS-11's probe). This throws rather than degrading quietly if the pid is
 * missing — a silently-undeliverable signal would leave the tests below passing while proving
 * nothing.
 */
const programPid = (terminal: Terminal): number => {
  const pid = terminal.pid;
  if (typeof pid !== 'number') {
    throw new Error('the harness exposes no program pid; the signal tests cannot send one');
  }
  return pid;
};

async function waitForExit(
  terminal: Terminal,
  timeoutMs = 15_000
): Promise<{ exitCode: number; signal?: number } | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exit = await terminal.readExit();
    if (exit != null) return exit;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

/**
 * The terminal's own rows, with `serialize()`'s framing box stripped.
 *
 * `serialize().view` wraps the viewport in a box, so row 0 and the last row are border art and each
 * real row arrives as `│<cells>│`. Index 0 of what this returns is screen row 0.
 */
const screenRows = async (terminal: Terminal): Promise<string[]> =>
  (await terminal.serialize()).view
    .split('\n')
    .slice(1, -1)
    .map((line) => line.replace(/^│/, '').replace(/│$/, ''));

/**
 * Wait for the repaint that follows a resize, then return the screen.
 *
 * A resize is asynchronous end to end — SIGWINCH, Ink's relayout, React's re-render — so reading
 * the buffer straight after `terminal.resize()` reads the pre-resize frame. Polling on the row
 * count alone would NOT do: `serialize()` reports the terminal's height whatever the app painted,
 * so a frame left at its old height would satisfy it while sitting several rows short of the floor.
 * The condition polled for is therefore the dock actually reaching the last row — and when it never
 * does, this throws instead of letting the assertions below run against a half-resized screen.
 */
async function screenAfterResize(terminal: Terminal, rows: number): Promise<string[]> {
  const deadline = Date.now() + 15_000;
  let current: string[] = [];
  while (Date.now() < deadline) {
    current = await screenRows(terminal);
    if (current.length === rows && /^─+$/.test((current[rows - 1] ?? '').trim())) return current;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `the dock never reached row ${rows - 1} of a ${rows}-row terminal ` +
      `(frame was ${current.length} rows, last row ${JSON.stringify(current[current.length - 1])})`
  );
}

test.describe('gth chat TUI — greeting fixture', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('greeting.json'),
    columns: 100,
    rows: 30,
  });

  // (1) launch -> a real Ink frame paints (banner, prompt, status bar all visible).
  test('launches and paints the ready frame', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).toBeVisible();
    await expect(terminal.getByText('>')).toBeVisible();
  });

  // (1b) TUI-C33 -> the ASCII-art launch banner paints above the ready message on arrival, and
  // clears once the first exchange is underway (it is an intro, not a permanent fixture). The
  // glyphs are asserted from a real terminal because that is the only place the art's rendering
  // (and its ANSI/width handling) is actually exercised.
  test('paints the ASCII-art launch banner and drops it after the first turn', async ({
    terminal,
  }) => {
    // The face's bottom row (a bare `██████` matches two of its rows, which trips strict mode)
    // and the GAUNT SLOTH wordmark.
    await expect(terminal.getByText('▀██████████▀')).toBeVisible();
    await expect(terminal.getByText('┗┛┗┻┗┻┛┗┗')).toBeVisible();
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    // TUI-C36 — the padding, read off the painted cells: a blank row above and below the block,
    // and one column of left margin on the art. A real terminal is the only place this is
    // observable end-to-end (the Ink component can render a padding row that measures zero-high).
    // `serialize()` frames the viewport in a box, so each row arrives as `│<cells>│`.
    const lines = (await terminal.serialize()).view
      .split('\n')
      .map((line) => line.replace(/^│/, '').replace(/│$/, ''));
    const top = lines.findIndex((line) => line.includes('▄█▀▀▀▀▀▀▀▀█▄'));
    const bottom = lines.findIndex((line) => line.includes('▀██████████▀'));
    expect(top).toBeGreaterThan(0);
    expect(lines[top - 1].trim()).toBe('');
    expect(lines[bottom + 1].trim()).toBe('');
    // Three leading columns: the one-column margin plus the art's own two.
    expect(lines[top].startsWith('   ▄█')).toBe(true);
    expect(lines[bottom].startsWith('   ▀█')).toBe(true);

    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
    await expect(terminal.getByText('┗┛┗┻┗┻┛┗┗')).not.toBeVisible();
  });

  // TUI-C63 — the hint row is the only thing on screen that says the conversation scrolls, and this
  // surface took the terminal's own scrollback away. It is composed in the TUI from the shared
  // `exitMessage` plus a fragment this surface owns, so the readline session never inherits keys it
  // does not have; here it is asserted as the one sentence the user actually reads.
  test('the hint row advertises scrolling, and survives a /help taller than the region', async ({
    terminal,
  }) => {
    const hintRow = "Type 'exit' to leave chat · /help for commands · PgUp/PgDn to scroll history";
    await expect(terminal.getByText(hintRow)).toBeVisible();

    terminal.write('/help');
    await expect(terminal.getByText('> /help')).toBeVisible();
    terminal.submit();

    // At 30 rows the notice is taller than the conversation region, so its tail is what shows —
    // and the pinned dock (status bar, prompt, hint row) must still be there under it. A notice
    // that pushed the dock off screen would take the scroll advice with it.
    await expect(
      terminal.getByText('Ctrl+C, with nothing typed and no turn running')
    ).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).toBeVisible();
    await expect(terminal.getByText(hintRow)).toBeVisible();
  });

  // (2) type a prompt -> the tool-call line and streamed assistant text appear.
  test('streams a tool call and assistant text after a prompt', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    // Type, confirm the echo, then send Enter separately — Ink coalesces a "text\r"
    // single write into one input event, so the return must be its own keystroke.
    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('read_file')).toBeVisible();
    await expect(terminal.getByText('fixture agent')).toBeVisible();
    // After the turn the prompt returns to the ready state, with the turn counter bumped.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
  });

  // TUI-C48 — Ctrl+T at a real terminal, with a half-written message in the prompt.
  //
  // Both halves of this only exist end to end. How a chord is decoded at all is a terminal-level
  // fact — ConPTY reports keys differently from a POSIX pty, and a unit spec drives a fake stdin
  // with exactly the bytes it wrote, so it cannot observe that difference. This is therefore the
  // only place the "a control chord never reaches the buffer" guarantee is checked on Windows.
  //
  // The toggle is exercised IDLE, which is the state it was refused in until this node: it is now
  // bound in every state, because paging back over the conversation to read an earlier turn's
  // arguments and results is exactly when nothing is running.
  //
  // The message is then carried on ACROSS the chord, a character at a time, waiting for each to be
  // drawn before writing the next — which is what a person actually does, and what makes this
  // discriminate. A chord that reached the buffer shows up as a stray letter; a chord that disturbed
  // the caret shows up in where those four characters land. A burst written as one event would test
  // neither, because the pty delivers it as a single input event that lands in one step.
  test('Ctrl+T toggles tool detail while idle, and the message survives it', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('draft');
    await expect(terminal.getByText('> draft')).toBeVisible();

    terminal.write('\x14'); // Ctrl+T
    await expect(terminal.getByText('Tool details: on')).toBeVisible();
    // The letter did not join the message being written. `draftt` is what an unguarded text input
    // produces, so it is the assertion that states the difference.
    await expect(terminal.getByText('> draftt')).not.toBeVisible();
    await expect(terminal.getByText('> draft')).toBeVisible();

    // Keep writing with the panel open — the flow the expanded detail invites.
    const rest = 'more';
    for (let i = 0; i < rest.length; i++) {
      terminal.write(rest[i]);
      await expect(terminal.getByText(`> draft${rest.slice(0, i + 1)}`)).toBeVisible();
    }

    // The same key folds it back, so this is a toggle rather than a one-way reveal.
    terminal.write('\x14');
    await expect(terminal.getByText('Tool details: off')).toBeVisible();
    // The SECOND chord's letter needs saying separately: these matchers are substring searches, so
    // `draftmore` is satisfied by `draftmoret` and would prove only the first chord.
    await expect(terminal.getByText('> draftmoret')).not.toBeVisible();

    // …and what is sent is what was written. A caret left stale by the chord sends `draftorem`.
    terminal.submit();
    await expect(terminal.getByText('You › draftmore')).toBeVisible();
    await expect(terminal.getByText('You › draftmoret')).not.toBeVisible();
  });

  // Ink repaints on SIGWINCH and the frame stays addressable after a reflow, and streaming still
  // works at the new size. TUI-C48 added the half that matters now: the dock has to end up on the
  // NEW bottom row. Ink recalculates its layout on a resize but does not re-render React, so a
  // height captured once at mount survives the reflow and leaves the dock floating N rows above
  // the floor — visible to a user, invisible to any assertion that only checks text.
  test('reflows on terminal resize and keeps the dock on the NEW bottom row', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    expect(await screenRows(terminal)).toHaveLength(30);

    terminal.resize(60, 20);
    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).toBeVisible();
    // The closing rule reaching row 19 is what `screenAfterResize` polls for and throws on, so it
    // is already proven here and re-asserting it would only add an assertion that cannot fail.
    // What is left to check is where the rest of the dock landed relative to it.
    const shrunk = await screenAfterResize(terminal, 20);
    expect(shrunk[16]).toContain('>');
    expect(shrunk[14]).toContain('chat  ·  turns: 0  ·  ready');

    // Growing back must move the dock down again, not leave it stranded mid-screen.
    terminal.resize(100, 34);
    const grown = await screenAfterResize(terminal, 34);
    expect(grown[28]).toContain('chat  ·  turns: 0  ·  ready');

    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('fixture agent')).toBeVisible();
    // …and streaming at the new size still lands at the bottom of the conversation, not somewhere
    // above it: the region stays stuck to its own floor, just under the dock's leading blank row.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
    const streamed = await screenRows(terminal);
    expect(streamed[33].trim()).toMatch(/^─+$/);
    expect(streamed[26].trim()).toBe('');
    expect(streamed[25]).toContain('Hello from the fixture agent.');
  });

  // TUI-C48 — the node's central claim, asserted at the only level that can prove it. Ink renders
  // inline by default, so "the dock is at the bottom" is a property of the TERMINAL, not of the
  // component tree: only a real pty of a known size can say which row anything landed on.
  test('pins the dock to the terminal floor, with the conversation growing up from it', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    const rows = await screenRows(terminal);
    // The frame fills the 30-row terminal this describe configures.
    expect(rows).toHaveLength(30);
    // The dock's closing rule is the LAST row of the screen, and the seven dock rows above it are
    // in their fixed order — including the TUI-C90 rows of air either side of the prompt and the
    // TUI-C91 row the dock opens on, which this is the only gate that can prove really paint (an
    // empty <Text> would mount and draw nothing).
    // Inline rendering put every one of these directly under the banner, around row 8 of 30, with
    // 20 blank rows below — which is the bug this node exists to fix.
    expect(rows[29].trim()).toMatch(/^─+$/);
    expect(rows[28]).toContain("Type 'exit'");
    expect(rows[27].trim()).toBe('');
    expect(rows[26]).toContain('>');
    expect(rows[25].trim()).toBe('');
    expect(rows[24]).toContain('chat  ·  turns: 0  ·  ready');
    expect(rows[23].trim()).toMatch(/^─+$/);
    expect(rows[22].trim()).toBe('');
    // Above the dock the conversation region is padded at the TOP: the intro sits on the region's
    // own floor, under the dock's leading blank row, and the empty screen is above it.
    expect(rows[21]).toContain('ready to chat');
    expect(rows[0].trim()).toBe('');

    // One exchange later the newest output is still the row immediately above the dock.
    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    const after = await screenRows(terminal);
    expect(after).toHaveLength(30);
    expect(after[29].trim()).toMatch(/^─+$/);
    expect(after[24]).toContain('chat  ·  turns: 1  ·  ready');
    expect(after[22].trim()).toBe('');
    expect(after[21]).toContain('Hello from the fixture agent.');
    expect(after[0].trim()).toBe('');
  });

  /**
   * TUI-C91 — the two rule boundaries open on air, proven at the terminal.
   *
   * Both rows are sized `<Box>`es because an empty `<Text>` measures zero-high in Yoga: it mounts,
   * it satisfies every component-level assertion, and it never reaches the screen. Only a real pty
   * tells the two apart, which is why this claim lives here and not in a render test.
   *
   * The two boundaries are the ones Mari marked: the rule that opens the pinned dock, and the
   * turn-separating rule above a `You ›` item that is not the first. Each is asserted as the trio
   * it now paints — blank, rule, content — rather than as a bare "a blank row exists somewhere",
   * which a stray padding row anywhere on screen would satisfy.
   */
  test('TUI-C91 — the dock and a user turn each open on a blank row above their rule', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    // Two exchanges, because the FIRST user item deliberately gets neither a rule nor a blank —
    // the transcript must not open on air. It is the second one that carries the boundary.
    terminal.write('first');
    await expect(terminal.getByText('> first')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
    terminal.write('second');
    await expect(terminal.getByText('> second')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 2  ·  ready')).toBeVisible();

    const rows = await screenRows(terminal);
    const rowOf = (needle: string): number => {
      const at = rows.findIndex((row) => row.includes(needle));
      if (at === -1) {
        throw new Error(`"${needle}" is not on screen; frame was:\n${rows.join('\n')}`);
      }
      return at;
    };

    // The dock: its opening rule is the one directly above the status bar, and the row above it is
    // empty. Located from the status bar rather than by a row number so this case keeps making its
    // own claim if the dock changes height again.
    const dockRule = rowOf('chat  ·  turns: 2  ·  ready') - 1;
    expect(rows[dockRule].trim()).toMatch(/^─+$/);
    expect(rows[dockRule - 1].trim()).toBe('');
    // …and the row above THAT is conversation, so the blank really is one row and the dock has not
    // simply floated off the top of the conversation.
    expect(rows[dockRule - 2].trim()).not.toBe('');

    // The second user turn: blank, then the rule, then the `You ›` line.
    const secondAsk = rowOf('You › second');
    expect(rows[secondAsk - 1].trim()).toMatch(/^─+$/);
    expect(rows[secondAsk - 2].trim()).toBe('');
    expect(rows[secondAsk - 3]).toContain('Hello from the fixture agent.');

    // The first user turn gets neither: the transcript opens on its own content, so everything
    // above it is the region's top padding — no rule, nothing drawn at all.
    const firstAsk = rowOf('You › first');
    expect(firstAsk).toBeLessThan(secondAsk);
    expect(rows.slice(0, firstAsk).every((row) => row.trim() === '')).toBe(true);
  });

  // TUI-C48 — the alternate screen is entered on launch and the terminal is handed back on exit.
  // Ink owns both halves; this is the assertion that we actually asked for it, taken from outside
  // the process. Without the alternate screen the dock would still be painted on the primary
  // buffer after exit and the text below would still be found.
  test('hands the terminal back on exit, leaving none of the dock behind', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('exit');
    await expect(terminal.getByText('> exit')).toBeVisible();
    terminal.submit();
    const result = await waitForExit(terminal);
    expect(result?.exitCode).toBe(0);

    // The alternate buffer is discarded with everything that was drawn on it.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).not.toBeVisible();
    await expect(terminal.getByText('Hello from the fixture agent.')).not.toBeVisible();
    await expect(terminal.getByText("Type 'exit'")).not.toBeVisible();
  });

  // TUI-C48 — the exit paths the user does not type.
  //
  // The restore is entirely Ink's, so the risk this guards is not that Ink stops working: it is
  // that OUR code grows an exit path of its own that runs first. A `process.on('SIGINT')` handler
  // anywhere in the session that called `process.exit()` ahead of Ink's own hook would leave the
  // user staring at their shell prompt inside the alternate buffer, with the conversation gone and
  // the screen they started from never coming back. Nothing else in the suite would notice.
  //
  // The assertions are deliberately the same three as the `exit`-command test above, because that
  // shape is known to discriminate: with the alternate screen off, the dock is still painted on the
  // primary buffer after the process is gone and each of them fails.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    test.when(
      SIGNALS_REACH_THE_PROGRAM,
      `hands the terminal back when the session is killed by ${signal}`,
      async ({ terminal }) => {
        await expect(terminal.getByText('ready to chat')).toBeVisible();
        terminal.write('hello');
        await expect(terminal.getByText('> hello')).toBeVisible();
        terminal.submit();
        await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

        process.kill(programPid(terminal), signal);
        expect(await waitForExit(terminal)).not.toBeNull();

        await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).not.toBeVisible();
        await expect(terminal.getByText('Hello from the fixture agent.')).not.toBeVisible();
        await expect(terminal.getByText("Type 'exit'")).not.toBeVisible();
      }
    );
  }

  // Ctrl+C is not a signal here — the terminal is in raw mode, so the byte reaches the app, and
  // TUI-C79 has <App> answer it rather than Ink: with nothing typed and no turn running this is the
  // ladder's bottom rung, an ordinary `quit()`. It is how most sessions actually end, and it runs on
  // every platform including the one where the signal cases above cannot. The exit code is asserted
  // because that rung now runs the session's own teardown on the way out, which Ink's unmount did
  // not: a teardown that threw would leave by a different door and say so here.
  test('hands the terminal back on Ctrl+C', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('\x03');
    const result = await waitForExit(terminal);
    expect(result).not.toBeNull();
    expect(result?.exitCode).toBe(0);

    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).not.toBeVisible();
    await expect(terminal.getByText('Hello from the fixture agent.')).not.toBeVisible();
    await expect(terminal.getByText("Type 'exit'")).not.toBeVisible();
  });

  // (4) `exit` -> the app unmounts and the process terminates cleanly (raw mode restored).
  test('exits cleanly on the exit command', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('fixture agent')).toBeVisible();
    terminal.write('exit');
    await expect(terminal.getByText('> exit')).toBeVisible();
    terminal.submit();
    const result = await waitForExit(terminal);
    expect(result).not.toBeNull();
    expect(result?.exitCode).toBe(0);
  });
});

test.describe('gth chat TUI — markdown + collapsible tool calls (markdown fixture)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('markdown.json'),
    columns: 100,
    rows: 30,
  });

  // Assistant markdown is rendered as terminal formatting once the turn completes: the
  // heading text and list bullets appear (the bullet glyph proves markdown was applied),
  // and the tool call shows a collapsed summary line with inline params plus the TUI-C30
  // greyed result preview (the head of the result is now visible WITHOUT expanding).
  test('renders markdown and a collapsed tool-call summary with inline preview', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();

    // Tool-call summary line (collapsed): name + inline shortened params (TUI-C30).
    await expect(terminal.getByText('read_file(path=NOTES.md)')).toBeVisible();
    // Markdown list bullet renders (proves the markdown path ran, not raw "- ").
    await expect(terminal.getByText('first item')).toBeVisible();
    await expect(terminal.getByText('second item')).toBeVisible();
    await expect(terminal.getByText('Summary')).toBeVisible();
    // The turn completed and returned to ready.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
    // TUI-C30 (deliberate change from the original collapsed-hides-body assertion): the first
    // lines of the result now PREVIEW inline while collapsed. Beyond-cap hiding is asserted by
    // the tool-preview fixture below.
    await expect(terminal.getByText('secret-tool-result-body')).toBeVisible();
    // Fenced code survives the commit-time render: the body is on screen indented, the fence
    // markers are consumed, and the language tag is inlaid in the top rule. The unit spec owns
    // the "body carries no dim/grey SGR" half; this proves the fence path actually paints in a
    // real terminal, on every OS in the matrix.
    await expect(terminal.getByText('  const fenced = 1;')).toBeVisible();
    await expect(terminal.getByText('── js ─')).toBeVisible();
    await expect(terminal.getByText('```')).not.toBeVisible();
  });
});

test.describe('gth chat TUI — live tool output in the managed frame (tool-output fixture, TUI-C17)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('tool-output.json'),
    columns: 100,
    rows: 30,
  });

  // A custom/dev tool's streamed stdout arrives as `tool_output` events and renders INSIDE the
  // tool-call panel (folded into the view-model), not as raw out-of-order stdout above the
  // message. TUI-C30 (deliberate change): collapsed panels now PREVIEW the first output lines
  // inline as greyed text, while the "Executing" notice stays expanded-only chrome; after
  // /verbose (GS2-8 rename of /tools) the next turn additionally shows the routed notice in
  // the managed frame.
  test('folds streamed tool output into the tool panel instead of leaking raw stdout', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    // Turn 1 (collapsed default): summary with inline params + the live-output preview
    // (TUI-C30 — previously the body was hidden until expanded); the notice stays hidden.
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('run_shell_command(command=ls -la)')).toBeVisible();
    await expect(terminal.getByText('Listed the files.')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
    await expect(terminal.getByText('live-output-marker-line')).toBeVisible();
    await expect(terminal.getByText('Executing run_shell_command')).not.toBeVisible();

    // Expand tool detail (GS2-8: /verbose, formerly /tools), then run turn 2: the routed
    // notice + child stdout render in-panel.
    terminal.write('/verbose');
    await expect(terminal.getByText('> /verbose')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('Tool details: on')).toBeVisible();

    terminal.write('again');
    await expect(terminal.getByText('> again')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('Executing run_shell_command: ls -la')).toBeVisible();
    await expect(terminal.getByText('live-output-marker-line')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 2  ·  ready')).toBeVisible();
  });
});

test.describe('gth chat TUI — TUI-C30 tool preview + diff (tool-preview fixture)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('tool-preview.json'),
    columns: 100,
    rows: 40,
  });

  // The TUI-C30 acceptance surface, end-to-end in a real PTY: a collapsed call shows
  // `name(shortened-params)` + up to the canonical 10 greyed output lines with an overflow
  // marker (beyond-cap lines stay hidden), and an edit_file call renders as an add/remove diff
  // derived from its args instead of a raw args/output dump.
  test('shows inline params, the capped 10-line preview and an edit_file diff', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    // Turn 1: read_file with a 12-line result — preview head + overflow marker, cap enforced.
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('read_file(path=notes/example.txt)')).toBeVisible();
    await expect(terminal.getByText('preview-line-01')).toBeVisible();
    await expect(terminal.getByText('preview-line-10')).toBeVisible();
    await expect(terminal.getByText('(+2 more lines)')).toBeVisible();
    await expect(terminal.getByText('preview-line-12')).not.toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    // Turn 2: edit_file renders the change as a diff (removed then added), params inline
    // (the summary elides the edits payload with a trailing `, …`).
    terminal.write('next');
    await expect(terminal.getByText('> next')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('edit_file(path=src/answer.ts,')).toBeVisible();
    await expect(terminal.getByText('- const answer = 41;')).toBeVisible();
    await expect(terminal.getByText('+ const answer = 42;')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 2  ·  ready')).toBeVisible();
  });
});

test.describe('gth chat TUI — TUI-C52 a turn keeps its own order (interleaved fixture)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('interleaved.json'),
    columns: 100,
    rows: 40,
  });

  /**
   * A turn that genuinely ran text → tool → text → tool → text has to READ that way once it is
   * done. This is the one assertion `toBeVisible()` cannot make: the defect it guards had every
   * panel and every paragraph on screen, just in the wrong order — forty-three tool panels above
   * the sentence explaining them. So the claim is made against row INDICES of the painted screen,
   * compared relatively so it holds wherever on the screen the turn happens to land.
   */
  test('paints each explanation between the tool calls it sits between', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();

    // Wait for the whole turn: the last text run is the final thing the fixture streams.
    await expect(terminal.getByText('third-explanation-run')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    const rows = await screenRows(terminal);
    const rowOf = (needle: string): number => {
      const at = rows.findIndex((row) => row.includes(needle));
      if (at === -1) {
        throw new Error(`"${needle}" is not on screen; frame was:\n${rows.join('\n')}`);
      }
      return at;
    };

    const expected = [
      'first-explanation-run',
      'read_file(path=alpha.txt)',
      'second-explanation-run',
      'read_file(path=beta.txt)',
      'third-explanation-run',
    ];
    // Sorting the markers by the row they landed on turns "what order did the screen paint these
    // in" into a plain list comparison, so a regression reports itself as the order it painted —
    // both tool panels first, then all three explanations — rather than as a bare index mismatch.
    const painted = [...expected].sort((a, b) => rowOf(a) - rowOf(b));
    expect(painted).toEqual(expected);
  });

  /**
   * TUI-C90 — the same turn, read for its vertical rhythm rather than its order.
   *
   * This is the only gate that can make the claim. A blank row is a sized `<Box>` precisely
   * because an empty `<Text>` mounts, renders, satisfies every component-level assertion and then
   * measures zero-high in Yoga, so the row never reaches the terminal. Nothing short of a real pty
   * distinguishes the two.
   */
  test('opens every block of the turn on the row below an empty one', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('third-explanation-run')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    const rows = await screenRows(terminal);
    const rowOf = (needle: string): number => {
      const at = rows.findIndex((row) => row.includes(needle));
      if (at === -1) {
        throw new Error(`"${needle}" is not on screen; frame was:\n${rows.join('\n')}`);
      }
      return at;
    };

    // Every block after the first opens on the row below an empty one. Stated that way rather than
    // as a fixed gap because a block is not always one row tall — a tool panel carries a preview
    // of its result under the summary line — and a gap assertion would then be pinning the
    // fixture's output length rather than the separation this node is about.
    const markers = [
      'You ', // the committed user item — `You › go`
      'first-explanation-run',
      'read_file(path=alpha.txt)',
      'second-explanation-run',
      'read_file(path=beta.txt)',
      'third-explanation-run',
    ];
    for (let i = 1; i < markers.length; i++) {
      const at = rowOf(markers[i]);
      expect(rows[at - 1].trim()).toBe('');
      // …and the block above really is above it, so this cannot pass on a turn painted in some
      // other order that happens to have blank rows in it.
      expect(rowOf(markers[i - 1])).toBeLessThan(at - 1);
    }
  });
});

test.describe('gth chat TUI — TUI-C81 a turn keeps its THINKING in order (thinking fixture)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('thinking.json'),
    columns: 100,
    rows: 40,
  });

  /**
   * The sibling of the TUI-C52 case above, for the segment kind it did not cover. A model that
   * thinks, speaks, acts, then thinks again produces TWO thinking panels at two depths of the turn;
   * the defect this guards drew one, at the top, holding both thoughts concatenated — so the
   * reasoning that produced the tool call sat above the explanation that introduced it.
   *
   * Asserted on the collapsed panels rather than their bodies, because collapsed is the default a
   * user actually sees, and the panel COUNT is the half of the claim a body assertion cannot make:
   * one thought welded to another still renders its text, just in the wrong place and joined.
   */
  test('paints a thinking panel at each point the model stopped to think', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();

    await expect(terminal.getByText('second-explanation-run')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    const rows = await screenRows(terminal);
    const rowOf = (needle: string): number => {
      const at = rows.findIndex((row) => row.includes(needle));
      if (at === -1) {
        throw new Error(`"${needle}" is not on screen; frame was:\n${rows.join('\n')}`);
      }
      return at;
    };
    // Matched on the word, not the 💭 glyph: emoji cell width differs across terminals and ConPTY
    // re-encodes them, so the glyph is the one part of the row a PTY assertion cannot rely on.
    const thinkingRows = rows.flatMap((row, i) => (row.includes('Thinking') ? [i] : []));

    // Two thoughts, two panels. Pre-fix this was one panel, and that is the whole defect.
    expect(thinkingRows).toHaveLength(2);
    // The first sits above the explanation it produced; the second BELOW the tool call, between
    // the result and the sentence that reports it.
    expect(thinkingRows[0]).toBeLessThan(rowOf('first-explanation-run'));
    expect(rowOf('first-explanation-run')).toBeLessThan(rowOf('read_file(path=alpha.txt)'));
    expect(rowOf('read_file(path=alpha.txt)')).toBeLessThan(thinkingRows[1]);
    expect(thinkingRows[1]).toBeLessThan(rowOf('second-explanation-run'));
  });
});

test.describe('gth chat TUI — slow fixture (interrupt)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('slow.json'),
    columns: 100,
    rows: 30,
  });

  // (3) Esc mid-stream -> the run aborts and the interrupt is surfaced in the transcript.
  test('Esc interrupts an in-flight turn', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    // The status bar shows the running spinner + interrupt hint while streaming.
    await expect(terminal.getByText('Thinking')).toBeVisible();
    await expect(terminal.getByText('streaming')).toBeVisible();
    terminal.keyEscape();
    await expect(terminal.getByText('Interrupted')).toBeVisible();
    // ...and the app recovers to the ready prompt rather than crashing.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
  });

  /**
   * TUI-C79 — Ctrl+C's SECOND rung: with nothing typed, it stops the turn and the session lives.
   *
   * This is the rung most easily built as an exit by accident, and an exit is indistinguishable
   * from it by the transcript alone — a session that quit mid-turn also stops the turn. So liveness
   * is asserted three ways that an exit fails: the ready line repaints, the prompt takes input
   * afterwards, and the process has no exit result at all.
   */
  test('Ctrl+C interrupts an in-flight turn and leaves the session running', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('streaming')).toBeVisible();

    terminal.write('\x03'); // Ctrl+C, with the prompt empty
    await expect(terminal.getByText('Interrupted')).toBeVisible();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('still here');
    await expect(terminal.getByText('> still here')).toBeVisible();
    expect(await terminal.readExit()).toBeNull();
  });

  /**
   * TUI-C62 — the same key, arriving as the two halves of a meta-prefixed one.
   *
   * `Option+↑` is `ESC` then `ESC[A`, and on the terminal that ships with every Mac the two halves
   * usually arrive as separate reads. Read on its own, that leading `ESC` is the interrupt key and
   * the turn the user is watching cancels itself, with nothing on screen to explain why. This is the
   * terminal-level statement of the fix: real bytes, a real pty, a real streaming turn.
   */
  test.when(
    PTY_PASSES_RAW_BYTES,
    'a meta-prefixed key split across two writes does NOT interrupt a turn',
    async ({ terminal }) => {
      await expect(terminal.getByText('ready to chat')).toBeVisible();
      terminal.write('go');
      await expect(terminal.getByText('> go')).toBeVisible();
      terminal.submit();
      await expect(terminal.getByText('streaming')).toBeVisible();

      terminal.write('\x1b');
      terminal.write('\x1b[A');

      // The turn runs to completion instead of being cancelled, and the notice the abort path
      // writes never appears. Waiting on the ready line first makes the absence a statement about a
      // finished turn rather than about a screen that had not caught up yet.
      await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();
      await expect(terminal.getByText('Interrupted')).not.toBeVisible();
      // Neither half was typed into the prompt on its way through.
      expect((await terminal.serialize()).view).not.toContain('[A');
    }
  );
});

test.describe('gth chat TUI — debug pane `/` search (search fixture, TUI-C21)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('search.json'),
    columns: 100,
    rows: 30,
  });

  // `/` in a FOCUSED debug pane runs a less-style search over the tab's lines and jumps the
  // viewport to a match that was clipped below the 8-row fold — the real integration jump.
  test('searches the focused pane and scrolls the viewport to a match below the fold', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    // Turn completes (the subagent tree is captured for the panel).
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    // Open the debug panel and focus it (Tab). The panel opens on the Subagents tab.
    terminal.write('/debug');
    await expect(terminal.getByText('> /debug')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('Subagents')).toBeVisible();
    terminal.write('\t'); // Tab → focus the pane
    await expect(terminal.getByText('Tab: section')).toBeVisible();

    // "line-30" is below the 8-row viewport fold before searching.
    await expect(terminal.getByText('line-30')).not.toBeVisible();

    // Open search (`/`) then type "30": the sole match is the body line "line-30".
    terminal.write('/');
    await expect(terminal.getByText('type to search')).toBeVisible();
    terminal.write('3');
    terminal.write('0');

    // The viewport jumped to the match (query echo is only "30"), and the indicator reads 1/1.
    await expect(terminal.getByText('line-30')).toBeVisible();
    await expect(terminal.getByText('1/1')).toBeVisible();
  });

  /**
   * TUI-C66 — the key legend has to describe the mode the keyboard is actually in.
   *
   * While the query is being typed the search input owns every printable character: the handler
   * returns on Tab and the arrows, so `Tab`, `↑/↓` and `n`/`N` do nothing, and `m` — which the
   * navigation legend offers as "maximise" — is typed into the query instead, corrupting the search
   * of anyone who believed the row. Each key asserted absent below is asserted PRESENT in the
   * navigation state first and again after Enter: a `not.toBeVisible()` on a screen that has not
   * repainted passes for free, so without the pair this cell would stay green against the
   * unconditional legend it exists to rule out.
   */
  test('legend names only the keys that answer while the query is typed', async ({ terminal }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('/debug');
    await expect(terminal.getByText('> /debug')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('Subagents')).toBeVisible();
    terminal.write('\t'); // Tab → focus the pane

    // Focused, not searching: the navigation legend in full — the positive half of every negative.
    await expect(terminal.getByText('Tab: section')).toBeVisible();
    await expect(terminal.getByText('↑/↓: scroll')).toBeVisible();
    await expect(terminal.getByText('n/N: next/prev')).toBeVisible();
    await expect(terminal.getByText('m: maximise')).toBeVisible();

    terminal.write('/'); // the pane becomes an input, and what the keys mean changes with it
    // Wait on what the typing legend SAYS before reading what it no longer says, so the negatives
    // below are a statement about the new row rather than about a screen mid-repaint.
    await expect(terminal.getByText('Backspace: delete')).toBeVisible();
    await expect(terminal.getByText('Enter: confirm')).toBeVisible();
    await expect(terminal.getByText('Esc: cancel search')).toBeVisible();
    await expect(terminal.getByText('Tab: section')).not.toBeVisible();
    await expect(terminal.getByText('↑/↓: scroll')).not.toBeVisible();
    await expect(terminal.getByText('n/N: next/prev')).not.toBeVisible();
    await expect(terminal.getByText('m: maximise')).not.toBeVisible();

    // One row at the 100 columns this suite runs at: the whole legend, open bracket to close, on a
    // single serialized line. A row that outgrew the width would wrap its tail onto the next line
    // and this fails as a width problem rather than as a puzzling missing string.
    const typingRow = (await terminal.serialize()).view
      .split('\n')
      .find((l) => l.includes('Enter: confirm'));
    expect(typingRow).toBeDefined();
    expect(typingRow).toContain('[Enter: confirm · Backspace: delete · Esc: cancel search]');

    // Typing does not change the mode, so the row holds while the query grows and the search runs.
    terminal.write('3');
    terminal.write('0');
    await expect(terminal.getByText('1/1')).toBeVisible();
    await expect(terminal.getByText('Enter: confirm')).toBeVisible();

    // Enter leaves typing mode keeping the query, and the navigation legend returns with it — now
    // truthfully, because those keys answer again. This is also the row's widest state (`m:
    // maximise` with `Esc: clear search`, 98 of the 98 cells the border leaves), so the same
    // single-line read pins the width that TUI-C63 fixed.
    terminal.submit();
    await expect(terminal.getByText('Tab: section')).toBeVisible();
    await expect(terminal.getByText('n/N: next/prev')).toBeVisible();
    await expect(terminal.getByText('m: maximise')).toBeVisible();
    await expect(terminal.getByText('Enter: confirm')).not.toBeVisible();

    const navRow = (await terminal.serialize()).view
      .split('\n')
      .find((l) => l.includes('Tab: section'));
    expect(navRow).toBeDefined();
    expect(navRow).toContain('m: maximise · Esc: clear search]');
  });
});

// Hermetic home dir for the /debug-dump blocks (QA-6): writeDebugDump()'s ensureGlobalGslothDir()
// resolves its archive path via `resolve(homedir(), '.gsloth')`. Node's os.homedir() is
// PLATFORM-SPLIT about which env var it honours — `$HOME` on POSIX, `%USERPROFILE%` on Windows
// (libuv uv_os_homedir) — so redirecting the archive off the real developer/CI home requires
// overriding BOTH. Setting the one that doesn't apply is harmless on each platform. Overriding
// only HOME (the original QA-6 code) left os.homedir() pointing at the real profile on Windows,
// which was TUI-C28's Windows-only failure (printed-path + fs assertions read the wrong dir);
// it stayed masked until the GS2-47 title assertion below was corrected. Each describe gets its
// OWN tmp home so the two blocks can run in parallel and each assert exactly one archive.
const homeEnv = (tmpHome: string): Record<string, string | undefined> => ({
  HOME: tmpHome,
  USERPROFILE: tmpHome,
});

test.describe('gth chat TUI — /debug-dump default: redacted (GS2-46/GS2-47, greeting fixture)', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-home-'));

  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: { ...envFor('greeting.json'), ...homeEnv(tmpHome) },
    // Wide enough that "Archive: <tmpHome>/.gsloth/debug-dumps/<timestamp>" never line-wraps.
    // The archive path is one unbroken token (no spaces) and the harness's getByText joins buffer
    // rows with no separator, so a mid-token wrap would otherwise split the match across rows.
    columns: 240,
    rows: 30,
  });

  test.afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // GS2-47 flipped `/debug-dump` to REDACT by default. Exercises the real archive-write path (not
  // the fixture's "unavailable" fallback): run one turn so there's a non-empty transcript, then
  // /debug-dump, and assert both the softened redacted notice and the actual files written to disk.
  test('writes a redacted archive by default and prints its path + notice', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('/debug-dump');
    await expect(terminal.getByText('> /debug-dump')).toBeVisible();
    terminal.submit();

    // Notice title for the default (redacted) path (debugDumpNotice, slashCommands.ts).
    await expect(terminal.getByText('Debug dump written — secrets redacted')).toBeVisible();
    // The softened redacted-body line.
    await expect(
      terminal.getByText(
        'Secrets were redacted (API keys, tokens and auth headers replaced with <redacted>).'
      )
    ).toBeVisible();
    // The printed archive path sits under the tmp home we set, not the real home directory —
    // proof the HOME/USERPROFILE override actually took effect (cross-platform).
    await expect(terminal.getByText(tmpHome)).toBeVisible();

    // Filesystem assertion: prove the write actually happened, not just the UI text.
    const dumpsDir = path.join(tmpHome, '.gsloth', 'debug-dumps');
    const entries = fs.readdirSync(dumpsDir);
    expect(entries.length).toBe(1);
    const archiveDir = path.join(dumpsDir, entries[0]);

    // transcript.json/env.json carry real content from this turn (non-empty).
    for (const file of ['transcript.json', 'env.json']) {
      const contents = fs.readFileSync(path.join(archiveDir, file), 'utf8');
      expect(contents.length).toBeGreaterThan(0);
    }
    // debug-log.txt is written unconditionally, but its ring buffer (debugUtils.ts) is only
    // populated by debugLog() calls inside the real GthAgentRunner/GthAbstractAgent code paths —
    // which this fixture-driven session never runs (createFixtureTuiAgent replays canned events
    // instead of exercising the real agent). So it legitimately exists but is empty here; just
    // assert it was written and is readable text, not that it's non-empty.
    expect(typeof fs.readFileSync(path.join(archiveDir, 'debug-log.txt'), 'utf8')).toBe('string');
    // transcript.json actually reflects this session's turn (`hello` is user text, not a redacted
    // secret value) — not just non-empty boilerplate.
    const transcriptJson = fs.readFileSync(path.join(archiveDir, 'transcript.json'), 'utf8');
    expect(transcriptJson).toContain('hello');
  });
});

test.describe('gth chat TUI — /debug-dump --unsafe-no-redact: loud UNSANITIZED warning (GS2-47)', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-home-'));

  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: { ...envFor('greeting.json'), ...homeEnv(tmpHome) },
    columns: 240,
    rows: 30,
  });

  test.afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // The opt-out path a human relies on: `--unsafe-no-redact` writes a RAW archive and MUST surface
  // the loud, impossible-to-miss "may include secrets" warning (debugDumpNotice's warn branch).
  test('writes a raw archive and prints the loud UNSANITIZED warning on --unsafe-no-redact', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('/debug-dump --unsafe-no-redact');
    await expect(terminal.getByText('> /debug-dump --unsafe-no-redact')).toBeVisible();
    terminal.submit();

    // Notice title — stable substring, skipping the leading emoji (debugDumpNotice, slashCommands.ts).
    await expect(
      terminal.getByText('Debug dump written — UNSANITIZED, review before sharing')
    ).toBeVisible();
    // The loud sensitive-data warning body.
    await expect(
      terminal.getByText('it may include secrets: API keys, tokens, file contents, env vars.')
    ).toBeVisible();
    // Archive path under the tmp home — cross-platform override proof.
    await expect(terminal.getByText(tmpHome)).toBeVisible();

    // Filesystem assertion: the raw archive was actually written.
    const dumpsDir = path.join(tmpHome, '.gsloth', 'debug-dumps');
    const entries = fs.readdirSync(dumpsDir);
    expect(entries.length).toBe(1);
    const archiveDir = path.join(dumpsDir, entries[0]);
    const transcriptJson = fs.readFileSync(path.join(archiveDir, 'transcript.json'), 'utf8');
    expect(transcriptJson).toContain('hello');
  });
});

/**
 * TUI-C48 ↔ CFG-37 — the persistent opt-out, in a real terminal, from the config file to the
 * surface that actually runs.
 *
 * This is the seam neither node covers on its own. CFG-37 made `tui: false` a real per-user and
 * per-project preference and proves it reaches the dispatcher's decision; TUI-C48 is what makes
 * that decision matter, because the surface it declines now takes over the whole screen and takes
 * the conversation with it when it goes. What a user opting out is buying is exactly that: a
 * session that stays in their scrollback. So the assertion is the terminal's, not a mock's — the
 * session's output is still on screen after the process has exited, which cannot be true of a
 * session that ran in the alternate buffer.
 *
 * Both directions are here on purpose, in the same harness and off the same real config loader. A
 * negative on its own ("the dock never appeared") is satisfied by a session that failed to start
 * at all; the control is what shows the harness can see the difference.
 */
function projectWithConfig(config: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-tui-config-'));
  // A `.git` dir stops the up-tree config walk here, so discovery can never escape into the repo
  // this suite runs from.
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.gsloth.config.json'),
    JSON.stringify({ llm: { type: 'openai', model: 'gpt-4o-mini' }, ...config })
  );
  return root;
}

/**
 * The env for a config-driven run: the project dir the config lives in, a home of its own so no
 * real global config can steer the case, and a placeholder key.
 *
 * The key is set rather than inherited, and it is deliberately a dummy: the readline session
 * builds its provider at startup but contacts nothing until a prompt is submitted, and no test
 * here submits one. Inheriting the developer's real key would put it in the process env of a
 * session whose whole point is that it is hermetic.
 */
const configRunEnv = (root: string): Record<string, string | undefined> => ({
  ...envFor('greeting.json'),
  HOME: root,
  USERPROFILE: root,
  INIT_CWD: root,
  OPENAI_API_KEY: 'not-a-real-key-nothing-is-sent',
});

test.describe('gth chat — a config file that turns the TUI off (CFG-37 seam)', () => {
  const root = projectWithConfig({ tui: false });

  test.use({
    // No `--tui` flag: the config file is the only thing deciding which surface starts.
    program: { file: 'node', args: [cli, 'chat'] },
    env: configRunEnv(root),
    columns: 100,
    rows: 30,
  });

  test.afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('runs the readline session and leaves it in the terminal after exit', async ({
    terminal,
  }) => {
    // The run header is the readline surface writing straight to stdout, at column 0, before the
    // banner. The TUI never prints this line at all — it forces the `debug` rung, whose preamble
    // it routes into the notice surface inside the frame — so seeing it is what says which surface
    // started. GS2-101: the rung an unset `output.header` resolves to is `compact`, so on a config
    // that sets no `output` block this one line IS the header the readline surface writes.
    await expect(terminal.getByText('Gaunt Sloth · chat · gpt-4o-mini (openai)')).toBeVisible();
    await expect(terminal.getByText('Gaunt Sloth is ready to chat')).toBeVisible();
    // …and the full-screen dock is not on the screen at all.
    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).not.toBeVisible();

    // [[QA-49]] — the ready message is printed BEFORE `rl.question` arms the prompt, so it is not
    // a readiness signal; wait for the armed prompt itself.
    await typeAtPrompt(terminal, 'exit');
    await expect(terminal.getByText('> exit')).toBeVisible();
    // **[[QA-49]] discrimination control, in a real terminal.** The locator `typeAtPrompt` waits
    // on has to distinguish an armed prompt from a prompt that is merely on the screen — a signal
    // that were always true would "fix" every readline cell in this suite while changing nothing.
    // The line above just typed into the only prompt row this session has drawn, so the row now
    // reads `  > exit` and the locator must stop matching. The unit half of this control is
    // `packages/app/spec/tuiE2eReadlinePromptLocator.spec.ts`, which scans buffers built the way
    // the harness builds them; this half proves it against the one xterm actually renders.
    await expectPromptTypedInto(terminal);
    terminal.submit();
    expect(await waitForExit(terminal)).not.toBeNull();

    // The session is still there after the process is gone. A session that had entered the
    // alternate screen would have taken all of this with it — which is precisely what the
    // opt-out exists to avoid, and what the assertion above cannot prove on its own.
    await expect(terminal.getByText('Gaunt Sloth is ready to chat')).toBeVisible();
  });
});

test.describe('gth chat — the same config with the TUI left to its default (CFG-37 seam control)', () => {
  const root = projectWithConfig({});

  test.use({
    program: { file: 'node', args: [cli, 'chat'] },
    env: configRunEnv(root),
    columns: 100,
    rows: 30,
  });

  test.afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('takes the full screen, and hands it back leaving nothing behind', async ({ terminal }) => {
    // Same config, same loader, same launch — only the `tui` key is absent, and the full-screen
    // dock is what starts. The status bar is the discriminator: it exists on this surface only.
    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).toBeVisible();

    terminal.write('exit');
    await expect(terminal.getByText('> exit')).toBeVisible();
    terminal.submit();
    expect(await waitForExit(terminal)).not.toBeNull();

    await expect(terminal.getByText('chat  ·  turns: 0  ·  ready')).not.toBeVisible();
    await expect(terminal.getByText('Gaunt Sloth is ready to chat')).not.toBeVisible();
  });
});

/**
 * TUI-C48 — scrolling the conversation, in a real terminal.
 *
 * The alternate screen has no scrollback of its own, so a line that leaves the top of the region
 * is genuinely gone unless the TUI brings it back. That is exactly the property a unit render
 * cannot check: `renderToString` has no terminal, no key encoding and no viewport. Here the pty is
 * 120x40, the fixture answers with eighty numbered lines, and the assertions name a specific line
 * that must be on screen and a specific line that must not — so the DISTANCE scrolled is asserted,
 * not merely that something moved.
 */
test.describe('gth chat TUI — scrolling the conversation (scroll fixture, TUI-C48)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('scroll.json'),
    columns: 120,
    rows: 40,
  });

  /** Answer one prompt with the fixture's eighty numbered lines and wait for the last of them. */
  async function longAnswer(terminal: Terminal): Promise<void> {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('scroll-line-080')).toBeVisible();
  }

  test('PageUp brings back lines that left the top of the screen, and Ctrl+End returns', async ({
    terminal,
  }) => {
    await longAnswer(terminal);

    // The region is 32 rows of a 40-row terminal — three fewer than before TUI-C90 put a row of
    // air either side of the prompt and TUI-C91 one above the dock's rule — so the answer's tail
    // is what is on screen and line 018 is well above it, which is what makes the page assertion
    // below a statement about distance.
    await expect(terminal.getByText('scroll-line-018')).not.toBeVisible();

    terminal.write('\x1b[5~');
    // One page is the region less a row of overlap, so line 018 comes into view and the last line
    // of the answer leaves it. Both halves: "line 018 is visible" alone would pass for any scroll
    // far enough, and "line 080 is gone" alone would pass for any scroll at all.
    await expect(terminal.getByText('scroll-line-018')).toBeVisible();
    await expect(terminal.getByText('scroll-line-080')).not.toBeVisible();

    terminal.write('\x1b[1;5F');
    await expect(terminal.getByText('scroll-line-080')).toBeVisible();
    await expect(terminal.getByText('scroll-line-018')).not.toBeVisible();
  });

  test('the wheel scrolls three lines a notch, and Esc returns to the newest output', async ({
    terminal,
  }) => {
    await longAnswer(terminal);
    await expect(terminal.getByText('scroll-line-040')).not.toBeVisible();

    // Three SGR wheel-up reports (button 64) at an arbitrary cell: nine rows, which is exactly
    // enough to bring line 040 in and not enough to have reached line 033. A notch of any other
    // size fails one of the two.
    for (let notch = 0; notch < 3; notch++) terminal.write('\x1b[<64;20;10M');
    await expect(terminal.getByText('scroll-line-040')).toBeVisible();
    await expect(terminal.getByText('scroll-line-033')).not.toBeVisible();

    terminal.write('\x1b');
    await expect(terminal.getByText('scroll-line-080')).toBeVisible();
    await expect(terminal.getByText('scroll-line-040')).not.toBeVisible();
  });

  // TUI-C63 — the suite had never sent a MODIFIED wheel report, so the whole Shift+wheel path could
  // have broken without a single test noticing. `/help` now advertises the binding (qualified: some
  // terminals never set the Shift bit, and there the app receives a plain notch), which makes an
  // assertion that it does what it claims part of the claim.
  test('Shift and the wheel move a page, where the terminal forwards the modifier', async ({
    terminal,
  }) => {
    await longAnswer(terminal);
    await expect(terminal.getByText('scroll-line-018')).not.toBeVisible();

    // ONE report — button 64 (wheel up) | 4 (shift) = 68. One is the whole point: a second would
    // clamp at the top of the conversation and pass for any page size at all. The three-line
    // control is the neighbouring case, which sends the same report without the modifier.
    terminal.write('\x1b[<68;20;10M');
    await expect(terminal.getByText('scroll-line-018')).toBeVisible();
    await expect(terminal.getByText('scroll-line-080')).not.toBeVisible();
  });
});

/**
 * TUI-C63 — the surface advertises its own keyboard, at a real terminal.
 *
 * Both halves are wording, which is precisely what [TUI-C28]'s gate exists to catch: a hint row and
 * a `/help` section are strings no unit render proves are on screen. The terminal is deliberately
 * tall here so the assertions are about what the text SAYS rather than about what survives the clip
 * — the short-terminal case (does the pinned dock survive a `/help` taller than the region?) is
 * asserted in the greeting block above, at 30 rows.
 */
test.describe('gth chat TUI — /help lists the key bindings (greeting fixture, TUI-C63)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('greeting.json'),
    columns: 120,
    rows: 80,
  });

  test('renders the bindings, grouped by the context each one is reachable in', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('/help');
    await expect(terminal.getByText('> /help')).toBeVisible();
    terminal.submit();

    // The title says the block carries both, and the command list is still the first half.
    await expect(terminal.getByText('Slash commands and keys')).toBeVisible();
    await expect(terminal.getByText('/verbose — ')).toBeVisible();

    // Grouped by context — the groups exist as their own lines, and their bindings under them.
    await expect(terminal.getByText('Scrolling the conversation')).toBeVisible();
    await expect(
      terminal.getByText('Ctrl+Home / Ctrl+End — the start of the session / the newest output')
    ).toBeVisible();
    await expect(terminal.getByText('Wheel — three lines a notch')).toBeVisible();
    await expect(terminal.getByText('At the prompt')).toBeVisible();
    await expect(
      terminal.getByText('Ctrl+T — fold and unfold tool output and thinking')
    ).toBeVisible();
    // TUI-C79 — Ctrl+C is modal now, and `/help` says so one context at a time: the group that
    // used to promise it unconditionally carries its condition, and the prompt group names the
    // meaning that key has there. A single unqualified line would be wrong in two states out of
    // three, which is the defect the grouping exists to prevent.
    await expect(
      terminal.getByText('Ctrl+C, with nothing typed and no turn running — exit')
    ).toBeVisible();
    await expect(terminal.getByText('Ctrl+C — clear the whole message')).toBeVisible();

    // The keyboard-honest half, which is the reason `/help` carries the detail and the hint row
    // does not: the keys named on the row do not exist on a Mac laptop, and this says so.
    await expect(
      terminal.getByText('on Mac and compact keyboards sends the same codes')
    ).toBeVisible();
    // Shift+wheel is listed with its condition, never flat beside the keys that always work.
    await expect(
      terminal.getByText('a page, in terminals that forward Shift with the wheel')
    ).toBeVisible();
  });
});

/**
 * TUI-C56 — the archive path is still on the terminal after the session has taken its screen away.
 *
 * This is the one assertion the two `/debug-dump` blocks above cannot make. They prove the notice
 * is on screen WHILE the session runs, which is true and useful and also exactly the thing that
 * does not survive: TUI-C48 put the session in the alternate screen, and Ink discards
 * alternate-screen teardown output by design, so on exit the notice goes with the buffer and the
 * user is left holding a diagnostic bundle they cannot find. Nothing errors on the way.
 *
 * So the cell runs the command, LEAVES, and then looks at the restored primary screen — which
 * needs a real terminal, because there is no unit-testable representation of a buffer the
 * emulator threw away.
 *
 * Both halves are asserted and they answer different questions. That the deferred line is present
 * is the feature. That the session's own frame is gone is what makes the first half mean anything:
 * without it a restore that silently failed — leaving the whole alternate buffer painted on the
 * primary screen, notice included — would pass the presence check while proving the opposite of
 * what the node claims.
 */
test.describe('gth chat TUI — /debug-dump survives the exit (TUI-C56)', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-home-'));

  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: { ...envFor('greeting.json'), ...homeEnv(tmpHome) },
    // Same reason as the blocks above, and it binds harder here: the line is asserted after the
    // process is gone, so nothing will ever re-render it to repair a wrap. A terminal row is
    // padded to its full width, so a line broken across two rows cannot be matched as one string.
    columns: 240,
    rows: 30,
  });

  test.afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test('prints the archive path onto the restored screen after the session ends', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();

    terminal.write('hello');
    await expect(terminal.getByText('> hello')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    terminal.write('/debug-dump');
    await expect(terminal.getByText('> /debug-dump')).toBeVisible();
    terminal.submit();
    // Wait for the in-frame notice before leaving, so the exit cannot race the archive write.
    await expect(terminal.getByText('Debug dump written — secrets redacted')).toBeVisible();

    terminal.write('exit');
    await expect(terminal.getByText('> exit')).toBeVisible();
    terminal.submit();
    expect((await waitForExit(terminal))?.exitCode).toBe(0);

    // The exact path the archive was written to — read off disk, so the assertion is the real
    // value and not a shape the test made up.
    const dumpsDir = path.join(tmpHome, '.gsloth', 'debug-dumps');
    const entries = fs.readdirSync(dumpsDir);
    expect(entries.length).toBe(1);
    const archiveDir = path.join(dumpsDir, entries[0]);

    // Half one: the labelled line is on the restored screen, path and all. The label is asserted
    // with the path because a bare path found later says nothing about what it is.
    await expect(
      terminal.getByText(
        `Debug dump written (secrets redacted, review before sharing): ${archiveDir}`
      )
    ).toBeVisible();

    // Half two: everything that lived only in the frame is gone — the dock, and the notice this
    // line is the surviving twin of.
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).not.toBeVisible();
    await expect(
      terminal.getByText(
        'Secrets were redacted (API keys, tokens and auth headers replaced with <redacted>).'
      )
    ).not.toBeVisible();
  });
});

/**
 * GS2-25 — a `gth_subagent` dispatch, replayed with its child's activity as `subagent_event`s the
 * way the subagent channel delivers them: before the parent's own call is announced. The child's
 * tool call, its live output, its notice and its text must stay out of the parent's turn, and the
 * Subagents tab must show the dispatch together with what the child did.
 */
test.describe('gth chat TUI — subagent activity goes to the Subagents tab (subagent fixture, GS2-25)', () => {
  test.use({
    program: { file: 'node', args: [cli, 'chat', '--tui'] },
    env: envFor('subagent.json'),
    columns: 100,
    rows: 30,
  });

  test('the parent turn shows only its own call, and the tab shows the child’s calls, notice and answer', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to chat')).toBeVisible();
    terminal.write('go');
    await expect(terminal.getByText('> go')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('chat  ·  turns: 1  ·  ready')).toBeVisible();

    // The parent's turn: its own text is drawn, and nothing the child did is.
    await expect(terminal.getByText('parent done')).toBeVisible();
    await expect(terminal.getByText('child_reads_notes')).not.toBeVisible();
    await expect(terminal.getByText('CHILD-LIVE-OUTPUT')).not.toBeVisible();
    await expect(terminal.getByText('CHILD-NOTICE-LINE')).not.toBeVisible();
    await expect(terminal.getByText('CHILD-WORKING-TEXT')).not.toBeVisible();

    // The panel opens on the Subagents tab.
    terminal.write('/debug');
    await expect(terminal.getByText('> /debug')).toBeVisible();
    terminal.submit();
    await expect(terminal.getByText('Subagents')).toBeVisible();

    await expect(terminal.getByText('✓ reviewer')).toBeVisible();
    await expect(terminal.getByText('↳ check the notes')).toBeVisible();
    await expect(terminal.getByText('✓ child_reads_notes')).toBeVisible();
    await expect(terminal.getByText('· CHILD-NOTICE-LINE')).toBeVisible();
    // The panel's own row for the answer, under its border: the parent's tool row previews the
    // same text in the turn above.
    await expect(terminal.getByText('│      CHILD-FINAL-ANSWER')).toBeVisible();
    await expect(terminal.getByText('no subagent has run')).not.toBeVisible();
  });
});
