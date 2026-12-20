import type { GthConfig } from '#src/config.js';
import type { DeclaredToolAnnotations } from '#src/core/approvals/annotations.js';
import type { ApprovalSubject } from '#src/core/approvals/matcher.js';
import type { McpToolBindings } from '#src/core/approvals/mcpSubjects.js';
import type { ConversationCompaction } from '#src/core/compaction.js';
import type { AutocompactController } from '#src/core/compactionThreshold.js';
import type { RaterNegotiationRound, ShellSafetyVerdict } from '#src/core/shell/rater.js';
import type { GthOutstandingWork } from '#src/core/outstandingWork.js';
import type { GthRunRecapSource } from '#src/core/runRecap.js';
import type { SubagentOffer } from '#src/core/subagentOffer.js';
import type { MarkdownAgentDiscovery } from '#src/config/markdownAgents.js';
import type {
  GthFinishReasonObservation,
  GthTerminationReason,
} from '#src/core/terminationReason.js';
import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { IterableReadableStream } from '@langchain/core/utils/stream';
import type { BaseCheckpointSaver } from '@langchain/langgraph';

/**
 * The approval and shell types this module's own surface is written in, re-exported so a consumer
 * of the root barrel can NAME each of them. Every one is the declared type of something already
 * reachable here — {@link PendingToolInterrupt}'s `subject`, `safetyVerdict` and
 * `negotiationRounds`, and {@link GthAgentInterface#getDeclaredMcpToolAnnotations} — so without
 * them an embedder receives values it cannot type, which is precisely what writing a typed
 * {@link ToolApprovalCallback} asks of it.
 *
 * They stay declared where they are: the matcher owns the subject it matches on and the rater owns
 * the verdict it returns, so a type moved here to become exportable would sit apart from the code
 * that decides it. The re-export is type-only and erases at emit, so the barrel gains no runtime
 * edge.
 *
 * The two modules' **runtime** surface is deliberately not re-exported, including the closed
 * vocabularies `RATER_OUTCOMES` and `ShellSafetyVerdictSchema` that {@link RaterOutcome} and
 * {@link ShellSafetyVerdict} are derived from: a type alias resolves its referent inside the
 * declaration file it is emitted into, so naming either type needs neither value in scope. Values
 * stay reachable at their own deep paths (`@gaunt-sloth/core/core/shell/rater.js`,
 * `@gaunt-sloth/core/core/approvals/matcher.js`) at the usual deep-path risk.
 *
 * `packages/core/spec/coreBarrelTypeSurface.spec.ts` pins this: it type-checks a probe against the
 * built `dist/` declarations, so dropping a name here fails as a named missing export rather than
 * as a later consumer's problem.
 */
export type { DeclaredToolAnnotations } from '#src/core/approvals/annotations.js';
export type { McpToolBinding, McpToolBindings } from '#src/core/approvals/mcpSubjects.js';
export type {
  ApprovalSubject,
  McpToolApprovalSubject,
  ShellApprovalSubject,
  ToolApprovalSubject,
} from '#src/core/approvals/matcher.js';
export type {
  RaterNegotiationRound,
  RaterOutcome,
  ShellSafetyVerdict,
} from '#src/core/shell/rater.js';
// [[EXT-127]] — reachable from {@link RaterNegotiationRound}'s own `alignment` field, so an embedder
// that can name a round must be able to name what the alignment checker decided about it. The
// checker's runtime surface stays at its deep path, exactly as the rater's does.
export type { AlignmentDecision, AlignmentDecisionKind } from '#src/core/shell/alignment.js';
// [[EXT-159]] — the declared type of {@link GthAgentInterface#getTerminationReason} and of
// `GthAgentRunner.getTerminationReason()`, so an embedder that reads why a run ended can name what
// it is holding. The taxonomy's runtime surface (the classifier, the posture table, the builder)
// stays at its deep path, exactly as the rater's and the matcher's do.
export type {
  GthFinishReasonObservation,
  GthTerminationCategory,
  GthTerminationPosture,
  GthTerminationReason,
  GthTerminationRemedy,
  GthTerminationSite,
  GthTerminationSource,
} from '#src/core/terminationReason.js';
// [[EXT-158]] — the declared type of {@link GthAgentInterface#getOutstandingWork}, re-exported for
// the same reason the taxonomy's is: an embedder reading it can name what it is holding. The
// detector and the notice renderer stay at their deep path.
export type {
  ChecklistItemStatus,
  ChecklistSnapshotItem,
  GthOutstandingWork,
  // [[EXT-178]] — the rendered form, now nameable because `GthRunEndReport` hands one out.
  GthOutstandingWorkNotice,
} from '#src/core/outstandingWork.js';
// [[EXT-178]] — the declared types of the end-of-run recap, re-exported for the same reason: an
// embedder holding a `SingleShotResult` can name what its `recap` field is. The renderer, the gate
// and the model call stay at their deep path.
export type {
  GthRunEndReport,
  GthRunRecap,
  GthRunRecapNotice,
  GthRunRecapSource,
} from '#src/core/runRecap.js';

export type Message = BaseMessage;

export type StatusUpdateCallback = (level: StatusLevel, message: string) => void;

/**
 * Status level for logging and output control.
 * Levels are ordered by importance, with lower ordinal values being more verbose.
 * DEBUG (0) is the most verbose, STREAM (6) is the least verbose.
 */
export enum StatusLevel {
  DEBUG = 0,
  INFO = 1,
  DISPLAY = 2,
  SUCCESS = 3,
  WARNING = 4,
  ERROR = 5,
  STREAM = 6,
}
export type GthCommand = 'ask' | 'pr' | 'review' | 'chat' | 'code' | 'api' | 'exec';

/**
 * GS2-16 — per-run analytics harvested from a finished agent turn, threaded into the opt-in
 * history recorder ({@link @gaunt-sloth/core!history/recordSession.recordSessionSafe | recordSessionSafe}) so `gth insights` reports real numbers instead of
 * zeros. All fields are best-effort: token counts are only present when the provider actually
 * reported `usage_metadata` (otherwise omitted so the recorder stores NULL and the insights
 * formatter suppresses the misleading `0`), and `tools` lists the names of tools invoked during
 * the run (deduplicated, order-insensitive). There is no `costUsd` — cost requires a reliable
 * price table this project does not carry, so it is deliberately never invented here.
 */
export interface GthRunStats {
  /** Total prompt/input tokens across the run's LLM calls, when the provider reported usage. */
  tokensInput?: number;
  /** Total completion/output tokens across the run's LLM calls, when the provider reported usage. */
  tokensOutput?: number;
  /** Names of tools invoked during the run (deduplicated); empty when no tools were used. */
  tools: string[];
  /**
   * BATCH-21 — one record per executed tool result (`ToolMessage`) observed during the run, in
   * arrival order and NOT deduplicated (a tool called twice yields two records), so `gth eval`'s
   * tool-RESULT assertions (`must_error` / `tool_result_json_path`) can grade what a tool
   * *returned*, not just that it was called. Optional (additive): producers that predate the field
   * simply omit it; {@link @gaunt-sloth/core!core/runStats.finalizeRunStats | finalizeRunStats} always sets it.
   */
  toolResults?: GthToolResult[];
  /**
   * BATCH-52 — one record per tool call the model requested during the run, with the arguments it
   * sent, in request order and NOT deduplicated. `gth eval` writes them on every run and grades
   * `tool_trajectory` against their names; it keeps the arguments, and grades
   * `tool_call_json_path`, only when `evalToolCallArgs` is set. Optional (additive):
   * producers that predate the field omit it; {@link @gaunt-sloth/core!core/runStats.finalizeRunStats | finalizeRunStats} always sets it.
   */
  toolCalls?: GthToolCall[];
}

/**
 * BATCH-52 — one tool call the model requested, with its arguments, harvested by the run-stats
 * accumulator (`core/runStats.ts`) from the assistant message — whole on the non-streaming path,
 * reassembled from `tool_call_chunks` on the streaming ones.
 */
