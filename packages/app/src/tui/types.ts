import type {
  AgentStreamEvent,
  ApprovalOutcome,
  AttackHaltReply,
  PendingAttackHalt,
  PendingToolInterrupt,
  ToolApprovalReply,
  McpConnectionFailure,
} from '@gaunt-sloth/core/core/types.js';
import type { TurnViewModel } from '#src/tui/viewModel.js';
import type {
  AllowlistCounts,
  ApprovalRefusal,
  ApprovalRefusalLift,
  ApprovalRung,
  McpAnnotationTrustChange,
  McpAnnotationTrustView,
  ResolvedApprovals,
  ToolAnnotationHint,
} from '@gaunt-sloth/core/config.js';
import type { ApprovalGrant } from '@gaunt-sloth/core/core/approvals/grants.js';
import type { ConversationCompaction } from '@gaunt-sloth/core/core/compaction.js';
import type { ConversationRef } from '@gaunt-sloth/core/history/conversationRef.js';
import type { AutocompactStatus } from '@gaunt-sloth/core/core/compactionThreshold.js';
import type { TokenBudget } from '@gaunt-sloth/core/config.js';
import type { ApprovalStopPart } from '@gaunt-sloth/core/core/shell/approvalStop.js';
import type { GthTerminationReason } from '@gaunt-sloth/core/core/terminationReason.js';
import type { GthOutstandingWork } from '@gaunt-sloth/core/core/outstandingWork.js';
import type { GthRunRecap } from '@gaunt-sloth/core/core/runRecap.js';
import type { LiveNegotiationRound } from '@gaunt-sloth/core/core/shell/negotiation.js';
import type { ApprovalDecisionCapture } from '@gaunt-sloth/core/core/shell/approvalCapture.js';
import type { CommandNoticeTone } from '#src/tui/components/CommandNotice.js';
import type {
  DebugDumpInput,
  SlashCommandNotice,
} from '@gaunt-sloth/agent/modules/slashCommands.js';
import type { A2AAction } from '@gaunt-sloth/agent/modules/a2aSlash.js';
import type { ServedTaskEvent } from '@gaunt-sloth/agent/modules/a2a/servedExecutor.js';
import type { ResumeResolution, ResumeTarget } from '@gaunt-sloth/agent/modules/sessionResume.js';
import type { ConversationSummary } from '@gaunt-sloth/core/history/historyStore.js';
import type { HistoryAvailability } from '@gaunt-sloth/core/history/historySlashProps.js';
import type { MouseSubscribe } from '#src/tui/useMouse.js';
import type { BackgroundCommandRegistry } from '@gaunt-sloth/core/core/shell/backgroundCommands.js';

/**
 * One in-flight tool-approval request bridged from the runner into the mounted `<App>`
 * (EXT-9 Phase B2): the {@link @gaunt-sloth/core!core/types.PendingToolInterrupt | PendingToolInterrupt} the runner suspended on, plus a `resolve`
 * that hands the human's {@link @gaunt-sloth/core!core/types.ToolApprovalDecision | ToolApprovalDecision} back to the awaiting runner callback.
 * Idempotent — calling `resolve` more than once is a no-op (the first decision wins).
 *
 * [[EXT-150]] — **`resolve` answers back.** It returns the {@link @gaunt-sloth/core!core/types.ApprovalOutcome | ApprovalOutcome} the runner
 * reports once it has recorded the answer, which is the only way this surface can learn whether an
 * `always` reached the project file: [[EXT-149]] decides that inside the runner, after the decision
 * has already been handed back. `null` means no outcome will arrive — the session ended with the
 * approval still in flight — and a surface must then claim no persistence at all.
 *
 * The return type is deliberately not optional. A field a surface may omit would let one keep
 * compiling while it went on confirming the key that was pressed, which is the defect [[EXT-150]]
 * exists to remove; a required promise makes every implementer say where its answer comes from.
 */
export interface PendingApproval {
  pending: PendingToolInterrupt;
  /**
   * [[EXT-110]] — a {@link @gaunt-sloth/core!core/types.ToolApprovalReply | ToolApprovalReply} rather than a decision, because the session's
   * teardown resolves this too and it is not a person answering. The `<App>`'s own controls only
   * ever produce a decision; the teardown arm is what the approval bridge's `abortPending` sends.
   */
  resolve: (reply: ToolApprovalReply) => Promise<ApprovalOutcome | null>;
}

