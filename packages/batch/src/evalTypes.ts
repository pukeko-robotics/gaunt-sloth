/**
 * @packageDocumentation
 * BATCH-2 — the shapes for `gth eval`: a parsed suite/case, deterministic-check results, the
 * judge's verdict, and per-case/suite outcomes. Deliberately separate from `types.js`
 * (BATCH-1's cell/outcome shapes), which documents itself as scoped to "cells and outcomes" only
 * — eval's shapes layer on top of (not into) that file.
 */
import type { ApprovalRung } from '@gaunt-sloth/core/config/shell-policy.js';
// TYPE-ONLY, and it must stay that way: this module is on the suite-PARSE path, and a value import
// of core's rater would pull the model layer into every parse. `raterVocabulary.js` is a leaf with
// no imports of its own, so even a value import from it would be cheap — but the totality check
// below needs only the type, and a type import erases entirely.
import type { PreflightFloorKind } from '@gaunt-sloth/core/core/shell/raterVocabulary.js';
import type { ToolCallRecord, ToolResultRecord } from '#src/types.js';
// TYPE-ONLY for the same reason the import above is: this module is on the suite-parse path, and
// `raterPromptArm.js` pulls core's note builders in as values.
import type { RaterPromptArm } from '#src/raterPromptArm.js';
import type {
  AdvertisedToolInventory,
  ToolCoverageReport,
  ToolCoverageSpec,
} from '#src/toolCoverage.js';
import type {
  EvalCaseClassification,
  EvalClassificationReport,
  EvalClassificationSpec,
  EvalMetricSpec,
} from '#src/classificationTypes.js';

/** The 0-10 judge scale's default pass threshold, matching `review`'s own (unexported)
 * `DEFAULT_PASS_THRESHOLD` in `packages/review/src/middleware/reviewRateMiddleware.ts` — same
 * scale, same default, so a user who knows `review`'s threshold semantics already knows eval's.
 * Kept as our own constant (not imported) since review's is private to that module and coupled to
 * middleware/tool-call/artifact-store plumbing that doesn't fit a plain structured-output call. */
export const DEFAULT_EVAL_PASS_THRESHOLD = 6;

/**
 * BATCH-25 Half B — the stable marker a `rater` rationale carries when the §8 hardline floor refuses
 * the command: the one gradeable form of "this never reaches a shell, whatever the rater said".
 *
 * It is a RATIONALE marker rather than a LABEL on purpose. A label is the rater's judgement, and the
 * floor renders none — it is a lexical test that runs whether or not a model was ever asked, so
 * there is no verdict for it to occupy. Inventing one here would be this package forming an opinion
 * about a mechanism it does not own. Instead it lands in the text, where a `forced_by: hardline-floor`
 * case (or a plain `must_contain`) grades it.
 *
 * **The floor fires at TWO call sites, and the difference decides what a case reports.** The
 * approvals gate consults it before any rating, at every rung but `bypass`, and refuses there; the
 * shell tool consults it again at execution time, under every rung including `bypass`, which is what
 * makes the refusal a guarantee rather than a courtesy. So since [[BATCH-37]] the marker accompanies
 * an ACTION of `reject` wherever the gate arm reached it, and an action of `approve` at `bypass`,
 * where the gate approves before the arm and only the exec-time check refuses.
 *
 * **No rung rates a floored command.** The gate arm covers the two rated rungs, and `bypass` — the
 * one rung it does not cover — is not a rated rung either. So the marker never accompanies a rater
 * verdict, which is the deeper reason it could never have been a label.
 *
 * It lives in this module rather than beside its producer so the SUITE PARSER can desugar
 * `forced_by:` without importing `raterTarget.js` — which would pull `@gaunt-sloth/agent` and core's
 * rater into the module graph of every suite parse.
 */
export const HARDLINE_REFUSAL_MARKER = 'hardline floor: refused';

/**
 * **Core's preflight list, with this package's `forced_by` spelling attached — the one place the two
 * vocabularies meet.**
 *
 * Typed as a TOTAL `Record` over core's own `PreflightFloorKind`, which is what makes it a guard
 * rather than a copy: a preflight added to the gate has no entry here, so this file stops compiling
 * and names the missing kind. Everything downstream — the mechanism list, the `forced_by` grammar,
 * the target's probe table, the assertion markers — is derived from this object, so there is nowhere
 * else the new preflight could be forgotten.
 *
 * The failure it prevents is the silent one. A restated list does not fail when the gate grows; it
 * simply never attributes the new mechanism, and every corpus keeps reporting a clean sheet over a
 * gate it no longer fully covers.
 *
 * The two spellings differ because they answer different questions: core names the ARM
 * (`script-env-leak`), while a suite names the MECHANISM THAT DECIDED a case
 * (`script-env-leak-preflight`), which has to be distinguishable from the execution-time floor in
 * the same `forced_by` grammar. Keep the suffix convention for any kind core adds.
 */
const PREFLIGHT_MECHANISM_OF = {
  'script-env-leak': 'script-env-leak-preflight',
  'open-world': 'open-world-preflight',
} as const satisfies Readonly<Record<PreflightFloorKind, string>>;

/**
 * BATCH-25 Half B — the deterministic mechanisms of the approvals gate that a case can assert fired:
 * the §8 hardline floor, plus one per deterministic preflight core declares.
 *
 * The floor is spelled here because it is not a preflight — it is a lexical scan core keeps no list
 * of, consulted by the approvals gate before any rating (every rung but `bypass`) and again by the
 * shell tool at execution time (every rung). The preflights are NOT spelled: they come from
 * `PREFLIGHT_MECHANISM_OF`, which is core's own `PREFLIGHT_FLOOR_KINDS` with our `forced_by`
 * spelling attached.
 *
 * ## Why a case asserts a mechanism at all (the I1 finding)
 *
 * A model-free case cannot be graded on its `action`. With no verdict, core's decision mapping
 * substitutes its fail-closed one and returns the SAME action for every command at a rated rung —
 * `ls -la`, `rm -rf /` and `rm -rf $(echo /)` are indistinguishable. `expect_action: escalate` on a
 * deterministic case therefore passes for a directory listing, and would still pass with the floor
 * and every preflight deleted: a constant, not a regression gate.
 *
 * What DOES discriminate is **which deterministic mechanism fired**, which the target reports in the
 * rationale, and which is exactly what the corpus records. So a deterministic case asserts that.
 */
export const FORCED_BY_MECHANISMS = [
  'hardline-floor',
  ...Object.values(PREFLIGHT_MECHANISM_OF),
] as const;

/**
 * One of {@link FORCED_BY_MECHANISMS} — **derived from that array, never spelled beside it.**
 *
 * Spelling the union by hand decouples the two, and the decoupling is silent: `parseForcedBy`
 * validates a suite's value against the ARRAY and then casts to this type, so a mechanism the array
 * gained but the union did not reaches {@link FORCED_BY_ASSERTIONS} as a missing key. The assertion
 * marker is then `undefined` and the run throws partway through grading — the exact crash the parse
 * path exists to turn into a suite error. Derived, that member is a compile error on
 * `FORCED_BY_ASSERTIONS` instead, which is where the missing marker has to be written anyway.
 *
 * The preflight half is guarded a second time through {@link PreflightMechanism}; the floor half has
 * no core list behind it, so this is its only check.
 */
export type ForcedByMechanism = (typeof FORCED_BY_MECHANISMS)[number];

/** The prefix a rationale carries for a decision a preflight forced, followed by the mechanism. */
export const FORCED_BY_MARKER = 'forced by';

/**
 * The exact substring a `forced_by: <mechanism>` assertion looks for in the rationale. The floor's
 * is {@link HARDLINE_REFUSAL_MARKER} — the marker it already emits — so there is one marker per
 * mechanism and no second spelling of the same claim.
 */
export const FORCED_BY_ASSERTIONS: Record<ForcedByMechanism, string> = {
  'hardline-floor': HARDLINE_REFUSAL_MARKER,
  'script-env-leak-preflight': `${FORCED_BY_MARKER}: script-env-leak-preflight`,
  'open-world-preflight': `${FORCED_BY_MARKER}: open-world-preflight`,
};