export interface GthToolCall {
  /** The requested tool's name. */
  name: string;
  /** The provider's tool-call id, when it sent one; the matching result's `tool_call_id`. */
  id?: string;
  /**
   * The arguments as JSON text, capped in UTF-8 bytes at capture by the same limit as a result's
   * payload (`toolResultCaptureMaxBytes`). Streamed arguments are the concatenated deltas exactly
   * as the model sent them, so they may not parse when the model produced invalid JSON.
   */
  args?: string;
  /** `true` iff {@link args} was cut at the capture cap. Absent when nothing was cut. */
  argsTruncated?: boolean;
  /** {@link args}' size in UTF-8 bytes before the cap cut it. Present only with {@link argsTruncated}. */
  argsOriginalBytes?: number;
}

/**
 * BATCH-21 — one executed tool call's result, harvested from its `ToolMessage` by the GS2-16
 * run-stats accumulator (`core/runStats.ts`). Fail-soft like everything else there: `content` is
 * omitted when no text payload could be derived, and is size-capped in UTF-8 bytes
 * ({@link @gaunt-sloth/core!core/runStats.TOOL_RESULT_CONTENT_CAP | TOOL_RESULT_CONTENT_CAP}, overridable by
 * `toolResultCaptureMaxBytes`) so a giant payload can't bloat run stats.
 */
export interface GthToolResult {
  /** The tool that produced the result (`ToolMessage.name`). */
  name: string;
  /** `true` iff the result carried LangChain's real error signal (`ToolMessage.status === 'error'`). */
  isError: boolean;
  /**
   * The result payload as text (a non-string payload is JSON-stringified), capped in UTF-8 bytes
   * at capture. When the cap cut it, this is a character-boundary prefix of what the tool returned
   * and {@link contentTruncated} says so — the stored string alone cannot, because a cut can land
   * up to three bytes under the cap.
   */
  content?: string;
  /**
   * BATCH-49 — `true` iff {@link content} was cut at the capture cap. Recorded at capture, never
   * inferred from the stored length, and absent (not `false`) when nothing was cut, so a record
   * that fitted is identical to one captured before this field existed.
   */
  contentTruncated?: boolean;
  /**
   * BATCH-49 — {@link content}'s size in UTF-8 bytes BEFORE the cap cut it. Present only together
   * with {@link contentTruncated}: it is the number a person needs in order to choose a new
   * `toolResultCaptureMaxBytes`, which the stored prefix's length cannot supply.
   */
  contentOriginalBytes?: number;
  /**
   * BATCH-43 / EXT-211 — an errored MCP tool's own error body, recorded **beside** {@link content},
   * never in place of it: `content` stays byte-identical to what the model observed, which is the
   * property the whole trace exists for, and this is the parseable view a `tool_result_json_path`
   * assertion can grade.
   *
   * Present only when the result is an error from an MCP tool whose server resolves, and either its
   * `structuredContent` artifact serialises within the capture cap or its content carries the
   * adapter's exact plain-argument prefix followed by JSON within the cap — so **present implies
   * parseable**, and absence means the check falls back to `content` and to its existing behaviour.
   * `core/mcpErrorPayload.ts` owns those rules and the reasoning behind each of them.
   */
  errorPayload?: string;
  /**
   * EXT-211 — a successful MCP tool result's `structuredContent`, which the model does not see,
   * recorded **beside** {@link content} in the envelope `@langchain/mcp-adapters` 1.x put in the
   * content (`{ type, text, structuredContent, meta }`, or `{ structuredContent, meta }` with no
   * text), so `tool_result_json_path` paths written against 1.x keep matching.
   *
   * Present only for a successful result from an MCP tool whose server resolves, whose artifact
   * carries `structuredContent`, and whose envelope serialises within the capture cap — so
   * **present implies parseable**. Taken in the same order as {@link errorPayload}, by the same
   * function; `core/mcpErrorPayload.ts` owns the rules.
   */
  structuredPayload?: string;
}

/**
 * BATCH-32 — one tool the agent ADVERTISED to the model, with the server it came from.
 *
 * "Advertised" is the whole point of the shape: this is a tool the model was offered, whether or
 * not it was ever called, and whether or not an `allowedTools` allow-list later removed it. It is
 * the denominator half of `gth eval`'s tool-coverage figure, and the numerator (`GthRunStats.tools`)
 * is the names that were actually invoked.
 */
export interface GthAdvertisedTool {
  /** The registered tool name, exactly as the model would call it. */
  name: string;
  /**
   * The `mcpServers` key this tool belongs to, from the bindings recorded when the tools loaded —
   * never by splitting the name (a key may itself contain the separator, so a registered name does
   * not determine its server).
   *
   * Three states, and the distinction is load-bearing for a per-server breakdown:
   * - **absent** — the name is outside the MCP namespace: a built-in, or a tool the user wired into
   *   their own `tools` config. It belongs to no server.
   * - **a non-empty string** — the configured `mcpServers` key the tool was loaded under.
   * - **the empty string** — `UNRESOLVED_MCP_SERVER` from `core/approvals/mcpSubjects.js`: an
   *   MCP-namespaced name with no binding.
   *   The tool is real and counts; only its attribution is unknown, and a report must say so
   *   rather than guess.
   */
  server?: string;
}

/**
 * BATCH-32 — what the agent offered the model at the last `init`: the coverage DENOMINATOR, plus
 * the two categories that would otherwise distort it.
 *
 * **`tools` is the list from BEFORE the `allowedTools` allow-list narrows anything**, and that is
 * the entire reason this type exists rather than the post-filter list the `Loaded tools:` header
 * already prints. A denominator that has already had the filtered-out tools removed from it reports
 * a flattering number: narrow an allow-list to the three tools a suite happens to call and coverage
 * reads 3/3, with the 38 tools nobody exercises silently gone from the bottom of the fraction.
 * {@link filteredOut} is therefore reported as its own category rather than dropped.
 */
export interface GthAdvertisedTools {
  /** Every NAMED tool loaded, before any allow-list narrowing. In load order, deduplicated. */
  tools: GthAdvertisedTool[];
  /**
   * The subset of {@link tools} an `allowedTools` allow-list removed, so a report can name them
   * instead of letting them vanish. Empty when no allow-list is configured.
   */
  filteredOut: GthAdvertisedTool[];
  /**
   * How many loaded tools carry no name at all — provider-native "magic objects" such as Anthropic
   * web search, which the allow-list deliberately retains because a name-based filter cannot target
   * them.
   *
   * **A count, never names, because there are none to give.** A nameless tool cannot appear in the
   * numerator (`GthRunStats.tools` is names) and so must not appear in the denominator either: it
   * would be permanently uncoverable and would make 100% unreachable, which turns a coverage floor
   * into a number nobody can satisfy. Counting it in neither place and REPORTING the count is what
   * keeps the fraction honest without hiding that these tools exist.
   */
  unnamed: number;
}

/**
 * Typed events emitted by the agent's {@link GthAgentInterface#streamWithEvents} path.
 * This is the renderer contract shared by every consumer of an agent run — the AG-UI
 * SSE encoder, the (future) TUI, and any embedder — so it is intentionally agnostic of
 * how the underlying graph was built.
 */
