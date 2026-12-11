/**
 * @packageDocumentation
 * Zod schema for the on-disk raw Gaunt Sloth config (`RawGthConfig`).
 *
 * This is the single source of truth for config validation and for the generated
 * JSON Schema (`packages/core/schema/gsloth-config.schema.json`). It models the
 * canonical config shape only — the deprecated aliases (`contentProvider`,
 * `requirementsProvider`, `contentProviderConfig`, `requirementsProviderConfig`)
 * are intentionally NOT part of the schema. GS2-28 (a 2.0 breaking release with NO
 * back-compat coercion) turns those deprecated shapes into HARD validation errors:
 * {@link findDeprecatedConfigIssues} detects them on the raw input BEFORE the schema
 * parse and each entry point (loader `validateRawConfigLayer`, read-side
 * {@link validateRawGthConfig}) rejects the config with a message naming the canonical
 * replacement + migration path. Detection runs on the RAW input on purpose: zod's
 * per-command `z.object` strips unknown keys, so a nested `commands.*.contentProvider`
 * would vanish before any schema-embedded check could see it.
 *
 * Design notes:
 * - The top-level object is a `z.looseObject` so unknown keys PASS THROUGH
 *   (they are neither stripped nor a hard failure). The loader separately diffs
 *   present-vs-known top-level keys ({@link findUnknownTopLevelKeys}) to warn about
 *   likely typos without failing. That typo-tolerance is deliberate: only the KNOWN
 *   deprecated names ({@link findDeprecatedConfigIssues}) hard-fail; a genuine typo
 *   (e.g. `pulrequest`) still only warns.
 * - Every field is optional. The schema validates the *shape/type of what is
 *   present*, not requiredness. In particular `llm` is optional so the loader's
 *   existing "must at least define llm.type" checks remain the authority on llm
 *   validity (and keep emitting their established messages).
 * - Runtime-object-bearing fields (`tools`, `middleware`, `mcpServers`,
 *   `builtInToolsConfig`) are modelled permissively because JS/MJS
 *   `configure()` returns live instances/objects there. `a2aAgents` entries are
 *   loose objects: their known keys are typed and any others pass through.
 *
 * The exported {@link @gaunt-sloth/core!config/types.RawGthConfig | RawGthConfig}/{@link @gaunt-sloth/core!config/types.GthConfig | GthConfig} interfaces in `config.ts`
 * remain the public type surface; the `z.infer` here ({@link RawGthConfigInput})
 * is additive and legitimately differs (no deprecated fields).
 */
import { z } from 'zod';
import { TOOL_RESULT_CONTENT_CAP } from '#src/core/runStats.js';

// `constants.ts` is a plain, import-free string module, so this does NOT compromise the purity
// this file depends on (it feeds `z.toJSONSchema` and must stay cwd/fs-independent).
import { GSLOTH_DIR, GSLOTH_SETTINGS_DIR } from '#src/constants.js';
// `tokenBudget.ts` is likewise import-free and pure, for the same reason: this file feeds
// `z.toJSONSchema` and must stay cwd/fs-independent.
import { parseTokenBudget, TOKEN_BUDGET_FORMS, TokenBudgetError } from '#src/config/tokenBudget.js';

const filesystemSchema = z.union([z.array(z.string()), z.enum(['all', 'read', 'none'])]);

/**
 * TLS trust for outbound HTTPS (MCP servers over `http` transport, and — because the mechanism is
 * a process-global undici dispatcher — every other `fetch`, including LLM provider calls). Lets a
 * config point Node's `fetch` at a private/corporate CA without prepending `NODE_EXTRA_CA_CERTS`
 * on every invocation (that env var is read once at Node startup and can't be set from config).
 */
const tlsSchema = z.object({
  // Extra CA cert file(s) to TRUST in ADDITION to Node's built-in roots. Paths resolve
  // relative-to-project (or `~`/absolute). Additive — this never removes a default root.
  extraCaCerts: z.array(z.string()).optional(),
  // DANGER: `false` disables TLS certificate verification for ALL outbound HTTPS this process makes
  // (not just MCP — LLM calls too). Escape hatch only; emits a loud security warning every session.
  rejectUnauthorized: z.boolean().optional(),
});

const llmConfigSchema = z.looseObject({
  type: z.string().optional(),
  model: z.string().optional(),
  configuration: z.record(z.string(), z.unknown()).optional(),
  apiKeyEnvironmentVariable: z.string().optional(),
});

const ratingConfigSchema = z.object({
  enabled: z.boolean().optional(),
  passThreshold: z.number().optional(),
  maxRating: z.number().optional(),
  minRating: z.number().optional(),
  errorOnReviewFail: z.boolean().optional(),
  timeoutMs: z.number().int().min(1).optional(),
});

const customCommandParameterSchema = z.object({
  description: z.string(),
  allow: z
    .array(z.enum(['absolute-paths', 'directory-traversal', 'shell-injection', 'null-bytes']))
    .optional(),
});

const customCommandConfigSchema = z.object({
  command: z.string(),
  description: z.string(),
  parameters: z.record(z.string(), customCommandParameterSchema).optional(),
  timeout: z.number().optional(),
});

const customToolsConfigSchema = z.record(z.string(), customCommandConfigSchema);
const customToolsOrFalseSchema = z.union([z.literal(false), customToolsConfigSchema]);

/**
 * EXT-126 — `commandEnv`: what a command Gaunt Sloth spawns receives as its environment. It covers
 * both places `gth` spawns a command, the built-in shell tool (`GthDevToolkit`) and custom tools
 * (`GthCustomToolkit`), which is why it is not a key of either `builtInTools.shell` or
 * `customTools`: one setting has to govern both, and splitting it would let the two spawn sites
 * disagree about whether a key may reach a child.
 *
 * **Top level, not per command.** Every mode — the interactive session, `exec`/`code`, and the
 * AG-UI and ACP servers — builds its tools from the same resolved config, and an operator asking
 * for isolation means it for all of them. A `commands.<command>.commandEnv` would make "is this
 * process scrubbing?" depend on which door a request came through, which is the question an
 * operator exposing a server most needs a single answer to.
 *
 * **Default off, and the risk that accepts.** Absent (or `scrubCredentials: false`), a spawned
 * command inherits the parent's credentials unchanged. Anything that prints its environment then
 * puts the operator's keys into the tool result, which is sent to the model provider and saved in
 * session history. The trade was made deliberately: always-on scrubbing broke every command that
 * composes `gth` with itself or runs a live-model gate, and it failed with a provider error about
 * the wrong layer. An operator who wants isolation turns scrubbing on and names what may pass.
 *
 * **Credentials only.** The synthesised `NODE_ENV` the CLI sets for its own renderer is dropped
 * from every spawned command in every configuration; this setting cannot bring it back.
 *
 * Defaulted at the read site (`resolveCommandEnvPolicy` in the agent package), not with a
 * `.default()` here and not in `DEFAULT_CONFIG`, so the effective-config snapshot does not churn
 * for users who never set it. A strict object on purpose: a misspelt `scrubCredential: true` would
 * otherwise be stripped in silence, and the operator who opted into isolation would not get it.
 * `passthrough` rejects `*` and `?` for the same reason — names are exact, and a pattern that
 * matched nothing would fail open without a word.
 */
const commandEnvSchema = z
  .strictObject({
    scrubCredentials: z.boolean().optional(),
    passthrough: z
      .array(
        z
          .string()
          .min(1, 'commandEnv.passthrough entries must be non-empty variable names.')
          .refine(
            (name) => !/[*?]/.test(name),
            'commandEnv.passthrough takes exact variable names; wildcards (* or ?) are not ' +
              'supported, so list each variable by name.'
          )
      )
      .optional(),
  })
  .meta({
    description:
      'Environment of commands Gaunt Sloth spawns (the shell tool and custom tools). ' +
      'scrubCredentials (default false) removes variables whose names end in KEY, TOKEN, SECRET, ' +
      'PASSWORD, PASSWD or CREDENTIALS, plus known cloud credentials; passthrough lists exact ' +
      'names kept when scrubbing is on. With the default, a printed environment reaches the ' +
      'model provider and session history.',
  });

/**
 * CFG-68 — the `binaryFormats` types an attachment can actually be DELIVERED in.
 *
 * `video` and `binary` are deliberately absent. `@langchain/core`'s
 * `convertToProviderContentBlock` dispatches `text`, `image`, `audio` and `file` and throws for
 * every other block type, so those two named a format with **no working path on any provider**:
 * the config validated, `gth_read_binary` read the file, and the run then died at the provider
 * boundary with a message naming a LangChain block type rather than the file the user attached.
 * A value that cannot work anywhere is refused here, at the path the user wrote it.
 *
 * **Exported so the injection boundary can refuse the same set rather than a second copy of it.**
 * `binaryContentInjectionMiddleware` imports this tuple: config validation is the gate a user
 * meets, but the middleware's format type comes off the `gth_read_binary` result STRING, built from
 * a `GthConfig` an embedder can construct in code without any loader having validated it. That
 * second refusal is a tripwire, correctly placed rather than widely load-bearing — but two
 * hand-written lists would drift, and the one that drifted would be the one deciding whether a
 * request is built.
 */
export const DELIVERABLE_BINARY_FORMAT_TYPES = ['image', 'file', 'audio'] as const;

/**
 * CFG-68 — why a `binaryFormats` entry naming any other type is refused, in the user's terms.
 *
 * One function because the same sentence has to come from two places: the enum below, and
 * {@link findUndeliverableBinaryFormatIssues}, which is what actually reaches the user (see its
 * docblock for the union collapse that makes the enum's own message unreachable).
 */
export function undeliverableBinaryFormatMessage(type: unknown): string {
  const vocabulary = DELIVERABLE_BINARY_FORMAT_TYPES.join(', ');
  return (
    `${JSON.stringify(type)} is not a binary format type any model provider can receive. ` +
    `Attachments reach a model as ${vocabulary}; a block of any other type is rejected when the ` +
    `request is built — on every provider, after the file has already been read. Use one of ` +
    `${vocabulary}, or remove the entry.`
  );
}

/**
 * CFG-74 — why a `binaryFormats` entry whose `type` is missing, or is not a string at all, is
 * refused. The sentence above assumes a string was written and argues about its value; these are
 * the two shapes where there is no value to argue about, so they get a sentence that names the
 * shape instead. Reaches the user through {@link findUndeliverableBinaryFormatIssues}, for the
 * same reason that one does: the union around the field would otherwise report the key alone.
 */
export function malformedBinaryFormatTypeMessage(type: unknown): string {
  const vocabulary = DELIVERABLE_BINARY_FORMAT_TYPES.join(', ');
  if (type === undefined) {
    return `missing — every binaryFormats entry names its type as one of ${vocabulary}.`;
  }
  return (
    `${describeRawValue(type)} is not a string — a binaryFormats type is one of ${vocabulary}, ` +
    `written as a string.`
  );
}

/**
 * The value as the user wrote it, for the sentence saying it is not a string. Primitives and arrays
 * render as their JSON, which is what a config file holds. Two shapes deliberately do not: a
 * non-finite number renders as `NaN` / `Infinity` rather than JSON's `null`, which names a value the
 * user never wrote; and an object renders by shape, because its JSON is never what was written, can
 * run to pages, and — for a `Date`, a `URL`, a `String` wrapper, anything with a string-returning
 * `toJSON` — would put a quoted string inside a sentence that says there is none. Where JSON cannot
 * render at all (a bigint throws; a function or symbol stringifies to `undefined`) the typeof is
 * the description. Only a `.js`/`.mjs`/`.ts` config can carry any of these; JSON cannot.
 */
function describeRawValue(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const ctor = (value as { constructor?: { name?: unknown } }).constructor;
    const name = ctor !== undefined && typeof ctor.name === 'string' ? ctor.name : '';
    return name !== '' && name !== 'Object' ? `an object (${name})` : 'an object';
  }
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    return typeof value;
  }
}

const binaryFormatConfigSchema = z.object({
  type: z.enum(DELIVERABLE_BINARY_FORMAT_TYPES, {
    error: (issue) => undeliverableBinaryFormatMessage(issue.input),
  }),
  extensions: z.array(z.string()),
  maxSize: z.number().optional(),
  mimeTypes: z.record(z.string(), z.string()).optional(),
});
const binaryFormatsSchema = z.union([z.literal(false), z.array(binaryFormatConfigSchema)]);

/**
 * CFG-27 — the five rungs of the approvals ladder, as the schema sees them. Kept as a literal
 * tuple here (rather than imported from `shell-policy.ts`) so the schema module stays the single
 * pre-parse source of truth for what the config channel accepts; `APPROVAL_RUNGS` in
 * `shell-policy.ts` is the runtime twin and `configSchema.spec.ts` pins the two together.
 */
const APPROVAL_RUNG_VALUES = ['manual', 'write', 'assisted', 'auto', 'bypass'] as const;

/**
 * The rung names as an error message lists them. Derived from {@link APPROVAL_RUNG_VALUES} rather
 * than written out again at each site: four messages below enumerate the ladder, and a hand-copied
 * list is exactly what goes stale when a rung is renamed — the failure mode being that a config
 * error names values the schema no longer accepts.
 */
const APPROVAL_RUNG_LIST = APPROVAL_RUNG_VALUES.join(', ');

/**
 * GS2-93 — the three rungs `output.header` accepts, in increasing verbosity: `none` opens a run
 * with nothing at all (including the review attribution), `compact` with one attribution line, and
 * `debug` with the full technical preamble. `compact` is the default, so an unset key opens with
 * the single run-header line and the preamble is opt-in.
 */
export const OUTPUT_HEADER_RUNGS = ['none', 'compact', 'debug'] as const;

/** The run-header rung, as a type. The read-site default is `compact`. */
export type GthOutputHeaderRung = (typeof OUTPUT_HEADER_RUNGS)[number];

/**
 * EXT-117 — the commands an ACP (editor) session may be resolved under, as `acp.mode`. Both are
 * existing members of `GthCommand`, which is the whole point of the key: the value is a command the
 * tool-gating branches already understand rather than a new one they would each have to learn. The
 * read-site default is `code` ({@link @gaunt-sloth/core!config/types.GthConfig.acp | GthConfig.acp}).
 */
export const ACP_SESSION_MODES = ['chat', 'code'] as const;

/** The command an ACP session resolves under, as a type. The read-site default is `code`. */
export type GthAcpSessionMode = (typeof ACP_SESSION_MODES)[number];

/**
 * The message a rejected `output.header` carries.
 *
 * The key was a boolean before it was a ladder, and 2.0 has NO back-compat coercion — a boolean is
 * a hard validation failure exactly as `rating: false` and the retired approval modes are. What
 * makes that survivable is that the error names the rung that replaces the value the user actually
 * wrote, rather than only listing the vocabulary: someone who wrote `false` wanted silence and is
 * told `none`, someone who wrote `true` wanted the preamble and is told `debug`.
 *
 * Neither branch names the key. Every renderer of this message puts it behind the issue's path
 * (`formatIssueLines`, so `  - output.header: …`), and the path here is always exactly
 * `output.header` — repeating it in the sentence only stutters.
 */
function describeBadHeaderRung(issue: { input: unknown }): string {
  if (typeof issue.input === 'boolean') {
    return (
      `no longer a boolean: it is one of ${OUTPUT_HEADER_RUNGS.join(', ')}. ` +
      `Use "${issue.input ? 'debug' : 'none'}" instead of ${issue.input}.`
    );
  }
  return (
    `${JSON.stringify(issue.input)} is not a run-header rung — the rungs are ` +
    `${OUTPUT_HEADER_RUNGS.join(', ')}.`
  );
}

/**
 * The message a rejected `output.resumeHint` carries — the twin of `describeBadHeaderRung`, with its
 * own noun, because the continue hint is not a run header. A boolean names the rung it meant.
 */
function describeBadResumeHintRung(issue: { input: unknown }): string {
  if (typeof issue.input === 'boolean') {
    return (
      `not a boolean: it is one of ${OUTPUT_HEADER_RUNGS.join(', ')}. ` +
      `Use "${issue.input ? 'compact' : 'none'}" instead of ${issue.input}.`
    );
  }
  return (
    `${JSON.stringify(issue.input)} is not a resume-hint rung — the rungs are ` +
    `${OUTPUT_HEADER_RUNGS.join(', ')}.`
  );
}

/**
 * [[EXT-178]] — the rungs of the end-of-run recap, the short paragraph a run prints when it ends
 * **without** an error.
 *
 * Three rungs rather than a boolean, and that is the node's own "banner nobody reads" constraint
 * answered in the schema rather than left to the user:
 *
 * - `off` — never. The default; see `DEFAULT_RUN_RECAP_RUNG` for why an unconfigured install does
 *   not spend a model call per turn.
 * - `outstanding` — only where the run's own checklist says work is left. The recap then fires
 *   exactly where the silence was costing something, and a clean run stays clean.
 * - `always` — every clean stop. The full feature: a recap is worth reading when nothing is wrong
 *   too, which is what separates it from a diagnostic.
 *
 * A boolean is a config error naming the rungs, exactly as `output.header` is: the middle rung is
 * the one most users want and a boolean cannot express it, so quietly accepting `true` would hand
 * them the most expensive answer without telling them the cheaper one exists.
 */