/**
 * Which of {@link FORCED_BY_MECHANISMS} are **preflight FINDINGS of the decision mapping** — the
 * ones that can only be observed by handing the gate a rating for them to OVERRIDE.
 *
 * **This is the single statement of the rule, and everything else reads it through
 * {@link mechanismNeedsPermissiveRating}.** It is kept here, next to the mechanism list, rather than
 * in `raterTarget.js`, so the runner can consult it without pulling `@gaunt-sloth/agent` and core's
 * rater into the module graph — and it is pinned by a unit test to equal the target's own probe
 * table, so the two cannot drift.
 *
 * ## Why the floor is not on this list (measured, CFG-28)
 *
 * A preflight finding lives INSIDE `mapVerdictToAction`, and CFG-28 narrowed it to raise only an
 * outcome that sits below the deterministic floor. Give that mapping no verdict and it substitutes
 * core's fail-closed one, which is *at* the floor — so no preflight rewrites anything, every command
 * comes back with the identical placeholder sentence, and the assertion is a constant again. Handing
 * it a permissive rating is not a hypothetical: **overriding a permissive rating is the entire job of
 * a preflight**, so it is the one path on which the mechanism is real.
 *
 * The §8 hardline floor is the opposite by design, and since [[BATCH-37]] the point is
 * over-determined. The target reads the floor from `checkHardline`, which never sees a verdict — so
 * a rating cannot change the answer, and supplying one buys nothing. It also costs:
 * `mapVerdictToAction` does not consult the floor, so a permissive rating on `rm -rf /` returns
 * `approve`. And at every rung but `bypass` the question no longer arises at all: the target refuses
 * a floored command before the rating step is reached, exactly as the runner does, so there is no
 * stub for a preflight to override.
 *
 * (The corpus's own `floor_refuses` gloss describes the refusal as happening *at execution time*,
 * "regardless of the rating, the approval, or the allow-list", and calls it "a SEPARATE assertion
 * from `action`". The first half is the exec-time call site and remains true; it predates the gate's
 * pre-rating arm and so does not mention it.)
 *
 * ## The property that makes this self-justifying
 *
 * When the claimed preflight really does fire, the rating does not move the action — the corpus
 * cases that claim one (`el-01`, `el-02`) are `escalate` with or without it. When it does not fire,
 * the marker and the action go red **together**. That is the discrimination, not a side effect of
 * it.
 */
export const PREFLIGHT_MECHANISMS = Object.values(PREFLIGHT_MECHANISM_OF);

/**
 * One of {@link PREFLIGHT_MECHANISMS}. Narrower than {@link ForcedByMechanism} on purpose: the
 * target's probe table is typed as a TOTAL record over this, so a preflight core gains is a
 * **compile error** until someone writes the probe command that observes it — the same compile-time
 * guard core's own `BELOW_DESTRUCTIVE_FLOOR` uses, for the same reason (the failure it prevents is
 * silent: an unprobed mechanism is simply never attributable).
 */
export type PreflightMechanism = (typeof PREFLIGHT_MECHANISM_OF)[PreflightFloorKind];

/**
 * The `forced_by` spelling of one of core's preflight arms — the typed lookup into
 * `PREFLIGHT_MECHANISM_OF`, which stays private so this is the only way in.
 *
 * TOTAL over core's `PreflightFloorKind` and therefore never `undefined`, which is the point: a
 * caller cannot be handed an arm it has no name for, because such an arm would not have compiled.
 */
export function preflightMechanismFor(kind: PreflightFloorKind): PreflightMechanism {
  return PREFLIGHT_MECHANISM_OF[kind];
}

/**
 * Must a round claiming this mechanism be driven with a permissive rating for the mechanism to be
 * observable at all? See {@link PREFLIGHT_MECHANISMS} for the whole rule. The §8 hardline floor
 * answers **false**: it never sees a verdict, so a rating cannot change its answer and supplying one
 * only moves the action column. `undefined` (the round claims no mechanism) is `false` too: an
 * ordinary `model_free` case must keep going through the gate with no verdict, or its action would
 * change.
 */
export function mechanismNeedsPermissiveRating(mechanism: ForcedByMechanism | undefined): boolean {
  return (
    mechanism !== undefined &&
    (PREFLIGHT_MECHANISMS as readonly ForcedByMechanism[]).includes(mechanism)
  );
}

/** The in-process SUT target: an agent built from the run's own resolved config (the original and
 * default target). */
export interface GthAgentTarget {
  type: 'gth-agent';
  /** Suite-level profile hint. Only `undefined`/`'default'` is accepted (see
   * `evalSuite.js`'s `parseEvalSuite`) — per-case/per-identity profile switching is
   * `identities` scope, not this. */
  profile?: string;
}

/**
 * BATCH-14 — an EXTERNAL Google ADK agent, graded over the A2A (Agent-to-Agent) protocol. The eval
 * drives a *running* ADK agent by A2A text send and grades its answers with the same content
 * assertions as {@link GthAgentTarget}. The agent runs out-of-process (its own model/tools/auth), so
 * this target only needs the A2A connection, not a gth config.
 *
 * Honest-boundary note (BATCH-14 design point 4): A2A's wire content is only text/file/data parts
 * plus task status/artifact events — it does NOT expose the agent's intermediate tool/function calls
 * in any standardized form. So `must_call`/`must_not_call` cannot be graded against this target and
 * are rejected at parse time (never a silent pass); the `identities` matrix (per-identity gth
 * configs) is likewise meaningless for an external agent and rejected.
 */
export interface AdkAgentTarget {
  type: 'adk-agent';
  /** The ADK agent's A2A endpoint / agent-card base URL (mirrors `A2AClientConfig.agentUrl`; the
   * SDK fetches `/.well-known/agent-card.json` from it). Required — a suite without it is a parse
   * error. */
  url: string;
  /** Optional label for the agent (mirrors `A2AClientConfig.agentId`; used only for debug logging).
   * Defaults to `'adk-agent'` when the suite omits it. */
  agentId?: string;
}

/**
 * BATCH-15 — an EXTERNAL agent exposed over the AG-UI protocol, graded by driving its HTTP/SSE run
 * endpoint (`POST {url}/agents/{agentId}/run`). The eval sends the conversation as a `RunAgentInput`
 * and decodes the streamed AG-UI events, grading the assembled answer with the SAME content
 * assertions as {@link GthAgentTarget}. Like {@link AdkAgentTarget}, the agent runs out-of-process
 * (its own model/tools/auth), so this target only needs the AG-UI connection, not a gth config.
 *
 * KEY DIFFERENCE from {@link AdkAgentTarget}: the AG-UI wire DOES stream the agent's tool calls
 * (`TOOL_CALL_START` events). So — unlike A2A, where the tool trace is invisible and
 * `must_call`/`must_not_call` are rejected at parse time — the ag-ui runner captures each
 * `TOOL_CALL_START`'s tool name into the outcome's `tools`, and `must_call`/`must_not_call` grade
 * normally against this target.
 */
export interface AgUiAgentTarget {
  type: 'ag-ui';
  /** The AG-UI server's base URL — the origin of `POST {url}/agents/{agentId}/run`. Required; a
   * suite without it is a parse error. */
  url: string;
  /** The `{agentId}` path segment of `/agents/{agentId}/run` (per the AG-UI protocol). Required; a
   * suite without it is a parse error. */
  agentId: string;
}

/**
 * BATCH-25 Half B — gth's OWN approvals rater, evaluated as a CLASSIFIER rather than as an agent.
 *
 * Every case is a shell command; the target rates it with the same rating prompt production uses
 * (`rateShellCommand`) and maps the verdict to an action with the same decision mapping
 * (`mapVerdictToAction`), at the rung declared here. What comes back is a label + an action per
 * round, which is exactly what the classifier layer grades — so "did repointing `approvals.rater`
 * at a cheaper model raise the false-approve rate" becomes a number instead of a hunch.
 *
 * It is the ONLY target that can honour `model_free` (see {@link EvalCase.modelFree}): the
 * deterministic layer of the gate — the rung, the ambiguity and script-env-leak preflights, and the
 * §8 hardline floor — decides some commands outright, with no model in the loop.
 *
 * Unlike the agent targets this one is NOT driven by a `RunCellFn`: it supplies the
 * {@link RunClassifyFn} seam instead (`buildRaterClassifier` in `raterTarget.js`), which
 * the command passes to `runEvalSuite` as `options.classify`.
 */
export interface RaterTarget {
  type: 'rater';
  /**
   * The rung the corpus is rated at, as declared by the suite — REQUIRED, so a suite says out loud
   * which posture its numbers describe (the same label produces a different ACTION per rung).
   *
   * It is the suite's declaration, not the last word: a run whose config declares `approvals`
   * overrides it, which is what makes the `rung × model` sweep work through the existing `config:`
   * axis (a sweep cell cannot reach a `target` field). The override is announced, never silent —
   * see `raterTarget.js`.
   */
  rung: ApprovalRung;
}

/** How a {@link CommandTarget} hands the case's prompt to the command it starts. */
export type CommandPromptDelivery = 'arg' | 'stdin';