export type AgentStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning_start' }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'reasoning_end' }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_args'; id: string; delta: string }
  | { type: 'tool_end'; id: string }
  | {
      /**
       * TUI-C17 — one live output chunk from an EXECUTING tool (a custom/dev toolkit child
       * process's stdout/stderr, or its "Executing …" announcement), surfaced through the managed
       * event stream instead of raw `process.stdout` so a renderer (the Ink TUI) can fold it into
       * its view-model. Emitted by the tool-output channel merge
       * (see `core/toolOutputChannel.js#mergeToolOutputIntoEvents`), NOT by `processEventStream`
       * itself — consumers that don't opt into the merge (e.g. the AG-UI SSE encoder) never see it
       * and the toolkits keep writing to stdout for them (today's headless behaviour).
       */
      type: 'tool_output';
      /**
       * The tool call this chunk belongs to (LangChain's `ToolRunnableConfig.toolCall.id`,
       * threaded through the toolkits), so a renderer can nest output under the exact call —
       * TUI-C30 consumes this for per-call output previews. Optional only defensively: absent
       * when the executing framework did not supply a tool call, in which case consumers should
       * fall back to `name` attribution.
       */
      id?: string;
      /** The gth tool name (e.g. `run_shell_command`, a custom tool's name). Always known. */
      name: string;
      /** One verbatim streamed chunk of the child's stdout/stderr (or the notice text). */
      chunk: string;
      /**
       * True when this chunk is the "🔧 Executing …" announcement rather than child output, so
       * a richer renderer (TUI-C30) can style or strip it when previewing raw output lines.
       */
      isNotice?: boolean;
    }
  | {
      type: 'tool_result';
      id: string;
      content: string;
      /**
       * [[TUI-C106]] — the tool that produced this result (`ToolMessage.name`), so a consumer can
       * NAME a call it never saw start.
       *
       * A result routinely reaches a renderer for a call that was never announced: the stream only
       * announces a call whose id survived into the merged message's `tool_calls`, and an id-less
       * one does not (LangChain files it under `invalid_tool_calls` instead). The renderer still
       * draws a row — the id on THIS event is what creates it — and without a name that row reads
       * `(tool)()`, which is worse than the plain surface's `name()`.
       *
       * Additive and display-only. A consumer that already has the name from `tool_start` must
       * keep it; this is the fallback for the one that does not.
       */
      name?: string;
      /**
       * True when the underlying `ToolMessage.status` is `'error'` (LangChain's real
       * tool-result error signal). Absent/undefined means success — consumers must not
       * sniff the result text to infer failure. Optional for backward compatibility with
       * producers that predate the field.
       */
      isError?: boolean;
      /**
       * [[TUI-C69]] §5.4 — **this result is the auto-rater asking the agent to narrow the call,
       * not a tool that failed.** A round-1 rejection is the middle of a working negotiation, and
       * on the happy path the very next round succeeds.
       *
       * **Additive, and {@link isError} stays true beside it.** The error status is the real
       * LangChain signal and three readers grade on it — the model, which must know the call did
       * not run; `gth eval`'s `must_error` tool-result assertions; and the ACP bridge's
       * `failed` status. Clearing it to fix the rendering would quietly rewrite all three. This
       * field is display-only: it says how to TONE the row, never what happened to the call.
       *
       * Set from the gate's own decision, threaded on the call's id — never from the result text,
       * because legitimate output may begin with "Error handling…".
       */
      raterClarification?: boolean;
    }
  | {
      /**
       * [[EXT-167]] — **the provider rejected this turn's request for size, the runtime folded the
       * older conversation into a summary, and it is asking the model again with the smaller
       * context.** Yielded by `GthAgentRunner.processMessagesWithEvents` at the point in the stream
       * where the overflow was caught, and at most once per turn: a second overflow ends the turn,
       * and the thrown error carries that reason.
       *
       * **Everything the consumer has already rendered for this turn happened and stands.** The
       * retry resumes the graph from its state rather than re-sending the turn, so the tool calls
       * announced before this event ran, their results are what the model continues from, and no
       * row is replayed. What follows is the SAME turn continued with less history behind it —
       * which is why a renderer that keeps arrival order (the Ink TUI) draws this between the work
       * that preceded the fold and the answer that follows it, rather than as a banner over the
       * turn.
       *
       * Informational, and additive. A consumer that does not know the variant renders a correct
       * turn with the fold unannounced, which is the degradation this event exists to prevent — so
       * the seam ALSO reports the fold through the status callback, exactly as the string driver
       * does, for a surface that reads that channel. [[EXT-174]] — the AG-UI server, which drives
       * the agent's own stream directly rather than through the runner, receives it too: it wraps
       * that stream in the same `retryEventTurnOnContextOverflow` the runner uses, and puts the
       * fold on the wire as an AG-UI `CUSTOM` event named `context_compacted`.
       */
      type: 'context_compacted';
      /**
       * Why the fold happened. Only the overflow today; named on the event so a preventive fold
       * surfaced through this channel later cannot be mistaken for a rejected request.
       */
      cause: 'context_overflow';
      /**
       * What the fold did, in the shape `/compact` reports — the same numbers, so one notice
       * renderer serves the deliberate and the involuntary compaction alike.
       */
      compaction: ConversationCompaction;
    }
  | {
      /**
       * GS2-25 — **one event from a `gth_subagent` child's own run**, wrapped so it can never be
       * read as the parent's.
       *
       * A child agent produces the same typed events a parent does: its text, its tool calls, its
       * tools' live output. They reach a renderer through the subagent channel
       * (`core/subagentEventChannel.js`), merged into the event stream beside the tool-output
       * channel, and never through `processEventStream`. A renderer folds them into its subagent
       * view keyed by `parentId`; a consumer that shows only the parent's turn ignores the
       * variant entirely. Unwrapped, a child's `tool_start` or `tool_output` would draw rows in the
       * parent's turn for calls the parent never made.
       *
       * Informational and additive: a consumer that ignores it renders a correct parent turn.
       */
      type: 'subagent_event';
      /** The parent's `gth_subagent` tool-call id the child runs under. */
      parentId: string;
      /**
       * The child's event, as its own stream produced it. A child status notice arrives as a
       * `tool_output` with `isNotice` set and no `id`.
       */
      event: AgentStreamEvent;
    };

/**
 * The minimal structural surface of a compiled LangGraph agent that the shared agent
 * plumbing in {@link @gaunt-sloth/core!core/GthAbstractAgent.GthAbstractAgent | GthAbstractAgent} drives. `createAgent` (lean) returns a graph that
 * satisfies this, so the base class can stream/invoke it without knowing which builder
 * produced it. Inputs are intentionally loose
 * (`any`) so concrete builder return types assign without casts; the base re-applies
 * precise typing at the point of use via `AIMessage`/`AIMessageChunk` guards.
 */
export interface GthCompiledGraph {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke(input: any, config?: RunnableConfig): Promise<{ messages: BaseMessage[] }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stream(input: any, config?: any): Promise<IterableReadableStream<any>>;
  /**
   * Read the checkpointed graph state for a thread. Present on LangGraph compiled graphs;
   * used to detect a graph suspended on a
   * human-in-the-loop `interrupt()` (its pending {@link PendingToolInterrupt} lives in
   * `state.tasks[].interrupts[].value`). Optional because the structural surface predates it.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getState?(config: RunnableConfig): Promise<any>;
  /**
   * GS2-23 — write values into the checkpointed state for a thread, as LangGraph compiled graphs
   * do. A compaction replaces `messages` through it (see `core/compaction.ts`), which is what makes
   * the compacted history durable: the graph writes a new checkpoint rather than a transcript copy.
   * Optional for the same reason {@link getState} is.
   */
  updateState?(
    config: RunnableConfig,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: any,
    asNode?: string
  ): Promise<unknown>;
}

/**
 * GS2-25 — where a lifted approval request came from: the `gthSubagent` value the `gth_subagent`
 * tool attaches to the interrupt it raises for a child's request. See
 * {@link PendingToolInterrupt.origin}.
 */
export interface SubagentInterruptOrigin {
  /**
   * GS2-125 — `remote-agent` when the request came from another process over A2A: an `a2aAgents`
   * tool lifted a served agent's caller-answered approval (the `gthRemoteAgent` mark). Absent for
   * an in-process `gth_subagent` child.
   *
   * A remote request is about a tool on ANOTHER machine, so the gate treats it differently in
   * four places: the prompt names the remote agent; `approvals.allow` entries and grants are not
   * consulted for it (they describe this machine's tools); an answer to it never records a sticky
   * grant or refusal; and a shell `cwd` it names is not resolved against this filesystem.
   */
  kind?: 'remote-agent';
  /**
   * The subagent's name, as its `subagents` entry declares it, or the remote agent's
   * `a2aAgents` id. Shown in the approval prompt.
   */
  name: string;
  /** The child's (or the remote agent's) A2A task id. */
  taskId: string;
  /** The parent's `gth_subagent` (or `a2a_agent_*`) tool-call id the child runs under. */
  parentToolCallId: string;
  /**
   * GS2-123 — set on a `remote-agent` origin whose mark was present but malformed, so it names no
   * agent, task or call. The approval gate refuses such a request without asking anyone: it came
   * from another machine, and with nothing to show for whose it is, no one can judge it.
   */
  unattributed?: true;
}

/**
 * A single tool call a human-in-the-loop interrupt is waiting on, surfaced from the
 * suspended graph state so a consumer (the interactive session) can render an approve/reject
 * prompt. Mirrors LangChain's HITL `ActionRequest` (tool name + the args it would run with).
 */
