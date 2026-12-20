/**
 * GS2-25 — `resolveSubagentProfileConfig`: a subagent's profile resolved inside a running session
 * with no effect on the session, and the profile's own layer returned beside the merged config.
 *
 * Config files are real files in a temp tree. Only the cwd, the home dir, the environment the
 * colour ladder reads and the vertexai provider are faked. The project dir, the colour setting and
 * the console level are the REAL process globals, because those writes are what the entry point
 * must not make.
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
    // The real one falls back to the real cwd, which is this repository. Fall back to the fake.
    getProjectDir: () => actual.peekProjectDir() ?? mockCwd,
    isTTY: () => true,
    isStdoutTTY: () => true,
    // The colour ladder reads FORCE_COLOR and NO_COLOR first; a CI runner's value would decide
    // `useColour` before the config is consulted and could make the sentinel cell vacuous.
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

/** A minimal valid A2A 1.0 card named `name`. */
const card = (name: string) => ({
  name,
  description: `${name} card`,
  version: '1.0.0',
  supportedInterfaces: [
    { url: `https://${name}.example.com/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
  ],
  capabilities: {},
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [{ id: name, name, description: `${name} skill`, tags: ['t'] }],
});

describe('GS2-25 — resolveSubagentProfileConfig', () => {
  let projectRoot: string;
  let homeRoot: string;
  let decoyRoot: string;

  const writeJson = (path: string, content: Record<string, unknown>) => {
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(content));
  };
  const projectProfile = (profile: string) =>
    resolve(projectRoot, '.gsloth', '.gsloth-settings', profile, '.gsloth.config.json');
  const globalPlain = () => resolve(homeRoot, '.gsloth', '.gsloth.config.json');
  const globalProfile = (profile: string) =>
    resolve(homeRoot, '.gsloth', '.gsloth-settings', profile, '.gsloth.config.json');

  beforeEach(async () => {
    vi.clearAllMocks();
    projectRoot = mkdtempSync(resolve(tmpdir(), 'gs2-25-project-'));
    homeRoot = mkdtempSync(resolve(tmpdir(), 'gs2-25-home-'));
    decoyRoot = mkdtempSync(resolve(tmpdir(), 'gs2-25-decoy-'));
    mkdirSync(resolve(projectRoot, '.git'), { recursive: true });
    mkdirSync(resolve(homeRoot, '.gsloth'), { recursive: true });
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
    rmSync(decoyRoot, { recursive: true, force: true });
  });

  it('leaves the project dir, the colour setting and the console level exactly as they were', async () => {
    const { StatusLevel } = await import('#src/core/types.js');
    const { setProjectDir, peekProjectDir, setUseColour, getUseColour } =
      await import('#src/utils/systemUtils.js');
    const { setConsoleLevel, getConsoleLevel } = await import('#src/utils/consoleUtils.js');
    writeJson(projectProfile('reviewer'), {
      llm: { type: 'vertexai', model: 'child-model' },
      useColour: true,
      consoleLevel: 'debug',
    });
    // Sentinels that differ from what the child resolves, so a restored setter changes them.
    setProjectDir(decoyRoot);
    setUseColour(false);
    setConsoleLevel(StatusLevel.ERROR);

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { config } = await resolveSubagentProfileConfig('reviewer', {});

    // The child really did resolve to other values, so the sentinels are not vacuous.
    expect(config.useColour).toBe(true);
    expect(config.consoleLevel).toBe(StatusLevel.DEBUG);
    expect(peekProjectDir()).toBe(resolve(decoyRoot));
    expect(getUseColour()).toBe(false);
    expect(getConsoleLevel()).toBe(StatusLevel.ERROR);
  });

  it('builds the same merged config initConfig builds for the profile, whatever the session project dir is', async () => {
    writeJson(projectProfile('reviewer'), {
      llm: { type: 'vertexai', model: 'child-model' },
      agentCard: card('reviewer'),
    });
    writeJson(globalPlain(), { llm: { type: 'vertexai', model: 'global-model' }, debugLog: true });
    // A decoy profile under the session's project dir: a load that resolved the cwd level against
    // the process project dir, as initConfig's does, would read this one instead.
    writeJson(
      resolve(decoyRoot, '.gsloth', '.gsloth-settings', 'reviewer', '.gsloth.config.json'),
      {
        llm: { type: 'vertexai', model: 'decoy-model' },
      }
    );
    const { setProjectDir } = await import('#src/utils/systemUtils.js');
    setProjectDir(decoyRoot);

    const { resolveSubagentProfileConfig, initConfig } = await import('#src/config/loader.js');
    const { config: pure } = await resolveSubagentProfileConfig('reviewer', {});
    const viaInit = await initConfig({ identityProfile: 'reviewer' });

    expect((pure.llm as unknown as { model: string }).model).toBe('child-model');
    expect(pure.debugLog).toBe(true);
    expect(pure).toEqual(viaInit);
  });

  it("prefers the profile's own card over a card in the un-profiled global config", async () => {
    writeJson(projectProfile('reviewer'), {
      llm: { type: 'vertexai', model: 'm' },
      agentCard: card('own'),
    });
    writeJson(globalPlain(), { agentCard: card('global') });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { ownLayer } = await resolveSubagentProfileConfig('reviewer', {});

    expect(ownLayer.layer).toBe('profile-own');
    expect(ownLayer.agentCard?.name).toBe('own');
  });

  it('does not count a card in the un-profiled global config as the profile own', async () => {
    writeJson(projectProfile('reviewer'), { llm: { type: 'vertexai', model: 'm' } });
    writeJson(globalPlain(), { agentCard: card('global') });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { config, ownLayer } = await resolveSubagentProfileConfig('reviewer', {});

    // The cascade carries the global card into the merged config, which is exactly why the
    // merged config cannot answer the question.
    expect(config.agentCard?.name).toBe('global');
    expect(ownLayer.agentCard).toBeUndefined();
  });

  it("counts a card in the profile's extends base as the profile own", async () => {
    writeJson(projectProfile('base'), {
      llm: { type: 'vertexai', model: 'm' },
      agentCard: card('base'),
    });
    writeJson(projectProfile('reviewer'), { extends: 'base' });
    writeJson(globalPlain(), { agentCard: card('global') });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { ownLayer } = await resolveSubagentProfileConfig('reviewer', {});

    expect(ownLayer.agentCard?.name).toBe('base');
  });

  it('counts a card in the profile-specific global file as the profile own, on a --global run', async () => {
    writeJson(globalProfile('reviewer'), {
      llm: { type: 'vertexai', model: 'm' },
      agentCard: card('global-profile'),
    });
    writeJson(globalPlain(), { agentCard: card('global') });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { config, ownLayer } = await resolveSubagentProfileConfig('reviewer', { global: true });

    expect(config.agentCard?.name).toBe('global-profile');
    expect(ownLayer.agentCard?.name).toBe('global-profile');
  });

  it('carries availableAsSubagent: false through, on the own layer and the merged config', async () => {
    writeJson(projectProfile('reviewer'), {
      llm: { type: 'vertexai', model: 'm' },
      availableAsSubagent: false,
    });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { config, ownLayer } = await resolveSubagentProfileConfig('reviewer', {});

    expect(ownLayer.availableAsSubagent).toBe(false);
    expect(config.availableAsSubagent).toBe(false);
  });

  it("does not inherit the parent's --config file or --model", async () => {
    writeJson(projectProfile('reviewer'), { llm: { type: 'vertexai', model: 'child-model' } });
    const parentFile = resolve(decoyRoot, 'parent.gsloth.config.json');
    writeJson(parentFile, { llm: { type: 'vertexai', model: 'parent-model' } });

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    const { config } = await resolveSubagentProfileConfig('reviewer', {
      customConfigPath: parentFile,
      model: 'override-model',
    });

    expect((config.llm as unknown as { model: string }).model).toBe('child-model');
  });

  it('does not print the profile activation line on the parent surface', async () => {
    writeJson(projectProfile('reviewer'), { llm: { type: 'vertexai', model: 'm' } });
    const consoleUtils = await import('#src/utils/consoleUtils.js');

    const { resolveSubagentProfileConfig } = await import('#src/config/loader.js');
    await resolveSubagentProfileConfig('reviewer', {});

    expect(consoleUtils.displayInfo).not.toHaveBeenCalled();
  });

  it('records the session load’s global and verbose for a subagent to inherit, and nothing else', async () => {
    writeJson(projectProfile('reviewer'), { llm: { type: 'vertexai', model: 'child-model' } });
    writeJson(resolve(projectRoot, '.gsloth.config.json'), {
      llm: { type: 'vertexai', model: 'parent-model' },
    });
    const { initConfig, resolveSubagentProfileConfig, getSessionSubagentOverrides } =
      await import('#src/config/loader.js');

    await initConfig({ verbose: true, model: 'session-model' });
    expect(getSessionSubagentOverrides()).toEqual({ verbose: true });

    // A child resolution must not change what the next child inherits.
    await resolveSubagentProfileConfig('reviewer', { verbose: false, global: false });
    expect(getSessionSubagentOverrides()).toEqual({ verbose: true });

    await initConfig({});
    expect(getSessionSubagentOverrides()).toEqual({});
  });

  it('GS2-124 — records the session load’s customConfigPath too', async () => {
    const parentFile = resolve(decoyRoot, 'parent.gsloth.config.json');
    writeJson(parentFile, { llm: { type: 'vertexai', model: 'parent-model' } });
    writeJson(resolve(projectRoot, '.gsloth.config.json'), {
      llm: { type: 'vertexai', model: 'project-model' },
    });
    const { initConfig, getSessionSubagentOverrides } = await import('#src/config/loader.js');

    await initConfig({ customConfigPath: parentFile });
    expect(getSessionSubagentOverrides()).toEqual({ customConfigPath: parentFile });
    await initConfig({});
  });
});

describe('GS2-124 — resolveMarkdownAgentConfig', () => {
  let projectRoot: string;
  let homeRoot: string;
  let decoyRoot: string;

  const writeJson = (path: string, content: Record<string, unknown>) => {
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(content));
  };
  const projectProfile = (profile: string) =>
    resolve(projectRoot, '.gsloth', '.gsloth-settings', profile, '.gsloth.config.json');
  const modelOf = (config: { llm: unknown }) => (config.llm as { model?: string }).model;

  beforeEach(async () => {
    vi.clearAllMocks();
    projectRoot = mkdtempSync(resolve(tmpdir(), 'gs2-124-project-'));
    homeRoot = mkdtempSync(resolve(tmpdir(), 'gs2-124-home-'));
    decoyRoot = mkdtempSync(resolve(tmpdir(), 'gs2-124-decoy-'));
    mkdirSync(resolve(projectRoot, '.git'), { recursive: true });
    mkdirSync(resolve(homeRoot, '.gsloth'), { recursive: true });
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
    rmSync(decoyRoot, { recursive: true, force: true });
  });

  it('applies the model id on a JSON base and says so; the control without one keeps the base model', async () => {
    writeJson(resolve(projectRoot, '.gsloth.config.json'), {
      llm: { type: 'vertexai', model: 'parent-model' },
    });
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');

    const withModel = await resolveMarkdownAgentConfig({ model: 'agent-model' }, {}, undefined);
    expect(modelOf(withModel.config)).toBe('agent-model');
    expect(withModel.modelApplied).toBe(true);

    const control = await resolveMarkdownAgentConfig({}, {}, undefined);
    expect(modelOf(control.config)).toBe('parent-model');
    expect(control.modelApplied).toBe(false);
  });

  it('reports the model as not applied on a module config that builds its own model', async () => {
    writeFileSync(
      resolve(projectRoot, '.gsloth.config.mjs'),
      'export async function configure() {\n' +
        "  return { llm: { model: 'built-model', invoke: async () => 'x' } };\n" +
        '}\n'
    );
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');

    const result = await resolveMarkdownAgentConfig({ model: 'agent-model' }, {}, undefined);
    expect(result.modelApplied).toBe(false);
    expect(modelOf(result.config)).toBe('built-model');
  });

  it('with no profile, runs on the parent session’s own config: its profile and its --config file', async () => {
    writeJson(projectProfile('parent-profile'), {
      llm: { type: 'vertexai', model: 'parent-profile-model' },
    });
    writeJson(resolve(projectRoot, '.gsloth.config.json'), {
      llm: { type: 'vertexai', model: 'plain-model' },
    });
    const parentFile = resolve(decoyRoot, 'parent.gsloth.config.json');
    writeJson(parentFile, { llm: { type: 'vertexai', model: 'parent-file-model' } });
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');

    const viaProfile = await resolveMarkdownAgentConfig({}, {}, 'parent-profile');
    expect(modelOf(viaProfile.config)).toBe('parent-profile-model');

    const viaFile = await resolveMarkdownAgentConfig(
      {},
      { customConfigPath: parentFile },
      undefined
    );
    expect(modelOf(viaFile.config)).toBe('parent-file-model');
  });

  it('with a profile, resolves that profile and ignores the parent’s --config file', async () => {
    writeJson(projectProfile('fast'), { llm: { type: 'vertexai', model: 'fast-model' } });
    const parentFile = resolve(decoyRoot, 'parent.gsloth.config.json');
    writeJson(parentFile, { llm: { type: 'vertexai', model: 'parent-file-model' } });
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');

    // No `model` in the request: the model read back can come only from the file that was loaded,
    // so it tells the profile apart from the parent's --config file.
    const result = await resolveMarkdownAgentConfig(
      { profile: 'fast' },
      { customConfigPath: parentFile },
      'parent-profile'
    );
    expect(modelOf(result.config)).toBe('fast-model');
    expect(result.modelApplied).toBe(false);
    expect(result.ownLayer).toEqual({ layer: 'profile-own' });
  });

  it('with a profile and a model, the model is applied over that profile', async () => {
    writeJson(projectProfile('fast'), { llm: { type: 'vertexai', model: 'fast-model' } });
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');

    const result = await resolveMarkdownAgentConfig(
      { profile: 'fast', model: 'fast-model-2' },
      {},
      'parent-profile'
    );
    expect(modelOf(result.config)).toBe('fast-model-2');
    expect(result.modelApplied).toBe(true);
  });

  it('leaves the session project dir exactly as it was', async () => {
    writeJson(resolve(projectRoot, '.gsloth.config.json'), {
      llm: { type: 'vertexai', model: 'parent-model' },
    });
    const { setProjectDir, peekProjectDir } = await import('#src/utils/systemUtils.js');
    setProjectDir(decoyRoot);
    const { resolveMarkdownAgentConfig } = await import('#src/config/loader.js');
    await resolveMarkdownAgentConfig({ model: 'agent-model' }, {}, undefined);
    expect(peekProjectDir()).toBe(resolve(decoyRoot));
  });
});
