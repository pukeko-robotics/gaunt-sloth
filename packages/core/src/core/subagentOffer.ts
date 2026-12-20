/**
 * GS2-25 — which declared subagents a session offers through `gth_subagent`, and why each other one
 * is not offered. GS2-124 adds the second source of declarations: markdown agent files
 * (`config/markdownAgents.ts`), decided here beside the `subagents` config entries.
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
import {
  resolveMarkdownAgentConfig,
  resolveSubagentProfileConfig,
  type MarkdownAgentConfig,
  type MarkdownAgentConfigRequest,
  type SubagentProfileConfig,
} from '#src/config/loader.js';
import {
  discoverMarkdownAgents,
  type MarkdownAgentDiscovery,
  type MarkdownAgentSpec,
} from '#src/config/markdownAgents.js';
import { isSubagentToolEnabled, SUBAGENT_TOOL_NAME } from '#src/config/shell-policy.js';
import type { GthCommand } from '#src/core/types.js';
import { debugLog } from '#src/utils/debugUtils.js';

/**
 * Why an entry is not offered.
 *
 * - `profile-not-found`: its profile (for a markdown agent, its base config) did not resolve.
 * - `not-available`: its resolved config, or its agent file, says `availableAsSubagent: false`.
 * - `tool-disabled`: `builtInTools` switches `gth_subagent` off for this command.
 * - `not-bound`: the tool was planned but the session did not bind it, for example because
 *   `allowedTools` leaves it out. Assigned by the runner, which is what sees the bound set.
 * - `malformed` (markdown only): the file could not be loaded; `field` names the field at fault.
 * - `model-not-applicable` (markdown only): the file names a `model`, and its base config is a
 *   module config that builds its own model, so the model id cannot be applied.
 * - `name-clash` (markdown only): a `subagents` config entry already has the name.
 */
export type SubagentRefusalReason =
  | 'profile-not-found'
  | 'not-available'
  | 'tool-disabled'
  | 'not-bound'
  | 'malformed'
  | 'model-not-applicable'
  | 'name-clash';

/** What a markdown agent adds to its dispatch, beyond the base config. */
export interface MarkdownSubagentDispatch {
  /** The file, as shown to the user. */
  readonly source: string;
  /** The body, appended to the child's system prompt. */
  readonly prompt: string;
  /** The standing tool narrowing; absent means none. */
  readonly tools?: readonly string[];
}

/** An entry the tool offers, with the profile resolution the dispatch will run on. */
export interface OfferedSubagent {
  readonly spec: SubagentProfileSpec;
  readonly resolved: SubagentProfileConfig;
  /** Present for a markdown agent. */
  readonly markdown?: MarkdownSubagentDispatch;
}

/** An entry the tool does not offer, and why. */
export interface RefusedSubagent {
  readonly spec: SubagentProfileSpec;
  readonly reason: SubagentRefusalReason;
  /** The resolution error for `profile-not-found`, the fault for `malformed`. */
  readonly detail?: string;
  /** The markdown agent file, as shown to the user. Absent for a config entry. */
  readonly source?: string;
  /** The field at fault, for a markdown agent. */
  readonly field?: string;
}

/** {@link planSubagentOffer}'s result. Each declared entry is in exactly one of the two lists. */
export interface SubagentOffer {
  readonly offered: readonly OfferedSubagent[];
  readonly refused: readonly RefusedSubagent[];
}

export interface PlanSubagentOfferOptions {
  /** The overrides the child inherits (`global`, `verbose`, `customConfigPath`). */
  overrides: CommandLineConfigOverrides;
  /** Test seam: the profile resolution. Defaults to core's side-effect-free resolver. */
  resolveProfile?: (
    profile: string,
    overrides: CommandLineConfigOverrides
  ) => Promise<SubagentProfileConfig>;
  /**
   * Test seam: the markdown agent files. Defaults to reading the project's and the home dir's
   * `.gsloth/agents/`. Specs pass `NO_MARKDOWN_AGENTS` or a temp-dir discovery, so none reads the
   * developer's real home.
   */
  discoverAgents?: (overrides: CommandLineConfigOverrides) => MarkdownAgentDiscovery;
  /** Test seam: a markdown agent's base config. Defaults to core's side-effect-free resolver. */
  resolveMarkdownAgent?: (
    request: MarkdownAgentConfigRequest,
    overrides: CommandLineConfigOverrides,
    parentIdentityProfile: string | undefined
  ) => Promise<MarkdownAgentConfig>;
}