export const RUN_RECAP_RUNGS = ['off', 'outstanding', 'always'] as const;

/** One of {@link RUN_RECAP_RUNGS}. The hand-written twin lives on `GthConfig#recap`. */
export type GthRunRecapRung = (typeof RUN_RECAP_RUNGS)[number];

/**
 * The message a bad `recap` value fails with — the twin of `describeBadHeaderRung`, and worded the
 * same way for the same reason: the issue path is already printed by `formatIssueLines`, so the
 * sentence names the rungs rather than repeating `recap:`.
 *
 * A boolean gets its own arm because it is the value a user most plausibly writes — every other
 * on/off key in this config is one — and being told `true is not a recap rung` without being told
 * that `always` is the rung they meant leaves them to guess.
 */
function describeBadRecapRung(issue: { input: unknown }): string {
  if (typeof issue.input === 'boolean') {
    return (
      `not a boolean: it is one of ${RUN_RECAP_RUNGS.join(', ')}. ` +
      `Use "${issue.input ? 'always' : 'off'}" instead of ${issue.input} — and note that ` +
      '"outstanding" recaps only the runs that left work behind.'
    );
  }
  return (
    `${JSON.stringify(issue.input)} is not a recap rung — the rungs are ` +
    `${RUN_RECAP_RUNGS.join(', ')}.`
  );
}

/**
 * EXT-71 §3.1 — the **subject** axis of a rule entry, and only that: `shell` is a command, `tool`
 * a built-in or custom in-process tool, `mcpTool` a server's tool. The hand-written twin is
 * `ApprovalEntryType` in `shell-policy.ts`. What holds the two together is
 * `approvalEntrySchema.spec.ts`, where a list of `ApprovalEntry`-typed literals is parsed by this
 * schema: a value either side stops accepting fails there. That is a weaker pin than a direct
 * equality assertion — it catches a narrowing, not a widening on one side alone.
 */
export const APPROVAL_ENTRY_TYPES = ['shell', 'tool', 'mcpTool'] as const;

/**
 * EXT-71 §3.1 — the **comparison** axis of a rule entry, and only that. `exact`/`glob`/`regexp`
 * take a string pattern; `hint` takes an object over the annotation names and is valid on tool
 * subjects only (on `shell` it is a config error — see `shellEntrySchema`).
 */
export const APPROVAL_ENTRY_MATCHERS = ['exact', 'glob', 'regexp', 'hint'] as const;

/**
 * EXT-71 §3.1 / §4.7 — the four MCP `ToolAnnotations` booleans a `hint` pattern may name, and the
 * names a user may list in `approvals.mcp.*.trustAnnotations` (§4.7.1). This is the whole
 * vocabulary: an unknown name is a config error, never an ignored key, because a hint pattern that
 * quietly drops a constraint matches MORE than its author wrote, and a trust list that quietly
 * drops one reads as working while believing something else.
 *
 * **The runtime twin `TOOL_ANNOTATION_HINTS` in `shell-policy.ts` is a deliberate duplicate, and
 * the reason is layering, not oversight.** Neither file may import the other. This module must stay
 * pure and cwd/fs-independent because it feeds `z.toJSONSchema()` (see the header), and importing
 * `shell-policy.ts` would pull `core/types.js` and the whole runtime policy surface into it;
 * importing this module from there would in turn pull zod into every module that only wanted a
 * policy type. So the vocabulary is written once per layer on purpose — do not "simplify" it by
 * making one import the other. The equality assertion in `mcpApprovalsBlock.spec.ts` is what fails
 * when they drift.
 */
export const HINT_ANNOTATION_KEYS = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
] as const;

/**
 * EXT-71 §3.1 — the length cap on a `regexp` pattern, enforced when the config LOADS.
 *
 * 200 characters. The longest pattern the spec itself writes is under 40, and every rule entry
 * names one command or tool shape rather than a grammar, so 200 is an order of magnitude of
 * headroom over real use while still bounding what the matcher can ever be handed. The cap is a
 * cheap load-time bound, NOT a backtracking defence — a short pattern can backtrack
 * catastrophically too, and the run-time match budget is the separate backstop for that. What the
 * cap buys is that a pattern nobody could have read and reviewed cannot be smuggled past load.
 */
export const APPROVAL_REGEXP_MAX_LENGTH = 200;

/**
 * EXT-71 §3.1 — a `hint` pattern: an object over {@link HINT_ANNOTATION_KEYS} mapping each named
 * annotation to the boolean it must effectively hold. All named hints must match (AND within the
 * entry); hints not named are unconstrained; `false` is the spelling of negation.
 *
 * Strict, and non-empty: an empty object or an unknown name is a hard config error and **never a
 * match-everything**. `minProperties` is attached as metadata rather than being left to the
 * refinement alone so the constraint survives into the emitted JSON Schema (zod drops refinements
 * there), which is what the hosted schema channels and editor validation actually read.
 */
