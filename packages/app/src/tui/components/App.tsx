import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import {
  foldEvents,
  foldSubagentEvents,
  initialSubagentTree,
  initialTurnViewModel,
  recordApprovalDecision,
  runningSubagentCount,
  settleSubagentTree,
  turnReasoning,
  turnText,
  type ApprovalDecisionKind,
  type SubagentTreeViewModel,
  type TurnViewModel,
} from '#src/tui/viewModel.js';
import type {
  HarnessTurn,
  PendingApproval,
  PendingAttackBanner,
  TranscriptItem,
  TuiAppProps,
} from '#src/tui/types.js';
import type { AutocompactStatus } from '@gaunt-sloth/core/core/compactionThreshold.js';
import type { TokenBudget } from '@gaunt-sloth/core/config.js';
import type {
  ApprovalLifetime,
  AttackHaltAnswer,
  ToolApprovalScope,
} from '@gaunt-sloth/core/core/types.js';
import type { LiveNegotiationRound } from '@gaunt-sloth/core/core/shell/negotiation.js';
import type { ApprovalRung } from '@gaunt-sloth/core/config.js';
import type { ConversationSummary } from '@gaunt-sloth/core/history/historyStore.js';
import { buildRejectionMessage } from '@gaunt-sloth/core/core/shell/rejection.js';
import { ApprovalStopError } from '@gaunt-sloth/core/core/shell/approvalStop.js';
import { shouldAnnounceTermination } from '@gaunt-sloth/core/core/terminationNotice.js';
import { runEndReport } from '@gaunt-sloth/core/core/runRecap.js';
import { providerErrorNotice } from '@gaunt-sloth/core/core/providerErrorNotice.js';
import { readWaitNarration } from '@gaunt-sloth/core/core/waitNarration.js';
import {
  attackBannerCopy,
  grantsRunAnyway,
} from '@gaunt-sloth/core/core/shell/escalationSeverity.js';
import { TranscriptViewport } from '#src/tui/components/TranscriptViewport.js';
import { ApprovalPrompt } from '#src/tui/components/ApprovalPrompt.js';
import { ApprovalRequestPanel } from '#src/tui/components/ApprovalRequestPanel.js';
import { AttackBanner } from '#src/tui/components/AttackBanner.js';
import { LiveTurn, ChecklistPanel, checklistPanelRows } from '#src/tui/components/LiveTurn.js';
import { NegotiationPanel, negotiationPanelRows } from '#src/tui/components/NegotiationPanel.js';
import { extractActiveChecklist } from '#src/tui/viewModel.js';
import { StatusBar } from '#src/tui/components/StatusBar.js';
import { NoticeBar, McpFailureBar } from '#src/tui/components/NoticeBar.js';
import { PromptInput, type PromptInputHandle } from '#src/tui/components/PromptInput.js';
import type { EditorState } from '#src/tui/lineEditor.js';
import { Rule } from '#src/tui/components/Rule.js';
import { BlankRow } from '#src/tui/components/BlankRow.js';
import { ClearBanner } from '#src/tui/components/ClearBanner.js';
import { LaunchBanner } from '#src/tui/components/LaunchBanner.js';
import { MouseProvider } from '#src/tui/useMouse.js';
import {
  DebugPanel,
  debugPanelLines,
  debugPanelRows,
  DEBUG_TABS,
  type DebugTab,
} from '#src/tui/components/DebugPanel.js';
import { renderApprovalDetails } from '#src/tui/debugRender.js';
import {
  type ApprovalPostureChoice,
  approvalPostureChoices,
  approvalsRungNotice,
  approvalsRefusalsNotice,
  approvalsStatusNotice,
  approvalsTrustNotice,
  approvalsUndenyNotice,
  COMPACTING_LINE,
  compactionFailedNotice,
  autocompactNotice,
  autocompactUnavailableNotice,
  compactionNotice,
  compactionUnavailableNotice,
  createCommandRegistry,
  dispatchSlashCommand,
  type McpTrustRequest,
  parseSlashCommand,
  toolsToggleNotice,
} from '@gaunt-sloth/agent/modules/slashCommands.js';
import {
  resumableConversationsNotice,
  resumedConversationNotice,
  resumeFailedNotice,
  resumeRefusalNotice,
  resumeSameConversationNotice,
  resumeUnavailableNotice,
  type ResumeTarget,
} from '@gaunt-sloth/agent/modules/sessionResume.js';
import {
  toConversationRef,
  type ConversationRef,
} from '@gaunt-sloth/core/history/conversationRef.js';
import { ApprovalsPicker } from '#src/tui/components/ApprovalsPicker.js';
import { ResumePicker, resumeCancelledNotice } from '#src/tui/components/ResumePicker.js';
import { BackgroundList } from '#src/tui/components/BackgroundList.js';
import {
  backgroundListNotice,
  backgroundOutputNotice,
  hasBackgroundEntries,
  stopBackgroundCommandAsUser,
  type BackgroundAction,
} from '@gaunt-sloth/agent/modules/backgroundSlash.js';
import type { SlashCommandNotice } from '@gaunt-sloth/agent/modules/slashCommands.js';
import {
  a2aExposeFailedNotice,
  a2aTaskEventLine,
  a2aUnavailableNotice,
  type A2AAction,
} from '@gaunt-sloth/agent/modules/a2aSlash.js';
import type { ServedTaskEvent } from '@gaunt-sloth/agent/modules/a2a/servedExecutor.js';
import type { CommandNoticeTone } from '#src/tui/components/CommandNotice.js';
import { TerminalSizeProvider, useTerminalSize } from '#src/tui/useTerminalSize.js';
import { findMatches, scrollOffsetForLine, stepMatch } from '#src/tui/debugSearch.js';
import { useTranscriptScroll } from '#src/tui/useTranscriptScroll.js';
import { isComposingKeystroke, WHEEL_ROWS_PER_NOTCH } from '#src/tui/transcriptScroll.js';
import { TUI_HINT_SUFFIX, TUI_KEY_BINDINGS } from '#src/tui/keyBindings.js';
import { isCtrlKey, isTypedText, typedText } from '#src/tui/keyGuards.js';

/**
 * The empty line list a debug tab that is not on screen hands the panel. A module-level constant so
 * its identity is stable across renders: a fresh `[]` each time would make the memo that clamps the
 * scroll offset recompute on every render of every other tab.
 */
const NO_DEBUG_LINES: string[] = [];

/** [[EXT-217]] — the transcript title of a harness turn. */
const HARNESS_TURN_TITLE = 'Harness notice: background command ended';

/** Rows of clipping viewport in the docked debug panel (default / restored size). */
const DEBUG_VIEWPORT_HEIGHT = 8;
/** Rows of chrome around the debug viewport we leave for when it is maximised (panel
 *  border, tab row, hint row, the bottom scroll-status row, the input dock's
 *  rules/status/prompt). The maximised viewport is the terminal height minus this, clamped
 *  so it never collapses on a tiny terminal. */
const DEBUG_MAX_CHROME_ROWS = 9;
/** Floor for the maximised viewport so a short terminal still shows something usable. */
const DEBUG_MAX_MIN_HEIGHT = 6;

/**
 * TUI-C92 — the dock rows drawn whenever the prompt is, in order down the screen: the blank row the
 * dock opens on, its opening rule, the status bar, the row of air above the prompt, the row of air
 * below it, the hint row, and the closing rule. The status bar and the hint are one row each BY
 * CONSTRUCTION: each truncates with `…` rather than wrapping (DL-7), so no width can make either
 * take a second row out of the conversation's floor. Two places enforce that — `StatusBar.tsx`,
 * where the leading text refuses to shrink and every `<Text>` on the row is `truncate-end`, and
 * the hint row at the foot of this dock, `truncate-end` on the `<Text>` that draws it. What the
 * prompt block — the slash menu, the chord door's query row and the editor — may take is what the
 * terminal has left after these, the optional dock panels, and the conversation's floor; so a row
 * added to the dock is a row taken from the menu, and it is counted here, beside the render that
 * draws it.
 */
const DOCK_CHROME_ROWS = 7;
/**
 * TUI-C92 — the rows the conversation keeps above the dock while the slash menu is open. Three is
 * enough to see that a turn is still streaming and what its last line says; a menu that took them
 * would leave the user choosing a command over a screen that no longer shows what it is for.
 */
const TRANSCRIPT_MIN_ROWS = 3;

/** The clipping-viewport height for the docked panel given the terminal height + maximise state. */
function debugViewportHeight(maximized: boolean, terminalRows: number | undefined): number {
  if (!maximized) return DEBUG_VIEWPORT_HEIGHT;
  const rows = terminalRows && terminalRows > 0 ? terminalRows : 24;
  return Math.max(DEBUG_MAX_MIN_HEIGHT, rows - DEBUG_MAX_CHROME_ROWS);
}

type DistributiveOmitId<T> = T extends unknown ? Omit<T, 'id'> : never;

/** Plain (legacy) `exit` keyword still quits, alongside the `/exit` slash command. */
const isPlainExit = (s: string): boolean => s.trim().toLowerCase() === 'exit';

/**
 * [[TUI-C79]] — how long `quit()` gives the session's own teardown before it leaves anyway.
 *
 * **Why there is a deadline at all.** Every exit routes through `props.onExit`, which answers both
 * fail-closed bridges and then awaits `runner.cleanup()` → the MCP client's `close()` — a network
 * or subprocess close with no timeout of its own. Waiting on it unconditionally would make Ctrl+C
 * conditional on a remote server being well behaved, and raw mode means the byte is not a signal, so
 * there is no kernel-level fallback underneath. On a hung or merely slow close the screen simply
 * reads as "Ctrl+C did nothing", which is the one thing this key must never do.
 *
 * **Why the cleanup is still awaited.** The fail-closed answers (`abortPending` on both bridges) are
 * synchronous and land before the first await, so they are never at risk; what the wait buys is the
 * ordinary case — MCP servers closed, the session log flushed — and that is worth a bounded pause.
 *
 * Two seconds is chosen to sit well past a healthy local teardown and well inside the ~1 s at which
 * a keypress stops feeling connected to the screen. It is not a timeout on the cleanup itself: the
 * work keeps running, it just stops being something the exit is gated on.
 */
export const QUIT_CLEANUP_DEADLINE_MS = 2000;

/**
 * Root TUI component: owns the transcript, the in-progress live turn, and the run
 * lifecycle (one `AbortController` per turn; Esc aborts). It consumes the agent purely as
 * an `AsyncGenerator<AgentStreamEvent>` and folds events through the pure `foldEvents`
 * reducer, so the whole component is testable with a scripted fake agent.
 */
/**
 * GS2-20 — the transcript a resumed conversation opens with: the banner, then one restored item per
 * recorded turn. Ids are assigned from 1 here and the App's id counter starts past them, so a
 * `push` after the seed cannot collide with a seeded key.
 */
function restoredTranscript(target: ResumeTarget): TranscriptItem[] {
  const banner = resumedConversationNotice(target);
  const items: TranscriptItem[] = [
    {
      kind: 'notice',
      id: 1,
      title: banner.title,
      lines: banner.lines,
      tone: banner.tone ?? 'info',
    },
  ];
  for (const turn of target.turns) {
    items.push({
      kind: 'restored',
      id: items.length + 1,
      prompt: turn.prompt ?? '',
      response: turn.response ?? '',
    });
  }
  return items;
}