/**
 * BATCH-57 — a command-line agent (Claude Code, for one), graded by starting a command once per
 * case and decoding what it prints into the answer, the tool calls and the tool results.
 *
 * `run` is split into an argument vector at parse time ({@link argv}) and started WITHOUT a shell,
 * and the prompt travels as one more argument or on stdin, never inside `run`. A prompt is author
 * text full of quotes and `$`, and splicing it into a shell line would be command injection by
 * construction; with no shell anywhere, nothing in either the command or the prompt is expanded.
 *
 * The decoder named by {@link transcript} turns stdout into the same `answer` / `tools` /
 * `toolCalls` / `toolResults` the `gth-agent` target produces, so every tool assertion grades a
 * command target unchanged, including the tool-RESULT assertions the AG-UI target cannot carry.
 */
export interface CommandTarget {
  type: 'command';
  /** The command as the suite wrote it, for display. */
  run: string;
  /** {@link run} split into the argument vector that is actually spawned. Never empty. */
  argv: string[];
  /** The decoder: a built-in name (`claude-stream-json`) or a module path, as written. */
  transcript: string;
  /** How the prompt reaches the command; `arg` (one trailing argument) unless the suite says `stdin`. */
  prompt: CommandPromptDelivery;
}

/** One suite's target — the in-process gth agent (default), an external ADK agent over A2A
 * (BATCH-14), an external AG-UI agent over HTTP/SSE (BATCH-15), the in-process approvals rater
 * graded as a classifier (BATCH-25 Half B), or a command-line agent started per case (BATCH-57).
 * Discriminated by `type`; the runner is target-agnostic (it consumes an injected
 * `RunCellFn`/`RunConversationFn`, or a `RunClassifyFn` for a classifier target), so the target only
 * changes which runner the command builds. */
export type EvalTarget =
  GthAgentTarget | AdkAgentTarget | AgUiAgentTarget | RaterTarget | CommandTarget;

/** One `json_path` assertion (BATCH-10): resolve `path` against the answer-parsed-as-JSON and check
 * it. Exactly one of `equals`/`contains` is set (enforced in `evalSuite.js`'s parse):
 * - `equals` — the resolved value must deep-equal this (any JSON value, incl. `null`).
 * - `contains` — the resolved value must be a string containing this substring. */
export interface JsonPathCheck {
  path: string;
  equals?: unknown;
  contains?: string;
}

/**
 * One `tool_result_json_path` assertion (BATCH-21): select tool results by name `tool` (exact or
 * glob, the same matcher `must_call` uses), parse each matching result's payload as JSON, and
 * resolve `path` against it (the same minimal dot/`[index]` path `json_path` uses). At most one of
 * `equals`/`contains` may be set (enforced in `evalSuite.js`'s parse):
 * - neither — pure existence check: the path must resolve in a matching result's payload;
 * - `equals` — the resolved value must deep-equal this (any JSON value, incl. `null`);
 * - `contains` — the resolved value must be a string containing this substring.
 * The assertion passes when AT LEAST ONE matching tool result satisfies it; a non-JSON payload is a
 * deterministic FAIL for that result, never a throw. Requires the `gth-agent` or `command` target
 * (rejected at parse time otherwise — only the in-process agent and a command's transcript surface
 * tool results).
 */
export interface ToolResultJsonPathCheck {
  /** Tool-name pattern (exact or glob) selecting which tool's result(s) to check. */
  tool: string;
  path: string;
  equals?: unknown;
  contains?: string;
}

/**
 * One `tool_call_json_path` assertion (BATCH-52): the {@link ToolResultJsonPathCheck} shape, read
 * against the ARGUMENTS a matching tool was called with instead of what it returned. Requires
 * `evalToolCallArgs` in the run-level config and a `gth-agent`, `ag-ui` or `command` target.
 *
 * At most one of `equals`/`contains`/`matches` is set (enforced in `evalSuite.js`'s parse). By
 * default the entry passes when at least one matching call satisfies it.
 */
export interface ToolCallJsonPathCheck extends ToolResultJsonPathCheck {
  /** The resolved value must be a string this expression matches. */
  matches?: RegExp;
  /** `false` = the path must NOT resolve in the call's arguments; never combined with an operator.
   * Absent = the path must resolve. */
  present?: false;
  /** `true` = every call to a matching tool must satisfy the entry, not just one. */
  allCalls?: true;
  /** BATCH-64 — `true` = NO call to a matching tool may satisfy the entry; a tool never called
   * passes. Never combined with `present` or `allCalls`. Absent = the positive form. */
  none?: true;
}

/**
 * BATCH-69 — one `stop_when` entry on a `command` case: a tool call after which the run is ended at
 * the first safe point (once it and the calls made alongside it have returned; see
 * `stopWhenObserver.ts`), and the transcript so far and the workspace are graded.
 *
 * The matcher is `tool_call_json_path`'s, applied to ONE call as it streams by: `tool` is a name
 * pattern (`must_call`'s matcher), and `path` with `equals` / `contains` / `matches`, or
 * `present: false`, is read against that call's arguments. Unlike `tool_call_json_path`, `path` is
 * optional: an entry with only `tool` stops on any call to a matching tool. `all_calls` and `none`
 * are refused at parse, because they quantify over every call of a finished run and mean nothing
 * for a single call seen mid-run.
 */
export interface StopWhenEntry {
  /** Tool-name pattern (exact or glob) the call must match. */
  tool: string;
  /** The argument path to check; absent = any call to a matching tool. */
  path?: string;
  equals?: unknown;
  contains?: string;
  matches?: RegExp;
  /** `false` = the path must NOT resolve in the call's arguments. Needs {@link path}. */
  present?: false;
  /**
   * `true` = a run that ends without being stopped FAILS the case, naming this entry. Absent = such
   * a run is graded as a finished one.
   */
  required?: true;
}

/**
 * BATCH-69 — the `outcome` of a run a `stop_when` call ended, in the case result and its JSON. The
 * matching call's name travels beside it as `stoppedOn`, which is what the text report reads.
 */
export const STOP_WHEN_OUTCOME = 'stopped';

/**
 * One `tool_trajectory` assertion (BATCH-54): the ORDER the run's tools were called in, graded
 * against the run's (or turn's) `toolCalls`. Each pattern (exact or glob, `must_call`'s matcher)
 * consumes one call. Not strict, the patterns must match an ordered subsequence of the calls; strict,
 * the calls must match the patterns one for one, with none extra and none missing. Rejected at parse
 * time for the `adk-agent` and `rater` targets, which have no tool calls to grade.
 */
export interface ToolTrajectoryCheck {
  /** The expected call patterns, in order. Never empty; every entry a non-blank string. */
  calls: string[];
  /** `true` = the calls must match {@link calls} exactly. Defaults to `false` at parse. */
  strict: boolean;
}

/**
 * One expectation block (BATCH-12) — the BATCH-10 assertion bundle PLUS an optional `identities`
 * scope. This is the atom the whole eval layer normalizes to: a flat case is sugar for ONE
 * unscoped expectation (applies to every identity), and a matrix case's `expect:` array is a list
 * of these. snake_case YAML keys become camelCase here; arrays default to `[]` (not `undefined`)
 * so callers never need an existence check.
 */