const hintPatternSchema = z
  .strictObject({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .meta({ minProperties: 1 })
  .refine((pattern) => Object.keys(pattern).length > 0, {
    message:
      'a hint pattern must name at least one of ' +
      HINT_ANNOTATION_KEYS.join(', ') +
      ' — an empty object is a config error, never a match-everything',
  });

/**
 * EXT-71 §3.1 — a `regexp` pattern: capped at {@link APPROVAL_REGEXP_MAX_LENGTH} and required to
 * COMPILE when the config loads, never when it first runs. Both failures name the offending
 * pattern in the message: an entry the user cannot trace back to the line they wrote is
 * indistinguishable from a bug.
 *
 * `.max()` is kept alongside the refinement so the cap emits as `maxLength` in the JSON Schema
 * (refinements do not survive `z.toJSONSchema`); the refinement is what produces the message that
 * quotes the pattern.
 */
const regexpPatternSchema = z
  .string()
  .max(APPROVAL_REGEXP_MAX_LENGTH)
  .superRefine((pattern, ctx) => {
    if (pattern.length > APPROVAL_REGEXP_MAX_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message:
          `regexp pattern ${JSON.stringify(pattern)} is ${pattern.length} characters, over the ` +
          `${APPROVAL_REGEXP_MAX_LENGTH}-character cap for an approvals rule pattern`,
      });
      return;
    }
    try {
      new RegExp(pattern);
    } catch (e) {
      ctx.addIssue({
        code: 'custom',
        message:
          `regexp pattern ${JSON.stringify(pattern)} does not compile: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      });
    }
  });

/** `rate` (§3.2) — optional on EVERY entry type, and the only optional field they all share. */
const rateField = { rate: z.boolean().optional() };

/**
 * `host` (§4.7.4) — optional on TOOL subjects only, exact-match. Forbidden on `shell`, where the
 * host is already inside the command string; the shell arms are strict objects, so writing it
 * there is an unrecognized-key error.
 */
const hostField = { host: z.string().min(1).optional() };

/**
 * EXT-71 §3.1 — a `shell` entry. `matcher` deliberately omits `hint`: a command carries no tool
 * annotations, so `{"type":"shell","matcher":"hint"}` is a discriminator error naming the three
 * matchers a command actually supports. Neither `server` nor `host` exists here.
 */
const shellEntrySchema = z.discriminatedUnion('matcher', [
  z.strictObject({
    type: z.literal('shell'),
    matcher: z.literal('exact'),
    pattern: z.string(),
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('shell'),
    matcher: z.literal('glob'),
    pattern: z.string(),
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('shell'),
    matcher: z.literal('regexp'),
    pattern: regexpPatternSchema,
    ...rateField,
  }),
]);

/** EXT-71 §3.1 — a `tool` entry: a built-in or custom in-process tool, matched on its name. */
const toolEntrySchema = z.discriminatedUnion('matcher', [
  z.strictObject({
    type: z.literal('tool'),
    matcher: z.literal('exact'),
    pattern: z.string(),
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('tool'),
    matcher: z.literal('glob'),
    pattern: z.string(),
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('tool'),
    matcher: z.literal('regexp'),
    pattern: regexpPatternSchema,
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('tool'),
    matcher: z.literal('hint'),
    pattern: hintPatternSchema,
    ...hostField,
    ...rateField,
  }),
]);

/**
 * EXT-71 §3.1 — the reserved MCP server name. `*` in an entry's `server` field means *every
 * server*, so a server actually CALLED `*` would make `{ "server": "*" }` ambiguous — it could not
 * be read as either "every server" or "that one server" without picking, and a rule whose scope
 * depends on which reading won is worse than no rule. The name is therefore refused at load.
 */
const RESERVED_MCP_SERVER_NAME = '*';

/**
 * EXT-78 §4.7.5 — the key an MCP server may be configured under, and the one spelling of that rule
 * a JSON Schema can carry. It states exactly what {@link findApprovalsGrammarIssues} refuses ahead
 * of the parse: a name of at least one character (nothing could be written about a server keyed
 * with the empty string) and any name other than `RESERVED_MCP_SERVER_NAME`.
 *
 * It is on the record's KEY so the emitted schema carries both rules as `propertyNames`
 * (`minLength` plus `pattern`). Without them the hosted channels publish a contract that accepts
 * two keys the CLI then refuses to start on, and an editor validating against that contract stays
 * silent while the error arrives from somewhere the user is not looking — the one direction they
 * cannot debug from where they are working.
 *
 * The exclusion is EXACT, matching the pre-parse check's own equality test: a longer name that
 * merely begins with the reserved one (`*-jira`) is an ordinary name and stays valid. And the
 * pre-parse check still runs first and still owns the message that explains *why* each key is
 * refused, which a JSON Schema violation can never say.
 */

/**
 * The exclusion, spelt **without lookaround**, because this pattern is published rather than merely
 * executed here.
 *
 * JSON Schema's `pattern` is nominally ECMA-262, but real validators differ and the ones built on
 * RE2 or Rust's `regex` **cannot compile a lookaround at all** — they reject the document rather
 * than mis-evaluating one keyword. A `^(?!\*$)` spelling therefore risks taking the *whole* hosted
 * schema out of service in those editors, which is a worse failure than the gap this rule closes and
 * defeats the reason the rule exists.
 *
 * Read it as: any single character that is not the reserved one, **or** any string of two or more
 * characters. Only the exact reserved name is left out, which is the pre-parse check's own equality
 * test. The empty string is excluded by `minLength` instead, which is the clearer home for it.
 *
 * **`[\s\S]` and not `.`** — `.` does not match a newline, so a `.`-based spelling refuses a key
 * containing one while the load accepts it. That is a fresh divergence in the opposite direction:
 * an editor red on a config that starts fine, i.e. this rule's own defect class, reintroduced by
 * the fix for it. Measured on `"a\nb"` and `"\n\n"`.
 *
 * The construction assumes a **single-character** reserved name — with a longer one, "not exactly
 * this string" is not expressible as one negated class. {@link mcpServerNameSchema}'s spec asserts
 * that assumption, so changing the constant fails loudly instead of silently emitting a pattern that
 * refuses the wrong set.
 */
const MCP_SERVER_NAME_PATTERN = `^([^${RESERVED_MCP_SERVER_NAME.replace(
  /[\\\]^-]/g,
  '\\$&'
)}]|[\\s\\S]{2,})$`;

const mcpServerNameSchema = z.string().min(1).regex(new RegExp(MCP_SERVER_NAME_PATTERN));

/**
 * EXT-71 §3.1 — an `mcpTool` entry. `server` is **required** here and exists nowhere else: it is
 * the user's own key in `mcpServers` (§4.7.5), the only stable, unique, user-authored identity a
 * server has. The literal `*` is reserved to mean every server, which is why a configured server
 * may not be named `*` ({@link findApprovalsGrammarIssues}).
 */
const mcpToolEntrySchema = z.discriminatedUnion('matcher', [
  z.strictObject({
    type: z.literal('mcpTool'),
    matcher: z.literal('exact'),
    server: z.string().min(1),
    pattern: z.string(),
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('mcpTool'),
    matcher: z.literal('glob'),
    server: z.string().min(1),
    pattern: z.string(),
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('mcpTool'),
    matcher: z.literal('regexp'),
    server: z.string().min(1),
    pattern: regexpPatternSchema,
    ...hostField,
    ...rateField,
  }),
  z.strictObject({
    type: z.literal('mcpTool'),
    matcher: z.literal('hint'),
    server: z.string().min(1),
    pattern: hintPatternSchema,
    ...hostField,
    ...rateField,
  }),
]);

/**
 * EXT-71 §3.1 — **one** entry in `allow`, `deny` or `escalate`. All three lists take the same
 * shape, so there is one schema and the list a rule sits in decides only what a match DOES.
 *
 * `type`, `matcher` and `pattern` are required on every arm: no field is inferred, and no entry
 * reads two ways. Every arm is a strict object, so any field the grammar does not define — a typo,
 * a `server` on a `shell` entry, a `host` on a `shell` entry — is an unrecognized-key error rather
 * than a silently-ignored key that would widen what the entry matches.
 *
 * The `id` is what makes the emitted JSON Schema hoist this union into `$defs` and reference it,
 * instead of inlining all eleven arms into each of the twenty-four places a rule list appears
 * (three lists × the root plus seven commands). That is the difference between a schema an editor loads
 * and one it chokes on, and `$ref` is the standard spelling every JSON Schema consumer already
 * understands.
 */
export const approvalEntrySchema = z
  .discriminatedUnion('type', [shellEntrySchema, toolEntrySchema, mcpToolEntrySchema])
  .meta({ id: 'ApprovalEntry' });

/** The three rule lists, keyed as they appear under `approvals` (§3, §9). */
const APPROVAL_LIST_KEYS = ['allow', 'deny', 'escalate'] as const;

/**
 * EXT-70 §4.7.1/§9.1 — `trustAnnotations`: **the hints believed from one server**, as a LIST of
 * {@link HINT_ANNOTATION_KEYS} names and never a boolean, because trusting `readOnlyHint` while
 * distrusting `openWorldHint` is a coherent position and the common one.
 *
 * An unknown name is a hard config error rather than an ignored member: a list that quietly drops
 * a name the user believed they wrote trusts LESS than they asked in one direction and reads as a
 * working config in the other, and a trust list nobody can verify from its own error output is
 * worse than none. The custom message quotes the offending value, since the path alone gives an
 * index and the user needs the word they mistyped.
 */
const trustAnnotationsSchema = z.array(
  z.enum(HINT_ANNOTATION_KEYS, {
    error: (issue) =>
      `${JSON.stringify(issue.input)} is not an MCP tool annotation. trustAnnotations names the ` +
      `hints believed from a server, and the whole vocabulary is ` +
      `${HINT_ANNOTATION_KEYS.join(', ')}.`,
  })
);

/**
 * EXT-70 §4.7/§9 — one server's entry under `approvals.mcp.servers`, and the shape `defaults`
 * takes. **Strict**: an unrecognized key is an error, so a hint list misspelt as a whole key
 * (`trustAnnotation`, `trust`) fails loudly instead of silently trusting nothing while reading as
 * though it trusted something.
 */
const mcpServerApprovalsSchema = z.strictObject({
  trustAnnotations: trustAnnotationsSchema.optional(),
});

/**
 * EXT-70 §4.7/§9 — the `approvals.mcp` block. `defaults` covers servers not named under `servers`;
 * `servers` is keyed by the user's own `mcpServers` config key (§4.7.5) and is deliberately NOT
 * checked against `mcpServers`, so policy may be written before the server it describes.
 *
 * Strict, and it stays strict: `expose` (§4.7.6) belongs to [[EXT-73]] and is not accepted here
 * until that node adds it deliberately. A permissive block would accept `expose` today, do nothing
 * with it, and leave a user believing their tools were filtered.
 */
const mcpApprovalsSchema = z.strictObject({
  defaults: mcpServerApprovalsSchema.optional(),
  servers: z.record(z.string().min(1), mcpServerApprovalsSchema).optional(),
});

/**
 * EXT-71 §3.1 — render an entry in the object form the user would write in a config file, with the
 * fields in grammar order (`type`, `server`, `matcher`, `pattern`, then the optional bounds).
 *
 * The ONE place that spelling is produced, because it is shown in two very different moments that
 * must agree: the load-time error that tells a user what to write instead of their bare string, and
 * the escalation menu's *this is what will be stored* line (§6). A grant the menu describes one way
 * and stores another is exactly the drift this design cannot afford.
 */
export function renderApprovalEntryObject(entry: {
  type: string;
  matcher: string;
  pattern: unknown;
  server?: string;
  host?: string;
  rate?: boolean;
}): string {
  const fields: [string, unknown][] = [['type', entry.type]];
  if (entry.server !== undefined) fields.push(['server', entry.server]);
  fields.push(['matcher', entry.matcher], ['pattern', entry.pattern]);
  if (entry.host !== undefined) fields.push(['host', entry.host]);
  if (entry.rate !== undefined) fields.push(['rate', entry.rate]);
  const rendered = fields.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{ ${rendered.join(', ')} }`;
}

/**
 * EXT-71 §2.3/§9.1 — render the object form of a bare string found in a rule list, so the
 * migration error shows the user the entry they should have written *for their own string*
 * rather than a generic example.
 */
export function renderApprovalEntryForString(pattern: string): string {
  return renderApprovalEntryObject({ type: 'shell', matcher: 'exact', pattern });
}

/**
 * CFG-27 — the `approvals` value: **either the rung name on its own, or an object when the extras
 * are needed** (spec §9). There are no other approvals keys.
 *
 * ```jsonc
 * { "approvals": "assisted" }
 * ```
 * ```jsonc
 * { "approvals": {
 *     "mode": "assisted",
 *     "rater": "safety-rater",                     // identity profile the rater runs under
 *     "allow":    [ { "type": "shell", "matcher": "exact", "pattern": "npm test" } ],
 *     "deny":     [ { "type": "shell", "matcher": "glob",  "pattern": "npm publish*" } ],
 *     "escalate": [ { "type": "shell", "matcher": "exact", "pattern": "terraform apply" } ]
 * } }
 * ```
 *
 * - **The scalar form is exactly sugar for `{ "mode": <value> }`** (§9.1). The union exists so the
 *   extras have a home when they are needed, not so there are two ways to say the same thing.
 * - `rater` is a **bare identity-profile name**, not an object (strict resolution, GS2-62: a name
 *   that does not resolve is a hard config error, never a silent fallback).
 * - `alignmentChecker` ([[EXT-127]]) is the same thing for the **alignment checker** — the second
 *   model, reached only when the rater has declined, that decides whether the declined command is
 *   what the user actually asked for. Same grammar and the same strict resolution; absent, the
 *   checker runs on the `rater` profile, which is applied at the read site rather than here. There
 *   is deliberately no second timeout: `raterTimeoutMs` is the budget for ONE model call and a
 *   check is one call.
 * - `raterTimeoutMs` (EXT-66) is the wall-clock budget for ONE rating call, defaulting to
 *   `RATER_DEFAULT_TIMEOUT_MS` (30s) at the read site. **It exists because 30s is a hosted-model
 *   number and a local model is knowably slower**: measured 2026-07-31, `gemma4:12b` over Ollama
 *   answered a 23-case corpus in 6.0s–114.7s, and at the fixed limit 3 of 18 calls in one run and
 *   9 of 17 in the next were cut off — so a local `auto` session degraded toward escalating
 *   everything, which is the opposite of what the rung is for. Deliberately a number the user owns
 *   rather than a provider→timeout table: a table is a guess about someone else's hardware, and
 *   the failure it causes is silent.
 * - `allow`/`deny`/`escalate` are **read-only input**: merged with the runtime stores the
 *   escalation menu writes, and never written back to config. Every entry is the §3.1 object
 *   ({@link approvalEntrySchema}); a bare string in any of the three is a hard config error whose
 *   message shows the object form of that same string ({@link findApprovalsGrammarIssues}).
 * - `escalate` is the third list (§3, §3.2): a match always asks the human, whatever the rung
 *   would have done. It takes the same entries as the other two.
 * - `mcp` (EXT-70 §4.7) holds the per-server relationship — which hints are believed from which
 *   server — keyed by the user's own `mcpServers` config key, with `defaults` for servers not
 *   named. Absent or empty `trustAnnotations` believes nothing external, which is also the default.
 * - The retired `strictness` / `allowlist` / `persistAllowlist` keys and the retired `auto` / `ask`
 *   mode values are hard migration errors naming their replacement — see `RETIRED_APPROVALS_KEYS` /
 *   `RETIRED_APPROVAL_MODES` in {@link findDeprecatedConfigIssues}. So is a NON-ARRAY `escalate`,
 *   which is the retired severity threshold rather than the new list.
 *
 * Defaults are applied at the READ site (`resolveApprovals` in `shell-policy.ts`), not in
 * DEFAULT_CONFIG, so the effective-config snapshot never churns (à la GS2-34/GS2-63).
 *
 * NOTE: "judge" is reserved for the eval grader (`gth eval --judge <profile>`) — a different
 * concept that keeps its name.
 */
const approvalsSchema = z.union([
  z.enum(APPROVAL_RUNG_VALUES),
  z.object({
    mode: z.enum(APPROVAL_RUNG_VALUES).optional(),
    rater: z.string().optional(),
    // [[EXT-127]] §9.1 — the identity profile the ALIGNMENT CHECKER runs under, in exactly the
    // shape `rater` takes: a bare name, strictly resolved. The two are separate keys because the
    // split gave them different cost profiles — the classifier is cheap and runs on every gated
    // command, the checker is reached only when the classifier has declined — so pointing the
    // checker at a larger model is the whole point of having two. Absent falls back to `rater` at
    // the read site (`resolveApprovals`), never here, so the effective-config snapshot does not
    // churn.
    alignmentChecker: z.string().optional(),
    // EXT-71 §3.1 — the three rule lists. Same entry grammar in all three; the list decides only
    // what a match DOES (§3: deny over escalate over allow).
    allow: z.array(approvalEntrySchema).optional(),
    deny: z.array(approvalEntrySchema).optional(),
    escalate: z.array(approvalEntrySchema).optional(),
    // EXT-66 — wall-clock budget (ms) for one rating call. See the note on the union above for
    // why this is a user-owned number rather than a per-provider table.
    // `.min(1)`, not `.positive()`: the latter emits `exclusiveMinimum`, a JSON-Schema draft
    // keyword this repo avoids on principle (GS2-57 — Google GenAI rejects it outright in tool
    // declarations). This schema is not a tool declaration, but one spelling everywhere is what
    // stops the wrong one being copied into somewhere that is.
    raterTimeoutMs: z.number().int().min(1).optional(),
    // EXT-70 §4.7/§9 — the per-server MCP relationship, keyed by the user's own `mcpServers` key.
    mcp: mcpApprovalsSchema.optional(),
  }),
]);

/**
 * EXT-36 — the tool-loop guard (repeated identical `(tool, args)` / no-progress detector), the
 * orthogonal sibling of GS2-36's error budget. A boolean-or-object union: `false` disables
 * it entirely; `true`/absent is warn-on defaults; the object form is fine-grained. `warn` (default
 * ON) injects a control-flow-free nudge at the threshold; `halt` (default OFF, opt-in) ends the run
 * cleanly at the threshold; `threshold` is the number of consecutive identical calls that trip it.
 * The warn-on default is applied at the read site, so this field is intentionally absent from
 * DEFAULT_CONFIG.
 */
const toolLoopGuardSchema = z.union([
  z.boolean(),
  z.object({
    warn: z.boolean().optional(),
    halt: z.boolean().optional(),
    threshold: z.number().optional(),
  }),
]);

/**
 * EXT-161 — a token budget as a user writes it: a count (`300000`), a suffixed count (`"300K"`,
 * `"0.9M"`) or a share of the model's context window (`"80%"`).
 *
 * **Validation runs the real parser rather than a second regex.** A schema pattern that merely
 * looked like the grammar would be a second implementation of it, free to drift from the one that
 * actually computes the number — and the drift would surface as a value that validates and then
 * resolves to something else. Running {@link parseTokenBudget} here means a value passes validation
 * if and only if the parser can read it, and the rejection carries the parser's own message, which
 * names the offending text.
 */
const tokenBudgetSchema = z.union([z.number(), z.string()]).superRefine((value, ctx) => {
  try {
    parseTokenBudget(value);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      message:
        error instanceof TokenBudgetError
          ? error.message
          : `Invalid token budget: ${TOKEN_BUDGET_FORMS}`,
    });
  }
});

/**
 * EXT-161 — preventive conversation compaction. **On by default**, so an absent key means enabled
 * with a threshold derived from the model's resolved context window.
 *
 * `false` is the whole off switch. A bare count or suffixed string sets the threshold. The object
 * form spells both out: `{ enabled: false }` and `false` mean the same thing, and
 * `{ threshold: "80%" }` is a share of the window rather than a count.
 *
 * The shorthand union mirrors `toolLoopGuard` deliberately — one config idiom for "off / on with
 * defaults / on with a number", so a reader who has met one has met both. Defaulting happens at the
 * read site (`resolveAutocompactConfig`), not in DEFAULT_CONFIG, so the effective-config snapshot
 * does not churn.
 */
const autocompactSchema = z.union([
  z.boolean(),
  tokenBudgetSchema,
  z.object({
    enabled: z.boolean().optional(),
    threshold: tokenBudgetSchema.optional(),
  }),
]);

/**
 * CFG-18 — the per-tool config object carried as a value in the widened `builtInTools` registry.
 * One permissive shape covering every tool: `command` for the fixed dev-command tools
 * (run_tests/run_lint/run_build/run_single_test), the execution knobs for
 * `run_shell_command` (`detachAfter`/`unattendedTimeout`/`maxOutputBytes`), `fileSet` for `gth_grep`
 * (GS2-51), and `enabled` for a plain built-in tool.
 *
 * CFG-26 — the APPROVAL knobs that used to live here (`allowlist`, `persistAllowlist`, `judge`,
 * `yolo`) moved to the top-level {@link approvalsSchema}. They were fields of the object shared by
 * EVERY built-in tool, which is why a nonsensical `gth_grep: { yolo: true }` validated. Each is now
 * a hard migration error — see `RETIRED_SHELL_TOOL_PAIRS` in {@link findDeprecatedConfigIssues}.
 *
 * [[EXT-217]] — `timeout` and `maxTimeout` are gone from this object for the same reason and by the
 * same mechanism: a `z.object` strips unknown keys, so a config still setting either would parse
 * clean and silently lose it. `RETIRED_SHELL_TIMEOUT_KEYS` makes each a validation error naming its
 * replacement instead.
 */
const builtInToolConfigSchema = z.object({
  enabled: z.boolean().optional(),
  command: z.string().optional(),
  // [[EXT-217]] — `run_shell_command`: how long (ms) a command may hold the agent's turn before it
  // moves to the background. See BuiltInToolConfig and getShellDetachAfterMs.
  detachAfter: z.number().optional(),
  // [[EXT-217]] — `run_shell_command`: in an unattended run, the lifetime (ms) of a command started
  // without `timeoutMs`. See BuiltInToolConfig and getShellUnattendedTimeoutMs.
  unattendedTimeout: z.number().optional(),
  maxOutputBytes: z.number().optional(),
  // CFG-52 — `gth_gh_read_file`: ceiling on the DECODED file text the GitHub-API file-read tool
  // returns (default 600 KiB). A file read, not captured command output, hence `maxBytes` rather
  // than `maxOutputBytes`. See BuiltInToolConfig. REL-6 — `gth_gh_read_file_diff` reads it as the
  // ceiling on the patch text it returns (default 100 KiB).
  maxBytes: z.number().optional(),
  // TUI-C105 — ANY tool: how many lines of ITS output the collapsed preview shows (`0` = the
  // summary line alone). Overrides the root `toolOutputPreviewLines`. A DISPLAY cap — what the
  // human sees — where `maxBytes`/`maxOutputBytes` above cap what the tool returns TO THE MODEL.
  // See BuiltInToolConfig, which spells the layer distinction out.
  previewLines: z.number().optional(),
  // GS2-51 — `gth_grep`: which corpus to search. `gitignore` (default) respects .gitignore/.ignore
  // and skips hidden dot-files; `all` scans everything but the noise dirs. See BuiltInToolConfig.
  fileSet: z.enum(['gitignore', 'all']).optional(),
});

/**
 * CFG-18 — the widened `builtInTools` setting: either the legacy `string[]` (each name enabled) or
 * a registry keyed by tool name whose values enable (`true`), force-disable (`false`), or configure
 * ({@link builtInToolConfigSchema}) each tool. Replaces `builtInTools: string[]` + per-command
 * `devTools`.
 */
const builtInToolsSchema = z.union([
  z.array(z.string()),
  z.record(z.string(), z.union([z.boolean(), builtInToolConfigSchema])),
]);

/**
 * GS2-43 — one prompt segment inside the {@link promptsSchema} object. Either a `string`
 * (shorthand for `{ path }`) or a config object:
 * - `path` — file to read for this segment (resolved like every prompt file: config dir /
 *   identity profile first, then relative to the project root).
 * - `enabled: false` — drop the segment entirely (even its bundled default).
 * - `mode` — `'replace'` (default): the file replaces the built-in segment content;
 *   `'append'`: the file content is appended after the built-in content.
 */
const promptSegmentSchema = z.union([
  z.string(),
  z.object({
    path: z.string().optional(),
    enabled: z.boolean().optional(),
    mode: z.enum(['replace', 'append']).optional(),
  }),
]);

/**
 * CFG-70 — the message a scoped entry's rejected key produces. It NAMES the entry, because the
 * issue path alone gives an array index and the user needs the entry they wrote; and it says why
 * the key is refused rather than only that it is, because a user who wanted `mode` there has a
 * real intention that the message has to redirect.
 *
 * `mode` and `enabled` are rejected rather than ignored on purpose. A scoped entry always APPENDS
 * to the root segment — accepting a key with the opposite default in a nested position would let
 * one module's entry silently discard the whole repository's guidelines, and a runtime that takes
 * a key it will never honour is GS2-81's exact defect.
 */
function scopedPromptsEntryKeyMessage(entry: unknown, keys: readonly string[]): string {
  const name =
    entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string'
      ? (entry as { name: string }).name
      : undefined;
  const subject = name ? `Scoped prompt entry ${JSON.stringify(name)}` : 'A scoped prompt entry';
  const rejected = keys.map((key) => JSON.stringify(key)).join(', ');
  return (
    `${subject} under prompts.paths does not accept ${rejected}. A scoped entry always APPENDS ` +
    `to the root segment and can neither replace nor disable it, so mode and enabled are not ` +
    `accepted here; every segment in a scoped entry is a plain file path. To replace or disable ` +
    `a segment, configure it at the top level of prompts.`
  );
}

/**
 * CFG-70 — one entry of `prompts.paths`: extra prompt content attached to the paths a diff
 * touches. `name` and `match` are required and non-empty; each of the seven segment names is an
 * optional plain string path.
 *
 * **Strict**, unlike {@link promptsSchema} itself. `mode` and `enabled` are the keys a user will
 * reach for here — the top-level segment shape has them — and a plain `z.object` would strip
 * either one silently, leaving a config that reads as though it replaced the root guidelines while
 * the runtime appended to them.
 */
const scopedPromptsEntrySchema = z.strictObject(
  {
    name: z.string().min(1),
    match: z.array(z.string().min(1)).min(1),
    backstory: z.string().optional(),
    guidelines: z.string().optional(),
    system: z.string().optional(),
    chat: z.string().optional(),
    code: z.string().optional(),
    exec: z.string().optional(),
    review: z.string().optional(),
  },
  {
    // Only the unrecognized-key issue is re-worded: the schema-level `error` also sees the
    // `invalid_type` raised when the entry is not an object at all, and Zod's own wording for that
    // one is already right. Child issues (a missing `name`, an empty `match`) never reach here.
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? scopedPromptsEntryKeyMessage(issue.input, issue.keys)
        : undefined,
  }
);

/**
 * GS2-43 — the unified `prompts` config object (CFG-18's flat-key→rich-object precedent).
 * Replaces the removed flat `projectGuidelines` / `projectReviewInstructions` keys and makes
 * ALL seven prompt segments retargetable through config (previously backstory/system/chat/
 * code/exec were reachable only by placing a file in the config dir). Kept as a plain
 * `z.object` of optional sibling keys so a future segment (e.g. GS2-44's `agents`) is a
 * one-line addition with no collision risk.
 *
 * Plain, therefore, means **stripping**: only the root config object is loose. A sibling key has
 * to be declared here to survive a load at all — there is no "it flows through" — which is why
 * CFG-70's `paths` is listed below rather than merely typed.
 */
const promptsSchema = z.object({
  backstory: promptSegmentSchema.optional(),
  guidelines: promptSegmentSchema.optional(),
  system: promptSegmentSchema.optional(),
  chat: promptSegmentSchema.optional(),
  code: promptSegmentSchema.optional(),
  exec: promptSegmentSchema.optional(),
  review: promptSegmentSchema.optional(),
  paths: z.array(scopedPromptsEntrySchema).optional(),
});

/**
 * CFG-82 — `commands.review.discovery` and, with `deterministicDiff` on top,
 * `commands.pr.discovery`: change requirements discovery for the two commands that run it.
 *
 * The runtime shape is declared here, in core, because this schema is the only thing that checks a
 * config: without these entries the per-command objects stripped the block before checking it, so
 * `gth config validate` passed a wrong-typed value and the published JSON Schema gave editors no
 * completion for it. The TypeScript types stay in the app package (`RequirementsDiscoveryConfig`,
 * `PrDiscoveryConfig`, `ReviewDiscoveryConfig`), merged into `PrCommandConfig` /
 * `ReviewCommandConfig` by module augmentation, because `tools` is typed there with LangChain tool
 * types that core's config types do not name. `discoveryConfigSchemaAgreement.ts` in the app
 * package holds the two sides together at build time: a field added to or removed from either one
 * alone fails the build (and its spec).
 *
 * No `.default()`s: the defaults (`pr` on, `review` off) belong to the readers that apply them.
 */
const requirementsDiscoveryShape = {
  enabled: z.boolean().optional(),
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  // Live tool instances / toolkits in JS configs — kept permissive, as the root `tools` is.
  tools: z.array(z.unknown()).optional(),
  allowedTools: z.array(z.string()).optional(),
};

const reviewDiscoverySchema = z.object(requirementsDiscoveryShape);

const prDiscoverySchema = z.object({
  ...requirementsDiscoveryShape,
  deterministicDiff: z.boolean().optional(),
});

const prCommandSchema = z.object({
  contentSource: z.string().optional(),
  requirementSource: z.string().optional(),
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  logWorkForReviewInSeconds: z.number().optional(),
  rating: ratingConfigSchema.optional(),
  // REL-21 — files a large PR names without their diff; replaces the default list when set.
  elidePatterns: z.array(z.string()).optional(),
  binaryFormats: binaryFormatsSchema.optional(),
  discovery: prDiscoverySchema.optional(),
});

const reviewCommandSchema = z.object({
  contentSource: z.string().optional(),
  requirementSource: z.string().optional(),
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  rating: ratingConfigSchema.optional(),
  binaryFormats: binaryFormatsSchema.optional(),
  discovery: reviewDiscoverySchema.optional(),
});

const askCommandSchema = z.object({
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  binaryFormats: binaryFormatsSchema.optional(),
});

const chatCommandSchema = z.object({
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  binaryFormats: binaryFormatsSchema.optional(),
});

const codeCommandSchema = z.object({
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  binaryFormats: binaryFormatsSchema.optional(),
});

const execCommandSchema = z.object({
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  customTools: customToolsOrFalseSchema.optional(),
  allowedTools: z.array(z.string()).optional(),
  binaryFormats: binaryFormatsSchema.optional(),
});

/**
 * GS2-33 — one profile-backed subagent: a `name` the model selects it by, an optional
 * `description`, and the named config `profile` the CHILD resolves through the GS2-1 cascade when
 * spawned by the `gth_subagent` tool — see the `subagents` field below. See {@link SubagentProfileSpec}.
 */
const subagentSpecSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  profile: z.string(),
});

