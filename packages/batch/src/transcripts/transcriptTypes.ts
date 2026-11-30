/**
 * BATCH-57 — the transcript-decoder seam of the `command` eval target.
 *
 * A command target starts a command-line agent once per case and hands everything it printed to
 * stdout to a decoder. The decoder's whole job is to say what the agent answered, which tools it
 * called with which arguments, and what each call returned. Everything after that — capping the
 * payloads at `toolResultCaptureMaxBytes`, deciding whether arguments are kept, deriving the
 * `tools` name list — is the runner's, so the gth-agent target and every decoder are capped and
 * shaped in exactly one place and a custom decoder cannot get it subtly different.
 *
 * A decoder is a plain synchronous function of the whole stdout. It THROWS when the transcript does
 * not describe a run that reached its end (truncated, garbled, no terminal result, not the format it
 * reads); the runner turns the throw into a harness error for that case, never an empty answer that
 * grades as a FAIL. **A throw is a harness error whatever the suite's `grade_when` lists**: output
 * that never reached a terminal result says nothing about how the agent behaves.
 *
 * ## How the run ended (BATCH-62)
 *
 * A decoder that DID reach a terminal result which says the run stopped early (Claude Code's
 * `error_max_turns`, for one) returns the transcript it decoded with {@link
 * DecodedTranscript.outcome} set to the agent's own name for that ending, and
 * {@link DecodedTranscript.outcomeReason} saying why, instead of throwing. The runner then decides:
 * an outcome the case's effective `grade_when` lists is graded on that transcript, whatever the exit
 * code; any other is the same harness error a throw would be, with `outcomeReason` as its reason.
 *
 * An absent `outcome` means `success`, so a custom decoder written before the field existed keeps
 * working unchanged: it throws on an unfinished run, as it always did, and every run it returns is a
 * finished one. Returning an outcome is how a decoder opts its own early endings in to being
 * gradeable at all; the suite author still has to list them.
 *
 * `outcome` is part of the public contract for custom decoders (`docs/COMMANDS.md`, the command
 * target). The runner validates it: a value that is set but is not a non-empty string is a harness
 * error naming the decoder, never read as `success`. A non-string `outcomeReason` is ignored in
 * favour of a generic sentence.
 *
 * ## A run gth stopped (BATCH-69)
 *
 * The one run graded without a terminal result is one that gth itself ended at a `stop_when` call.
 * It is not decoded by the function above, which would rightly throw: a built-in decoder that
 * supports the key provides a {@link StoppableTranscriptDecoder}, whose `decodeStopped` reads the
 * output up to the stop. A custom decoder has no such form, and the suite parser refuses
 * `stop_when` for it, so for a custom decoder the rule above holds without exception.
 *
 * @module
 */

/** One tool call the agent requested, in the order it requested them. */
export interface DecodedToolCall {
  /** The tool's name, as the agent called it. */
  name: string;
  /** The call's id, when the transcript carries one. */
  id?: string;
  /** The arguments as JSON text, uncapped. */
  args: string;
}

/** One tool result the agent received, in the order it received them. */
export interface DecodedToolResult {
  /** The tool that produced it — looked up from the call the result answers. */
  name: string;
  /** `true` iff the transcript marked the result as an error. */
  isError: boolean;
  /** The payload as the agent observed it, as text (non-string payloads JSON-stringified), uncapped. */
  content?: string;
}

/** What a decoder makes of one completed run's stdout. */
export interface DecodedTranscript {
  /** The agent's final answer. */
  answer: string;
  toolCalls: DecodedToolCall[];
  toolResults: DecodedToolResult[];
  /** Total input tokens, when the transcript reports usage. */
  tokensInput?: number;
  /** Total output tokens, when the transcript reports usage. */
  tokensOutput?: number;
  /**
   * BATCH-62 — how the run ended, in the agent's own words (Claude Code's result `subtype`, such as
   * `error_max_turns`). Absent, or `success`, means the run finished. Any other value is a run that
   * reached a terminal result but stopped early; it is graded only when the case's `grade_when`
   * lists it, and is a harness error otherwise. Never an empty string.
   */
  outcome?: string;
  /**
   * BATCH-62 — why the run did not end in `success`, as a sentence: the harness-error reason when
   * {@link outcome} is not listed, so it reads exactly as the throw it replaces. Ignored when
   * {@link outcome} is absent or `success`; the runner says `the run ended with outcome "<outcome>"`
   * when a decoder sets an outcome without one.
   */
  outcomeReason?: string;
  /**
   * BATCH-65 — what the run cost in US dollars, **as the agent itself reported it** (Claude Code's
   * `total_cost_usd`). Absent when the agent reports none.
   *
   * This is a fact read from the agent's own output, not a price: gaunt-sloth computes no cost for
   * any model, because there is no reliable price list to compute one from (core's run stats have
   * no cost field for that reason). The report therefore always labels it as reported by the agent.
   *
   * It is part of the public contract for custom decoders. The runner validates it: a value that is
   * set but is not a finite, non-negative number is a harness error naming the decoder. Dropping a
   * bad value silently would make the printed total cover fewer cases than the reader believes;
   * passing it on would put `NaN` or a negative into a sum.
   */
  costUsd?: number;
}

/**
 * Decode one run's stdout. Throws when the run did not reach a terminal result; the message becomes
 * the case's harness-error reason, so it should say what was missing. A run that reached one but
 * stopped early is returned with {@link DecodedTranscript.outcome} set (see the module docblock).
 *
 * A custom decoder is a module whose default export has this shape, named by path in the suite's
 * `target.transcript`.
 */
export type TranscriptDecoder = (stdout: string) => DecodedTranscript;

/**
 * BATCH-69 — what one line of a streaming transcript says about tool calls: a call the agent
 * requested (with its live, uncapped argument text) or the result of an earlier call, by id.
 * Internal to the built-in decoders that support `stop_when`; not part of the custom-decoder
 * contract, which stays a function of the whole stdout.
 */
export type TranscriptLineEvent =
  | { kind: 'call'; name: string; id?: string; args: string }
  | { kind: 'result'; callId: string }
  /**
   * One line of a model message, emitted before that line's `call` events: the message's id when
   * the transcript carries one, whether it belongs to the main agent (`main: false` for a
   * subagent's line), and whether the line requests a tool. The stop observer reads message
   * boundaries from these; see `stopWhenObserver.ts`.
   */
  | { kind: 'message'; id?: string; main: boolean; hasToolUse: boolean }
  /** The run's terminal line (Claude Code's `result`). */
  | { kind: 'end' };

/**
 * BATCH-69 — what a built-in decoder provides to support `stop_when`: a per-line reader for the
 * stop observer, and a decoder for the output of a run the stop ended, which has no terminal line
 * and must not be reported as cut off.
 */
export interface StoppableTranscriptDecoder {
  readLine: (line: string) => TranscriptLineEvent[];
  decodeStopped: (stdout: string) => DecodedTranscript;
}