/**
 * [[TUI-C68]] §6.1 — one in-flight **attack halt** bridged from the runner into the mounted
 * `<App>`: the {@link @gaunt-sloth/core!core/types.PendingAttackHalt | PendingAttackHalt} the rater produced, plus a `resolve` that hands the
 * human's {@link @gaunt-sloth/core!core/types.AttackHaltAnswer | AttackHaltAnswer} back to the awaiting runner callback. Idempotent, like
 * {@link PendingApproval} — the first answer wins.
 *
 * Deliberately NOT a {@link PendingApproval} with a special decision. The banner is a different
 * kind of object from the approval dialog and must not be able to grow the dialog's controls: there
 * is no scope to return here, so no surface can accidentally make an attack grant sticky.
 */
export interface PendingAttackBanner {
  halt: PendingAttackHalt;
  /**
   * [[EXT-110]] — an {@link @gaunt-sloth/core!core/types.AttackHaltReply | AttackHaltReply} for the reason {@link PendingApproval.resolve} takes
   * one: the banner is also answered by teardown, and `stop` would claim a person typed it.
   */
  resolve: (reply: AttackHaltReply) => void;
}

/** [[EXT-217]] — a harness turn: background-command ends delivered to the agent. */
export interface HarnessTurn {
  /** One transcript line per ended command. */
  lines: string[];
  /** Run the turn, yielding typed events; aborts when `signal` fires (Esc). */
  run(signal: AbortSignal): AsyncGenerator<AgentStreamEvent>;
}

/**
 * The minimal agent surface the Ink `<App>` drives. Decoupling the component from
 * `GthAgentRunner` keeps the UI unit-testable with a scripted fake (a generator that
 * yields {@link @gaunt-sloth/core!core/types.AgentStreamEvent | AgentStreamEvent}s) — see the component spec.
 */
export interface TuiAgent {
  /** Run one user turn, yielding typed events; aborts when `signal` fires (Esc). */
  runTurn(userInput: string, signal: AbortSignal): AsyncGenerator<AgentStreamEvent>;
  /**
   * [[EXT-159]] — why the turn that just ended ended, or `null` when nothing classified it.
   *
   * Read once per turn, after the stream is done, and committed to the transcript as a value. It is
   * NOT an event on the stream: a turn abandoned by the consumer never finishes its generator, so
   * the one ending most in need of an explanation is the one an in-band event could not carry.
   *
   * Optional, so the scripted fixture agent may omit it — a surface with no reason to report says
   * nothing, exactly as it did before.
   */
  getTerminationReason?(): GthTerminationReason | null;
  /**
   * [[EXT-158]] — the checklist work the turn that just ended left outstanding, or `null`.
   *
   * Read alongside {@link getTerminationReason} and for the same reason it is not an event: a
   * value read after the stream is done is the only thing an abandoned turn can still answer.
   *
   * Optional, so the scripted fixture agent may omit it.
   */
  getOutstandingWork?(): GthOutstandingWork | null;

