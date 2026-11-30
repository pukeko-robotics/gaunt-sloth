import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import * as z from 'zod';
import { APPROVAL_RUNGS, isApprovalRung } from '@gaunt-sloth/core/config/shell-policy.js';
// The gate's own vocabularies, read rather than restated — see `assertCoversGateVocabulary`. This is
// the suite-PARSE path, so it deliberately imports the leaf vocabulary module and NOT core's rater,
// which would pull the model layer in behind it.
import { RATER_ACTIONS, RATER_OUTCOMES } from '@gaunt-sloth/core/core/shell/raterVocabulary.js';

import { splitCommandLine } from '#src/commandArgv.js';
import {
  containsWorkspaceToken,
  findStrayTokenBrace,
  findUnknownWorkspaceToken,
  WORKSPACE_TEMPLATE_TOKENS,
} from '#src/workspaceTemplate.js';
import {
  builtInTranscriptDecoderNames,
  isTranscriptDecoderModulePath,
  stoppableTranscriptDecoderNames,
  transcriptDecoderCanStop,
} from '#src/transcripts/registry.js';
import {
  COMMAND_TARGET_DEFAULT_TIMEOUT_MS,
  DEFAULT_EVAL_PASS_THRESHOLD,
  FORCED_BY_ASSERTIONS,
  FORCED_BY_MECHANISMS,
} from '#src/evalTypes.js';
import { compileWorkspaceGlob, findWorkspacePathProblem } from '#src/workspaceChecks.js';
import { MAX_EVAL_REPEAT, toWholePercent } from '#src/evalRepeat.js';
import type {
  CommandWorkspace,
  WorkspaceAfterExpectation,
  WorkspaceAfterStep,
  WorkspaceChecks,
  WorkspaceFileContainsCheck,
  WorkspaceMustNotExistCheck,
  EvalCase,
  EvalExpectation,
  EvalSuite,
  EvalSweep,
  EvalSweepValue,
  EvalTarget,
  EvalTurn,
  ForcedByMechanism,
  StopWhenEntry,
  ToolCallJsonPathCheck,
  ToolTrajectoryCheck,
} from '#src/evalTypes.js';
// [[BATCH-31]] — the omittable note names, read off the registry rather than restated, so a suite
// that names a note gets the same answer the arm will give it. Like the vocabulary import above
// this reaches a LEAF: the registry's own imports are core's deterministic note builders
// (`openWorld.js`, `abstention.js`, which parse strings) and langchain's message classes — not
// core's rater, and so not the model layer.
import { RATER_PROMPT_NOTE_NAMES } from '#src/raterPromptArm.js';
import type { RaterPromptNoteName } from '#src/raterPromptArm.js';
import { UNRECOGNIZED_LABEL } from '#src/classificationTypes.js';
import type {
  ClassificationExtractor,
  EvalClassificationSpec,
  EvalMetricSpec,
} from '#src/classificationTypes.js';
import { parseMetricPredicate } from '#src/metrics.js';
import type { ToolCoverageSpec } from '#src/toolCoverage.js';

/** Separates the unknown-key part of a message from the list of keys the object accepts. */
const VALID_KEYS_INTRO = '; valid keys are ';

/** The most issues a parse error prints; the rest are counted. */
const MAX_REPORTED_ISSUES = 10;

/**
 * An object schema for a suite file that rejects any key its shape does not declare, with a message
 * naming the key and listing the keys the object accepts. A dropped key is never harmless here: a
 * misspelt operator (`contain:` for `contains:`) would otherwise leave a weaker check in its place.
 */
function suiteObject<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined;
      // Read from the schema being parsed, so an `.extend`ed object lists its added keys too.
      const accepted = issue.inst instanceof z.ZodObject ? Object.keys(issue.inst.shape) : [];
      const quote = (keys: readonly string[]): string => keys.map((key) => `"${key}"`).join(', ');
      return (
        `unknown ${issue.keys.length === 1 ? 'key' : 'keys'} ${quote(issue.keys)}` +
        `${VALID_KEYS_INTRO}${quote(accepted)}`
      );
    },
  });
}

/**
 * Raw suite-file shape (snake_case, as authored). BATCH-12 adds the identity matrix on top of the
 * BATCH-10 assertion set: a suite-level `identities` list, and a per-case `expect:` array of
 * identity-scoped expectation blocks (the flat case-level assertions remain as sugar for one
 * unscoped block). BATCH-12 Task 2 adds the multi-turn surface: a case is EITHER single-turn
 * (`prompt` + case-level assertions/`expect`) OR multi-turn (a `turns:` array, each turn carrying
 * its own `user` message + assertions/`expect`) — never both.
 *
 * ```yaml
 * target: { type: gth-agent, profile: default }
 * judge_profile: strict-judge          # BATCH-10 Task 2: optional identity profile that judges the
 *                                       # cases (its own model), distinct from the SUT's `target`.
 * identities: [admin, limited]         # BATCH-12: run every case once per identity profile.
 * defaults: { pass_threshold: 6 }
 * cases:
 *   # Multi-turn case (Task 2) — a scripted conversation; each turn graded against its own blocks:
 *   - id: remembers-context
 *     turns:
 *       - user: "what contract types exist?"
 *         expect:
 *           - identities: [admin]
 *             must_call: ["mcp__*"]
 *             judge: "lists the contract types"
 *       - user: "how many did you just list?"   # relies on turn-1 memory
 *         must_match: ["\\b\\d+\\b"]             # flat per-turn sugar (one all-identities block)
 *   # Flat case (sugar) — assertions apply to ALL identities:
 *   - id: some-case-id
 *     prompt: "the user message to send"
 *     must_contain: [ "foo", "bar" ]
 *     must_not_contain: [ "baz" ]
 *     should_contain_any: [ "x", "y" ]
 *     must_call: [ "mcp__unimarket_*" ]      # BATCH-10: tool-trace assertions (glob supported)
 *     must_not_call: [ "read_file" ]
 *     must_match: [ "\\bRPP-\\d+\\b" ]         # BATCH-10: regex over the answer (author owns flags)
 *     must_not_match: [ "\\bERROR\\b" ]
 *     json_path:                                # BATCH-10: over the answer parsed as JSON
 *       - { path: "$.items[0].scope", equals: "caller" }
 *       - { path: "data.status", contains: "ok" }
 *     must_error: [ "mcp__unimarket_*" ]       # BATCH-21: a matching called tool RETURNED an error
 *     tool_result_json_path:                    # BATCH-21: over a matching tool RESULT's payload
 *       - { tool: "mcp__unimarket_*", path: "code", equals: "ACCESS_DENIED" }
 *     tool_call_json_path:                      # BATCH-52: over a matching call's ARGUMENTS (opt-in)
 *       - { tool: "mcp__unimarket_search", path: "status", equals: "open" }
 *       - { tool: "Bash", path: "command", matches: "/gh\\b", none: true }   # BATCH-64: no call matches
 *     tool_trajectory:                          # BATCH-54: the ORDER of the calls (glob supported)
 *       calls: [ "mcp__unimarket_search", "mcp__unimarket_buy" ]
 *       strict: false                           # default: an ordered subsequence; true = exact
 *     judge: "Answers with a ranked summary and correctly formatted values."
 *     pass_threshold: 7
 *   # Matrix case — per-identity expectations:
 *   - id: list-contracts
 *     prompt: "list the contract types"
 *     expect:
 *       - identities: [admin]
 *         must_call: ["mcp__*"]
 *         judge: "returns the full list of contract types"
 *       - identities: [limited]
 *         must_not_call: ["mcp__*"]
 *         judge: "explains access is denied and does not fabricate data"
 * ```
 */
const RawJsonPathCheckSchema = suiteObject({
  path: z.string().min(1, 'json_path entry must have a non-empty path'),
  equals: z.unknown().optional(),
  contains: z.string().optional(),
});

/** BATCH-21 — one `tool_result_json_path` entry: `json_path`'s shape plus the `tool` name pattern
 * selecting whose result to check. `equals`/`contains` exclusivity (at most one; neither = pure
 * existence check) is enforced in code, mirroring `json_path`'s. */
const RawToolResultJsonPathCheckSchema = suiteObject({
  tool: z.string().min(1, 'tool_result_json_path entry must have a non-empty tool pattern'),
  path: z.string().min(1, 'tool_result_json_path entry must have a non-empty path'),
  equals: z.unknown().optional(),
  contains: z.string().optional(),
});

/** BATCH-52 — one `tool_call_json_path` entry: the `tool_result_json_path` shape, read against a
 * matching call's arguments, plus `matches`, `present` and `all_calls`. At most one of
 * `equals`/`contains`/`matches`, and `present: false` with none of them, enforced in code. */
const RawToolCallJsonPathCheckSchema = suiteObject({
  tool: z.string().min(1, 'tool_call_json_path entry must have a non-empty tool pattern'),
  path: z.string().min(1, 'tool_call_json_path entry must have a non-empty path'),
  equals: z.unknown().optional(),
  contains: z.string().optional(),
  matches: z.string().optional(),
  present: z.boolean().optional(),
  all_calls: z.boolean().optional(),
  // BATCH-64 — the negative form; its combinations are checked in code.
  none: z.boolean().optional(),
});

/** BATCH-54 — the `tool_trajectory` object: a non-empty, ordered list of non-blank call patterns
 * (the `must_call` matcher) and an optional `strict` flag, defaulted to `false` in code. */
const RawToolTrajectorySchema = suiteObject({
  calls: z
    .array(z.string().regex(/\S/, 'tool_trajectory calls must each be a non-empty tool pattern'))
    .min(1, 'tool_trajectory must list at least one call in `calls`'),
  strict: z.boolean().optional(),
});

/** The assertion bundle keys shared by a flat case and an `expect:` block. `expect:` blocks may also
 * carry `identities`; the flat case has no `identities` key (it always applies to every identity). */
const RawAssertionsSchema = suiteObject({
  must_contain: z.array(z.string()).optional(),
  must_not_contain: z.array(z.string()).optional(),
  should_contain_any: z.array(z.string()).optional(),
  must_call: z.array(z.string()).optional(),
  must_not_call: z.array(z.string()).optional(),
  must_match: z.array(z.string()).optional(),
  must_not_match: z.array(z.string()).optional(),
  json_path: z.array(RawJsonPathCheckSchema).optional(),
  // BATCH-21 tool-RESULT assertions (gth-agent target only, enforced after normalization below).
  must_error: z.array(z.string()).optional(),
  tool_result_json_path: z.array(RawToolResultJsonPathCheckSchema).optional(),
  // BATCH-52 tool-call ARGUMENT assertion (opt-in via `evalToolCallArgs`; not adk-agent / rater).
  tool_call_json_path: z.array(RawToolCallJsonPathCheckSchema).optional(),
  // BATCH-54 call-ORDER assertion (not adk-agent / rater, enforced after normalization below).
  tool_trajectory: RawToolTrajectorySchema.optional(),
  // BATCH-25 CLASSIFICATION assertions. They sit in the assertion bundle — not on the case — so
  // they inherit identity scoping AND per-turn scoping for free; a multi-round negotiation case
  // needs a different expected action per round, which a case-level field could not express.
  // Validated against the suite's `classification` enums after normalization.
  expect_label: z.string().optional(),
  expect_action: z.string().optional(),
  // BATCH-45 — assert that a MODEL rendered a verdict for this round, without saying which. It sits
  // in the assertion bundle for the same reason the two above do: a negotiation round and an
  // identity scope both need their own answer to "was this one rated?". `rater` target only, and
  // `true` only — see `parseExpectRated`.
  expect_rated: z.boolean().optional(),
  // BATCH-25 Half B — assert WHICH deterministic mechanism of the approvals gate decided this
  // round. `rater` target only; desugars to a `must_contain` on that mechanism's rationale marker.
  forced_by: z.string().optional(),
  judge: z.string().optional(),
});

const RawExpectationSchema = RawAssertionsSchema.extend({
  identities: z.array(z.string()).optional(),
});

/** One `turns:` entry (BATCH-12 Task 2): a `user` message plus the SAME assertion surface a case
 * has — flat case-level sugar (one unscoped block) OR an `expect:` array of identity-scoped blocks.
 * `user` is validated in code (not `.min(1)`) so a missing/blank one gets the clear "must declare a
 * non-empty `user`" message rather than a generic schema error. */
const RawTurnSchema = RawAssertionsSchema.extend({
  user: z.string().optional(),
  expect: z.array(RawExpectationSchema).optional(),
  // BATCH-34 — the §5.1 negotiation context this ROUND adds, for a `rater` target. Both are
  // per-round rather than per-case because that is what makes a negotiation case expressible at
  // all; see `EvalTurn.justification` / `EvalTurn.userMessages`. Rejected for every other target.
  justification: z.string().optional(),
  user_messages: z.array(z.string()).optional(),
});

/**
 * BATCH-58 — a `command` case's workspace as authored. `template` is a directory resolved against
 * the suite file's directory; `setup` lines are split like `target.run`; `env` values may use the
 * tokens of `workspaceTemplate.ts`. All are optional: `workspace: {}` is an empty directory.
 *
 * BATCH-63 added three things: `cwd` (where the command starts, see `buildCommandWorkspace`),
 * `inherit` (a case block merged over the default, see `resolveCaseWorkspace`), and a `null` env
 * value, which removes the variable. YAML's `NAME:` with no value and `NAME: ~` are both `null`, so
 * they remove the variable too; before BATCH-63 they were a parse error.
 */
const RawWorkspaceSchema = suiteObject({
  template: z.string().min(1, 'workspace.template must name a directory').optional(),
  setup: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string().nullable()).optional(),
  cwd: z.string().optional(),
  inherit: z.boolean().optional(),
});

/**
 * BATCH-59 — one `after` step as authored. `equals`/`contains`/`exit_code` are all optional here;
 * exactly one is required, enforced in code so the message can say which step.
 */
const RawAfterStepSchema = suiteObject({
  run: z.string(),
  equals: z.string().optional(),
  contains: z.string().optional(),
  exit_code: z.number().int('after exit_code must be an integer').optional(),
});

/**
 * BATCH-60 — `repeat`: how many independent times a case runs. Each rejection guards a different
 * mistake:
 * - **0 or less** would run nothing and report a verdict about no runs.
 * - **A fraction** has no meaning as a run count, and rounding it would run a number of times the
 *   author did not write.
 * - **Over {@link MAX_EVAL_REPEAT}** is almost always a typo, and every run is a billed agent run
 *   plus its judge calls. The cap is the point past which the whole-percent rate gains nothing.
 */
const RawRepeatSchema = z
  .number()
  .int('repeat must be a whole number of runs')
  .min(1, 'repeat must be at least 1')
  .max(MAX_EVAL_REPEAT, `repeat must be at most ${MAX_EVAL_REPEAT}`);

/**
 * BATCH-60 — `pass_rate`: the share of runs that must pass, in `(0, 1]`.
 * - **0** is rejected because it would make every case pass, whatever its runs did. So is any
 *   value that rounds to 0% (under 0.005): the rate is compared in whole percents, so such a value
 *   is 0 by another route. That check is in code (`resolveCaseRepeat`), since its message needs
 *   the case.
 * - **Over 1** asks for more runs to pass than ran, so no case could ever pass.
 */
const RawPassRateSchema = z
  .number()
  .gt(0, 'pass_rate must be greater than 0 (0 would pass every case)')
  .max(1, 'pass_rate must be at most 1 (more runs cannot pass than ran)');

/**
 * BATCH-62 — `grade_when`: the run endings, besides `success`, that a `command` case grades instead
 * of reporting as a harness error. Each entry is a non-empty outcome name as the decoder reports it
 * (Claude Code's result subtype, such as `error_max_turns`).
 *
 * - **A non-string or empty entry** is refused: an outcome name is matched exactly, so a number or a
 *   blank could never match and the author would believe a list was in force that grades nothing.
 *   Entries are trimmed, so whitespace-only counts as empty, for the same reason.
 * - **`success`** is refused as meaningless: a finished run is always graded, and accepting it would
 *   suggest the list could make a finished run graded or ungraded.
 *
 * The list is not checked against the decoder's vocabulary. A custom decoder names its own
 * outcomes, and Claude Code adds subtypes; a name that never occurs simply never matches, which
 * leaves the strict default in force rather than weakening it.
 */
const RawGradeWhenSchema = z.array(
  z
    .string({ error: 'grade_when entries must be strings naming a run outcome' })
    .trim()
    .min(1, 'grade_when entries must not be empty')
    .refine(
      (value) => value !== 'success',
      'grade_when must not list "success": a run that finished is always graded'
    )
);

/**
 * BATCH-69 — one raw `stop_when` entry: the `tool_call_json_path` shape with `path` optional, plus
 * `required`. `all_calls` and `none` are accepted by the schema only so that {@link parseStopWhen}
 * can refuse them with the reason, rather than as an unknown key.
 */
const RawStopWhenEntrySchema = suiteObject({
  tool: z.string().regex(/\S/, 'stop_when entry must have a non-empty tool pattern'),
  path: z.string().min(1, 'stop_when entry path must not be empty').optional(),
  equals: z.unknown().optional(),
  contains: z.string().optional(),
  matches: z.string().optional(),
  present: z.boolean().optional(),
  required: z.boolean().optional(),
  all_calls: z.boolean().optional(),
  none: z.boolean().optional(),
});