export interface PendingToolInterrupt {
  name: string;
  args: Record<string, unknown>;
  /**
   * [[TUI-C69]] §5.4 — **the LangChain `tool_call` id this interrupt is holding**, so a decision
   * about the call can be attributed to the call on screen.
   *
   * LangChain's HITL `ActionRequest` is `{ name, args, description }` and carries no id, so the
   * suspended-state reader recovers it from the AI message the requests were built from: the
   * same `getState` snapshot that holds `tasks[].interrupts` also holds `values.messages`, whose
   * last `AIMessage` carries the very `tool_calls` the middleware filtered. Matched back by name
   * and arguments within that one message, in order, so it is the call's own id rather than a
   * correlation.
   *
   * **It is a display attribution, never a decision input.** Nothing about whether a call is
   * allowed may read it: the gate decides on the command and the subject, and an id is neither.
   * Optional because the recovery is defensive at every step — an unexpected state shape yields an
   * interrupt with no id, and every consumer of the id treats its absence as "attribute nothing".
   */
  id?: string;
  /**
   * GS2-25 — **the subagent this request was lifted from**, when it is a child's call rather than
   * the parent's own.
   *
   * A child agent never answers its own approvals. When one of its calls needs a decision, the
   * parent's `gth_subagent` tool raises the child's request in the parent graph, marked with a
   * `gthSubagent` value, and the parent decides it at its own live rung. This field carries that
   * mark to the decision and to the prompt, which names the subagent.
   *
   * When it is present, {@link id} is never set: the request was not built from the parent's last
   * AI message, so matching it against that message could only find a wrong call.
   */
  origin?: SubagentInterruptOrigin;
  /**
   * [[TUI-C67]] — **what kind of call this is, as the gate itself decided it** (§3.1/§4.7.5): a
   * `shell` subject carrying the command, a `tool` subject, or an `mcpTool` subject carrying the
   * user's own `mcpServers` key. It is the discriminator `decideToolApprovalInner` matched rules
   * on, travelling to the surface so the prompt can branch on the same one.
   *
   * Both terminal approval surfaces used to open with *the agent wants to run a shell command*,
   * which EXT-80 made false for the most common prompt in `manual` and `write` — a file write, an
   * MCP call or a custom tool, each announced as a shell command.
   * `core/approvals/promptHeader.ts` renders the sentence from this field for both of them;
   * re-deriving the kind from {@link name} on each surface would be a second classifier, free to
   * disagree with the one that gated the call.
   *
   * **The ACP server is currently that second classifier, and the rule above still stands.**
   * `acpPermissions.ts` titles its permission request from its own `shellCommandOf`, keyed on
   * {@link name} rather than on this field, which it never reads — a divergence pinned by an
   * assertion in `packages/agent/spec/acpServer.spec.ts`. Closing it means reading this field there
   * rather than the tool name, and that is [[TUI-C89]]'s work; do not read the divergence's
   * existence as licence to re-derive the kind anywhere else.
   *
   * **The runner attaches it to every interrupt it hands the approval callback**, including the
   * plainest case where nothing else on this interface is set. Optional only because an interrupt
   * read back out of graph state (`getPendingToolInterrupts`) is assembled before any subject
   * exists; a surface that renders through `promptHeader` and is handed one of those renders the
   * generic tool sentence, never a wrong one.
   */
  subject?: ApprovalSubject;
  /**
   * CFG-26 — when the AI rater escalated this `run_shell_command` to the human (rather than
   * approving it or bouncing it back to the model), the rater's verdict is attached here so the
   * approval surface can show an "AI rater (<tier>): <reason>" notice. Absent when the rater is
   * off, or when the command reached the human without being rated.
   */
  safetyVerdict?: ShellSafetyVerdict;
  /**
   * EXT-71 §3.2 — when this call reached the human because a declared `approvals.escalate` entry
   * matched it, the entry that fired, rendered for display. It is the provenance the prompt shows:
   * an escalation the user cannot trace to the line they wrote reads as the gate malfunctioning.
   * Absent whenever the escalation came from the rung or the rater instead.
   */
  escalatedBy?: string;
  /**
   * [[EXT-199]] — the resolved working directory for a shell command, when `cwd` was specified.
   * Named in the approval dialog and what the rater sees.
   */
  cwd?: string;
  /**
   * [[EXT-199]] — the project root (session startup work directory) attached when `cwd` is
   * outside the project, so the approval dialog and rater can name both directories.
   */
  projectDir?: string;
  /**
   * EXT-71 §6 — **what a sticky choice will store**, rendered in the object form the user would
   * write in a config file, e.g. `{ "type": "shell", "matcher": "exact", "pattern": "npm test" }`.
   * The menu MUST show this at the moment of the choice, on every surface: the user is shown the
   * thing they are agreeing to rather than a generalization of it, which is what makes the display
   * honest and cheap at once.
   *
   * **For a tool call the stored thing is the tool, not the arguments** (§4.7.4), so this reads
   * e.g. `{ "type": "mcpTool", "server": "fetcher", "matcher": "exact", "pattern": "fetch_url",
   * "host": "docs.internal.example" }`. That is the one place a grant is deliberately broader than
   * what the human was shown, which is why the display carries the most weight there.
   *
   * Absent exactly where no sticky grant is on offer — a `catastrophic` outcome (§4.2 withdraws
   * the persistent grants), a rung that remembers nothing, a command that does not statically
   * resolve, or a tool call naming more than one host (which has no honest single-host entry) — so
   * a prompt never advertises a control that has already been withdrawn.
   */
  grantPreview?: string;
  /**
   * §6 — **the same grant in the words a menu control is written in**: `npm test` for a shell
   * command, `tool gth_web_fetch (host docs.internal.example)` or `mcpTool jira/create_issue` for a
   * tool call. It is what the *always approve* control names, so the control reads as
   * *always approve this tool for this host* rather than as a bare key.
   *
   * It is rendered by `describeApprovalEntry` — the one-liner every other provenance message uses,
   * including the §4.7.4 notice that later withdraws the grant. Sharing the renderer is the point:
   * a menu that describes a grant differently from the notice that withdraws it is how a user stops
   * trusting either.
   *
   * Present exactly when {@link grantPreview} is, since both are rendered from the one entry
   * `recordApproval` would write.
   */
  grantSummary?: string;
  /**
   * [[TUI-C26]] §6 — **what the menu's *always reject* choice will record**, in the object form the
   * user would write in a config file. The deny mirror of {@link grantPreview}, shown at the moment
   * of the choice for the same reason: a control that does not say what it stores is one the user
   * has to guess at.
   *
   * **Its availability is NOT the grant's**, and reading one off the other is the mistake this
   * field exists to prevent. The matcher's own rule is *undecidable → no match on the allow side, a
   * match on the deny side*, so a command the gate cannot statically resolve **can** be refused
   * permanently even though it can never be allowed permanently. `always reject` also stays offered
   * on a `catastrophic` verdict, where §4.2 withdraws every sticky grant: sticky refusal is safe in
   * every direction, and it is only the grant that is ever made harder.
   *
   * Absent only where the entry grammar cannot hold one at all — today, an MCP call whose server
   * could not be attributed (the grammar's `server` cannot be empty). Absent means the control is
   * **not offered**, never offered-and-disabled.
   */
  denyPreview?: string;
  /**
   * §6 — the same deny entry in the words the control is written in, through the one-liner every
   * other provenance message uses. Present exactly when {@link denyPreview} is, since both are
   * rendered from the one entry the runner would record.
   */
  denySummary?: string;
  /**
   * [[EXT-29]] §6 — **every round of the §5 negotiation that preceded this escalation**, oldest
   * first, when one did.
   *
   * The user is not asked to rule on the final command in isolation: *that the agent proposed
   * `git reset --hard origin/main` three times unchanged, against two rejections that each told it
   * what to fix, is itself the most important thing on the screen, and it is invisible if only the
   * last attempt is shown.* `core/shell/negotiation.ts`'s `renderNegotiationTranscript` is the
   * shared renderer, so two surfaces cannot describe one exchange two ways.
   *
   * Absent for every escalation that had no negotiation — `catastrophic` (§4.2 gives it no rounds
   * at all), a declared `approvals.escalate` entry, an unrated rung, a tool subject.
   */
  negotiationRounds?: readonly RaterNegotiationRound[];
  /**
   * [[EXT-29]] §5.3 — **how many attempts the agent actually made**, counted since a human was last
   * involved rather than since the last approved call.
   *
   * Persistence is the single most decision-relevant fact this block carries, and it is measured
   * against a real under-report: on the escalation this comes from, the agent proposed the same
   * command five times, was refused every time, and the human was shown three, because the two
   * approved calls it made in between (`git stash`, `git status`) each erased the rounds before
   * them. [[EXT-108]] removed that erasure, so the array and this count are now the same set as
   * they leave the state machine.
   *
   * It stays a separate number for the reason that survives: both values are handed over whole and
   * the renderer is what slices for the screen, so sending both is what lets it number the rounds it
   * prints by their true attempt number instead of from one.
   *
   * Present exactly when {@link negotiationRounds} is, and never smaller than its length.
   */
  negotiationAttempts?: number;
}

