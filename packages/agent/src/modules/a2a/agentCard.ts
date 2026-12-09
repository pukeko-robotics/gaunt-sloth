/**
 * GS2-76 — a config's identity as an A2A 1.0 `AgentCard`, and whether it may be spawned as a
 * subagent. GS2-25's `gth_subagent` calls these with the CHILD profile's resolved config and the
 * PARENT's `subagents` entry for it.
 *
 * ## How config's card maps to the SDK type
 *
 * Config holds the card in its JSON (ProtoJSON, camelCase) form — the document served at
 * `/.well-known/agent-card.json` — validated at load by `agentCardSchema` in core. The SDK's
 * `AgentCard` is the ts-proto model of the same message, and it differs in three ways:
 *
 * - every scalar and list is present (an unset string is `''`, an unset list `[]`), where JSON omits
 *   them;
 * - a message-typed field such as `provider` or `capabilities` is a required key whose value may be
 *   `undefined`, where JSON omits the key;
 * - a `oneof` (a security scheme, an OAuth flow) is `{ $case, value }`, where JSON is an object
 *   holding exactly one named key.
 *
 * {@link toSdkAgentCard} converts with the SDK's own codec, `AgentCard.fromJSON`, at that boundary.
 * The codec is not a validator: it defaults anything missing and never rejects, which is why the
 * validation is core's zod schema and this conversion runs only on a card that passed it.
 *
 * ## What the compile-time conformance check guards against
 *
 * The zod schema lives in core, where the SDK is not a dependency, so nothing at runtime ties it to
 * the SDK's model. The conformance check at the end of this file does, at build time, here where the SDK is a
 * dependency: for every message the card is built from it asserts that the config form and the SDK
 * model name the same fields, in both directions, with a `oneof` compared by its `$case` names. An
 * SDK bump that adds, renames or removes a card field, or a schema edit that misspells one, then
 * fails `pnpm run build` instead of silently dropping that field in `fromJSON` (which ignores keys
 * it does not know) or refusing a valid card. Field VALUE types are pinned by the round-trip cell
 * in `spec/agentCard.spec.ts`, which runs a full card through `fromJSON` and back.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import {
  AgentCard,
  type AgentCapabilities,
  type AgentCardSignature,
  type AgentExtension,
  type AgentInterface,
  type AgentProvider,
  type AgentSkill,
  type OAuthFlows,
  type SecurityRequirement,
  type SecurityScheme,
} from '@a2a-js/sdk';
import type { AgentCardConfig } from '@gaunt-sloth/core/config/schema.js';
import type { ProfileOwnLayer } from '@gaunt-sloth/core/config/loader.js';
import type { GthConfig, SubagentProfileSpec } from '@gaunt-sloth/core/config/types.js';
import {
  IN_PROCESS_PROTOCOL_BINDING,
  IN_PROCESS_URL_SCHEME,
} from '#src/modules/a2a/InProcessTransport.js';

/** The card `version` of a synthesised card. Nothing pins it in-process; it is required by A2A. */
export const SYNTHESISED_AGENT_CARD_VERSION = '1.0.0';

/** The tag every synthesised skill carries; A2A 1.0 requires each skill to have at least one. */
export const SYNTHESISED_SKILL_TAG = 'subagent';

/**
 * Whether a resolved profile config may be spawned as a subagent. `availableAsSubagent` defaults
 * to `true` when absent; only an explicit `false` opts out.
 */
export function isAvailableAsSubagent(config: Pick<GthConfig, 'availableAsSubagent'>): boolean {
  return config.availableAsSubagent !== false;
}

/**
 * Convert a card in config's JSON form into the SDK's `AgentCard` model, with the SDK's own codec.
 * The input must already have passed `agentCardSchema`; see the module docs.
 */
export function toSdkAgentCard(card: AgentCardConfig): AgentCard {
  return AgentCard.fromJSON(card);
}