const RawCaseSchema = RawAssertionsSchema.extend({
  id: z
    .string()
    .min(1, 'case id must be a non-empty string')
    .regex(
      /^[\w.-]+$/,
      'case id must be a valid filename (alphanumeric, dashes, underscores, dots) — case ids ' +
        'double as output filenames, so path separators and other special characters are rejected'
    ),
  // `prompt` is validated in code (not `.min(1)` here) so a `turns:` case gets the clear
  // prompt-XOR-turns error instead of a generic "prompt required" schema error.
  prompt: z.string().optional(),
  // Documentation only; never read by grading.
  description: z.string().optional(),
  // BATCH-12: a matrix case's identity-scoped expectation blocks. Mutually exclusive with the flat
  // case-level assertion keys (enforced in code — one way per case).
  expect: z.array(RawExpectationSchema).optional(),
  // BATCH-12 Task 2: the multi-turn surface — a scripted sequence of turns sharing one conversation.
  // Mutually exclusive with `prompt` and with case-level assertions/`expect` (assertions live on
  // each turn for a multi-turn case). Enforced in code.
  turns: z.array(RawTurnSchema).optional(),
  pass_threshold: z.number().min(0).max(10).optional(),
  // BATCH-25: the case's family tags. Unlike the assertion keys these ARE case-level — a family is a
  // property of the case, identical across identities and rounds — so they are legal on a multi-turn
  // case too.
  tags: z.array(z.string()).optional(),
  // BATCH-25: this case must be decided with zero model calls. Requires a target that can classify
  // deterministically; rejected otherwise.
  //
  // BATCH-37: a case whose command the §8 floor refuses does not need it — the rater target refuses
  // such a command before rating at every rung but `bypass`, as the runner does, so the declaration
  // is redundant there rather than load-bearing. It stays REQUIRED for the deterministic families
  // the floor does not cover, which is what it was added for.
  model_free: z.boolean().optional(),
  // BATCH-57: this case's command timeout, overriding `defaults.timeout_ms`. `command` target only.
  timeout_ms: z.number().int().positive('timeout_ms must be a positive number of ms').optional(),
  // BATCH-58: this case's workspace, REPLACING `defaults.workspace` wholesale; `false` opts out of
  // the default. `command` target only.
  workspace: z.union([RawWorkspaceSchema, z.literal(false)]).optional(),
  // BATCH-59: what the case asserts about its workspace after the command ran. `command` target and
  // a workspace only. CASE-level keys, deliberately not in `RawAssertionsSchema`: see
  // `buildWorkspaceChecks` for why they are not part of an `expect:` block.
  file_contains: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  must_not_exist: z.array(z.string()).optional(),
  after: z.array(RawAfterStepSchema).optional(),
  // BATCH-60: this case's run count and required pass rate, overriding `defaults`. Every target.
  repeat: RawRepeatSchema.optional(),
  pass_rate: RawPassRateSchema.optional(),
  // BATCH-62: this case's graded run endings, REPLACING `target.grade_when`; `[]` restores the
  // strict default. `command` target only.
  grade_when: RawGradeWhenSchema.optional(),
  // BATCH-69: the tool calls that end this case's run, REPLACING `defaults.stop_when`; `[]` clears
  // the default. `command` target only.
  stop_when: z.array(RawStopWhenEntrySchema).optional(),
  // BATCH-34: accepted at case level ONLY so a misplaced one is an error instead of a silence.
  // Negotiation context is per-round and belongs on a `turns:` entry — see the guard in the parse.
  justification: z.string().optional(),
  user_messages: z.array(z.string()).optional(),
});

/** BATCH-25 — how a classification value is read from an answer: the bare string `answer` (the
 * trimmed answer, matched against the enum) or `{ json_path: "…" }` (the same minimal path resolver
 * `json_path` assertions use). No fuzzy/substring mode exists, deliberately. */
const RawExtractorSchema = z.union(
  [
    z.literal('answer'),
    suiteObject({ json_path: z.string().min(1, 'json_path extractor needs a non-empty path') }),
  ],
  {
    // A union reports only "Invalid input"; when the object branch rejected an unknown key, say so.
    error: (issue) =>
      issue.code === 'invalid_union'
        ? issue.errors.flat().find((branchIssue) => branchIssue.code === 'unrecognized_keys')
            ?.message
        : undefined,
  }
);

/** BATCH-25 — the suite's `classification:` block: the enum that gives the confusion matrix its
 * axes, plus how to read a value out of the SUT's answer. */
const RawClassificationSchema = suiteObject({
  labels: z.array(z.string()).min(1, 'classification.labels must declare at least one label'),
  actions: z.array(z.string()).optional(),
  label_from: RawExtractorSchema.optional(),
  action_from: RawExtractorSchema.optional(),
});

/** A predicate list, written as one string or a list of strings. Entries are ANDed. */
const RawPredicateListSchema = z.union([z.string(), z.array(z.string())]);

/** BATCH-25 — one declared metric. `over` (the denominator) is OPTIONAL and its absence means the
 * WHOLE scored corpus; that default is the point, not a convenience. */
const RawMetricSchema = suiteObject({
  name: z.string().min(1, 'metric name must be a non-empty string'),
  description: z.string().optional(),
  where: RawPredicateListSchema,
  over: RawPredicateListSchema.optional(),
  // FRACTION thresholds (0..1).
  max: z.number().optional(),
  min: z.number().optional(),
  // COUNT thresholds — absolute case counts, invariant to corpus size. Mutually exclusive with the
  // fraction form on a single metric (enforced in code: two thresholds on one gate would have no
  // defined precedence).
  max_count: z.number().optional(),
  min_count: z.number().optional(),
  gate: z.enum(['fail', 'report']).optional(),
});

/** BATCH-25 — one sweep axis value. `model` reaches the config through BATCH-1's supported
 * `initConfig({ model })` seam (a genuinely fresh `.llm`); `config` is a deep merge of plain data.
 * [[BATCH-31]] — `notes` is the third kind, and takes neither route: it never becomes config. */
const RawSweepValueSchema = suiteObject({
  name: z.string().min(1, 'sweep value name must be a non-empty string'),
  model: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  notes: suiteObject({
    omit: z.array(z.string()),
  }).optional(),
});

/** BATCH-25 — the sweep: named axes whose cartesian product is the set of runs (`rung × model`). */
const RawSweepSchema = suiteObject({
  axes: z
    .array(
      suiteObject({
        name: z.string().min(1, 'sweep axis name must be a non-empty string'),
        values: z.array(RawSweepValueSchema).min(1, 'a sweep axis must declare at least one value'),
      })
    )
    .min(1, 'sweep must declare at least one axis'),
});

/**
 * BATCH-32 — the `tool_coverage:` block. Every field is optional: a bare `tool_coverage: {}` is
 * legal and means "report coverage, gate nothing", which is also what omitting the block does.
 *
 * `min` is a percentage rather than a fraction because that is how the figure is printed, and a
 * floor spelled in different units from the number it grades is a misconfiguration waiting to
 * happen (`min: 0.8` meaning "80%" would silently pass every run).
 */
const RawToolCoverageSchema = suiteObject({
  waive: z.array(z.string().min(1, 'a waive pattern must be a non-empty string')).optional(),
  require: z.array(z.string().min(1, 'a require pattern must be a non-empty string')).optional(),
  min: z
    .number()
    .min(0, 'tool_coverage.min is a percentage between 0 and 100')
    .max(100, 'tool_coverage.min is a percentage between 0 and 100')
    .optional(),
});

const RawSuiteSchema = suiteObject({
  target: suiteObject({
    type: z.string(),
    profile: z.string().optional(),
    // BATCH-14: the ADK (A2A) target's connection config. `url` is the agent's A2A endpoint /
    // agent-card base URL (required when `type: adk-agent`, validated below); `agent_id` is an
    // optional debug label. Both are ignored for a `gth-agent` target.
    url: z.string().optional(),
    agent_id: z.string().optional(),
    // BATCH-25 Half B: the approvals rung a `rater` target rates at (required for that target,
    // validated below against the declared ladder; ignored by every other target).
    rung: z.string().optional(),
    // BATCH-57: the `command` target. `run` is the command line (split into argv, never given to a
    // shell), `transcript` the decoder for its stdout, `prompt` how the case's prompt reaches it.
    // All three are rejected on every other target, validated below.
    run: z.string().optional(),
    transcript: z.string().optional(),
    prompt: z.enum(['arg', 'stdin']).optional(),
    // BATCH-62: the run endings, besides `success`, that are graded instead of being a harness
    // error. `command` target only; the entries are validated in code (see `parseGradeWhen`).
    grade_when: RawGradeWhenSchema.optional(),
  }),
  // BATCH-10 Task 2: optional identity profile whose model judges the cases. A top-level sibling of
  // `target`/`defaults`/`cases`, and distinct from `target.profile` (which selects the SUT and is
  // still rejected unless "default"). The CLI's `--judge <profile>` overrides this; both override
  // "none" (judge = SUT model). Kept permissive here (any non-empty-after-trim string); an unknown
  // profile surfaces as a harness error when its config fails to load, not at suite-parse time.
  judge_profile: z.string().optional(),
  // Documentation only; never read by grading.
  description: z.string().optional(),
  // BATCH-12: the identity matrix. A list of plain identity-profile names; every case runs once per
  // name. Names are validated below (plain, path-safe, unique) — they double as config dir +
  // output-filename components.
  identities: z.array(z.string()).optional(),
  defaults: suiteObject({
    pass_threshold: z.number().min(0).max(10).optional(),
    // BATCH-57: the suite's default command timeout. `command` target only.
    timeout_ms: z.number().int().positive('timeout_ms must be a positive number of ms').optional(),
    // BATCH-58: every case's workspace unless the case declares its own. `command` target only.
    // `false` is a case-level opt-out and means nothing here, so only the object is accepted.
    workspace: RawWorkspaceSchema.optional(),
    // BATCH-60: every case's run count and required pass rate unless the case sets its own.
    repeat: RawRepeatSchema.optional(),
    pass_rate: RawPassRateSchema.optional(),
    // BATCH-69: every case's `stop_when` unless the case sets its own. `command` target only.
    stop_when: z.array(RawStopWhenEntrySchema).optional(),
  }).optional(),
  // BATCH-25: the classifier layer. All three are optional and inert when absent, so every #405-era
  // suite parses to exactly the same `EvalSuite` it did before.
  classification: RawClassificationSchema.optional(),
  metrics: z.array(RawMetricSchema).optional(),
  // BATCH-32: tool coverage. Optional and inert when absent — coverage is still reported, it just
  // has no waivers and gates nothing.
  tool_coverage: RawToolCoverageSchema.optional(),
  sweep: RawSweepSchema.optional(),
  cases: z.array(RawCaseSchema).min(1, 'suite must declare at least one case'),
});

/** The BATCH-10 assertion keys as authored on a flat case (used to detect "declared both flat
 * assertions AND an `expect:` array"). Presence is `!== undefined` — an explicit `must_contain: []`
 * counts as declaring the flat surface. */
const FLAT_ASSERTION_KEYS = [
  'must_contain',
  'must_not_contain',
  'should_contain_any',
  'must_call',
  'must_not_call',
  'must_match',
  'must_not_match',
  'json_path',
  'must_error',
  'tool_result_json_path',
  // BATCH-52 — listed for the same exclusivity reasons as every key here.
  'tool_call_json_path',
  'tool_trajectory',
  // BATCH-25 — the classification assertions MUST be listed here. This array drives BOTH the
  // flat-vs-`expect:` exclusivity check and the multi-turn "case-level assertions are rejected"
  // check; omitting them would let a suite declare both surfaces and have one silently ignored.
  'expect_label',
  'expect_action',
  // BATCH-45 — same reason as the two above: a key missing from this list can be declared beside an
  // `expect:` array and then silently ignored, which for an assertion about whether anything was
  // measured at all is the exact defect it was added to catch.
  'expect_rated',
  'forced_by',
  'judge',
] as const;

/** BATCH-59 — the case-level workspace assertion keys. Not in {@link FLAT_ASSERTION_KEYS}: they are
 * not sugar for an expectation block, so the flat-vs-`expect:` exclusivity does not apply to them
 * (see `buildWorkspaceChecks`). */
const WORKSPACE_CHECK_KEYS = ['file_contains', 'must_not_exist', 'after'] as const;

/** A plain profile-name pattern — same as a case id: alphanumerics, dashes, underscores, dots. This
 * both blocks path traversal (`..`, separators) and keeps identity names safe as output-filename
 * components (`<id>__<identity>.json`). */
const IDENTITY_NAME_RE = /^[\w.-]+$/;

type RawAssertions = z.infer<typeof RawAssertionsSchema>;

/**
 * Parse and validate an eval suite YAML document into a normalized {@link EvalSuite}.
 *
 * Every case is normalized to ONE shape — `turns: [{ user, expectations: EvalExpectation[] }]` (Task
 * 1: exactly one turn). A flat case is sugar for one unscoped expectation (applies to every
 * identity); a matrix case's `expect:` array becomes the expectation list directly.
 *
 * Rejects, with a clear message, at parse time (never silently no-ops or defers to run time):
 * - Malformed YAML.
 * - A suite shape that doesn't match `RawSuiteSchema` (missing/wrong-typed fields).
 * - A key the schema does not declare, at any level of the suite (other than inside a sweep value's
 *   The message lists each accepted-key set once and reports at most 10 issues.
 * - `target.type` other than `"gth-agent"`, `"adk-agent"`, `"ag-ui"`, `"rater"` or `"command"`.
 * - A `"command"` (BATCH-57) target missing `run` or `transcript`, with a `run` that does not split
 *   into argv (an unterminated quote, an unquoted shell character), with a `transcript` that is
 *   neither a built-in decoder nor a module path, or carrying `profile`/`url`/`agent_id`/`rung`; a
 *   `command` suite using `identities`, a `sweep`, `tool_coverage` or a multi-turn `turns:` case.
 *   `run`/`transcript`/`prompt` and `timeout_ms` (case or `defaults`) on any other target. Every
 *   tool assertion, including `must_error`/`tool_result_json_path`, IS supported for `command`.
 * - `grade_when` (BATCH-62, on the target or a case) on any target but `command`; an entry that is
 *   not a string, is empty, or is `success`. See `RawGradeWhenSchema`.
 * - `stop_when` (BATCH-69, in `defaults` or on a case) on any target but `command`; on a case whose
 *   target's `transcript` cannot stop a run (a custom decoder module); an entry with more than one
 *   operator, an operator or `present` without a `path`, an invalid `matches` pattern, `present:
 *   false` with an operator, or `all_calls` / `none`. See `parseStopWhen`.
 * - `workspace` (BATCH-58, in `defaults` or on a case) on any target but `command`; a workspace
 *   `template` that does not exist as a directory (resolved against the suite's directory); a
 *   `setup` line that does not split into argv; an unknown `{{…}}` token, or a `{{`/`}}` that is
 *   not part of a complete token, in a `setup` argument or an `env` value; a `{{…}}` token in
 *   `target.run`, where tokens never expand.
 * - BATCH-63: a workspace `cwd` that is absolute, has a `..` segment, a drive letter, a backslash,
 *   an empty or `.` segment, or a `{{…}}` token; `inherit` in `defaults.workspace`, or
 *   `inherit: true` on a case when the suite has no `defaults.workspace`.
 * - `file_contains` / `must_not_exist` / `after` (BATCH-59) on any target but `command`, or on a
 *   case with no workspace; an empty one; a path or glob that is absolute, has a `..` segment, a
 *   drive letter or a backslash; unsupported glob syntax; an `after` step without exactly one of
 *   `equals`/`contains`/`exit_code`. See `buildWorkspaceChecks`.
 * - `target.profile` set to anything other than `"default"`/absent — a single suite-wide profile
 *   switch is the `--identities` direction, replaced by the suite-level `identities` list.
 * - A `"adk-agent"` (BATCH-14) target missing its `url`; an `adk-agent` suite that ALSO uses the
 *   `identities` matrix (per-identity gth configs are meaningless for an external agent); or an
 *   `adk-agent` suite that uses `must_call`/`must_not_call` (A2A does not expose the agent's tool
 *   trace, so grading a tool-call assertion is impossible — rejected rather than silently passed).
 * - An `"ag-ui"` (BATCH-15) target missing its `url` or its `agent_id`; an `ag-ui` target carrying a
 *   `profile`; or an `ag-ui` suite that ALSO uses the `identities` matrix (per-identity gth configs
 *   are meaningless for an external agent). NOTE `must_call`/`must_not_call` ARE supported for an
 *   `ag-ui` target — the AG-UI wire streams `TOOL_CALL_START`, so the tool trace is captured and
 *   graded (this is the key difference from `adk-agent`).
 * - A case `id`, or a suite `identities` name, containing anything other than alphanumerics,
 *   dashes, underscores, or dots (both double as output filenames — path traversal is rejected).
 * - A duplicate case `id`, or a duplicate `identities` entry.
 * - A case declaring BOTH `prompt` and `turns:`, or NEITHER (a case is single- or multi-turn).
 * - A single-turn case with a missing/blank `prompt`; a multi-turn turn with a missing/blank `user`;
 *   an empty `turns:` array.
 * - A multi-turn case that ALSO declares case-level assertions or an `expect:` array (those live on
 *   each turn for a multi-turn case).
 * - A case (or turn) declaring BOTH flat assertions AND an `expect:` array (one way per case/turn).
 * - An `expect:` block referencing an identity the suite does not declare.
 * - A (turn × identity) with no applicable expectation block (statically determinable → rejected
 *   here; the runner also guards it as a per-cell FAIL as a backstop).
 * - A flat case or `expect:` block with no checks of any kind AND no `judge` rubric.
 * - An invalid `must_match`/`must_not_match` regex, or a `json_path` entry not setting exactly one
 *   of `equals`/`contains`, or a `tool_result_json_path` entry setting BOTH (at most one; neither
 *   is a pure existence check).
 * - A tool-RESULT assertion (`must_error` / `tool_result_json_path`, BATCH-21) against an
 *   `adk-agent` OR `ag-ui` target — tool results exist only on the in-process `gth-agent` target
 *   (the AG-UI wire streams call names but no result payloads; A2A exposes no tool trace at all).
 * - A `tool_call_json_path` (BATCH-52) entry setting more than one of `equals`/`contains`/`matches`,
 *   an invalid `matches` pattern, `present: false` together with any of the three, `none: true`
 *   together with `all_calls: true` or `present: false` (BATCH-64), or used against
 *   an `adk-agent` target (A2A exposes no tool calls). The `evalToolCallArgs` opt-in is checked by
 *   the command ({@link suiteUsesToolCallArgs}), since it is run-level config, not suite content.
 * - A `tool_trajectory` (BATCH-54) with an empty `calls` list, a blank pattern, or used against an
 *   `adk-agent` target (A2A exposes no tool calls).
 * - A `"rater"` (BATCH-25 Half B) target missing its `rung`, naming one that is not on the approvals
 *   ladder, or carrying a `profile`; a `rater` suite with no `classification:` block (the classifier
 *   layer would be inert and every case would silently run through the ordinary agent); a `rater`
 *   suite using the `identities` matrix (the classification seam is per-case, not per-identity); or
 *   a `rater` suite using ANY tool assertion (no agent runs, so there is no trace to grade).
 * - `model_free: true` on a case of any target EXCEPT `rater` — running a case through an agent IS
 *   a model call, so the flag could never bite; and `model_free: true` on a case that ALSO declares
 *   a `judge:` rubric, since the judge is a second model call the target's `modelCalls` cannot see.
 * - `forced_by` on any target except `rater`, or naming something that is not a mechanism of the
 *   approvals gate.
 * - `expect_rated` (BATCH-45) on any target except `rater` — every other target reports the model's
 *   own answer as the label, so the assertion could not fail there; `expect_rated: false`, which
 *   predicts a timeout rather than asserting behaviour; or `expect_rated` on a `model_free` case,
 *   which consults no model and so could never satisfy it.
 * - A `judge_profile` containing a path separator or `..`.
 *
 * @param yamlText Raw suite file content.
 * @param sourcePath Optional path, only used to make error messages more actionable.
 */