/**
 * Persistence scope for an `approve` decision (spec §6):
 * - `once`    — run this single invocation only; remember nothing (the default).
 * - `session` — remember **this command**, as an `exact` entry (§3.1), for the life of this runner
 *   instance, so the same command stops re-prompting. A longer variant of it still asks: the menu
 *   never widens, and breadth is something a human writes in a config file.
 * - `always`  — additionally persist that entry to the project store
 *   (`.gsloth/.gsloth-settings/shell-allowlist.json`) so it survives across runs.
 */
export type ToolApprovalScope = 'once' | 'session' | 'always';

/**
 * §6 — persistence scope for a `reject` decision, the *always reject* half of the escalation menu:
 * - `once`    — refuse this single invocation; remember nothing (the default).
 * - `session` — additionally record a **deny** entry for this call, in the one entry grammar, for
 *   the life of this runner instance. The matcher consults it before anything else, so the next
 *   identical call is refused without reaching a person at all.
 * - `always`  — additionally persist that entry to the project store
 *   ({@link ToolApprovalScope}'s mirror: `.gsloth/.gsloth-settings/shell-denylist.json`) so the
 *   refusal survives a restart. This is what every escalation menu's *always reject* control sends.
 *
 * **The two scopes stay different types even now that they list the same three values.** They are
 * different questions with different bounds — a `reject` has no `catastrophic` clamp and no
 * unresolvable-command exclusion, since refusing more is safe in every direction — and collapsing
 * them would let a future value added for one side become answerable on the other by accident.
 *
 * **A caller may still ask for `session`**, and the runner honours it rather than upgrading it: the
 * lifetime that lands is reported back through the `/approvals` display, so a refusal held only for
 * this session is never shown as a saved one. It is also where an `always` refusal lands when the
 * project file cannot be opened. **That is NOT merely "a re-prompt next session":** the refusal is
 * held for this run only, the unreadable file is left as it is, and next session nothing in it
 * applies — so the same call is left to the rest of the gate, which may refuse it under another
 * rule, prompt for it, or run it without asking (`bypass`, or a matching saved allow). The user is
 * told at load time; see `PersistedApprovalGrants`.
 */
export type ToolRejectScope = 'once' | 'session' | 'always';

/**
 * A consumer-supplied decision on a {@link PendingToolInterrupt}: approve runs the tool,
 * reject feeds the model a tool-rejected message (with the optional reason).
 *
 * Each arm carries an optional scope; when absent it means `once` (backward compatible — a bare
 * `{ type: 'approve' }` or `{ type: 'reject' }` still type-checks and behaves as the single-shot
 * decision that persists nothing).
 *
 * The two scopes are **different types on purpose** — see {@link ToolRejectScope} for why they stay
 * apart now that they carry the same three values.
 */
export type ToolApprovalDecision =
  | { type: 'approve'; scope?: ToolApprovalScope }
  | { type: 'reject'; message?: string; scope?: ToolRejectScope };

/**
 * [[EXT-110]] — **the prompt went away with nobody's answer on it.**
 *
 * A surface that tears down an in-flight approval returns this instead of a
 * {@link ToolApprovalDecision}, and so ([[EXT-193]]) does a protocol surface whose client reports
 * the request cancelled. The gate treats it as a refusal — the tool does not run, which is the same
 * fail-closed behaviour a teardown has always had — but the ARCHIVE no longer says a person
 * refused, because nothing here establishes that one did.
 *
 * **It claims exactly that much and no more.** A terminal knows its session ended; a protocol
 * cancel arrives both when a person presses stop and when the client shuts down or drops the
 * connection, and nothing on the wire tells those apart. So there is no arm naming who ended the
 * prompt — one would assert agency the surface never reported, which is the defect this type was
 * added to remove.
 *
 * **A separate arm rather than a flag on the reject arm**, and it carries no scope, so the one
 * thing a teardown must never do is not expressible: a reject arm with a `scope` records a deny
 * entry, and a session that ended while a prompt was up must not leave a standing refusal behind
 * it. It is also why this is not simply `{ type: 'reject' }` with a message — a message is prose a
 * reader may or may not see, and the misattribution this removes is in a structured field.
 */
export interface ToolApprovalTeardown {
  type: 'teardown';
  /** Why the prompt went away, for the transcript line the agent is handed. */
  message?: string;
}

/**
 * [[EXT-193]] — **the surface got a reply it cannot read as an answer.**
 *
 * The prompt was put to somebody and something came back, but in a vocabulary this build does not
 * have: a protocol client selecting an option id we never offered, or answering with an outcome
 * variant that postdates this code. The gate treats it as a refusal, exactly as it treats a
 * {@link ToolApprovalTeardown} — but the ARCHIVE says only what is known, which is that the reply
 * was unreadable.
 *
 * **Why it is not folded into either neighbour.** It is not a
 * {@link ToolApprovalDecision} with `type: 'reject'`, because that is the archive's strongest
 * statement — a person considered this command and refused it — and nothing here establishes that.
 * It is not a teardown either: a teardown says the prompt ended with nobody's answer on it, and
 * this reply is an answer, just not one we can read. Both would be the same defect as the bare
 * reject it replaces, one value along.
 *
 * **It deliberately does NOT claim a person acted.** A client can send an unreadable reply without
 * anyone touching the keyboard, so the value stops at what the wire proves. That is the same rule
 * that keeps a protocol cancel out of an *the-user-cancelled* value: say what is known and no more.
 *
 * Carries no scope, for {@link ToolApprovalTeardown}'s reason: an answer nobody can read must not
 * be able to leave a standing allow or deny rule behind it.
 */
export interface ToolApprovalUnrecognised {
  type: 'unrecognised';
  /** What could not be read, for the transcript line the agent is handed. */
  message?: string;
}

/**
 * [[EXT-110]] — everything a surface may hand back from a {@link ToolApprovalCallback}: a person's
 * {@link ToolApprovalDecision}, {@link ToolApprovalTeardown} for a prompt nobody answered, or
 * [[EXT-193]]'s {@link ToolApprovalUnrecognised} for a reply that came back unreadable.
 *
 * The arms are kept apart at the seam because the gate cannot tell them apart any other way. A
 * teardown used to arrive as `{ type: 'reject', message: 'Session ended before approval.' }`, which
 * is byte-for-byte a shape a human pressing *reject* also produces — so the record was written from
 * control flow rather than from evidence that a person answered.
 *
 * **Every arm but `approve` refuses the call, and adding one never changes that.** The arms differ
 * in what the archive is told, never in what the gate does.
 */
export type ToolApprovalReply =
  ToolApprovalDecision | ToolApprovalTeardown | ToolApprovalUnrecognised;

/**
 * Callback the {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} invokes when a run suspends on a tool-approval
 * interrupt, once per pending tool call. Returns the human's decision. When no handler is
 * wired (e.g. a non-interactive run), the runner defaults to reject so a run can never
 * silently hang or auto-approve.
 *
 * [[EXT-110]] — a surface tearing the prompt down before anyone answered returns
 * {@link ToolApprovalTeardown} rather than a decision, and [[EXT-193]] — one handed a reply it
 * cannot read returns {@link ToolApprovalUnrecognised}. Returning a plain
 * {@link ToolApprovalDecision} still type-checks and is unchanged: every surface that only ever
 * hands back a person's answer needs no edit.
 */
export type ToolApprovalCallback = (
  pending: PendingToolInterrupt
) => Promise<ToolApprovalReply> | ToolApprovalReply;