  /**
   * [[EXT-178]] — ask for an end-of-run recap of the turn that just ended, or `null`.
   *
   * The one method on this interface that may contact a model, and the only one that is awaited
   * after the turn is already over. It answers `null` without contacting anything whenever the
   * user's `recap` rung is `off` (the default) or the turn did not end at `completed`, so the App
   * may always call it.
   *
   * It never continues the run — see `GthAgentRunner.requestRunRecap`, which this delegates to.
   */
  requestRunRecap?(reason: GthTerminationReason | null): Promise<GthRunRecap | null>;
  /**
   * [[EXT-217]] — subscribe to background-command ends; the listener runs once per end. Returns
   * the unsubscribe. Optional so the fixture agent (no runner, no background commands) may omit it.
   */
  subscribeHarnessNotices?(listener: () => void): () => void;
  /**
   * [[EXT-217]] — take every queued background-command end as one harness turn, or `null` when
   * none is queued. `lines` are what the transcript shows for it, one per ended command; `run`
   * drives the turn exactly as {@link runTurn} drives a user's.
   *
   * A separate method rather than a second meaning for `runTurn`'s string, because the notice is not
   * the user's words and must not reach the runner (or the rater) as if it were.
   */
  takeHarnessTurn?(): HarnessTurn | null;
  /**
   * [[EXT-219]] — subscribe to the number of background commands running. The listener is called
   * once at once with the current count, then on every start and every end (an exit, a kill, a
   * `stop_background_command`, and the kill `/clear` and session end make). Returns the
   * unsubscribe. Optional so the fixture agent (no runner, no background commands) may omit it;
   * the status bar then never shows the segment.
   */
  subscribeBackgroundCount?(listener: (count: number) => void): () => void;
  /**
   * [[EXT-220]] — the session's background-command registry, for `/background`: the App lists,
   * shows and stops commands through the shared helpers in `backgroundSlash.ts`, which take the
   * registry itself. Optional so the fixture agent (no runner) may omit it; `/background` then says
   * the session cannot run background commands.
   */
  getBackgroundCommands?(): BackgroundCommandRegistry | undefined;
  /**
   * GS2-123 — fulfil a parsed `/a2a`, resolving with the notice to commit. The session module backs
   * it with the `A2AExposeSession` readline uses too. Optional so the fixture agent (no config, no
   * server) may omit it; `/a2a` then says the session cannot serve A2A.
   */
  applyA2A?(action: A2AAction): Promise<SlashCommandNotice>;
  /**
   * GS2-123 — be told of each transition of a task the exposed agent serves, for a transcript line.
   * Returns the unsubscribe. Optional for the same reason as {@link TuiAgent.applyA2A}.
   */
  subscribeA2ATaskEvents?(listener: (event: ServedTaskEvent) => void): () => void;
  /**
   * The user asked for this conversation to be forgotten: `/clear`, which by itself only empties
   * the on-screen transcript. The agent drops everything that is state of the conversation being
   * left — the model's thread, so subsequent turns start from an empty model context, and
   * ([[EXT-109]]) the approvals gate's capture log, which the `/debug-dump` archive and the
   * Auto-mode debug tab both read live and which would otherwise still hand back the user's own
   * pre-`/clear` messages.
   *
   * **It is named for the gesture, not for the rotation**, because the runner rotates the same
   * thread once per turn on the ACP and AG-UI surfaces and must not drop the log there. Optional so
   * the fixture agent (no runner, no checkpointer thread) may omit it.
   */
  clearConversation?(): void;
  /**
   * CFG-27 — switch the session approvals RUNG and return the posture the runner LANDED on, so
   * the App can render a state-aware notice and the status-bar badge. Wired to `/approvals
   * <rung>`. Optional so the fixture agent (no runner) may omit it.
   *
   * It returns the landed {@link @gaunt-sloth/core!config/shell-policy.ResolvedApprovals | ResolvedApprovals} rather than the requested rung so the copy
   * can only ever describe the posture actually in force.
   */
  setApprovalRung?(rung: ApprovalRung): ResolvedApprovals;
  /**
   * CFG-27 — read the current posture, the allow-list counts and the refusals in force for the
   * `/approvals` display. Separate from {@link setApprovalRung} so showing status never mutates
   * session state.
   */
  getApprovals?(): {
    approvals: ResolvedApprovals;
    allowlist: AllowlistCounts;
    /**
     * [[EXT-107]] — every refusal in force, each carrying the list that holds it and the number
     * {@link liftRefusal} takes. Origin-tagged rather than a list of strings, because the three
     * sources have different lifetimes and only two of them can be lifted from here.
     */
    refusals: ApprovalRefusal[];
    /**
     * EXT-70 §3/§4.7.4 — the grants themselves (what was granted, when, and under which effective
     * annotations), not merely how many. Read-only copies; the runner never hands out its live
     * records.
     */
    grants: ApprovalGrant[];
    /** EXT-70 §4.7.1 — which of each MCP server's annotation hints this session believes. */
    trust: McpAnnotationTrustView;
  };
  /**
   * EXT-70 §4.7.1 — start or stop believing specific annotation hints from ONE MCP server, for
   * this session. The TUI counterpart of `approvals.mcp.servers.<key>.trustAnnotations` (§9).
   *
   * Per hint, never per server: `hints` moves exactly the hints it names. Returns what the runner
   * LANDED on — including whether the withdrawal weakens, which is what lets the surface tell the
   * user their saved approvals for that server are about to go with it (§4.7.4) rather than
   * letting them meet that as a surprise at the next call.
   *
   * Optional so the fixture agent (no runner) may omit it.
   */
  setMcpAnnotationTrust?(
    server: string,
    hints: ToolAnnotationHint[],
    believe: boolean
  ): McpAnnotationTrustChange;
  /**
   * [[EXT-107]] — lift one refusal by its number in {@link getApprovals}'s list. Wired to
   * `/approvals undeny <n>`, and the escape hatch that makes persisting a refusal safe to offer.
   *
   * Returns what the runner LANDED on, so the notice can only describe the refusal actually lifted
   * — including the case where the entry is the user's own config line and was therefore not
   * touched.
   *
   * Optional so the fixture agent (no runner) may omit it.
   */
  liftRefusal?(index: number): ApprovalRefusalLift;
  /**
   * GS2-23 — fold the older conversation into a summary in the MODEL's context. Wired to
   * `/compact [focus]` and to `runner.compactConversation`, which rewrites the checkpointed
   * thread; the on-screen transcript is not touched. Returns what the runner LANDED on, so the
   * notice can only describe the compaction actually applied.
   *
   * Optional so an agent with no conversation state behind it may omit it, in which case the App
   * says compaction is unavailable rather than pretending.
   */
  compactConversation?(input: { focus?: string }): Promise<ConversationCompaction>;
  /**
   * EXT-161 — the preventive compaction threshold in force, with its provenance. Wired to
   * `runner.getAutocompactStatus`, and read both by `/autocompact` with no argument and by
   * `/status`.
   *
   * Optional so the fixture agent (no resolved model, so no context window) may omit it, in which
   * case `/status` says nothing about compaction and `/autocompact` reports it unavailable.
   */
  getAutocompactStatus?(): Promise<AutocompactStatus | undefined>;
  /**
   * EXT-161 — move that threshold for the rest of the session (`/autocompact 300K`). Returns the
   * status that LANDED, so the notice can only describe the threshold actually in force.
   *
   * Takes an already-parsed budget: the grammar belongs to the one shared parser, and a surface
   * that re-read text would be a second place it could drift.
   */
  setAutocompactThreshold?(budget: TokenBudget): Promise<AutocompactStatus | undefined>;
  /**
   * GS2-20 — re-enter a stored conversation: the session module resolves and applies it through
   * the one seam `--resume <id>` also uses (`sessionResume.ts`), moves its own recorder onto the
   * resumed conversation, and returns what was decided — the target, or the refusal with its
   * reason — so the App can only ever describe what actually happened. Wired to `/resume <id>`.
   *
   * Optional so an agent with no conversation store behind it may omit it, in which case the App
   * says resume is unavailable rather than pretending.
   */
  resumeConversation?(id: ConversationRef | number): Promise<ResumeResolution>;
}