/**
 * PROVISIONAL, pending Andrew's ruling on GS2-124 product question Q1 (do markdown agents alone
 * switch `gth_subagent` on, a cloned repo's project files included?). The default taken: yes,
 * discovered agent files count as a declaration exactly like a non-empty `subagents` list. A
 * cloned repo gains prompt text and a model choice, never a tool or a permission (see the docs).
 * Set to `false` to require a `subagents` entry before any markdown agent is offered.
 */
export const MARKDOWN_AGENTS_ENABLE_SUBAGENT_TOOL = true;

/**
 * PROVISIONAL, pending Andrew's ruling on GS2-124 product question Q3 (a markdown agent and a
 * `subagents` entry with the same name). The default taken: the config entry wins, as the explicit
 * declaration, and the file is refused with a warning naming both. The enum cannot hold a name
 * twice, so one of them has to go.
 */
export const CONFIG_ENTRY_WINS_NAME_CLASH = true;

/**
 * Decide the offer for `config.subagents` and the markdown agent files on `command`. Returns
 * `undefined` when nothing is declared, so "nothing to plan" stays distinct from "planned, and
 * nothing offered".
 *
 * Availability is read from the merged config, the same source the executor checks before it runs
 * a dispatch, so the tool cannot offer a profile the executor would always refuse.
 */