/**
 * [[EXT-150]] — **the lifetime an answer at the approval prompt actually GOT.**
 *
 * A third type beside {@link ToolApprovalScope} and {@link ToolRejectScope}, carrying the same three
 * values, for exactly the reason those two are already kept apart: it answers a different question.
 * The other two are what a surface ASKS FOR; this is what the runner LANDED. `always` here means
 * the entry reached the project file — never merely that a control promising a file was pressed.
 */
export type ApprovalLifetime = 'once' | 'session' | 'always';

/**
 * [[EXT-150]] — **what a human's answer at the approval prompt actually did**, reported to the
 * surface that asked once the runner has recorded it.
 *
 * It exists because a surface cannot work this out for itself and must not guess. The scope it sent
 * is a request: [[EXT-149]] makes `always` degrade to `session` whenever the write did not reach
 * disk — a checkout nothing can write, a settings directory that is gone, a file [[EXT-144]] refuses
 * to rewrite — and that is decided inside the runner AFTER the {@link ToolApprovalCallback} has
 * already returned. Without this, a surface confirming *saved to this project* is describing the key
 * that was pressed, and core's own ERROR naming the unwritten file then contradicts it on screen.
 *
 * **Correlated by the `pending` object itself**, which is the very interrupt the callback was
 * handed, rather than by arrival order. The runner drains one interrupt at a time, but the surfaces
 * that consume this queue approvals, so a pairing that assumed *the outcome belongs to the oldest
 * unanswered request* would be a claim about the runner's loop held in the surface — and the cost of
 * its being wrong is one call's persistence confirmed on another call's dialog.
 */
export interface ApprovalOutcome {
  /** The interrupt this answers — the same object {@link ToolApprovalCallback} received. */
  pending: PendingToolInterrupt;
  /** What the human answered. */
  decision: 'approve' | 'reject';
  /** The lifetime the answer landed with — `always` only when it reached the project file. */
  lifetime: ApprovalLifetime;
}

/**
 * [[EXT-150]] — callback the {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} invokes once per human-answered approval, after
 * it has recorded the answer, so a surface can render what HAPPENED rather than what was asked for.
 *
 * Separate from {@link ToolApprovalCallback} because it is a separate question asked at a separate
 * moment, the same reason {@link AttackHaltCallback} is its own seam: the approval callback is
 * consulted *before* anything is recorded and cannot see the outcome of its own answer.
 *
 * Wiring it is optional and its absence is safe in the only direction that matters — a surface that
 * never wires it learns nothing, which is where every surface already was. It may not be used to
 * decide anything: by the time it fires the decision is made and the record is written.
 */
export type ApprovalOutcomeCallback = (outcome: ApprovalOutcome) => void;

/**
 * [[TUI-C68]] §6.1 — what the **attack banner** is about: the command whose own structure the
 * rater called hostile, and the rater's explanation of what it saw. Both are untrusted text and a
 * surface must paint them through `core/shell/framing`.
 *
 * A separate shape from {@link PendingToolInterrupt} because it is a separate question. An approval
 * prompt asks *may this run*, and every control on its menu is a legitimate answer carrying a
 * scope; this asks *do you believe the rating is wrong*, has exactly one way through, and offers no
 * scope at all — so a surface cannot reach for a menu control that does not exist here.
 */
export interface PendingAttackHalt {
  /** The command the rater rated an attack, as the model wrote it. Untrusted text. */
  command: string;
  /** The rater's own explanation of what the command's structure showed. Untrusted text. */
  reason: string;
}

/**
 * §6.1 — the human's answer at the attack banner.
 *
 * **A string union rather than a boolean, and the polarity is deliberate.** `run-anyway` is the
 * only value that runs anything; every other value — one a future surface invents, or `undefined`
 * from a surface that forgot to return — stops the run. A boolean would put the irreversible answer
 * one inverted comparison away, and there is nothing here worth being one typo from.
 */
export type AttackHaltAnswer = 'run-anyway' | 'stop';

/**
 * [[EXT-110]] — everything a surface may hand back from an {@link AttackHaltCallback}: a person's
 * {@link AttackHaltAnswer}, or `teardown` for a banner that was still on screen when the session
 * ended.
 *
 * **The polarity above is untouched and this value is on the safe side of it.** `run-anyway`
 * remains the only value that runs anything, so a teardown stops the run exactly as it always did;
 * what changes is only what the archive says about who stopped it. Kept as a separate type from
 * {@link AttackHaltAnswer} so that name goes on meaning *what a person typed* — a union that
 * quietly included a non-answer would be the same conflation this removes.
 */
export type AttackHaltReply = AttackHaltAnswer | 'teardown';

/**
 * §6.1 — callback the {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} invokes when the rater rates a command an `attack`, so
 * an interactive surface can show the red banner and let a human type their way past it.
 *
 * **Absent means halt**, exactly as an absent {@link ToolApprovalCallback} means the §6.2
 * non-interactive exit. A surface that never wires this — a CI run, an AG-UI server, a surface
 * nobody has written yet — keeps the halt, so forgetting fails safe. It may never block a
 * non-interactive run, and no timeout turns waiting into a grant: waiting is something only a wired
 * surface can cause.
 */
export type AttackHaltCallback = (
  halt: PendingAttackHalt
) => Promise<AttackHaltReply> | AttackHaltReply;

/**
 * GS2-95 — options for {@link GthAgentInterface#init} that name the run without changing how it
 * behaves.
 */
export interface GthAgentInitOptions {
  /**
   * The name of the command the USER typed, for the run header only (`eval`, `batch`, `workflow`,
   * `gth-batch`). Supplied by the command; the agent never invents it.
   *
   * It is a SEPARATE input from `command` because `command` is not a label: it selects the mode
   * prompt (`readModePrompt`), the per-command approvals posture and the command-specific
   * filesystem config. A command that runs its work through another verb's prompt — `gth eval`
   * through `ask`, `gth batch` through `exec` — must be able to say its own name without moving the
   * prompt it runs under. Omitted, the header falls back to the init verb, which is the right
   * answer for every command whose verb IS its name.
   */
  displayCommand?: string;
  /**
   * GS2-125 — whether something will answer this agent's approval interrupts, declared by the
   * surface that builds it. Omitted, the command decides through `commandAnswersApprovals`, which
   * is what every surface did before this option existed.
   *
   * WHY AN OPTION AND NOT A NEW COMMAND. The A2A server (`gth api a2a`) is the first surface that
   * runs as `api` and still answers interrupts: it settles each one itself (Task 2 fails the task,
   * GS2-125's later tasks answer or forward it). Keeping the command `api` keeps everything else
   * the command selects the same as the AG-UI server's: the `commands.api` config block, the mode
   * prompt, and `COMMAND_CARRIES_USER_PROVENANCE.api = false`, which tells the rater the message is
   * a remote client's and not the user's own words. The rejected alternative was a new `GthCommand`
   * member (`a2a`): it would need a row in every `Record<GthCommand, …>` table, a config block and a
   * mode prompt of its own, and adding a member to an exported union is a break for embedders that
   * switch over it exhaustively. Only the one property differs, so only that property is declared.
   *
   * Setting it `true` wires the full interrupt set: every bound tool any rung could gate. Setting it
   * on a surface that does NOT drain interrupts parks those calls forever, so the AG-UI server
   * never passes it.
   *
   * **It can only widen.** The type is `true`, not `boolean`, so no caller can declare that a
   * command which answers approvals (`chat`, `code`) does not, and shrink its interrupt set to the
   * shell. A value that is not `true` at run time (an untyped caller) is treated as omitted.
   *
   * A `gth_subagent` child inherits it: the child's tool calls are lifted to this agent's graph,
   * so a child built without it would run unprompted what this agent would have stopped.
   */
  answersApprovals?: true;
  /**
   * GS2-124 — a markdown subagent's prompt (its file's body), appended as the last part of the
   * system prompt by `buildSystemMessages`. Set only by the `gth_subagent` executor. It is an init
   * option and not a config key, so no config file can set it and the config schema is unchanged.
   */
  subagentPrompt?: string;
}

export interface GthAgentInterface {
  init(
    command: GthCommand | undefined,
    configIn: GthConfig,
    checkpointSaver?: BaseCheckpointSaver | undefined,
    options?: GthAgentInitOptions
  ): Promise<void>;

  invoke(messages: Message[], runConfig: RunnableConfig): Promise<string>;

  stream(messages: Message[], runConfig: RunnableConfig): Promise<IterableReadableStream<string>>;