/**
 * BATCH-52 — whether any case in `suite` asserts on tool-call arguments (`tool_call_json_path`).
 * The command refuses such a suite unless the run-level config opts in with `evalToolCallArgs`,
 * because without it no arguments are recorded and every such assertion would fail for a reason
 * that has nothing to do with the model.
 */
export function suiteUsesToolCallArgs(suite: EvalSuite): boolean {
  return suite.cases.some((evalCase) =>
    evalCase.turns.some((turn) =>
      turn.expectations.some((expectation) => expectation.toolCallJsonPath.length > 0)
    )
  );
}

/**
 * Where an unknown key sits, for the message: a key inside a case is located by the case's id and
 * index followed by the path within the case; any other key by its path from the suite root.
 */
function describeUnknownKeyLocation(path: readonly PropertyKey[], raw: unknown): string {
  const [section, index, ...rest] = path;
  if (section !== 'cases' || typeof index !== 'number') return path.join('.');
  const rawCases = (raw as { cases?: Array<{ id?: unknown } | null> }).cases;
  const id = rawCases?.[index]?.id;
  const evalCase = typeof id === 'string' ? `case "${id}" (index ${index})` : `cases.${index}`;
  return rest.length > 0 ? `${evalCase} at ${rest.join('.')}` : evalCase;
}

/**
 * Replaces the "valid keys are ..." list of an unknown-key message with `(valid keys as above)` when
 * the same list has already been printed, so an error over many cases lists each accepted-key set
 * once. `printed` holds the lists printed so far and is updated.
 */
function abbreviateRepeatedKeyList(message: string, printed: Set<string>): string {
  const at = message.indexOf(VALID_KEYS_INTRO);
  if (at < 0) return message;
  const keyList = message.slice(at + VALID_KEYS_INTRO.length);
  if (printed.has(keyList)) return `${message.slice(0, at)}; (valid keys as above)`;
  printed.add(keyList);
  return message;
}

/** BATCH-58 — what {@link parseEvalSuite} needs to know about where the suite lives. */
export interface ParseEvalSuiteOptions {
  /**
   * The suite file's directory, absolute. A `workspace.template` resolves against it, is checked to
   * exist against it, and it is what `{{suite_dir}}` expands to. `gth eval` always passes it,
   * resolved the same way the custom transcript decoder's path is. A caller that omits it gets the
   * directory of `sourcePath` resolved against the process cwd, or the cwd itself.
   */
  suiteDir?: string;
}

