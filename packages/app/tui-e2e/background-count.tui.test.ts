import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from './fixtures/harness.mjs';
import { removeTmpHome, settleSessionsAfterEach } from './fixtures/tmpHome.mjs';
import { ENDED_MARKER, STARTED_MARKER } from './fixtures/background-count.gsloth.config.mjs';

settleSessionsAfterEach(test);

/**
 * [[EXT-219]] PTY e2e: **the status bar shows `bg: 1` while a background command runs, and the
 * segment goes when it ends.**
 *
 * The whole seam is real — no `GTH_TUI_E2E_FIXTURE`, so the actual GthAgentRunner → shell toolkit →
 * `BackgroundCommandRegistry` → TUI session bridge → App → StatusBar path runs, with only the model
 * scripted (`fixtures/background-count.gsloth.config.mjs`). The command ends when this test creates
 * its sentinel file, never on a timer, so the case is deterministic on a loaded CI cell.
 *
 * It also reads the harness notice's colour off the terminal: its title is drawn in grey (palette
 * index 8, the SGR 90 Ink's `gray` emits), where an info notice's title is cyan.
 */

const e2eDir = process.cwd();
const cli = path.resolve(e2eDir, '..', 'cli.js');
const config = path.resolve(e2eDir, 'fixtures', 'background-count.gsloth.config.mjs');

const HARNESS_TITLE = 'Harness notice: background command ended';

test.describe('gth code TUI — [[EXT-219]] the background command count', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gth-e2e-bg-count-home-'));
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
    removeTmpHome(tmpHome);
  });

  test('bg: 1 appears while the command runs and goes when it ends; the harness notice is grey', async ({
    terminal,
  }) => {
    await expect(terminal.getByText('ready to code')).toBeVisible();
    // Nothing running yet: no segment.
    await expect(terminal.getByText('bg: ', { strict: false })).not.toBeVisible();

    terminal.write('start it');
    await expect(terminal.getByText('> start it')).toBeVisible();
    terminal.submit();

    await expect(terminal.getByText(STARTED_MARKER, { strict: false })).toBeVisible();
    // The idle row, with the segment between the turn counter and `ready`.
    await expect(terminal.getByText('turns: 1  ·  bg: 1  ·  ready')).toBeVisible();

    // Let the command end; the harness turn runs and the segment goes.
    fs.writeFileSync(sentinel, '');
    await expect(terminal.getByText(HARNESS_TITLE)).toBeVisible();
    await expect(terminal.getByText(ENDED_MARKER, { strict: false })).toBeVisible();
    await expect(terminal.getByText('turns: 2  ·  ready')).toBeVisible();
    await expect(terminal.getByText('bg: ', { strict: false })).not.toBeVisible();

    // The harness notice's title is drawn grey, not the info notice's cyan.
    const { view, shifts } = await terminal.serialize();
    const rows = view.split('\n').slice(1, -1);
    const y = rows.findIndex((row) => row.includes(HARNESS_TITLE));
    expect(y).toBeGreaterThan(-1);
    const x = rows[y].indexOf(HARNESS_TITLE) - 1; // the box border is column 0 of `view`
    expect(shifts.get(`${x},${y}`)).toMatchObject({ fgColor: 8 });
  });
});