/**
 * GS2-76 — a field the A2A 1.0 proto marks `REQUIRED`, as a string. Spec §5.7: a required field
 * "MUST be present and set", and proto3 cannot tell an empty string from an unset one, so an empty
 * string is refused as well as a missing one.
 */
const a2aRequiredString = z
  .string({ error: 'is required by the A2A 1.0 agent card (a non-empty string).' })
  .min(1, 'is required by the A2A 1.0 agent card and must not be empty.');

/**
 * GS2-76 — a repeated field the A2A 1.0 proto marks `REQUIRED`. Spec §5.7: "Arrays marked as
 * required MUST contain at least one element."
 */
const a2aRequiredList = <T extends z.ZodType>(item: T) =>
  z
    .array(item, { error: 'is required by the A2A 1.0 agent card (a list).' })
    .min(1, 'is required by the A2A 1.0 agent card and must list at least one entry.');

/** A2A 1.0 `map<string, string>` OAuth scopes: scope name to its description. */
const a2aScopesSchema = z.record(z.string(), z.string(), {
  error: 'is required by the A2A 1.0 agent card (an object of scope name to description).',
});

/**
 * GS2-76 — a proto `oneof` in ProtoJSON form: an object carrying exactly one of the named keys.
 * The SDK's TypeScript model spells the same thing as `{ $case, value }`; config takes the JSON
 * spelling and `AgentCard.fromJSON` converts it (see the agent package's `agentCard.ts`).
 */
function a2aOneOf<S extends Record<string, z.ZodType>>(label: string, arms: S) {
  const names = Object.keys(arms);
  return z
    .object(
      Object.fromEntries(names.map((name) => [name, arms[name].optional()])) as {
        [K in keyof S]: z.ZodOptional<S[K]>;
      }
    )
    .superRefine((value, ctx) => {
      const set = names.filter((name) => (value as Record<string, unknown>)[name] !== undefined);
      if (set.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          message:
            `${label} must set exactly one of ${names.join(', ')}` +
            (set.length === 0 ? '; it sets none.' : `; it sets ${set.join(' and ')}.`),
        });
      }
    });
}

const a2aOAuthFlowsSchema = a2aOneOf('An A2A OAuth flows object', {
  authorizationCode: z.object({
    authorizationUrl: a2aRequiredString,
    tokenUrl: a2aRequiredString,
    refreshUrl: z.string().optional(),
    scopes: a2aScopesSchema,
    pkceRequired: z.boolean().optional(),
  }),
  clientCredentials: z.object({
    tokenUrl: a2aRequiredString,
    refreshUrl: z.string().optional(),
    scopes: a2aScopesSchema,
  }),
  implicit: z.object({
    authorizationUrl: z.string().optional(),
    refreshUrl: z.string().optional(),
    scopes: a2aScopesSchema.optional(),
  }),
  password: z.object({
    tokenUrl: z.string().optional(),
    refreshUrl: z.string().optional(),
    scopes: a2aScopesSchema.optional(),
  }),
  deviceCode: z.object({
    deviceAuthorizationUrl: a2aRequiredString,
    tokenUrl: a2aRequiredString,
    refreshUrl: z.string().optional(),
    scopes: a2aScopesSchema,
  }),
});

const a2aSecuritySchemeSchema = a2aOneOf('An A2A security scheme', {
  apiKeySecurityScheme: z.object({
    description: z.string().optional(),
    location: a2aRequiredString,
    name: a2aRequiredString,
  }),
  httpAuthSecurityScheme: z.object({
    description: z.string().optional(),
    scheme: a2aRequiredString,
    bearerFormat: z.string().optional(),
  }),
  oauth2SecurityScheme: z.object({
    description: z.string().optional(),
    flows: a2aOAuthFlowsSchema,
    oauth2MetadataUrl: z.string().optional(),
  }),
  openIdConnectSecurityScheme: z.object({
    description: z.string().optional(),
    openIdConnectUrl: a2aRequiredString,
  }),
  mtlsSecurityScheme: z.object({
    description: z.string().optional(),
  }),
});

/** A2A 1.0 `SecurityRequirement`: scheme name to the scopes it needs (`{ list: [...] }`). */
const a2aSecurityRequirementSchema = z.object({
  schemes: z.record(z.string(), z.object({ list: z.array(z.string()).optional() })).optional(),
});

const a2aAgentInterfaceSchema = z.object({
  url: a2aRequiredString,
  protocolBinding: a2aRequiredString,
  tenant: z.string().optional(),
  protocolVersion: a2aRequiredString,
});

const a2aAgentProviderSchema = z.object({
  url: a2aRequiredString,
  organization: a2aRequiredString,
});

const a2aAgentExtensionSchema = z.object({
  uri: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const a2aAgentCapabilitiesSchema = z.object(
  {
    streaming: z.boolean().optional(),
    pushNotifications: z.boolean().optional(),
    extensions: z.array(a2aAgentExtensionSchema).optional(),
    extendedAgentCard: z.boolean().optional(),
  },
  { error: 'is required by the A2A 1.0 agent card (an object; {} declares no capabilities).' }
);

const a2aAgentSkillSchema = z.object({
  id: a2aRequiredString,
  name: a2aRequiredString,
  description: a2aRequiredString,
  tags: a2aRequiredList(z.string()),
  examples: z.array(z.string()).optional(),
  inputModes: z.array(z.string()).optional(),
  outputModes: z.array(z.string()).optional(),
  securityRequirements: z.array(a2aSecurityRequirementSchema).optional(),
});

const a2aAgentCardSignatureSchema = z.object({
  protected: a2aRequiredString,
  signature: a2aRequiredString,
  header: z.record(z.string(), z.unknown()).optional(),
});

/**
 * GS2-76 — one A2A **1.0** `AgentCard` in its JSON (ProtoJSON, camelCase) form: the document served
 * at `/.well-known/agent-card.json`. Required fields follow the `REQUIRED` annotations of
 * `specification/a2a.proto` at A2A v1.0.1, with spec §5.7's reading (present, set, and a required
 * list non-empty).
 *
 * The schema is ours because `@a2a-js/sdk` ships no validator — its `AgentCard.fromJSON` is a codec
 * that defaults anything missing and never rejects — and because the SDK is not a dependency of
 * `core`. Its drift from the SDK's own type is caught at compile time in the agent package
 * (`modules/a2a/agentCard.ts`), where the SDK is a dependency.
 *
 * Objects are `z.object`, not `z.strictObject`: spec §5.7 says implementations SHOULD ignore
 * unrecognised fields, so a card written against a later 1.x is not refused here. The loader keeps
 * the raw value, so such a field is not stripped either.
 */
export const agentCardSchema = z.object(
  {
    name: a2aRequiredString,
    description: a2aRequiredString,
    supportedInterfaces: a2aRequiredList(a2aAgentInterfaceSchema),
    provider: a2aAgentProviderSchema.optional(),
    version: a2aRequiredString,
    documentationUrl: z.string().optional(),
    capabilities: a2aAgentCapabilitiesSchema,
    securitySchemes: z.record(z.string(), a2aSecuritySchemeSchema).optional(),
    securityRequirements: z.array(a2aSecurityRequirementSchema).optional(),
    defaultInputModes: a2aRequiredList(z.string()),
    defaultOutputModes: a2aRequiredList(z.string()),
    skills: a2aRequiredList(a2aAgentSkillSchema),
    signatures: z.array(a2aAgentCardSignatureSchema).optional(),
    iconUrl: z.string().optional(),
  },
  { error: 'agentCard must be an A2A 1.0 AgentCard object.' }
);

/**
 * GS2-76 — the config form of an A2A 1.0 `AgentCard` (JSON, camelCase), derived from
 * {@link agentCardSchema} so the type and the validator cannot drift. See `GthConfig.agentCard`.
 */
export type AgentCardConfig = z.input<typeof agentCardSchema>;

/**
 * GS2-125 — a secret given in config: a literal string, `{ fromEnv: "NAME" }`, or
 * `{ fromCommand: ["program", ...args] }`. The reference objects are strict, so a misspelt key or
 * an object naming both sources is refused rather than read as a literal. Resolved by
 * `resolveSecretValue` in `config/secretRef.ts`, which also checks the shape at run time for
 * JS/TS configs. Exported so every secret-bearing key (an `a2aAgents` header, the A2A server
 * token, and later MCP headers under CFG-4) shares one definition.
 */
export const secretValueSchema = z.union([
  z.string(),
  z.strictObject({ fromEnv: z.string().min(1) }),
  z.strictObject({ fromCommand: z.array(z.string()).min(1) }),
]);

/**
 * A hook a JS/TS config supplies as a function. JSON cannot hold a function, so the value a JSON
 * config could put here (a string naming a module, say) is refused with a message saying where
 * hooks come from, instead of being carried to startup and failing there. Typed `unknown` so the
 * JSON schema says nothing about it; the refinement runs in validation only.
 */
const configHookSchema = (path: string) =>
  z
    .unknown()
    .refine(
      (value) => value === undefined || typeof value === 'function',
      `${path} must be a function, so it can only be set from a JS or TS config.`
    )
    .optional();

/**
 * GS2-125 — `commands.api.a2a`, the settings `gth api a2a` reads beside `commands.api.port` and
 * `host`. See `GthConfig.commands.api.a2a` for what each key does.
 */
const a2aServerSchema = z.object({
  token: secretValueSchema.optional(),
  verify: configHookSchema('commands.api.a2a.verify'),
  authorize: configHookSchema('commands.api.a2a.authorize'),
  securitySchemes: z.record(z.string(), a2aSecuritySchemeSchema).optional(),
  securityRequirements: z.array(a2aSecurityRequirementSchema).optional(),
  publicUrl: z
    .string()
    .refine(
      (value) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol),
      'commands.api.a2a.publicUrl must be an http or https URL.'
    )
    .optional(),
  // GS2-125 — who answers a gated call. Caller-answered is not a value here: a client opts in per
  // task, through the card's extension, and gets it whenever the mode is `headless`.
  approvalMode: z.enum(['headless', 'bypass']).optional(),
});

const apiCommandSchema = z.object({
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27/§9.1 — per-command approvals. It overrides only the fields it names: `mode`, `rater`,
  // `alignmentChecker`, `raterTimeoutMs` and `allow` replace the root's; `deny`/`escalate`
  // concatenate.
  approvals: approvalsSchema.optional(),
  port: z.number().optional(),
  // The interface the AG-UI and A2A servers bind. Absent means IPv4 loopback, so the endpoint is
  // reachable only from this machine unless someone says otherwise; `0.0.0.0` (or `::` for IPv6 as
  // well) opens it to the network. Any string node's `listen` accepts is valid — an address, `::`,
  // or a hostname — so this is not an enum.
  host: z.string().optional(),
  cors: z
    .object({
      allowOrigin: z.string().optional(),
      allowMethods: z.string().optional(),
      allowHeaders: z.string().optional(),
    })
    .optional(),
  a2a: a2aServerSchema.optional(),
});

const commandsSchema = z.object({
  pr: prCommandSchema.optional(),
  review: reviewCommandSchema.optional(),
  ask: askCommandSchema.optional(),
  chat: chatCommandSchema.optional(),
  code: codeCommandSchema.optional(),
  exec: execCommandSchema.optional(),
  api: apiCommandSchema.optional(),
});

/**
 * The command names, derived from {@link commandsSchema}'s own shape so it can never drift
 * from the schema. A command config must live under `commands.<cmd>`; the SAME name appearing
 * at the config ROOT is the removed pre-2.0 top-level shape and is hard-rejected by
 * {@link findDeprecatedConfigIssues}. (None of these are valid top-level keys, so there is no
 * collision with {@link KNOWN_TOP_LEVEL_KEYS}.)
 */
const COMMAND_KEYS: readonly string[] = Object.keys(commandsSchema.shape);

/**
 * BATCH-48 — the `evalToolCoverage` value on its own, so the run-start reader
 * (`loadConfiguredEvalToolCoverage` in the loader) can validate the one key it reads with exactly
 * the rule the full config parse applies. Two copies of the rule would let the reader accept a
 * floor the run's own parse refuses, or the reverse.
 */
export const evalToolCoverageSchema = z.object({
  min: z
    .number({
      error: 'evalToolCoverage.min is a percentage between 0 and 100.',
    })
    .min(0, 'evalToolCoverage.min is a percentage between 0 and 100.')
    .max(100, 'evalToolCoverage.min is a percentage between 0 and 100.')
    .optional(),
  waive: z
    .array(
      z.string().min(1, 'evalToolCoverage.waive entries must be non-empty tool-name patterns.')
    )
    .optional(),
});

/**
 * BATCH-51 — the `reporters` value on its own, for the same reason as
 * {@link evalToolCoverageSchema}: the run-start reader validates the key it reads with exactly the
 * rule the full config parse applies.
 */
export const evalReportersSchema = z.record(z.string(), z.string());

/**
 * BATCH-52 — the `evalToolCallArgs` value on its own, for the same reason as
 * {@link evalToolCoverageSchema}. The message names the key, because a bare "expected boolean" at
 * the root does not say which setting refused the value.
 */
export const evalToolCallArgsSchema = z.boolean({
  error: 'evalToolCallArgs must be true or false.',
});

/**
 * One `a2aAgents` entry. Loose, so extra keys a JS/TS config carries pass through. `headers` are
 * sent on every request to the agent, the card fetch included, and each value is a
 * {@link secretValueSchema} because a header is how a credential is presented.
 *
 * `agentId` and `agentUrl` are optional HERE because this schema validates each config layer on
 * its own, before the layers merge: a project or child profile that overrides one field of an
 * inherited entry (only its `headers`, say) is a valid layer. Their presence is checked on the
 * MERGED config, where the tool is built (`getA2ATools` in the agent package).
 */
const a2aAgentEntrySchema = z.looseObject({
  agentId: z.string().optional(),
  agentUrl: z.string().optional(),
  headers: z.record(z.string(), secretValueSchema).optional(),
  // Each entry is an origin and nothing more (scheme, host, optional port), because a path here
  // would suggest a narrower rule than the origin check the client applies.
  allowedOrigins: z
    .array(
      z.string().refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
          /^https?:$/.test(url.protocol) &&
          url.pathname === '/' &&
          url.search === '' &&
          url.hash === '' &&
          url.username === '' &&
          url.password === ''
        );
      }, 'must be an origin such as https://agent.example.com (scheme, host and optional port, no path).')
    )
    .optional(),
});