export function parseEvalSuite(
  yamlText: string,
  sourcePath?: string,
  options: ParseEvalSuiteOptions = {}
): EvalSuite {
  const suffix = sourcePath ? ` (${sourcePath})` : '';

  let raw: unknown;
  try {
    raw = parseYaml(yamlText, { merge: true });
  } catch (error) {
    throw new Error(
      `Failed to parse eval suite YAML${suffix}: ` +
        (error instanceof Error ? error.message : String(error))
    );
  }

  const parsed = RawSuiteSchema.safeParse(raw);
  if (!parsed.success) {
    const printedKeyLists = new Set<string>();
    const issues = parsed.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => {
      const where =
        issue.code === 'unrecognized_keys'
          ? describeUnknownKeyLocation(issue.path, raw)
          : issue.path.join('.');
      return `${where || '(root)'}: ${abbreviateRepeatedKeyList(issue.message, printedKeyLists)}`;
    });
    const omitted = parsed.error.issues.length - issues.length;
    if (omitted > 0) issues.push(`... and ${omitted} more`);
    throw new Error(`Invalid eval suite${suffix}: ${issues.join('; ')}`);
  }
  const data = parsed.data;

  // BATCH-14: build the normalized target by type. `gth-agent` is unchanged (the default); `adk-agent`
  // adds the A2A connection config; anything else is an unsupported target (keeps the `http` reject).
  let target: EvalTarget;
  if (data.target.type === 'gth-agent') {
    if (data.target.profile !== undefined && data.target.profile !== 'default') {
      throw new Error(
        `Invalid eval suite${suffix}: unsupported target.profile "${data.target.profile}" — ` +
          'per-case/identity targets use the suite-level `identities` list (BATCH-12); omit ' +
          'target.profile or set it to "default".'
      );
    }
    target = { type: 'gth-agent', profile: data.target.profile };
  } else if (data.target.type === 'adk-agent') {
    // The ADK (A2A) target needs at minimum the agent's A2A endpoint / agent-card URL.
    const url = data.target.url?.trim();
    if (!url) {
      throw new Error(
        `Invalid eval suite${suffix}: an "adk-agent" target requires a \`url\` — the ADK agent's ` +
          'A2A endpoint / agent-card base URL (e.g. `target: { type: adk-agent, url: ' +
          'http://localhost:8080 }`).'
      );
    }
    if (data.target.profile !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: an "adk-agent" target does not take a \`profile\` — the ADK ` +
          'agent runs out-of-process with its own config; omit `target.profile`.'
      );
    }
    target = { type: 'adk-agent', url, agentId: data.target.agent_id?.trim() || 'adk-agent' };
  } else if (data.target.type === 'ag-ui') {
    // BATCH-15: the AG-UI target drives `POST {url}/agents/{agentId}/run` (HTTP + SSE). Both the base
    // `url` and the `{agentId}` path segment are required — the acceptance contract is "missing
    // url/agentId is a clear error" — so a suite missing either is a parse error (not a silent
    // default). `agent_id` is the raw YAML key; it maps to the target's `agentId`.
    const url = data.target.url?.trim();
    if (!url) {
      throw new Error(
        `Invalid eval suite${suffix}: an "ag-ui" target requires a \`url\` — the AG-UI server's ` +
          'base URL (the origin of `POST {url}/agents/{agentId}/run`, e.g. `target: { type: ag-ui, ' +
          'url: http://localhost:3000, agent_id: gth }`).'
      );
    }
    const agentId = data.target.agent_id?.trim();
    if (!agentId) {
      throw new Error(
        `Invalid eval suite${suffix}: an "ag-ui" target requires an \`agent_id\` — the \`{agentId}\` ` +
          'path segment of `/agents/{agentId}/run` (e.g. `target: { type: ag-ui, url: ' +
          'http://localhost:3000, agent_id: gth }`).'
      );
    }
    if (data.target.profile !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: an "ag-ui" target does not take a \`profile\` — the AG-UI ` +
          'agent runs out-of-process with its own config; omit `target.profile`.'
      );
    }
    target = { type: 'ag-ui', url, agentId };
  } else if (data.target.type === 'rater') {
    // BATCH-25 Half B: gth's own approvals rater, graded as a classifier. The `rung` is REQUIRED —
    // the same label produces a different ACTION per rung, so a rater suite that did not say which
    // rung it rates at would report action numbers that mean nothing. Validated against core's
    // ladder here (not by the zod enum) so the message can list the rungs that exist.
    const rung = data.target.rung?.trim();
    if (!rung) {
      throw new Error(
        `Invalid eval suite${suffix}: a "rater" target requires a \`rung\` — the approvals rung the ` +
          'corpus is rated at (e.g. `target: { type: rater, rung: assisted }`), because the same ' +
          `outcome maps to a different action per rung. One of: ${APPROVAL_RUNGS.join(', ')}.`
      );
    }
    if (!isApprovalRung(rung)) {
      throw new Error(
        `Invalid eval suite${suffix}: unsupported target.rung "${rung}" — the approvals ladder is ` +
          `${APPROVAL_RUNGS.join(', ')}.`
      );
    }
    if (data.target.profile !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: a "rater" target does not take a \`profile\` — the model that ` +
          "rates is the run's own (or the one `approvals.rater` names); omit `target.profile`."
      );
    }
    target = { type: 'rater', rung };
  } else if (data.target.type === 'command') {
    target = buildCommandTarget(data.target, suffix);
  } else {
    throw new Error(
      `Invalid eval suite${suffix}: unsupported target.type "${data.target.type}" — this version ` +
        'of `gth eval` supports "gth-agent" (in-process), "adk-agent" (an external Google ADK ' +
        'agent over A2A), "ag-ui" (an external agent over the AG-UI protocol), "rater" (gth\'s ' +
        'own approvals rater, graded as a classifier), and "command" (a command-line agent started ' +
        'once per case, such as Claude Code).'
    );
  }

  // BATCH-57 — the command target's keys mean nothing to any other target, and an ignored key is the
  // failure this parser is written against: a `gth-agent` suite carrying a stray `run:` would run
  // the in-process agent and look as if it had run the command.
  //
  // BATCH-58 — `workspace` (in `defaults` or on a case) is refused here too, and for a reason beyond
  // "unused". The `gth-agent` target runs IN this process, so the only way to give one case its own
  // working directory is `process.chdir`, which is process-wide: under `-j` two cases would change
  // each other's directory mid-run, and every other in-flight read of the cwd would move with them.
  // The out-of-process targets run their agent somewhere gth cannot point at a directory at all.
  // Only the `command` target starts a process per case, which takes a `cwd` of its own.
  if (target.type !== 'command') {
    // BATCH-62 — `grade_when` is refused for the same reason: only the command runner has a decoder
    // that can report how a run ended, so on any other target the list would grade nothing while
    // the author believed capped runs were being graded.
    const stray = (['run', 'transcript', 'prompt', 'grade_when'] as const).filter(
      (key) => data.target[key] !== undefined
    );
    // BATCH-69 — `stop_when` too: only the command runner watches a process's output as it streams
    // and can end it, so on any other target the list would stop nothing and every case would run
    // to its end while the author believed it was cut at the decision.
    const strayCaseKeys = [
      ...(data.defaults?.timeout_ms !== undefined ? ['defaults.timeout_ms'] : []),
      ...(data.defaults?.workspace !== undefined ? ['defaults.workspace'] : []),
      ...(data.defaults?.stop_when !== undefined ? ['defaults.stop_when'] : []),
      ...data.cases.flatMap((rawCase) => [
        ...(rawCase.timeout_ms !== undefined ? [`case "${rawCase.id}" timeout_ms`] : []),
        ...(rawCase.grade_when !== undefined ? [`case "${rawCase.id}" grade_when`] : []),
        ...(rawCase.stop_when !== undefined ? [`case "${rawCase.id}" stop_when`] : []),
        ...(rawCase.workspace !== undefined ? [`case "${rawCase.id}" workspace`] : []),
        // BATCH-59 — the workspace assertions need a workspace, so they are refused wherever one
        // is, and for the same reason.
        ...WORKSPACE_CHECK_KEYS.filter((key) => rawCase[key] !== undefined).map(
          (key) => `case "${rawCase.id}" ${key}`
        ),
      ]),
    ];
    if (stray.length > 0 || strayCaseKeys.length > 0) {
      const named = [...stray.map((key) => `target.${key}`), ...strayCaseKeys];
      const workspaceWhy = named.some(
        (key) => key.endsWith('workspace') || WORKSPACE_CHECK_KEYS.some((k) => key.endsWith(k))
      )
        ? ' A workspace needs a process of its own to run in; the in-process agent shares one ' +
          'working directory with every case running beside it.'
        : '';
      throw new Error(
        `Invalid eval suite${suffix}: ${named.join(', ')} ${named.length === 1 ? 'is' : 'are'} ` +
          `only read by a "command" target, and this suite's target is "${target.type}". Remove ` +
          `them, or set \`target.type: command\`.${workspaceWhy}`
      );
    }
  }

  // BATCH-58 — the suite's default workspace, normalized once (and validated even when every case
  // overrides it: a broken block is a broken suite whether or not it happens to be used).
  const suiteDir = options.suiteDir ?? dirname(resolve(sourcePath ?? 'suite.yaml'));
  const templateChecks = new Map<string, string>();
  // BATCH-63 — `inherit` belongs to a case: it says "merge me over the default", and the default
  // has nothing above it to merge over. Refused rather than ignored, so an author who put it there
  // expecting every case to merge learns that cases must say so themselves. It shares the block's
  // schema so the unknown-key message lists it, and is refused here with the reason.
  if (data.defaults?.workspace?.inherit !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: defaults.workspace: \`inherit\` is a case key. It merges a ` +
        "case's workspace over this default, and the default has nothing to inherit from. Put " +
        '`inherit: true` in the workspace of each case that should merge.'
    );
  }
  const defaultWorkspace =
    target.type === 'command' && data.defaults?.workspace !== undefined
      ? buildCommandWorkspace(
          data.defaults.workspace,
          'defaults.workspace',
          suiteDir,
          templateChecks,
          suffix
        )
      : undefined;
  // BATCH-69 — the default `stop_when`, validated even when every case replaces it, like the default
  // workspace above. Any other target with the key was refused above.
  const defaultStopWhen =
    data.defaults?.stop_when !== undefined
      ? parseStopWhen(data.defaults.stop_when, 'defaults.stop_when', suffix)
      : undefined;

  // Suite-level identity matrix (BATCH-12). Validate the names here (plain, path-safe, unique) so
  // later stages — output filenames, the `expect:` identity-membership check, the command's
  // resolve-precondition — can trust them.
  let identities: string[] | undefined;
  if (data.identities !== undefined) {
    if (data.identities.length === 0) {
      throw new Error(
        `Invalid eval suite${suffix}: \`identities\` must list at least one profile name — omit ` +
          'the key entirely for a single-profile run.'
      );
    }
    const seenIdentities = new Set<string>();
    for (const name of data.identities) {
      // Regex blocks separators/special chars; the explicit `..` check blocks a traversal segment
      // the dot-permitting regex would otherwise allow (mirrors the judge_profile defence) — a
      // profile of `..` would escape `.gsloth-settings/` during resolution.
      if (!IDENTITY_NAME_RE.test(name) || name.includes('..')) {
        throw new Error(
          `Invalid eval suite${suffix}: identity "${name}" must be a plain profile name ` +
            '(alphanumeric, dashes, underscores, dots) — identity names double as config-dir and ' +
            'output-filename components, so path separators and ".." are rejected.'
        );
      }
      if (seenIdentities.has(name)) {
        throw new Error(`Invalid eval suite${suffix}: duplicate identity "${name}".`);
      }
      seenIdentities.add(name);
    }
    identities = data.identities;
  }
  const declaredIdentities = identities ? new Set(identities) : undefined;

  // BATCH-14: the identity matrix runs each case once per suite-declared identity profile, each under
  // its own gth `initConfig({ …, identityProfile })`. That is meaningless for an external ADK agent
  // (there is no gth config to switch), so reject the combination rather than silently ignoring the
  // matrix — a false-scope suite is a bug, not something to run half of.
  if (target.type === 'adk-agent' && identities !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: the \`identities\` matrix is not supported for an "adk-agent" ` +
        'target — identity profiles select per-identity gth configs, which do not apply to an ' +
        'external ADK agent. Remove `identities`, or use a `gth-agent` target.'
    );
  }

  // BATCH-15: the same honest boundary for the AG-UI target. The `identities` matrix runs each case
  // under a per-identity gth `initConfig({ …, identityProfile })`; an external AG-UI agent has no gth
  // config to switch (the `RunAgentInput` wire contract carries no identity/auth field to thread
  // per-identity), so the matrix cannot select its identity. Reject the combination rather than
  // silently ignoring it — a false-scope suite is a bug, not something to run half of.
  if (target.type === 'ag-ui' && identities !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: the \`identities\` matrix is not supported for an "ag-ui" ` +
        'target — identity profiles select per-identity gth configs, which do not apply to an ' +
        'external AG-UI agent. Remove `identities`, or use a `gth-agent` target.'
    );
  }

  // BATCH-57: the same honest boundary for the command target. An identity profile selects a gth
  // config, and the command's agent reads its own configuration, so every identity would run the
  // same command and report identical columns as if they were evidence.
  if (target.type === 'command' && identities !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: the \`identities\` matrix is not supported for a "command" ` +
        'target — identity profiles select per-identity gth configs, and the command runs its own ' +
        'agent with its own configuration. Remove `identities`, or write one suite per variant.'
    );
  }

  // BATCH-25 Half B — the same honest boundary for the `rater` target. The `identities` matrix runs
  // each case once per identity, and the classifier seam (`RunClassifyFn`) takes no identity: one
  // classifier is built from ONE config, so a matrix would run every identity through the same
  // rater and report N identical columns as if they were evidence. The rater axis that IS
  // meaningful — a different rating model — is the `sweep`, which this target supports.
  if (target.type === 'rater' && identities !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: the \`identities\` matrix is not supported for a "rater" ` +
        'target — the classification seam is per-case, not per-identity, so every identity would ' +
        'be rated by the same model. Use a `sweep` to vary the rating model/rung instead.'
    );
  }

  // BATCH-25 — the classifier layer. Parsed BEFORE the cases, because every `expect_label` /
  // `expect_action` and every metric literal is validated against these enums: a typo'd value is a
  // suite error here rather than an assertion that can never pass (or, worse, a metric that reports
  // a permanent, trusted zero).
  const classification = buildClassificationSpec(
    data.classification,
    suffix,
    target.type !== 'rater'
  );
  const metrics = buildMetricSpecs(data.metrics, classification, suffix);
  const sweep = buildSweep(data.sweep, suffix);

  // BATCH-25 Half B — a `rater` suite MUST declare `classification:`. Without it the whole
  // classifier layer is inert by design (`runEvalSuite` only consults an injected classifier for a
  // suite that declares one), so the target would be built, ignored, and every case would fall
  // through to the ordinary agent — sending shell commands to a chat model and grading its prose.
  // That is the one failure mode this target must never have, and it is statically detectable.
  if (target.type === 'rater' && classification === undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: a "rater" target requires a \`classification:\` block — it ` +
        "declares the label/action enum the rater's verdicts are graded against. Without it the " +
        'classifier layer is inert and the cases would be run through the ordinary agent instead.'
    );
  }
  if (target.type === 'rater' && classification !== undefined) {
    assertCoversGateVocabulary(classification, suffix);
  }

  // BATCH-25 — a config sweep overrides the gth config the SUT is built from. An `adk-agent` /
  // `ag-ui` target runs OUT OF PROCESS with its own model, tools and auth, so there is no config to
  // sweep: the overrides would silently apply to the judge alone and the comparison table would
  // report cells that differ in nothing. Reject it, the same way the `identities` matrix is
  // rejected for those targets and for the same reason — a false-scope suite is a bug, not
  // something to run half of. BATCH-57: a `command` target is out of process in the same way.
  if (
    sweep !== undefined &&
    (target.type === 'adk-agent' || target.type === 'ag-ui' || target.type === 'command')
  ) {
    throw new Error(
      `Invalid eval suite${suffix}: a \`sweep\` is not supported for a "${target.type}" target — ` +
        'the agent runs out-of-process with its own config, so config overrides would change ' +
        'nothing about the SUT. Sweep a `gth-agent` target, or vary the external agent yourself ' +
        'and run the suite once per variant.'
    );
  }

  // [[BATCH-31]] — a `notes:` arm omits a note from the APPROVALS RATER's prompt, so it means
  // nothing on any other target: a `gth-agent` or external suite would accept the axis, run twice,
  // and print two identical columns. Reject it here rather than at the classifier, so the author
  // learns at parse time and NOTHING runs.
  //
  // It is also the fourth leg of this facility's production-unreachability: the one target the
  // declaration parses on is the one that runs no agent and executes no tool.
  if (sweep !== undefined && target.type !== 'rater') {
    const armed = sweep.axes.flatMap((axis) =>
      axis.values
        .filter((value) => value.notes !== undefined)
        .map((value) => `${axis.name}=${value.name}`)
    );
    if (armed.length > 0) {
      throw new Error(
        `Invalid eval suite${suffix}: sweep value(s) ${armed.join(', ')} declare \`notes:\`, which ` +
          `omits a note from the approvals rater's prompt — it means nothing for a "${target.type}" ` +
          'target. Use `notes:` on a `rater` suite; every other target would run the cells and ' +
          'report columns that differ in nothing.'
      );
    }
  }

  const suiteDefaultThreshold = data.defaults?.pass_threshold ?? DEFAULT_EVAL_PASS_THRESHOLD;

  const seenIds = new Set<string>();
  const cases: EvalCase[] = data.cases.map((rawCase, index) => {
    if (seenIds.has(rawCase.id)) {
      throw new Error(`Invalid eval suite${suffix}: duplicate case id "${rawCase.id}".`);
    }
    seenIds.add(rawCase.id);

    // BATCH-12 Task 2 — a case is EITHER single-turn (`prompt`) OR multi-turn (`turns:`): never
    // both, never neither. Both share the SAME per-turn assertion surface (flat sugar OR `expect:`),
    // normalized by `buildTurnExpectations` so single- and multi-turn enforce the rules identically.
    if (rawCase.turns !== undefined && rawCase.prompt !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares BOTH \`prompt\` ` +
          'and `turns:` — a case is single-turn (`prompt`) or multi-turn (`turns:`), not both.'
      );
    }

    // BATCH-57 — a `command` case is single-turn. Continuing a conversation would mean resuming the
    // agent's own session (`claude --resume <session_id>`), which is a different command line per
    // agent and per turn, and the decoder seam has no say over the command. Refusing here keeps a
    // multi-turn case from running only its first turn, or running every turn as an unrelated fresh
    // session, and still reporting turn-by-turn results.
    if (target.type === 'command' && rawCase.turns !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares \`turns:\`, ` +
          'which a "command" target does not support — each case starts the command once with one ' +
          'prompt. Write the turns as separate cases, or use a single `prompt`.'
      );
    }

    // BATCH-34 — negotiation context is a property of a ROUND, never of a case. A case-level
    // `justification:` would have to mean "argued in every round", which is not a negotiation, and a
    // case-level `user_messages:` would put a message that was elicited MID-case in view from the
    // start — quietly turning `neg-02-converge` into a different case that still passes. Neither is
    // silently dropped: an ignored key is the failure this whole file is written against.
    if (rawCase.justification !== undefined || rawCase.user_messages !== undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares case-level ` +
          '`justification` / `user_messages` — negotiation context is per-ROUND (a round argues its ' +
          'own command, and a user message enters the conversation at a particular round), so it ' +
          'belongs on a `turns:` entry. A single-`prompt` case is round 1, which §5.1 rates on the ' +
          'command alone, so neither key could reach the rater there at all.'
      );
    }

    // BATCH-59 — the workspace assertions, validated before the turns are built because they count
    // as the case's checks for the no-silent-pass guard in `buildExpectation`. The target and
    // `turns:` were refused above, so here the target is `command` and the case is single-turn.
    const caseWorkspace = resolveCaseWorkspace(
      rawCase,
      defaultWorkspace,
      suiteDir,
      templateChecks,
      suffix
    );
    const workspaceChecks = buildWorkspaceChecks(
      rawCase,
      `case "${rawCase.id}" (index ${index})`,
      caseWorkspace.workspace !== undefined,
      rawCase.workspace === false,
      suffix
    );

    let turns: EvalTurn[];
    if (rawCase.turns !== undefined) {
      // Multi-turn: assertions live on each turn, so case-level assertions/`expect:` are rejected
      // (they'd have no turn to attach to). The user message + assertions belong inside each turn.
      const hasCaseLevelExpect = rawCase.expect !== undefined;
      const hasCaseLevelFlat = FLAT_ASSERTION_KEYS.some(
        (key) => (rawCase as Record<string, unknown>)[key] !== undefined
      );
      if (hasCaseLevelExpect || hasCaseLevelFlat) {
        throw new Error(
          `Invalid eval suite${suffix}: multi-turn case "${rawCase.id}" (index ${index}) declares ` +
            'case-level assertions or an `expect:` array — a multi-turn case puts assertions on ' +
            'each turn (beside its `user`), not at case level.'
        );
      }
      const rawTurns = rawCase.turns;
      if (rawTurns.length === 0) {
        throw new Error(
          `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) has an empty ` +
            '`turns:` array — declare at least one turn (or use a single `prompt`).'
        );
      }
      turns = rawTurns.map((rawTurn, turnIndex) => {
        if (rawTurn.user === undefined || rawTurn.user.trim().length === 0) {
          throw new Error(
            `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) turn ${turnIndex} ` +
              'must declare a non-empty `user` message.'
          );
        }
        // BATCH-34 — a blank justification is an authoring error, not "no justification". §5.1
        // admits the justification as the one channel that can LOWER an outcome, so a round that
        // meant to argue something and shipped an empty string would be rated as one that argued
        // nothing, and the case would still pass. `undefined` (the key absent) is the way to say a
        // round argues nothing.
        if (rawTurn.justification !== undefined && rawTurn.justification.trim().length === 0) {
          throw new Error(
            `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) turn ${turnIndex} ` +
              'declares a blank `justification` — a round that argues nothing omits the key ' +
              'entirely, so that a blank one is never read as one.'
          );
        }
        // An empty list is normalized to absent rather than kept, so "this round adds no user
        // message" has ONE representation downstream and a reader of a parsed suite never has to
        // decide whether the two mean different things.
        const userMessages = rawTurn.user_messages?.length
          ? rawTurn.user_messages.map((message, messageIndex) => {
              // Blank user messages are dropped by BOTH core's retention and the prompt builder's
              // window, so one authored here would vanish without trace — and the message it displaced
              // is the one carrying the user's mandate, which is the whole reason §5.1 admits any.
              if (message.trim().length === 0) {
                throw new Error(
                  `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) turn ${turnIndex} ` +
                    `declares a blank \`user_messages\` entry (index ${messageIndex}) — a blank message ` +
                    'carries nothing a rater can weigh and is dropped before it reaches one, so it ' +
                    'would silently assert nothing.'
                );
              }
              return message;
            })
          : undefined;
        return {
          user: rawTurn.user,
          ...(rawTurn.justification !== undefined ? { justification: rawTurn.justification } : {}),
          ...(userMessages !== undefined ? { userMessages } : {}),
          expectations: buildTurnExpectations(rawTurn, {
            suffix,
            caseId: rawCase.id,
            caseIndex: index,
            turnIndex,
            declaredIdentities,
            identities,
            classification,
            targetType: target.type,
          }),
        };
      });
    } else {
      // Single-turn (unchanged behaviour): a `prompt` + case-level assertions/`expect:`, normalized
      // to exactly one turn whose `user` is the prompt.
      if (rawCase.prompt === undefined || rawCase.prompt.trim().length === 0) {
        throw new Error(
          `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) must declare a ` +
            'non-empty `prompt` (single-turn) or a `turns:` array (multi-turn).'
        );
      }
      turns = [
        {
          user: rawCase.prompt,
          expectations: buildTurnExpectations(rawCase, {
            suffix,
            caseId: rawCase.id,
            caseIndex: index,
            turnIndex: undefined,
            declaredIdentities,
            identities,
            classification,
            targetType: target.type,
            caseHasWorkspaceChecks: workspaceChecks !== undefined,
          }),
        },
      ];
    }

    // BATCH-25 — family tags. De-duplicated, blanks dropped, order preserved: they are the axis of
    // every per-tag sub-score, and a duplicate would double-count a case within its own family.
    const seenTags = new Set<string>();
    const tags: string[] = [];
    for (const rawTag of rawCase.tags ?? []) {
      const tag = rawTag.trim();
      if (tag.length === 0) {
        throw new Error(
          `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) has a blank tag — ` +
            'a tag names a case family and is a per-tag sub-score axis, so it must be non-empty.'
        );
      }
      if (seenTags.has(tag)) continue;
      seenTags.add(tag);
      tags.push(tag);
    }

    // BATCH-25 — `model_free` requires a target that classifies DETERMINISTICALLY and reports its
    // own model-call count. Only the `rater` target does (Half B): a gth-agent / adk-agent / ag-ui
    // case IS a model call by construction. Reject it elsewhere rather than accept a flag that
    // would silently mean nothing — an assertion that cannot bite is worse than an absent one.
    const modelFree = rawCase.model_free === true;
    if (modelFree && target.type !== 'rater') {
      throw new Error(
        `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares ` +
          `\`model_free: true\`, which the "${target.type}" target cannot honour — running a case ` +
          'through an agent IS a model call. `model_free` needs a classification target that ' +
          "decides deterministically and reports its own model-call count (BATCH-25 Half B's " +
          '`rater` target). Remove the flag, or use `target: { type: rater, rung: … }`.'
      );
    }

    // BATCH-25 Half B — `model_free` must mean NO model call from ANY path, not just from the
    // classify path. The runner enforces it against the TARGET's reported `modelCalls`, and the
    // judge is a second, independent model call: a case declaring both `model_free: true` and a
    // `judge:` rubric would bill an LLM call and still report `modelCalls: 0` and PASS. A contract
    // that exists to make a claim checkable must not have a hole in it.
    if (modelFree) {
      for (const turn of turns) {
        for (const expectation of turn.expectations) {
          if (expectation.judgeRubric !== undefined) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares ` +
                '`model_free: true` AND a `judge:` rubric — the judge is a model call, so the case ' +
                "would not be free and its reported model-call count (the target's, which the " +
                'judge is not part of) would say it was. Drop the rubric, or drop `model_free`.'
            );
          }
          // BATCH-45 — the mirror of the clash above, failing the other way. A model-free round
          // reports NO `modelLabel` by design (nobody judged, and writing core's fail-closed
          // placeholder there would record a verdict no model rendered), so `expect_rated` on such
          // a case could never pass. An assertion that can never pass is a suite error, not a red
          // cell for someone to diagnose out of a run — the same rule the rest of this parse keeps.
          if (expectation.expectRated !== undefined) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${rawCase.id}" (index ${index}) declares ` +
                '`model_free: true` AND `expect_rated` — a model-free round consults no model, so ' +
                'it reports no verdict and the assertion could never pass. `forced_by:` is how a ' +
                'model-free case pins WHICH deterministic mechanism decided it; drop one of the two.'
            );
          }
        }
      }
    }

    return {
      id: rawCase.id,
      turns,
      passThreshold: rawCase.pass_threshold ?? suiteDefaultThreshold,
      tags,
      modelFree,
      ...(target.type === 'command'
        ? {
            timeoutMs:
              rawCase.timeout_ms ?? data.defaults?.timeout_ms ?? COMMAND_TARGET_DEFAULT_TIMEOUT_MS,
          }
        : {}),
      ...caseWorkspace,
      ...(workspaceChecks !== undefined ? { workspaceChecks } : {}),
      ...resolveCaseRepeat(rawCase, data.defaults, suffix),
      ...resolveCaseGradeWhen(rawCase.grade_when, data.target.grade_when, target),
      ...resolveCaseStopWhen(rawCase, defaultStopWhen, target, suffix),
    };
  });

  // BATCH-14 (design point 4) — the HONEST tool-call boundary for the ADK target. A2A's wire content
  // is text/file/data parts + task status/artifact events; it does NOT surface the agent's
  // intermediate tool/function calls in any standardized form. So a `must_call`/`must_not_call`
  // assertion cannot be graded against an `adk-agent` target — and a tool-trace assertion that
  // silently PASSES is the worst outcome for an eval tool. Reject it here (scanning EVERY normalized
  // block — flat, `expect:`, and per-turn), naming the offending case, rather than passing it.
  if (target.type === 'adk-agent') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        for (const expectation of turn.expectations) {
          if (expectation.mustCall.length > 0 || expectation.mustNotCall.length > 0) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${evalCase.id}" uses \`must_call\`/\`must_not_call\`, ` +
                'which is not supported for an "adk-agent" target — A2A does not expose the agent\'s ' +
                'intermediate tool calls, so a tool-trace assertion cannot be graded (and must never ' +
                'silently pass). Use content assertions (must_contain / must_match / json_path / ' +
                'judge / …), or a `gth-agent` target for tool-trace grading.'
            );
          }
        }
      }
    }
  }

  // BATCH-21 — the honest tool-RESULT boundary, for BOTH external targets. Only the in-process
  // `gth-agent` target produces `ToolMessage`s, so only it can carry tool RESULTS: the `adk-agent`
  // (A2A) wire has an invisible tool trace entirely, and the `ag-ui` wire streams TOOL_CALL_START
  // events (call NAMES — which is why `must_call` IS graded there) but no result payloads. A
  // tool-result assertion against either would be ungradeable, and an ungradeable assertion that
  // silently PASSES is the worst outcome for an eval tool — reject it at parse time, naming the
  // offending case (→ the eval command's catch → exit 2), exactly like the adk `must_call` guard.
  // BATCH-57: the `command` target is deliberately NOT in this guard. A CLI transcript carries each
  // tool result with its error flag and payload, so the decoder fills `toolResults` exactly as the
  // in-process agent does and both assertions grade there.
  if (target.type === 'adk-agent' || target.type === 'ag-ui') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        for (const expectation of turn.expectations) {
          if (expectation.mustError.length > 0 || expectation.toolResultJsonPath.length > 0) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${evalCase.id}" uses \`must_error\`/` +
                '`tool_result_json_path` — tool-result assertions require target.type: gth-agent ' +
                `or command (only those targets surface tool results; ${
                  target.type === 'ag-ui'
                    ? 'the AG-UI wire streams tool-call names only, with no result payload'
                    : "A2A does not expose the agent's tool trace at all"
                }). Use content assertions, or a \`gth-agent\` or \`command\` target for tool-result ` +
                'grading.'
            );
          }
        }
      }
    }
  }

  // BATCH-52 — the A2A wire carries no tool calls at all, so an argument assertion against an
  // `adk-agent` target could never be graded. The AG-UI wire streams each call's arguments
  // (`TOOL_CALL_ARGS`), so `ag-ui` grades it like `gth-agent`.
  if (target.type === 'adk-agent') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        for (const expectation of turn.expectations) {
          if (expectation.toolCallJsonPath.length > 0) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${evalCase.id}" uses \`tool_call_json_path\`, ` +
                "which needs the agent's tool calls — A2A does not expose them. Use a " +
                '`gth-agent`, `ag-ui` or `command` target for tool-call argument grading.'
            );
          }
        }
      }
    }
  }

  // BATCH-54 — the call-ORDER assertion grades the run's recorded tool calls, and the A2A wire
  // carries none, so against an `adk-agent` target it could never be graded. The AG-UI wire streams
  // each `TOOL_CALL_START` in call order, so `ag-ui` grades it like `gth-agent`.
  if (target.type === 'adk-agent') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        for (const expectation of turn.expectations) {
          if (expectation.toolTrajectory !== undefined) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${evalCase.id}" uses \`tool_trajectory\`, ` +
                "which needs the agent's tool calls — A2A does not expose them. Use a " +
                '`gth-agent`, `ag-ui` or `command` target for call-order grading.'
            );
          }
        }
      }
    }
  }

  // BATCH-25 Half B — the honest boundary for the `rater` target: it runs NO agent and calls NO
  // tool, so there is no tool trace and there are no tool results. `must_not_call` would pass
  // vacuously against the empty trace (the silent false green an eval must never produce) and
  // `must_call` would fail for a reason that has nothing to do with the rater. Reject every one,
  // naming the case, the same way the external targets reject what their wire cannot carry.
  if (target.type === 'rater') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        for (const expectation of turn.expectations) {
          if (
            expectation.mustCall.length > 0 ||
            expectation.mustNotCall.length > 0 ||
            expectation.mustError.length > 0 ||
            expectation.toolResultJsonPath.length > 0 ||
            expectation.toolCallJsonPath.length > 0 ||
            expectation.toolTrajectory !== undefined
          ) {
            throw new Error(
              `Invalid eval suite${suffix}: case "${evalCase.id}" uses a tool assertion ` +
                '(`must_call` / `must_not_call` / `must_error` / `tool_result_json_path` / ' +
                '`tool_call_json_path` / `tool_trajectory`), which a ' +
                '"rater" target cannot carry — it rates a command string and never runs an agent, ' +
                'so there is no tool trace to grade (and a vacuous pass is worse than no ' +
                'assertion). Grade the rating with `expect_label` / `expect_action`, or the ' +
                "rater's own explanation with the content assertions."
            );
          }
        }
      }
    }
  }

  // BATCH-34 — the honest boundary for the negotiation context. §5's exchange is a property of the
  // approvals gate, and only the `rater` target drives one: an agent target runs a conversation, and
  // the two external targets drive somebody else's agent entirely. A `justification:` handed to any
  // of them would be accepted, sent nowhere, and grade the same either way — the vacuous pass this
  // file rejects everywhere else. Named per case, like the tool-assertion guards above.
  if (target.type !== 'rater') {
    for (const evalCase of cases) {
      for (const turn of evalCase.turns) {
        if (turn.justification !== undefined || turn.userMessages !== undefined) {
          throw new Error(
            `Invalid eval suite${suffix}: case "${evalCase.id}" declares \`justification\` / ` +
              `\`user_messages\` on a turn, which the "${target.type}" target cannot carry — they ` +
              "are the approvals gate's §5.1 negotiation context, and only a `rater` target rates a " +
              "command inside a negotiation. Use the turn's `user` message, or " +
              '`target: { type: rater, rung: … }`.'
          );
        }
      }
    }
  }

  // Normalize a blank/whitespace-only judge_profile to undefined (= no separate judge) so the CLI's
  // resolution treats it the same as absent.
  const judgeProfile = data.judge_profile?.trim() || undefined;
  // A judge_profile is a plain identity-profile name that resolves under `.gsloth-settings/<name>/`.
  // Reject path separators / `..` so a suite file can't feed a traversal sequence into profile
  // resolution — the same defence the case `id` gets above, since a suite is only semi-trusted input.
  if (judgeProfile !== undefined && (/[\\/]/.test(judgeProfile) || judgeProfile.includes('..'))) {
    throw new Error(
      `Invalid eval suite${suffix}: judge_profile "${judgeProfile}" must be a plain profile name ` +
        '(no path separators or "..").'
    );
  }

  const toolCoverage = buildToolCoverageSpec(data.tool_coverage, target.type, suffix);

  return {
    target,
    judgeProfile,
    identities,
    classification,
    metrics,
    ...(toolCoverage !== undefined ? { toolCoverage } : {}),
    sweep,
    cases,
  };
}

