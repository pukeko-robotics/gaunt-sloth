import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from './fixtures/harness.mjs';
import type { Terminal } from './fixtures/harness.mjs';
import { removeTmpHome, settleSessionsAfterEach } from './fixtures/tmpHome.mjs';
import {
  STARTED_MARKER,
  USER_STOP_SEEN_MARKER,
} from './fixtures/background-list.gsloth.config.mjs';

settleSessionsAfterEach(test);

/**
 * [[EXT-220]] PTY e2e: **`/background` lists, shows and stops real background commands**, through
 * the subcommands and through the interactive list bare `/background` opens.
 *
 * The whole seam is real — no `GTH_TUI_E2E_FIXTURE`: GthAgentRunner → shell toolkit →
 * `BackgroundCommandRegistry` → TUI session bridge → App, with only the model scripted
 * (`fixtures/background-list.gsloth.config.mjs`). Each user message starts one command, so the
 * handles are issued in a known order (`start alpha` is bg-1, `start beta` is bg-2), and each command
 * prints `bg:printed:<name>`, built at run time so the text appears on screen only through a view
 * of the command's output, never through its command line in a row or the Executing notice.
 *
 * The stop is checked from the agent's side too: the scripted model answers `bg-user-stop-seen`
 * only when the harness notice it is handed says the USER stopped the command, so that marker on
 * screen is the user-stop wording reaching the model through the real path.
 *
 * Commands end when the session is killed, or at the sentinel this file writes in `afterAll`, so a
 * command orphaned by the harness's SIGKILL of `gth` does not outlive the file.
 */

const e2eDir = process.cwd();
const cli = path.resolve(e2eDir, '..', 'cli.js');
const config = path.resolve(e2eDir, 'fixtures', 'background-list.gsloth.config.mjs');

const DOWN = '\u001b[B';
const LIST_TITLE = 'Background commands:';
const HARNESS_TITLE = 'Harness notice: background command ended';

/** Type one line at the prompt and submit it. */
async function say(terminal: Terminal, line: string) {
  terminal.write(line);
  await expect(terminal.getByText(`> ${line}`)).toBeVisible();
  terminal.submit();
}

test.describe('gth code TUI — [[EXT-220]] /background', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-bg-list-home-'));
  const sentinel = path.join(tmpHome, 'bg-command-may-end');

  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CI;
  delete env.GTH_NO_TUI;
  delete env.GTH_TUI_E2E_FIXTURE;
  env.TERM = 'xterm-256color';
  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  env.GTH_E2E_BG_SENTINEL = sentinel;

  test.use({
    program: { file: 'node', args: [cli, 'code', '--tui', '-c', config] },
    env,
    columns: 120,
    rows: 40,
  });

  test.afterAll(() => {
    fs.writeFileSync(sentinel, '');
    removeTmpHome(tmpHome);
  });

  test('list, output and stop subcommands act on a running command', async ({ terminal }) => {
    await expect(terminal.getByText('ready to code')).toBeVisible();
    await say(terminal, 'start alpha');
    await expect(terminal.getByText(STARTED_MARKER, { strict: false })).toBeVisible();
    await expect(terminal.getByText('bg: 1', { strict: false })).toBeVisible();

    await say(terminal, '/background list');
    await expect(terminal.getByText('Background commands (1 running)')).toBeVisible();
    await expect(terminal.getByText(/bg-1 {2}running/g, { strict: false })).toBeVisible();

    await say(terminal, '/background output bg-1');
    await expect(terminal.getByText('Output of bg-1', { strict: false })).toBeVisible();
    await expect(terminal.getByText('bg:printed:alpha', { strict: false })).toBeVisible();

    await say(terminal, '/background stop bg-1');
    await expect(terminal.getByText('Stopped bg-1')).toBeVisible();
    // The agent is told, in a harness turn, that the USER stopped it.
    await expect(terminal.getByText(HARNESS_TITLE)).toBeVisible();
    await expect(terminal.getByText(USER_STOP_SEEN_MARKER, { strict: false })).toBeVisible();
    await expect(terminal.getByText('bg: ', { strict: false })).not.toBeVisible();
  });

  test('the interactive list: arrows, Enter shows output, Delete stops, Esc closes', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to code')).toBeVisible();
    await say(terminal, 'start alpha');
    await expect(terminal.getByText('turns: 1  ·  bg: 1  ·  ready')).toBeVisible();
    await say(terminal, 'start beta');
    await expect(terminal.getByText('turns: 2  ·  bg: 2  ·  ready')).toBeVisible();

    await say(terminal, '/background');
    await expect(terminal.getByText(LIST_TITLE)).toBeVisible();
    await expect(terminal.getByText(/❯ bg-1 {2}running/g, { strict: false })).toBeVisible();

    terminal.write(DOWN);
    await expect(terminal.getByText(/❯ bg-2 {2}running/g, { strict: false })).toBeVisible();

    // Enter shows the HIGHLIGHTED command's output, and the list stays open.
    terminal.submit();
    await expect(terminal.getByText('Output of bg-2', { strict: false })).toBeVisible();
    await expect(terminal.getByText('bg:printed:beta', { strict: false })).toBeVisible();
    // ...and only the highlighted one's: bg-1's output was never asked for.
    await expect(terminal.getByText('bg:printed:alpha', { strict: false })).not.toBeVisible();
    await expect(terminal.getByText(LIST_TITLE)).toBeVisible();

    // Forward Delete stops it; its row stays, now showing it ended.
    terminal.keyDelete();
    await expect(
      terminal.getByText(/❯ bg-2 {2}stopped by you after/g, { strict: false })
    ).toBeVisible();
    await expect(terminal.getByText(/bg-1 {2}running/g, { strict: false })).toBeVisible();

    // Esc closes the list; the agent then hears about the stop.
    terminal.keyEscape();
    await expect(terminal.getByText(LIST_TITLE)).not.toBeVisible();
    await expect(terminal.getByText(USER_STOP_SEEN_MARKER, { strict: false })).toBeVisible();
    await expect(terminal.getByText('bg: 1', { strict: false })).toBeVisible();
  });
});