/**
 * Zod schema for the raw, on-disk Gaunt Sloth config. Loose at the top level so
 * unknown keys are preserved (warn-only via {@link findUnknownTopLevelKeys}).
 */
export const rawGthConfigSchema = z.looseObject({
  // Allow a JSON Schema reference for editor support; never read at runtime.
  $schema: z.string().optional(),
  llm: llmConfigSchema.optional(),
  // GS2-41 — profile composition. A NAMED profile config may declare `extends: "<base-profile>"` to
  // inherit another profile's config: the base profile resolves FIRST, then this profile's own
  // fields merge on top (last-wins, same GS2-1 deep-merge as the config layers; a base may itself
  // extend another, with a cycle guard). Consumed during load — never appears in the resolved
  // config. See `resolveConfigExtends` in loader.ts.
  extends: z.string().optional(),
  // Selects the agent backend. `lean` — the plain LangChain agent with gsloth's full toolset — is
  // the only one, and the default when omitted, so the key exists to let a config say so
  // explicitly. The retired `deep` value is rejected with a migration message (EXT-114); see
  // RETIRED_AGENT_BACKENDS. Kept as an enum rather than dropped so a future backend has a name to
  // be selected by, and so a typo stays an error instead of an ignored unknown key.
  agent: z
    .object({
      backend: z.enum(['lean']).optional(),
    })
    .optional(),
  // GS2-7 (B20) / GS2-20 — local session history: the per-turn records `gth history` reads and the
  // durable LangGraph checkpoints a resume needs, both under the user's own `~/.gsloth` dir and
  // neither leaving the machine. DEFAULT ON: absent means enabled, and `enabled: false` is the
  // opt-out that restores the stateless identity.
  //
  // The default deliberately lives in the READER (`isHistoryEnabled`) and not in a `.default(true)`
  // here. A schema default would be emitted into the published JSON Schema — a hosted artifact
  // stamped per release — to state something the schema does not decide, and it would make an
  // absent key indistinguishable from an explicit `true` at every other site that reads config.
  history: z
    .object({
      enabled: z.boolean().optional(),
      dbPath: z.string().optional(),
    })
    .optional(),
  // GS2-7 (B21) — opt-in file-backed memory (MEMORY.md / USER.md). DEFAULT OFF. The toggle exists
  // for forward-compat; the feature itself is a deferred follow-up.
  memory: z
    .object({
      enabled: z.boolean().optional(),
    })
    .optional(),
  binaryFormats: binaryFormatsSchema.optional(),
  contentSource: z.string().optional(),
  requirementSource: z.string().optional(),
  contentSourceConfig: z.record(z.string(), z.unknown()).optional(),
  requirementSourceConfig: z.record(z.string(), z.unknown()).optional(),
  // GS2-43 — the unified prompt-segment config; replaces projectGuidelines/projectReviewInstructions.
  prompts: promptsSchema.optional(),
  identityProfile: z.string().optional(),
  includeCurrentDateAfterGuidelines: z.boolean().optional(),
  organization: z
    .object({
      name: z.string().optional(),
      locale: z.string().optional(),
      timezone: z.string().optional(),
    })
    .optional(),
  noDefaultPrompts: z.boolean().optional(),
  filesystem: filesystemSchema.optional(),
  builtInTools: builtInToolsSchema.optional(),
  // CFG-27 — the approvals ladder: a rung name, or an object carrying the rater profile and the
  // declared allow/deny lists. Settable at the root or per command
  // (`commands.<command>.approvals`, which per §9.1 overrides only the fields it names — the
  // restrictive lists concatenate across scopes, `allow` replaces). Absent = `assisted`
  // (`resolveApprovals` in shell-policy.ts).
  approvals: approvalsSchema.optional(),
  // Live tool instances / toolkits in JS configs — kept permissive.
  tools: z.array(z.unknown()).optional(),
  allowedTools: z.array(z.string()).optional(),
  // Predefined (string/object) or custom (object) middleware — permissive.
  middleware: z.array(z.unknown()).optional(),
  streamOutput: z.boolean().optional(),
  writeOutputToFile: z.union([z.boolean(), z.string()]).optional(),
  writeBinaryOutputsToFile: z.boolean().optional(),
  // CFG-30 — rung 3 of the colour ladder (`config/colour.ts`), NOT the final say: `FORCE_COLOR`
  // and `NO_COLOR` outrank it, and when it is absent colour auto-detects from stdout's TTY status.
  // MUST stay `.optional()` — absence is what distinguishes "the user chose true" from the `true`
  // in `defaults.ts`, and the ladder collapses without that. User docs: docs/configuration/output.md
  useColour: z.boolean().optional(),
  // TUI-C37 — rung 2 of the mouse ladder (`config/mouse.ts`). MUST stay `.optional()` for the same
  // reason as `useColour`: absence is what tells "the user chose true" from the `true` in
  // `defaults.ts`, and rung 2 collapses into rung 4 without it.
  useMouse: z.boolean().optional(),
  // TUI-C105 — default depth of the COLLAPSED tool-output preview, in lines, on both surfaces;
  // `0` leaves a tool call as its one-line summary. Per-tool override:
  // `builtInTools.<tool>.previewLines`. MUST stay `.optional()` for the same reason as
  // `useColour`/`useMouse`: absence is what tells "the user chose a depth" from the built-in cap
  // (`TOOL_OUTPUT_PREVIEW_LINES`), and the fallback collapses without it. This caps what is DRAWN,
  // never what the model receives. User docs: docs/configuration/output.md
  toolOutputPreviewLines: z.number().optional(),
  // BATCH-49 — how many UTF-8 bytes of a tool result are RECORDED into run stats and eval results.
  //
  // The THIRD stage, and naming it is the point. `builtInTools.<tool>.maxOutputBytes` / `maxBytes`
  // cap what the tool returns TO THE MODEL; `toolOutputPreviewLines` above caps what is DRAWN for
  // the human. This key caps neither of those — the model has already seen the whole result, and
  // the preview is drawn from that — it caps what is stored, which is what `tool_result_json_path`
  // later grades. Reading it as a model-facing cap is the confusion a user cannot recover from,
  // because nothing on screen would show the result the model never got.
  //
  // Unit: UTF-8 bytes, cut on a character boundary so the stored prefix stays valid UTF-8. That is
  // a deliberate change from the character count the capture used to apply (`text.length`, UTF-16
  // code units): the docs already said "8 KB", and a character count makes that sentence true only
  // for ASCII.
  //
  // `0` is REJECTED, not "unlimited". `toolOutputPreviewLines: 0` means "the minimum" — the summary
  // line alone — so a `0` that meant "no cap" here would be the opposite of what its neighbour
  // means, and a person who has learned one would silently get the other. Someone who wants no
  // practical cap sets a large number, and the cost stays visible in their config. Negatives and
  // non-integers are rejected for the same reason: a byte budget that is not a whole number of
  // bytes is not a budget. The message names the key, because a bare "expected integer" at the
  // root does not say which setting refused the value.
  //
  // MUST stay `.optional()` with NO `.default()`: the default (`TOOL_RESULT_CONTENT_CAP`) is
  // applied at the read site, and a default here would land in the effective-config snapshot for
  // everyone who never set the key. The description interpolates that constant rather than
  // restating the number, so the generated JSON Schema cannot drift from the capture code. Top
  // level on purpose — not under `builtInTools` (per built-in tool, while this applies to every
  // recorded result including MCP ones) and not under `mcpServers.<name>` (passed through to the
  // MCP adapter unvalidated).
  // User docs: docs/configuration/output.md
  toolResultCaptureMaxBytes: z
    .number({
      error:
        'toolResultCaptureMaxBytes must be a positive integer (a whole number of UTF-8 bytes).',
    })
    .int(
      'toolResultCaptureMaxBytes must be a positive integer (a whole number of UTF-8 bytes). A ' +
        'fraction is not a byte budget.'
    )
    .positive(
      'toolResultCaptureMaxBytes must be a positive integer (a whole number of UTF-8 bytes, at ' +
        'least 1). 0 is not "unlimited" — toolOutputPreviewLines uses 0 to mean the minimum, so a ' +
        '0 here would mean the opposite of its neighbour; set a large number instead.'
    )
    .optional()
    .meta({
      description:
        'UTF-8 bytes of a tool result recorded into run stats and eval results (default ' +
        `${TOOL_RESULT_CONTENT_CAP}). Caps what is RECORDED, not what the model receives ` +
        '(builtInTools.<tool>.maxOutputBytes / maxBytes) and not what is drawn ' +
        '(toolOutputPreviewLines). A longer result is cut on a character boundary. 0 is rejected: ' +
        'it is not "unlimited" — set a large number instead.',
    }),
  // BATCH-48 — the run-level tool-coverage floor `gth eval` grades against the run's aggregate.
  //
  // Top level on purpose, and not a suite key. A suite's `tool_coverage.min` is graded against
  // that suite; promoting it to the aggregate would make the same suite pass alone and fail inside
  // a directory. This key is a different threshold, declared at the scope it grades. `waive` sits
  // beside `min` because the floor grades the post-waiver denominator, and tools an `allowedTools`
  // filter removed stay in it — a percentage with no exemption at the same scope cannot be set
  // honestly. `require` stays suite-level: it is a statement about the suite that owns the tool.
  //
  // MUST stay `.optional()` with NO `.default()`: a run that never set the key has no floor, and a
  // default here would invent one — and land in the effective-config snapshot — for everyone who
  // never asked. The messages name the key, because a bare "expected number" at the root does not
  // say which setting refused the value. `min` is a percentage because that is how the figure is
  // printed; a floor in different units from the number it grades is a misconfiguration waiting to
  // happen. User docs: docs/configuration/profiles.md, docs/COMMANDS.md
  evalToolCoverage: evalToolCoverageSchema.optional().meta({
    description:
      'Run-level tool-coverage floor for gth eval, graded against the run aggregate rather ' +
      "than any suite's own tool_coverage.min. min is a percentage (0-100) of the post-waiver " +
      'denominator; waive lists tool-name patterns removed from that denominator. Absent means ' +
      'the run has no floor.',
  }),
  // BATCH-52 — the opt-in for recording each tool call's arguments in `gth eval` and grading
  // `tool_call_json_path` against them. Run-level like the two keys above, read by
  // `loadRunLevelEvalConfig`; optional with no default, so a run that never set it records call
  // names, ids and results but no arguments. User docs: docs/COMMANDS.md
  evalToolCallArgs: evalToolCallArgsSchema.optional().meta({
    description:
      'Record the arguments of every tool call in gth eval results and allow tool_call_json_path ' +
      'assertions. Arguments are written to the result files and reporters as the model sent them.',
  }),
  // CFG-37 — persistent surface preference for the `chat`/`code` sessions: `true` asks for the Ink
  // TUI, `false` for the plain readline session. MUST stay `.optional()` for the same reason as
  // `useColour`/`useMouse`: absence is what distinguishes "the user chose readline" from "nobody
  // said", and the auto-detect rung collapses without it. Ranked BELOW the `--tui`/`--no-tui` flags
  // and the `GTH_NO_TUI` escape hatch, and below the capability gates (no TTY, `TERM=dumb`, `ink`
  // unavailable) which are checks rather than preferences — so `true` degrades to readline instead
  // of forcing a crash. The decision itself is `shouldUseTui` in the app package.
  // User docs: docs/guides/interactive-sessions.md
  tui: z.boolean().optional(),
  streamSessionInferenceLog: z.boolean().optional(),
  canInterruptInferenceWithEsc: z.boolean().optional(),
  debugLog: z.boolean().optional(),
  recursionLimit: z.number().optional(),
  consoleLevel: z.union([z.string(), z.number()]).optional(),
  customTools: customToolsConfigSchema.optional(),
  // EXT-126 — the environment a spawned command receives (the built-in shell tool and every custom
  // tool). See {@link commandEnvSchema} for the placement argument and the accepted risk.
  commandEnv: commandEnvSchema.optional(),
  // EXT-78 — keyed by the server's own name, whose two refused spellings ride on the key schema so
  // the emitted JSON Schema states them too ({@link mcpServerNameSchema}).
  mcpServers: z.record(mcpServerNameSchema, z.unknown()).optional(),
  tls: tlsSchema.optional(),
  a2aAgents: z.record(z.string(), a2aAgentEntrySchema).optional(),
  builtInToolsConfig: z.record(z.string(), z.unknown()).optional(),
  aiignore: z
    .object({
      enabled: z.boolean().optional(),
      patterns: z.array(z.string()).optional(),
    })
    .optional(),
  commands: commandsSchema.optional(),
  // EXT-117 — the ACP (editor) surface. `mode` names the EXISTING command an ACP session resolves
  // under; absent = `code`, so an editor gets an agent that can do the job rather than a read-only
  // one. `chat` opts back into the read-only posture. Root-level rather than a `commands.acp`
  // block on purpose — see `resolveAcpSessionCommand` in the agent package. Defaulted at the read
  // site, not in DEFAULT_CONFIG, so the effective-config snapshot never churns and a user's `acp`
  // object never has to survive a nested merge.
  acp: z
    .object({
      mode: z.enum(ACP_SESSION_MODES).optional(),
    })
    .optional(),
  // GS2-35/EXT-83 — identity used in the `Co-Authored-By` trailer of agent-authored git commits.
  // Optional; when omitted the agent is instructed to co-author as the Gaunt Sloth account, whose
  // default NAME carries the resolved active model — `Gaunt Sloth (provider:model)`, falling back
  // to the bare `Gaunt Sloth` when no model resolves or `injectModelContext` is false — at the
  // constant address `code@gauntsloth.app`. A configured name is emitted verbatim. Either field may
  // be set alone; the other falls back to its default (see `appendCommitCoAuthorNote`).
  commit: z
    .object({
      coAuthor: z
        .object({
          name: z.string().optional(),
          email: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  modelDisplayName: z.string().optional(),
  // GS2-34/EXT-83 — inject the resolved active `provider:model` identity into the system prompt
  // (default ON; set `false` to opt out for reproducible / model-agnostic runs). It governs the
  // identity everywhere in the prompt: the identity line in every mode, AND the model name that
  // decorates the default git commit co-author trailer in `code` mode. Defaulted at the read site,
  // so it is intentionally absent from DEFAULT_CONFIG (no effective-config snapshot churn).
  injectModelContext: z.boolean().optional(),
  // GS2-47 — secret-redaction for `/debug-dump` artifacts. `redact` DEFAULTS ON (omitted = redact);
  // set `false` to write a raw, unredacted archive (the command then shows a loud secrets warning).
  // Defaulted at the read site (`!== false`), not in DEFAULT_CONFIG, to avoid churning the
  // effective-config snapshot (à la GS2-34 injectModelContext).
  debugDump: z
    .object({
      redact: z.boolean().optional(),
    })
    .optional(),
  allowDirs: z.array(z.string()).optional(),
  askWriteMode: z.boolean().optional(),
  // GS2-93 — output surface controls. `header` is one of {@link OUTPUT_HEADER_RUNGS} and DEFAULTS
  // to `compact` (omitted = one attribution line). It grades what a NON-TUI text run
  // (`--no-tui`, `ask`, `exec`, `eval`, `pr`, `review`, piped/CI) opens with: `debug` the full
  // Workdir/Model/Tools/Middleware block plus the `Press Escape or Q to interrupt` hint, `compact`
  // one attribution line instead, `none` nothing. The interactive TUI ignores it and always shows
  // the full header. Only that opening is graded — never model/tool output, errors, or
  // config-validation warnings. Defaulted at the read site, not in DEFAULT_CONFIG, to avoid
  // churning the effective-config snapshot (à la GS2-34 injectModelContext).
  // GS2-106 — `resumeHint` grades the line `ask`/`exec` print on stderr after a recorded run,
  // naming the command that continues it, on the same three rungs: `compact` (the read-site
  // default) the one line, `debug` that line plus the integer id and the history file — or, when
  // there is no hint, the reason why — and `none` nothing.
  output: z
    .object({
      header: z.enum(OUTPUT_HEADER_RUNGS, { error: describeBadHeaderRung }).optional(),
      resumeHint: z.enum(OUTPUT_HEADER_RUNGS, { error: describeBadResumeHintRung }).optional(),
    })
    .optional(),
  // [[EXT-178]] — the end-of-run recap: a short paragraph on the ONE stop that is silent today,
  // the clean `completed` ending, saying what the goal was, what happened, and what is left.
  // One of RUN_RECAP_RUNGS; DEFAULT `off`. It costs a second (non-agentic) model call per clean
  // stop, which is why an unconfigured install does not take it — see DEFAULT_RUN_RECAP_RUNG in
  // `core/runRecap.ts` for the argument, including the half about not suppressing EXT-158's free
  // notice by default. Defaulted at the read site (`resolveRunRecapRung`), not in DEFAULT_CONFIG,
  // so the effective-config snapshot never churns (à la GS2-34 injectModelContext).
  recap: z.enum(RUN_RECAP_RUNGS, { error: describeBadRecapRung }).optional(),
  // EXT-36 — tool-loop guard (repeated identical (tool, args) / no-progress detector), the sibling
  // of GS2-36's error budget. `false` disables; `true`/absent = warn-on defaults; object =
  // fine-grained ({ warn, halt, threshold }). WARN (default ON) injects a control-flow-free nudge;
  // HALT (default OFF, opt-in) ends the run cleanly at the threshold. Defaulted at the read site
  // (warn on), not in DEFAULT_CONFIG, so the effective-config snapshot never churns.
  toolLoopGuard: toolLoopGuardSchema.optional(),
  // EXT-161 — preventive conversation compaction: fold the older conversation into a summary
  // BEFORE the request that would not fit, rather than after the provider has rejected it. ON BY
  // DEFAULT (absent = enabled), with the threshold derived from the model's real context window —
  // models.dev first, the provider package's model profile as a backstop, and NO compaction at all
  // when neither knows the window. `false` turns it off; a count/`"300K"`/`"80%"` sets the
  // threshold; `/autocompact` moves it for one session. See {@link autocompactSchema}.
  autocompact: autocompactSchema.optional(),
  // BATCH-19 — custom `gth eval` reporters. Maps a reporter NAME (as selected with
  // `--reporter <name>`) to a MODULE PATH (relative to the project dir) or an installed package
  // name, whose default export is an `EvalReporterFactory` (`() => EvalReporter`). Registered
  // through the same seam the bundled reporters use; a name here overrides a built-in of the same
  // name. A run-level setting: `gth eval` reads it from the config the run was started with (`-i`,
  // `-c`, or the discovered config), never from a suite identity's profile.
  reporters: evalReportersSchema.optional(),
  // GS2-33 — profile-backed subagents. Each entry names a subagent and the named config profile the
  // CHILD resolves when the parent spawns it, so a subagent can run under a different
  // model/tools/prompt than the parent. See {@link subagentSpecSchema}.
  //
  // GS2-25 — declaring entries is the opt-in for the `gth_subagent` tool, which dispatches them.
  // An entry the run cannot offer (profile missing, opted out, tool switched off or not bound) is
  // named in a per-entry warning (see `warnIfSubagentsCannotBeHonored`) instead of dropped in
  // silence.
  subagents: z.array(subagentSpecSchema).optional(),
  // GS2-76 — this config's identity as an A2A 1.0 AgentCard, kept whole (see
  // {@link agentCardSchema}). Read off the CHILD profile's own layer when it is offered as a
  // subagent, and used to describe it in the `gth_subagent` tool; absent, a card is synthesised
  // from the parent's `subagents` entry.
  agentCard: agentCardSchema.optional(),
  // GS2-76 — `false` opts this profile out of being spawned as a subagent. DEFAULTS to `true`,
  // applied at the read site (`isAvailableAsSubagent` in the agent package), not in DEFAULT_CONFIG,
  // so the effective-config snapshot never churns (à la GS2-34 injectModelContext). On the profile
  // config, not inside the card: it is gaunt-sloth policy, not part of the A2A identity.
  availableAsSubagent: z
    .boolean({ error: 'availableAsSubagent must be true or false.' })
    .optional(),
});

/**
 * Type inferred from {@link rawGthConfigSchema}. This is additive and intentionally
 * separate from the hand-written `RawGthConfig` interface in `config.ts` (it omits
 * the deprecated aliases). Prefer `RawGthConfig` for the public surface.
 */
export type RawGthConfigInput = z.infer<typeof rawGthConfigSchema>;

/**
 * The set of known top-level config keys, derived from the schema shape so it can
 * never drift from {@link rawGthConfigSchema}. Includes `$schema`.
 */
export const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(
  Object.keys(rawGthConfigSchema.shape)
);

/**
 * True when a raw config value is a plain (non-null, non-array) object, so the key scans
 * ({@link findDeprecatedConfigIssues}, {@link findUnknownTopLevelKeys}) are safe to run. A
 * `null`/array/primitive config (e.g. a JSON file that is just `null`, or a module
 * `configure()` returning null) must NOT reach those scans — they'd throw on
 * `hasOwnProperty`/`Object.keys`; the entry points instead hand it straight to
 * `rawGthConfigSchema.safeParse`, which reports a clean "expected object" error.
 */
export function isRecordConfig(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Return the top-level keys present in `raw` that are not part of the known config
 * surface. KNOWN deprecated names are rejected earlier by {@link findDeprecatedConfigIssues}
 * (the entry points short-circuit on those), so a key that reaches here is a genuinely
 * unknown key (a likely typo) that only warrants a warning.
 */
export function findUnknownTopLevelKeys(raw: Record<string, unknown>): string[] {
  return Object.keys(raw).filter((key) => !KNOWN_TOP_LEVEL_KEYS.has(key));
}

/**
 * Render `  - <path>: <message>` lines (one per issue), with `(root)` for an empty
 * path. Shared by {@link formatConfigValidationError} (Zod issues) and
 * {@link formatDeprecatedConfigIssues} (deprecated-shape issues) so both surfaces read
 * identically.
 */
function formatIssueLines(issues: ReadonlyArray<{ path: string; message: string }>): string {
  return issues.map((issue) => `  - ${issue.path || '(root)'}: ${issue.message}`).join('\n');
}

/**
 * CFG-76 — how many nested `invalid_union` levels a rendering descends through before it prints
 * the union's own line instead.
 *
 * **This is not hang prevention.** Zod builds the issue tree before the formatter ever sees it, so
 * the tree is finite and a plain recursion terminates. The cap bounds the SIZE of what is printed
 * (each level multiplies arms) and guards the two shapes that are not zod's own output: an issue
 * object built by hand, and a `z.lazy` self-referential union. Two is the deepest this schema can
 * produce ({@link builtInToolsSchema} is a union whose record arm holds a union), so three leaves
 * headroom for one more nesting level without a second edit.
 */
const MAX_UNION_DESCENT = 3;

/** One Zod issue path, rendered the way {@link formatConfigValidationError} renders one. */
function renderIssuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.length > 0 ? path.join('.') : '';
}

/**
 * How far into the value one arm of a failed union got before giving up: the longest path any of
 * its issues carries, relative to the union. An arm that only ever failed at the union's own path
 * (`0`) rejected the value wholesale — "not this shape" — while an arm reporting at `0.type` read
 * the array, found the entry and named the field.
 */
function armSpecificity(issues: ReadonlyArray<z.core.$ZodIssue>): number {
  return issues.reduce((deepest, issue) => Math.max(deepest, issue.path.length), 0);
}

/**
 * CFG-76 — the lines one collapsed `invalid_union` contributes, or none if it carries nothing to
 * descend into (the exclusive-union "several arms matched" issue has `errors: []`, and a hand-built
 * issue may have no `errors` at all); the caller then falls back to the union's own line.
 *
 * **The heuristic: only the arms that got deepest are rendered.** A union's `errors` holds every
 * arm's diagnosis, and for `false | Array<entry>` that means the `false` arm's "expected false"
 * sits beside the entry's real problem — printing both buries the actionable line under one that
 * only restates the other half of the type. So the arms are ranked by {@link armSpecificity} and
 * the shallower ones are dropped. Ties keep every tied arm, which is what makes a genuinely
 * ambiguous union (`string | number` given a boolean) still name both options rather than pick one
 * arbitrarily.
 */
function flattenUnionIssue(
  issue: z.core.$ZodIssueInvalidUnion,
  path: ReadonlyArray<PropertyKey>,
  depth: number
): Array<{ path: string; message: string }> {
  const arms = (issue.errors ?? []).filter((arm) => arm.length > 0);
  if (arms.length === 0) return [];

  const deepest = arms.reduce((best, arm) => Math.max(best, armSpecificity(arm)), 0);
  const lines = arms
    .filter((arm) => armSpecificity(arm) === deepest)
    .flatMap((arm) => flattenConfigIssues(arm, path, depth + 1));

  // Arms that overlap — two object arms differing in a field the value does not have, say — fail
  // at the same path with the same sentence, and printing it twice reads as two problems. Deduped
  // only WITHIN this union's expansion: the issue list as a whole is not deduped, and quietly
  // starting to would change output this change is not about.
  const seen = new Set<string>();
  return lines.filter((line) => {
    const key = JSON.stringify([line.path, line.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * CFG-76 — flatten Zod issues into the `{ path, message }` pairs {@link formatIssueLines} renders,
 * descending into a collapsed union instead of printing its bland `Invalid input`.
 *
 * A union reports as ONE `invalid_union` issue at its own path whenever it does not have exactly
 * one non-aborted arm — which is always, when the arms fail on type or enum, since those issues
 * are never continuable. Every arm's real diagnosis is still there, under `errors`, with paths
 * RELATIVE to the union; `basePath` is what rejoins them, so an entry's issue at `0.type` under a
 * union at `binaryFormats` renders as `binaryFormats.0.type` — the same dotted join every other
 * path here uses.
 *
 * A top-level issue that is not a union is passed through untouched (`basePath` is empty and its
 * path is already absolute), so every message that was already legible is byte-for-byte unchanged.
 */
function flattenConfigIssues(
  issues: ReadonlyArray<z.core.$ZodIssue>,
  basePath: ReadonlyArray<PropertyKey>,
  depth: number
): Array<{ path: string; message: string }> {
  const lines: Array<{ path: string; message: string }> = [];
  for (const issue of issues) {
    const path = [...basePath, ...issue.path];
    const nested =
      issue.code === 'invalid_union' && depth < MAX_UNION_DESCENT
        ? flattenUnionIssue(issue, path, depth)
        : [];
    if (nested.length > 0) {
      lines.push(...nested);
    } else {
      lines.push({ path: renderIssuePath(path), message: issue.message });
    }
  }
  return lines;
}

/**
 * Render a friendly, path-scoped validation message from a Zod error. Each issue
 * becomes a line `  - <path>: <message>`, with `(root)` for top-level issues.
 *
 * A failing union is expanded into its arms' own issues rather than printed as itself, so the user
 * reads the failing entry and field instead of `Invalid input` at the key.
 */
export function formatConfigValidationError(error: z.ZodError): string {
  return formatIssueLines(flattenConfigIssues(error.issues, [], 0));
}

/** Deprecated → canonical key pairs at the config root (SSOT for the rejecter). */
const DEPRECATED_ROOT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['contentProvider', 'contentSource'],
  ['requirementsProvider', 'requirementSource'],
  ['contentProviderConfig', 'contentSourceConfig'],
  ['requirementsProviderConfig', 'requirementSourceConfig'],
  // GS2-43 — the flat prompt-path keys were folded into the `prompts` object.
  ['projectGuidelines', 'prompts.guidelines'],
  ['projectReviewInstructions', 'prompts.review'],
];

/** Deprecated → canonical key pairs inside a `commands.<name>` block (SSOT for the rejecter). */
const DEPRECATED_COMMAND_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['contentProvider', 'contentSource'],
  ['requirementsProvider', 'requirementSource'],
];

/**
 * CFG-18 — removed per-command keys with no 1:1 rename: the config they carried was FOLDED into
 * another key. `[removed, replacement]`. `devTools` (the split dev/shell config) is now configured
 * under the unified `builtInTools` registry. Rejected here specifically because `devTools` lived
 * under a per-command `z.object`, which SILENTLY STRIPS unknown keys — so without this pre-parse
 * reject an old `commands.<cmd>.devTools` block would vanish with no error (worse than today).
 */
const REMOVED_COMMAND_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['devTools', 'builtInTools'],
];

/**
 * CFG-26 — approval knobs retired from the `builtInTools.run_shell_command` entry and moved to the
 * top-level `approvals` block. `[retired, "how to say it now"]`. Rejected pre-parse for the same
 * reason as `REMOVED_COMMAND_KEYS`: these knobs lived under `builtInToolConfigSchema`, a
 * plain `z.object`, which SILENTLY STRIPS unknown keys — so once the field is gone an old config
 * would parse clean and run with its approval posture quietly ignored, the worst possible failure
 * for a safety gate.
 *
 * `judge.autoApproveLow` / `judge.blockHigh` have no 1:1 successor (the rung replaced the
 * `low/medium/high` × `destructive` conjunction), so `judge`'s message points at `approvals.mode`
 * and names the outcome scale that took the tiers' place.
 */
const RETIRED_SHELL_TOOL_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['yolo', '"approvals": "bypass"'],
  [
    'judge',
    '"approvals": "assisted" (or "auto"), optionally with "approvals.rater" naming an ' +
      'identity profile — the low/medium/high tiers became the ' +
      'safe/destructive/catastrophic/attack outcomes, and autoApproveLow/blockHigh are replaced ' +
      'by the mode you choose',
  ],
  ['allowlist', '"approvals.allow" (a declared list of rule entries)'],
  [
    'persistAllowlist',
    'nothing — persistence is a per-decision choice at the approval prompt (approve forgets, ' +
      'always approve persists)',
  ],
];

/**
 * [[EXT-217]] — the shell timeout keys retired when a long command began to detach into the
 * background instead of being killed. `[retired, "what to do now"]`.
 *
 * Their own table, and their own message, rather than rows in {@link RETIRED_SHELL_TOOL_PAIRS}:
 * that table's message says a key is gone "in 2.0", and these went later. There is no automatic
 * conversion (the 2.0 rule): `timeout` killed a command and `detachAfter` does not, so carrying the
 * number across would silently change what the user's config means.
 */
const RETIRED_SHELL_TIMEOUT_KEYS: ReadonlyArray<readonly [string, string]> = [
  [
    'timeout',
    'Use "detachAfter" for how long a command may hold the agent\'s turn before it moves to the ' +
      'background (nothing is killed then), and "unattendedTimeout" for the lifetime of a ' +
      'command in an unattended run such as gth exec.',
  ],
  [
    'maxTimeout',
    'Remove it: there is no ceiling on the timeoutMs the agent passes any more, because no call ' +
      'holds the session longer than "detachAfter".',
  ],
];

/** Where the shell timeout migration is described; see {@link RETIRED_SHELL_TIMEOUT_KEYS}. */
const SHELL_TIMEOUT_MIGRATION_HINT =
  'See the migration notes: https://github.com/pukeko-robotics/gaunt-sloth/blob/main/docs/MIGRATION.md';

/** The `builtInTools` entry the retired approval knobs used to hang off. */
const SHELL_TOOL_REGISTRY_KEY = 'run_shell_command';

/**
 * CFG-27 — keys retired from the `approvals` object itself when the four-tier lattice became one
 * ordered ladder of five rungs. `[retired, "how to say it now"]`.
 *
 * Rejected PRE-PARSE rather than left to the union: `approvalsSchema`'s object arm is a `z.object`,
 * which silently strips unknown keys, so an `approvals: { mode: "assisted", strictness: "strict" }`
 * would otherwise run with its declared posture quietly ignored — the worst possible failure for a
 * safety gate, and exactly what CFG-26 fixed for the per-tool knobs.
 *
 * `strictness` is **deleted, not remapped**: there are no severity thresholds and no independent
 * rater switch, so the message points at the rung that expresses the intent.
 *
 * The retired severity threshold `escalate` is NOT in this table, because EXT-71 gave the name back
 * as the third rule list (§3). A non-array `escalate` — the shape the threshold had — is still
 * caught, with the same message, by {@link RETIRED_ESCALATE_THRESHOLD_MESSAGE}.
 */
const RETIRED_APPROVALS_KEYS: ReadonlyArray<readonly [string, string]> = [
  [
    'strictness',
    'nothing — there are no strictness levels any more. Choose a mode instead: ' +
      '"manual"/"write" never rate, "assisted" and "auto" escalate anything not rated safe, ' +
      '"bypass" rates nothing',
  ],
  ['allowlist', '"approvals.allow" (a declared list of rule entries)'],
  [
    'persistAllowlist',
    'nothing — persistence is a per-decision choice at the approval prompt (approve forgets, ' +
      'always approve persists)',
  ],
];

/**
 * EXT-71 — `approvals.escalate` used to be a SEVERITY THRESHOLD (a string), and is now the third
 * rule LIST (an array of §3.1 entries). Only the old shape is an error, so the name could be
 * reused without stranding anyone: a non-array value gets the message that names the rung which
 * expresses the old intent, instead of a bare "expected array, received string".
 */
const RETIRED_ESCALATE_THRESHOLD_MESSAGE =
  'is now the third rule LIST (an array of {type, matcher, pattern} entries that always ask the ' +
  'human), not a severity threshold. There is no escalate threshold any more: at "assisted" and ' +
  '"auto" everything the auto-rater does not rate safe comes to you.';

/**
 * Retired `approvals.mode` VALUES → the rung that replaced them.
 *
 * Caught here rather than by the enum so the error NAMES the rung instead of listing five
 * identifiers and leaving the user to guess which one preserves their intent.
 *
 * **No rung is raised without the user choosing it.** That is the property to preserve when adding
 * an entry: a retired name remapped to something MORE permissive would raise a user's autonomy
 * setting on their behalf, at the moment they are least watching — the config already worked, so
 * nothing prompts them to re-read it.
 *
 * `ask` is the sole entry, and it does not preserve that property trivially: `write` auto-grants
 * working-folder file edits that `ask` prompted for, which is strictly a widening. It is safe here
 * only because nothing is remapped silently — every entry is a hard validation ERROR, and this one
 * offers `write` or `manual` as a labelled choice with the difference spelled out, so the user
 * picks. An entry that widened while merely warning, or while coercing, would break the property.
 *
 * **A pure rename does not belong here.** A value whose meaning survived under a new spelling is a
 * spelling nobody has, so an entry for it buys a nicer message for a config that was never
 * released, at the cost of keeping a dead vocabulary alive in the product. Only a value whose
 * MEANING changed — like `ask`, which splits across two modes — earns a row.
 *
 * `write` and `bypass` are deliberately ABSENT — they are live rung names, not retired ones.
 *
 * **`auto` is deliberately absent too, and that is a reversal.** It named the pre-2.0
 * rater-mediated mode and used to error here; it is now the canonical name of the most permissive
 * rated rung. Reviving the token is not a back-compat concern (Andrew, 2026-08-07): the value was
 * born during 2.0 alpha work, so no released configuration carries it with the old meaning. This
 * entry and the rename must land together — an `auto` left in this table makes the newly canonical
 * name a hard validation error on arrival.
 */
const RETIRED_APPROVAL_MODES: ReadonlyArray<readonly [string, string]> = [
  [
    'ask',
    '"write" (Gaunt Sloth edits files freely and asks about everything else) or "manual" ' +
      '(it asks before writing too)',
  ],
];

/**
 * EXT-114 — retired `agent.backend` VALUES → what to say instead. `[retired, replacement]`.
 *
 * Caught pre-parse for the same reason as `RETIRED_APPROVAL_MODES`: the enum's own message
 * would list the surviving identifier and leave the user to guess whether their setting still
 * means anything. It does not — `deep` named a runtime that no longer exists, so the value is a
 * HARD error rather than a coercion to `lean`. Coercing would silently run a different agent than
 * the config asked for, which is precisely the substitution a config file exists to prevent, and
 * the run that mattered (subagents, summarization, large-tool-result offload) would come back
 * looking like a capability regression with nothing to point at.
 */
const RETIRED_AGENT_BACKENDS: ReadonlyArray<readonly [string, string]> = [
  [
    'deep',
    '"lean" — the only backend there is. It carries the same toolset, system prompt, ' +
      'approval gate and checklist; what leaves with "deep" is the deepagents-only extras ' +
      '(the subagent "task" tool, summarization and large-tool-result offload)',
  ],
];

/**
 * Pointer to the migration path, appended to every deprecated-shape error so the user
 * always learns HOW to fix it, not just that it broke. Doc link only, per DOC-STYLE
 * rule 9 (user-visible doc references are absolute GitHub URLs).
 * GS2-5 (B15) will ship `gth config migrate` / `gth doctor --fix`; restore the command
 * reference here when that tooling lands.
 */
const MIGRATION_HINT =
  'See the 2.0 migration notes: https://github.com/pukeko-robotics/gaunt-sloth/blob/main/docs/MIGRATION.md';

/** A single deprecated-config-shape rejection: the offending `path` and the migration message. */
export interface DeprecatedConfigIssue {
  /** Dotted path of the offending key (e.g. `pr`, `commands.pr.contentProvider`). */
  path: string;
  /** Human message naming the canonical replacement + migration path. */
  message: string;
}

/**
 * CFG-26 — scan one `builtInTools` value (root or per-command) for the retired
 * `run_shell_command` approval knobs, pushing one issue per occurrence. Only the OBJECT registry
 * form can carry them (the legacy `string[]` form is names-only), so an array/non-object value is
 * a no-op. `pathPrefix` is `builtInTools` at the root and `commands.<name>.builtInTools` per
 * command, so the reported path points exactly at the offending key.
 */
function collectRetiredShellToolIssues(
  builtInTools: unknown,
  pathPrefix: string,
  issues: DeprecatedConfigIssue[]
): void {
  if (!builtInTools || typeof builtInTools !== 'object' || Array.isArray(builtInTools)) return;
  const shellEntry = (builtInTools as Record<string, unknown>)[SHELL_TOOL_REGISTRY_KEY];
  if (!shellEntry || typeof shellEntry !== 'object' || Array.isArray(shellEntry)) return;
  for (const [retired, replacement] of RETIRED_SHELL_TOOL_PAIRS) {
    if (Object.prototype.hasOwnProperty.call(shellEntry, retired)) {
      issues.push({
        path: `${pathPrefix}.${SHELL_TOOL_REGISTRY_KEY}.${retired}`,
        message:
          `Config property "${retired}" in ${pathPrefix}.${SHELL_TOOL_REGISTRY_KEY} is no longer ` +
          `supported in 2.0. Use ${replacement} instead. ${MIGRATION_HINT}`,
      });
    }
  }
  for (const [retired, replacement] of RETIRED_SHELL_TIMEOUT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(shellEntry, retired)) {
      issues.push({
        path: `${pathPrefix}.${SHELL_TOOL_REGISTRY_KEY}.${retired}`,
        message:
          `Config property "${retired}" in ${pathPrefix}.${SHELL_TOOL_REGISTRY_KEY} has been ` +
          `removed: a long command now moves to the background instead of being killed. ` +
          `${replacement} ${SHELL_TIMEOUT_MIGRATION_HINT}`,
      });
    }
  }
}

/**
 * CFG-27 — scan one `approvals` value (root or per-command) for the keys and `mode` values the
 * five-rung ladder retired, pushing one issue per occurrence. The scalar form carries no keys, so
 * only the object form can offend — except for a retired `mode` VALUE, which the scalar form can
 * carry directly (`"approvals": "auto"`), so both shapes are checked for that.
 *
 * `pathPrefix` is `approvals` at the root and `commands.<name>.approvals` per command, so the
 * reported path points exactly at the offending key.
 */
function collectRetiredApprovalsIssues(
  approvals: unknown,
  pathPrefix: string,
  issues: DeprecatedConfigIssue[]
): void {
  if (approvals === undefined || approvals === null) return;

  // The scalar sugar form: `"approvals": "auto"`. Only a retired VALUE is an issue here; an
  // unknown string is left to the enum, which lists the five valid rungs.
  if (typeof approvals === 'string') {
    for (const [retired, replacement] of RETIRED_APPROVAL_MODES) {
      if (approvals === retired) {
        issues.push({
          path: pathPrefix,
          message:
            `Approval mode "${retired}" is no longer supported: approvals is now one ordered ` +
            `ladder of five modes (${APPROVAL_RUNG_LIST}). ` +
            `Use ${replacement} instead. ${MIGRATION_HINT}`,
        });
      }
    }
    return;
  }

  if (typeof approvals !== 'object' || Array.isArray(approvals)) return;
  const block = approvals as Record<string, unknown>;

  for (const [retired, replacement] of RETIRED_APPROVALS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(block, retired)) {
      issues.push({
        path: `${pathPrefix}.${retired}`,
        message:
          `Config property "${retired}" in ${pathPrefix} is no longer supported: approvals is now ` +
          `one ordered ladder of five modes (${APPROVAL_RUNG_LIST}), ` +
          `and each mode fully determines behaviour. Use ${replacement}. ${MIGRATION_HINT}`,
      });
    }
  }

  // EXT-71 — `escalate` reused for the third rule list; only the retired THRESHOLD shape errors.
  if (block.escalate !== undefined && !Array.isArray(block.escalate)) {
    issues.push({
      path: `${pathPrefix}.escalate`,
      message:
        `Config property "escalate" in ${pathPrefix} ${RETIRED_ESCALATE_THRESHOLD_MESSAGE} ` +
        MIGRATION_HINT,
    });
  }

  // `rater` flattened from an object to a bare identity-profile name.
  const rater = block.rater;
  if (rater !== undefined && typeof rater !== 'string') {
    issues.push({
      path: `${pathPrefix}.rater`,
      message:
        `Config property "rater" in ${pathPrefix} is now a bare identity-profile name, not an ` +
        `object or a boolean (e.g. "rater": "safety-rater"). Whether the rater runs at all is ` +
        `decided by the mode: "assisted" and "auto" rate, the other three never do. ` +
        MIGRATION_HINT,
    });
  }

  for (const [retired, replacement] of RETIRED_APPROVAL_MODES) {
    if (block.mode === retired) {
      issues.push({
        path: `${pathPrefix}.mode`,
        message:
          `Approval mode "${retired}" is no longer supported: approvals is now one ordered ladder ` +
          `of five modes (${APPROVAL_RUNG_LIST}). Use ${replacement} ` +
          `instead. ${MIGRATION_HINT}`,
      });
    }
  }
}

/**
 * EXT-114 — scan the `agent` value for a retired `backend` name (`RETIRED_AGENT_BACKENDS`),
 * pushing one issue per occurrence so the error names the surviving backend and what the retired
 * one took with it.
 */
function collectRetiredAgentBackendIssues(
  agent: unknown,
  pathPrefix: string,
  issues: DeprecatedConfigIssue[]
): void {
  if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return;
  const backend = (agent as Record<string, unknown>).backend;
  for (const [retired, replacement] of RETIRED_AGENT_BACKENDS) {
    if (backend === retired) {
      issues.push({
        path: `${pathPrefix}.backend`,
        message:
          `Agent backend "${retired}" is no longer supported: Gaunt Sloth ships one agent ` +
          `backend. Use ${replacement}. ${MIGRATION_HINT}`,
      });
    }
  }
}

/**
 * GS2-28 — detect the removed pre-2.0 config shapes on the RAW input (read-only; no
 * mutation), returning one {@link DeprecatedConfigIssue} per occurrence. A non-empty
 * result is a HARD validation failure: 2.0 dropped back-compat coercion, so an old shape
 * must error and point at the fix rather than be silently remapped or ignored.
 *
 * Detects:
 * - (A) a COMMAND name (`COMMAND_KEYS`) at the config ROOT — must move under `commands.<cmd>`;
 * - (C) a deprecated `*Provider*` name (`DEPRECATED_ROOT_PAIRS` at root,
 *   `DEPRECATED_COMMAND_PAIRS` per command) — must use its `*Source*` replacement;
 * - (D, CFG-18) a removed per-command key folded into another (`REMOVED_COMMAND_KEYS`, e.g.
 *   `commands.<cmd>.devTools` → configure under `builtInTools`);
 * - (E, CFG-26) a retired `run_shell_command` approval knob (`RETIRED_SHELL_TOOL_PAIRS`) at
 *   EITHER `builtInTools.run_shell_command.*` or `commands.<cmd>.builtInTools.run_shell_command.*`
 *   — each message names the `approvals.*` key that replaced it;
 * - (F, CFG-27) a retired `approvals` key or `mode` value (`RETIRED_APPROVALS_KEYS`,
 *   `RETIRED_APPROVAL_MODES`) at EITHER `approvals.*` or `commands.<cmd>.approvals.*` —
 *   each message names the rung that replaced it;
 * - (G, EXT-114) a retired `agent.backend` value (`RETIRED_AGENT_BACKENDS`) — the message
 *   names the surviving backend and what the retired one took with it.
 *
 * Runs on the raw input specifically so nested `commands.*.contentProvider` is still visible
 * (zod's per-command `z.object` would strip it before any schema-embedded check could fire).
 * A genuinely-unknown key is NOT flagged here (it stays a warn-only unknown key), preserving
 * the deliberate typo-tolerance.
 */
export function findDeprecatedConfigIssues(raw: Record<string, unknown>): DeprecatedConfigIssue[] {
  const issues: DeprecatedConfigIssue[] = [];

  // (A) Command name used as a top-level key — command configs must live under commands.<cmd>.
  for (const command of COMMAND_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, command)) {
      issues.push({
        path: command,
        message:
          `Top-level command config "${command}" is no longer supported in 2.0. ` +
          `Move it under "commands.${command}". ${MIGRATION_HINT}`,
      });
    }
  }

  // (C) Deprecated *Provider* names at the config root.
  for (const [deprecated, canonical] of DEPRECATED_ROOT_PAIRS) {
    if (Object.prototype.hasOwnProperty.call(raw, deprecated)) {
      issues.push({
        path: deprecated,
        message:
          `Config property "${deprecated}" was renamed in 2.0. Use "${canonical}" instead. ` +
          MIGRATION_HINT,
      });
    }
  }

  // (E, CFG-26) Retired run_shell_command approval knobs at the ROOT builtInTools registry.
  collectRetiredShellToolIssues(raw.builtInTools, 'builtInTools', issues);

  // (F, CFG-27) Retired approvals keys / mode values in the ROOT approvals value.
  collectRetiredApprovalsIssues(raw.approvals, 'approvals', issues);

  // (G, EXT-114) Retired agent backend name. Root-only: `agent` is not a per-command key.
  collectRetiredAgentBackendIssues(raw.agent, 'agent', issues);

  // (C) Deprecated *Provider* names + (CFG-18) removed keys inside each commands.<name> block.
  const commands = raw.commands;
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const [name, cmd] of Object.entries(commands as Record<string, unknown>)) {
      if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
        for (const [deprecated, canonical] of DEPRECATED_COMMAND_PAIRS) {
          if (Object.prototype.hasOwnProperty.call(cmd, deprecated)) {
            issues.push({
              path: `commands.${name}.${deprecated}`,
              message:
                `Config property "${deprecated}" in commands.${name} was renamed in 2.0. ` +
                `Use "${canonical}" instead. ${MIGRATION_HINT}`,
            });
          }
        }
        // (CFG-18) removed per-command keys folded into another key (e.g. devTools → builtInTools).
        for (const [removed, replacement] of REMOVED_COMMAND_KEYS) {
          if (Object.prototype.hasOwnProperty.call(cmd, removed)) {
            issues.push({
              path: `commands.${name}.${removed}`,
              message:
                `Config property "${removed}" in commands.${name} is no longer supported in 2.0. ` +
                `Configure tools under "${replacement}" instead. ${MIGRATION_HINT}`,
            });
          }
        }
        // (E, CFG-26) retired run_shell_command approval knobs in this command's registry.
        collectRetiredShellToolIssues(
          (cmd as Record<string, unknown>).builtInTools,
          `commands.${name}.builtInTools`,
          issues
        );
        // (F, CFG-27) retired approvals keys / mode values in this command's approvals value.
        collectRetiredApprovalsIssues(
          (cmd as Record<string, unknown>).approvals,
          `commands.${name}.approvals`,
          issues
        );
      }
    }
  }

  return issues;
}