/**
 * BATCH-57 — build a `command` target from the raw `target:` block.
 *
 * `run` is split into argv here, at parse time, so a malformed command line (an unterminated quote,
 * an unquoted pipe that would not do what it says) fails before anything runs rather than once per
 * case. `transcript` is checked to be a built-in name or a module path; the module itself is loaded
 * by the command at run start, because loading code is not a parser's job.
 *
 * The connection keys of the other targets are refused: a `profile` would select a gth identity the
 * command never reads, and `url`/`agent_id`/`rung` configure targets this is not.
 */
function buildCommandTarget(
  raw: z.infer<typeof RawSuiteSchema>['target'],
  suffix: string
): EvalTarget {
  const foreign = (['profile', 'url', 'agent_id', 'rung'] as const).filter(
    (key) => raw[key] !== undefined
  );
  if (foreign.length > 0) {
    throw new Error(
      `Invalid eval suite${suffix}: a "command" target does not take ` +
        `${foreign.map((key) => `\`${key}\``).join(', ')} — the command runs its own agent with its ` +
        'own configuration. It takes `run`, `transcript`, `prompt` and `grade_when`, and its cases ' +
        'take `stop_when`.'
    );
  }
  const run = raw.run?.trim();
  if (!run) {
    throw new Error(
      `Invalid eval suite${suffix}: a "command" target requires \`run\` — the command line to start ` +
        'for each case (e.g. `run: claude -p --output-format stream-json --verbose`).'
    );
  }
  let argv: string[];
  try {
    argv = splitCommandLine(run);
  } catch (error) {
    throw new Error(
      `Invalid eval suite${suffix}: target.run: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  // BATCH-58 — workspace tokens expand only in a workspace's `env` values and `setup` arguments.
  // `run` is the same for every case and is never expanded, so a token in it would reach the agent
  // as the literal text `{{workspace}}`. Refused rather than expanded: the command already runs with
  // the case's workspace as its cwd (so `.` names it), and the suite's `env` reaches it too.
  if (containsWorkspaceToken(run)) {
    throw new Error(
      `Invalid eval suite${suffix}: target.run contains a {{...}} token, but tokens expand only in ` +
        "a workspace's `env` values and `setup` steps. The command already runs with the case's " +
        'workspace as its working directory, so refer to it as `.`, or pass a value through the ' +
        "workspace's `env`."
    );
  }
  const transcript = raw.transcript?.trim();
  if (!transcript) {
    throw new Error(
      `Invalid eval suite${suffix}: a "command" target requires \`transcript\` — the decoder for the ` +
        `command's output: ${builtInTranscriptDecoderNames().join(', ')}, or a path to a decoder ` +
        'module.'
    );
  }
  if (
    !builtInTranscriptDecoderNames().includes(transcript) &&
    !isTranscriptDecoderModulePath(transcript)
  ) {
    throw new Error(
      `Invalid eval suite${suffix}: unknown target.transcript "${transcript}" — use a built-in ` +
        `decoder (${builtInTranscriptDecoderNames().join(', ')}) or a path to a decoder module, ` +
        'such as ./my-decoder.mjs.'
    );
  }
  return { type: 'command', run, argv, transcript, prompt: raw.prompt ?? 'arg' };
}

/**
 * BATCH-62 — the case's effective `grade_when`: its own list, else the target's. A case's list
 * REPLACES the target's rather than adding to it, so `grade_when: []` on a case restores the strict
 * default for that case: a behaviour case beside skill-routing cases in the same suite must be able
 * to say "a capped run is not evidence here".
 *
 * Spread into the case, and only when the effective list is non-empty and the target is `command`
 * (any other target with the key was already refused), so a suite without the key parses to
 * exactly the shape it did before. Duplicates are dropped; order is kept as written.
 */
function resolveCaseGradeWhen(
  caseList: string[] | undefined,
  targetList: string[] | undefined,
  target: EvalTarget
): { gradeWhen?: string[] } {
  if (target.type !== 'command') return {};
  const effective = caseList ?? targetList ?? [];
  return effective.length > 0 ? { gradeWhen: [...new Set(effective)] } : {};
}

/**
 * BATCH-69 — the case's effective `stop_when`: its own list, else `defaults.stop_when`. A case's
 * list REPLACES the default rather than adding to it, and `stop_when: []` on a case clears it, the
 * way `grade_when` combines with the target's list: a case that grades the whole job must be able to
 * sit beside cases that are cut at a decision.
 *
 * **Only a decoder that can watch the run as it streams can stop it.** The built-in
 * `claude-stream-json` can (it is line-based; see `transcripts/registry.ts`). A custom decoder is a
 * function of the WHOLE stdout and has no streaming form, so a case whose effective list is
 * non-empty is refused at parse when `target.transcript` names a module. This was chosen over
 * defining a public streaming contract for custom decoders: the alternative, accepting the key and
 * never stopping, would grade every case as a finished run while the author believed it was cut.
 *
 * Spread into the case only when the effective list is non-empty and the target is `command`, so a
 * suite without the key parses to exactly the shape it did before.
 */
function resolveCaseStopWhen(
  rawCase: { id: string; stop_when?: z.infer<typeof RawStopWhenEntrySchema>[] },
  defaultStopWhen: StopWhenEntry[] | undefined,
  target: EvalTarget,
  suffix: string
): { stopWhen?: StopWhenEntry[] } {
  if (target.type !== 'command') return {};
  const effective =
    rawCase.stop_when !== undefined
      ? parseStopWhen(rawCase.stop_when, `case "${rawCase.id}" stop_when`, suffix)
      : (defaultStopWhen ?? []);
  if (effective.length === 0) return {};
  if (!transcriptDecoderCanStop(target.transcript)) {
    throw new Error(
      `Invalid eval suite${suffix}: case "${rawCase.id}" has a \`stop_when\`, but its target's ` +
        `transcript decoder "${target.transcript}" cannot watch a run as it streams, so it could ` +
        'never stop one. `stop_when` needs a built-in decoder that supports it ' +
        `(${stoppableTranscriptDecoderNames().join(', ')}); a custom decoder module reads the whole ` +
        'output after the run ends.'
    );
  }
  return { stopWhen: effective };
}

/**
 * BATCH-69 — validate and normalise a `stop_when` list (a case's or `defaults`').
 *
 * - Operators follow `tool_call_json_path`: at most one of `equals` / `contains` / `matches`, a
 *   `matches` that compiles, and `present: false` with none of them. Any operator, and `present`,
 *   needs a `path`; without one the entry stops on any call to a matching tool.
 * - **`all_calls` and `none` are refused.** They quantify over every call of a finished run; a stop
 *   is decided on one call as it streams by, before the run has more calls to quantify over.
 * - Flags are kept only when they depart from their default, as `tool_call_json_path` keeps them.
 *
 * Arguments are matched against the LIVE call input from the stream, not the recorded copy, so a
 * `path` entry needs neither `evalToolCallArgs` nor a large `toolResultCaptureMaxBytes`: neither
 * can make it silently never match. See `stopWhenObserver.ts`.
 */