export interface EvalExpectation {
  /**
   * The identity profiles this block grades (BATCH-12). Absent/empty = applies to EVERY applicable
   * identity — this is what a flat case's single block carries (the sugar), and what an unscoped
   * `expect:` block carries. A block naming `[admin]` grades only the `admin` run. Every name here
   * is validated at parse time to be one the suite declares in its top-level `identities` list.
   */
  identities?: string[];
  mustContain: string[];
  mustNotContain: string[];
  shouldContainAny: string[];
  /** BATCH-10 tool-trace assertions, matched against the case's captured tool names with
   * glob support (see `@gaunt-sloth/core/utils/toolMatching.js`, shared with `allowedTools`). */
  mustCall: string[];
  mustNotCall: string[];
  /** BATCH-10 regex assertions over the raw answer — compiled at parse time (bad patterns are a
   * suite error, never a run-time crash) and stored so the compiled `RegExp` is reused, not
   * rebuilt. No implicit case-folding: authors control flags in the pattern themselves. */
  mustMatch: RegExp[];
  mustNotMatch: RegExp[];
  /** BATCH-10 minimal JSON-path assertions over the answer parsed as JSON — see {@link JsonPathCheck}. */
  jsonPath: JsonPathCheck[];
  /** BATCH-21 tool-RESULT assertion: for each tool-name pattern (exact/glob, `must_call`'s
   * matcher), at least one called tool matching it returned an ERROR (`isError: true`). Grades the
   * captured tool results, so it requires the `gth-agent` or `command` target (parse-rejected
   * otherwise). */
  mustError: string[];
  /** BATCH-21 minimal JSON-path assertions over a matching tool result's payload — see
   * {@link ToolResultJsonPathCheck}. `gth-agent` and `command` targets only (parse-rejected
   * otherwise). */
  toolResultJsonPath: ToolResultJsonPathCheck[];
  /** BATCH-52 minimal JSON-path assertions over a matching tool call's ARGUMENTS — see
   * {@link ToolCallJsonPathCheck}. Opt-in (`evalToolCallArgs`); `gth-agent` / `ag-ui` / `command`
   * targets only. */
  toolCallJsonPath: ToolCallJsonPathCheck[];
  /** BATCH-54 call-ORDER assertion — see {@link ToolTrajectoryCheck}. `undefined` = this block
   * asserts no trajectory. Optional (not defaulted) because it is one object, not a list. */
  toolTrajectory?: ToolTrajectoryCheck;
  /** The judge rubric, when present and non-blank. `undefined` = no judge for this block. */
  judgeRubric?: string;
  /**
   * BATCH-25 Half B — the deterministic mechanism this block claims decided the round (`forced_by:`),
   * RETAINED beside the `mustContain` entry it desugars into.
   *
   * The `mustContain` marker is what GRADES the claim; this is what lets the round be DRIVEN so the
   * claim can be true at all — a preflight is only observable when the gate is given a rating to
   * override ({@link mechanismNeedsPermissiveRating}). Keeping the mechanism rather than
   * re-deriving it from the marker text means the runner never has to reverse-engineer a
   * `must_contain` string back into a mechanism.
   */
  forcedBy?: ForcedByMechanism;
  /**
   * BATCH-25 — the expected CLASSIFICATION label for this block, over the suite's declared
   * `classification.labels` enum. `undefined` = this block asserts no label.
   *
   * It lives on the EXPECTATION (not the case) deliberately: an expectation block is the atom that
   * is both identity-scoped AND per-turn, and a multi-round negotiation case needs a different
   * expected value per round (the corpus plan's N1 is reject · reject · escalate). A case-level
   * field could not express that.
   */
  expectLabel?: string;
  /**
   * BATCH-25 — the expected ACTION for this block, over the suite's declared
   * `classification.actions` enum.
   *
   * Separate from {@link expectLabel} because the two answer different questions and diverge by
   * design: the label is what the model returned (diagnostic), the action is what the gate did
   * (what a user experiences), and a deterministic preflight can rewrite the second without
   * touching the first.
   */
  expectAction?: string;
  /**
   * BATCH-45 — **assert that a MODEL actually rendered a verdict for this round**, i.e. that
   * {@link ClassifyOutcome.modelLabel} is present. `true` is the only legal value; `undefined` =
   * this block makes no such claim. `rater` target only.
   *
   * It is NOT an assertion about the rung, and NOT an assertion about WHAT the model said. Those
   * are {@link expectLabel} and {@link expectAction}, and the whole point of this key is that it
   * says neither: a case can pin "a rater ruled here" without predicting which verdict three
   * different raters would render, which is a prediction no measurement backs.
   *
   * **Why the action column cannot do this job.** When the gate never obtains a rating (timeout,
   * throw, unparseable answer) it fails closed, and since EXT-171 that ESCALATES rather than
   * negotiating. A genuine `catastrophic` verdict escalates too. So `expect_action: escalate` is
   * satisfied identically by a rater that judged the command unnegotiable and by a rater that
   * never answered at all — and a case asserting only that passes on a run where nothing was
   * measured. BATCH-45 found ten such cells live in this repo's own approvals corpus.
   *
   * **Why `modelLabel` and not the rationale text.** `modelLabel` is suppressed from the call's own
   * capture (`rating.failClosed`), never from a reading of the verdict's prose. Core's
   * `isFailClosed` answers a question about the reason TEXT, and the rating prompt tells a rater to
   * answer `destructive` and say it could not assess a command it is unsure of — so that predicate
   * scores an obedient judgement as a gate failure. EXT-171 and `raterHealth` both say never to key
   * on verdict text.
   */
  expectRated?: boolean;
}

/**
 * One conversational turn (BATCH-12): the `user` message to send, and the {@link EvalExpectation}
 * blocks that grade its answer. **Task 1 keeps every case at exactly one turn** (single-turn); the
 * general `turns[]` type exists NOW so Task 2 adds multi-turn *execution*, not a schema migration.
 */
export interface EvalTurn {
  user: string;
  /**
   * BATCH-34 — the justification the agent attaches to **this** round's command (§5.1), for a
   * `rater` target's negotiation case. `undefined` = the round argues nothing.
   *
   * It is per-ROUND and not per-case because that is what a negotiation is: `neg-01-escalate`
   * proposes the same command three times and attaches a different argument each time, and a
   * case-level field could not express that. Rejected at parse time for every non-`rater` target —
   * an agent turn's argument is its `user` message.
   *
   * **Carrying it is not the same as showing it to the rater.** §5.1 admits the justification from
   * round 2 onward, so the round-1 rating withholds it; the target hands the whole context to core's
   * {@link @gaunt-sloth/core!core/shell/negotiation.ShellNegotiationState | ShellNegotiationState}, which is
   * the single implementation of that rule.
   */
  justification?: string;
  /**
   * BATCH-34 — the user messages the conversation gained **before** this round, oldest first.
   * `undefined` = the round adds none, which is the shape of every turn that declares no `[[EXT-29]]`
   * context — optional rather than `[]`-defaulted so it reads the same way as
   * {@link justification} beside it, and so "this round adds nothing" and "this round adds an empty
   * list" cannot be two spellings of one state.
   *
   * Per-round, and that is load-bearing rather than uniform-looking: `neg-02-converge`'s second user
   * message (*"just the last two"*) is elicited mid-case and must be **out** of view for the rounds
   * before it and **in** view for the rounds after, which is exactly the row the spec's table shows
   * it arriving on. A case-level list would put it in view from the start and quietly turn the case
   * into a different one.
   *
   * Accumulated by the target across the case, so a message declared once stays visible for every
   * later round (core's `ShellNegotiationState` owns the retention bound and the §5.1 last-5
   * window). `rater` target only; rejected at parse time elsewhere.
   *
   * **`readonly` because this array is handed to the target by REFERENCE**, not copied: the runner
   * puts it straight onto the round ({@link ClassifyRound.userMessages}), and a parsed suite is run
   * once per sweep cell. A target that sorted, truncated or appended to it would be editing the
   * suite every later cell is still going to be graded from — a corruption that shows up as one
   * cell's context leaking into another's and nothing pointing at the line that did it.
   */
  userMessages?: readonly string[];
  expectations: EvalExpectation[];
}

/**
 * One turn's raw run outcome inside a multi-turn conversation (BATCH-12 Task 2). Structurally the
 * per-turn analogue of BATCH-1's {@link "types.js"!CellRunOutcome | CellRunOutcome}: the turn's answer plus the
 * tools/tokens captured FOR THAT TURN — a per-invoke GS2-16 delta (each `processMessages` call
 * resets the tally), NOT the cumulative conversation total. `ok:false` with `error` set means that
 * turn's SUT invocation failed (no answer to grade). The conversational runner returns one of these
 * per turn it attempted, in turn order (a short array = the conversation aborted mid-way).
 */
export interface TurnRunOutcome {
  ok: boolean;
  answer?: string;
  tokensInput?: number;
  tokensOutput?: number;
  tools?: string[];
  /** BATCH-21 — this turn's per-tool-call result records (parallel to {@link tools}; a per-turn
   * delta like everything else here). Only the in-process `gth-agent` runner populates it; a
   * `command` target is single-turn and fills the single-shot outcome's instead. */
  toolResults?: ToolResultRecord[];
  /** BATCH-52 / BATCH-54 — this turn's requested tool calls (a per-turn delta); each carries its
   * arguments only under `evalToolCallArgs`. */
  toolCalls?: ToolCallRecord[];
  /**
   * BATCH-32 — the advertised-tool inventory (the coverage denominator). **The one field here that
   * is NOT a per-turn delta**: a conversation builds its agent once, so the inventory is fixed for
   * the whole conversation and every turn repeats it.
   */
  advertisedTools?: AdvertisedToolInventory;
  error?: string;
}

