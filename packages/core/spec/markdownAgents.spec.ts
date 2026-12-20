/**
 * GS2-124 — markdown-defined subagents: discovery from the project and the home dir, the
 * frontmatter rules, and the offer's per-file refusals.
 *
 * Every file is a real file in a temp tree. Discovery takes its directories explicitly, and the one
 * cell that exercises the defaults fakes the home dir, so no cell reads the developer's real
 * `~/.gsloth/agents`. Expected paths are built with `path.resolve` / `path.join`, never a POSIX
 * literal, so the cells hold on Windows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { GthConfig } from '#src/config.js';
import type { MarkdownAgentConfig } from '#src/config/loader.js';

const homeDirMock = { dir: '' };
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => homeDirMock.dir || actual.homedir() };
});

vi.mock('#src/utils/debugUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#src/utils/debugUtils.js')>()),
  debugLog: vi.fn(),
}));

let projectRoot: string;
let homeRoot: string;

const projectAgents = () => resolve(projectRoot, '.gsloth', 'agents');
const globalAgents = () => resolve(homeRoot, '.gsloth', 'agents');

function write(dir: string, fileName: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, fileName);
  writeFileSync(path, text);
  return path;
}

const agent = (description: string, body = 'You do the thing.', extra = '') =>
  `---\ndescription: ${description}\n${extra}---\n${body}\n`;

async function discover(options: { global?: boolean } = {}) {
  const { discoverMarkdownAgents } = await import('#src/config/markdownAgents.js');
  return discoverMarkdownAgents({
    projectDir: projectRoot,
    globalGslothDir: resolve(homeRoot, '.gsloth'),
    ...options,
  });
}

beforeEach(() => {
  projectRoot = mkdtempSync(resolve(tmpdir(), 'gs2-124-agents-project-'));
  homeRoot = mkdtempSync(resolve(tmpdir(), 'gs2-124-agents-home-'));
  homeDirMock.dir = '';
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(homeRoot, { recursive: true, force: true });
});

describe('GS2-124 — discovery from the project and the home dir', () => {
  it('loads an agent from the project dir alone, shown project-relative', async () => {
    const source = write(projectAgents(), 'finder.md', agent('Finds things.'));
    const { agents, faults } = await discover();
    expect(faults).toEqual([]);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      name: 'finder',
      description: 'Finds things.',
      prompt: 'You do the thing.',
      scope: 'project',
      source,
      displayPath: join('.gsloth', 'agents', 'finder.md'),
    });
  });

  it('loads an agent from ~/.gsloth/agents alone, shown by its absolute path', async () => {
    const source = write(globalAgents(), 'finder.md', agent('Finds globally.'));
    const { agents } = await discover();
    expect(agents.map((a) => [a.name, a.scope, a.displayPath])).toEqual([
      ['finder', 'global', source],
    ]);
  });

  it('a project agent wins over a global agent of the same name, which is reported as shadowed', async () => {
    write(projectAgents(), 'finder.md', agent('Project finder.'));
    const globalSource = write(globalAgents(), 'finder.md', agent('Global finder.'));
    write(globalAgents(), 'other.md', agent('Only global.'));
    const { agents, shadowed } = await discover();
    expect(agents.map((a) => [a.name, a.description])).toEqual([
      ['finder', 'Project finder.'],
      ['other', 'Only global.'],
    ]);
    expect(shadowed.map((a) => a.source)).toEqual([globalSource]);
  });

  it('a --global run skips the project dir', async () => {
    write(projectAgents(), 'local.md', agent('Project only.'));
    write(globalAgents(), 'remote.md', agent('Global only.'));
    const { agents } = await discover({ global: true });
    expect(agents.map((a) => a.name)).toEqual(['remote']);
  });

  it('ignores files that are not .md and subdirectories, and sorts by file name', async () => {
    write(projectAgents(), 'zeta.md', agent('Z.'));
    write(projectAgents(), 'alpha.md', agent('A.'));
    write(projectAgents(), 'notes.txt', agent('Not an agent.'));
    write(resolve(projectAgents(), 'nested'), 'deep.md', agent('Too deep.'));
    mkdirSync(resolve(projectAgents(), 'folder.md'));
    const { agents, faults } = await discover();
    expect(agents.map((a) => a.name)).toEqual(['alpha', 'zeta']);
    expect(faults).toEqual([]);
  });

  it('no agents directory anywhere is no agents and no faults', async () => {
    expect(await discover()).toEqual({ agents: [], faults: [], shadowed: [] });
  });

  it('by default reads the project dir and the home dir’s .gsloth/agents', async () => {
    homeDirMock.dir = homeRoot;
    const { setProjectDir, peekProjectDir } = await import('#src/utils/systemUtils.js');
    const prior = peekProjectDir();
    setProjectDir(projectRoot);
    try {
      write(projectAgents(), 'local.md', agent('Project.'));
      write(globalAgents(), 'remote.md', agent('Global.'));
      const { discoverMarkdownAgents } = await import('#src/config/markdownAgents.js');
      const { agents } = discoverMarkdownAgents();
      expect(agents.map((a) => [a.name, a.scope])).toEqual([
        ['local', 'project'],
        ['remote', 'global'],
      ]);
    } finally {
      setProjectDir(prior);
    }
  });
});

describe('GS2-124 — the frontmatter', () => {
  it('reads every supported key, a comma-separated tools string, and CRLF line endings', async () => {
    write(
      projectAgents(),
      'reviewer.md',
      [
        '---',
        'name: code-reviewer',
        'description: Reviews a diff.',
        'profile: fast',
        'model: gemini-flash',
        'tools: read_file, list_directory',
        'availableAsSubagent: true',
        '---',
        'Review carefully.',
        '',
      ].join('\r\n')
    );
    const { agents, faults } = await discover();
    expect(faults).toEqual([]);
    expect(agents[0]).toMatchObject({
      name: 'code-reviewer',
      profile: 'fast',
      model: 'gemini-flash',
      tools: ['read_file', 'list_directory'],
      availableAsSubagent: true,
      prompt: 'Review carefully.',
    });
  });

  it('model "inherit" is no override, a tools list stays a list, and [] means no tools', async () => {
    write(projectAgents(), 'a.md', agent('A.', 'Body.', 'model: inherit\ntools:\n  - read_file\n'));
    write(projectAgents(), 'b.md', agent('B.', 'Body.', 'tools: []\n'));
    const { agents } = await discover();
    expect(agents[0].model).toBeUndefined();
    expect(agents[0].tools).toEqual(['read_file']);
    expect(agents[1].tools).toEqual([]);
  });
});

/** A project-scope file reference for {@link parseMarkdownAgent} called directly. */
const fileRef = (fileName: string) => ({
  source: resolve(projectAgents(), fileName),
  displayPath: join('.gsloth', 'agents', fileName),
  scope: 'project' as const,
  stem: fileName.replace(/\.md$/, ''),
});