/**
 * One debug capture from the agent's `wrapModelCall` middleware. `kind: 'request'`
 * carries the full message history (`text`) sent to the model plus the non-message request parts
 * pre-rendered for two dedicated tabs (TUI-C16): `system` (model params, tool-choice, system
 * prompt) and `tools` (the tool catalogue), plus `mcp` (TUI-C20: the per-server MCP overview —
 * instructions + server-prefixed tools). `kind: 'response'` carries the resolved raw model
 * response. All arrive pre-rendered as strings so the panel just slices lines.
 */
export type TuiDebugCapture =
  | { kind: 'request'; text: string; system: string; tools: string; mcp: string }
  | { kind: 'response'; text: string };

/** One committed line of the conversation, rendered by the transcript viewport we own. */
export type TranscriptItem =
  | { kind: 'user'; id: number; text: string }
  | { kind: 'assistant'; id: number; turn: TurnViewModel }
  // GS2-20 — one turn of a RESUMED conversation, replayed from the history store: the prompt as
  // the person typed it and the response as the model gave it, marked as restored. Its own kind
  // rather than a `user` + `assistant` pair, because a stored turn has no event stream behind it
  // — no tool calls, no reasoning, no view model — and pretending otherwise would give
  // `/reasoning` and the tool panels turns they cannot open.
  | { kind: 'restored'; id: number; prompt: string; response: string }
  // `raw` is [[EXT-92]] scope (b): the error's ORIGINAL text, kept beside the prose the surface
  // actually prints. The rule the node sets is that the serialized payload leaves the user's line
  // and stays reachable in `/debug-dump` — and the archive captures these items themselves, so a
  // field the renderer never reads is exactly what satisfies both halves at once. Absent on every
  // other `system` item, where `text` already is the original.
  | { kind: 'system'; id: number; level: string; text: string; raw?: string }
  // A structured command-feedback notice (TUI-C14), rendered via <CommandNotice>: a coloured
  // title that states WHAT happened plus body lines explaining HOW it affects the user.
  | { kind: 'notice'; id: number; title: string; lines: string[]; tone: CommandNoticeTone }
  // [[TUI-C71]] — a run-ending approvals stop (an `attack` halt, or a §6.2 escalation with nobody
  // to ask), rendered via <ApprovalStopMessage>. It is NOT a `system` item, and the difference is
  // the whole node: a `system` item is one `<Text>` that Ink re-wraps, and the untrusted halves of
  // a stop have to reach the screen inside the [[TUI-C26]] gutter. The parts carry who wrote each
  // piece; the raw error's own fields stay the record.
  | { kind: 'stop'; id: number; parts: readonly ApprovalStopPart[] }
  // [[EXT-137]] — the scrollable half of a tool-approval request, rendered via
  // <ApprovalRequestPanel>. The dock's <ApprovalPrompt> carries only text we wrote, so everything
  // the model, a third-party server or a hostile URL contributed — the rating, the negotiation,
  // the command and the hosts — reaches the screen here instead, where the conversation scrolls and
  // nothing needs a cap. The whole pending call travels rather than pre-rendered lines: core's
  // renderer needs the terminal width, which is not known when the request arrives.
  //
  // [[TUI-C99]] — **it is a FALLBACK now, not the ordinary path, and never committed on the ask.**
  // Committed when the question was asked it landed above every tool row of the turn it
  // interrupted, because the viewport draws the whole committed list before its children and the
  // in-flight turn is a child. An open request is drawn under the live turn instead, and an
  // answered one is what Ctrl+T opens on the call's own row. This kind survives for the one case
  // that leaves: an interrupt carrying no `id`, or one naming a call this turn has no segment for,
  // has no row to hang an outcome on — so the block is committed after the turn, where EXT-137's
  // audit record is preserved without inverting.
  | { kind: 'approval'; id: number; pending: PendingToolInterrupt }
  // TUI-C18 — a committed turn's thinking reprinted by `/reasoning`. Rendered via the shared
  // TUI-C15 <ReasoningPanel> (expanded) so a recalled block matches the original 💭/gutter styling;
  // `turnNumber` is the 1-based transcript turn it was recalled from.
  | { kind: 'reasoning'; id: number; reasoning: string; turnNumber: number }
  // [[EXT-159]] — why the turn ended, when that is not simply "the model finished". Its own kind
  // rather than a `system` line or a pre-rendered `notice`, because **the classification travels as
  // the VALUE and the words are derived from it at render time**: a `notice` would commit prose to
  // the transcript and leave the fact recoverable only by parsing it back, which is the funnel this
  // whole node exists to remove. It is the surface half of the same reason the dump and the debug
  // log record — one taxonomy, four consumers, no second vocabulary.
  | { kind: 'termination'; id: number; reason: GthTerminationReason };