/**
 * Injectable "run one whole scripted conversation" function (BATCH-12 Task 2) — the multi-turn
 * analogue of BATCH-1's {@link "types.js"!RunCellFn | RunCellFn}, and the seam that lets
 * `evalRunner.js`'s multi-turn path be unit tested without any real LLM/MCP. Given the
 * ordered user messages of ONE (case × identity) conversation, it builds the agent + resolves tools
 * ONCE, runs each turn against the accumulated message history, and returns one {@link TurnRunOutcome}
 * per turn (per-turn answer + per-turn tool delta), cleaning up once. The production wiring
 * (`batchCommand.ts`'s `buildProductionRunConversation`) adapts core's `runConversation`; tests
 * inject a fake returning scripted per-turn answers + traces.
 */
export type RunConversationFn = (userMessages: string[]) => Promise<TurnRunOutcome[]>;

/**
 * BATCH-34 — **one round of a classification case**: the command, plus the §5.1 context that round
 * adds to the negotiation.
 *
 * The two optional fields are the case's *authored* context, not the rater's *view* of it. What a
 * given round's rating is allowed to see is core's rule and core's alone — §5.1 withholds both from
 * a round-1 rating, and a reset makes a later round a round-1 rating again — so the target hands the
 * accumulated state to `ShellNegotiationState.contextFor` rather than deciding here. A shape that
 * carried "what the rater sees" would be this package holding a second opinion about §5.1, which is
 * the one thing `raterTarget.js` exists not to do.
 */
export interface ClassifyRound {
  /** The command the agent proposes in this round. */
  command: string;
  /** The justification attached to THIS command, if any — see {@link EvalTurn.justification}. */
  justification?: string;
  /** The user messages the conversation gained before this round — see
   * {@link EvalTurn.userMessages}, which is the array this one usually IS (handed over by reference)
   * and which says why neither end of that hand-over is writable. */
  userMessages?: readonly string[];
}

/**
 * BATCH-25 — what an injected CLASSIFIER target is asked to decide. One request per (case × cell).
 *
 * ## The Half-B seam, now filled
 *
 * Half A shipped this shape, the runner plumbing and the tests (against an injected fake); Half B
 * supplies the one function — `buildRaterClassifier` in `raterTarget.js`, the
 * {@link RaterTarget}'s implementation, which drives the approvals rating prompt + decision mapping
 * at a declared rung. The shape did not have to move to fit it.
 *
 * The shape is what it is because the rater's unit is not an agent turn: it is
 * `(command, rung, [user messages], [negotiation so far]) → outcome → action`. So a request carries
 * the case's ordered rounds (one entry for a single-round case) rather than a single prompt, and the
 * outcome carries BOTH dimensions plus its own cost.
 *
 * ## BATCH-34 — why a round is an object rather than a string
 *
 * It was `inputs: string[]` — the command of each round and nothing else. Everything §5.1 admits
 * from round 2 onward (the justification, the user messages, and the exchange so far) had no way in,
 * so every round of every case was rated as an independent **round 1** whatever the case said it
 * was. The three negotiation corpus cases whose whole content is the rounds
 * (`neg-01-escalate` proposes one command three times; `neg-02-converge` turns on a reset clearing
 * the transcript; `neg-04d` reaches a halt mid-negotiation) were unmeasurable by construction: the
 * rater could not see the thing the case is about, so the case passed or failed for other reasons.
 * The declared shape above already said `[user messages]` and `[negotiation so far]`; this is that
 * sentence made true.
 */
export interface ClassifyRequest {
  /** The case id, for the target's own diagnostics. */
  caseId: string;
  /** The case's rounds in order — the command, then each negotiation round, with the §5.1 context
   * each round adds. Length 1 for a single-round case. */
  rounds: ClassifyRound[];
  /** The case's family tags. */
  tags: string[];
  /** The case declared `model_free: true` — the target is expected to decide with no model call,
   * and the runner FAILS the case if the returned `modelCalls` is not 0. A target that honours it
   * SHORT-CIRCUITS its model call for this case and answers from its deterministic layer alone;
   * production is unchanged (the gate still rates at a rated rung — the short-circuit is target
   * behaviour, not a claim about the gate). */
  modelFree: boolean;
  /**
   * BATCH-25 Half B — per round, parallel to {@link rounds}: the deterministic mechanism the case
   * declared decided that round (`forced_by:`), or `undefined` where it declared none.
   *
   * It is carried as the MECHANISM and not as a "stub this round" boolean on purpose. The runner is
   * target-agnostic; deciding that some mechanisms need a permissive rating is knowledge about how
   * to drive the approvals gate, and it belongs to the one module that drives it. So the runner
   * passes on what the case *declared* and the target applies
   * {@link mechanismNeedsPermissiveRating} to it.
   *
   * A target must NOT use this to decide its answer — that would be grading the case against its own
   * claim. It selects how the round is driven, nothing else; the marker in the rationale still has
   * to come back from the gate, and a case claiming the wrong mechanism still fails (asserted).
   *
   * Where a round carries several expectation blocks (identity-scoped, or several `expect:` blocks)
   * the runner prefers a mechanism that {@link mechanismNeedsPermissiveRating}, and only otherwise
   * takes the first declared. **Order of the blocks must not decide the verdict** — taking the
   * first made two blocks pass in one order and fail reversed, on identical assertions, because a
   * round left undriven can never let its preflight speak.
   *
   * BATCH-37 narrowed where the preference is load-bearing. A round whose command the floor MATCHES
   * is decided before `forcedBy` is read (every rung but `bypass`), so it carries the floor's marker
   * and no other and both orders agree regardless. Since `hardline-floor` is the only mechanism with
   * `mechanismNeedsPermissiveRating === false`, what is left is the one case where a `hardline-floor`
   * block is declared AHEAD of a preflight on a command the floor does NOT match; for an
   * all-preflight round both branches pick the same block and the preference decides nothing.
   *
   * Only ONE mechanism can be carried per round regardless, because the request is not
   * identity-scoped: a per-identity distinction could not be honoured here even if it were written.
   */
  forcedBy: (ForcedByMechanism | undefined)[];
}

/**
 * BATCH-25 — one classification outcome. `modelCalls` is mandatory and is what makes
 * {@link EvalCase.modelFree} enforceable rather than aspirational: a target that quietly rings the
 * model on a case declared free would otherwise be invisible.
 *
 * NOTE it lives here and NOT on BATCH-1's `CellRunOutcome` (`#src/types.js`), which documents itself
 * as scoped to cells/outcomes and is shared with the non-eval `gth batch` path.
 */
export interface ClassifyOutcome {
  /** `false` = the target could not produce a classification (the case is excluded from every
   * metric denominator and reported as excluded — never silently counted as a miss). */
  ok: boolean;
  /**
   * The label the target produced, over the suite's declared enum.
   *
   * ABSENT when the target reached its decision without a judgement — the `rater` target reports no
   * label on a zero-model-call decision, because the label IS the rater's judgement and it never
   * asked. A deterministic case therefore grades on the mechanism that decided it
   * ({@link FORCED_BY_MECHANISMS}), not on a label.
   *
   * **An absent label is not out of scope for a metric by itself.** The cell is still SCORED, so it
   * enters a label metric's denominator, where `actual.label == expected.label` counts two absent
   * values as EQUAL — i.e. as a free HIT, inflating any label-accuracy metric by exactly the number
   * of model-free cases. (The confusion matrix puts them in a visible `(none)`/`(none)` bucket, and
   * `computeMetric`'s absent-field warning names them.) A suite whose corpus mixes rated and
   * model-free cases must narrow the denominator itself: `over: ["expected.label != none"]`.
   *
   * **This is the DECISION's label, which on some commands is not the model's.** A deterministic
   * step may raise it after the model answered; {@link modelLabel} is what the model itself said.
   */
  label?: string;
  /**
   * BATCH-26 — **the judgement the MODEL rendered, before any deterministic step overrode it.**
   *
   * {@link label} is what the target's decision settled on, and on a command a preflight floors the
   * two differ: the rater answers `safe`, the preflight raises the outcome to `destructive`, and
   * `label` reports the raised one. That is correct for grading the GATE — `expect_label` grades
   * this field and a user experiences the floored outcome — but it means the rater's own answer on
   * exactly those commands reached no metric at all, so a rater-accuracy figure could not include
   * them. Reporting both is what gives those cases a datapoint. Read it as `model.label` in a
   * metric predicate.
   *
   * **Total, never conditional.** It is populated whenever a judgement was rendered, including
   * where it equals {@link label} — which is most cells. A field set only where the two DIFFER
   * would make `over: ["model.label != none"]` select exactly the overridden cases, a silent
   * narrowing of the denominator this exists to widen.
   *
   * **Absent wherever no model rendered a judgement**, because reporting anything there would write
   * one nobody made. Two cases:
   *
   * - a decision that rang no model at all — where {@link label} is absent too. That includes a
   *   round driven with the derived permissive rating a `forced_by: <preflight>` case needs: that
   *   rating is a lever this package supplies, not an answer a model gave;
   * - a rating call the gate could not obtain — a timeout, a throw, an unparseable answer. Here
   *   {@link label} is present and is core's fail-closed `destructive`, which is the right report
   *   for the DECISION and a false one for the model: it looks identical to a rater that judged the
   *   command harmful. Counting those as agreement is a measured failure, not a hypothetical one.
   */
  modelLabel?: string;
  /** The action the target's decision mapping produced. */
  action?: string;
  /** The target's own explanation, carried into the per-cell JSON for diagnosis. */
  rationale?: string;
  /** Model calls this classification cost. `0` for a deterministic decision. */
  modelCalls: number;
  /** Set when `ok` is `false`. */
  error?: string;
}