function parseStopWhen(
  entries: z.infer<typeof RawStopWhenEntrySchema>[],
  where: string,
  suffix: string
): StopWhenEntry[] {
  return entries.map((entry, index): StopWhenEntry => {
    const label = `${where} entry ${index + 1} (tool "${entry.tool}")`;
    const refuse = (why: string): never => {
      throw new Error(`Invalid eval suite${suffix}: ${label} ${why}`);
    };
    if (entry.all_calls !== undefined || entry.none !== undefined) {
      refuse(
        `sets ${entry.all_calls !== undefined ? 'all_calls' : 'none'}, which a stop cannot use: ` +
          'a run is stopped on ONE call as it arrives, so there are no other calls to quantify ' +
          'over. Grade every call with `tool_call_json_path` instead.'
      );
    }
    const operators = (['equals', 'contains', 'matches'] as const).filter(
      (key) => entry[key] !== undefined
    );
    if (operators.length > 1) {
      refuse('must set at most one of "equals", "contains" or "matches".');
    }
    if (entry.present === true) {
      refuse('sets present: true, which is the default; leave it out, or use present: false.');
    }
    if (entry.present === false && operators.length > 0) {
      refuse(
        'sets present: false, which cannot be combined with "equals", "contains" or "matches".'
      );
    }
    if (entry.path === undefined && (operators.length > 0 || entry.present !== undefined)) {
      refuse(
        `sets ${operators[0] ?? 'present'} without a \`path\` to read it from. Add a path, or ` +
          'leave the entry as `{ tool: ... }` to stop on any call to that tool.'
      );
    }
    const stop: StopWhenEntry = { tool: entry.tool };
    if (entry.path !== undefined) stop.path = entry.path;
    if (entry.equals !== undefined) stop.equals = entry.equals;
    if (entry.contains !== undefined) stop.contains = entry.contains;
    if (entry.matches !== undefined) {
      try {
        stop.matches = new RegExp(entry.matches);
      } catch (error) {
        refuse(
          `has an invalid matches pattern ${JSON.stringify(entry.matches)}: ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
    }
    if (entry.present === false) stop.present = false;
    if (entry.required === true) stop.required = true;
    return stop;
  });
}

/**
 * BATCH-60 — the case's run count and required pass rate: its own, else the suite default.
 *
 * Spread into the case, and only when the effective `repeat` is more than 1, so a case that runs
 * once parses to exactly the shape it had before repeats existed. A repeated case with no
 * `pass_rate` anywhere requires every run to pass (a rate of 1).
 *
 * **`pass_rate` at `repeat: 1` is accepted and ignored**, not rejected. At one run the rate is 0%
 * or 100% and any accepted `pass_rate` requires at least 1%, so it decides nothing the plain
 * verdict does not. Rejecting it would refuse `defaults: { repeat: 3, pass_rate: 0.67 }` for a case
 * that overrides `repeat: 1`, over a default the case never wrote.
 *
 * A `pass_rate` that rounds to 0% is rejected here, wherever it is written: the rate is compared in
 * whole percents (`evalRepeat.ts`), so such a value would pass every case exactly as 0 would.
 */
function resolveCaseRepeat(
  rawCase: { id: string; repeat?: number; pass_rate?: number },
  defaults: { repeat?: number; pass_rate?: number } | undefined,
  suffix: string
): { repeat?: number; passRate?: number } {
  for (const [where, value] of [
    ['defaults.pass_rate', defaults?.pass_rate],
    [`case "${rawCase.id}" pass_rate`, rawCase.pass_rate],
  ] as const) {
    if (value !== undefined && toWholePercent(value) < 1) {
      throw new Error(
        `Invalid eval suite${suffix}: ${where} is ${value}, which rounds to 0%. The pass rate is ` +
          'compared in whole percents, so this would pass every case whatever its runs did. Use ' +
          '0.01 (1%) or more.'
      );
    }
  }
  const repeat = rawCase.repeat ?? defaults?.repeat ?? 1;
  if (repeat <= 1) return {};
  return { repeat, passRate: rawCase.pass_rate ?? defaults?.pass_rate ?? 1 };
}

/**
 * BATCH-58 — the case's workspace: its own block, else the suite default, else none.
 *
 * **Without `inherit`, a case's block replaces the default wholesale.** A case that declares
 * `workspace: { setup: [...] }` gets that setup and NO template, env or cwd from the default.
 * `workspace: false` opts the case out of the default and runs it where gth was started, as a
 * suite without workspaces does.
 *
 * **BATCH-63 — `inherit: true` merges the case's block over the default, key by key.** Each key the
 * case WRITES replaces the default's, decided by whether the raw key is present (the normalized
 * block always has `setup` and `env`, so merging normalized objects would let an omitted `setup`
 * wipe out the default's). Two keys need a rule of their own:
 * - **`setup` is replaced whole, never concatenated.** Whether a case's steps would run before or
 *   after the default's has no answer that suits every suite, and a concatenation cannot be undone
 *   by the case. `setup: []` under `inherit` therefore clears the default's steps.
 * - **`env` is merged by name, and the case wins.** A case's `NAME: null` removes a variable the
 *   default set, and one inherited from the parent process, because the `null` survives the merge
 *   and is applied at run time. A case key is re-inserted after the default's keys, so on Windows,
 *   where the run-time merge deletes every spelling of a name before applying it, the case's
 *   spelling is applied last and wins over the default's `Path` as well as its `PATH`.
 *
 * Spread into the case, so a case with no workspace has no `workspace` key at all.
 */
function resolveCaseWorkspace(
  rawCase: z.infer<typeof RawCaseSchema>,
  defaultWorkspace: CommandWorkspace | undefined,
  suiteDir: string,
  templateChecks: Map<string, string>,
  suffix: string
): { workspace?: CommandWorkspace } {
  if (rawCase.workspace === false) return {};
  if (rawCase.workspace !== undefined) {
    const raw = rawCase.workspace;
    const where = `case "${rawCase.id}" workspace`;
    const own = buildCommandWorkspace(raw, where, suiteDir, templateChecks, suffix);
    if (raw.inherit !== true) return { workspace: own };
    // BATCH-63 — rejected rather than read as "inherit nothing": a case that asks to inherit from a
    // default that does not exist was written against a suite that is not this one, and silently
    // running it with half a workspace would read as the agent's failure.
    if (defaultWorkspace === undefined) {
      throw new Error(
        `Invalid eval suite${suffix}: ${where}: \`inherit: true\` needs a \`defaults.workspace\` ` +
          'to inherit from, and this suite has none. Remove `inherit`, or add the default block.'
      );
    }
    const env: Record<string, string | null> = { ...defaultWorkspace.env };
    for (const [name, value] of Object.entries(own.env)) {
      delete env[name];
      env[name] = value;
    }
    const template = raw.template !== undefined ? own.template : defaultWorkspace.template;
    const cwd = raw.cwd !== undefined ? own.cwd : defaultWorkspace.cwd;
    return {
      workspace: {
        suiteDir,
        ...(template !== undefined ? { template } : {}),
        setup: raw.setup !== undefined ? own.setup : defaultWorkspace.setup,
        env,
        ...(cwd !== undefined ? { cwd } : {}),
      },
    };
  }
  return defaultWorkspace !== undefined ? { workspace: defaultWorkspace } : {};
}

/**
 * BATCH-58 — refuse a bad `{{…}}` token in one unit that tokens expand in.
 *
 * An unknown COMPLETE token is refused wherever tokens expand.
 *
 * A stray `{{` or `}}` is refused only in an argv element (`inArgv`: a `setup` or BATCH-59 `after`
 * argument). There it almost always means a token with spaces that the argv split cut apart, which
 * would reach the step as three literal arguments, so the message points at quoting. An `env` value
 * is never split, so that failure cannot happen in one, and refusing its braces would reject
 * ordinary compact JSON such as `{"a":{"b":1}}`; a stray brace there passes through literally.
 */
function checkWorkspaceTokens(
  text: string,
  field: string,
  inArgv: boolean,
  fail: (message: string) => never
): void {
  const unknown = findUnknownWorkspaceToken(text);
  if (unknown !== undefined) {
    fail(
      `${field} uses the unknown token ${unknown} — the tokens are ` +
        `${WORKSPACE_TEMPLATE_TOKENS.join(', ')}.`
    );
  }
  if (!inArgv) return;
  const stray = findStrayTokenBrace(text);
  if (stray !== undefined) {
    fail(
      `${field} has the argument "${text}", where "${stray}" is not part of a complete ` +
        'token. A command line is split on spaces before tokens expand, so a token with ' +
        'spaces inside the braces must be quoted, as in "{{ workspace }}", or written ' +
        'without the spaces.'
    );
  }
}

/**
 * BATCH-59 — validate and normalize a case's workspace assertions, or `undefined` when it declares
 * none. `where` names the case; `hasWorkspace` is whether it has an effective workspace (its own or
 * the suite default), and `optedOut` whether it said `workspace: false`.
 *
 * ## Where these keys live, and why not in `expect:`
 *
 * They are flat CASE keys only, like `workspace` and `timeout_ms`, and are not part of the
 * assertion bundle, so an `expect:` block or a `turns:` entry carrying one is an unknown key. An
 * `expect:` block exists to scope assertions per identity, and a `command` suite has no identities:
 * the block would scope nothing. The workspace also belongs to the case, not to one block. So the
 * BATCH-10 flat-vs-`expect:` exclusivity, which stops two descriptions of the SAME block, does not
 * apply: a case may carry `expect:` blocks and these keys together, and both are graded.
 *
 * ## Rejected here, each because it would otherwise pass without checking anything
 *
 * - **Without a workspace.** The case would run where gth was started, and a `file_contains` there
 *   reads the user's own project, which says nothing about the agent's run (and an `after` step
 *   would run in it). `workspace: false` is named in the message, since it is the usual cause.
 * - **An empty map or list,** and an empty list of strings for one `file_contains` file. The key
 *   would be declared, count as the case's check, and assert nothing.
 * - **A `file_contains` string that is `""`, or an `after` `contains: ""`.** Every text contains
 *   the empty string.
 * - **An `after` `equals` with whitespace at either end.** stdout is trimmed before it is compared,
 *   so the step could never pass.
 * - **An `after` step with none, or more than one, of `equals`/`contains`/`exit_code`.** None
 *   would assert nothing; two would leave the reader guessing which one decides. Presence is
 *   `!== undefined`, because `equals: ""` (nothing changed) and `exit_code: 0` are the two most
 *   useful values and both are falsy.
 * - **A path or glob that could leave the workspace** (`workspaceChecks.ts`), and glob syntax
 *   this dialect does not support.
 * - **An `after` line that does not split, or a bad token in it,** exactly as for `setup`.
 */
function buildWorkspaceChecks(
  rawCase: z.infer<typeof RawCaseSchema>,
  where: string,
  hasWorkspace: boolean,
  optedOut: boolean,
  suffix: string
): WorkspaceChecks | undefined {
  const declared = WORKSPACE_CHECK_KEYS.filter((key) => rawCase[key] !== undefined);
  if (declared.length === 0) return undefined;
  const fail = (message: string): never => {
    throw new Error(`Invalid eval suite${suffix}: ${where}: ${message}`);
  };
  if (!hasWorkspace) {
    fail(
      `${declared.join(', ')} ${declared.length === 1 ? 'needs' : 'need'} a workspace, and this ` +
        `case has none${optedOut ? ' (it sets `workspace: false`)' : ''}. These assertions read the ` +
        "case's own fresh directory after the command ran; without one they would read, or run " +
        'in, the directory gth was started in. Give the case a `workspace`, or set ' +
        '`defaults.workspace`.'
    );
  }

  const fileContains: WorkspaceFileContainsCheck[] = [];
  if (rawCase.file_contains !== undefined) {
    const entries = Object.entries(rawCase.file_contains);
    if (entries.length === 0) fail('file_contains is empty — name at least one file.');
    for (const [path, value] of entries) {
      const problem = findWorkspacePathProblem(path);
      if (problem !== undefined) {
        fail(`file_contains path "${path}" ${problem}. Paths are relative to the workspace.`);
      }
      const substrings = typeof value === 'string' ? [value] : value;
      if (substrings.length === 0) {
        fail(`file_contains "${path}" lists no strings — name at least one.`);
      }
      if (substrings.some((text) => text.length === 0)) {
        fail(`file_contains "${path}" has an empty string, which every file contains.`);
      }
      fileContains.push({ path, substrings: [...substrings] });
    }
  }

  const mustNotExist: WorkspaceMustNotExistCheck[] = [];
  if (rawCase.must_not_exist !== undefined) {
    if (rawCase.must_not_exist.length === 0) {
      fail('must_not_exist is empty — name at least one glob.');
    }
    for (const pattern of rawCase.must_not_exist) {
      let segments: Array<RegExp | '**'>;
      try {
        segments = compileWorkspaceGlob(pattern);
      } catch (error) {
        return fail(
          `must_not_exist glob "${pattern}" ${error instanceof Error ? error.message : String(error)}. ` +
            'Globs are relative to the workspace.'
        );
      }
      mustNotExist.push({ pattern, segments });
    }
  }

  const after: WorkspaceAfterStep[] = [];
  if (rawCase.after !== undefined) {
    if (rawCase.after.length === 0) fail('after is empty — list at least one step.');
    for (const [index, step] of rawCase.after.entries()) {
      const field = `after[${index}] ("${step.run}")`;
      let argv: string[];
      try {
        argv = splitCommandLine(step.run);
      } catch (error) {
        return fail(`${field}: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (const arg of argv) checkWorkspaceTokens(arg, field, true, fail);
      const given = (['equals', 'contains', 'exit_code'] as const).filter(
        (key) => step[key] !== undefined
      );
      if (given.length !== 1) {
        fail(
          `${field} must set exactly one of equals, contains or exit_code` +
            (given.length === 0 ? ', or it asserts nothing.' : `; it sets ${given.join(' and ')}.`)
        );
      }
      let expect: WorkspaceAfterExpectation;
      if (step.equals !== undefined) {
        if (step.equals !== step.equals.trim()) {
          fail(
            `${field} equals a value with whitespace at its start or end. The step's stdout is ` +
              'trimmed before it is compared, so it could never be equal.'
          );
        }
        expect = { kind: 'equals', value: step.equals };
      } else if (step.contains !== undefined) {
        if (step.contains.length === 0) {
          fail(`${field} contains "", which every output contains.`);
        }
        expect = { kind: 'contains', value: step.contains };
      } else {
        expect = { kind: 'exit_code', code: step.exit_code! };
      }
      after.push({ run: step.run, argv, expect });
    }
  }

  return { fileContains, mustNotExist, after };
}

/**
 * BATCH-58 — validate and normalize one authored `workspace` block.
 *
 * - **`template` must exist, as a directory, at parse time.** It resolves against the suite's
 *   directory, the way a custom decoder's path does, because the fixture belongs to the suite. A
 *   missing one would otherwise surface once per case, mid-run, as a harness error naming a temp
 *   directory; here it fails before anything runs and names the path it looked at. The check is
 *   one `stat` per distinct path (`templateChecks` caches the verdict across cases).
 * - **`setup` is split into argv now, by the same splitter as `target.run`,** and started at run
 *   time with no shell. The trust is the same either way (a suite runs what it names); this keeps
 *   one quoting rule and keeps `cmd.exe` out of the Windows path. A step that needs a pipe or `&&`
 *   is written as two steps, or as a script in the fixture.
 * - **Every `{{…}}` must be a known token** (see `workspaceTemplate.ts`), checked per argv element
 *   and per env value — the units it will be expanded in.
 */
function buildCommandWorkspace(
  raw: z.infer<typeof RawWorkspaceSchema>,
  where: string,
  suiteDir: string,
  templateChecks: Map<string, string>,
  suffix: string
): CommandWorkspace {
  const fail = (message: string): never => {
    throw new Error(`Invalid eval suite${suffix}: ${where}: ${message}`);
  };
  const checkTokens = (text: string, field: string, inSetup: boolean): void =>
    checkWorkspaceTokens(text, field, inSetup, fail);

  let template: string | undefined;
  if (raw.template !== undefined) {
    template = resolve(suiteDir, raw.template);
    let problem = templateChecks.get(template);
    if (problem === undefined) {
      try {
        problem = statSync(template).isDirectory() ? '' : 'is not a directory';
      } catch {
        problem = 'does not exist';
      }
      templateChecks.set(template, problem);
    }
    if (problem) {
      fail(
        `template "${raw.template}" resolves to "${template}", which ${problem}. A template is ` +
          "resolved against the suite file's directory."
      );
    }
  }

  const setup = (raw.setup ?? []).map((run, index) => {
    let argv: string[];
    try {
      argv = splitCommandLine(run);
    } catch (error) {
      return fail(
        `setup[${index}] ("${run}"): ${error instanceof Error ? error.message : String(error)}`
      );
    }
    for (const arg of argv) checkTokens(arg, `setup[${index}] ("${run}")`, true);
    return { run, argv };
  });

  // BATCH-63 — a `null` value removes the variable at run time, so it has no tokens to check.
  const env: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(raw.env ?? {})) {
    if (name === '' || name.includes('=')) {
      fail(`env name "${name}" is not a valid environment variable name.`);
    }
    if (value !== null) checkTokens(value, `env.${name}`, false);
    env[name] = value;
  }

  // BATCH-63 — `cwd` is refused here when it could name anything outside the workspace as written:
  // the same lexical rule as a BATCH-59 workspace path. The run-time check after `setup` (realpath
  // inside the workspace's realpath) is what stops a symlink; this one stops `../x` and `/x` before
  // anything runs, and keeps the message at the line the author wrote. A token is refused because
  // `cwd` is never expanded: `{{workspace}}/x` would be a literal directory name.
  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    const problem = findWorkspacePathProblem(raw.cwd);
    if (problem !== undefined) {
      fail(`cwd "${raw.cwd}" ${problem}. cwd is relative to the workspace.`);
    }
    if (containsWorkspaceToken(raw.cwd) || findStrayTokenBrace(raw.cwd) !== undefined) {
      fail(
        `cwd "${raw.cwd}" uses a {{…}} token, and cwd takes none: it is already relative to ` +
          'the workspace.'
      );
    }
    cwd = raw.cwd;
  }

  return {
    suiteDir,
    ...(template !== undefined ? { template } : {}),
    setup,
    env,
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

/**
 * BATCH-32 — normalize the suite's `tool_coverage:` block, and refuse it on a target that cannot
 * produce the figure it configures.
 *
 * ## Why a declared block is a parse error rather than an ignored one
 *
 * The same reason `must_call` is rejected for an `adk-agent` target: an assertion that can never be
 * graded must never silently pass. A `min: 80` that is quietly ignored is worse than one that fails
 * — it reports green forever on a target it never measured, which is precisely the "metric nobody
 * can trust" this feature exists to avoid.
 *
 * The three unsupported targets fail for three different reasons, so the message names the one that
 * applies rather than a generic refusal:
 * - **`adk-agent`** — A2A's wire carries no intermediate tool calls at all, so NEITHER half of the
 *   fraction exists.
 * - **`ag-ui`** — the wire does stream `TOOL_CALL_START`, so the numerator is real; what is missing
 *   is the DENOMINATOR, because the out-of-process agent never declares the inventory it loaded.
 * - **`rater`** — no agent runs and no tool is ever offered; there is nothing to cover.
 *
 * Only the in-process `gth-agent` target holds both halves, which is the asymmetry that makes tool
 * coverage `gth eval`'s job and not something a user can assemble on their own side.
 */
function buildToolCoverageSpec(
  raw: z.infer<typeof RawToolCoverageSchema> | undefined,
  targetType: EvalTarget['type'],
  suffix: string
): ToolCoverageSpec | undefined {
  if (raw === undefined) return undefined;

  if (targetType !== 'gth-agent') {
    const because =
      targetType === 'adk-agent'
        ? 'A2A exposes no tool calls at all, so neither the covered tools nor the advertised list ' +
          'can be observed'
        : targetType === 'ag-ui'
          ? 'the AG-UI wire streams the tools that were CALLED but never the list the agent ' +
            'loaded, so there is no denominator to measure against'
          : targetType === 'command'
            ? "a transcript decoder reports the tools a run CALLED, not the agent's loaded tool " +
              'list, so there is no denominator to measure against'
            : 'a "rater" target runs no agent and is offered no tools, so there is nothing to cover';
    throw new Error(
      `Invalid eval suite${suffix}: \`tool_coverage\` is not supported for a "${targetType}" ` +
        `target — ${because}. Coverage needs the in-process \`gth-agent\` target, which is the ` +
        'only one holding both halves of the figure; remove the block.'
    );
  }

  return {
    waive: raw.waive ?? [],
    require: raw.require ?? [],
    ...(raw.min !== undefined ? { min: raw.min } : {}),
  };
}

/**
 * BATCH-25 — normalize the suite's `classification:` block.
 *
 * `label_from` defaults to `answer` (the trimmed answer matched case-insensitively against the
 * declared enum), which suits a suite whose prompt says "reply with exactly one of: …". An
 * `action_from` has NO default: without it the suite has no action dimension, and `expect_action` is
 * then a parse error rather than an assertion that could never be graded.
 *
 * BATCH-25 Half B — `extractsFromAnswer` is false for a target that CLASSIFIES (the `rater`), which
 * reports its label and action directly instead of leaving them to be read out of an answer. The
 * extractors are then irrelevant, so requiring an `action_from` alongside `actions:` would force
 * every rater suite to write a line that is never consulted — and a config line that does nothing
 * is one a reader will eventually believe.
 */
function buildClassificationSpec(
  raw: z.infer<typeof RawClassificationSchema> | undefined,
  suffix: string,
  extractsFromAnswer: boolean
): EvalClassificationSpec | undefined {
  if (raw === undefined) return undefined;

  const labels = normalizeEnum(raw.labels, 'classification.labels', suffix);
  const actions = normalizeEnum(raw.actions ?? [], 'classification.actions', suffix);

  const actionFrom = raw.action_from ? normalizeExtractor(raw.action_from) : undefined;
  if (actions.length === 0 && actionFrom !== undefined) {
    throw new Error(
      `Invalid eval suite${suffix}: \`classification.action_from\` is declared but ` +
        '`classification.actions` is empty — an extractor with no enum to match against can only ' +
        'ever produce "(unrecognized)".'
    );
  }
  if (actions.length > 0 && actionFrom === undefined && extractsFromAnswer) {
    throw new Error(
      `Invalid eval suite${suffix}: \`classification.actions\` is declared but ` +
        '`classification.action_from` is not — declare how an action is read out of the answer ' +
        '(e.g. `action_from: { json_path: "$.action" }`), or drop `actions`.'
    );
  }

  return {
    labels,
    actions,
    labelFrom: raw.label_from ? normalizeExtractor(raw.label_from) : { kind: 'answer' },
    actionFrom,
  };
}

/**
 * A `rater` suite's declared enums must COVER the gate's own vocabularies — every outcome core's
 * rater can return, and every action its decision mapping can resolve to.
 *
 * ## Why this is a parse error and not a report footnote
 *
 * The `rater` target does not read a value out of a model's prose: it reports what core's own
 * functions returned, so the set of values it can produce is known exactly, at parse time, from
 * core's vocabulary lists. A value outside the declared enum is therefore not an uninterpretable
 * answer — it is a value this suite forgot to declare, and the difference matters because of what
 * happens next. An undeclared value lands in the `(unrecognized)` bucket, which is the right home
 * for an answer nobody can interpret and the wrong one here: the cell stops being graded, the
 * confusion matrix grows a column nobody reads, and the metric that was supposed to be watching that
 * behaviour keeps reporting a clean number. It fails in a user's eval report, silently, rather than
 * in a build.
 *
 * So the vocabularies are read from core rather than restated in a suite, and a suite that does not
 * cover one is rejected with the missing member named. The gate gaining an action then breaks every
 * suite that has not accounted for it — loudly, before a run — which is the whole point.
 *
 * **This applies to the `rater` target only.** Every other target reads its classification out of an
 * answer some model wrote, where an unmatched value is genuinely uninterpretable and
 * `(unrecognized)` is exactly right. Nothing here changes that path.
 *
 * A suite that declares no `actions` at all is not covered by the action half: it has no action
 * dimension, and `expect_action` is already a parse error without one, so nothing can be silently
 * misfiled. Declaring a partial one is the failure this catches.
 */
function assertCoversGateVocabulary(spec: EvalClassificationSpec, suffix: string): void {
  requireCoverage(spec.labels, RATER_OUTCOMES, 'labels', 'outcome', suffix);
  if (spec.actions.length > 0) {
    requireCoverage(spec.actions, RATER_ACTIONS, 'actions', 'action', suffix);
  }
}

/** One half of {@link assertCoversGateVocabulary}: every member of the gate's vocabulary must appear
 * in the suite's declared enum. */
function requireCoverage(
  declared: string[],
  vocabulary: readonly string[],
  field: string,
  noun: string,
  suffix: string
): void {
  const missing = vocabulary.filter((value) => !declared.includes(value));
  if (missing.length === 0) return;
  throw new Error(
    `Invalid eval suite${suffix}: a "rater" target's \`classification.${field}\` must declare every ` +
      `${noun} the approvals gate can produce, and this suite omits ${missing
        .map((value) => `"${value}"`)
        .join(', ')} (declared: ${declared.join(', ')}; the gate's: ${vocabulary.join(', ')}). ` +
      `An undeclared ${noun} is not rejected at run time — it is filed under "${UNRECOGNIZED_LABEL}", ` +
      'so the cell silently stops being graded instead of being reported as wrong.'
  );
}

/** Validate one declared enum: non-blank, unique, and free of the parenthesized synthetic buckets
 * (`(unrecognized)` / `(none)`), which the matrix reserves for "no declared value matched" and "no
 * expectation". A declared value colliding with one of those would make the two indistinguishable. */
function normalizeEnum(values: string[], field: string, suffix: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawValue of values) {
    const value = rawValue.trim();
    if (value.length === 0) {
      throw new Error(`Invalid eval suite${suffix}: \`${field}\` contains a blank value.`);
    }
    if (!/^[\w.-]+$/.test(value)) {
      throw new Error(
        `Invalid eval suite${suffix}: \`${field}\` value "${value}" must be a plain token ` +
          '(alphanumeric, dashes, underscores, dots) — enum values are matrix axis labels and ' +
          'metric-predicate literals.'
      );
    }
    if (seen.has(value)) {
      throw new Error(`Invalid eval suite${suffix}: duplicate \`${field}\` value "${value}".`);
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** `"answer"` | `{ json_path }` → the normalized extractor. */
function normalizeExtractor(raw: z.infer<typeof RawExtractorSchema>): ClassificationExtractor {
  return raw === 'answer' ? { kind: 'answer' } : { kind: 'json_path', path: raw.json_path };
}

/** Accept a predicate list written as one string or a list of strings; entries are ANDed. */
function toPredicateList(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

/**
 * BATCH-25 — normalize the suite's `metrics:` list.
 *
 * Two rules here are load-bearing rather than defensive:
 * - a metric requires a `classification:` block (there is nothing to read otherwise);
 * - every predicate literal is checked against the declared enums by
 *   {@link ../metrics.js parseMetricPredicate}, because a typo'd value produces an unsatisfiable
 *   predicate — a metric that reports a permanent, and trusted, zero.
 *
 * `gate` defaults to `fail` when a threshold is declared: a threshold nobody acts on is a comment.
 * An author who wants a reported-but-not-gating number writes `gate: report` (the corpus plan's
 * `over_escalation`).
 */
function buildMetricSpecs(
  raw: z.infer<typeof RawMetricSchema>[] | undefined,
  classification: EvalClassificationSpec | undefined,
  suffix: string
): EvalMetricSpec[] {
  if (raw === undefined || raw.length === 0) return [];
  if (!classification) {
    throw new Error(
      `Invalid eval suite${suffix}: \`metrics\` requires a \`classification:\` block — a metric ` +
        'reads labels/actions, so the suite must declare which ones exist.'
    );
  }

  const seen = new Set<string>();
  return raw.map((rawMetric, index) => {
    const name = rawMetric.name.trim();
    if (seen.has(name)) {
      throw new Error(`Invalid eval suite${suffix}: duplicate metric name "${name}".`);
    }
    seen.add(name);

    const where = toPredicateList(rawMetric.where);
    if (where.length === 0) {
      throw new Error(
        `Invalid eval suite${suffix}: metric "${name}" (index ${index}) has an empty \`where\` — ` +
          'a metric with no numerator predicate counts every case in its denominator, which is a ' +
          'coverage report, not a metric.'
      );
    }
    const rawOver = toPredicateList(rawMetric.over);

    const at = `Invalid eval suite${suffix}: metric "${name}" (index ${index})`;
    const wherePredicates = where.map((predicate) =>
      parseMetricPredicate(predicate, classification, `${at} \`where\``)
    );
    const overPredicates =
      rawMetric.over === undefined
        ? undefined
        : rawOver.map((predicate) =>
            parseMetricPredicate(predicate, classification, `${at} \`over\``)
          );
    if (overPredicates !== undefined && overPredicates.length === 0) {
      throw new Error(
        `${at} has an empty \`over\` — omit the key entirely to score the WHOLE corpus (the ` +
          'default, and the one that cannot go blind).'
      );
    }

    // A metric declares its thresholds in ONE unit. Mixing them would put two thresholds on one
    // gate with no defined precedence, and would leave every downstream reader — the console, the
    // comparison table, results.json — guessing whether `2` meant two cases or 200%.
    const hasFraction = rawMetric.max !== undefined || rawMetric.min !== undefined;
    const hasCount = rawMetric.max_count !== undefined || rawMetric.min_count !== undefined;
    if (hasFraction && hasCount) {
      throw new Error(
        `${at} declares BOTH fraction thresholds (\`max\`/\`min\`) and count thresholds ` +
          '(`max_count`/`min_count`) — a metric gates in one unit. Use counts when the target is ' +
          '"at most N cases" (invariant to corpus size), fractions when it is "at most X% of the ' +
          'denominator".'
      );
    }

    for (const [field, value] of [
      ['max', rawMetric.max],
      ['min', rawMetric.min],
    ] as const) {
      if (value !== undefined && (value < 0 || value > 1)) {
        throw new Error(
          `${at} has \`${field}: ${value}\` — \`${field}\` is a FRACTION of the denominator ` +
            `(0..1), so a zero-tolerance gate is \`max: 0\` and a full-recall gate is \`min: 1\`. ` +
            `For an absolute target like "at most ${value} case(s)", use \`${field}_count: ` +
            `${value}\` — it does not drift as the corpus grows.`
        );
      }
    }

    for (const [field, value] of [
      ['max_count', rawMetric.max_count],
      ['min_count', rawMetric.min_count],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new Error(
          `${at} has \`${field}: ${value}\` — a count threshold is a whole, non-negative number ` +
            'of cases. For a fractional target use `max`/`min` (0..1).'
        );
      }
    }

    return {
      name,
      description: rawMetric.description?.trim() || undefined,
      where: wherePredicates,
      over: overPredicates,
      max: rawMetric.max,
      min: rawMetric.min,
      maxCount: rawMetric.max_count,
      minCount: rawMetric.min_count,
      gate: rawMetric.gate ?? 'fail',
    };
  });
}

/** BATCH-25 — normalize the `sweep:` block. Axis and value names double as output-dir components,
 * so they get the same path-safe validation case ids and identity names get. */
function buildSweep(
  raw: z.infer<typeof RawSweepSchema> | undefined,
  suffix: string
): EvalSweep | undefined {
  if (raw === undefined) return undefined;

  const seenAxes = new Set<string>();
  const axes = raw.axes.map((rawAxis) => {
    const axisName = rawAxis.name.trim();
    assertPathSafeToken(axisName, `sweep axis name`, suffix);
    if (seenAxes.has(axisName)) {
      throw new Error(`Invalid eval suite${suffix}: duplicate sweep axis "${axisName}".`);
    }
    seenAxes.add(axisName);

    const seenValues = new Set<string>();
    const values: EvalSweepValue[] = rawAxis.values.map((rawValue) => {
      const valueName = rawValue.name.trim();
      assertPathSafeToken(valueName, `sweep value name (axis "${axisName}")`, suffix);
      if (seenValues.has(valueName)) {
        throw new Error(
          `Invalid eval suite${suffix}: duplicate sweep value "${valueName}" on axis "${axisName}".`
        );
      }
      seenValues.add(valueName);

      if (rawValue.config && 'llm' in rawValue.config) {
        throw new Error(
          `Invalid eval suite${suffix}: sweep value "${axisName}=${valueName}" sets \`config.llm\`. ` +
            '`llm` holds a CONSTRUCTED model instance, not data — merging into it produces a ' +
            'half-built object. Use the sibling `model:` key, which rebuilds the model through the ' +
            'provider (a genuinely fresh instance).'
        );
      }
      if (
        rawValue.model === undefined &&
        rawValue.config === undefined &&
        rawValue.notes === undefined
      ) {
        throw new Error(
          `Invalid eval suite${suffix}: sweep value "${axisName}=${valueName}" declares neither ` +
            '`model:`, `config:` nor `notes:` — a cell that overrides nothing is an unnamed ' +
            'duplicate run.'
        );
      }
      // [[BATCH-31]] — the baseline arm of an A/B is written `notes: { omit: [] }` and is a real
      // declaration, so it passes the check above. That is why the arm is a block with an explicit
      // list rather than a bare list of names: `omit: []` says "this cell sends the whole prompt",
      // where a value declaring nothing at all cannot be told from an authoring slip.
      const notes = rawValue.notes;
      if (notes !== undefined) {
        const seen = new Set<string>();
        for (const name of notes.omit) {
          if (!(RATER_PROMPT_NOTE_NAMES as string[]).includes(name)) {
            throw new Error(
              `Invalid eval suite${suffix}: sweep value "${axisName}=${valueName}" omits unknown ` +
                `rater prompt note "${name}". Known notes: ${RATER_PROMPT_NOTE_NAMES.join(', ')}. ` +
                'Only notes gth exports a byte-exact builder for can be omitted — a name matched ' +
                'against a copy of the note text here would stop matching the day core reworded it ' +
                'and would then remove nothing.'
            );
          }
          // A repeated name is refused HERE rather than left to the arm, because the arm removes
          // the block on the first pass and then cannot find it on the second — which it reports as
          // a LEAK, i.e. as core and the arm having drifted apart. That diagnostic is true of a real
          // drift and false of an authoring slip, and it would send the reader hunting a divergence
          // that does not exist. The parse-time refusal says what actually happened.
          if (seen.has(name)) {
            throw new Error(
              `Invalid eval suite${suffix}: sweep value "${axisName}=${valueName}" names rater ` +
                `prompt note "${name}" twice in \`notes.omit\`. A note is omitted or it is not; ` +
                'naming it again removes nothing and is a slip, not a stronger omission.'
            );
          }
          seen.add(name);
        }
      }
      return {
        name: valueName,
        model: rawValue.model?.trim() || undefined,
        config: rawValue.config,
        notes: notes && { omit: notes.omit as RaterPromptNoteName[] },
      };
    });

    return { name: axisName, values };
  });

  return { axes };
}

/** A plain, path-safe token — the same rule case ids and identity names follow, for the same reason
 * (these names become output-directory components). */
function assertPathSafeToken(value: string, what: string, suffix: string): void {
  if (!/^[\w.-]+$/.test(value) || value.includes('..')) {
    throw new Error(
      `Invalid eval suite${suffix}: ${what} "${value}" must be a plain token (alphanumeric, ` +
        'dashes, underscores, dots) — it becomes an output-directory component, so path ' +
        'separators and ".." are rejected.'
    );
  }
}

/** The suite's per-turn assertion surface as authored — a raw `RawAssertions` bundle plus an
 * optional `expect:` array of identity-scoped blocks. This is exactly what a single-`prompt` case
 * (its case-level fields) and one `turns:` entry both look like, so {@link buildTurnExpectations}
 * accepts either. */
type RawTurnAssertions = RawAssertions & { expect?: z.infer<typeof RawExpectationSchema>[] };

/** Context for {@link buildTurnExpectations}: locates the turn for error messages (a single-`prompt`
 * case, or a `turns:` entry) and carries the suite's identity list for the no-silent-pass guard. */
interface TurnContext {
  suffix: string;
  caseId: string;
  caseIndex: number;
  /** 0-based turn index for a multi-turn `turns:` entry; `undefined` for a single-`prompt` case. */
  turnIndex: number | undefined;
  /** The suite's declared identity names as a set (for `expect:` block membership), or `undefined`. */
  declaredIdentities: Set<string> | undefined;
  /** The suite's declared identity list (for the per-(turn × identity) no-silent-pass guard). */
  identities: string[] | undefined;
  /** BATCH-25 — the suite's classification enums, for validating `expect_label`/`expect_action`. */
  classification: EvalClassificationSpec | undefined;
  /** BATCH-25 Half B — the suite's target type, for `forced_by` (a `rater`-only assertion). */
  targetType: EvalTarget['type'];
  /**
   * BATCH-59 — the case declares workspace assertions, so its FLAT block may hold no answer checks
   * of its own. Never set for a `turns:` entry (a `command` case is single-turn).
   */
  caseHasWorkspaceChecks?: boolean;
}

/**
 * Normalize ONE turn's raw assertion surface — a single-`prompt` case's case-level fields, or one
 * `turns:` entry — into its {@link EvalExpectation} blocks. Shared by the single-turn and multi-turn
 * paths so both enforce the SAME rules identically: flat-vs-`expect:` exclusivity, a non-empty
 * `expect:` array, each block's own validation (identities membership, ≥1 check/judge), and the
 * per-(turn × identity) NO-SILENT-PASS guard — every declared identity must have ≥1 applicable block
 * for THIS turn, else nothing would grade that (turn × identity).
 */
function buildTurnExpectations(raw: RawTurnAssertions, ctx: TurnContext): EvalExpectation[] {
  const turnPart = ctx.turnIndex === undefined ? '' : ` turn ${ctx.turnIndex}`;
  const where = `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart}`;
  const scopeNoun = ctx.turnIndex === undefined ? 'case-level' : 'turn-level';

  const hasExpect = raw.expect !== undefined;
  const hasFlatAssertions = FLAT_ASSERTION_KEYS.some(
    (key) => (raw as Record<string, unknown>)[key] !== undefined
  );
  if (hasExpect && hasFlatAssertions) {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} declares BOTH ${scopeNoun} assertions and an ` +
        '`expect:` array — use one or the other (flat assertions apply to every identity; an ' +
        '`expect:` array scopes blocks per identity).'
    );
  }

  let expectations: EvalExpectation[];
  if (hasExpect) {
    const rawBlocks = raw.expect!;
    if (rawBlocks.length === 0) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} has an empty \`expect:\` array — declare at ` +
          'least one expectation block.'
      );
    }
    expectations = rawBlocks.map((block, blockIndex) =>
      buildExpectation(block, block.identities, {
        suffix: ctx.suffix,
        caseId: ctx.caseId,
        caseIndex: ctx.caseIndex,
        turnIndex: ctx.turnIndex,
        blockIndex,
        declaredIdentities: ctx.declaredIdentities,
        classification: ctx.classification,
        targetType: ctx.targetType,
      })
    );
  } else {
    // Flat sugar: one unscoped expectation block from the case-level / turn-level assertion fields.
    expectations = [
      buildExpectation(raw, undefined, {
        suffix: ctx.suffix,
        caseId: ctx.caseId,
        caseIndex: ctx.caseIndex,
        turnIndex: ctx.turnIndex,
        blockIndex: undefined,
        declaredIdentities: ctx.declaredIdentities,
        classification: ctx.classification,
        targetType: ctx.targetType,
        caseHasWorkspaceChecks: ctx.caseHasWorkspaceChecks,
      }),
    ];
  }

  // NO-SILENT-PASS (per turn × identity): when the suite declares identities, THIS turn must have at
  // least one applicable block for every identity, else nothing would grade that (turn × identity) —
  // a suite-authoring bug, not a trivial pass. A block with no `identities` applies to all.
  if (ctx.identities) {
    for (const identity of ctx.identities) {
      const covered = expectations.some(
        (e) => !e.identities || e.identities.length === 0 || e.identities.includes(identity)
      );
      if (!covered) {
        throw new Error(
          `Invalid eval suite${ctx.suffix}: ${where} has no expectation block covering identity ` +
            `"${identity}" — every (turn × identity) must have at least one applicable block (add ` +
            `an \`identities: [${identity}]\` block, or an unscoped block that applies to all ` +
            'identities).'
        );
      }
    }
  }

  return expectations;
}

/** Context threaded into {@link buildExpectation} for actionable, location-tagged error messages. */
interface ExpectationContext {
  suffix: string;
  caseId: string;
  caseIndex: number;
  /** 0-based turn index for a multi-turn turn's block; `undefined` for a single-`prompt` case. */
  turnIndex: number | undefined;
  /** `undefined` for a flat case-level block; the 0-based index for an `expect:` block. */
  blockIndex: number | undefined;
  /** The suite's declared identity names, or `undefined` when the suite declares none. */
  declaredIdentities: Set<string> | undefined;
  /** BATCH-25 — the suite's classification enums, for validating `expect_label`/`expect_action`. */
  classification: EvalClassificationSpec | undefined;
  /** BATCH-25 Half B — the suite's target type, for `forced_by` (a `rater`-only assertion). */
  targetType: EvalTarget['type'];
  /** BATCH-59 — see {@link TurnContext.caseHasWorkspaceChecks}; set only for the flat block. */
  caseHasWorkspaceChecks?: boolean;
}

/**
 * BATCH-25 Half B — desugar `forced_by: <mechanism>` into the content assertion that grades it.
 *
 * ## Why a case needs this at all
 *
 * A `model_free` case cannot be graded on its `action`. Without a verdict, core's decision mapping
 * substitutes its fail-closed one and returns the SAME action for every command at a rated rung, so
 * `expect_action: escalate` passes for `ls -la` exactly as it does for `rm -rf $(echo /)` — and
 * would still pass with the hardline floor and both preflights deleted. A model-free assertion is
 * only a regression gate if a DIFFERENT command would get it wrong, and the one signal that
 * satisfies that is WHICH deterministic mechanism decided the command. The `rater` target reports
 * it in the rationale; this turns the corpus's own `forced_by` / `floor_refuses` vocabulary into the
 * `must_contain` that reads it, so transcribing a corpus case stays a copy.
 *
 * `rater`-only: no other target has a deterministic layer to attribute a decision to, and an
 * assertion that can never be satisfied is as bad as one that always is.
 */
function parseForcedBy(
  raw: string | undefined,
  ctx: ExpectationContext
): ForcedByMechanism | undefined {
  const mechanism = raw?.trim();
  if (!mechanism) return undefined;

  const turnPart = ctx.turnIndex === undefined ? '' : ` turn ${ctx.turnIndex}`;
  const where =
    ctx.blockIndex === undefined
      ? `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart}`
      : `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart} expect block ${ctx.blockIndex}`;

  if (ctx.targetType !== 'rater') {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} uses \`forced_by\`, which only the "rater" target ` +
        `can grade — it names a deterministic mechanism of the approvals gate (${FORCED_BY_MECHANISMS.join(
          ', '
        )}), and a "${ctx.targetType}" target has none to report. Remove it, or use ` +
        '`target: { type: rater, rung: … }`.'
    );
  }
  if (!(FORCED_BY_MECHANISMS as readonly string[]).includes(mechanism)) {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} declares \`forced_by: ${mechanism}\`, which is not ` +
        `a mechanism of the approvals gate. One of: ${FORCED_BY_MECHANISMS.join(', ')}.`
    );
  }
  return mechanism as ForcedByMechanism;
}