/**
 * Build a minimal valid A2A 1.0 card, in config's JSON form, for a subagent whose profile declares
 * no `agentCard`: name and description from the parent's `subagents` entry, one skill describing
 * the same, one in-process interface, text in and out, and streaming advertised (the in-process
 * handler streams). It passes the same `agentCardSchema` a configured card does.
 */
export function synthesiseSubagentAgentCard(spec: SubagentProfileSpec): AgentCardConfig {
  const description =
    spec.description?.trim() ||
    `Gaunt Sloth subagent "${spec.name}", running the "${spec.profile}" profile.`;
  return {
    name: spec.name,
    description,
    version: SYNTHESISED_AGENT_CARD_VERSION,
    supportedInterfaces: [
      {
        url: `${IN_PROCESS_URL_SCHEME}//${encodeURIComponent(spec.name)}`,
        protocolBinding: IN_PROCESS_PROTOCOL_BINDING,
        protocolVersion: '1.0',
      },
    ],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: spec.name,
        name: spec.name,
        description,
        tags: [SYNTHESISED_SKILL_TAG],
      },
    ],
  };
}

/**
 * The `AgentCard` that represents a profile as a subagent: the card the CHILD profile's own layer
 * declares, otherwise one synthesised from the PARENT's `subagents` entry. This function never
 * reads the parent's `agentCard`.
 *
 * It takes the profile's own layer (`resolveSubagentProfileConfig` in core returns it), never the
 * merged config. The merged config is a cascade: a card in the un-profiled global config reaches
 * every profile that declares none, and that card describes the top-level agent, not a subagent.
 * The own layer includes the profile's `extends` chain and its profile-specific global file, and
 * excludes only the un-profiled global config. Its type carries a tag a `GthConfig` lacks, so the
 * merged config cannot be passed here by mistake.
 *
 * Does not check {@link isAvailableAsSubagent}: describing a profile and permitting its spawn are
 * separate questions, and the caller decides the second.
 */
export function resolveSubagentAgentCard(
  ownLayer: ProfileOwnLayer,
  spec: SubagentProfileSpec
): AgentCard {
  return toSdkAgentCard(ownLayer.agentCard ?? synthesiseSubagentAgentCard(spec));
}

// ---------------------------------------------------------------------------------------------
// Compile-time conformance between config's JSON card and the SDK's AgentCard model.
// ---------------------------------------------------------------------------------------------

/** `true` when the two key sets are equal; otherwise an object naming the keys on each side only. */
type SameKeys<Config, Sdk> = [
  Exclude<keyof Config, keyof Sdk>,
  Exclude<keyof Sdk, keyof Config>,
] extends [never, never]
  ? true
  : { configOnly: Exclude<keyof Config, keyof Sdk>; sdkOnly: Exclude<keyof Sdk, keyof Config> };

/** Fails to compile unless `T` is `true`. */
type Conforms<T extends true> = T;

/** The config-form object at an optional or required key, without `undefined`. */
type At<T, K extends keyof T> = NonNullable<T[K]>;
/** The element type of an optional or required list. */
type Item<T, K extends keyof T> = NonNullable<T[K]> extends ReadonlyArray<infer U> ? U : never;
/** The value type of an optional or required map. */
type Entry<T, K extends keyof T> = NonNullable<T[K]>[keyof NonNullable<T[K]>];

/** A ts-proto `oneof` field (`{ $case, value }`) as its `$case` names, and one arm's value. */
type OneOfCase<T> = NonNullable<T> extends { $case: infer C } ? C : never;
type OneOfArm<T, C> = Extract<NonNullable<T>, { $case: C }> extends { value: infer V } ? V : never;

type ConfigScheme = Entry<AgentCardConfig, 'securitySchemes'>;
type ConfigFlows = At<At<ConfigScheme, 'oauth2SecurityScheme'>, 'flows'>;
type SdkScheme = SecurityScheme['scheme'];
type SdkFlow = OAuthFlows['flow'];