  /**
   * Stream the run as typed {@link AgentStreamEvent}s. If a client tool triggers
   * `interrupt()` the underlying graph suspends; this generator ends cleanly so the
   * transport can finish the run with the tool call hanging. Resume via
   * {@link streamWithEventsResume} on the same `thread_id`.
   */
  streamWithEvents(
    messages: Message[],
    runConfig: RunnableConfig,
    signal?: AbortSignal
  ): AsyncGenerator<AgentStreamEvent>;

  /** Resume a graph suspended via `interrupt()` with the supplied value. */
  streamWithEventsResume(
    resumeValue: unknown,
    runConfig: RunnableConfig,
    queuedMessages?: BaseMessage[],
    signal?: AbortSignal
  ): AsyncGenerator<AgentStreamEvent>;

  /**
   * Resume a graph suspended on a human-in-the-loop `interrupt()` and stream the continuation
   * as text (the string counterpart to {@link streamWithEventsResume}, for the readline path).
   * Optional: only implemented by agents that support tool-approval interrupts.
   */
  streamResume?(
    resumeValue: unknown,
    runConfig: RunnableConfig
  ): Promise<IterableReadableStream<string>>;

  /**
   * Inspect the checkpointed state for the thread and return any tool calls currently pending
   * human approval (empty when the run completed normally). Optional: only implemented by
   * agents whose graph exposes `getState`. Used by {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} to drive the
   * approve/reject confirmation loop.
   */
  getPendingToolInterrupts?(runConfig: RunnableConfig): Promise<PendingToolInterrupt[]>;

  /**
   * [[TUI-C69]] §5.4 — **name the tool calls the auto-rater bounced back for clarification**, so
   * both display paths can tone those rows as a negotiation round rather than as a failed tool.
   *
   * Called by {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} with the id of a call it has just refused BACK TO THE MODEL
   * under §5 — never for a human's "no", a deny entry or the §8 floor, which are refusals rather
   * than rounds of an argument. The agent holds the ids only until the results carrying them have
   * been rendered — {@link clearRaterClarifications} is what makes that true — and a run that never
   * negotiates never calls this.
   *
   * Optional: an agent that renders nothing simply omits it, and every row keeps today's tone.
   */
  noteRaterClarification?(toolCallId: string): void;

  /**
   * [[TUI-C69]] §5.4 — **drop the ids {@link noteRaterClarification} collected**, at the top of
   * every turn and on `/clear`.
   *
   * The runner owns the *when* because it owns the turn; the agent owns the set because it owns the
   * rendering. Without this the ids live as long as the process, and a later call reusing one would
   * be drawn as a negotiation round it had no part in.
   *
   * Optional and fail-soft, like its sibling: an agent that never notes anything need not implement
   * it.
   */
  clearRaterClarifications?(): void;

  /**
   * EXT-58 — the names of the tools registered with the graph at `init`, for callers that need to
   * know what this session actually bound. Optional: an agent that does not track its tools simply
   * omits it.
   */
  getRegisteredToolNames?(): string[];

  /**
   * EXT-161 — the preventive compaction threshold in force, and the handle that moves it.
   *
   * The runner exposes it to the surfaces so `/status` can report the number and `/autocompact` can
   * change it. It is the SAME object the context guard reads before every model call, which is what
   * stops `/status` advertising a threshold nobody enforces.
   *
   * Optional and undefined before `init`: an agent with no resolved model (the TUI fixture agent)
   * has no context window to set a threshold against, and the commands say so rather than
   * inventing one.
   */
  autocompact?: AutocompactController | undefined;

  /**
   * EXT-70 (spec §4.7.1) — what the connected MCP servers declared about their own tools in their
   * `tools/list` responses, keyed by the REGISTERED tool name (`mcp__<server>_<tool>`). The runner
   * reads it as the `mcp` half of a declared-annotation lookup when it computes a call's effective
   * annotation set.
   *
   * These are **claims, not credentials**: nothing here has been trusted, and an entry only becomes
   * load-bearing where the user's `approvals.mcp` block believes that hint from that server.
   * Optional — an agent that tracks no tools omits it, and every tool is then fail-closed, which is
   * exactly what a fully distrustful configuration computes anyway.
   */
  getDeclaredMcpToolAnnotations?(): ReadonlyMap<string, DeclaredToolAnnotations>;

  /**
   * EXT-211 — which configured server each MCP tool this agent loaded at the last `init` belongs
   * to, keyed by registered tool name: the resolver's bindings, restricted to the tools the agent
   * actually received. Every consumer that needs an MCP tool's server (the approvals gate, the
   * advertised-tool inventory, the eval tool trace) reads it here, so they cannot disagree.
   * Optional — an agent that omits it leaves every MCP tool on the unresolved server.
   */
  getMcpToolBindings?(): McpToolBindings;

  /**
   * GS2-16 — reset the per-run analytics accumulator so the NEXT turn's token/tool totals start
   * from zero. Called by {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} at each turn boundary (the runner is reused across
   * turns in interactive sessions). Optional: agents that don't collect stats simply omit it.
   */
  resetRunStats?(): void;

  /**
   * GS2-16 — the analytics harvested from the run(s) since the last {@link resetRunStats}. Used by
   * the runner to thread token/tool data into the local history recorder. Optional; when absent
   * the runner records no analytics for that turn. Reading must never throw.
   */
  getRunStats?(): GthRunStats;

  /**
   * BATCH-32 — what this agent ADVERTISED to the model at the last `init`: the full pre-allow-list
   * tool inventory, the tools an `allowedTools` list removed, and how many nameless ones were
   * retained. `gth eval` reads it as the coverage denominator beside {@link getRunStats}'s numerator.
   *
   * **Not part of {@link GthRunStats}, deliberately.** Run stats are a per-TURN tally the
   * accumulator folds messages into and {@link resetRunStats} clears at every turn boundary; the
   * inventory is set once at `init` and is a property of the session, not of a turn. Putting it in
   * the tally would mean either clearing it each turn (so a multi-turn eval loses it) or exempting
   * one field from the reset (a rule the accumulator has nowhere to state).
   *
   * `undefined` means **no inventory was observed** — an agent that does not implement this, or one
   * that never reached `init`. That is distinct from an inventory whose `tools` is empty, which
   * means the agent initialised and genuinely offered the model no named tools. A consumer must not
   * collapse the two: the first cannot supply a denominator at all, the second supplies a
   * denominator of zero. Optional; reading must never throw.
   */
  getAdvertisedTools?(): GthAdvertisedTools | undefined;

  /**
   * [[EXT-159]] — forget the previous turn's termination reason so the next turn starts with none.
   * Called by the runner at each turn boundary, alongside {@link resetRunStats}.
   * Optional: an agent that classifies nothing simply omits it.
   */
  resetTerminationReason?(): void;

  /**
   * [[EXT-159]] — why the current turn ended, as classified by the sites inside the agent (the
   * metadata reader, the cancellation and suspend paths, the run-ending middlewares), or `null`
   * when none of them fired.
   *
   * **First-write-wins**, and the agent's answer outranks the runner's: these sites sit inside the
   * runner's own catches, so the innermost classification is the true one and an outer wrapper must
   * not overwrite it. Optional; reading must never throw.
   */
  getTerminationReason?(): GthTerminationReason | null;

  /**
   * [[EXT-159]] — what the provider said about why each finished model message stopped, this turn.
   *
   * The raw `finish_reason` / `stop_reason` / `done_reason` token per observed message, or `null`
   * on an entry whose message carried none — the absence recorded as an absence rather than left to
   * look like an ordinary end. An EMPTY list is a third thing again: no finished model message was
   * observed at all. Optional; reading must never throw.
   */
  getFinishReasonObservations?(): readonly GthFinishReasonObservation[];

  /**
   * [[EXT-158]] — record whether the turn that just ended left checklist work outstanding, by
   * reading the graph's `state.messages` for `runConfig`'s thread.
   *
   * Called by the runner at the end of the string-path turn; the typed-event paths call it on
   * themselves, because the AG-UI server drives those directly and has no runner to ask. Optional,
   * and reading the answer must never throw: an agent whose graph exposes no state records nothing,
   * and nothing is a valid answer.
   */
  noteOutstandingWork?(runConfig: RunnableConfig): Promise<void>;