/**
 * EXT-70 §4.7.5 — the MCP server name that cannot be written about. A server key is
 * `z.string().min(1)` both under `approvals.mcp.servers` (§9) and on an `mcpTool` entry's `server`
 * field (§3.1), so a server keyed with the empty string is one no approvals rule and no trust
 * relationship can ever refer to by name. Its tools resolve to the unattributable-server sentinel:
 * fail-closed, which is safe, but also silently un-configurable — the user would get a server whose
 * every call is gated with no way to say anything about it and no error explaining why. Refused at
 * load, for the same reason as `RESERVED_MCP_SERVER_NAME`: a name whose rules cannot be
 * expressed is worse than a rejected config.
 */
const UNNAMEABLE_MCP_SERVER_NAME = '';

/**
 * EXT-71 §3.1/§9.1 — validate every entry in one `approvals` value's three rule lists (root or per
 * command), pushing one issue per problem with a path that points at the exact entry and field.
 *
 * **Why the entries are checked HERE rather than left to the schema parse**, given that
 * `approvalsSchema` already carries {@link approvalEntrySchema}: the parse names the path but not
 * the fix. A bare string in a rule list is refused by the schema as `expected object, received
 * string`, which is true and useless — the requirement for this grammar is the entry the user can
 * paste back over the line they wrote. Checking each entry here produces that sentence, and
 * because it runs BEFORE the parse it is the only one they read. The schema keeps the entries too,
 * so it stays the authority and the emitted JSON Schema still describes them.
 *
 * A bare string is handled separately from the rest, because its message is the migration
 * affordance: it renders the entry for the string that was actually found rather than a generic
 * example, since what the user needs is the line they can paste back over the one they wrote.
 */