export function App(props: TuiAppProps): React.ReactElement {
  const { agent, mode, modelDisplayName, readyMessage, exitMessage, initialMessage } = props;
  // GS2-20 — a session started with `--resume` opens on the resumed conversation, not the greeting.
  // Computed once, on mount: a lazy state that is never set again.
  const [seeded] = useState<TranscriptItem[]>(() =>
    props.resumed ? restoredTranscript(props.resumed) : []
  );
  const [transcript, setTranscript] = useState<TranscriptItem[]>(seeded);
  const [live, setLive] = useState<TurnViewModel | null>(null);
  const [running, setRunning] = useState(false);
  /**
   * [[EXT-92]] scope (a) — what the run is waiting on, when that is not the model answering.
   *
   * Held as the whole rendered sentence rather than an activity code, because the words are
   * `core/waitNarration.ts`'s to choose: it is the module that reaches every surface, and a second
   * spelling of the same wait on this one is the drift the exported prefix exists to prevent. The
   * status bar renders it in place of its own default label, so this costs no row.
   */
  const [waitActivity, setWaitActivity] = useState<string | undefined>(undefined);
  const [turnCount, setTurnCount] = useState(props.resumed?.turns.length ?? 0);
  // [[EXT-219]] — background commands running, for the status bar. Never set by the App itself
  // (not even zeroed on `/clear`): the registry is the only authority, and a command `/clear` has
  // killed is still running until its process closes.
  const [backgroundCount, setBackgroundCount] = useState(0);
  // Subagent tree, folded from `gth_subagent` tool calls and the `subagent_event`s that carry each
  // child's activity on the live event stream.
  const [subagents, setSubagents] = useState<SubagentTreeViewModel>(initialSubagentTree);
  // Docked debug panel state (toggled by /debug).
  const [debugVisible, setDebugVisible] = useState(false);
  // TUI-C37 — live mouse state, seeded from the resolved `config.useMouse` and flipped by `/mouse`.
  const [mouseEnabled, setMouseEnabled] = useState(!!props.mouseEnabled);
  const [debugFocused, setDebugFocused] = useState(false);
  const [debugTab, setDebugTab] = useState<DebugTab>(DEBUG_TABS[0]);
  const [debugScroll, setDebugScroll] = useState(0);
  const [debugMaximized, setDebugMaximized] = useState(false);
  const [debugHistory, setDebugHistory] = useState<string[]>([]);
  // TUI-C16: the old combined "system + tools" capture is split across two tabs.
  const [debugSystem, setDebugSystem] = useState<string[]>([]);
  const [debugTools, setDebugTools] = useState<string[]>([]);
  // TUI-C20: the MCP-server overview tab (per-server instructions + prefixed tools).
  const [debugMcp, setDebugMcp] = useState<string[]>([]);
  const [debugResponse, setDebugResponse] = useState<string[]>([]);
  // TUI-C21 — `less`-style incremental search over the focused pane's shared line model. Scoped to
  // debug-pane focus (see the useInput handler): `/` opens the query, `n`/`N` step matches, `Esc`
  // clears. `searchInput` is the "typing the query" mode (owns keys); `searchQuery` is the live
  // query (highlights + count); `searchCurrent` is the 0-based cursor into the match list.
  const [debugSearchInput, setDebugSearchInput] = useState(false);
  const [debugSearchQuery, setDebugSearchQuery] = useState('');
  const [debugSearchCurrent, setDebugSearchCurrent] = useState(0);
  // Whether tool-call panels show their args/result body. Collapsed by default (compact
  // summary lines) so the transcript stays readable; Ctrl+T flips the whole turn's detail,
  // mirroring the docked debug panel's single-key detail toggle.
  const [toolsExpanded, setToolsExpanded] = useState(false);
  // CFG-26 — the session approvals posture. Seeded from props (the resolved config posture); the
  // runner owns the authoritative state, this mirror drives the status-bar mode badge and the
  // state-aware notices.
  const [approvals, setApprovals] = useState(props.initialApprovals);
  // Mirror for the synchronous approval useInput handler, so `y` can read the current posture
  // without a stale closure.
  const approvalsRef = useRef(props.initialApprovals);
  // CFG-39 — the open `/approvals` picker's rows, or null when no picker is showing. Transient
  // chrome: unlike the status notice it is never committed to the transcript, and it owns the
  // keyboard while mounted (the prompt is suspended below, as it is for a pending approval).
  const [approvalsPicker, setApprovalsPicker] = useState<ApprovalPostureChoice[] | null>(null);
  // GS2-112 — the open bare-`/resume` picker's candidates, or null when none is showing. Transient
  // chrome on the same terms as the approvals picker above: never committed to the transcript, and
  // it owns the keyboard while mounted. The list is the snapshot taken when the picker opened; a
  // landed resume replaces the screen, so the picker is closed before the choice is applied.
  const [resumePicker, setResumePicker] = useState<ConversationSummary[] | null>(null);
  // [[EXT-220]] — whether the bare-`/background` list is open. Transient chrome on the same terms
  // as the two pickers above; the rows are the list's own, read live from the registry. The ref is
  // for `pumpHarnessNotices`, which holds back the harness turn any background-command end would
  // start until the list closes (see `BackgroundList`).
  const [backgroundListOpen, setBackgroundListOpen] = useState(false);
  const backgroundListOpenRef = useRef(false);
  const backgroundRegistry = agent.getBackgroundCommands?.();
  // Whether to show the post-`/clear` "history cleared" banner. Hidden again the moment the next
  // user turn starts so it doesn't linger above a fresh conversation.
  const [clearedBanner, setClearedBanner] = useState(false);
  // Tool-approval queue (EXT-9 Phase B2). The head record (if any) is the approval currently
  // shown; while it is non-null the approval prompt OWNS keyboard input and the normal prompt is
  // suspended, so the command can't be typed into the chat box. Additional requests queue behind
  // it (only one approval is shown at a time) and surface as the head is resolved.
  const [approvalQueue, setApprovalQueue] = useState<PendingApproval[]>([]);
  // The head is the approval on screen AND the one that owns the keyboard. Deriving both from this
  // single expression is what keeps those two facts from drifting apart.
  const pendingApproval = approvalQueue[0] ?? null;
  // [[TUI-C99]] — the live turn's view model, held BESIDE the state that renders it.
  //
  // The fold loop keeps the turn in a local while it iterates, so anything written to `live` from
  // outside the loop is overwritten by the next event. An approval is answered from a keystroke,
  // which is exactly outside it — so the loop folds from this ref instead, and the keystroke writes
  // here as well. One value, two writers, no window in which one of them is stale.
  const liveVmRef = useRef<TurnViewModel | null>(null);
  // [[TUI-C99]] — decision notices raised while a turn is in flight, waiting for it to commit.
  //
  // `runTurn` pushes the finished turn in its `finally`, so a notice pushed the moment a key is
  // pressed lands in the transcript BEFORE the turn it was part of and reads as though the decision
  // preceded the work. Held here until the turn's own item is in, they read in the order they
  // happened. Nothing is lost if a turn ends badly: the flush is in the same `finally`.
  const deferredNotices = useRef<DistributiveOmitId<TranscriptItem>[]>([]);
  // [[TUI-C68]] §6.1 — attack halts, queued exactly as approvals are, and for the same reason: the
  // head is what is on screen AND what owns the keyboard, from one expression.
  const [attackQueue, setAttackQueue] = useState<PendingAttackBanner[]>([]);
  const pendingAttack = attackQueue[0] ?? null;
  // [[TUI-C69]] §5.4 — the §5 negotiation's rounds as they happen. A LIST rather than a queue,
  // because nothing is being answered: it is the argument so far, accumulating while the turn is
  // in flight and cleared when the next user turn ends the negotiation.
  const [negotiationRounds, setNegotiationRounds] = useState<LiveNegotiationRound[]>([]);
  // What the human has typed into the banner. Held in a ref BESIDE the state because Ink dispatches
  // every keypress parsed out of one stdin chunk in a synchronous loop: typing `run` can run the
  // handler three times before a single re-render, and reading the state would give all three the
  // pre-`r` value, leaving the buffer as `n`. Every write below sets both.
  const [attackTyped, setAttackTyped] = useState('');
  const attackTypedRef = useRef('');
  // Mirror of toolsExpanded for the slash-command handler (memoized without it in deps), so
  // /verbose can compute the next state without a stale closure or a side effect in the updater.
  const toolsExpandedRef = useRef(false);
  // Likewise a mirror of debugVisible, so the slash dispatch can pass the current panel state
  // into the command context (for state-aware /debug copy) without a stale closure.
  const debugVisibleRef = useRef(false);
  // Same mirror for mouse, so `/mouse` with no argument toggles from the CURRENT state rather than
  // from whatever the dispatch closure captured.
  const mouseEnabledRef = useRef(!!props.mouseEnabled);
  const abortRef = useRef<AbortController | null>(null);
  // GS2-20 — starts past the seeded items so a later push never reuses a seeded key.
  const idRef = useRef(seeded.length);
  const runningRef = useRef(false);
  /**
   * [[EXT-92]] scope (e) — whether the turn now ending was ended by a throw.
   *
   * A ref rather than state because the only reader is the `finally` of the same async function
   * the catch runs in: a `setState` would not be visible there, and the fact has to be true at the
   * instant the turn is committed, not on the next render.
   */
  const turnErroredRef = useRef(false);
  /**
   * GS2-23 — whether a `/compact` is awaiting its summary. Read where `runningRef` is read at
   * submit, so a plain message cannot start a turn on a thread that is about to be rewritten, and
   * a second `/compact` is refused like any idle-only command. Nothing else keys on it.
   */
  const compactingRef = useRef(false);
  /**
   * EXT-161 — the preventive compaction threshold in force, for `/status`.
   *
   * A ref rather than state because nothing on screen re-renders when it changes: it is read only
   * when a slash command is dispatched, and `/status` builds its lines synchronously from the
   * command context while resolving a context window is asynchronous. Seeded on mount and
   * refreshed whenever `/autocompact` moves it.
   */
  const autocompactRef = useRef<AutocompactStatus | undefined>(undefined);
  /**
   * GS2-20 — whether a `/resume <id>` is being resolved. Held for the same reason as
   * `compactingRef`: the thread is about to change under the session, and a turn started now
   * would run on the one being left.
   */
  const resumingRef = useRef(false);
  /**
   * GS2-20 — the conversation this session records under, as `/status` names it. Seeded from the
   * session module and moved here by `/resume`; a ref, because the slash dispatch reads it and
   * nothing renders it.
   */
  const conversationIdRef = useRef<number | undefined>(props.conversationId);
  const turnCountRef = useRef(props.resumed?.turns.length ?? 0);
  /**
   * [[EXT-178]] — which conversation the outstanding recap request still belongs to.
   *
   * The recap is a model call launched detached at the end of a turn, so up to
   * `RUN_RECAP_TIMEOUT_MS` can pass between asking and answering, and the session does not stand
   * still for it: `/clear` empties the transcript the recap is describing, and a new turn can
   * start and finish inside the window. Appending then puts a summary of a wiped conversation onto
   * a blank screen, or files the previous turn's recap under this one.
   *
   * So the request carries the epoch it was made in and drops itself if the epoch has moved. It is
   * bumped by exactly the three events that make a pending recap wrong: a new turn starting,
   * `/clear`, and this component unmounting. It is deliberately NOT `turnCountRef`, which counts
   * turns for the status bar, is incremented after the recap is launched, and is reset to 0 by
   * `/clear` — a counter that goes backwards cannot be compared for staleness.
   */
  const recapEpochRef = useRef(0);
  // Per-turn args buffers for the subagent fold (mirrors foldSubagentTree's internal map).
  const subagentBuffersRef = useRef<Map<string, string>>(new Map());
  const debugFocusedRef = useRef(false);
  // TUI-C10 — mirror of whether the prompt's slash-command menu currently owns navigation keys, so
  // the top-level Tab handler (debug-panel focus) stands down while the menu is open.
  const slashMenuActiveRef = useRef(false);
  // TUI-C79 — the mounted prompt's imperative handle, or null while it is not mounted. Ctrl+C's
  // first rung asks the buffer to scrap itself through this; everything else about the buffer stays
  // inside <PromptInput>, where it lives.
  const promptHandleRef = useRef<PromptInputHandle | null>(null);
  // TUI-C51 — the one thing about the prompt that has to outlive it: the message a command was
  // dispatched beside. The prompt is unmounted in five states below, and two of them (`/approvals`
  // and a bare `/resume` opening their pickers) are entered by a command dispatched FROM the
  // prompt — so the draft is put here, where nothing unmounts, and the prompt takes it back when
  // it returns. It stays a slot rather than state: nothing here renders it, and the prompt empties
  // it as soon as it has it.
  const promptDraftCarryRef = useRef<EditorState | null>(null);
  // TUI-C79 — set the moment a teardown starts, so a second `quit()` can tell "leaving" from
  // "already leaving" and skip straight to the unmount. See `quit()`.
  const quittingRef = useRef(false);
  const { exit } = useApp();
  // TUI-C48 — the full-screen frame is exactly this tall, which is what pins the dock to the
  // terminal floor AND what stops a frame from overflowing the screen (a taller frame loses its
  // top rows silently, as missing content rather than as an error). It also drives the maximised
  // debug viewport, and it is resize-aware: Ink relays out on SIGWINCH but does not re-render.
  // This is the ONE stdout resize subscription in the tree: it is published below through
  // <TerminalSizeProvider>, and every other component that needs the size reads it from there.
  const terminalSize = useTerminalSize();
  const { rows: terminalRows, columns: terminalColumns } = terminalSize;
  // TUI-C48 — where the conversation region's bottom edge sits. The alternate screen has no
  // terminal scrollback, so this is the only way back to what has already been said.
  const {
    scroll: transcriptScroll,
    regionRows: transcriptRegionRows,
    geometry: transcriptGeometry,
    scrollByRows,
    scrollByPages,
    scrollToBottom,
    scrollToStart,
  } = useTranscriptScroll();
  const debugViewport = debugViewportHeight(debugMaximized, terminalRows);
  // PageUp/PageDown step tracks the live viewport so maximise pages by (almost) a full screen.
  const debugPageStep = Math.max(1, debugViewport - 1);
  // [[TUI-C27]] — the Auto-mode tab's lines: the approvals gate's own record of every gated tool
  // call, plus the rater config in force (already held here, since `/approvals` moves it).
  //
  // **Read fresh on every render while that tab is on screen, deliberately, and memoised on
  // nothing.** The decision this tab exists for emits no event: a call the rater approves on its
  // first rating relays nothing to any surface — the tool simply runs — so anything keyed on the
  // approval, negotiation or turn signals the App already has would look live and miss exactly it.
  // A pull costs one render of a capped (50-record) buffer, and only while a user is looking at
  // the tab; every other tab keeps the stable empty array and pays nothing.
  const debugAuto =
    debugVisible && debugTab === 'auto'
      ? renderApprovalDetails(props.readApprovalCaptures?.() ?? [], approvals).split('\n')
      : NO_DEBUG_LINES;
  // The active section's line count drives the real maximum scroll offset, so neither the page
  // step nor the arrow step can push the offset past the end (the over-scroll bug that left
  // PgUp/↑ burning through phantom offset before anything moved — TUI-C11). Single-sourced with
  // DebugPanel via the exported `debugPanelLines` so the clamp matches exactly what is rendered.
  const debugLines = useMemo(
    () =>
      debugPanelLines({
        subagents,
        historyLines: debugHistory,
        systemLines: debugSystem,
        toolsLines: debugTools,
        mcpLines: debugMcp,
        responseLines: debugResponse,
        autoLines: debugAuto,
        activeTab: debugTab,
      }),
    [subagents, debugHistory, debugSystem, debugTools, debugMcp, debugResponse, debugAuto, debugTab]
  );
  const debugLineCount = debugLines.length;
  const debugMaxOffset = Math.max(0, debugLineCount - debugViewport);
  // Match line-indices for the current query over the active tab's lines — one search, every tab
  // uniformly (it runs over whatever `debugPanelLines` produced).
  const debugMatches = useMemo(
    () => findMatches(debugLines, debugSearchQuery),
    [debugLines, debugSearchQuery]
  );
  // TUI-C21 — the three search values the key handler both READS AND WRITES, held in refs as well
  // as state. Ink dispatches every keypress parsed out of one stdin chunk in a synchronous loop, so
  // typing `abc` can run this handler three times before a single re-render: reading the state
  // would give all three the pre-`a` value and the query would end up `c`. Every helper below and
  // every branch of the handler writes the ref beside its setter, which is the whole contract —
  // there is no render-time refresh to fall back on, and adding one would store a value from a
  // render React may never commit.
  const debugSearchInputRef = useRef(false);
  const debugSearchQueryRef = useRef('');
  const debugSearchCurrentRef = useRef(0);
  // The absolute line index of the current match (or -1) — DebugPanel paints it distinctly.
  const currentMatchLine =
    debugMatches.length > 0
      ? debugMatches[Math.min(debugSearchCurrent, debugMatches.length - 1)]
      : -1;
  // Clamp helper shared by every downward scroll (page + arrow) so the offset never exceeds the
  // real maximum; the upward floor stays Math.max(0, …).
  const clampDebugScroll = (next: number) => Math.min(Math.max(0, next), debugMaxOffset);

  // ── TUI-C21 search helpers. They read `debugLines` / `debugMatches` straight from this render:
  // Ink wraps the useInput callback in React's `useEffectEvent`, so the handler that calls them is
  // always the newest committed one, and neither value can change from a search keystroke anyway. ──
  // Clear the search entirely (query, matches, input mode). Leaves the viewport where it is.
  const clearDebugSearch = () => {
    debugSearchInputRef.current = false;
    debugSearchQueryRef.current = '';
    debugSearchCurrentRef.current = 0;
    setDebugSearchInput(false);
    setDebugSearchQuery('');
    setDebugSearchCurrent(0);
  };
  // Set the query, recompute matches off the current lines, reset the cursor to the first match and
  // jump the viewport to it (reusing TUI-C11's scroll offset). Incremental: called on every keystroke.
  const setDebugSearch = (query: string) => {
    debugSearchQueryRef.current = query;
    setDebugSearchQuery(query);
    const matches = findMatches(debugLines, query);
    debugSearchCurrentRef.current = 0;
    setDebugSearchCurrent(0);
    if (matches.length > 0) {
      setDebugScroll(scrollOffsetForLine(matches[0], debugViewport, debugLines.length));
    }
  };
  // Move to the next (+1) / previous (-1) match with wrap-around and jump the viewport to it.
  const stepDebugSearch = (dir: number) => {
    const matches = debugMatches;
    if (matches.length === 0) return;
    const next = stepMatch(matches, debugSearchCurrentRef.current, dir);
    debugSearchCurrentRef.current = next;
    setDebugSearchCurrent(next);
    setDebugScroll(scrollOffsetForLine(matches[next], debugViewport, debugLines.length));
  };

  // Built once per session; a plain array so later layers (EXT-5) could append commands.
  const registry = useMemo(() => createCommandRegistry(), []);

  const nextId = () => (idRef.current += 1);
  // Distributive omit so each union member keeps its own fields (a plain
  // Omit<TranscriptItem,'id'> collapses to the shared `kind` key only).
  const push = (item: DistributiveOmitId<TranscriptItem>) =>
    setTranscript((t) => [...t, { ...item, id: nextId() } as TranscriptItem]);

  /**
   * [[TUI-C99]] — commit a decision notice where it belongs relative to the turn it was part of.
   *
   * While a turn is in flight that is *after* the turn's own item, which does not exist yet, so the
   * notice waits in {@link deferredNotices}; `runTurn`'s `finally` flushes the queue immediately
   * after pushing the turn. Outside a turn — a sticky answer whose write landed after the turn
   * ended — there is nothing to wait for and it goes straight in, which is already after it.
   *
   * The two branches cannot interleave: both the enqueue and the flush are synchronous, and the
   * flush runs in the same block that clears `runningRef`.
   */
  const pushDecisionNotice = (item: DistributiveOmitId<TranscriptItem>) => {
    if (runningRef.current) deferredNotices.current.push(item);
    else push(item);
  };

  /** Commit every deferred decision notice, oldest first, and empty the queue. */
  const flushDecisionNotices = () => {
    const queued = deferredNotices.current;
    deferredNotices.current = [];
    for (const item of queued) push(item);
  };

  /**
   * [[TUI-C99]] — set the live turn through the ref that {@link liveVmRef} documents, so the fold
   * loop and the approval keystroke are writing to one value rather than two.
   */
  const setLiveTurn = (next: TurnViewModel | null) => {
    liveVmRef.current = next;
    setLive(next);
  };

  const runTurn = useCallback(
    async (userInput: string, harness?: HarnessTurn) => {
      // A new exchange supersedes the post-/clear banner; drop it so it doesn't sit above
      // the fresh conversation.
      setClearedBanner(false);
      // [[EXT-178]] — and it supersedes the previous turn's recap, which may still be in flight.
      recapEpochRef.current += 1;
      // [[EXT-217]] — a harness turn is shown as what it is, a notice from gaunt-sloth, never as a
      // line the user typed: the transcript must not put a build log's words in the user's mouth
      // any more than the runner may.
      if (harness) {
        push({
          kind: 'notice',
          title: HARNESS_TURN_TITLE,
          lines: harness.lines,
          // [[EXT-219]] — muted: technical detail from gaunt-sloth, not the model's voice.
          tone: 'muted',
        });
      } else {
        push({ kind: 'user', text: userInput });
      }
      // [[TUI-C69]] §5.4 — a new user turn is a person being reached, which ENDS any negotiation
      // still standing (the runner clears its own transcript on the same event). Rounds from the
      // previous turn left on the dock would claim an argument that is over.
      setNegotiationRounds([]);
      const ac = new AbortController();
      abortRef.current = ac;
      runningRef.current = true;
      setRunning(true);
      // [[EXT-92]] — both per-turn facts start clean. `turnErroredRef` (scope e) is set by the
      // catch and read by the `finally`; `waitActivity` (scope a) is a label the status bar may
      // still be holding from the previous turn's last wait.
      turnErroredRef.current = false;
      setWaitActivity(undefined);
      setLiveTurn(initialTurnViewModel());
      // Fresh args-buffer map per turn so partial `gth_subagent` JSON from a prior turn never bleeds
      // in.
      subagentBuffersRef.current = new Map();
      try {
        const events = harness ? harness.run(ac.signal) : agent.runTurn(userInput, ac.signal);
        for await (const event of events) {
          // [[EXT-92]] scope (a) — an event arriving IS the wait ending. Clearing here rather than
          // waiting for a paired "done" narration is what keeps the core signal one-way and the
          // plain surface to exactly one line per wait: there is no end message to emit, so there
          // is none to print. The status bar falls back to its own default label.
          setWaitActivity(undefined);
          // [[TUI-C99]] — folded from the REF, not from a local: an approval answered mid-turn
          // writes the outcome onto its tool call from a keystroke, and a local carried across the
          // loop would overwrite it on the very next event the resumed run produces.
          setLiveTurn(foldEvents(liveVmRef.current ?? initialTurnViewModel(), event));
          // Fold `gth_subagent` calls and their children's events into the debug panel's tree.
          setSubagents((tree) => foldSubagentEvents(tree, event, subagentBuffersRef.current));
        }
      } catch (err) {
        // [[TUI-C71]] — a run-ending approvals stop is the one error whose text is model-authored
        // by construction: on an `attack` verdict the rater judged the command's own structure to
        // evidence compromise, so the string most likely to be crafted to forge this surface's
        // chrome is the string this catch prints. It gets its own item kind, which paints the
        // untrusted halves through the [[TUI-C26]] gutter instead of into one re-wrappable
        // `<Text>`. Every other failure is ordinary runtime text and stays a `system` line.
        if (err instanceof ApprovalStopError) {
          push({ kind: 'stop', parts: err.parts });
        } else {
          // [[EXT-92]] scope (b) — a provider error is rendered as prose here, and the raw payload
          // rides along in a field this item's renderer never prints.
          //
          // The whole defect was on this line. `err.message` for an OpenRouter refusal is
          // `Provider returned error | metadata: {…}` — upstream flattens its own structured
          // metadata into the message — so the user read a JSON blob while the provider's own
          // sentence, its remedy hint, and the fact that it was a SHARED pool rather than their
          // quota all sat unread inside it. Nothing had been lost: the same fields are still
          // objects on `err`, which is why this needed a renderer rather than a parser.
          // `providerErrorNotice` returns null for the ordinary runtime errors it has nothing to
          // add to, and those keep exactly the rendering they had.
          const notice = providerErrorNotice(err);
          push({
            kind: 'system',
            level: 'error',
            text: notice?.text ?? (err instanceof Error ? err.message : String(err)),
            ...(notice ? { raw: notice.raw } : {}),
          });
        }
        // [[EXT-92]] scope (e) — remember that this turn was ended by the failure above, so the
        // `finally` can commit it as a turn that STOPPED rather than one that finished. An
        // approvals stop is deliberately excluded: it already commits its own `stop` item saying
        // so in full, and marking the turn as well would state the same ending twice.
        if (!(err instanceof ApprovalStopError)) turnErroredRef.current = true;
      } finally {
        // [[EXT-92]] scope (a) — the turn is over, so nothing is being waited on. In the `finally`
        // because the endings that most need it are the ones that reach neither the loop's normal
        // exit nor the catch: a turn cancelled mid-rating would otherwise leave the bar naming a
        // wait that no longer exists.
        setWaitActivity(undefined);
        const vm = liveVmRef.current ?? initialTurnViewModel();
        push({
          kind: 'assistant',
          turn: turnErroredRef.current ? { ...vm, endedInError: true } : vm,
        });
        // [[EXT-159]] — and, immediately under the answer, why the turn ended when that is not
        // simply "the model finished".
        //
        // **This is the surface the whole node is about.** Most people never make a debug dump, the
        // ones who hit a silent stop have usually quit before anyone can ask for one, and reading a
        // dump is a skill that fails; so a run that stops has to say so here, in the transcript,
        // while the person is still looking at it. In the `finally` because the endings that need
        // it most reach neither the loop's normal exit nor the catch: a cancelled turn returns
        // cleanly with nothing on screen, which is exactly the shape that gets blamed on the
        // provider for months.
        //
        // The REASON is committed, not a rendered line — the words are derived in the component, so
        // the transcript holds the classification itself.
        try {
          const reason = agent.getTerminationReason?.() ?? null;
          if (reason && shouldAnnounceTermination(reason)) push({ kind: 'termination', reason });
          // [[EXT-158]] — and the other silence: a turn that ended cleanly with its own checklist
          // still carrying work. `shouldAnnounceTermination` declines `completed`, correctly — an
          // ordinary answer needs no epitaph — which is exactly why this case had nothing at all.
          //
          // Committed as an ordinary `notice` item rather than a transcript kind of its own. The
          // termination item earns its kind by carrying the REASON value so the transcript holds
          // the classification rather than a rendered line; this fact has no such closed taxonomy
          // to preserve, and a new kind would buy a second row-count case and a second renderer for
          // a title and three lines the generic notice already draws.
          //
          // [[EXT-178]] — and its successor when the user has switched the recap on. The two speak
          // for the same population, so exactly one of them is drawn: `runEndReport` decides, with
          // the recap already resolved, and a recap that never arrived leaves the notice standing.
          //
          // **Detached from the turn's teardown, and that is the whole reason it is down here.**
          // A recap is a model call made after the answer is already on screen; awaiting it in this
          // `finally` would keep the spinner running and the prompt away for as long as a provider
          // takes to reply, which is a worse thing to do to a finished turn than a late paragraph.
          // The transcript is append-only and this lands at the bottom, where the reader is. With
          // the default `off` rung nothing is contacted and the notice lands as it always did.
          const work = agent.getOutstandingWork?.() ?? null;
          const ending = reason;
          // Detached means the session can move on underneath it, so the request carries the epoch
          // it was made in and says nothing if `recapEpochRef` has moved on — see that ref.
          const epoch = recapEpochRef.current;
          void (async () => {
            try {
              const recap = (await agent.requestRunRecap?.(ending)) ?? null;
              if (recapEpochRef.current !== epoch) return;
              const report = runEndReport(recap, work, ending);
              if (report.kind !== 'silent') {
                push({
                  kind: 'notice',
                  title: report.notice.title,
                  lines: report.notice.lines,
                  tone: report.kind === 'recap' ? 'info' : 'warn',
                });
              }
            } catch {
              /* fail-soft: explaining a turn must never be what breaks the session */
            }
          })();
        } catch {
          /* fail-soft: explaining a turn must never be what breaks the session */
        }
        // [[TUI-C99]] — the decisions taken during the turn, committed straight after it so the
        // record reads in the order it happened. Before `runningRef` is cleared is fine and after
        // would be too: both are in this synchronous block, and nothing between them enqueues.
        flushDecisionNotices();
        setLiveTurn(null);
        // [[TUI-C113]] — a dispatch the turn did not see finish is over now; see settleSubagentTree.
        setSubagents(settleSubagentTree);
        setRunning(false);
        runningRef.current = false;
        abortRef.current = null;
        turnCountRef.current += 1;
        setTurnCount(turnCountRef.current);
        // The turn's prose, re-joined exactly as the deltas built it: segments changed where the
        // text is drawn, never what the assistant said, so history keeps the same string. An
        // approval outcome hangs off a TOOL call, and `turnText` reads `text` segments alone, so
        // nothing this node added can reach the model's history.
        props.onTurnComplete?.(userInput, turnText(vm));
        // [[EXT-217]] — a background command that ended DURING this turn waited for it; now the
        // turn is over, its notice starts the next one. Deferred a tick so this turn's teardown
        // commits first.
        setTimeout(() => pumpHarnessNoticesRef.current(), 0);
      }
    },
    // props is stable for the session; intentionally run-once-bound
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  /**
   * [[EXT-217]] — **a background command's end starts a turn of its own** once nothing else holds
   * the session (Andrew's ruling: "run the tests in the background and tell me" has to actually
   * tell the user without them typing first).
   *
   * Called on every end, after every turn, after a `/compact` or `/resume` settles, and when the
   * `/background` list closes. While a turn, a compaction or a resume is in flight, or that list
   * is open, it does nothing: the end stays queued in the
   * runner, and the call at the end of that work delivers it — so each end is delivered exactly
   * once, all ends queued together going out as one turn. Read through a ref so the subscription
   * and the timers always reach the current closure.
   */
  const pumpHarnessNotices = () => {
    if (
      runningRef.current ||
      compactingRef.current ||
      resumingRef.current ||
      // [[EXT-220]] — ANY end waits while the `/background` list is open (a stop made from it, and
      // an exit nobody asked for alike); closing the list pumps. So the agent's answer does not
      // stream in under the list, and several ends go out as one turn.
      backgroundListOpenRef.current
    )
      return;
    const turn = agent.takeHarnessTurn?.();
    if (!turn) return;
    void runTurn(`${HARNESS_TURN_TITLE}\n${turn.lines.join('\n')}`, turn);
  };
  const pumpHarnessNoticesRef = useRef(pumpHarnessNotices);
  useLayoutEffect(() => {
    pumpHarnessNoticesRef.current = pumpHarnessNotices;
  });

  useEffect(() => {
    if (!agent.subscribeHarnessNotices) return;
    return agent.subscribeHarnessNotices(() => {
      // Deferred a tick: an end can be recorded from inside a tool call the runner is still
      // unwinding, and the pump must see the turn's own state settled first.
      setTimeout(() => pumpHarnessNoticesRef.current(), 0);
    });
  }, [agent]);

  // [[EXT-219]] — the status bar's background count, pushed by the registry on every start and
  // end. The subscription reports the current count at once, so a command already running when
  // the App mounts is counted too.
  useEffect(() => {
    if (!agent.subscribeBackgroundCount) return;
    return agent.subscribeBackgroundCount((count) => setBackgroundCount(count));
  }, [agent]);

  /**
   * Leave the session: run the module's teardown, then unmount — but never wait on the teardown
   * forever, and never make the user press the key twice with nothing to show for the first press.
   *
   * Three properties, each of them load-bearing:
   *
   *  1. **Bounded.** `exit()` happens when the teardown settles OR at
   *     {@link QUIT_CLEANUP_DEADLINE_MS}, whichever comes first — see that constant for why. The
   *     latch means the loser of that race is a no-op rather than a second unmount.
   *  2. **A second press force-exits.** While a teardown is in flight the app is still mounted and
   *     still reading the keyboard, so the reflex when nothing appears to happen is to press again;
   *     that press leaves at once. It is safe because the teardown it skips waiting for is already
   *     running and every step of it latches.
   *  3. **A teardown that THROWS still exits.** `.then(leave, leave)` rather than `.finally(leave)`:
   *     `finally` re-raises the rejection into the promise it returns, which nothing here awaits, so
   *     a cleanup that threw would exit AND raise an unhandled rejection on the way out.
   *
   * The timer is `unref`'d because a pending exit deadline is never a reason to hold the process
   * open — if everything else has finished, leaving is exactly what was wanted.
   */
  const quit = useCallback(() => {
    if (quittingRef.current) {
      exit();
      return;
    }
    quittingRef.current = true;

    let left = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const leave = () => {
      if (left) return;
      left = true;
      if (deadline !== undefined) clearTimeout(deadline);
      exit();
    };

    deadline = setTimeout(leave, QUIT_CLEANUP_DEADLINE_MS);
    deadline.unref?.();
    void Promise.resolve(props.onExit?.()).then(leave, leave);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exit]);

  // Flip the tool-detail mode and commit the matching notice. Single-sourced so the `/verbose`
  // command and the Ctrl+T key handler give the user identical, state-aware feedback (TUI-C14).
  const toggleTools = useCallback(() => {
    const next = !toolsExpandedRef.current;
    toolsExpandedRef.current = next;
    setToolsExpanded(next);
    const { title, lines, tone } = toolsToggleNotice(next);
    push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // TUI-C37 — apply a `/mouse` toggle. The session module owns the escape sequences, so this
  // updates the state the registry and the hint copy read, then asks it to act.
  const applyMouse = useCallback(
    (next: boolean) => {
      mouseEnabledRef.current = next;
      setMouseEnabled(next);
      props.onSetMouse?.(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // CFG-27 — apply an approvals RUNG change (`/approvals <rung>`). The runner owns the posture,
  // so ask it to apply the rung, mirror the LANDED posture into local state + ref (drives the
  // status badge), and commit the state-aware notice. Falls back to a clear system line when the
  // agent has no runner (the fixture agent omits the method).
  const applyApprovalRung = useCallback(
    (rung: ApprovalRung): void => {
      if (!agent.setApprovalRung) {
        push({
          kind: 'system',
          level: 'warning',
          text: 'Approvals are unavailable in this session.',
        });
        return;
      }
      // The notice is built from what the runner RETURNS, never from what we asked for, so the
      // copy can only ever describe the posture actually in force.
      const landed = agent.setApprovalRung(rung);
      approvalsRef.current = landed;
      setApprovals(landed);
      const { title, lines, tone } = approvalsRungNotice(landed);
      push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  // CFG-26/CFG-39 — `/approvals` with no argument: DISPLAY the posture, then OFFER the picker.
  //
  // Both halves, because they answer two different questions people ask at this moment: "what am I
  // on right now" (the notice — with the rater profile, the grant counts and the deny count, none
  // of which a picker row carries) and "what else could I be on" (the picker). The notice is
  // committed to the transcript and stays; the picker is transient chrome that vanishes on Enter or
  // Esc. Reading the posture never touches the runner's state — only a row selection does.
  const showApprovals = useCallback((): void => {
    if (!agent.getApprovals) {
      push({
        kind: 'system',
        level: 'warning',
        text: 'Approvals are unavailable in this session.',
      });
      return;
    }
    const { approvals: current, allowlist, refusals, grants, trust } = agent.getApprovals();
    approvalsRef.current = current;
    setApprovals(current);
    // `interactive` suppresses the notice's TEXT copy of the mode list, because the picker below is
    // about to render the same four rows. Every non-TTY surface leaves it unset and gets the text.
    const { title, lines, tone } = approvalsStatusNotice(
      current,
      allowlist,
      refusals,
      grants,
      trust,
      { interactive: true }
    );
    push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
    // [[EXT-107]] — the refusals as a SECOND notice, after the posture one. Two notices rather than
    // a longer one: this pane is full to the row once the picker below is up, so rows added to the
    // posture notice scroll its own heading — the mode the user just asked about — off the top.
    const refused = approvalsRefusalsNotice(refusals);
    if (refused) {
      push({
        kind: 'notice',
        title: refused.title,
        lines: refused.lines,
        tone: refused.tone ?? 'info',
      });
    }
    // Only offer to CHANGE the mode when this session can actually apply one.
    if (agent.setApprovalRung) setApprovalsPicker(approvalPostureChoices(current.rung));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);

  // [[EXT-107]] — `/approvals undeny <n>`: lift one refusal. Same division as the rung and the
  // trust change — the runner owns the lists, applies the removal and reports what LANDED, and the
  // notice is built from that, never from what was asked for. This is the escape hatch from a
  // refusal that is now written to a project file, so it degrades loudly rather than silently when
  // a session has no runner behind it.
  const liftRefusal = useCallback(
    (index: number): void => {
      if (!agent.liftRefusal) {
        push({
          kind: 'system',
          level: 'warning',
          text: 'Approvals are unavailable in this session.',
        });
        return;
      }
      const { title, lines, tone } = approvalsUndenyNotice(agent.liftRefusal(index));
      push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  // EXT-70 §4.7.1 — `/approvals trust|untrust <server> <hint…>`: believe, or stop believing,
  // specific annotation hints from one MCP server for this session. Same division as the rung: the
  // runner owns the posture, applies the change and reports what LANDED, and the notice is built
  // from that — never from what was asked for.
  const applyMcpTrust = useCallback(
    (request: McpTrustRequest): void => {
      if (!agent.setMcpAnnotationTrust) {
        push({
          kind: 'system',
          level: 'warning',
          text: 'Approvals are unavailable in this session.',
        });
        return;
      }
      const change = agent.setMcpAnnotationTrust(request.server, request.hints, request.believe);
      const { title, lines, tone } = approvalsTrustNotice(change);
      push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  // GS2-23 — `/compact [focus]`: fold the older conversation into a summary in the MODEL's
  // context. Same division as the approvals family — the runner owns the thread, does the folding
  // and reports what LANDED, and the notice is built from that. The on-screen transcript is
  // deliberately left alone: it is the person's record, and the notice says so. Async because the
  // summary is a model call that takes seconds, which is also why the line goes up first (DL-1)
  // and why `compactingRef` holds the prompt to slash commands until it settles.
  const applyCompaction = useCallback(
    async (focus?: string): Promise<void> => {
      if (!agent.compactConversation) {
        const { title, lines, tone } = compactionUnavailableNotice();
        push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
        return;
      }
      compactingRef.current = true;
      push({ kind: 'system', level: 'info', text: COMPACTING_LINE });
      try {
        const outcome = await agent.compactConversation(focus === undefined ? {} : { focus });
        const { title, lines, tone } = compactionNotice(outcome, focus);
        push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
      } catch (err) {
        const { title, lines, tone } = compactionFailedNotice(
          err instanceof Error ? err.message : String(err)
        );
        push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
      } finally {
        compactingRef.current = false;
        setTimeout(() => pumpHarnessNoticesRef.current(), 0);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  // EXT-161 — `/autocompact [budget]`: report or move the preventive compaction threshold.
  //
  // The status is held in a ref as well as pushed as a notice, because `/status` renders from the
  // SYNCHRONOUS command context and resolving a window is async. Refreshing the ref here (and once
  // on mount, below) is what makes `/status` report a session override rather than the value it
  // replaced — a `/status` still calling a hand-typed number "models.dev-derived" would send the
  // next diagnosis to the wrong place entirely.
  const applyAutocompact = useCallback(
    async (request: { show: true } | { budget: TokenBudget }): Promise<void> => {
      const commit = (notice: { title: string; lines: string[]; tone?: CommandNoticeTone }) =>
        push({ kind: 'notice', ...notice, tone: notice.tone ?? 'info' });
      const changed = !('show' in request);
      const run = changed
        ? agent.setAutocompactThreshold?.(request.budget)
        : agent.getAutocompactStatus?.();
      if (!run) {
        commit(autocompactUnavailableNotice());
        return;
      }
      const status = await run;
      autocompactRef.current = status;
      commit(status ? autocompactNotice(status, changed) : autocompactUnavailableNotice());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent]
  );

  // EXT-161 — seed the `/status` snapshot once the session is up. Fire-and-forget and fail-soft:
  // an unresolved threshold leaves the ref undefined, and `/status` then says nothing about
  // compaction rather than claiming a state it does not know.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const status = await agent.getAutocompactStatus?.();
        if (!cancelled) autocompactRef.current = status;
      } catch {
        /* a status line must never be able to take the session down */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent]);

  // GS2-20 — `/resume [<id>]`. The agent resolves and applies through the one seam `--resume`
  // uses at boot and reports what was decided; this only renders that decision. A landed resume
  // replaces the screen: the transcript on it belonged to the conversation being left, and the
  // model is now continuing another one, so the banner and the restored turns take its place —
  // the same wipe `/clear` does, without the cleared banner, because nothing was discarded (the
  // conversation left keeps everything recorded under it). Bare, this surface offers the picker
  // below; the readline session prints the list.
  //
  // GS2-112 — **why the interactive picker is one branch here and not a new protocol field.**
  //
  // `/resume` returns `resume?: { id?: number }`, and the missing id is not an omission to be
  // filled in later: the command is pure and cannot reach the store or the runner, so the no-id
  // case has always meant *the surface fulfils this*, which is what every other surface already
  // does with it. The Ink TUI can show a list and read arrow keys; the readline session can print
  // one; a server surface has no user at a keyboard at all. Choosing is therefore the surface's
  // answer to the same request, and nothing in the request needs to change for this surface to
  // give a better one.
  //
  // The alternative was weighed and rejected rather than overlooked. A cross-package chooser — a
  // new result field carrying candidates, or a `chooseConversation` callback threaded from the
  // agent down into the component — would put a widget's contract in the module both surfaces
  // read from, to serve one surface, and would still leave this branch deciding when to open it.
  // It buys nothing: the candidates are already here (`props.listResumeCandidates`, wired in
  // `tuiSessionModule`), and the id the user picks re-enters the with-id path below, which is the
  // same code `--resume <id>` runs at boot. One branch, one new component, no new protocol.
  //
  // **The readline surface keeps the printed list deliberately.** It is not a fallback that has
  // been left behind: with no Ink tree there is nothing to arrow through, and the printed ids
  // remain the only way in on that surface — so `resumableConversationsNotice` stays its list
  // builder, and no picker wording is allowed to leak into it (pinned by a spec).
  /** [[EXT-220]] — commit one `/background` notice to the transcript. */
  const commitBackgroundNotice = (notice: SlashCommandNotice): void =>
    push({
      kind: 'notice',
      title: notice.title,
      lines: notice.lines,
      tone: notice.tone ?? 'info',
    });
  /** [[EXT-220]] — show one command's output; the list's view keys and `/background output`. */
  const viewBackgroundOutput = (handle: string): void =>
    commitBackgroundNotice(backgroundOutputNotice(agent.getBackgroundCommands?.(), handle));
  /** [[EXT-220]] — stop one command as the user; the list's stop keys and `/background stop`. */
  const stopBackgroundCommand = (handle: string): void => {
    void stopBackgroundCommandAsUser(agent.getBackgroundCommands?.(), handle).then(
      commitBackgroundNotice
    );
  };
  /** [[EXT-220]] — close the list, then deliver whatever ended while it was open. */
  const closeBackgroundList = (): void => {
    backgroundListOpenRef.current = false;
    setBackgroundListOpen(false);
    setTimeout(() => pumpHarnessNoticesRef.current(), 0);
  };

  /**
   * [[EXT-220]] — fulfil `/background`. Bare, it opens the interactive list — unless there is
   * nothing to list, when it commits the notice that says so rather than opening an empty list
   * (`ResumePicker`'s rule). `list`, `output` and `stop` commit the shared notices readline prints.
   */
  const applyBackground = (action: BackgroundAction): void => {
    const registry = agent.getBackgroundCommands?.();
    if ('open' in action) {
      if (!hasBackgroundEntries(registry)) {
        commitBackgroundNotice(backgroundListNotice(registry));
        return;
      }
      backgroundListOpenRef.current = true;
      setBackgroundListOpen(true);
      return;
    }
    if ('list' in action) commitBackgroundNotice(backgroundListNotice(registry));
    else if ('output' in action) viewBackgroundOutput(action.output);
    else stopBackgroundCommand(action.stop);
  };
  const applyBackgroundRef = useRef(applyBackground);
  useLayoutEffect(() => {
    applyBackgroundRef.current = applyBackground;
  });

  /**
   * GS2-123 — fulfil `/a2a` through the session's `A2AExposeSession` and commit the notice it
   * resolves with. Awaited here, so the dispatch handler stays synchronous like every other effect.
   */
  const applyA2A = (action: A2AAction): void => {
    if (!agent.applyA2A) {
      commitBackgroundNotice(a2aUnavailableNotice());
      return;
    }
    void agent
      .applyA2A(action)
      .then(commitBackgroundNotice, (error: unknown) =>
        commitBackgroundNotice(
          a2aExposeFailedNotice(error instanceof Error ? error.message : String(error))
        )
      );
  };
  const applyA2ARef = useRef(applyA2A);
  // A system line per transition of a task the exposed agent serves, so the user can see their
  // machine running someone else's request. The served agent's own status and model stream go to
  // the debug log, never here (see `a2aExpose.ts`).
  const pushA2ATaskEvent = (event: ServedTaskEvent): void =>
    push({ kind: 'system', level: 'a2a', text: a2aTaskEventLine(event).text });
  const pushA2ATaskEventRef = useRef(pushA2ATaskEvent);
  useLayoutEffect(() => {
    applyA2ARef.current = applyA2A;
    pushA2ATaskEventRef.current = pushA2ATaskEvent;
  });
  useEffect(() => {
    if (!agent.subscribeA2ATaskEvents) return;
    return agent.subscribeA2ATaskEvents((event) => pushA2ATaskEventRef.current(event));
  }, [agent]);

  const applyResume = useCallback(
    async (id?: ConversationRef | number): Promise<void> => {
      const commit = (notice: { title: string; lines: string[]; tone?: CommandNoticeTone }) =>
        push({
          kind: 'notice',
          title: notice.title,
          lines: notice.lines,
          tone: notice.tone ?? 'info',
        });
      if (id === undefined) {
        // A session with no store behind it cannot list anything, let alone offer it: this prop is
        // wired only where history is on and a store opened, so its absence is the same "resume is
        // unavailable here" the with-id path reports below.
        if (!props.listResumeCandidates) {
          commit(resumeUnavailableNotice());
          return;
        }
        const candidates = props.listResumeCandidates();
        // With nothing to offer, say so and open nothing. An empty <SelectList> renders a "no
        // matches" line and its Enter is inert, so a picker here would be a modal the user can
        // only escape from — strictly worse than the sentence, which also explains what makes a
        // conversation resumable.
        if (candidates.length === 0) {
          commit(resumableConversationsNotice(candidates));
          return;
        }
        setResumePicker(candidates);
        return;
      }
      if (!agent.resumeConversation) {
        commit(resumeUnavailableNotice());
        return;
      }
      // The integer form can be compared before anything is looked up; a run id is resolved first,
      // and the seam refuses one that names this conversation with the same notice.
      const ref = toConversationRef(id);
      if (ref.kind === 'id' && ref.id === conversationIdRef.current) {
        commit(resumeSameConversationNotice(ref.id));
        return;
      }
      resumingRef.current = true;
      try {
        const resolution = await agent.resumeConversation(id);
        if (!resolution.ok) {
          commit(resumeRefusalNotice(resolution.refusal, { inSession: true }));
          return;
        }
        const { target } = resolution;
        conversationIdRef.current = target.conversationId;
        // Everything derived from the conversation being left goes with it: the subagent tree and
        // the debug captures describe turns of that conversation.
        setSubagents(initialSubagentTree());
        setDebugHistory([]);
        setDebugSystem([]);
        setDebugTools([]);
        setDebugMcp([]);
        setDebugResponse([]);
        setClearedBanner(false);
        const items = restoredTranscript(target);
        // Re-key the seeded ids past whatever this session has already committed, so the restored
        // items cannot collide with a key still on screen for a frame.
        const base = idRef.current;
        idRef.current = base + items.length;
        setTranscript(items.map((item) => ({ ...item, id: base + item.id }) as TranscriptItem));
        turnCountRef.current = target.turns.length;
        setTurnCount(target.turns.length);
      } catch (err) {
        commit(resumeFailedNotice(err instanceof Error ? err.message : String(err)));
      } finally {
        resumingRef.current = false;
        setTimeout(() => pumpHarnessNoticesRef.current(), 0);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent, props.listResumeCandidates]
  );

  // [[TUI-C68]] §6.1 — answer the attack banner and dequeue it. `run-anyway` runs exactly one
  // command, so it is the only answer that gets a notice: what a user cannot otherwise observe is
  // the SCOPE of what they granted (the command running is visible; only this one running is not),
  // and the wording is core's so neither surface can promise a persistence the runner never
  // performs. `stop` gets none — the runner throws the halt, whose message is the whole
  // explanation and already reaches the transcript through runTurn's catch.
  const resolveAttack = (answer: AttackHaltAnswer): void => {
    const head = pendingAttack;
    if (!head) return;
    head.resolve(answer);
    attackTypedRef.current = '';
    setAttackTyped('');
    setAttackQueue((q) => q.slice(1));
    if (answer !== 'run-anyway') return;
    push({
      kind: 'notice',
      title: 'Running a command the rater called an attack',
      lines: [attackBannerCopy().granted],
      tone: 'warn',
    });
  };

  // Resolve the currently-shown approval (the queue head) and commit a brief notice so the
  // decision reads in the transcript (TUI-C14 notice conventions). Dequeues the head so the next
  // queued approval (if any) surfaces. Approve carries the chosen scope; reject is fail-closed.
  //
  // [[EXT-150]] — **an answer that promises a FILE waits to be told what it got.** The two `always`
  // answers ask for something the runner may not be able to do: [[EXT-149]] degrades an `always`
  // whose write did not reach disk to the session answer it really is, and decides that only after
  // this surface's decision has already been handed back. Written from the keystroke, the
  // confirmation is a claim about a file nobody has tried to write yet — and on a checkout that
  // cannot be written it says *saved to this project* beside core's own ERROR naming the file it
  // could not save to. So `resolve` now answers back, and the two sticky notices are committed from
  // what LANDED (DL-4: confirming something that did not happen is a transparency failure).
  //
  // **One notice, once, when it is known** — never an optimistic line corrected afterwards. A claim
  // that appears and then changes is its own defect, and a user who read the first version has
  // already acted on it.
  const resolveApproval = (
    decision: 'once' | 'session' | 'always' | 'reject' | 'reject-always'
  ): void => {
    const head = pendingApproval;
    if (!head) return;
    /**
     * [[TUI-C99]] — put the one-line outcome on the row of the call it is about, and say whether
     * that worked.
     *
     * It can fail, and the failure is not hypothetical: `PendingToolInterrupt.id` is recovered
     * defensively from the suspended graph's own messages and is documented as absent-able, so a
     * decision may have no call to attach to. The answer is that the caller keeps the notice in
     * that case, and what that buys is precise: **the RECORD survives, and the on-screen
     * attribution waits for the turn.** The kept notice goes through `pushDecisionNotice` like
     * every other one, so mid-turn it is held until `runTurn`'s `finally` commits the turn it
     * belonged to. Between the keystroke and that moment the call's own row says what became of the
     * call — a refusal renders as `✗ … [error]` carrying the message the model was given — and
     * nothing on screen says a person is who decided it.
     *
     * That gap is the cost of committing behind the turn rather than ahead of it, and it is the
     * trade this node made deliberately: a notice pushed on the keystroke lands above the whole
     * turn it was part of, which is the inversion the node exists to remove. Read it as a known
     * consequence, not as an oversight to quietly fix by pushing early.
     */
    const showOutcomeOnRow = (decision: ApprovalDecisionKind): boolean => {
      const vm = liveVmRef.current;
      if (!vm) return false;
      const next = recordApprovalDecision(vm, head.pending.id, {
        decision,
        request: head.pending,
      });
      if (next === vm) return false;
      setLiveTurn(next);
      return true;
    };
    // [[EXT-150]] — **dequeue on the keystroke, ahead of any wait.** The dialog leaving the screen
    // is what makes the answer feel taken, and the next queued approval must surface at once. A
    // dequeue moved below the wait would hold the interface for as long as a write takes, and hold
    // it forever if the outcome never came — trading a false sentence for a wedged prompt.
    setApprovalQueue((q) => q.slice(1));
    const rejecting = decision === 'reject' || decision === 'reject-always';
    const onRow = showOutcomeOnRow(rejecting ? 'rejected' : 'approved');
    // [[TUI-C99]] — the fallback [[EXT-137]]'s audit record falls back TO. An interrupt with no
    // usable `id` has no row to carry an outcome line, and therefore nothing that Ctrl+T could
    // open; without this the request a human answered would leave no trace of what it said. It is
    // committed behind the turn rather than ahead of it, so it does not reintroduce the inversion.
    if (!onRow) pushDecisionNotice({ kind: 'approval', pending: head.pending });
    if (rejecting) {
      // [[TUI-C26]] §6 — *always reject* is a rejection that is also REMEMBERED: the runner records
      // a deny entry for this call, and the matcher consults it before anything else, so the next
      // identical call never reaches a person. `once` is the ordinary refusal and the fallthrough
      // every unbound key lands on.
      const sticky = decision === 'reject-always';
      // EXT-58 (§7): hand the model the moves it has (re-call with a justification, or a
      // different command) plus — when the rater named an already-granted alternative (§4.4) —
      // that tool and the clause saying it will not interrupt the user. This is the message the
      // MODEL sees, and it is a different thing from the on-screen notice below: one is addressed
      // to the agent and one to the person, and neither is derived from the other.
      const outcome = head.resolve({
        type: 'reject',
        // [[EXT-107]] — `always`, which is what the menu label promised. The lifetime that actually
        // lands is core's to decide (a project file that cannot be written degrades to a session
        // refusal), so this surface asks for the scope and never assumes the outcome.
        ...(sticky ? { scope: 'always' as const } : {}),
        message: buildRejectionMessage({
          source: 'user',
          toolName: head.pending.name,
          verdict: head.pending.safetyVerdict,
        }),
      });
      if (!sticky) {
        // The ordinary refusal records nothing at all, so there is no outcome to wait for and
        // nothing here that core could fail to keep.
        //
        // [[TUI-C99]] — **and it is the one notice the outcome line replaces.** It said only that
        // the command did not run and that the agent was told, and the call's own row already says
        // both: [[TUI-C100]] renders a refused call as `✗ … [error]` with the refusal text beneath
        // it, and the outcome line beside it now names who decided. A second block saying that a
        // screen away from the command it is about is what this node removes. It survives only
        // where the outcome could not be attributed to a row, because then nothing else records
        // that the human answered at all.
        if (!onRow) {
          pushDecisionNotice({
            kind: 'notice',
            title: 'Command rejected',
            lines: ['The shell command was not run; the agent was told you declined.'],
            tone: 'warn',
          });
        }
        return;
      }
      // [[EXT-150]] — the refusal IS in force either way (core holds it in memory whatever the file
      // does), so only its lifetime is in question, and only core can answer that. `null` — the
      // session ended before the answer came — is read as *not saved*, the fail-closed direction
      // for a claim.
      void outcome.then((landed) => {
        const savedToProject = landed?.lifetime === 'always';
        // [[TUI-C99]] — this one SURVIVES, and it is the notice the per-notice test exists for: it
        // reports a persistent policy change — whether the refusal reached the project file or
        // holds for the session — and names `/approvals undeny` as the control that lifts it.
        // Nothing about that is derivable from the tool row, so a one-line outcome cannot stand in
        // for it. Committed with the turn rather than the moment it lands, so it reads after the
        // work it followed.
        pushDecisionNotice({
          kind: 'notice',
          // Exactly what it does, and no more — which [[EXT-107]] makes a project file, so it also
          // says how to undo it. A saved refusal the user cannot find is the one failure mode
          // persisting it introduces, and the control that lifts it has to be named where the
          // refusal is made. `/approvals undeny` lists and lifts a session refusal too, so that
          // line is true on both branches and stays on both. The call is deliberately NOT quoted
          // here: a transcript notice is painted raw, and the command is the untrusted string this
          // whole dialog frames.
          // GS2-20 — a refusal that did not reach the project file lives with the CONVERSATION:
          // it is kept in the history store and comes back when the conversation is resumed, so
          // the sentence names the conversation and says a resume keeps it.
          title: savedToProject
            ? 'Command refused and saved'
            : 'Command refused for this conversation',
          lines: [
            savedToProject
              ? 'This exact call will be refused from now on, without asking again.'
              : 'This exact call will be refused for the rest of this conversation, without ' +
                'asking again — including if you resume it later.',
            savedToProject
              ? 'It is saved to this project, so it stays refused in new sessions.'
              : 'It was not written to the project, so another conversation will ask about it again.',
            'Lift it with /approvals undeny, which lists what is refused and takes its number.',
          ],
          tone: 'warn',
        });
      });
      return;
    }
    const scope: ToolApprovalScope = decision;
    const outcome = head.resolve({ type: 'approve', scope });
    // CFG-28 (§4.2) / EXT-70 §6 — **a scope this dialog confirms is a scope the gate will
    // honour.** A sticky approve is reachable only where `grantPreview` is present, which the
    // runner attaches exactly where it would store something and withholds for a `catastrophic`
    // verdict, a command it cannot statically resolve, and a call it cannot attribute. The keys
    // are gated on the same value in `useInput`, so there is no keystroke that arrives here
    // asking for a persistence the store will discard. **The gate is what carries that, not this
    // text:** an honest confirmation does not make an approval the menu never offered safe,
    // because the command runs either way.
    //
    // [[EXT-150]] — **that argument covers `once` and `session` and stops short of `always`.** What
    // the gate guarantees is that a control it offered has somewhere to store its answer; it says
    // nothing about the store's file being writable, and [[EXT-149]] is the case where the offer was
    // legitimate and the write still failed. `once` persists nothing and `session` is held in
    // memory, so both are true the moment they are written; `always` is a claim about a file and
    // waits for the answer below.
    const describe = (landed: ApprovalLifetime): string => {
      // EXT-71 §3.1 — a grant is exactly the command the human saw, so the confirmation says
      // that and not "this operation". A longer command that merely starts with it asks again.
      // GS2-20 — a session-scoped grant is kept with the conversation and installed again on a
      // resume, so its lifetime is the conversation's, and the sentence says so.
      if (landed === 'always')
        return 'Approved and remembered — this exact command is saved to the project allow-list.';
      if (scope === 'always')
        return (
          'Approved for this conversation only — it was not written to the project allow-list, ' +
          'so resuming this conversation keeps it and any other conversation will ask again.'
        );
      if (landed === 'session')
        return (
          'Approved — this exact command will not ask again in this conversation, even if you ' +
          'resume it later.'
        );
      return 'Approved this single invocation only.';
    };
    // [[TUI-C99]] — **every approve notice survives, including `once`, and CFG-28 is why.** The
    // title names the scope that TOOK EFFECT rather than the key that was pressed: §4.2 forbids a
    // sticky grant on a `catastrophic` verdict, so `(once)` is also what [s] and [a] render there.
    // A user who asked to be stopped being asked and was quietly given a single-shot grant learns
    // it here and nowhere else — the tool row cannot say it, and the outcome line deliberately
    // carries no scope at all ([[EXT-150]]: a scope is not known at the keystroke). Only their
    // POSITION changes: they wait for the turn they were part of.
    if (scope !== 'always') {
      pushDecisionNotice({
        kind: 'notice',
        title: `Command approved (${scope})`,
        lines: [describe(scope)],
        tone: 'info',
      });
      return;
    }
    void outcome.then((landed) => {
      const savedToProject = landed?.lifetime === 'always';
      pushDecisionNotice({
        kind: 'notice',
        // The title carries a lifetime too, so it is written from the landed one for the same
        // reason the body is — a heading saying `always` over a body saying *this session only*
        // would be the contradiction moved up one line.
        title: `Command approved (${savedToProject ? 'always' : 'session'})`,
        lines: [describe(savedToProject ? 'always' : 'session')],
        tone: 'info',
      });
    });
  };

  const handleSubmit = useCallback(
    (value: string) => {
      if (!value.trim()) return;

      // GS2-23 — a compaction in flight holds the prompt exactly as a running turn does: the
      // thread is about to be rewritten, and a turn started now would race that write.
      // GS2-20 — and so does a resume being resolved, for the same reason.
      const running = runningRef.current || compactingRef.current || resumingRef.current;
      const parsed = parseSlashCommand(value);

      // While a turn is streaming ("during inference") the prompt stays mounted so the user can
      // flip auto-approval or inspect state mid-turn (EXT-12). Only slash commands are honoured
      // then — a plain message can't be sent until the turn finishes — and dispatch itself refuses
      // any command not marked availableDuringRun. Outside a run, everything behaves as before.
      if (running && !parsed) {
        push({
          kind: 'system',
          level: 'warning',
          text: 'The agent is working — only slash commands (e.g. /approvals) are available right now.',
        });
        return;
      }

      // Legacy bare `exit` keyword still quits (idle only — guarded above while running).
      if (isPlainExit(value)) {
        quit();
        return;
      }

      // A line starting with `/` is a slash command: dispatch through the registry instead
      // of sending it to the model. Unknown commands become a friendly system line.
      if (parsed) {
        const result = dispatchSlashCommand(
          parsed,
          registry,
          {
            mode,
            modelDisplayName: modelDisplayName ?? '',
            // CFG-38 — the registry is shared with the readline surface, so this must be threaded
            // at BOTH dispatch sites or `/status` and `/model` silently diverge between surfaces.
            modelProviderType: props.modelProviderType,
            turnCount: turnCountRef.current,
            // GS2-20 — the id `/status` names; live, so it follows a `/resume`.
            conversationId: conversationIdRef.current,
            toolsExpanded: toolsExpandedRef.current,
            debugVisible: debugVisibleRef.current,
            // TUI-C96 — this surface has the slash-command menu (<PromptInput> renders it
            // unconditionally), so the unknown-command notice may explain a shortened name by
            // pointing at it. The readline surface says false and gets the other sentence.
            hasSlashMenu: true,
            // TUI-C37 — undefined (not false) when this surface has no mouse layer, so `/mouse`
            // says it is unavailable rather than silently reporting "off".
            mouseEnabled: props.mouseEnabled === undefined ? undefined : mouseEnabledRef.current,
            // EXT-161 — the threshold `/status` reports; seeded on mount and refreshed by
            // `/autocompact`, so a session override is what a later `/status` describes.
            autocompact: autocompactRef.current,
            configSummary: props.configSummary,
            // TUI-C19 — the actual validation warnings so `/config` renders the details the
            // standing advisory line points at.
            configWarnings: props.advisories,
            // GS2-88 — the three summaries AND the reason they may be empty, so a command with
            // nothing to show names the cause the session actually established rather than the
            // config. Both surfaces pass all four, from the one core builder.
            historyAvailability: props.historyAvailability,
            historySummary: props.historySummary,
            insightsSummary: props.insightsSummary,
            historySearch: props.historySearch,
            // Committed turns' thinking, in transcript order (index 0 = turn 1), for /reasoning.
            // A turn holds one reasoning run per thought, so the reprint asks for them joined.
            turnReasonings: transcript
              .filter(
                (i): i is Extract<TranscriptItem, { kind: 'assistant' }> => i.kind === 'assistant'
              )
              .map((i) => turnReasoning(i.turn)),
            // GS2-46 — the full live transcript + resolved config for /debug-dump, plus the
            // injected fs-writing implementation (undefined for the fixture agent).
            transcript,
            resolvedConfig: props.resolvedConfig,
            dumpDebugSession: props.dumpDebugSession,
            // TUI-C63 — this surface's own keyboard, for the `/help` bindings section. The readline
            // session dispatches through the same registry and passes none, so its `/help` never
            // grows keys it does not have (GS2-87).
            keyBindings: TUI_KEY_BINDINGS,
          },
          { duringRun: running }
        );
        if (result.clearTranscript) {
          setTranscript([]);
          setSubagents(initialSubagentTree());
          setDebugHistory([]);
          setDebugSystem([]);
          setDebugTools([]);
          setDebugMcp([]);
          setDebugResponse([]);
          // Show visible feedback for the clear.
          //
          // TUI-C48 re-decided the mechanism, it did not silently break it. TUI-C12 chose a
          // scroll-and-clear "bump up" that deliberately preserved the terminal's own scrollback
          // and never emitted ESC[3J. In the alternate screen there is no scrollback to preserve
          // and the transcript is a buffer we own, so emptying that buffer IS the clear: the
          // viewport re-renders with nothing in it and no terminal escape is written at all.
          setClearedBanner(true);
          // Clearing only the on-screen transcript would leave the model's conversation
          // thread intact (the LangGraph checkpointer replays it on the next turn), so the
          // model would still "remember" everything. Reset the agent's thread too so the
          // model context truly matches the now-empty transcript (TUI-C8).
          //
          // [[EXT-109]] — and the agent's own record of the conversation goes with it: the
          // approvals gate's capture log is what the Auto-mode tab above and a later
          // `/debug-dump` read, and every other pane cleared here would otherwise sit beside one
          // that still quotes the user's pre-`/clear` messages.
          agent.clearConversation?.();
          // The status-bar turn counter is part of the conversation state we just wiped, so
          // reset it too — a cleared session starts back at "turns: 0".
          turnCountRef.current = 0;
          setTurnCount(0);
          // [[EXT-178]] — a recap still in flight describes the conversation just wiped, so drop
          // it rather than append a summary of nothing onto a cleared screen.
          recapEpochRef.current += 1;
        }
        if (result.toggleTools) {
          // Flip the fold mode and commit the notice via the shared helper (single-sourced with
          // Ctrl+T). The command's own `result.notice` is intentionally not pushed for /verbose —
          // toggleTools owns the notice so the copy matches the state actually applied.
          toggleTools();
        }
        if (result.setMouse !== undefined) {
          applyMouse(result.setMouse);
        }
        if (result.approvals) {
          // The runner owns the posture; show it, or apply the requested mode and commit the
          // notice for the LANDED state via the shared helper (single-sourced with the approval
          // prompt's y key). CFG-26.
          if ('show' in result.approvals) showApprovals();
          else if ('trust' in result.approvals) applyMcpTrust(result.approvals.trust);
          else if ('undeny' in result.approvals) liftRefusal(result.approvals.undeny.index);
          else applyApprovalRung(result.approvals.rung);
        }
        // GS2-23 — `/compact`: awaited inside the helper, which commits its own notices; the
        // handler itself stays synchronous, like every other effect here.
        if (result.compact) {
          void applyCompaction(result.compact.focus);
        }
        // EXT-161 — `/autocompact`: the same shape as `/compact`, awaited inside the helper, which
        // commits its own notice and refreshes the snapshot `/status` reads.
        if (result.autocompact) {
          void applyAutocompact(result.autocompact);
        }
        // GS2-20 — `/resume`: the same shape as `/compact` — awaited inside the helper, which
        // commits its own notices or replaces the transcript with the resumed conversation.
        if (result.resume) {
          void applyResume(result.resume.id);
        }
        // [[EXT-220]] — `/background`: through a ref, so this handler needs no new dependency.
        if (result.background) {
          applyBackgroundRef.current(result.background);
        }
        // GS2-123 — `/a2a`: through a ref, as `/background` is.
        if (result.a2a) {
          applyA2ARef.current(result.a2a);
        }
        if (result.toggleDebug) {
          setDebugVisible((v) => {
            const next = !v;
            debugVisibleRef.current = next;
            // Reset scroll + focus each time the panel is shown, so it opens at the top and
            // focus never lingers on a hidden panel.
            if (next) {
              setDebugScroll(0);
            } else {
              setDebugFocused(false);
              debugFocusedRef.current = false;
              setDebugMaximized(false);
              // Drop any active search so the pane reopens clean (TUI-C21).
              clearDebugSearch();
            }
            return next;
          });
        }
        // TUI-C18 — /reasoning reprint: commit a reasoning block that reuses the TUI-C15 styling,
        // tagged with the turn it was recalled from so a recalled block is self-describing.
        if (result.reprintReasoning) {
          push({ kind: 'reasoning', ...result.reprintReasoning });
        }
        // Commit a structured notice (TUI-C14). /verbose and the /approvals family own their
        // notices above (the state-aware copy is committed there), so skip result.notice in those
        // cases — otherwise every approvals command double-prints.
        if (result.notice && !result.toggleTools && !result.approvals) {
          const { title, lines, tone } = result.notice;
          push({ kind: 'notice', title, lines, tone: tone ?? 'info' });
        }
        if (result.message) {
          push({ kind: 'system', level: result.level ?? 'info', text: result.message });
        }
        if (result.exit) quit();
        return;
      }

      void runTurn(value);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      runTurn,
      quit,
      registry,
      mode,
      modelDisplayName,
      // /reasoning and /debug-dump read the committed turns, so the handler has to be re-bound
      // when they change. PromptInput calls `onSubmit` straight out of its own render closure and
      // never lists it as a dependency, so re-binding costs nothing.
      transcript,
      toggleTools,
      applyApprovalRung,
      showApprovals,
      applyCompaction,
      applyResume,
      applyMcpTrust,
      liftRefusal,
      applyMouse,
    ]
  );

  // Keyboard handling, in priority order:
  //  1. Ctrl+C → the ladder below: scrap the draft, else stop the turn, else leave.
  //  2. Esc while running → abort the in-flight turn (stdin is uncontended here — the event
  //     path never registers gsloth's readline Esc handler, so Ink owns raw mode cleanly).
  //  3. Tab while the panel is visible and idle → focus/cycle the panel.
  //  4. While the panel is focused → Tab/Shift+Tab cycle sections, ↑/↓ scroll one line,
  //     PageUp/PageDown page-step, m maximises, Esc leaves the pane (restoring a maximised one).
  useInput((input, key) => {
    // [[TUI-C79]] — **Ctrl+C is this app's, not Ink's**, and it is answered here before anything
    // else can claim it. `render()` takes `exitOnCtrlC: false` (`tuiSessionModule.tsx`), which is
    // what routes the byte to `useInput` at all. The predicate is Ink's own (`use-input.js` skips
    // subscribers on a `c` with `ctrl` set) minus one case, `isCtrlKey`'s: a `Ctrl+C` merged with
    // a held-back Escape decodes with `meta` set as well, and it is not the interrupt key (see
    // `keyGuards.ts` and `spec/tui/escapeHoldBack.spec.tsx`).
    //
    // **Three meanings, most local first** — the shape `Esc` on this surface already has:
    //
    //  1. **A draft in the prompt** → scrap it, into the kill slot, so `Ctrl+Y` brings it back.
    //     The prompt buffer holds a whole multi-line message (TUI-C25), so the universal reflex for
    //     "scrap this line" must not also end the session and take the message with it.
    //  2. **A turn in flight** → stop the turn, down the same abort path `Esc` takes. Leaving this
    //     rung out is what made the earlier draft dangerous: with an empty prompt — which is the
    //     state a session is in while it watches a runaway operation — Ctrl+C would still quit.
    //  3. **Otherwise** → leave, through `quit()`, the one exit route (`/exit`, `/quit` and the
    //     bare `exit` keyword all take it too).
    //
    // **The modal states are answered first, and they exit.** While an attack banner, an approval
    // prompt or one of the pickers (`/approvals`, bare `/resume`) owns the keyboard, the prompt is
    // unmounted, so rung 1 has no buffer to scrap; and where that modal state was reached during a
    // turn, rung 2 would read "stop the turn" while the banner's own controls line says `Ctrl+C
    // exits gth` and the user is looking for the way out of an irreversible action. So it exits, as
    // the screen promises — and it goes through `quit()`, which resolves both bridges fail-closed
    // on the way out rather than leaving the halt unanswered.
    //
    // GS2-112 — the resume picker is in this set for coherence rather than for a case it changes
    // today: `/resume` is idle-only and the prompt is unmounted while its picker is up, so no turn
    // can be started under it and the ladder would fall to rung 3 and exit anyway. Naming it here
    // is what keeps that answer from depending on which rung happens to catch it.
    if (isCtrlKey(input, key, 'c')) {
      if (
        pendingAttack ||
        pendingApproval ||
        approvalsPicker ||
        resumePicker ||
        backgroundListOpen
      ) {
        quit();
        return;
      }
      // Rung 1 is a question for the prompt, because the buffer and the kill slot are its. It is
      // unmounted in the states above and while the debug pane is focused, and answers `false`
      // then — as it does for an empty buffer, which is the same "nothing to scrap" case.
      if (promptHandleRef.current?.clearToKillSlot()) return;
      if (runningRef.current) {
        abortRef.current?.abort();
        return;
      }
      quit();
      return;
    }

    // [[TUI-C68]] §6.1 — the ATTACK BANNER owns the keyboard ahead of everything, including a
    // pending approval. The two are separate questions and the run is blocked on both, but this one
    // is the irreversible one, so it is answered first and the approval prompt stands down (it is
    // not even rendered while a banner is up).
    //
    // **The safe action is the FALLTHROUGH, and a buffer is what threatens it.** The approval menu
    // grants only on an offered key and rejects every other keystroke; a buffer inverts that by
    // accumulating keystrokes instead of rejecting them. It is restored structurally, not by
    // hoping:
    //
    // - **Enter is the only commit, and it grants only on `grantsRunAnyway`** — core's matcher,
    //   the same one the readline surface answers with, so what the banner says is answerable and
    //   what this handler accepts cannot drift. A prefix, a near miss, a bare Enter and whatever a
    //   cat leaves in the buffer all take the one `stop` path.
    // - **One shot.** Enter on anything else resolves the halt; it never re-asks. A re-prompt turns
    //   a typo into another chance at an irreversible action.
    // - **`q` and `Esc` abort with text already typed**, so someone who starts typing and thinks
    //   better of it is not trapped. `q` costs nothing to bind — the phrase contains no `q`.
    //   Ctrl+C aborts too, and it is answered by the ladder ABOVE this branch rather than here: it
    //   ends the session, which is a blunter abort than these two and is what the banner's own
    //   controls line promises. It must never reach the chord guard below — that would refuse to
    //   buffer it and return, turning the one key a cornered user reaches for into a silent no-op.
    //
    // **A chord is declined, not blanked.** The approval branch below maps a modified key to the
    // empty string so a chord cannot stand in for an approval key; here the equivalent is refusing
    // to BUFFER it, because blanking would silently type nothing while the user believes they
    // pressed something. `shift` is excluded from the test for the same reason it is there: it is
    // how a capital is typed, not a different key.
    if (pendingAttack) {
      const chord = key.ctrl || key.meta || key.super || key.hyper;
      if (key.return) {
        resolveAttack(grantsRunAnyway(attackTypedRef.current) ? 'run-anyway' : 'stop');
        return;
      }
      if (key.escape || (!chord && input.toLowerCase() === 'q')) {
        resolveAttack('stop');
        return;
      }
      if (key.backspace || key.delete) {
        attackTypedRef.current = attackTypedRef.current.slice(0, -1);
        setAttackTyped(attackTypedRef.current);
        return;
      }
      // Only plain, printable text is buffered. `input` is empty for the navigation keys ink
      // reports as names, and control characters are refused outright rather than escaped: this
      // buffer is compared against one exact phrase, so anything it cannot match is better dropped
      // than repaired — and neutralising is the framing renderer's job, not a text field's.
      //
      // **This is the one text buffer that deliberately refuses the whole EVENT, and it does not
      // share `keyGuards.ts`'s answer for that reason.** Everywhere else a pasted chunk keeps its
      // text and loses its control characters, because dropping a paste over one character in it
      // destroys what the user wrote. Here the opposite is true: a terminal delivers a pasted line
      // as one chunk carrying its trailing `\r`, that chunk is not the Enter key, and the phrase
      // matcher trims before it compares — so filtering the character out would leave exactly
      // `run anyway` in the buffer, one Enter away from an irreversible command the human never
      // typed the phrase for. A paste is the one input someone can be talked into producing
      // without reading it, and this field's whole job is to be un-producible by accident
      // (`spec/tui/AttackBanner.spec.tsx`, [[TUI-C68]] §1).
      if (!chord && input.length > 0 && !/[\p{Cc}]/u.test(input)) {
        attackTypedRef.current += input;
        setAttackTyped(attackTypedRef.current);
      }
      return;
    }

    // Highest priority: a pending tool approval OWNS the keyboard (EXT-9 Phase B2). While one is
    // shown, `o` approves once, `s`/`a` approve with the matching scope and `d` refuses for the
    // session — each where that control is on offer — and anything else (n, Esc, Enter, …)
    // resolves reject, fail-closed, mirroring the readline path. We swallow the key either way so
    // it can't fall through to abort/debug handling or get typed into the prompt.
    //
    // **The safe action is the FALLTHROUGH, and no key may erode it.** Doing nothing in
    // particular — Enter, a stray keystroke, a cat on the keyboard — refuses this one call and
    // writes nothing. §1.1's property is that everything the menu does not offer is a refusal, and
    // it has two halves that are easy to do one of:
    //
    // - **Every key is bound only where its control was OFFERED.** `grantPreview`/`denyPreview` are
    //   absent exactly where the runner would store nothing, and they are separate questions — so
    //   `s`/`a` need `canGrant` and `d` needs `canDeny`. On a reduced menu (every `catastrophic`
    //   verdict, a command that does not statically resolve, an unattributable tool call) an
    //   ungated `a` would approve and RUN a command the dialog never offered to approve, which is
    //   what the reduction exists to prevent; an ungated `d` would turn a mistyped grant into a
    //   standing refusal. Off-menu keys take the one-shot path like any other.
    // - **A chord is not the key it carries.** Ink reports Ctrl+D as the bare letter `d` with
    //   `key.ctrl` set, so without this guard every control here has a hidden second spelling that
    //   nothing advertises — Ctrl+A writing an allow-list entry, Ctrl+D a session refusal — reached
    //   by the keystroke a user presses to mean *get me out of this*. Modified is unbound.
    //
    //   **The enumeration is complete against ink's five modifier flags**, and completeness is the
    //   point: this is a disjunction, so a flag left out of it is a live approval path, not a
    //   cosmetic omission. Ink sets `ctrl`, `meta`, `shift`, `super` and `hyper` (`use-input.js`);
    //   `capsLock` and `numLock` sit on the same object and are deliberately NOT here — they are
    //   lock states rather than modifiers, and refusing every key pressed with CapsLock on would be
    //   a new bug rather than a guard. `shift` is the one modifier deliberately excluded: it is how
    //   a capital `D` is typed, not a different key.
    //
    //   `super`/`hyper` reach `useInput` through the kitty keyboard protocol's CSI-u form, which
    //   ink's `parse-keypress` decodes whether or not the protocol was ever enabled — enabling it
    //   only makes a terminal SEND those bytes. Nothing here enables it, so the path is not
    //   reachable from a real terminal today; it is one option away from being reachable, and the
    //   spec drives it directly to prove each flag of this guard carries its own weight.
    //
    // There is no rung-switching key: §6's menu has no "turn the gate down from here" action, so
    // binding one would have meant inventing it. §6's *ask to explain* is likewise unbound until it
    // exists (EXT-104) — a key that does nothing is worse than an absent one.
    if (pendingApproval) {
      const ch = key.ctrl || key.meta || key.super || key.hyper ? '' : input.toLowerCase();
      const canGrant = pendingApproval.pending.grantPreview !== undefined;
      const canDeny = pendingApproval.pending.denyPreview !== undefined;
      if (ch === 'o') resolveApproval('once');
      else if (ch === 's' && canGrant) resolveApproval('session');
      else if (ch === 'a' && canGrant) resolveApproval('always');
      else if (ch === 'd' && canDeny) resolveApproval('reject-always');
      else resolveApproval('reject');
      return;
    }

    // CFG-39, GS2-112 — while a picker is open it OWNS the keyboard, exactly as a pending approval
    // does. <SelectList> is a useInput subscriber too and Ink runs every subscriber, so without
    // this the arrow keys would also scroll the transcript and Esc would both cancel the picker and
    // jump to the newest output. Returning here leaves the picker the only claimant.
    if (approvalsPicker || resumePicker || backgroundListOpen) return;

    // TUI-C94, REL-27 — while either slash menu owns the keyboard, `Esc` is the prompt's: it closes
    // the menu and leaves the turn running. A second `Esc`, with the menu gone, stops the turn.
    if (key.escape && runningRef.current && !slashMenuActiveRef.current) {
      abortRef.current?.abort();
      return;
    }

    // Ctrl+T toggles tool-call detail (compact summary ⇄ expanded args/result), in EVERY state.
    // Watching a tool run is what it was first for, but with a scrollable conversation the idle
    // case is at least as useful: the reader pages back to an earlier turn and wants that turn's
    // arguments and results, which is exactly when a turn is not running. `/verbose` remains the
    // typed twin of the same toggle, not a substitute for reaching it from the keyboard.
    //
    // The stray letter this used to stand off from is handled where it happens rather than by
    // declining to bind the key: <PromptEditor>'s insert branch refuses every ctrl and meta chord,
    // so a key bound here cannot also land in the buffer (the prompt is mounted while a turn
    // streams too, so gating on `running` never prevented it).
    if (isCtrlKey(input, key, 't')) {
      // Share the /verbose helper so the same state-aware notice is committed (TUI-C14).
      toggleTools();
      return;
    }

    if (debugFocusedRef.current) {
      // TUI-C21 — while TYPING the query, the search input OWNS the keyboard: printable chars
      // extend the query, Backspace trims it, Enter confirms (keeps the highlights, leaves input
      // mode), Esc clears. This must come first so `m`/`n`/Tab are typed into the query rather than
      // maximising / navigating / cycling. `/` here is not the app slash line — the prompt is
      // unmounted while the pane is focused, so `/` can only mean "search this pane" (the seam).
      if (debugSearchInputRef.current) {
        if (key.escape) {
          clearDebugSearch();
          return;
        }
        if (key.return) {
          // Confirm: leave typing mode but keep the query + highlights (n/N now navigate).
          debugSearchInputRef.current = false;
          setDebugSearchInput(false);
          return;
        }
        if (key.backspace || key.delete) {
          setDebugSearch(debugSearchQueryRef.current.slice(0, -1));
          return;
        }
        // Ignore navigation keys while typing; only literal characters extend the query.
        if (
          key.tab ||
          key.upArrow ||
          key.downArrow ||
          key.leftArrow ||
          key.rightArrow ||
          key.pageUp ||
          key.pageDown
        ) {
          return;
        }
        // A chord belongs to whoever bound it, never to a text buffer — and neither does a bare
        // control byte, which carries no modifier for a four-modifier guard to see. The predicate
        // is the shared one every buffer in the TUI reads its input through (`keyGuards.ts`), so
        // this pane and the prompt cannot disagree about what a keystroke is. What extends the
        // query is the event's TEXT: bracketed-paste mode is off while this pane has focus (the
        // prompt owns `usePaste` and is unmounted here), so a pasted search term arrives as one
        // event, and a term copied off a line brings that line's newline with it.
        if (isTypedText(input, key)) {
          setDebugSearch(debugSearchQueryRef.current + typedText(input, key));
        }
        return;
      }
      // Esc layering: clear an active search first (less-style), else LEAVE the pane — and leaving
      // it drops the maximised view as well as focus, in the one press.
      //
      // TUI-C107 — focus and maximisation are one state as far as an exit is concerned, so an exit
      // that dropped only one of them left the user with nothing to press. The prompt is unmounted
      // while the pane holds focus (the render's `!debugFocused` guard), and a maximised pane takes
      // the terminal height minus DEBUG_MAX_CHROME_ROWS, so the prompt has no rows to draw in even
      // once focus is gone: dropping focus alone left the session with no visible prompt, and `m` —
      // the key that would undo the maximisation — is handled inside this focused-only branch, so
      // it no longer answered either. Same pairing, and the same reason, as the /debug toggle's
      // "focus never lingers on a hidden panel" above.
      if (key.escape) {
        if (debugSearchQueryRef.current) {
          clearDebugSearch();
          return;
        }
        setDebugFocused(false);
        debugFocusedRef.current = false;
        setDebugMaximized(false);
        return;
      }
      // `/` opens the search input (scoped to pane focus — the seam).
      if (input === '/') {
        debugSearchInputRef.current = true;
        debugSearchQueryRef.current = '';
        debugSearchCurrentRef.current = 0;
        setDebugSearchInput(true);
        setDebugSearchQuery('');
        setDebugSearchCurrent(0);
        return;
      }
      // n / N step to the next / previous match with wrap-around (only when a search is active).
      if (input === 'n') {
        stepDebugSearch(1);
        return;
      }
      if (input === 'N') {
        stepDebugSearch(-1);
        return;
      }
      // Tab cycles sections forward; Shift+Tab steps back to the previous section (Ink reports
      // a back-tab as key.tab with key.shift). Both reset the scroll to the top of the new section.
      if (key.tab) {
        const step = key.shift ? -1 : 1;
        setDebugTab(
          (t) => DEBUG_TABS[(DEBUG_TABS.indexOf(t) + step + DEBUG_TABS.length) % DEBUG_TABS.length]
        );
        setDebugScroll(0);
        // Matches are tab-local; recompute happens via the memo, reset the cursor to the first
        // match of the new tab (the query persists across tabs).
        debugSearchCurrentRef.current = 0;
        setDebugSearchCurrent(0);
        return;
      }
      // 'm' toggles maximise: grow the pane to (most of) the terminal height so long
      // captures (full request / full response) are readable, and back.
      if (input === 'm') {
        setDebugMaximized((m) => !m);
        return;
      }
      // ↑/↓ scroll one line for fine control; PgUp/PgDn page-step for coarse. Arrows exist on
      // every keyboard, so they are the universal scroll keys (Mac/compact keyboards lack
      // dedicated PgUp/PgDn) — that is why the hint and overflow markers advertise the arrows
      // (TUI-C11). Every downward move is clamped to the real maximum (see clampDebugScroll).
      if (key.upArrow) {
        setDebugScroll((s) => Math.max(0, s - 1));
        return;
      }
      if (key.downArrow) {
        setDebugScroll((s) => clampDebugScroll(s + 1));
        return;
      }
      if (key.pageUp) {
        setDebugScroll((s) => Math.max(0, s - debugPageStep));
        return;
      }
      if (key.pageDown) {
        setDebugScroll((s) => clampDebugScroll(s + debugPageStep));
        return;
      }
      return;
    }

    // TUI-C48 — the conversation region's own scroll bindings. Everything above this point is a
    // prior claimant on the same keys, and the ordering is the specification rather than an
    // accident of where the code was added: a pending approval owns the whole keyboard, Esc while
    // a turn runs aborts it, and the focused debug pane owns Esc and PageUp/PageDown for its own
    // viewport. Transcript scrolling is the ELSE branch of all three.
    if (key.escape) {
      // Esc's third meaning, after abort and after the debug pane: come back to the newest output.
      scrollToBottom();
      return;
    }
    if (key.ctrl && key.home) {
      scrollToStart();
      return;
    }
    if (key.ctrl && key.end) {
      scrollToBottom();
      return;
    }
    if (key.pageUp) {
      scrollByPages(-1);
      return;
    }
    if (key.pageDown) {
      scrollByPages(1);
      return;
    }

    // Tab focuses the docked panel when it is visible and no turn is running — unless the prompt's
    // slash-command menu is open, in which case Tab completes the highlighted command (TUI-C10).
    if (key.tab && debugVisible && !runningRef.current && !slashMenuActiveRef.current) {
      setDebugFocused(true);
      debugFocusedRef.current = true;
    }

    // Typing returns the view to the end, because a message being composed belongs next to the
    // output it answers. Deliberately NOT swallowed — the character still reaches the prompt, so
    // this cannot eat the first letter of what the user is writing.
    if (isComposingKeystroke(input, key)) scrollToBottom();
  });

  // The wheel, decoded by the TUI-C37 mouse layer. A notch is three lines and Shift makes it a
  // page — Andrew's bindings. Subscribing separately from `MouseProvider` is deliberate: hit
  // regions dispatch by coordinate, and scrolling is the one mouse gesture that is about the whole
  // region rather than about whatever sits under the pointer.
  const subscribeMouse = props.subscribeMouse;
  useEffect(() => {
    if (!subscribeMouse || !mouseEnabled) return;
    return subscribeMouse((event) => {
      if (event.type !== 'wheel') return;
      const direction = event.wheel === 'up' ? -1 : 1;
      if (event.shift) scrollByPages(direction);
      else scrollByRows(direction * WHEEL_ROWS_PER_NOTCH);
    });
  }, [subscribeMouse, mouseEnabled, scrollByPages, scrollByRows]);

  // Run an initial message once on mount, if supplied. Started from a microtask rather than from
  // the effect body itself: `runTurn` pushes the user line and flips `running`/`live` before its
  // first await, so calling it here would commit the mount frame and immediately supersede it — the
  // cascading render `set-state-in-effect` names. A microtask runs before any I/O, so the turn
  // still starts in the same tick. The flag makes the kickoff cancellable, since an effect that
  // schedules work owes its cleanup a way to stop it.
  //
  // Not a pure frame difference, and the ordering is the part worth knowing: deferring also moves
  // `runTurn`'s synchronous prefix to AFTER the `subscribeStatus` and `subscribeDebug` effects
  // below, which previously had not mounted yet. On the first turn only, WARNING/ERROR from that
  // prefix now reach the transcript, and — since `subscribeDebug` filters nothing — every capture
  // it emits now reaches the debug panel. That is the intended direction (a subscriber that exists
  // sees more, not less), but it is a real behavioural change and not merely an invisible frame.
  useEffect(() => {
    if (!initialMessage || !initialMessage.trim()) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void runTurn(initialMessage);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // [[EXT-178]] — the third thing that invalidates a recap still in flight: this component going
  // away. A quit unmounts while a provider may still be holding the request open, and the reply
  // would then land on a session the user has left.
  useEffect(
    () => () => {
      recapEpochRef.current += 1;
    },
    []
  );

  // Route agent status updates (warnings/errors) into the transcript instead of stdout,
  // which would otherwise corrupt Ink's frame. INFO/DEBUG system lines are suppressed in the
  // TUI: the agent's per-turn chatter (`Requested tools`, `Loaded tools`, `Workdir`, `Model`,
  // `Thinking…`) duplicates what the TUI already renders (live tool-call cards + spinner + the
  // typed AgentStreamEvent content path). Plain-CLI keeps them via defaultStatusCallback. Only
  // WARNING/ERROR (and content levels) reach the transcript so genuine signals still surface.
  useEffect(() => {
    if (!props.subscribeStatus) return;
    return props.subscribeStatus((level, message) => {
      // [[EXT-92]] scope (a) — a wait narration is INFO, and INFO is exactly what this handler
      // drops, so it is picked out BEFORE the filter and routed to the status bar instead of the
      // transcript. That is the right destination on both counts: it is a transient fact about the
      // present moment, which the transcript is the wrong shape for, and the bar is already the
      // TUI's wait renderer. Recognised by the prefix `core/waitNarration.ts` exports for this,
      // rather than by a copy of the wording here.
      const narration = readWaitNarration(message);
      if (narration !== null) {
        setWaitActivity(narration);
        return;
      }
      if (level === 'INFO' || level === 'DEBUG') return;
      if (message.trim()) push({ kind: 'system', level, text: message });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Capture debug payloads (full history sent to the model + the raw resolved response) from
  // the agent's wrapModelCall middleware, for the `/debug` panel. Routed into local state
  // — never to stdout — and split into lines for the panel's bounded viewport.
  useEffect(() => {
    if (!props.subscribeDebug) return;
    return props.subscribeDebug((capture) => {
      if (capture.kind === 'request') {
        setDebugHistory(capture.text.split('\n'));
        setDebugSystem(capture.system.split('\n'));
        setDebugTools(capture.tools.split('\n'));
        setDebugMcp(capture.mcp.split('\n'));
      } else setDebugResponse(capture.text.split('\n'));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Surface tool-approval requests bridged from the runner (EXT-9 Phase B2): each pending
  // approval is appended to the queue; the head renders the <ApprovalPrompt> and owns input.
  useEffect(() => {
    if (!props.subscribeApproval) return;
    return props.subscribeApproval((record) => {
      setApprovalQueue((q) => [...q, record]);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // [[TUI-C68]] §6.1 — attack halts bridged from the runner. Each one mounts the <AttackBanner>,
  // which owns the keyboard until it is answered. Absent on the fixture path, where the runner
  // halts on its own — an unsubscribed surface keeps the halt, which is what makes forgetting to
  // wire this the safe failure.
  useEffect(() => {
    if (!props.subscribeAttackHalt) return;
    return props.subscribeAttackHalt((record) => {
      setAttackQueue((q) => [...q, record]);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // [[TUI-C69]] §5.4 — the negotiation's rounds bridged from the runner, appended as they are
  // decided so the argument is watched while it runs rather than only reported at an escalation.
  // Absent on the fixture path, where nothing negotiates.
  useEffect(() => {
    if (!props.subscribeNegotiation) return;
    return props.subscribeNegotiation((event) => {
      // `null` is the gate saying the exchange is over. Dropping the rounds here is what stops the
      // escalation prompt — which renders the whole argument itself — being drawn beneath a live
      // copy of the same rounds on a screen that cannot scroll.
      setNegotiationRounds((rounds) => (event === null ? [] : [...rounds, event]));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The greeting is an intro, not a permanent fixture: show it only before the first
  // exchange, so it stops padding the bottom dock once the conversation is underway.
  const showIntro = !initialMessage && transcript.length === 0 && !live;

  // Extract active checklist items from live turn or transcript so it stays pinned at the bottom.
  const activeChecklist = useMemo(
    () => extractActiveChecklist(live, transcript),
    [live, transcript]
  );

  // TUI-C92 — the rows the prompt block may occupy, so the slash menu can bound itself to them: the
  // terminal, less the dock's unconditional chrome, less every optional panel the dock is drawing
  // right now (each counted by the module that draws it), less the conversation's floor. The prompt
  // takes its own rows and the query row off this before it sizes the menu. It can go to zero or
  // below on a terminal too short for the dock; the prompt floors the menu at one row there.
  const promptBlockRows =
    terminalRows -
    DOCK_CHROME_ROWS -
    TRANSCRIPT_MIN_ROWS -
    (props.advisories?.length ? 1 : 0) -
    (props.mcpFailures?.length ? 1 : 0) -
    (debugVisible
      ? debugPanelRows(debugViewport, debugSearchInput || debugSearchQuery !== '')
      : 0) -
    (activeChecklist ? checklistPanelRows(activeChecklist) : 0) -
    negotiationPanelRows(negotiationRounds, terminalColumns);

  return (
    // The measured terminal size, published once for the whole frame. A rule is rendered per
    // separator and per notice and a session mounts a screenful of them, so components measuring
    // for themselves made the stdout listener count a function of how much conversation was on
    // screen — and crossing Node's default of ten writes a memory-leak warning into the user's
    // alternate screen through Ink's patched console.
    <TerminalSizeProvider size={terminalSize}>
      {/* TUI-C37 — the provider measures this frame and owns the hit-region registry, so a
          component anywhere below can claim a clickable rectangle without knowing where the frame
          sits on screen. */}
      <MouseProvider subscribe={props.subscribeMouse} enabled={mouseEnabled}>
        {/* TUI-C48 — the full-screen frame. Its height is EXACTLY the terminal height, which does
          three things at once: it pins the dock below to the terminal floor, it anchors the frame
          at screen row 0 in the alternate screen (a short first frame paints wherever the cursor
          happened to be), and it is the clamp — a frame taller than the screen loses its top rows
          silently, as missing content rather than as an error. */}
        <Box flexDirection="column" height={terminalRows}>
          {/* The conversation region: the tail of the transcript, then the streaming turn and the
            intro chrome, pinned to the bottom of whatever the dock leaves. */}
          <TranscriptViewport
            items={transcript}
            budgetRows={terminalRows}
            columns={terminalColumns}
            toolsExpanded={toolsExpanded}
            scroll={transcriptScroll}
            regionRows={transcriptRegionRows}
            geometry={transcriptGeometry}
          >
            {clearedBanner ? <ClearBanner /> : null}
            {/* TUI-C33 — the ASCII-art launch banner, ABOVE the ready message and on the same intro
              lifecycle, so it greets the user on arrival and gets out of the way once the
              conversation starts. `showLaunchBanner` carries the session module's isTTY gate. */}
            {showIntro && props.showLaunchBanner ? (
              <LaunchBanner model={modelDisplayName} provider={props.modelProviderType} />
            ) : null}
            {showIntro ? <Text dimColor>{readyMessage.trim()}</Text> : null}
            {/* TUI-C90 — the streaming turn is separated from the item above it by the same blank
              row `<TranscriptRow>` gives it once it commits. Without this the row appears at the
              moment the turn becomes a committed item, and the whole conversation jumps up by one
              — including a view the reader has deliberately parked above the edge. */}
            {live && transcript.length > 0 ? <BlankRow /> : null}
            {live ? (
              <LiveTurn
                turn={live}
                toolsExpanded={toolsExpanded}
                streaming
                columns={terminalColumns}
              />
            ) : null}
            {/* [[TUI-C99]] / [[EXT-137]] — the scrollable half of the question currently being
              asked, drawn as the LAST thing in the conversation and never committed.
              Chronologically that is exactly where it belongs and it stays there: the graph is
              suspended while a request is open, so the turn cannot grow past it. On the answer it
              is replaced by a one-line outcome on the row of the call it was about, which is what
              stops it becoming a block later work has to appear above. The dock's "the call is
              shown above, in the conversation" points here. */}
            {pendingApproval ? (
              <>
                {live || transcript.length > 0 ? <BlankRow /> : null}
                <ApprovalRequestPanel pending={pendingApproval.pending} columns={terminalColumns} />
              </>
            ) : null}
          </TranscriptViewport>
          {/* The dock: everything from here down is pinned to the terminal floor and never scrolls.
            `flexShrink: 0` is what makes the conversation region — not the controls — give up the
            rows when the terminal is short. */}
          <Box flexDirection="column" flexShrink={0}>
            {/* Docked debug/subagent panel: full-width, above the input dock. Toggled by /debug;
          Tab focuses it for PageUp/PageDown scrolling. */}
            {debugVisible ? (
              <DebugPanel
                subagents={subagents}
                historyLines={debugHistory}
                systemLines={debugSystem}
                toolsLines={debugTools}
                mcpLines={debugMcp}
                responseLines={debugResponse}
                autoLines={debugAuto}
                activeTab={debugTab}
                scrollOffset={debugScroll}
                focused={debugFocused}
                viewportHeight={debugViewport}
                maximized={debugMaximized}
                searchQuery={debugSearchQuery}
                searchActive={debugSearchInput}
                matchCount={debugMatches.length}
                currentMatchIndex={debugSearchCurrent}
                currentMatchLine={currentMatchLine}
              />
            ) : null}
            {/* Input dock: bracketed top and bottom by rules so the status bar, prompt and hint
          read as a distinct control zone rather than blending into the conversation. */}
            {/* Pinned active checklist panel */}
            {activeChecklist ? <ChecklistPanel items={activeChecklist} /> : null}
            {/* [[TUI-C69]] §5.4 — the agent arguing with the auto-rater, drawn while it happens.
          It sits ABOVE the approval prompt slot because it is the argument that prompt would be
          asking about: when a bound is spent and the dialog opens beneath it, the two read in the
          order they occurred. It owns no keyboard — nothing here is being answered. */}
            <NegotiationPanel rounds={negotiationRounds} />
            {/* Tool-approval affordance (EXT-9 Phase B2): when an approval is pending it sits just above
          the input dock, owns the keyboard, and suspends the normal prompt below. */}
            {/* [[TUI-C68]] §6.1 — the attack banner. Same dock slot as the approval prompt and it
          owns the keyboard the same way, but it is never shown beside one: an attack halt is the
          irreversible question, so it outranks a routine approval and that prompt stands down until
          this is answered. */}
            {pendingAttack ? <AttackBanner halt={pendingAttack.halt} typed={attackTyped} /> : null}
            {pendingApproval && !pendingAttack ? (
              <ApprovalPrompt pending={pendingApproval.pending} />
            ) : null}
            {/* CFG-39 — the `/approvals` picker. Sits in the same dock slot as the approval prompt
          and owns the keyboard the same way, but is never shown at the same time: a pending tool
          approval is a question the run is blocked on, so it outranks a posture change. */}
            {approvalsPicker && !pendingApproval && !pendingAttack ? (
              <ApprovalsPicker
                choices={approvalsPicker}
                onSelect={(rung) => {
                  setApprovalsPicker(null);
                  applyApprovalRung(rung);
                }}
                onCancel={() => setApprovalsPicker(null)}
              />
            ) : null}
            {/* GS2-112 — the bare-`/resume` picker, in the same dock slot and on the same terms as
          the approvals picker above: it owns the keyboard, and a pending tool approval or an attack
          halt outranks it. Neither picker can be reached while the other is up (the prompt is
          unmounted, so no second command can be typed), and the guard says so rather than relying
          on it. */}
            {resumePicker && !approvalsPicker && !pendingApproval && !pendingAttack ? (
              <ResumePicker
                candidates={resumePicker}
                onSelect={(id) => {
                  // Close BEFORE applying: a landed resume replaces the transcript and re-keys its
                  // ids, and this list is a snapshot of the conversations as they were before it.
                  setResumePicker(null);
                  void applyResume(id);
                }}
                onCancel={() => {
                  setResumePicker(null);
                  const notice = resumeCancelledNotice();
                  push({ kind: 'notice', title: notice.title, lines: notice.lines, tone: 'info' });
                }}
              />
            ) : null}
            {/* [[EXT-220]] — the bare-`/background` list, in the same dock slot and on the same
          terms as the two pickers above. It can be opened mid-turn, so a tool approval or an attack
          halt arriving while it is up takes the slot and the keyboard, and the list comes back once
          that is answered. */}
            {backgroundListOpen &&
            !approvalsPicker &&
            !resumePicker &&
            !pendingApproval &&
            !pendingAttack &&
            backgroundRegistry ? (
              <BackgroundList
                registry={backgroundRegistry}
                onView={viewBackgroundOutput}
                onStop={stopBackgroundCommand}
                onClose={closeBackgroundList}
              />
            ) : null}
            {/* TUI-C91 — the dock opens on air: a blank row, then its opening rule, so the rule
          separates the controls from the conversation instead of reading as the top edge of the
          status bar. It belongs to the DOCK rather than to the tail of the viewport — at the tail
          it would sit inside the scrolled window and inside `transcriptWindow`'s arithmetic for an
          identical picture. It is unconditional, like the rule it precedes: whatever optional row
          sits above it, the boundary is the same one. */}
            <BlankRow />
            <Rule />
            {/* TUI-C19 — persistent startup-advisory line. Lives here in the pinned dock, right by the
          status bar, so a config-validation warning stays on screen and survives transcript
          growth instead of scrolling out of the conversation region (DL-1). Renders nothing when
          there are no advisories. */}
            <NoticeBar advisories={props.advisories} />
            {/* Companion to NoticeBar for MCP connection failures (own line, own pointer → /debug MCP
          tab). Without it a failed MCP server is invisible in the TUI — the connect-time
          displayWarning scrolls under Ink's first frame. */}
            <McpFailureBar failures={props.mcpFailures} />
            <StatusBar
              running={running}
              activity={waitActivity}
              mode={mode}
              modelDisplayName={modelDisplayName}
              // CFG-38 — the provider beside the model, and the live width it has to fit in: the
              // bar drops the provider rather than overflowing a narrow terminal.
              modelProviderType={props.modelProviderType}
              columns={terminalColumns}
              turnCount={turnCount}
              backgroundCount={backgroundCount}
              subagentCount={runningSubagentCount(subagents)}
              debugHint={debugVisible && !debugFocused}
              approvals={
                approvals
                  ? {
                      rung: approvals.rung,
                      raterProfile: approvals.rater,
                    }
                  : undefined
              }
            />
            {/* The prompt stays mounted while a turn streams (EXT-12), so the user can run mid-turn
          slash commands like /approvals; handleSubmit + dispatch gate what's allowed then. It is
          suspended only when the debug panel is focused or something else owns the keyboard: an
          attack halt, a pending tool approval, or one of the pickers. */}
            {!debugFocused &&
            !pendingApproval &&
            !pendingAttack &&
            !approvalsPicker &&
            !resumePicker &&
            !backgroundListOpen ? (
              // TUI-C90 — the input line gets a row of air on each side, so the thing the user is
              // typing into reads as its own block rather than as the next line of the status bar.
              // Both rows are INSIDE the conditional: the prompt stands down for the approval
              // prompt, the attack banner, either picker and a focused debug panel, and a pair of
              // blank rows left behind would be two rows of nothing between the status bar and the
              // hint in every one of those states.
              <>
                <BlankRow />
                <PromptInput
                  onSubmit={handleSubmit}
                  commands={registry}
                  onMenuStateChange={(active) => {
                    slashMenuActiveRef.current = active;
                  }}
                  handleRef={promptHandleRef}
                  draftCarryRef={promptDraftCarryRef}
                  promptBlockRows={promptBlockRows}
                />
                <BlankRow />
              </>
            ) : null}
            {/* TUI-C63 — the shared hint row plus this surface's own scroll fragment. `exitMessage`
          is the readline session's line too (printed there via displayInfo), and readline still has
          the terminal's scrollback, so the mention is COMPOSED here rather than added to the shared
          literal: the other surface is then untouched by construction, not by memory (GS2-87). The
          row stays a nudge — the Fn+↑/↓ note for keyboards without PgUp/PgDn belongs in /help, which
          has room to be honest about it (DL-5, DL-7, TUI-C11). */}
            {/* TUI-C92 — one row by construction. The row truncates with `…` instead of wrapping
          (DL-7), because DOCK_CHROME_ROWS counts it as one row and a second row would come out of
          the conversation's floor: the code session's row is 88 cells, so at 80 columns it loses
          its tail. What goes first is the END of TUI_HINT_SUFFIX — the last words of the
          PgUp/PgDn scroll note — while the exit instruction at the front survives. Do not "fix"
          this back to wrapping; the note's full form lives in /help. */}
            <Text dimColor wrap="truncate-end">{`${exitMessage.trim()}${TUI_HINT_SUFFIX}`}</Text>
            <Rule />
          </Box>
        </Box>
      </MouseProvider>
    </TerminalSizeProvider>
  );
}
