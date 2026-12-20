/**
 * GS2-123 — `initConfig`'s `announceProfile` option sends "Activating profile: …" to the caller
 * instead of the console. A runner that shares its process with an interactive session (the agent
 * `/a2a expose` serves) loads its gate profile this way, so the line does not land on the
 * session's screen.
 *
 * Config files are real files in a temp tree; only the cwd, the home dir, the environment the
 * colour ladder reads and the vertexai provider are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

vi.mock('#src/utils/consoleUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/consoleUtils.js')>();
  return {
    ...actual,
    display: vi.fn(),
    displayError: vi.fn(),
    displayInfo: vi.fn(),
    displayWarning: vi.fn(),
    displaySuccess: vi.fn(),
    displayDebug: vi.fn(),
  };
});

let mockCwd = '';
vi.mock('#src/utils/systemUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/systemUtils.js')>();
  return {
    ...actual,
    getCurrentWorkDir: () => mockCwd,
    getProjectDir: () => actual.peekProjectDir() ?? mockCwd,
    isTTY: () => true,
    isStdoutTTY: () => true,
    env: {},
  };
});

const homeDirMock = { dir: '' };
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => homeDirMock.dir };
});

vi.mock('#src/providers/vertexai.js', () => ({
  processJsonConfig: (llm: Record<string, unknown>) => ({ type: 'vertexai', ...llm }),
  postProcessJsonConfig: undefined,
}));

describe('GS2-123 — initConfig announceProfile', () => {
  let projectRoot: string;
  let homeRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    projectRoot = mkdtempSync(resolve(tmpdir(), 'gs2-123-announce-project-'));
    homeRoot = mkdtempSync(resolve(tmpdir(), 'gs2-123-announce-home-'));
    mkdirSync(resolve(projectRoot, '.git'), { recursive: true });
    mkdirSync(resolve(homeRoot, '.gsloth'), { recursive: true });
    const profile = resolve(projectRoot, '.gsloth', '.gsloth-settings', 'rater');
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      resolve(profile, '.gsloth.config.json'),
      JSON.stringify({ llm: { type: 'vertexai', model: 'rater-model' } })
    );
    mockCwd = projectRoot;
    homeDirMock.dir = homeRoot;
    const { setProjectDir } = await import('#src/utils/systemUtils.js');
    setProjectDir(undefined);
  });

  afterEach(async () => {
    const { setProjectDir } = await import('#src/utils/systemUtils.js');
    const { resetConsoleLevel } = await import('#src/utils/consoleUtils.js');
    setProjectDir(undefined);
    resetConsoleLevel();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  });

  it('sends the announcement to the caller and not to the console', async () => {
    const { initConfig } = await import('#src/config/loader.js');
    const { displayInfo } = await import('#src/utils/consoleUtils.js');
    const announce = vi.fn();

    const config = await initConfig({ identityProfile: 'rater' }, { announceProfile: announce });

    expect(config.identityProfile).toBe('rater');
    expect(announce.mock.calls).toEqual([['Activating profile: rater']]);
    expect(displayInfo).not.toHaveBeenCalledWith('Activating profile: rater');
  });

  it('prints it on the console without the option (control)', async () => {
    const { initConfig } = await import('#src/config/loader.js');
    const { displayInfo } = await import('#src/utils/consoleUtils.js');

    await initConfig({ identityProfile: 'rater' });

    expect(displayInfo).toHaveBeenCalledWith('Activating profile: rater');
  });
});
