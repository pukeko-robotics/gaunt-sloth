/**
 * GS2-25 — `planSubagentOffer`, the one decision behind both the `gth_subagent` tool's enum and the
 * runner's per-entry warnings. Driven through its profile-resolution seam, so each reason is
 * produced by the function itself rather than asserted on a hand-built offer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';
import type { SubagentProfileConfig } from '#src/config/loader.js';
import { NO_MARKDOWN_AGENTS } from '#src/config/markdownAgents.js';

const discoverAgents = () => NO_MARKDOWN_AGENTS;

const resolved = (extra: Record<string, unknown> = {}): SubagentProfileConfig => ({
  config: { ...extra } as unknown as GthConfig,
  ownLayer: { layer: 'profile-own' },
});

const specs = [
  { name: 'searcher', profile: 'flash' },
  { name: 'reviewer', profile: 'sonnet' },
];

describe('planSubagentOffer', () => {
  const resolveProfile = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    resolveProfile.mockImplementation(async () => resolved());
  });

  it('plans nothing when no subagents are declared, or the list is empty', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    expect(
      await planSubagentOffer({}, 'code', { overrides: {}, resolveProfile, discoverAgents })
    ).toBeUndefined();
    expect(
      await planSubagentOffer({ subagents: [] }, 'code', {
        overrides: {},
        resolveProfile,
        discoverAgents,
      })
    ).toBeUndefined();
    expect(resolveProfile).not.toHaveBeenCalled();
  });

  it('offers every entry whose profile resolves and is available, passing the overrides on', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    const offer = await planSubagentOffer({ subagents: specs }, 'code', {
      overrides: { global: true },
      resolveProfile,
      discoverAgents,
    });
    expect(offer?.offered.map((entry) => entry.spec.name)).toEqual(['searcher', 'reviewer']);
    expect(offer?.refused).toEqual([]);
    expect(resolveProfile).toHaveBeenCalledWith('flash', { global: true });
  });

  it('refuses a profile that does not resolve, carrying the error', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    resolveProfile.mockImplementation(async (profile: string) => {
      if (profile === 'sonnet') throw new Error('Profile "sonnet" not found');
      return resolved();
    });
    const offer = await planSubagentOffer({ subagents: specs }, 'code', {
      overrides: {},
      resolveProfile,
      discoverAgents,
    });
    expect(offer?.offered.map((entry) => entry.spec.name)).toEqual(['searcher']);
    expect(offer?.refused).toEqual([
      { spec: specs[1], reason: 'profile-not-found', detail: 'Profile "sonnet" not found' },
    ]);
  });

  it('refuses a profile whose resolved config says availableAsSubagent: false', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    resolveProfile.mockImplementation(async (profile: string) =>
      resolved(profile === 'flash' ? { availableAsSubagent: false } : {})
    );
    const offer = await planSubagentOffer({ subagents: specs }, 'code', {
      overrides: {},
      resolveProfile,
      discoverAgents,
    });
    expect(offer?.offered.map((entry) => entry.spec.name)).toEqual(['reviewer']);
    expect(offer?.refused).toEqual([{ spec: specs[0], reason: 'not-available' }]);
  });

  it('refuses every entry, resolving none, when builtInTools switches the tool off', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    const offer = await planSubagentOffer(
      { subagents: specs, builtInTools: { gth_subagent: false } },
      'code',
      { overrides: {}, resolveProfile, discoverAgents }
    );
    expect(offer?.offered).toEqual([]);
    expect(offer?.refused.map((entry) => entry.reason)).toEqual(['tool-disabled', 'tool-disabled']);
    expect(resolveProfile).not.toHaveBeenCalled();
  });

  it('honours a per-command switch, and only on that command', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    const config = {
      subagents: specs,
      commands: { ask: { builtInTools: { gth_subagent: { enabled: false } } } },
    } as never;
    const onAsk = await planSubagentOffer(config, 'ask', {
      overrides: {},
      resolveProfile,
      discoverAgents,
    });
    const onCode = await planSubagentOffer(config, 'code', {
      overrides: {},
      resolveProfile,
      discoverAgents,
    });
    expect(onAsk?.offered).toEqual([]);
    expect(onCode?.offered).toHaveLength(2);
  });

  it('an array-form builtInTools that does not list the tool leaves it on (declaring is the opt-in)', async () => {
    const { planSubagentOffer } = await import('#src/core/subagentOffer.js');
    const offer = await planSubagentOffer(
      { subagents: specs, builtInTools: ['gth_grep'] },
      'code',
      { overrides: {}, resolveProfile, discoverAgents }
    );
    expect(offer?.offered).toHaveLength(2);
  });

  it('describes each reason in one line naming the subagent and the scope', async () => {
    const { describeSubagentRefusal } = await import('#src/core/subagentOffer.js');
    const spec = { name: 'searcher', profile: 'flash' };
    expect(
      describeSubagentRefusal(
        { spec, reason: 'profile-not-found', detail: 'boom' },
        'the ask command'
      )
    ).toBe(
      'Subagent "searcher" is not available to the ask command: its profile "flash" could not be loaded (boom).'
    );
    expect(describeSubagentRefusal({ spec, reason: 'not-available' }, 'this run')).toContain(
      'sets availableAsSubagent to false'
    );
    expect(describeSubagentRefusal({ spec, reason: 'tool-disabled' }, 'this run')).toContain(
      'switched off in builtInTools'
    );
    expect(describeSubagentRefusal({ spec, reason: 'not-bound' }, 'this run')).toContain(
      'does not bind the gth_subagent tool'
    );
  });
});