/** The fault a parse refused the file with, or undefined when it parsed. */
const faultOf = (result: import('#src/config/markdownAgents.js').MarkdownAgentParseResult) =>
  result.ok ? undefined : result.fault;

/** One malformed file beside a valid one, refused through the offer with path and field named. */
const LOAD_FAULTS: [string, string, string][] = [
  ['no delimiters', 'description: Missing delimiters.\nBody.\n', 'frontmatter'],
  ['bad YAML', '---\ndescription: [unclosed\n---\nBody.\n', 'frontmatter'],
  ['missing description', '---\nname: nodesc\n---\nBody.\n', 'description'],
  ['tools of the wrong type', agent('Typed.', 'Body.', 'tools: 5\n'), 'tools'],
  ['the permissions key', agent('Perms.', 'Body.', 'permissions: all\n'), 'permissions'],
  ['the allowedTools key', agent('Allow.', 'Body.', 'allowedTools: [x]\n'), 'allowedTools'],
  ['an unknown cosmetic key', agent('Colour.', 'Body.', 'color: blue\n'), 'color'],
  ['an empty body', agent('Empty.', '   '), 'body'],
  ['an invalid name', agent('Named.', 'Body.', 'name: "has space"\n'), 'name'],
];

describe('GS2-124 — a malformed file is refused with its file and field named', () => {
  for (const [label, text, field] of LOAD_FAULTS) {
    it(`${label}: refused naming field "${field}", and its valid sibling is still offered`, async () => {
      write(projectAgents(), 'broken.md', text);
      write(projectAgents(), 'valid.md', agent('A valid agent.'));
      const { planSubagentOffer, describeSubagentRefusal } =
        await import('#src/core/subagentOffer.js');
      const offer = await planSubagentOffer({}, 'code', {
        overrides: {},
        discoverAgents: () => discoverSync(),
        resolveMarkdownAgent: resolveStub(),
      });
      expect(offer?.offered.map((entry) => entry.spec.name)).toEqual(['valid']);
      expect(offer?.refused).toHaveLength(1);
      const [refused] = offer!.refused;
      expect(refused.reason).toBe('malformed');
      const warning = describeSubagentRefusal(refused, 'the code command');
      expect(warning).toContain(join('.gsloth', 'agents', 'broken.md'));
      expect(warning).toContain(`field "${field}"`);
    });
  }

  it('a permission key is told why it is refused and what to use instead', async () => {
    const { parseMarkdownAgent } = await import('#src/config/markdownAgents.js');
    for (const key of ['permissions: all', 'allowedTools: [x]']) {
      const result = parseMarkdownAgent(agent('Perms.', 'Body.', `${key}\n`), fileRef('p.md'));
      expect(faultOf(result)?.reason).toContain("judged by the parent session's approval rules");
      expect(faultOf(result)?.reason).toContain('Use "tools" to narrow');
      expect(faultOf(result)?.reason).not.toContain('is not a supported key');
    }
  });

  it('a YAML failure that is not a parse error is still a frontmatter fault, never a throw', async () => {
    // An alias bomb: the yaml package refuses it with a ReferenceError, not a YAMLParseError.
    const lines = ['a: &a [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 0; i < 8; i++) {
      const prev = String.fromCharCode(97 + i);
      const next = String.fromCharCode(98 + i);
      lines.push(`${next}: &${next} [${Array(10).fill(`*${prev}`).join(', ')}]`);
    }
    const text = `---\n${lines.join('\n')}\ndescription: Bomb.\n---\nBody.\n`;
    const { parseMarkdownAgent } = await import('#src/config/markdownAgents.js');
    const result = parseMarkdownAgent(text, fileRef('bomb.md'));
    expect(faultOf(result)?.field).toBe('frontmatter');
    expect(faultOf(result)?.reason).toMatch(/^could not be read: ReferenceError: Excessive alias/);
  });

  it('a description of the wrong type says so, and a missing one says it is required', async () => {
    const { parseMarkdownAgent } = await import('#src/config/markdownAgents.js');
    const typed = parseMarkdownAgent('---\ndescription: 5\n---\nBody.\n', fileRef('t.md'));
    expect(faultOf(typed)?.field).toBe('description');
    expect(faultOf(typed)?.reason).toBe('must be a string');
    const missing = parseMarkdownAgent('---\nname: nodesc\n---\nBody.\n', fileRef('m.md'));
    expect(faultOf(missing)?.reason).toMatch(/^is required/);
  });

  it('bad YAML names the file line it failed on', async () => {
    write(projectAgents(), 'broken.md', '---\ndescription: ok\nname: [unclosed\n---\nBody.\n');
    const { faults } = await discover();
    expect(faults[0].reason).toMatch(/line [34]\b/);
  });

  it('a second file claiming a name already used in its directory is refused on "name"', async () => {
    write(projectAgents(), 'a.md', agent('First.', 'Body.', 'name: same\n'));
    write(projectAgents(), 'b.md', agent('Second.', 'Body.', 'name: same\n'));
    const { agents, faults } = await discover();
    expect(agents.map((a) => a.description)).toEqual(['First.']);
    expect(faults.map((f) => [f.field, f.displayPath])).toEqual([
      ['name', join('.gsloth', 'agents', 'b.md')],
    ]);
  });
});

