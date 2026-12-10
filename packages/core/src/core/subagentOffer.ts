/**
 * GS2-25 — which declared `subagents` entries a session offers through `gth_subagent`, and why each
 * other one is not offered.
 *
 * This is the ONE decision behind two things: whether the tool is built and what its enum holds
 * (the agent package's resolvers), and the per-entry warnings the runner prints (`GthAgentRunner`).
 * Kept as one function so a warning can never name an entry the tool offers, or stay silent about
 * one it does not.
 *
 * @module
 */
import type { GthConfig, SubagentProfileSpec } from '#src/config/types.js';
import type { CommandLineConfigOverrides } from '#src/config/types.js';
import { resolveSubagentProfileConfig, type SubagentProfileConfig } from '#src/config/loader.js';
import { isSubagentToolEnabled, SUBAGENT_TOOL_NAME } from '#src/config/shell-policy.js';
import type { GthCommand } from '#src/core/types.js';

/**
 * Why an entry is not offered.
 *
 * - `profile-not-found`: its profile did not resolve.
 * - `not-available`: its resolved config says `availableAsSubagent: false`.
 * - `tool-disabled`: `builtInTools` switches `gth_subagent` off for this command.
 * - `not-bound`: the tool was planned but the session did not bind it, for example because
 *   `allowedTools` leaves it out. Assigned by the runner, which is what sees the bound set.
 */
export type SubagentRefusalReason =
  'profile-not-found' | 'not-available' | 'tool-disabled' | 'not-bound';

/** An entry the tool offers, with the profile resolution the dispatch will run on. */
export interface OfferedSubagent {
  readonly spec: SubagentProfileSpec;
  readonly resolved: SubagentProfileConfig;
}

/** An entry the tool does not offer, and why. */
export interface RefusedSubagent {
  readonly spec: SubagentProfileSpec;
  readonly reason: SubagentRefusalReason;
  /** The resolution error, for `profile-not-found`. */
  readonly detail?: string;
}

/** {@link planSubagentOffer}'s result. Each declared entry is in exactly one of the two lists. */
export interface SubagentOffer {
  readonly offered: readonly OfferedSubagent[];
  readonly refused: readonly RefusedSubagent[];
}

export interface PlanSubagentOfferOptions {
  /** The overrides the child inherits (`global`, `verbose`). */
  overrides: CommandLineConfigOverrides;
  /** Test seam: the profile resolution. Defaults to core's side-effect-free resolver. */
  resolveProfile?: (
    profile: string,
    overrides: CommandLineConfigOverrides
  ) => Promise<SubagentProfileConfig>;
}

/**
 * Decide the offer for `config.subagents` on `command`. Returns `undefined` when no subagents are
 * declared, so "nothing to plan" stays distinct from "planned, and nothing offered".
 *
 * Availability is read from the merged config, the same source the executor checks before it runs
 * a dispatch, so the tool cannot offer a profile the executor would always refuse.
 */
export async function planSubagentOffer(
  config: Pick<GthConfig, 'subagents' | 'commands' | 'builtInTools'>,
  command: GthCommand | undefined,
  options: PlanSubagentOfferOptions
): Promise<SubagentOffer | undefined> {
  const specs = config.subagents ?? [];
  if (specs.length === 0) return undefined;
  if (!isSubagentToolEnabled(config, command)) {
    return {
      offered: [],
      refused: specs.map((spec) => ({ spec, reason: 'tool-disabled' as const })),
    };
  }
  const resolveProfile = options.resolveProfile ?? resolveSubagentProfileConfig;
  const offered: OfferedSubagent[] = [];
  const refused: RefusedSubagent[] = [];
  for (const spec of specs) {
    let resolved: SubagentProfileConfig;
    try {
      resolved = await resolveProfile(spec.profile, options.overrides);
    } catch (error) {
      refused.push({
        spec,
        reason: 'profile-not-found',
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (resolved.config.availableAsSubagent === false) {
      refused.push({ spec, reason: 'not-available' });
      continue;
    }
    offered.push({ spec, resolved });
  }
  return { offered, refused };
}

/** The one-line warning for an entry that is not offered. `scope` names the run, e.g. "the code command". */
export function describeSubagentRefusal(refused: RefusedSubagent, scope: string): string {
  const { spec } = refused;
  const head = `Subagent "${spec.name}" is not available to ${scope}`;
  switch (refused.reason) {
    case 'profile-not-found':
      return `${head}: its profile "${spec.profile}" could not be loaded (${refused.detail ?? 'unknown error'}).`;
    case 'not-available':
      return `${head}: its profile "${spec.profile}" sets availableAsSubagent to false.`;
    case 'tool-disabled':
      return `${head}: the ${SUBAGENT_TOOL_NAME} tool is switched off in builtInTools.`;
    case 'not-bound':
      return `${head}: this run does not bind the ${SUBAGENT_TOOL_NAME} tool (check allowedTools).`;
  }
}