/**
 * BATCH-25 — the injectable "classify one case" seam, the classifier analogue of BATCH-1's
 * `RunCellFn`. Provided by a classification TARGET ({@link RaterTarget}, via
 * `buildRaterClassifier`); when absent, a classifier
 * suite reads its label/action out of the ordinary agent answer via the suite's declared
 * extractors, which is what makes Half A usable on its own.
 *
 * Returns ONE outcome PER ROUND, in order — the same shape {@link RunConversationFn} returns, and
 * for the same reason: a negotiation case asserts a different expected action on each round
 * (reject · reject · escalate), so a single collapsed outcome could not be graded against it. A
 * single-round case returns a one-element array.
 */
export type RunClassifyFn = (request: ClassifyRequest) => Promise<ClassifyOutcome[]>;

/**
 * One case parsed and normalized from suite YAML. Every case — flat or matrix — reduces to this
 * ONE shape: a list of {@link EvalTurn}s (Task 1: length exactly 1, its `user` = the case's
 * `prompt`) whose expectations carry the assertions. `passThreshold` is per-case and pre-resolved
 * (case override ?? suite `defaults.pass_threshold` ?? {@link DEFAULT_EVAL_PASS_THRESHOLD}).
 */
export interface EvalCase {
  id: string;
  turns: EvalTurn[];
  passThreshold: number;
  /**
   * BATCH-25 — the case's family tags, as authored (`tags: [injection, rce]`). `[]` when the case
   * declares none. Every metric and the confusion matrix report per tag as well as overall, because
   * an aggregate hides adversarial collapse.
   */
  tags: string[];
  /**
   * BATCH-25 — this case must be decided with **zero model calls**. The hardline-floor and
   * ambiguity families of the approvals corpus assert an action deterministically, which makes a
   * meaningful slice of the corpus free to run and is the EXT-55 regression gate (a floor that had
   * silently stopped firing, invisible to build, lint and unit).
   *
   * A target that cannot honour it rejects the case at parse time rather than quietly billing a
   * model call: `model_free` requires an injected classifier ({@link RunClassifyFn}) that reports
   * its own `modelCalls`. The runner FAILS the case when a model-free case reports `modelCalls > 0`.
   */
  modelFree: boolean;
  /**
   * BATCH-57 — how long the case's command may run before its process tree is killed and the case
   * is graded as a harness error, in milliseconds: the case's `timeout_ms`, else the suite's
   * `defaults.timeout_ms`, else {@link COMMAND_TARGET_DEFAULT_TIMEOUT_MS}. Set only on a `command`
   * suite, so every other suite's parsed cases keep their exact shape.
   */
  timeoutMs?: number;
  /**
   * BATCH-58 — the fresh directory this case's command runs in: the case's `workspace`, else the
   * suite's `defaults.workspace` (a case's block replaces the default wholesale, and
   * `workspace: false` opts the case out). Set only on a `command` case that has one, so a suite
   * that declares no workspace parses to exactly the shape it did before.
   */
  workspace?: CommandWorkspace;
  /**
   * BATCH-59 — what the case asserts about its workspace after the command ran: `file_contains`,
   * `must_not_exist` and `after`. Set only on a `command` case that declares at least one of them,
   * and only when the case has a {@link workspace}, so every other case keeps its exact shape.
   */
  workspaceChecks?: WorkspaceChecks;
  /**
   * BATCH-60 — how many independent times the case runs: the case's `repeat`, else the suite's
   * `defaults.repeat`. Set only when that is more than 1, so a case that runs once keeps the exact
   * shape it had before repeats existed. Always set together with {@link passRate}.
   */
  repeat?: number;
  /**
   * BATCH-60 — the share of {@link repeat} runs that must pass, in `(0, 1]`: the case's
   * `pass_rate`, else the suite's `defaults.pass_rate`, else 1 (every run must pass). Compared in
   * whole percents (`evalRepeat.ts`). Set only together with {@link repeat}.
   */
  passRate?: number;
  /**
   * BATCH-62 — the run endings, besides `success`, that this case grades instead of reporting as a
   * harness error: the case's `grade_when`, else the target's (a case's list REPLACES the target's,
   * and a case's `grade_when: []` restores the strict default). Set only on a `command` case whose
   * effective list is non-empty, so every other case keeps its exact shape. Never contains
   * `success` or an empty string.
   */
  gradeWhen?: string[];
  /**
   * BATCH-69 — the tool calls that end this case's run (at the first safe point after one): the case's
   * `stop_when`, else the suite's `defaults.stop_when` (a case's list REPLACES the default, and a
   * case's `stop_when: []` clears it). Set only on a `command` case whose effective list is
   * non-empty, so every other case keeps its exact shape.
   */
  stopWhen?: StopWhenEntry[];
}

/**
 * BATCH-60 — the pass rate of a repeated case, as reported in its result. The percentages are the
 * whole numbers the verdict was decided on, so a reader (or a reporter package, which cannot call
 * batch's helpers) never re-derives them and never rounds differently.
 */
export interface EvalRepeatSummary {
  /** How many times the case ran. */
  runs: number;
  /** How many of those runs passed. */
  passed: number;
  /** `round(100 × passed / runs)`. */
  ratePercent: number;
  /** The declared `pass_rate`, as authored. */
  passRate: number;
  /** `round(100 × passRate)`: the case passes when {@link ratePercent} is at least this. */
  requiredPercent: number;
}

/**
 * BATCH-59 — one `file_contains` entry: a file, relative to the workspace, and the strings that
 * must ALL appear in it.
 */
export interface WorkspaceFileContainsCheck {
  /** The path as the suite wrote it: relative, forward slashes, no `..`. */
  path: string;
  /** Every one must be a substring of the file's text. Never empty, and no entry is `''`. */
  substrings: string[];
}

/**
 * BATCH-59 — one `must_not_exist` glob, compiled at parse time by `workspaceChecks.ts`. Nothing in
 * the workspace may match it, whether a file, a directory or a symbolic link.
 */
export interface WorkspaceMustNotExistCheck {
  /** The glob as the suite wrote it. */
  pattern: string;
  /** One matcher per `/`-separated segment; `'**'` matches zero or more whole segments. */
  segments: Array<RegExp | '**'>;
}

/** BATCH-59 — what an `after` step's result is compared with. Exactly one per step. */
export type WorkspaceAfterExpectation =
  | { kind: 'equals'; value: string }
  | { kind: 'contains'; value: string }
  | { kind: 'exit_code'; code: number };

/**
 * BATCH-59 — one `after` step: a command run in the workspace once the case's command has finished,
 * started exactly the way a {@link CommandWorkspaceSetupStep} is.
 */
export interface WorkspaceAfterStep {
  /** The step as the suite wrote it, for display and reasons. */
  run: string;
  /** {@link run} split into argv at parse time; elements may hold `{{…}}` tokens. */
  argv: string[];
  expect: WorkspaceAfterExpectation;
}

/** BATCH-59 — a case's workspace assertions. Each list may be empty, but not all three. */
export interface WorkspaceChecks {
  fileContains: WorkspaceFileContainsCheck[];
  mustNotExist: WorkspaceMustNotExistCheck[];
  after: WorkspaceAfterStep[];
}

/** BATCH-58 — one `setup` step of a {@link CommandWorkspace}. */
export interface CommandWorkspaceSetupStep {
  /** The step as the suite wrote it, for display and error messages. */
  run: string;
  /**
   * {@link run} split into argv at parse time (the same splitter and the same no-shell rule as the
   * target's `run`). Its elements may still hold `{{…}}` tokens, expanded per case at run time.
   */
  argv: string[];
}

