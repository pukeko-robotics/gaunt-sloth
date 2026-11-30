/**
 * @packageDocumentation
 * BATCH-1 — the shapes shared across matrix construction, the concurrency/retry runner, and the
 * structured output writer. Deliberately independent of any LLM/runner types (`GthConfig`,
 * `runSingleShot`, …): this package only knows about *cells* and *outcomes*. The production
 * adapter that turns a cell into an actual `runSingleShot` call lives in
 * `packages/app/src/commands/batchCommand.ts`, which is what keeps {@link RunCellFn} injectable —
 * unit tests here fake it, the CLI wires the real one.
 */
import type { AdvertisedToolInventory } from '#src/toolCoverage.js';

/** One row/record parsed from `--over <path.csv|path.jsonl>`. Values are always strings for csv. */
export type MatrixRow = Record<string, string>;

/**
 * One cell of the batch matrix — the cross product of the model axis (`--models`) and the input
 * axis (`--over`). Either axis may be absent (single cell using the resolved config's model and/or
 * the script's own content, mirroring `exec` with no matrix at all).
 */
export interface MatrixCell {
  /**
   * Filename-safe, deterministic identifier: `cell-<modelIndex>-<rowIndex>` (0-based; both
   * default to 0 when their axis is absent). Never derived from the model name or row content so
   * it stays stable and filesystem-safe regardless of what a model/provider string or row data
   * contains.
   */
  id: string;
  /** 0-based index into the (possibly single-element) model axis. */
  modelIndex: number;
  /** The model name for this cell, when `--models` was supplied. Absent = the configured model. */
  model?: string;
  /** 0-based index into the (possibly single-element) input axis. */
  inputIndex: number;
  /** The source row for this cell, when `--over` was supplied. Absent = no input axis. */
  inputRow?: MatrixRow;
  /** The fully-bound prompt content for this cell (base script content with the row interpolated). */
  content: string;
  /**
   * BATCH-60 — on an eval cell whose case repeats, the 1-based run number. Absent when the case runs
   * once, and on every `gth batch` cell. {@link id} is the same for every run of a case, because a
   * runner looks the case up by it; a runner that names a file after the cell must add this, or
   * concurrent runs of one case write over each other.
   */
  run?: number;
}

/**
 * BATCH-21 — one executed tool call's result record, as captured by core's GS2-16 run-stats
 * accumulator (a structural mirror of `@gaunt-sloth/core`'s `GthToolResult`, kept local so this
 * package's cell/outcome shapes stay independent of LLM/runner types — same reason `tools` is a
 * plain `string[]` here). One record per executed tool call, in arrival order, NOT deduplicated.
 */
export interface ToolResultRecord {
  /** The tool that produced the result. */
  name: string;
  /** `true` iff the tool result carried the error status (LangChain `ToolMessage.status === 'error'`). */
  isError: boolean;
  /**
   * The result payload as text (non-string payloads JSON-stringified), capped in UTF-8 bytes at
   * capture. When the cap cut it, this is a character-boundary prefix and {@link contentTruncated}
   * says so.
   */
  content?: string;
  /**
   * BATCH-49 — `true` iff {@link content} was cut by the capture cap (`toolResultCaptureMaxBytes`).
   * Recorded at capture in core and carried through unchanged — the check reads it rather than
   * guessing from the stored length, which a character-boundary byte cut makes unreliable. Absent
   * when nothing was cut.
   */
  contentTruncated?: boolean;
  /**
   * BATCH-49 — {@link content}'s size in UTF-8 bytes before the cap cut it. Present only together
   * with {@link contentTruncated}; the number a person needs to choose a larger cap.
   */
  contentOriginalBytes?: number;
  /**
   * BATCH-43 — an errored MCP tool's own error body, recovered at capture and carried BESIDE
   * {@link content}, which stays exactly what the model observed. `tool_result_json_path` grades
   * this when it is present; when it is absent the check reads {@link content} and behaves as it
   * always has. Present implies it parses as JSON, so a check that finds it never has to ask.
   *
   * Taken from the result's `structuredContent` when it has one, and otherwise from text the
   * adapter wrapped in its plain-argument prefix. Absent for everything that is not an errored MCP
   * call, and for an MCP error with neither — whose text, if JSON, is graded from `content`.
   */
  errorPayload?: string;
  /**
   * EXT-211 — a successful MCP tool result's `structuredContent`, recorded at capture BESIDE
   * {@link content} in the shape `@langchain/mcp-adapters` 1.x put in the content, so a `path` such
   * as `structuredContent.contracts[0].type` keeps grading. `tool_result_json_path` grades this when
   * it is present. Present implies it parses as JSON.
   */
  structuredPayload?: string;
}