/** A synchronous discovery over the temp tree, for the offer's seam. */
let discoverSync: () => import('#src/config/markdownAgents.js').MarkdownAgentDiscovery;
beforeEach(async () => {
  const { discoverMarkdownAgents } = await import('#src/config/markdownAgents.js');
  discoverSync = () =>
    discoverMarkdownAgents({
      projectDir: projectRoot,
      globalGslothDir: resolve(homeRoot, '.gsloth'),
    });
});

/** A base-config resolution stub. A profile named `js` stands for a module config. */
function resolveStub(extra: { missing?: string; optedOut?: boolean; baseFails?: boolean } = {}) {
  return vi.fn(async (request: { profile?: string; model?: string }) => {
    if (request.profile !== undefined && request.profile === extra.missing) {
      throw new Error(`Profile "${request.profile}" not found`);
    }
    if (request.profile === undefined && extra.baseFails) {
      throw new Error('BASE-CONFIG-BROKEN');
    }
    return {
      config: (extra.optedOut ? { availableAsSubagent: false } : {}) as unknown as GthConfig,
      ownLayer: { layer: 'profile-own' },
      modelApplied: request.model !== undefined && request.profile !== 'js',
    } satisfies MarkdownAgentConfig;
  });
}

describe('GS2-124 — the offer for markdown agents', () => {
  async function plan(
    config: Record<string, unknown>,
    resolveMarkdownAgent = resolveStub(),
    command: 'code' | 'ask' = 'code'
  ) {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    return planSubagentOffer(config as never, command, {
      overrides: { global: false },
      resolveProfile: async () => ({ config: {} as GthConfig, ownLayer: { layer: 'profile-own' } }),
      discoverAgents: () => discoverSync(),
      resolveMarkdownAgent,
    });
  }

  it('markdown agents alone produce an offer, carrying the body and the tool list', async () => {
    write(projectAgents(), 'finder.md', agent('Finds.', 'FIND BODY', 'tools: read_file\n'));
    const offer = await plan({});
    expect(offer?.refused).toEqual([]);
    expect(offer?.offered).toHaveLength(1);
    expect(offer!.offered[0].spec).toEqual({ name: 'finder', description: 'Finds.', profile: '' });
    expect(offer!.offered[0].markdown).toEqual({
      source: join('.gsloth', 'agents', 'finder.md'),
      prompt: 'FIND BODY',
      tools: ['read_file'],
    });
  });

  it('passes the profile, the model, the overrides and the parent identity profile to the resolver', async () => {
    write(projectAgents(), 'a.md', agent('A.', 'Body.', 'profile: fast\nmodel: m1\n'));
    write(projectAgents(), 'b.md', agent('B.'));
    const resolver = resolveStub();
    await plan({ identityProfile: 'parent-p' }, resolver);
    expect(resolver).toHaveBeenNthCalledWith(
      1,
      { profile: 'fast', model: 'm1' },
      { global: false },
      'parent-p'
    );
    expect(resolver).toHaveBeenNthCalledWith(2, {}, { global: false }, 'parent-p');
  });

  it('refuses a model on a base that cannot apply it, naming the field "model"', async () => {
    write(projectAgents(), 'jsagent.md', agent('Js.', 'Body.', 'profile: js\nmodel: m1\n'));
    write(projectAgents(), 'valid.md', agent('Valid.'));
    const { describeSubagentRefusal } = await import('#src/core/subagentOffer.js');
    const offer = await plan({});
    expect(offer?.offered.map((e) => e.spec.name)).toEqual(['valid']);
    expect(offer?.refused.map((e) => e.reason)).toEqual(['model-not-applicable']);
    const warning = describeSubagentRefusal(offer!.refused[0], 'the code command');
    expect(warning).toContain(join('.gsloth', 'agents', 'jsagent.md'));
    expect(warning).toContain('field "model"');
  });

  it('a subagents config entry wins a name clash, and the file is refused naming field "name"', async () => {
    write(projectAgents(), 'helper.md', agent('File helper.'));
    write(projectAgents(), 'valid.md', agent('Valid.'));
    const { describeSubagentRefusal } = await import('#src/core/subagentOffer.js');
    const offer = await plan({ subagents: [{ name: 'helper', profile: 'p' }] });
    expect(offer?.offered.map((e) => [e.spec.name, e.markdown !== undefined])).toEqual([
      ['helper', false],
      ['valid', true],
    ]);
    const warning = describeSubagentRefusal(offer!.refused[0], 'the code command');
    expect(offer!.refused[0].reason).toBe('name-clash');
    expect(warning).toContain(join('.gsloth', 'agents', 'helper.md'));
    expect(warning).toContain('field "name"');
  });

  it('a profile that does not resolve is refused naming field "profile"', async () => {
    write(projectAgents(), 'lost.md', agent('Lost.', 'Body.', 'profile: missing\n'));
    const { describeSubagentRefusal } = await import('#src/core/subagentOffer.js');
    const offer = await plan({}, resolveStub({ missing: 'missing' }));
    expect(offer?.refused.map((e) => e.reason)).toEqual(['profile-not-found']);
    const warning = describeSubagentRefusal(offer!.refused[0], 'the code command');
    expect(warning).toContain('field "profile"');
    expect(warning).toContain('Profile "missing" not found');
  });

  it('a profile-less agent whose session config fails is not reported against a "profile" field', async () => {
    write(projectAgents(), 'plain.md', agent('Plain.'));
    const { describeSubagentRefusal } = await import('#src/core/subagentOffer.js');
    const offer = await plan({}, resolveStub({ baseFails: true }));
    expect(offer?.refused.map((e) => [e.reason, e.field])).toEqual([
      ['profile-not-found', undefined],
    ]);
    const warning = describeSubagentRefusal(offer!.refused[0], 'the code command');
    expect(warning).not.toContain('field "profile"');
    expect(warning).toContain('the session config could not be loaded (BASE-CONFIG-BROKEN)');
    expect(warning).toContain(join('.gsloth', 'agents', 'plain.md'));
  });

  it('availableAsSubagent: false in the file, or in the base config, keeps the agent unoffered', async () => {
    write(projectAgents(), 'off.md', agent('Off.', 'Body.', 'availableAsSubagent: false\n'));
    write(projectAgents(), 'on.md', agent('On.'));
    const offer = await plan({});
    expect(offer?.offered.map((e) => e.spec.name)).toEqual(['on']);
    expect(offer?.refused.map((e) => [e.spec.name, e.reason, e.field])).toEqual([
      ['off', 'not-available', 'availableAsSubagent'],
    ]);

    const optedOutBase = await plan({}, resolveStub({ optedOut: true }));
    expect(optedOutBase?.offered).toEqual([]);
    expect(optedOutBase?.refused.map((e) => e.reason)).toEqual(['not-available', 'not-available']);
  });

  it('builtInTools switching the tool off refuses every agent file, resolving none', async () => {
    write(projectAgents(), 'finder.md', agent('Finds.'));
    const resolver = resolveStub();
    const offer = await plan({ builtInTools: { gth_subagent: false } }, resolver);
    expect(offer?.offered).toEqual([]);
    expect(offer?.refused.map((e) => [e.spec.name, e.reason])).toEqual([
      ['finder', 'tool-disabled'],
    ]);
    expect(resolver).not.toHaveBeenCalled();
  });
});