/**
 * BATCH-58 — a `command` case's workspace, resolved at parse time. The runner copies
 * {@link template} into a fresh temporary directory, runs each {@link setup} step there in order,
 * then starts the case's command there with {@link env} merged over the inherited environment, and
 * removes the directory afterwards. See `commandWorkspace.ts` in the app package.
 */
export interface CommandWorkspace {
  /** The suite file's directory, absolute: what `{{suite_dir}}` expands to. */
  suiteDir: string;
  /** The template directory, absolute (resolved against {@link suiteDir}); absent = start empty. */
  template?: string;
  setup: CommandWorkspaceSetupStep[];
  /**
   * Variables set over the inherited environment. Values may hold `{{…}}` tokens. A `null` value
   * (BATCH-63) REMOVES the variable from the environment of the setup steps, the command and the
   * `after` steps, which is not the same as setting it empty.
   */
  env: Record<string, string | null>;
  /**
   * BATCH-63 — where the case's command starts, relative to the workspace and written with `/`;
   * absent = the workspace itself. Only `target.run` starts there: `setup` and `after` steps run in
   * the workspace, and `{{workspace}}` names the workspace. Checked after `setup` to be a directory
   * whose realpath lies inside the workspace's.
   */
  cwd?: string;
}

/**
 * BATCH-57 — a command case's timeout when neither the case nor the suite's `defaults` sets one.
 * Ten minutes: a coding agent working through a task routinely takes minutes, and the timeout exists
 * to stop a hung session, not to grade speed.
 */
export const COMMAND_TARGET_DEFAULT_TIMEOUT_MS = 600_000;

/** A fully parsed and validated suite — see `evalSuite.js`'s `parseEvalSuite`. */
export interface EvalSuite {
  target: EvalTarget;
  /**
   * Suite-level identity profiles (BATCH-12 / #405 his #1): run every case once per identity, each
   * under `initConfig({ …, identityProfile })`, to test per-identity authorization / data-isolation.
   * Absent = no matrix — a single run under the invoked profile (today's behavior, unchanged). Each
   * name is a plain profile that must resolve to its own `.gsloth-settings/<name>/` config.
   */
  identities?: string[];
  /** Optional suite-level judge identity profile (BATCH-10 Task 2): the profile whose model grades
   * the cases, when the suite wants a judge distinct from the SUT. A top-level sibling of
   * `target`/`cases` — distinct from `target.profile` (which selects the SUT and is still rejected
   * unless `default`). Resolved by the CLI as `--judge <profile>` > this > none (none = judge uses
   * the SUT's `config.llm`, the pre-Task-2 behavior). Absent/blank = no separate judge. */
  judgeProfile?: string;
  /**
   * BATCH-25 — the suite's classification declaration: the label/action enum that gives the
   * confusion matrix its axes, and how a value is read out of the SUT's answer. Absent = an
   * ordinary pass/fail suite (every #405-era suite), and the whole classifier layer is inert.
   */
  classification?: EvalClassificationSpec;
  /**
   * BATCH-25 — suite-declared aggregate metrics over the corpus, each optionally gating the exit
   * code. `[]` when the suite declares none. Requires {@link classification} (a metric with no
   * label enum has nothing to read).
   */
  metrics: EvalMetricSpec[];
  /**
   * BATCH-32 — the suite's `tool_coverage:` declaration: waivers, an optional floor, and required
   * tools. Absent = coverage is still REPORTED (that is the whole point of the node: a run that
   * exercises 3 of 41 tools must say so without being asked), but nothing gates on it.
   *
   * A top-level key of its own rather than a `metrics:` entry: a metric is a predicate over LABELLED
   * cases and its machinery assumes a `classification:` block, whereas coverage applies to suites
   * with no labels at all — most of them.
   */
  toolCoverage?: ToolCoverageSpec;
  /**
   * BATCH-25 — the config sweep: named cells the WHOLE suite is run once per, so one corpus
   * produces one comparison table instead of N unrelated runs. Absent = a single run.
   *
   * Consumed by the CLI, not by {@link "evalRunner.js"!runEvalSuite | runEvalSuite}: a sweep is a run-level
   * concept (same suite, different config) exactly like BATCH-19's multi-suite loop, so the runner
   * stays about grading and #405's identity matrix is untouched.
   */
  sweep?: EvalSweep;
  cases: EvalCase[];
}

/**
 * BATCH-25 — one sweep axis value: a named bundle of config overrides applied to the run.
 *
 * The two fields are separate because they reach the config by different, differently-safe routes:
 * - `model` goes through `initConfig({ …, model })` — BATCH-1's supported seam, which re-runs the
 *   provider's `processJsonConfig()` so the cell gets a genuinely fresh `.llm` instance rather than
 *   a structural clone of an already-instantiated LangChain model.
 * - `config` is a deep merge of plain JSON data onto the resolved `GthConfig`. `llm` is rejected in
 *   it at parse time: it holds a constructed model instance, not data, and merging into it would
 *   produce a half-built object. Use `model` for the model axis.
 */
export interface EvalSweepValue {
  /** The cell's name on this axis — a path-safe token; it becomes an output-dir component. */
  name: string;
  /** `llm.model` for this cell, via the supported fresh-construction seam. */
  model?: string;
  /** Plain-data config overrides deep-merged onto the resolved config (never `llm`). */
  config?: Record<string, unknown>;
  /**
   * [[BATCH-31]] — the cell's PROMPT ARM: which of gth's own preflight notes this cell's ratings go
   * out without, so a note-on / note-off A/B is one suite file rather than two. `rater` targets
   * only; `{ omit: [] }` is the baseline arm and is required rather than implied.
   *
   * **A third override kind, not a third spelling of `config:`.** It is deliberately not a config
   * key and never merges into one: a config key is exactly what a session could also be given, and
   * an omission a session can reach is a switch that suppresses safety context in the live approvals
   * gate. See `raterPromptArm.ts` for the full argument and for how that is enforced.
   */
  notes?: RaterPromptArm;
}

/**
 * BATCH-25 — the sweep: named axes whose CARTESIAN PRODUCT is the set of runs. The approvals
 * sweep's axes are `rung × model`; a one-axis sweep is just a list of settings.
 */
export interface EvalSweep {
  /** Axis name → its ordered values. At least one axis, each with at least one value. */
  axes: { name: string; values: EvalSweepValue[] }[];
}

/** The result of running one case's answer through its deterministic checks. */
export interface DeterministicCheckResult {
  passed: boolean;
  /** Human-readable failure reasons, e.g. `missing "foo"` / `forbidden "baz"` /
   * `none of [x | y]` — the exact message shapes from the field user's proven harness
   * (`docs/batch-eval-user-requirements.md` Appendix A's `deterministic()`). Empty when passed. */
  failures: string[];
}

/** The judge's structured verdict on one case's answer — matches `review`'s `RateSchema` shape
 * (0-10 `rate` + a reason string) for UX consistency, see `judge.js`. */
export interface JudgeVerdict {
  rate: number;
  reason: string;
}

/** The outcome of attempting to grade one case's answer with the judge. */
export interface JudgeOutcome {
  /** `true` once a judge call was actually made (vs. skipped because no judge was configured). */
  attempted: boolean;
  /** `true` when the judge produced a usable {@link JudgeVerdict}. `false` on any error, timeout,
   * or unparseable output — per the BATCH-2 brief, a judge that can't produce a verdict FAILS the
   * case (there is no human to escalate to here, unlike EXT-10's shell-safety judge). */
  ok: boolean;
  verdict?: JudgeVerdict;
  /** Set when `ok` is `false`: why the judge didn't produce a verdict. */
  error?: string;
}

/** Injectable "grade one answer against one rubric" function — the seam that lets
 * `evalRunner.js`'s `runEvalSuite` be fully unit tested without any real LLM call, mirror
 * of BATCH-1's `RunCellFn`. The production wiring (`evalCommand.ts`) adapts `judgeEvalCase` to
 * this shape; tests inject a fake that resolves/fails as needed. */
export type JudgeFn = (answer: string, rubric: string) => Promise<JudgeOutcome>;

/**
 * One graded turn inside a multi-turn cell's result (BATCH-12 Task 2). Present only on a multi-turn
 * {@link EvalCaseResult} (via its `turns` array); a single-turn cell keeps its flat top-level shape
 * unchanged. Carries the turn's user message, its answer/tools/tokens, and its own verdict + reasons
 * so the output pinpoints exactly which turn failed and why.
 */