function collectApprovalEntryIssues(
  approvals: unknown,
  pathPrefix: string,
  issues: DeprecatedConfigIssue[]
): void {
  if (!approvals || typeof approvals !== 'object' || Array.isArray(approvals)) return;
  const block = approvals as Record<string, unknown>;

  for (const listKey of APPROVAL_LIST_KEYS) {
    const list = block[listKey];
    if (list === undefined) continue;

    // A list written as something other than an array would otherwise read as the schema's
    // `expected array, received object` — the shape without the migration, which is the whole
    // point of this function. `escalate` is exempt: its non-array shape is the retired severity
    // threshold and gets its own migration message from `collectRetiredApprovalsIssues`.
    if (!Array.isArray(list)) {
      if (listKey !== 'escalate') {
        issues.push({
          path: `${pathPrefix}.${listKey}`,
          message:
            `must be a LIST of rule entries, not ${typeof list === 'object' ? 'an object' : `a ${typeof list}`}. ` +
            `Write it as an array, e.g. [ ${renderApprovalEntryForString('npm test')} ]. ` +
            MIGRATION_HINT,
        });
      }
      continue;
    }

    list.forEach((entry, index) => {
      const entryPath = `${pathPrefix}.${listKey}[${index}]`;

      if (typeof entry === 'string') {
        issues.push({
          path: entryPath,
          message:
            'bare strings are no longer accepted in an approvals rule list. Write the entry ' +
            `explicitly: ${renderApprovalEntryForString(entry)} — type, matcher and pattern are ` +
            `always required, and "matcher" may be exact, glob or regexp. ${MIGRATION_HINT}`,
        });
        return;
      }

      const parsed = approvalEntrySchema.safeParse(entry);
      if (parsed.success) return;
      for (const issue of parsed.error.issues) {
        issues.push({
          path: issue.path.length > 0 ? `${entryPath}.${issue.path.join('.')}` : entryPath,
          message: issue.message,
        });
      }
    });
  }
}