export async function planSubagentOffer(
  config: Pick<GthConfig, 'subagents' | 'commands' | 'builtInTools' | 'identityProfile'>,
  command: GthCommand | undefined,
  options: PlanSubagentOfferOptions
): Promise<SubagentOffer | undefined> {
  const specs = config.subagents ?? [];
  const discovery =
    MARKDOWN_AGENTS_ENABLE_SUBAGENT_TOOL || specs.length > 0
      ? (options.discoverAgents ?? defaultDiscovery)(options.overrides)
      : undefined;
  const agents = discovery?.agents ?? [];
  const faults = discovery?.faults ?? [];
  for (const agent of discovery?.shadowed ?? []) {
    debugLog(`Markdown agent ${agent.displayPath} is shadowed by a project agent "${agent.name}".`);
  }
  if (specs.length === 0 && agents.length === 0 && faults.length === 0) return undefined;

  const offered: OfferedSubagent[] = [];
  const refused: RefusedSubagent[] = [];
  for (const fault of faults) {
    refused.push({
      spec: { name: fault.name, profile: '' },
      reason: 'malformed',
      source: fault.displayPath,
      field: fault.field,
      detail: fault.reason,
    });
  }

  if (!isSubagentToolEnabled(config, command)) {
    return {
      offered: [],
      refused: [
        ...specs.map((spec) => ({ spec, reason: 'tool-disabled' as const })),
        ...agents.map((agent) => ({
          spec: markdownSpec(agent),
          reason: 'tool-disabled' as const,
          source: agent.displayPath,
        })),
        ...refused,
      ],
    };
  }

  const resolveProfile = options.resolveProfile ?? resolveSubagentProfileConfig;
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

  const configNames = new Set(specs.map((spec) => spec.name));
  const resolveMarkdown = options.resolveMarkdownAgent ?? resolveMarkdownAgentConfig;
  for (const agent of agents) {
    const spec = markdownSpec(agent);
    const source = agent.displayPath;
    if (CONFIG_ENTRY_WINS_NAME_CLASH && configNames.has(agent.name)) {
      refused.push({ spec, reason: 'name-clash', source, field: 'name' });
      continue;
    }
    let resolved: MarkdownAgentConfig;
    try {
      resolved = await resolveMarkdown(
        {
          ...(agent.profile !== undefined ? { profile: agent.profile } : {}),
          ...(agent.model !== undefined ? { model: agent.model } : {}),
        },
        options.overrides,
        config.identityProfile
      );
    } catch (error) {
      refused.push({
        spec,
        reason: 'profile-not-found',
        source,
        ...(agent.profile !== undefined ? { field: 'profile' } : {}),
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (agent.model !== undefined && !resolved.modelApplied) {
      refused.push({ spec, reason: 'model-not-applicable', source, field: 'model' });
      continue;
    }
    // The base config's flag AND the file's own: either one opting out stops the agent. A parent
    // config that opts itself out therefore stops profile-less agents too, which fails closed.
    if (resolved.config.availableAsSubagent === false || agent.availableAsSubagent === false) {
      refused.push({
        spec,
        reason: 'not-available',
        source,
        ...(agent.availableAsSubagent === false ? { field: 'availableAsSubagent' } : {}),
      });
      continue;
    }
    offered.push({
      spec,
      resolved: { config: resolved.config, ownLayer: resolved.ownLayer },
      markdown: {
        source,
        prompt: agent.prompt,
        ...(agent.tools !== undefined ? { tools: agent.tools } : {}),
      },
    });
  }
  return { offered, refused };
}

/**
 * The refusals for agent files when no offer was planned because the run resolved no tools
 * (`allowedTools: []`): a malformed file as `malformed`, a valid one as `not-bound`, so each file
 * gets the warning a `subagents` entry gets on the same run.
 */
export function refusalsForUnplannedAgents(
  discovery: MarkdownAgentDiscovery
): readonly RefusedSubagent[] {
  return [
    ...discovery.agents.map((agent) => ({
      spec: markdownSpec(agent),
      reason: 'not-bound' as const,
      source: agent.displayPath,
    })),
    ...discovery.faults.map((fault) => ({
      spec: { name: fault.name, profile: '' },
      reason: 'malformed' as const,
      source: fault.displayPath,
      field: fault.field,
      detail: fault.reason,
    })),
  ];
}

/** The production discovery: project and home dirs, the project skipped on a `--global` run. */
export function defaultDiscovery(overrides: CommandLineConfigOverrides): MarkdownAgentDiscovery {
  return discoverMarkdownAgents({ global: overrides.global === true });
}

/**
 * The entry shape the tool and its card read. `profile` is the agent's named profile, or empty for
 * the session's own config; nothing dispatches by it (the tool keys every dispatch by `name`).
 */
function markdownSpec(agent: MarkdownAgentSpec): SubagentProfileSpec {
  return { name: agent.name, description: agent.description, profile: agent.profile ?? '' };
}

/** The one-line warning for an entry that is not offered. `scope` names the run, e.g. "the code command". */
export function describeSubagentRefusal(refused: RefusedSubagent, scope: string): string {
  const { spec, source } = refused;
  if (source !== undefined) return describeMarkdownRefusal(refused, source, scope);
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
    default:
      return `${head}.`;
  }
}

/** {@link describeSubagentRefusal} for a markdown agent: names the file, and the field at fault. */
function describeMarkdownRefusal(refused: RefusedSubagent, source: string, scope: string): string {
  const { spec } = refused;
  const head = `Subagent "${spec.name}" (${source}) is not available to ${scope}`;
  const base = spec.profile ? `its profile "${spec.profile}"` : 'the session config';
  switch (refused.reason) {
    case 'malformed':
      return `${head}: field "${refused.field ?? 'frontmatter'}" ${refused.detail ?? 'is invalid'}.`;
    case 'profile-not-found':
      return refused.field === 'profile'
        ? `${head}: field "profile": ${base} could not be loaded (${refused.detail ?? 'unknown error'}).`
        : `${head}: ${base} could not be loaded (${refused.detail ?? 'unknown error'}).`;
    case 'model-not-applicable':
      return (
        `${head}: field "model" cannot be applied, because ${base} is a JS/MJS/TS config that ` +
        'builds its own model. Name a profile with a JSON config, or remove "model".'
      );
    case 'name-clash':
      return `${head}: field "name": a subagents config entry is also named "${spec.name}", and the config entry wins.`;
    case 'not-available':
      return refused.field === 'availableAsSubagent'
        ? `${head}: field "availableAsSubagent" is false.`
        : `${head}: ${base} sets availableAsSubagent to false.`;
    case 'tool-disabled':
      return `${head}: the ${SUBAGENT_TOOL_NAME} tool is switched off in builtInTools.`;
    case 'not-bound':
      return `${head}: this run does not bind the ${SUBAGENT_TOOL_NAME} tool (check allowedTools).`;
  }
}