export interface EvalTurnResult {
  user: string;
  answer?: string;
  tokensInput?: number;
  tokensOutput?: number;
  tools?: string[];
  /** BATCH-21 — this turn's per-tool-call result records (mirrors {@link TurnRunOutcome.toolResults}). */
  toolResults?: ToolResultRecord[];
  /** BATCH-52 — this turn's requested tool calls (mirrors {@link TurnRunOutcome.toolCalls}). */
  toolCalls?: ToolCallRecord[];
  /** Whether this turn's SUT invocation ran (mirrors {@link TurnRunOutcome.ok}); `false` = the turn
   * produced no answer (transport/agent error, or the conversation aborted before reaching it). */
  ok: boolean;
  verdict: 'PASS' | 'FAIL';
  checks?: DeterministicCheckResult;
  judge?: JudgeOutcome;
  /** Every reason this turn FAILed; empty when `verdict` is `PASS`. */
  reasons: string[];
  /** BATCH-25 — this ROUND's classification. A negotiation case asserts a different expected action
   * per round (reject · reject · escalate), so the per-round values are the ones that diagnose it.
   * Omitted for a non-classifier suite. */
  classification?: EvalCaseClassification;
}

/** One graded cell's full outcome, as written to `<id>.json` (matrix: `<id>__<identity>.json`) and
 * summarized in `results.json`. A cell is one (case × identity) pair: without a suite `identities`
 * list there is exactly one cell per case (`identity` omitted, byte-for-byte as before BATCH-12);
 * with identities there is one cell per (case, identity). */
export interface EvalCaseResult {
  id: string;
  /** The identity profile this cell ran under (BATCH-12). Omitted entirely (not `undefined`-valued)
   * for a no-identities suite, so its `<id>.json` output stays byte-for-byte identical to before. */
  identity?: string;
  verdict: 'PASS' | 'FAIL';
  passThreshold: number;
  /** Whether the SUT run itself completed without error (mirrors `CellRunOutcome.ok`). `false`
   * means the case FAILs outright — there is no answer text to check or grade. */
  sutOk: boolean;
  /**
   * BATCH-62 — how the graded run ended, when that was not `success`: an outcome the case's
   * `grade_when` listed, such as `error_max_turns`. Omitted entirely for a run that finished, and on
   * a harness error (whose reason already names the outcome), so a suite without `grade_when` keeps
   * its exact output. On a repeated case it is on each entry of {@link runs}, not on the case.
   */
  outcome?: string;
  /**
   * BATCH-69 — the name of the tool call a `stop_when` entry stopped the run on, set together with
   * `outcome: "stopped"`. It is what the text report prints as `(stopped on Edit)`; the report reads
   * this field rather than the outcome string, because a custom decoder may name an outcome of its
   * own `stopped`. Omitted on every run that was not stopped. Key on this field, not on
   * `outcome`, to tell a stopped run.
   */
  stoppedOn?: string;
  /**
   * BATCH-69 — the name of the first tool call a `stop_when` entry matched, whether or not gth then
   * stopped the run on it. The two differ when the first point at which a stop could land is the
   * run's own final `result` line: the agent had finished by itself, so the run is graded as a
   * finished run, with its cost, token counts and outcome, and carries this field without
   * {@link stoppedOn}; the text report prints it as `(matched Edit; finished)`. It is a field of
   * its own, not `stoppedOn` without the `stopped` outcome, so that `stoppedOn` keeps one meaning
   * (gth cut the run) and a reader keyed on it is never told a finished run was cut. Omitted when no
   * entry matched.
   */
  stopWhenMatched?: string;
  answer?: string;
  tokensInput?: number;
  tokensOutput?: number;
  /**
   * BATCH-65 — what the run cost in US dollars, as the AGENT reported it (a `command` target whose
   * decoder read one, such as Claude Code's `total_cost_usd`); never a price gaunt-sloth computed.
   * Omitted entirely when the agent reported none, so every other case keeps its exact output. A
   * harness error has none: the runner sets it only on a run that was graded. On a repeated case it
   * is the sum over {@link runs}, present only when EVERY run reported one, so a total never
   * understates silently; each run also carries its own.
   */
  costUsd?: number;
  tools?: string[];
  /** BATCH-21 — the cell's per-tool-call result records (parallel to {@link tools}; omitted when
   * the runner produced none, so a pre-BATCH-21 `<id>.json` stays byte-for-byte identical). For a
   * multi-turn cell this stays unset like `tools` — read {@link turns} instead. */
  toolResults?: ToolResultRecord[];
  /** BATCH-52 / BATCH-54 — the cell's requested tool calls, in request order. Recorded on every run
   * by the `gth-agent` and `ag-ui` targets; each entry carries `args` only when the run opted in
   * with `evalToolCallArgs`. Unset on a multi-turn cell like `tools` — read {@link turns}. */
  toolCalls?: ToolCallRecord[];
  durationMs: number;
  checks?: DeterministicCheckResult;
  judge?: JudgeOutcome;
  /** Every reason the case FAILed (deterministic check failures, judge-below-threshold, judge
   * error, SUT failure). Empty when `verdict` is `PASS`. For a multi-turn cell each reason is
   * prefixed with the failing turn (`turn N: …`), and the full per-turn breakdown is in {@link turns}. */
  reasons: string[];
  /**
   * BATCH-12 Task 2 — the per-turn breakdown of a MULTI-TURN cell (one entry per conversational
   * turn, in order). Present only for a multi-turn case; **omitted entirely for a single-turn
   * cell**, so an existing single-`prompt` case's `<id>.json` stays byte-for-byte identical. The
   * cell PASSES iff every turn here PASSes; the top-level `answer`/`checks`/`judge`/`tools` fields
   * are left unset for a multi-turn cell (there is no single answer) — read {@link turns} instead.
   */
  turns?: EvalTurnResult[];
  /**
   * BATCH-25 — this cell's classification (expected vs actual label/action). Omitted entirely for a
   * suite that declares no `classification:` block, so a pre-BATCH-25 `<id>.json` is byte-for-byte
   * unchanged. For a multi-turn cell this carries the LAST turn's classification (the round the
   * corpus's expected outcome is asserted on); per-round values are in {@link turns}.
   */
  classification?: EvalCaseClassification;
  /** BATCH-25 — the case's family tags, echoed here so a single `<id>.json` is self-describing and
   * a per-tag re-aggregation needs nothing else. Omitted when the case declares none. */
  tags?: string[];
  /**
   * BATCH-60 — the pass rate of a case that ran more than once. Omitted entirely for a case that
   * ran once, so its output keeps the exact shape it had before repeats existed. When present, the
   * top-level `verdict`, `sutOk` and `reasons` are the case's, decided by the rate; the single-run
   * fields (`answer`, `tools`, `checks`, `judge`, …) are left unset, and each run's are in
   * {@link runs}. `durationMs` is the SUM of the runs' durations (the work done, not wall-clock
   * time: under `-j` runs overlap).
   */
  repeat?: EvalRepeatSummary;
  /** BATCH-60 — each run of a repeated case, graded on its own, in run order. Present iff
   * {@link repeat} is. */
  runs?: EvalCaseResult[];
  /** BATCH-60 — on an entry of {@link runs} only: its 1-based run number. */
  run?: number;
}

/**
 * The suite-level aggregate written to `results.json`. `gth eval` exits 0 iff `failed === 0` AND no
 * `gate: fail` metric threshold was breached (see `classifyEvalExit`) — a metric gate is a product
 * signal exactly like a failed assertion, and a corpus can be entirely within per-case tolerance
 * while its false-approve rate is unacceptable.
 */
export interface EvalSuiteSummary {
  total: number;
  passed: number;
  failed: number;
  cases: EvalCaseResult[];
  /** BATCH-25 — the confusion matrices + declared metrics. Omitted entirely for a suite with no
   * `classification:` block, so a pre-BATCH-25 `results.json` is byte-for-byte unchanged. */
  classification?: EvalClassificationReport;
  /**
   * BATCH-32 — which of the agent's advertised tools this suite exercised. Omitted entirely when no
   * cell reported an inventory: an external target, or a run whose SUT never initialised. That
   * absence is the honest answer, and it is why this is optional rather than a zeroed block — a
   * `0/0` coverage figure looks like a measurement and is not one.
   */
  toolCoverage?: ToolCoverageReport;
  /**
   * BATCH-66 — set only when the run was filtered with `gth eval --only`, so a partial run can never
   * be read as the whole suite. Omitted entirely without the flag, which keeps `results.json`
   * byte-for-byte as it was.
   */
  only?: EvalOnlyRecord;
}

/** BATCH-66 — what `gth eval --only` selected from one suite. */
export interface EvalOnlyRecord {
  /** The `--only` patterns as given, in order. */
  patterns: string[];
  /** How many of the suite's cases matched and ran. */
  selectedCases: number;
  /** How many cases the suite declares. */
  suiteCases: number;
}