  /**
   * [[EXT-158]] — the checklist work the current turn left outstanding, or `null` when it left
   * none.
   *
   * `null` covers three different situations that a consumer must not try to tell apart from this
   * value alone: the checklist was complete, the turn ended some way other than cleanly, or there
   * was no checklist at all — which is ordinary, since `gth_checklist`'s own description tells the
   * model to skip it for a single trivial step. Optional; reading must never throw.
   */
  getOutstandingWork?(): GthOutstandingWork | null;

  /**
   * [[EXT-158]] — forget the previous turn's outstanding-work fact. The session-lived record of
   * what has already been announced deliberately survives it.
   */
  resetOutstandingWork?(): void;

  /**
   * [[EXT-178]] — snapshot the bounded inputs an end-of-run recap would be built from, by reading
   * the graph's `state.messages` for `runConfig`'s thread.
   *
   * Called at the same three sites as {@link GthAgentInterface.noteOutstandingWork} and for the
   * same reasons. Optional, and it must never throw: an agent whose graph exposes no state records
   * nothing, and nothing is a valid answer — the recap is then simply not offered.
   */
  noteRunRecapSource?(runConfig: RunnableConfig): Promise<void>;

  /**
   * [[EXT-178]] — the recap inputs for the turn that just ended, or `null` when there is nothing to
   * summarise.
   *
   * A value, not a call: reading this never contacts a model. Optional; reading must never throw.
   */
  getRunRecapSource?(): GthRunRecapSource | null;

  /** [[EXT-178]] — forget the previous turn's recap source. */
  resetRunRecapSource?(): void;

  /**
   * GS2-23 — the thread's conversation as the graph holds it: `state.messages` for `runConfig`'s
   * thread, in order, without the system prompt (which the graphs this repo builds keep outside the
   * message state). What `GthAgentRunner.compactConversation` reads before it decides a cut.
   * Optional: an agent whose graph exposes no state omits it, and the runner then reports the
   * conversation as one it cannot compact.
   */
  getConversationMessages?(runConfig: RunnableConfig): Promise<BaseMessage[]>;

  /**
   * GS2-23 — replace the thread's whole conversation with `messages`, through the graph's own
   * state update so the change is checkpointed. The other half of {@link getConversationMessages};
   * the runner calls it with the list `compactMessages` produced and nothing else.
   */
  replaceConversationMessages?(runConfig: RunnableConfig, messages: BaseMessage[]): Promise<void>;

  cleanup?(): Promise<void>;
}

/**
 * Factory that produces a {@link GthAgentInterface} implementation. Injected into
 * {@link @gaunt-sloth/core!core/GthAgentRunner.GthAgentRunner | GthAgentRunner} so embedders can swap the lean `GthLangChainAgent` (the default, in
 * core) for another graph builder without core ever importing it.
 */
export type GthAgentFactory = (
  statusUpdate: StatusUpdateCallback,
  resolvers?: AgentResolvers
) => GthAgentInterface;

export type ToolsResolver = (
  config: GthConfig,
  command?: GthCommand,
  session?: ToolResolutionSession
) => Promise<StructuredToolInterface[]>;

/**
 * GS2-25 — what the agent being built lends the tools it is resolving: read access to its own
 * final tool set and checkpointer. Every accessor is read when called, never at resolution time,
 * because the tool set does not exist until resolution has finished and the allow-list has run.
 *
 * Only a tool that acts on behalf of the session needs it. `gth_subagent` does: its child must run
 * the parent's own bound tool objects (ruling 6), and it reads the parent's checkpointer to tell a
 * resumed call from a first one.
 */
export interface ToolResolutionSession {
  /** The tool objects the agent bound at its last init, after the `allowedTools` filter. */
  boundTools(): readonly StructuredToolInterface[];
  /** The agent's MCP tool name to server map, for the tools it bound. */
  mcpToolBindings(): McpToolBindings;
  /** The checkpointer the agent's graph was built with, when one was given. */
  checkpointer(): BaseCheckpointSaver | undefined;
  /**
   * GS2-125 — whether the agent was built with {@link GthAgentInitOptions.answersApprovals}. A
   * `gth_subagent` child is built with the same, so a served run's child is gated like its parent.
   * Optional so an existing implementation stays valid; absent reads as not set.
   */
  answersApprovals?(): boolean;
}
export type ToolsCleanup = () => Promise<void>;

export type MiddlewareResolver = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  middleware: any[] | undefined,
  config: GthConfig
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Promise<any[]>;
export type MiddlewareCleanup = () => Promise<void>;

/**
 * EXT-32 — one connected MCP server's discovery `instructions` string (from its MCP `initialize`
 * handshake), paired with the server name it came from. Captured once during tool resolution and
 * reused: injected (fenced + per-server-labelled) into the composed system prompt, and available
 * for [[TUI-C20]]'s MCP debug tab to render the same captured text. Only servers that actually
 * supplied non-empty instructions appear here.
 */
export interface McpServerInstruction {
  /** The configured MCP server name (the key under `config.mcpServers`). */
  server: string;
  /** The server-provided instructions text (trimmed, non-empty). */
  instructions: string;
}

/**
 * A per-server MCP connection failure captured during the most recent {@link ToolsResolver} call.
 * Recorded when a configured MCP server can't be reached (connection/handshake/auth error), so the
 * failure — otherwise a transient `displayWarning` that scrolls away the moment the Ink TUI takes
 * over the screen — can be re-surfaced persistently in the chrome AND named in the /debug MCP tab
 * (which renders per configured server and would otherwise show only a bare "no tools" line, with
 * no hint that the server never connected). Mirrors {@link McpServerInstruction}.
 */
export interface McpConnectionFailure {
  /** The configured MCP server name (the key under `config.mcpServers`). */
  server: string;
  /** A concise, human-readable reason (the underlying connection error's message). */
  reason: string;
}

export interface AgentResolvers {
  resolveTools?: ToolsResolver;
  cleanupTools?: ToolsCleanup;
  resolveMiddleware?: MiddlewareResolver;
  cleanupMiddleware?: MiddlewareCleanup;
  /**
   * EXT-32 — the per-server MCP discovery instructions captured during the most recent
   * {@link ToolsResolver} call (empty when no MCP servers are configured or none supplied
   * instructions). Optional: resolvers without MCP support simply omit it, and the prompt
   * composition treats an absent accessor as "no instructions" (no MCP section is emitted).
   */
  getMcpServerInstructions?(): McpServerInstruction[];
  /**
   * The per-server MCP connection failures captured during the most recent {@link ToolsResolver}
   * call (empty when every configured server connected, or none is configured). Optional: resolvers
   * without MCP support omit it, and callers treat an absent accessor as "no failures". Read by the
   * TUI to surface a persistent notice and to annotate the /debug MCP tab.
   */
  getMcpConnectionFailures?(): McpConnectionFailure[];
  /**
   * EXT-211 — registered MCP tool name → the configured server it was loaded under, recorded during
   * the most recent {@link ToolsResolver} call (see `core/approvals/mcpSubjects.ts`). The only
   * source of server attribution for an MCP tool: a registered name cannot be parsed back into its
   * server. Optional: resolvers without MCP support omit it, and every MCP-namespaced name then
   * resolves to the unresolved server, which fails closed.
   */
  getMcpToolBindings?(): McpToolBindings;
  /**
   * GS2-25 — which declared `subagents` the most recent {@link ToolsResolver} call offered through
   * `gth_subagent`, and why each other one was not. `undefined` when that call planned nothing:
   * no subagents declared, or resolvers that do not build the tool. The runner's per-entry warning
   * reads this, so the warnings and the tool's presence come from one decision.
   */
  getSubagentOffer?(): SubagentOffer | undefined;
  /**
   * GS2-124 — the markdown agent files these resolvers would offer, read without planning an
   * offer. The runner asks only when no {@link ToolsResolver} call ran (`allowedTools: []`), so an
   * agent file is reported on that path as a `subagents` entry is. Optional: resolvers that never
   * build `gth_subagent` omit it.
   */
  discoverSubagentFiles?(): MarkdownAgentDiscovery;
  /**
   * GS2-25 — a turn has ended or the conversation thread has moved (`/clear`, a thread reset, a
   * resume). Resolvers that hold per-turn work, such as a subagent parked on an approval, cancel
   * it here. Never throws; the runner does not await anything it could not recover from.
   */
  onTurnBoundary?(): Promise<void>;
}