/**
 * The compile-time conformance check described in the module docs. It carries no value and is
 * never referenced: `tsc` checks each `Conforms<…>` constraint where it is written, and an entry
 * whose pair stops agreeing fails the build with the drifting key names. The leading underscore is
 * the lint convention for a deliberately unreferenced name, and keeping it unexported keeps these
 * helper types out of the published API.
 */
type _AgentCardConfigConformance = [
  Conforms<SameKeys<AgentCardConfig, AgentCard>>,
  Conforms<SameKeys<Item<AgentCardConfig, 'supportedInterfaces'>, AgentInterface>>,
  Conforms<SameKeys<At<AgentCardConfig, 'provider'>, AgentProvider>>,
  Conforms<SameKeys<At<AgentCardConfig, 'capabilities'>, AgentCapabilities>>,
  Conforms<SameKeys<Item<At<AgentCardConfig, 'capabilities'>, 'extensions'>, AgentExtension>>,
  Conforms<SameKeys<Item<AgentCardConfig, 'skills'>, AgentSkill>>,
  Conforms<SameKeys<Item<AgentCardConfig, 'signatures'>, AgentCardSignature>>,
  Conforms<SameKeys<Item<AgentCardConfig, 'securityRequirements'>, SecurityRequirement>>,
  Conforms<
    SameKeys<
      Entry<Item<AgentCardConfig, 'securityRequirements'>, 'schemes'>,
      SecurityRequirement['schemes'][string]
    >
  >,
  Conforms<SameKeys<ConfigScheme, Record<OneOfCase<SdkScheme>, unknown>>>,
  Conforms<
    SameKeys<At<ConfigScheme, 'apiKeySecurityScheme'>, OneOfArm<SdkScheme, 'apiKeySecurityScheme'>>
  >,
  Conforms<
    SameKeys<
      At<ConfigScheme, 'httpAuthSecurityScheme'>,
      OneOfArm<SdkScheme, 'httpAuthSecurityScheme'>
    >
  >,
  Conforms<
    SameKeys<At<ConfigScheme, 'oauth2SecurityScheme'>, OneOfArm<SdkScheme, 'oauth2SecurityScheme'>>
  >,
  Conforms<
    SameKeys<
      At<ConfigScheme, 'openIdConnectSecurityScheme'>,
      OneOfArm<SdkScheme, 'openIdConnectSecurityScheme'>
    >
  >,
  Conforms<
    SameKeys<At<ConfigScheme, 'mtlsSecurityScheme'>, OneOfArm<SdkScheme, 'mtlsSecurityScheme'>>
  >,
  Conforms<SameKeys<ConfigFlows, Record<OneOfCase<SdkFlow>, unknown>>>,
  Conforms<SameKeys<At<ConfigFlows, 'authorizationCode'>, OneOfArm<SdkFlow, 'authorizationCode'>>>,
  Conforms<SameKeys<At<ConfigFlows, 'clientCredentials'>, OneOfArm<SdkFlow, 'clientCredentials'>>>,
  Conforms<SameKeys<At<ConfigFlows, 'implicit'>, OneOfArm<SdkFlow, 'implicit'>>>,
  Conforms<SameKeys<At<ConfigFlows, 'password'>, OneOfArm<SdkFlow, 'password'>>>,
  Conforms<SameKeys<At<ConfigFlows, 'deviceCode'>, OneOfArm<SdkFlow, 'deviceCode'>>>,
];

/**
 * GS2-25 — fails to compile if a merged `GthConfig` ever becomes assignable to the own layer
 * {@link resolveSubagentAgentCard} takes, which would let the cascade's inherited card through.
 * Spec files are not type-checked by any gate, so the guard lives here, where `pnpm run build` is.
 */
type _MergedConfigIsNotAnOwnLayer = Conforms<GthConfig extends ProfileOwnLayer ? false : true>;
