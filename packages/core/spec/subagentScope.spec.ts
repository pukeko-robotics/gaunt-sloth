/**
 * EXT-114 and GS2-25 — a declared `subagents` entry is offered through `gth_subagent`, or the run
 * says, per entry, why it is not. Never silently dropped.
 *
 * The failure this exists to prevent: the parent silently does the work itself, on the parent's
 * model, and the only visible symptom is the bill.
 *
 * This drives the real `GthAgentRunner.init`, the real `GthLangChainAgent` behind it and the real
 * config object, asserting on the status stream the user actually reads. The resolvers are fakes
 * that report an offer, because what this file pins is how the runner turns an offer into
 * warnings; how an offer is decided is `subagentOffer.spec.ts`, and the production resolvers are
 * driven end to end in the agent package's `subagentTool.spec.ts`.
 *
 * The only mock is `langchain`'s `createAgent`, the model-graph boundary.
 *
 * The negative cells are the load-bearing half. Without them an implementation that warns on every
 * run, or on an empty array, passes just as happily, and "not silent" would be unproven.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GthConfig } from '#src/config.js';
import type { AgentResolvers, StatusUpdateCallback } from '#src/core/types.js';
import type { SubagentOffer } from '#src/core/subagentOffer.js';
import { StatusLevel } from '#src/core/types.js';
import { MemorySaver } from '@langchain/langgraph';

const createAgentMock = vi.fn();
vi.mock('langchain', async () => {
  const actual = await vi.importActual<typeof import('langchain')>('langchain');
  return { ...actual, createAgent: createAgentMock };
});

vi.mock('#src/middleware/registry.js', () => ({ resolveMiddleware: vi.fn(async () => []) }));

type Spec = { name: string; profile: string };

describe('declared subagents are offered, or each one is announced with its reason', () => {
  let GthAgentRunner: typeof import('#src/core/GthAgentRunner.js').GthAgentRunner;
  let SUBAGENTS_DOCS_URL: string;
  let statusUpdate: Mock<StatusUpdateCallback>;

  /** A config the agent can initialize from, with no prompt files read off this machine. */
  const configWith = (subagents?: Spec[], extra: Record<string, unknown> = {}): GthConfig =>
    ({
      llm: { _llmType: () => 'test', bindTools: vi.fn() },
      streamOutput: false,
      contentSource: 'file',
      requirementSource: 'file',
      filesystem: 'none',
      useColour: false,
      writeOutputToFile: false,
      writeBinaryOutputsToFile: false,
      streamSessionInferenceLog: false,
      canInterruptInferenceWithEsc: false,
      includeCurrentDateAfterGuidelines: false,
      noDefaultPrompts: true,
      output: { header: 'none' },
      ...(subagents ? { subagents } : {}),
      ...extra,
    }) as unknown as GthConfig;

  /** WARNING-level subagent messages only: the level a user sees, not merely the text emitted. */
  const subagentWarnings = (): string[] =>
    statusUpdate.mock.calls
      .filter(([level]) => level === StatusLevel.WARNING)
      .map(([, message]) => message)
      .filter((message) => message.startsWith('Subagent "'));

  /** Resolvers that build nothing and plan nothing: they do not provide the subagent tool. */
  const plainResolvers = (): AgentResolvers => ({ resolveTools: async () => [] });

  /** Resolvers that report `offer` and bind a `gth_subagent` stand-in unless told not to. */
  const offeringResolvers = (offer: SubagentOffer, bindTool = true): AgentResolvers => ({
    resolveTools: async () =>
      bindTool ? [{ name: 'gth_subagent', description: 'dispatch' } as never] : [],
    getSubagentOffer: () => offer,
  });

  const offered = (spec: Spec) => ({
    spec,
    resolved: { config: {} as GthConfig, ownLayer: { layer: 'profile-own' as const } },
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    createAgentMock.mockReturnValue({ invoke: vi.fn(), stream: vi.fn() });
    statusUpdate = vi.fn();
    ({ GthAgentRunner, SUBAGENTS_DOCS_URL } = await import('#src/core/GthAgentRunner.js'));
  });

  it('warns once PER entry when the resolvers do not provide the tool, naming the command', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init(
      'code',
      configWith([
        { name: 'searcher', profile: 'flash' },
        { name: 'reviewer', profile: 'sonnet' },
      ]),
      new MemorySaver()
    );

    const warnings = subagentWarnings();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"searcher"');
    expect(warnings[1]).toContain('"reviewer"');
    for (const warning of warnings) {
      expect(warning).toContain('the code command');
      expect(warning).toContain('does not bind the gth_subagent tool');
    }
    // The agent was still built: the notice is about a run that happened, not an aborted one.
    expect(createAgentMock).toHaveBeenCalledTimes(1);
  });

  it('names each reason the offer gives, one warning per refused entry, none for the offered', async () => {
    const offer: SubagentOffer = {
      offered: [offered({ name: 'searcher', profile: 'flash' })],
      refused: [
        {
          spec: { name: 'reviewer', profile: 'sonnet' },
          reason: 'profile-not-found',
          detail: 'no such profile',
        },
        { spec: { name: 'ops', profile: 'devops' }, reason: 'not-available' },
      ],
    };
    const runner = new GthAgentRunner(statusUpdate, offeringResolvers(offer));
    await runner.init(
      'code',
      configWith([
        { name: 'searcher', profile: 'flash' },
        { name: 'reviewer', profile: 'sonnet' },
        { name: 'ops', profile: 'devops' },
      ]),
      new MemorySaver()
    );

    const warnings = subagentWarnings();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"reviewer"');
    expect(warnings[0]).toContain('profile "sonnet" could not be loaded (no such profile)');
    expect(warnings[1]).toContain('"ops"');
    expect(warnings[1]).toContain('sets availableAsSubagent to false');
    expect(warnings.join('\n')).not.toContain('searcher');
  });

  it('names the builtInTools switch when the tool is disabled', async () => {
    const offer: SubagentOffer = {
      offered: [],
      refused: [{ spec: { name: 'searcher', profile: 'flash' }, reason: 'tool-disabled' }],
    };
    const runner = new GthAgentRunner(statusUpdate, offeringResolvers(offer, false));
    await runner.init(
      'code',
      configWith([{ name: 'searcher', profile: 'flash' }]),
      new MemorySaver()
    );

    const warnings = subagentWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('switched off in builtInTools');
  });

  it('reports an offered entry as not bound when the session did not bind the tool (allowedTools)', async () => {
    const offer: SubagentOffer = {
      offered: [offered({ name: 'searcher', profile: 'flash' })],
      refused: [],
    };
    const runner = new GthAgentRunner(statusUpdate, offeringResolvers(offer));
    await runner.init(
      'code',
      configWith([{ name: 'searcher', profile: 'flash' }], { allowedTools: ['read_file'] }),
      new MemorySaver()
    );

    const warnings = subagentWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"searcher"');
    expect(warnings[0]).toContain('does not bind the gth_subagent tool');
  });

  it('is silent when every declared entry is offered and the tool is bound', async () => {
    const offer: SubagentOffer = {
      offered: [
        offered({ name: 'searcher', profile: 'flash' }),
        offered({ name: 'reviewer', profile: 'sonnet' }),
      ],
      refused: [],
    };
    const runner = new GthAgentRunner(statusUpdate, offeringResolvers(offer));
    await runner.init(
      'code',
      configWith([
        { name: 'searcher', profile: 'flash' },
        { name: 'reviewer', profile: 'sonnet' },
      ]),
      new MemorySaver()
    );

    expect(subagentWarnings()).toEqual([]);
  });

  it('points at the docs instead of paraphrasing what replaces them', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init(
      'code',
      configWith([{ name: 'searcher', profile: 'flash' }]),
      new MemorySaver()
    );

    expect(subagentWarnings()[0]).toContain(SUBAGENTS_DOCS_URL);
  });

  it("the docs URL's anchor resolves to a real heading in the page it names", () => {
    // The file to read is DERIVED FROM THE URL, never a second hardcoded path: otherwise the URL
    // could be repointed at a different page and this cell would happily go on validating the
    // fragment against the old one. Only the org/repo half is uncheckable offline.
    const [href, fragment] = SUBAGENTS_DOCS_URL.split('#');
    const repoRelativePath = href.split('/blob/main/')[1];
    expect(repoRelativePath).toBeTruthy();

    // Resolved from import.meta.url, not a path literal, so the Windows CI cell resolves it too.
    const docPath = fileURLToPath(new URL(`../../../${repoRelativePath}`, import.meta.url));
    const markdown = readFileSync(docPath, 'utf8');

    const anchors = [...markdown.matchAll(/^#{1,6} +(.+?)\s*$/gm)].map(([, heading]) =>
      heading
        .toLowerCase()
        .replace(/[^\w\- ]+/g, '')
        .trim()
        .replace(/ +/g, '-')
    );

    expect(fragment).toBeTruthy();
    expect(anchors).toContain(fragment);
  });

  /**
   * The notice still fires when the agent fails to initialize. That is the difference between a
   * user with a broken provider config learning their subagents were not offered and never hearing
   * it at all. An init that threw bound nothing, so the entry is reported as not bound.
   */
  it('warns even when the agent fails to initialize', async () => {
    createAgentMock.mockImplementation(() => {
      throw new Error('provider is not configured');
    });
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());

    await expect(
      runner.init('code', configWith([{ name: 'searcher', profile: 'flash' }]), new MemorySaver())
    ).rejects.toThrow('provider is not configured');
    expect(subagentWarnings()).toHaveLength(1);
  });

  it('falls back to a scope-free phrasing when no command is known', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init(undefined, configWith([{ name: 'searcher', profile: 'flash' }]));

    const warnings = subagentWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('this run');
    expect(warnings[0]).not.toContain('undefined');
  });

  it('names the owning command for a commandless run (the pr discovery agent)', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init(undefined, configWith([{ name: 'searcher', profile: 'flash' }]), undefined, {
      owningCommand: 'pr',
    });

    expect(subagentWarnings()[0]).toContain('the pr command');
  });

  it('stays quiet when no subagents are declared', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init('code', configWith(), new MemorySaver());

    expect(subagentWarnings()).toEqual([]);
  });

  it('stays quiet for an EMPTY subagents array — nothing was asked for', async () => {
    const runner = new GthAgentRunner(statusUpdate, plainResolvers());
    await runner.init('code', configWith([]), new MemorySaver());

    expect(subagentWarnings()).toEqual([]);
  });
});