/**
 * BATCH-52 — one tool call the model requested, with the arguments it sent (a structural mirror
 * of `@gaunt-sloth/core`'s `GthToolCall`, kept local for the same reason as
 * {@link ToolResultRecord}). One record per requested call, in request order, NOT deduplicated.
 * `gth eval` records these on every run (BATCH-54); the argument fields are present only when the
 * run opted in with `evalToolCallArgs`.
 */
export interface ToolCallRecord {
  /** The requested tool's name. */
  name: string;
  /** The provider's tool-call id, when it sent one. */
  id?: string;
  /** The arguments as JSON text, capped at capture; may not parse when the model sent invalid JSON. */
  args?: string;
  /** `true` iff {@link args} was cut by the capture cap (`toolResultCaptureMaxBytes`). */
  argsTruncated?: boolean;
  /** {@link args}' size in UTF-8 bytes before the cap cut it; present only with {@link argsTruncated}. */
  argsOriginalBytes?: number;
}

/** What one attempt at running a cell through the shared single-shot runtime produced. */
export interface CellRunOutcome {
  /** `true` when the cell's run completed without error; mirrors `runSingleShot`'s contract. */
  ok: boolean;
  /**
   * The model's final answer text, when the injected run-cell function can cleanly obtain it.
   * The production adapter (wired around `runSingleShot`) populates this from
   * `runSingleShot`'s `SingleShotResult.answer` (BATCH-2); still optional because fakes used in
   * tests, or a future non-`runSingleShot`-backed `RunCellFn`, may leave it unset.
   */
  answer?: string;
  /** Total prompt/input tokens for the run, when available (see {@link answer}'s caveat). */
  tokensInput?: number;
  /** Total completion/output tokens for the run, when available (see {@link answer}'s caveat). */
  tokensOutput?: number;
  /**
   * BATCH-65 — the run's cost in US dollars as the AGENT reported it, never a price gaunt-sloth
   * computed. Set only by the `command` runner, only on an `ok: true` outcome, and only when the
   * decoder returned one; absent everywhere else, so a run without it keeps its exact output.
   */
  costUsd?: number;
  /** Names of tools invoked during the run, when available (see {@link answer}'s caveat). */
  tools?: string[];
  /** BATCH-21 — per-tool-call result records for the run, when available; parallel to
   * {@link tools} but un-deduped and carrying each result's error status + payload. Only the
   * in-process `gth-agent` runner and the `command` runner (from its transcript) populate this;
   * the adk-agent and ag-ui targets never do. */
  toolResults?: ToolResultRecord[];
  /** BATCH-52 / BATCH-54 — the run's requested tool calls, in request order. Set on every
   * `gth eval` run by the `gth-agent`, `ag-ui` and `command` runners; each entry carries `args` only when the
   * run opted in with `evalToolCallArgs`. Never set by `gth batch`. */
  toolCalls?: ToolCallRecord[];
  /**
   * BATCH-32 — what the agent ADVERTISED to the model for this cell: the tool-coverage denominator,
   * to {@link tools}'s numerator. Only the in-process `gth-agent` runner can populate it (an
   * external adk-agent/ag-ui target never advertises its inventory over the wire), and a test fake
   * leaves it unset — which is why absence means "no denominator available", never "no tools".
   */
  advertisedTools?: AdvertisedToolInventory;
  /** A human-readable failure reason, set when `ok` is `false`. */
  error?: string;
  /**
   * BATCH-62 — how a graded run ended when that was not `success`: the decoder's outcome name (such
   * as `error_max_turns`), set only by the `command` runner, only on an `ok: true` outcome, and only
   * because the case's `grade_when` listed it. Absent on every finished run, so a run that finished
   * keeps its exact output shape. The eval runner copies it onto the case result so nobody reads a
   * capped run as a finished one.
   */
  outcome?: string;
  /**
   * BATCH-69 — the name of the call a `stop_when` entry stopped the run on, set only by the
   * `command` runner, only together with `outcome: "stopped"`, and only on an `ok: true` outcome.
   * The eval runner copies it onto the case result.
   */
  stoppedOn?: string;
  /**
   * BATCH-69 — the name of the first call a `stop_when` entry matched, on any graded run where one
   * did: a stopped run (beside {@link stoppedOn}) and a run that reached its own end before the
   * stop could land. Set only by the `command` runner, only on an `ok: true` outcome; the eval
   * runner copies it onto the case result.
   */
  stopWhenMatched?: string;
  /**
   * BATCH-69 — the `required: true` `stop_when` entries of a graded run that ended without being
   * stopped, one reason each, set only by the `command` runner and only on an `ok: true` outcome.
   * Added to the cell's `reasons` like {@link workspaceFailures}, and for the same reason they ride
   * an `ok: true` outcome: an agent that never made the call is the agent's result, not a harness
   * error.
   */
  stopWhenFailures?: string[];
  /**
   * BATCH-59 — the case's workspace assertions that did not hold (`file_contains`,
   * `must_not_exist`, `after`), one reason each, set only by the `command` runner and only on an
   * `ok: true` outcome. The eval runner adds them to the cell's `reasons`, so they FAIL the cell
   * (exit 1) exactly as an answer assertion does. They ride an `ok: true` outcome on purpose: an
   * `ok: false` one is a harness error, eligible for exit 2, and is re-run under `--retry`, and a
   * workspace the agent left wrong is the agent's result, not the harness's.
   */
  workspaceFailures?: string[];
}