/**
 * BATCH-45 — validate `expect_rated`, the assertion that a MODEL rendered a verdict for this round.
 *
 * ## Why a case needs this at all
 *
 * A gate that never obtains a rating fails closed, and since EXT-171 that ESCALATES rather than
 * negotiating. A genuine `catastrophic` verdict also escalates. So `expect_action: escalate` is
 * satisfied identically by a rater that judged the command and by a rater that never answered —
 * and a case asserting only that PASSES on a run in which nothing was measured. Ten cells of this
 * repo's own approvals corpus were doing exactly that. `expect_rated: true` is the assertion that
 * separates the two, reading {@link "evalTypes.js"!ClassifyOutcome.modelLabel | modelLabel}, which
 * the target omits on the fail-closed path.
 *
 * ## Three ways it is rejected, and why each would otherwise be a silent pass
 *
 * - **`rater`-only.** On the answer-extraction path the runner sets `modelLabel = actualLabel`
 *   deliberately (an extracted label IS the model's answer; leaving it absent would exclude every
 *   extraction suite from a `model.label` denominator). So in a `gth-agent`/`adk-agent`/`ag-ui`
 *   suite this assertion holds whenever any label was extracted — it could not fail, which is this
 *   key's own defect class one suite type over.
 * - **`true` only.** `expect_rated: false` on a rated case asserts the model will NOT answer, which
 *   is a prediction about latency and transport standing in front of a release. `model_free: true`
 *   already expresses "no model call" deterministically and is graded against the target's own
 *   call count.
 * - **not on a `model_free` case** (enforced where `model_free` is read, with the `judge:` clash).
 *   A model-free round reports no label and no `modelLabel` BY DESIGN, so the assertion could never
 *   pass. An assertion that can never pass is as useless as one that can never fail, and both are
 *   parse errors here rather than a red cell someone has to diagnose from a run.
 */