/**
 * EXT-70 §4.7/§9 — validate one `approvals.mcp` block, with a path that names the offending field.
 *
 * It runs PRE-PARSE for the same reason the rule entries do: the parse reports the shape, this
 * reports the fix. Here the user gets the server key, the field and (for a hint name) the value
 * they mistyped, rather than a type mismatch at the field it landed on.
 */
function collectMcpApprovalsIssues(
  approvals: unknown,
  pathPrefix: string,
  issues: DeprecatedConfigIssue[]
): void {
  if (!approvals || typeof approvals !== 'object' || Array.isArray(approvals)) return;
  const mcp = (approvals as Record<string, unknown>).mcp;
  if (mcp === undefined) return;

  const parsed = mcpApprovalsSchema.safeParse(mcp);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    issues.push({
      path:
        issue.path.length > 0 ? `${pathPrefix}.mcp.${issue.path.join('.')}` : `${pathPrefix}.mcp`,
      message: issue.message,
    });
  }
}

/**
 * EXT-71 §3.1 — every hard error the rule grammar defines, found on the RAW input: each entry in
 * `allow`/`deny`/`escalate` validated with a path that names the offending field
 * (`collectApprovalEntryIssues`), the `approvals.mcp` block (`collectMcpApprovalsIssues`),
 * and the two `mcpServers` keys no rule can refer to — `*` (`RESERVED_MCP_SERVER_NAME`, which
 * an entry already reads as "every server") and the empty name
 * (`UNNAMEABLE_MCP_SERVER_NAME`, which no entry's `server` field can hold). Both need to see
 * `mcpServers`, a sibling of `approvals` rather than a field of it.
 *
 * All of them are HARD errors, reported the same way {@link findDeprecatedConfigIssues} reports
 * its own, and — like it — this runs BEFORE the schema parse so the precise message is the only
 * one the user sees.
 *
 * PURE: it only reads the object. Kept separate from {@link findDeprecatedConfigIssues} because
 * these are not removed pre-2.0 shapes; they are rules of the current grammar.
 */
export function findApprovalsGrammarIssues(raw: Record<string, unknown>): DeprecatedConfigIssue[] {
  const issues: DeprecatedConfigIssue[] = [];

  const mcpServers = raw.mcpServers;
  if (mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers)) {
    if (Object.prototype.hasOwnProperty.call(mcpServers, RESERVED_MCP_SERVER_NAME)) {
      issues.push({
        path: `mcpServers.${RESERVED_MCP_SERVER_NAME}`,
        message:
          `"${RESERVED_MCP_SERVER_NAME}" is a reserved MCP server name: an approvals rule entry ` +
          `uses it to mean EVERY server, so a server of that name would make ` +
          `{ "type": "mcpTool", "server": "${RESERVED_MCP_SERVER_NAME}", ... } ambiguous. ` +
          'Rename the server to anything else. ' +
          MIGRATION_HINT,
      });
    }
    if (Object.prototype.hasOwnProperty.call(mcpServers, UNNAMEABLE_MCP_SERVER_NAME)) {
      issues.push({
        path: 'mcpServers.""',
        message:
          'an MCP server may not be keyed with an empty name: both an approvals rule entry ' +
          '({ "type": "mcpTool", "server": ... }) and a trust relationship under ' +
          '"approvals.mcp.servers" require a server name of at least one character, so nothing ' +
          "could ever be written about this server's tools — every call it makes would be gated " +
          'with no way to say otherwise. Give the server a name. ' +
          MIGRATION_HINT,
      });
    }
  }

  const collect = (approvals: unknown, prefix: string): void => {
    collectApprovalEntryIssues(approvals, prefix, issues);
    collectMcpApprovalsIssues(approvals, prefix, issues);
  };

  collect(raw.approvals, 'approvals');

  const commands = raw.commands;
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const [name, cmd] of Object.entries(commands as Record<string, unknown>)) {
      if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
        collect((cmd as Record<string, unknown>).approvals, `commands.${name}.approvals`);
      }
    }
  }

  return issues;
}

/**
 * CFG-68 — every `binaryFormats` entry naming a format type no provider can receive, found on the
 * RAW input, with the path that names the offending entry. CFG-74 — and every entry whose `type`
 * is missing or not a string, at the same path, for the same reason.
 *
 * **The half that is load-bearing is the missing/non-string one**, and it is load-bearing because
 * the enum's own sentence argues about a value the user never wrote. The enum's error hook renders
 * `issue.input`, so an entry with no `type` at all is refused as `undefined is not a binary format
 * type` — a sentence about a value, for an entry that has none. These two shapes get a sentence
 * naming the SHAPE instead ({@link malformedBinaryFormatTypeMessage}), and because the scan runs
 * BEFORE the parse — exactly as {@link findApprovalsGrammarIssues} arranges for its own — that is
 * the only sentence the user reads.
 *
 * The undeliverable-VALUE half says what the parse now says on its own, in the same words — both
 * routes render {@link undeliverableBinaryFormatMessage}, which is why one function owns that
 * sentence — and is kept so the vocabulary is refused on the RAW input, before any arm of the
 * union is tried.
 *
 * Only `type` is scanned. An entry's other fields, and an entry that is not an object, fall
 * through to the union, whose arms {@link formatConfigValidationError} descends into — so those
 * report at their own path too, in zod's words rather than in ours.
 *
 * PURE: it only reads the object.
 */
export function findUndeliverableBinaryFormatIssues(
  raw: Record<string, unknown>
): DeprecatedConfigIssue[] {
  const issues: DeprecatedConfigIssue[] = [];

  const collect = (binaryFormats: unknown, prefix: string): void => {
    // `false` (the off switch) and any non-array shape are the schema's business, not this scan's.
    if (!Array.isArray(binaryFormats)) return;
    binaryFormats.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
      const type = (entry as Record<string, unknown>).type;
      const path = `${prefix}.${index}.type`;
      if (typeof type !== 'string') {
        issues.push({ path, message: malformedBinaryFormatTypeMessage(type) });
        return;
      }
      if ((DELIVERABLE_BINARY_FORMAT_TYPES as readonly string[]).includes(type)) return;
      issues.push({ path, message: undeliverableBinaryFormatMessage(type) });
    });
  };

  collect(raw.binaryFormats, 'binaryFormats');

  const commands = raw.commands;
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const [name, cmd] of Object.entries(commands as Record<string, unknown>)) {
      if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
        collect((cmd as Record<string, unknown>).binaryFormats, `commands.${name}.binaryFormats`);
      }
    }
  }

  return issues;
}

/**
 * CFG-26 — one `approvals.rater` reference found in a raw config, with the dotted config path it
 * was found at (`approvals.rater` or `commands.<name>.approvals.rater`).
 */
export interface RaterProfileRef {
  /** Dotted config path of the `rater` key, for the error message. */
  path: string;
  /** The profile name as written. */
  profile: string;
}

/**
 * CFG-26 — collect every `approvals.rater` in a raw config (root + each `commands.<name>`).
 * CFG-27 flattened the key: it is a BARE identity-profile name, not `rater.profile`.
 *
 * PURE — it only reads the object; the caller decides whether each name RESOLVES. That split is
 * deliberate: profile resolution needs the filesystem, and `schema.ts` must stay pure so
 * `z.toJSONSchema` and every spec that validates a config object stay cwd-independent. The loader
 * pairs this with `resolveIdentityProfileConfigPath` to enforce the GS2-62 rule that an
 * unresolvable profile is a hard error, never a silent fallback to the main model.
 */
export function findApprovalsRaterProfiles(raw: Record<string, unknown>): RaterProfileRef[] {
  const refs: RaterProfileRef[] = [];

  const collect = (approvals: unknown, prefix: string): void => {
    // The scalar sugar form (`"approvals": "assisted"`) carries no rater.
    if (!approvals || typeof approvals !== 'object' || Array.isArray(approvals)) return;
    const rater = (approvals as Record<string, unknown>).rater;
    if (typeof rater === 'string' && rater.trim().length > 0) {
      refs.push({ path: `${prefix}.rater`, profile: rater.trim() });
    }
  };

  collect(raw.approvals, 'approvals');

  const commands = raw.commands;
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const [name, cmd] of Object.entries(commands as Record<string, unknown>)) {
      if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
        collect((cmd as Record<string, unknown>).approvals, `commands.${name}.approvals`);
      }
    }
  }

  return refs;
}

/**
 * CFG-26 — the ONE message for an `approvals.rater.profile` that does not resolve. Shared by the
 * loader (which hard-exits a real run) and {@link validateRawGthConfig} (which backs
 * `gth config validate`), so the validator can never green-light a config the runtime refuses.
 */
export function unresolvedRaterProfileMessage(ref: RaterProfileRef, searchedDir?: string): string {
  // `searchedDir` is what the CALLER actually looked in. It is a parameter rather than a constant
  // because a `--global` run searches `~/.gsloth/.gsloth-settings/<name>/`, and this module knows
  // nothing of the filesystem; naming the project dir there would send the user to the wrong place.
  const dir = searchedDir ?? `${GSLOTH_DIR}/${GSLOTH_SETTINGS_DIR}/${ref.profile}/`;
  return (
    `identity profile "${ref.profile}" not found ` +
    `(checked ${dir}). ` +
    'Create it with `gth config profile create`, or omit approvals.rater to rate ' +
    'with the main model.'
  );
}

/**
 * Render {@link DeprecatedConfigIssue}s as the same `  - <path>: <message>` block used for
 * Zod validation errors, so a deprecated-shape rejection reads identically to a type-mismatch
 * rejection (loader wraps it with `Invalid configuration in <source>:`).
 */
export function formatDeprecatedConfigIssues(issues: ReadonlyArray<DeprecatedConfigIssue>): string {
  return formatIssueLines(issues);
}

/**
 * Generate the JSON Schema for the raw config from {@link rawGthConfigSchema} using
 * zod 4's native `z.toJSONSchema`. The output is committed to
 * `packages/core/schema/gsloth-config.schema.json` and asserted by a golden test.
 */
export function generateConfigJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(rawGthConfigSchema, { io: 'input' }) as Record<string, unknown>;
}

/**
 * The structured outcome of validating a single raw config layer, WITHOUT any side
 * effects (no console output, no `exit`). This is the read-side counterpart to the
 * loader's `validateRawConfigLayer` (which warns + `exit`s inline): `gth config validate`
 * uses it to render its own output and choose its own exit code.
 */
export interface RawConfigValidationOptions {
  /**
   * CFG-26 — resolves an identity profile NAME to "does it exist?". Supplied by the loader
   * (`resolveIdentityProfileConfigPath`); omitted by pure/in-memory callers, which then skip the
   * `approvals.rater.profile` existence check.
   */
  resolveProfile?: (profile: string) => boolean;
  /**
   * Renders the directory {@link resolveProfile} searched, for the failure message. Supplied by the
   * loader, which alone knows whether this layer's profiles resolve in the project tree or under
   * `~/.gsloth`; `undefined` (from the hook or the field) means the project location.
   */
  describeProfileDir?: (profile: string) => string | undefined;
}

export interface RawConfigValidationResult {
  /** True when the config parses against the schema (unknown keys do NOT make it false). */
  ok: boolean;
  /** Non-fatal advisories: unknown top-level keys (likely typos). Deprecated shapes are hard errors, not warnings. */
  warnings: string[];
  /** Present only when `ok` is false: the path-scoped, multi-line validation message. */
  errorMessage?: string;
}

/**
 * Validate a freshly-loaded raw config object against {@link rawGthConfigSchema} and
 * report the outcome as data (a pure function — no `displayWarning`/`exit`). Mirrors the
 * loader's policy: a removed pre-2.0 shape (a top-level command key or a deprecated
 * `*Provider*` name) is a HARD failure that names the fix, unknown top-level keys warn but
 * do not fail, and a genuine type mismatch on a known field fails with a path-scoped message.
 *
 * Read-only: `findDeprecatedConfigIssues`, `findUnknownTopLevelKeys` and `safeParse` never
 * mutate `raw`, so no defensive copy is needed.
 */
export function validateRawGthConfig(
  raw: Record<string, unknown>,
  options?: RawConfigValidationOptions
): RawConfigValidationResult {
  const warnings: string[] = [];

  // Only an object config can carry deprecated/unknown keys. A null/array/primitive config is
  // handed straight to safeParse (below), which returns a clean "expected object" failure — the
  // scans would otherwise throw a raw TypeError, and coercing to {} would wrongly report ok:true.
  if (isRecordConfig(raw)) {
    // Removed pre-2.0 shapes short-circuit before the unknown-key warning: any deprecated name
    // present is hard-rejected here (and so never doubles as an unknown-key warning).
    const deprecatedIssues = findDeprecatedConfigIssues(raw);
    if (deprecatedIssues.length > 0) {
      return {
        ok: false,
        warnings: [],
        errorMessage: formatDeprecatedConfigIssues(deprecatedIssues),
      };
    }

    // CFG-68 / CFG-74 — a `binaryFormats` entry whose type no provider can receive, or that has no
    // string type at all. Before the parse for a mechanical reason: the union around this field
    // collapses the schema's own message and the entry's index. See
    // findUndeliverableBinaryFormatIssues.
    const binaryFormatIssues = findUndeliverableBinaryFormatIssues(raw);
    if (binaryFormatIssues.length > 0) {
      return {
        ok: false,
        warnings: [],
        errorMessage: formatDeprecatedConfigIssues(binaryFormatIssues),
      };
    }

    // EXT-71 — the rule-grammar errors that need to be seen before the schema parse, so the
    // message that explains the fix is the only one the user reads.
    const grammarIssues = findApprovalsGrammarIssues(raw);
    if (grammarIssues.length > 0) {
      return {
        ok: false,
        warnings: [],
        errorMessage: formatDeprecatedConfigIssues(grammarIssues),
      };
    }

    const unknownKeys = findUnknownTopLevelKeys(raw);
    if (unknownKeys.length > 0) {
      warnings.push(
        `Unknown top-level config ${unknownKeys.length === 1 ? 'key' : 'keys'}: ` +
          `${unknownKeys.join(', ')} (kept as-is but ignored by Gaunt Sloth; check for typos).`
      );
    }
  }

  const result = rawGthConfigSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, warnings, errorMessage: formatConfigValidationError(result.error) };
  }

  // CFG-26 — `approvals.rater.profile` strict resolution, when the caller supplies a resolver.
  // The predicate is INJECTED rather than imported so this module stays pure (it feeds
  // `z.toJSONSchema`, and every spec that validates a config object must stay cwd-independent),
  // while `gth config validate` still agrees with the loader instead of green-lighting a config
  // the next real run hard-exits on. Without a resolver the check is skipped, preserving the
  // in-memory callers (e.g. the profile scaffolder).
  if (options?.resolveProfile && isRecordConfig(raw)) {
    const unresolved = findApprovalsRaterProfiles(raw).filter(
      (ref) => !options.resolveProfile!(ref.profile)
    );
    if (unresolved.length > 0) {
      return {
        ok: false,
        warnings,
        errorMessage: formatIssueLines(
          unresolved.map((ref) => ({
            path: ref.path,
            message: unresolvedRaterProfileMessage(ref, options.describeProfileDir?.(ref.profile)),
          }))
        ),
      };
    }
  }

  return { ok: true, warnings };
}