/**
 * Injectable "run one prompt" function — the seam that lets {@link @gaunt-sloth/batch!"BatchRunner.js".runBatchMatrix | runBatchMatrix} be fully unit
 * tested without any real LLM call. The production wiring (`batchCommand.ts`) adapts
 * `runSingleShot` to this shape; tests inject a fake that resolves/rejects/throws as needed.
 */
export type RunCellFn = (cell: MatrixCell) => Promise<CellRunOutcome>;

/** One cell's full structured record, as written to `<id>.json` and summarized in `results.json`. */
export interface CellResult extends CellRunOutcome {
  id: string;
  model?: string;
  inputIndex: number;
  /** The source row for this cell, echoed for traceability (absent when no `--over` was given). */
  inputRow?: MatrixRow;
  /** Wall-clock time across all attempts (including retries) for this cell, in milliseconds. */
  durationMs: number;
  /** How many retries were consumed (0 = succeeded, or failed, on the first attempt). */
  retries: number;
}

/** Options for {@link @gaunt-sloth/batch!"BatchRunner.js".runBatchMatrix | runBatchMatrix}. */
export interface BatchRunnerOptions {
  /** Max in-flight cells. Must be >= 1; non-finite/invalid values fall back to the default. */
  concurrency?: number;
  /** Number of retries on a failed cell (0 = no retry, the default). */
  retry?: number;
  /** The injectable per-cell run function (see {@link RunCellFn}). */
  runCell: RunCellFn;
}

/** A lightweight, `--repeat`-free version of the "flake report" §3 of the requirements asks for. */
export interface BatchSummary {
  total: number;
  passed: number;
  failed: number;
  cells: Array<{
    id: string;
    model?: string;
    inputIndex: number;
    ok: boolean;
    retries: number;
  }>;
}

/**
 * BATCH-24 — the default **cell** concurrency cap for `gth batch` / `gth eval` when
 * `-j/--concurrency` is not supplied. Serial by default, for every provider (deliberately NOT
 * provider-aware): a parallel default melts a local single-GPU backend (four concurrent
 * generations thrash VRAM and time out) and burns cloud rate limit / spend velocity four times
 * faster on a misbehaving prompt. Throughput is opt-in via an explicit `-j <n>`, which always wins.
 */
export const DEFAULT_CELL_CONCURRENCY = 1;

/**
 * BATCH-24 — the default cap for a workflow's `ctx.parallel(thunks)` fan-out (`gth workflow`).
 * Independent of {@link DEFAULT_CELL_CONCURRENCY} on purpose: workflow thunks are usually cheap,
 * often non-LLM orchestration steps, so serializing them would be a pointless slowdown.
 */
export const DEFAULT_WORKFLOW_CONCURRENCY = 4;