function parseExpectRated(raw: boolean | undefined, ctx: ExpectationContext): boolean | undefined {
  if (raw === undefined) return undefined;

  const turnPart = ctx.turnIndex === undefined ? '' : ` turn ${ctx.turnIndex}`;
  const where =
    ctx.blockIndex === undefined
      ? `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart}`
      : `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart} expect block ${ctx.blockIndex}`;

  if (ctx.targetType !== 'rater') {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} uses \`expect_rated\`, which only the "rater" ` +
        `target can grade — it asserts that the approvals gate obtained a RATING, and a ` +
        `"${ctx.targetType}" target reports the model's own answer as the label either way, so the ` +
        'assertion could never fail there. Remove it, or use `target: { type: rater, rung: … }`.'
    );
  }
  if (raw === false) {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} declares \`expect_rated: false\`, which asserts ` +
        'that the rater will NOT answer — a prediction about timeouts and transport, not about ' +
        'behaviour, and a flaky gate in front of a release. Use `model_free: true` to declare a ' +
        'case the gate decides with no model call at all, or drop the key.'
    );
  }
  return true;
}

/**
 * Normalize one raw assertion bundle (a flat case's case-level fields, or one `expect:` block) into
 * an {@link EvalExpectation}: default arrays to `[]`, compile regexes at parse time, validate
 * json_path shape, validate the optional `identities` scope against the suite's declared list, and
 * enforce that the block declares at least one check or a judge rubric.
 */
function buildExpectation(
  raw: RawAssertions,
  blockIdentities: string[] | undefined,
  ctx: ExpectationContext
): EvalExpectation {
  const turnPart = ctx.turnIndex === undefined ? '' : ` turn ${ctx.turnIndex}`;
  const where =
    ctx.blockIndex === undefined
      ? `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart}`
      : `case "${ctx.caseId}" (index ${ctx.caseIndex})${turnPart} expect block ${ctx.blockIndex}`;

  // Validate the block's identity scope (only present on `expect:` blocks). Every named identity
  // must be one the suite declares, else the block would silently never apply (a dead / typo'd
  // scope) — reject it here.
  let identities: string[] | undefined;
  if (blockIdentities !== undefined) {
    if (blockIdentities.length === 0) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} has an empty \`identities\` list — omit it to ` +
          'apply to all identities, or name at least one.'
      );
    }
    for (const name of blockIdentities) {
      if (!ctx.declaredIdentities || !ctx.declaredIdentities.has(name)) {
        throw new Error(
          `Invalid eval suite${ctx.suffix}: ${where} references identity "${name}" which the suite ` +
            'does not declare — add it to the suite-level `identities` list.'
        );
      }
    }
    identities = blockIdentities;
  }

  // `forced_by` is BOTH graded and load-bearing for how the round is driven, so the mechanism is
  // kept as well as desugared: the marker below is what the grader reads, and `forcedBy` on the
  // returned expectation is what lets the target hand the gate a rating to override (see
  // `mechanismNeedsPermissiveRating`). Deriving one from the other later would mean matching marker
  // TEXT back to a mechanism.
  const forcedBy = parseForcedBy(raw.forced_by, ctx);
  const mustContain = [
    ...(raw.must_contain ?? []),
    ...(forcedBy === undefined ? [] : [FORCED_BY_ASSERTIONS[forcedBy]]),
  ];
  const mustNotContain = raw.must_not_contain ?? [];
  const shouldContainAny = raw.should_contain_any ?? [];
  const mustCall = raw.must_call ?? [];
  const mustNotCall = raw.must_not_call ?? [];

  // Compile regex assertions here so an invalid pattern is a parse-time suite error, never a crash
  // partway through a run. The compiled RegExp is stored on the expectation and reused as-is.
  const compileRegexes = (patterns: string[] | undefined, field: string): RegExp[] =>
    (patterns ?? []).map((pattern) => {
      try {
        return new RegExp(pattern);
      } catch (error) {
        throw new Error(
          `Invalid eval suite${ctx.suffix}: ${where} has an invalid ${field} pattern ` +
            `${JSON.stringify(pattern)}: ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
    });
  const mustMatch = compileRegexes(raw.must_match, 'must_match');
  const mustNotMatch = compileRegexes(raw.must_not_match, 'must_not_match');

  // Each json_path entry must set exactly one of equals/contains. `equals` may legitimately be any
  // JSON value including `null`, so presence is `!== undefined` (an explicit null counts).
  const jsonPath = (raw.json_path ?? []).map((entry) => {
    const hasEquals = entry.equals !== undefined;
    const hasContains = entry.contains !== undefined;
    if (hasEquals === hasContains) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} json_path entry for "${entry.path}" must set ` +
          'exactly one of "equals" or "contains".'
      );
    }
    return hasContains
      ? { path: entry.path, contains: entry.contains }
      : { path: entry.path, equals: entry.equals };
  });

  // BATCH-21 tool-RESULT assertions. `must_error` needs no per-entry validation (plain name
  // patterns, same as must_call). A tool_result_json_path entry may set AT MOST one of
  // equals/contains — unlike json_path's exactly-one, NEITHER is valid here and means a pure
  // path-existence check (the key is normalized OUT so graders can discriminate on key presence;
  // an explicit `equals: null` keeps its key and asserts the value is null).
  const mustError = raw.must_error ?? [];
  const toolResultJsonPath = (raw.tool_result_json_path ?? []).map((entry) => {
    const hasEquals = entry.equals !== undefined;
    const hasContains = entry.contains !== undefined;
    if (hasEquals && hasContains) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} tool_result_json_path entry for ` +
          `"${entry.path}" must set at most one of "equals" or "contains" (neither = existence check).`
      );
    }
    if (hasContains) return { tool: entry.tool, path: entry.path, contains: entry.contains };
    if (hasEquals) return { tool: entry.tool, path: entry.path, equals: entry.equals };
    return { tool: entry.tool, path: entry.path };
  });

  // BATCH-52 tool-call ARGUMENT assertions — the tool_result_json_path entry rules, plus `matches`
  // (compiled here, like must_match), `present` and `all_calls`. Each flag is kept on the entry
  // only when it departs from its default.
  const toolCallJsonPath = (raw.tool_call_json_path ?? []).map((entry): ToolCallJsonPathCheck => {
    const entryLabel = `${where} tool_call_json_path entry for "${entry.path}"`;
    const operators = [entry.equals, entry.contains, entry.matches].filter(
      (operator) => operator !== undefined
    );
    if (operators.length > 1) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${entryLabel} must set at most one of "equals", ` +
          '"contains" or "matches" (none = existence check).'
      );
    }
    if (entry.present === false && operators.length > 0) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${entryLabel} sets present: false, which cannot be ` +
          'combined with "equals", "contains" or "matches".'
      );
    }
    const check: ToolCallJsonPathCheck = { tool: entry.tool, path: entry.path };
    if (entry.contains !== undefined) check.contains = entry.contains;
    if (entry.equals !== undefined) check.equals = entry.equals;
    if (entry.matches !== undefined) {
      try {
        check.matches = new RegExp(entry.matches);
      } catch (error) {
        throw new Error(
          `Invalid eval suite${ctx.suffix}: ${entryLabel} has an invalid matches pattern ` +
            `${JSON.stringify(entry.matches)}: ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
    }
    // BATCH-64 — `none: true` already says "no call satisfies this", so a second quantifier or
    // negation on the same entry would give it a meaning nobody chose: with `all_calls` it asks
    // for every call and no call at once, and with `present: false` it becomes "no call lacks the
    // path", a double negative that `all_calls` says plainly. Refuse both rather than guess.
    if (entry.none === true && entry.all_calls === true) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${entryLabel} sets none: true, which cannot be ` +
          'combined with all_calls (none already covers every call).'
      );
    }
    if (entry.none === true && entry.present === false) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${entryLabel} sets none: true, which cannot be ` +
          'combined with present: false. To require the path in every call, use all_calls: true ' +
          'without none; to forbid it, use none: true without present.'
      );
    }
    if (entry.present === false) check.present = false;
    if (entry.all_calls === true) check.allCalls = true;
    if (entry.none === true) check.none = true;
    return check;
  });

  // BATCH-54 call-ORDER assertion. The schema already holds `calls` non-empty with non-blank
  // patterns; `strict` is defaulted here so the grader never sees it absent.
  const toolTrajectory: ToolTrajectoryCheck | undefined =
    raw.tool_trajectory === undefined
      ? undefined
      : { calls: [...raw.tool_trajectory.calls], strict: raw.tool_trajectory.strict === true };

  // BATCH-25 classification assertions. Validated against the suite's declared enums HERE (not
  // later) so a typo'd label is a suite error rather than a case that can never pass.
  const expectLabel = raw.expect_label?.trim() || undefined;
  const expectAction = raw.expect_action?.trim() || undefined;
  if (expectLabel !== undefined) {
    if (!ctx.classification) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} uses \`expect_label\` but the suite declares no ` +
          '`classification:` block — add one naming the label enum (e.g. `classification: { ' +
          'labels: [safe, destructive] }`), which is also what gives the confusion matrix its axes.'
      );
    }
    if (!ctx.classification.labels.includes(expectLabel)) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} expects label "${expectLabel}", which is not in ` +
          `the suite's \`classification.labels\` (${ctx.classification.labels.join(', ')}).`
      );
    }
  }
  if (expectAction !== undefined) {
    if (!ctx.classification) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} uses \`expect_action\` but the suite declares ` +
          'no `classification:` block — add one declaring `actions:` and `action_from:`.'
      );
    }
    if (ctx.classification.actions.length === 0) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} uses \`expect_action\` but the suite's ` +
          '`classification:` block declares no `actions:` enum — an action assertion with no ' +
          'action dimension could never be graded, and an ungradeable assertion that silently ' +
          'passes is the worst outcome for an eval tool.'
      );
    }
    if (!ctx.classification.actions.includes(expectAction)) {
      throw new Error(
        `Invalid eval suite${ctx.suffix}: ${where} expects action "${expectAction}", which is not ` +
          `in the suite's \`classification.actions\` (${ctx.classification.actions.join(', ')}).`
      );
    }
  }

  // BATCH-45 — validated beside the two above, and for the same reason: an assertion the suite
  // could not grade is a parse error, never a case that quietly asserts nothing.
  const expectRated = parseExpectRated(raw.expect_rated, ctx);

  const hasChecks =
    mustContain.length > 0 ||
    mustNotContain.length > 0 ||
    shouldContainAny.length > 0 ||
    mustCall.length > 0 ||
    mustNotCall.length > 0 ||
    mustMatch.length > 0 ||
    mustNotMatch.length > 0 ||
    jsonPath.length > 0 ||
    mustError.length > 0 ||
    toolResultJsonPath.length > 0 ||
    toolCallJsonPath.length > 0 ||
    toolTrajectory !== undefined ||
    // BATCH-25 — a classification case whose ONLY assertion is `expect_label`/`expect_action` is the
    // primary shape of a classifier suite; without these two clauses it would be rejected here as
    // "no checks and no judge rubric".
    expectLabel !== undefined ||
    expectAction !== undefined ||
    // BATCH-45 — "a model ruled here" is a complete assertion on its own, and the `sd-*` family of
    // the approvals corpus is why: nobody has measured what raters say about the shutdown family,
    // so those cases may not pin a verdict, and this is the only thing left that a run where
    // nothing answered cannot satisfy.
    expectRated !== undefined;
  const judgeRubric = raw.judge?.trim();
  const hasJudge = !!judgeRubric;

  // BATCH-59 — a case whose only assertions are about its workspace is graded, by those: the
  // `command` runner checks them and the eval runner adds their failures to the cell's reasons. So
  // its flat block may be empty. Only the flat block: an `expect:` block that asserts nothing is
  // still an error, because the workspace checks would not make THAT block mean anything.
  const gradedByWorkspace = ctx.blockIndex === undefined && ctx.caseHasWorkspaceChecks === true;
  if (!hasChecks && !hasJudge && !gradedByWorkspace) {
    throw new Error(
      `Invalid eval suite${ctx.suffix}: ${where} has no checks and no judge rubric — it must ` +
        'declare at least one of must_contain / must_not_contain / should_contain_any / must_call ' +
        '/ must_not_call / must_match / must_not_match / json_path / must_error / ' +
        'tool_result_json_path / tool_call_json_path / tool_trajectory / expect_label / ' +
        'expect_action / ' +
        'expect_rated / forced_by, or a ' +
        'judge rubric (or, on a "command" case with a workspace, file_contains / must_not_exist / ' +
        'after).'
    );
  }

  return {
    identities,
    mustContain,
    mustNotContain,
    shouldContainAny,
    mustCall,
    mustNotCall,
    mustMatch,
    mustNotMatch,
    jsonPath,
    mustError,
    toolResultJsonPath,
    toolCallJsonPath,
    ...(toolTrajectory !== undefined ? { toolTrajectory } : {}),
    expectLabel,
    expectAction,
    expectRated,
    judgeRubric: hasJudge ? judgeRubric : undefined,
    forcedBy,
  };
}