/** Props for the root `<App>`; the real session wires these to a `GthAgentRunner`. */
export interface TuiAppProps {
  agent: TuiAgent;
  mode: string;
  /** Model/provider display name for the status bar and `/model` (from `config.modelDisplayName`). */
  modelDisplayName?: string;
  /**
   * TUI-C33 — the configured provider type (`config.modelProviderType`, e.g. `google-genai`), for
   * the launch banner's `model (provider)` line. Threaded alongside {@link modelDisplayName}
   * because the banner names the provider the status bar does not. Absent for module configs (which
   * hand us an already-built model) and in the fixture branch, where the banner renders the model
   * half alone — or omits the line entirely when neither resolves.
   */
  modelProviderType?: string;
  /**
   * TUI-C33 — whether to render the ASCII-art launch banner above the ready message. Carries the
   * session module's `stdout.isTTY` gate (the same gate gutting the TUI-C13 viewport bump), so
   * piped/redirected/non-TTY runs and the component specs stay clean. Absent ⇒ no banner.
   */
  showLaunchBanner?: boolean;
  /**
   * TUI-C37 — whether terminal mouse reporting is on at session start, as resolved by
   * `config.useMouse`. Absent ⇒ this surface has no mouse layer at all, which is what makes
   * `/mouse` report itself unavailable instead of pretending to toggle something.
   */
  mouseEnabled?: boolean;
  /**
   * TUI-C37 — the decoded mouse-event source, bridged in like `subscribeStatus`. The App routes
   * events into the hit-region registry; components claim rectangles with `useHitRegion`.
   */
  subscribeMouse?: MouseSubscribe;
  /**
   * TUI-C37 — apply a `/mouse` toggle. The session module owns the escape sequences (writing them
   * is not something a pure component should do), so the App asks and the module acts.
   */
  onSetMouse?: (enabled: boolean) => void;
  /**
   * CFG-27 — the RESOLVED approvals posture at session start, so the status bar names the real
   * rung from the very first frame. The session module seeds it from
   * `runner.getSessionApprovals()`; the App keeps its own state after that.
   *
   * This replaced an `initialAutoApprove?: boolean` seeded from a session bypass flag, which read
   * "off" whenever a RATED rung was in force — the status bar said nothing was being
   * auto-approved while the rater was approving safe commands. A rung, not a boolean, is the only
   * shape that can tell the truth about five of them.
   *
   * Undefined = no approvals surface in this session (the fixture agent / non-shell sessions),
   * and the badge is then omitted entirely rather than guessing.
   */
  initialApprovals?: ResolvedApprovals;
  /**
   * Pre-rendered, secret-free summary lines of the resolved config for the read-only `/config`
   * slash command (GS2-1). Built once by the session module via `formatConfigSummary`; omitted by
   * the fixture agent (no config loaded), where `/config` shows an "unavailable" notice.
   */
  configSummary?: string[];
  /**
   * GS2-7 (B20) / GS2-88 — pre-rendered recent-session lines for `/history` and analytics lines
   * for `/insights`, a fail-soft search provider for `/search`, and WHY there is nothing when
   * there is nothing. All four come from core's one `buildHistorySlashProps`, which the plain
   * readline session uses too, so neither surface can serve a subset of the other. The summaries
   * are present only when `historyAvailability` is `available`; the commands explain themselves
   * from that field otherwise, and never name a cause it does not carry. Omitted entirely by the
   * fixture agent, which loads no config and therefore established nothing about either.
   */
  historyAvailability?: HistoryAvailability;
  historySummary?: string[];
  insightsSummary?: string[];
  historySearch?: (query: string) => string[];
  /**
   * GS2-20 — the conversation this session records under at mount, as `gth history list` numbers
   * it, so `/status` can name it from the first frame. The App tracks it after that, because
   * `/resume` moves it. Absent when nothing is being recorded.
   */
  conversationId?: number;
  /**
   * GS2-20 — the conversations a bare `/resume` offers, read LIVE at dispatch (so a session that
   * has moved conversations is not offered the one it is now in). Injected the way
   * `historySearch` is, so the App never touches the store. Absent where there is no store, in
   * which case `/resume` reports itself unavailable.
   */
  listResumeCandidates?: () => ConversationSummary[];
  /**
   * GS2-20 — a session started with `--resume <id>`: the resolved conversation, whose banner and
   * recorded turns seed the transcript so the first frame shows what the model is continuing
   * rather than the greeting for a new session.
   */
  resumed?: ResumeTarget;
  /**
   * GS2-46 — the resolved config (the live `GthConfig`), for `/debug-dump`. Kept `unknown` here
   * (this component never inspects it — it just forwards it into `dumpDebugSession`) so the TUI
   * layer stays decoupled from the core config type. Omitted by the fixture agent, where
   * `/debug-dump` reports itself unavailable.
   */
  resolvedConfig?: unknown;
  /**
   * GS2-46 — fs-writing implementation for `/debug-dump` (an UNSANITIZED diagnostic archive:
   * transcript, resolved config, env/version info, the in-memory debugLog ring buffer, and
   * best-effort git repo state), wired to `packages/core/src/utils/debugDump.ts#writeDebugDump`
   * the same way `historySearch` wires to the local history store. Omitted by the fixture agent.
   */
  dumpDebugSession?: (input: DebugDumpInput) => { archiveDir: string };
  /**
   * TUI-C19 — non-fatal startup advisories to surface persistently (currently the load-time
   * config-validation warnings — unknown keys, deprecated names — captured around `initConfig`).
   * When non-empty, the chrome shows a standing "config has problems" line in the pinned dock (so
   * it never scrolls away) and `/config` renders the actual warning text. Kept a generic string
   * list so other non-fatal startup advisories can post here later without a schema change; the
   * fixture/AG-UI paths omit it. Absent/empty ⇒ no standing line and `/config` shows no warnings.
   */
  advisories?: string[];
  /**
   * Per-server MCP connection failures captured during agent init (resolveTools). When non-empty,
   * the chrome shows a standing line naming the unavailable server(s) in the pinned dock — a
   * connection failure is otherwise only a transient `displayWarning` that Ink paints over. Kept
   * separate from `advisories` because those are config-validation warnings pointing at `/config`;
   * an MCP failure is not a config problem and points at the `/debug` MCP tab instead. The
   * fixture/AG-UI paths omit it. Absent/empty ⇒ no standing line.
   */
  mcpFailures?: McpConnectionFailure[];
  /** Greeting shown before the first prompt (mirrors the readline `readyMessage`). */
  readyMessage: string;
  /** Hint shown in the status bar / on start (mirrors the readline `exitMessage`). */
  exitMessage: string;
  /** Optional initial message to run immediately on mount. */
  initialMessage?: string;
  /** Subscribe to agent status updates (warnings/info routed out of the event stream). */
  subscribeStatus?: (cb: (level: string, message: string) => void) => () => void;
  /**
   * Subscribe to debug captures from the agent's `wrapModelCall` middleware: the full
   * history sent to the model and the resolved raw response, for the `/debug` panel. Optional
   * so the readline/AG-UI paths and the fixture agent (which have no such sink) simply omit it.
   */
  subscribeDebug?: (cb: (capture: TuiDebugCapture) => void) => () => void;
  /**
   * [[TUI-C27]] — read the approvals gate's record of this session's gated tool calls, for the
   * `/debug` panel's **Auto-mode** tab.
   *
   * **A getter rather than a subscription, because the case the tab exists for emits nothing.** A
   * call the rater approves on its first rating relays no event to any surface — the tool simply
   * runs — so a push bridge would carry the refusals and negotiations and silently miss exactly the
   * decision this instrumentation was filed over. The panel therefore pulls, reading the live
   * `ApprovalCaptureLog` snapshot while the tab is on screen.
   *
   * Optional, and absent is what a surface with no approvals gate means: the fixture agent and the
   * AG-UI path omit it and the tab shows its empty state rather than an empty promise.
   */
  readApprovalCaptures?: () => readonly ApprovalDecisionCapture[];
  /**
   * Subscribe to tool-approval requests bridged from the runner (EXT-9 Phase B2): each
   * {@link PendingApproval} carries the pending `run_shell_command` interrupt and a `resolve`
   * the app calls with the human's scoped decision. Optional so the fixture/AG-UI paths (which
   * never surface approvals) simply omit it.
   */
  subscribeApproval?: (cb: (record: PendingApproval) => void) => () => void;
  /**
   * [[TUI-C68]] §6.1 — subscribe to attack halts bridged from the runner: each
   * {@link PendingAttackBanner} carries the halted command plus a `resolve` the app calls with the
   * human's answer. **Optional, and absent is what a surface with no banner means** — the runner
   * then halts the run itself, which is the behaviour every surface had before this existed. So the
   * fixture and AG-UI paths simply omit it and keep the halt.
   */
  subscribeAttackHalt?: (cb: (record: PendingAttackBanner) => void) => () => void;
  /**
   * [[TUI-C69]] §5.4 — subscribe to the §5 negotiation's rounds as the gate decides them, so the
   * argument between the agent and the auto-rater is watched rather than only reported at an
   * escalation.
   *
   * **Optional, and absent means this surface has no live display** — which is also what tells the
   * runner not to hold a negotiated approval on screen (§5.5). The fixture path omits it, so a
   * fixture session neither draws rounds nor pays the hold.
   *
   * `null` means the exchange ENDED — a person was reached, the run halted, or a new turn began —
   * so the panel drops what it was holding. It matters most at an escalation, where the prompt is
   * about to render the whole argument itself and a live copy above it would put one exchange on an
   * unscrollable screen twice.
   */
  subscribeNegotiation?: (cb: (event: LiveNegotiationRound | null) => void) => () => void;
  /** Called once a turn finishes, with the user input and the final assistant text. */
  onTurnComplete?: (userInput: string, assistantText: string) => void;
  /** Called on `exit`/`/exit` (or quit) for cleanup before the app unmounts. */
  onExit?: () => void | Promise<void>;
}
