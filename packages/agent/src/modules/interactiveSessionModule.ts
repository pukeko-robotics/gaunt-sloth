import { CommandLineConfigOverrides, GthConfig, initConfig } from '@gaunt-sloth/core/config.js';
import {
  beginWarningCapture,
  defaultStatusCallback,
  display,
  displayDialogLine,
  displayInfo,
  displayLaunchBanner,
  displayNotice,
  displayWarning,
  endWarningCapture,
  flushSessionLog,
  formatInputPrompt,
  initSessionLogging,
  stopSessionLogging,
  type DialogTone,
} from '@gaunt-sloth/core/utils/consoleUtils.js';
import { GthAgentRunner } from '@gaunt-sloth/core/core/GthAgentRunner.js';
import { GthAbstractAgent } from '@gaunt-sloth/core/core/GthAbstractAgent.js';
import { launchBannerFields, launchBannerText } from '@gaunt-sloth/core/core/launchBanner.js';
import { buildRejectionMessage } from '@gaunt-sloth/core/core/shell/rejection.js';
import { renderNegotiationRows } from '@gaunt-sloth/core/core/shell/negotiation.js';
import {
  attackBannerCopy,
  grantsRunAnyway,
  RATER_REASON_LABEL,
} from '@gaunt-sloth/core/core/shell/escalationSeverity.js';
import {
  frameUntrustedCommand,
  frameUntrustedText,
  frameWidthFor,
  narrowTerminalNotice,
} from '@gaunt-sloth/core/core/shell/framing.js';
import {
  APPROVAL_ASK_LINE,
  APPROVAL_ROW_DIALOG_TONES,
  approvalCategoryLine,
  approvalRequestRows,
} from '@gaunt-sloth/core/core/approvals/approvalRequest.js';
import { ApprovalStopError, approvalStopRows } from '@gaunt-sloth/core/core/shell/approvalStop.js';
import { displayTermination } from '@gaunt-sloth/core/core/terminationNotice.js';
import { displayRunEndReport, runEndReport } from '@gaunt-sloth/core/core/runRecap.js';
import { readTermination, writeDebugDump } from '@gaunt-sloth/core/utils/debugDump.js';
import { appendToFile, getCommandOutputFilePath } from '@gaunt-sloth/core/utils/fileUtils.js';
import {
  openConversationSafe,
  recordSessionSafe,
} from '@gaunt-sloth/core/history/recordSession.js';
import { openSessionCheckpointerSafe } from '@gaunt-sloth/core/history/sessionCheckpointer.js';
import type { ConversationRef } from '@gaunt-sloth/core/history/conversationRef.js';
import {
  buildHistorySlashProps,
  type HistorySlashProps,
} from '@gaunt-sloth/core/history/historySlashProps.js';
import { saveConversationGrantsSafe } from '@gaunt-sloth/core/core/approvals/conversationGrants.js';
import {
  applyResumeTarget,
  listResumeCandidates,
  resolveResumeTarget,
  resumableConversationsNotice,
  resumedConversationNotice,
  resumeFailedNotice,
  resumeRefusalNotice,
  resumeSameConversationNotice,
  type ResumeTarget,
} from '#src/modules/sessionResume.js';
import {
  backgroundListNotice,
  backgroundOutputNotice,
  stopBackgroundCommandAsUser,
} from '#src/modules/backgroundSlash.js';
import { A2AExposeSession } from '#src/modules/a2aExpose.js';
import { A2APeerConnection } from '#src/modules/a2aConnect.js';
import { a2aTaskEventLine } from '#src/modules/a2aSlash.js';
import {
  createInterface,
  error,
  exit,
  getProjectDir,
  getUseColour,
  refStdin,
  setRawMode,
  stdin as input,
  stdout as output,
} from '@gaunt-sloth/core/utils/systemUtils.js';
import type {
  ApprovalLifetime,
  GthRunStats,
  PendingToolInterrupt,
} from '@gaunt-sloth/core/core/types.js';
import type { AutocompactStatus } from '@gaunt-sloth/core/core/compactionThreshold.js';
import { type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { describeBackgroundEnd } from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import { createResolvers } from '#src/resolvers.js';
import { resolveAgentFactory } from '#src/core/resolveAgentFactory.js';
import {
  approvalsRefusalsNotice,
  approvalsRungNotice,
  approvalsStatusNotice,
  approvalsTrustNotice,
  approvalsUndenyNotice,
  COMPACTING_LINE,
  compactionFailedNotice,
  compactionNotice,
  createCommandRegistry,
  autocompactNotice,
  autocompactUnavailableNotice,
  dispatchSlashCommand,
  formatConfigSummary,
  parseSlashCommand,
  type DebugDumpInput,
  type SlashCommandContext,
  type SlashCommandNotice,
} from '#src/modules/slashCommands.js';

/**
 * [[TUI-C26]] §6 / [[EXT-105]] — **every line of an escalation dialog goes through
 * {@link displayDialogLine}, and no line of one goes anywhere else.**
 *
 * That writer puts the line on **stderr** whatever its severity, and takes the severity as a
 * separate argument. Both halves matter here. The ordinary `display*` helpers bind colour to
 * stream — `displayWarning` is yellow AND stderr, `displayError` is red AND stdout — so a dialog
 * that used them to colour its lines was written across both streams, and only writes to the SAME
 * stream are delivered in the order they were made. On a terminal the two arrive in call order and
 * the dialog reads top to bottom; piped or redirected they need not, and a reader can be shown a
 * rater's answer above the command it answers. A gate whose line order holds only on a terminal is
 * not a gate.
 *
 * So the rule for this file is mechanical: **inside the approval dialog and the attack banner, use
 * `displayDialogLine` and pass the tone.** A `display`/`displayInfo`/`displayWarning`/`displayError`
 * call added among them is the defect coming back, and the stream test covering these two callbacks
 * is what catches it.
 *
 * **A command notice has the same rule and its own writer**: [[EXT-165]] — every line of one goes
 * through `displayNotice`, which takes the title and the body TOGETHER so no caller can put them on
 * two streams, and which takes the tone as a separate argument for the same reason as above. The
 * session's own single-line chatter — the launch banner, the degrade pointers, an incidental
 * `result.message` — keeps the ordinary helpers: one line cannot be torn in half.
 *
 * The tone is the observable an assertion can bite on, too: a change that made `catastrophic` look
 * like `destructive` would have to pass both the same tone, which a test can see.
 *
 * This helper is the multi-line form — a framed block, a list of notices, the banner's controls —
 * since every such block is one tone throughout. A single line calls the writer directly.
 */
const dialogLines = (lines: readonly string[], tone: DialogTone = 'plain'): void => {
  for (const line of lines) displayDialogLine(line, tone);
};

/**
 * [[EXT-154]] — **the sentence a remembering answer earns, written from the lifetime the runner
 * recorded rather than from the key that was pressed.**
 *
 * `maintenance/ux-guidelines.md` (DL-4): a confirmation states what LANDED. The two answers this
 * covers — `[a]` and `[d]` — ask for a project file, and [[EXT-149]] degrades an `always` whose write
 * did not reach disk to the session answer it really is. That is decided inside the runner AFTER the
 * approval callback has returned, so these lines cannot be written where they are chosen; they are
 * written where the outcome arrives, once, and only then.
 *
 * **Binary on this surface, and that is a property rather than a simplification.** `[a]` and `[d]`
 * are shown only where `grantPreview`/`denyPreview` are attached, which is exactly where the runner
 * has an entry to record — so an answer here always records something and `once` is unreachable.
 * (The ACP surface offers its remembering options unconditionally and therefore does need the third
 * case; see `acpPermissions.ts`.)
 *
 * `/approvals undeny` is named on the refusal branch whichever way the write went, because it lists
 * and lifts a session refusal too, so the line is true on both.
 */
const rememberedAnswerLine = (decision: 'approve' | 'reject', landed: ApprovalLifetime): string => {
  const savedToProject = landed === 'always';
  // GS2-20 — a grant that did not reach the project file lives with the CONVERSATION: it is kept in
  // the history store and comes back when this conversation is resumed, and no other conversation
  // has it. So the sentence names the conversation, not the process.
  if (decision === 'approve') {
    return savedToProject
      ? 'Approved and remembered — this exact command is saved to the project allow-list.'
      : 'Approved for this conversation only — it was not written to the project allow-list, so ' +
          'resuming this conversation keeps it and any other conversation will ask again.';
  }
  return savedToProject
    ? 'Refused — this exact call will not run and will not ask again. It is saved to this ' +
        'project, so it stays refused in new sessions; lift it with /approvals undeny.'
    : 'Refused — this exact call will not run and will not ask again in this conversation, even ' +
        'if you resume it later. It was not written to the project, so another conversation will ' +
        'ask about it again; lift it with /approvals undeny.';
};

/**
 * EXT-161 — the preventive compaction threshold for `/status`, read fail-soft.
 *
 * **The method is optional in the parameter type on purpose.** Every runner this surface is given
 * in production implements it, but a partially-stubbed one must not be able to break slash-command
 * dispatch altogether: the worst an unavailable threshold may cost is the compaction line missing
 * from `/status`, which is exactly what an unresolved model already produces. A status line that
 * could take the session down would be worse than no status line.
 */
async function readAutocompactStatus(runner: {
  getAutocompactStatus?: () => Promise<AutocompactStatus | undefined>;
}): Promise<AutocompactStatus | undefined> {
  try {
    return await runner.getAutocompactStatus?.();
  } catch {
    return undefined;
  }
}

export interface SessionConfig {
  mode: 'chat' | 'code';
  readModePrompt: (config: Pick<GthConfig, 'identityProfile'>) => string | null;
  description: string;
  readyMessage: string;
  exitMessage: string;
}

/**
 * GS2-88 — everything that varies between one `/command` dispatch on this surface and the next.
 *
 * Kept as a named input to {@link buildReadlineSlashContext} rather than spread through a closure
 * so the context the plain readline session hands the shared registry is a VALUE a test can
 * inspect. `packages/app/spec/tui/slashCommands.spec.ts` compares the keys it produces against the
 * context fields the commands actually read, which is what makes a future command that reads a
 * field this surface never populates fail loudly instead of degrading into a false explanation.
 */
export interface ReadlineSlashContextInput {
  /** The session command (`chat` / `code`), which several commands report per-command config for. */
  mode: SessionConfig['mode'];
  /** The resolved config, for `/config` and `/debug-dump`. */
  config: GthConfig;
  /**
   * GS2-115 — the config-validation warnings emitted while the config loaded, which `/config`
   * renders above the summary. Required rather than optional: a surface that has opened no
   * capture window has to say so by passing an empty array, not by leaving the field out.
   */
  configWarnings: string[];
  /** Committed turns so far, for `/status`. */
  turnCount: number;
  /** EXT-161 — the compaction threshold in force, read fresh per dispatch. */
  autocompact: AutocompactStatus | undefined;
  /** GS2-20 — the live conversation id, which `/resume` moves mid-session. */
  conversationId: number | undefined;
  /** GS2-88 — the `/history` `/insights` `/search` inputs, built by core's one shared builder. */
  history: HistorySlashProps;
  /** GS2-56 — this surface's `/debug-dump` writer. */
  dumpDebugSession: (input: DebugDumpInput) => { archiveDir: string };
}

/**
 * GS2-88 — the plain readline (`--no-tui`) surface's slash-command context, in one place.
 *
 * **What this surface does NOT pass is as deliberate as what it does**, and each omission is
 * commented where it is made. The registry is shared with the Ink TUI (GS2-8), so an omission is a
 * divergence under GS2-87 and has to be one somebody chose — the defect this node fixes was four
 * commands silently taking an "unavailable" branch and explaining it with a cause nobody had
 * checked.
 */
export function buildReadlineSlashContext(input: ReadlineSlashContextInput): SlashCommandContext {
  return {
    mode: input.mode,
    modelDisplayName: input.config.modelDisplayName ?? '',
    // CFG-38 — the TUI's twin of this call passes the same field; the registry is one
    // source, so a provider threaded on only one surface is a divergence, not a subset.
    modelProviderType: input.config.modelProviderType,
    turnCount: input.turnCount,
    autocompact: input.autocompact,
    // GS2-20 — the id `/status` names and `gth history resume` takes; live, so it follows
    // a mid-session `/resume`.
    conversationId: input.conversationId,
    // No tool-detail panels or debug pane exist on this surface; their commands degrade
    // below rather than vanishing from the catalog.
    toolsExpanded: false,
    debugVisible: false,
    // TUI-C96 — and no slash-command menu either: `slashMenuQuery` is read by the Ink
    // <PromptInput> alone, so a prefix resolves nowhere here. Stated rather than left to
    // the default, because the unknown-command notice explains a shortened name in
    // whichever of the two ways is true of the surface the user is looking at.
    hasSlashMenu: false,
    // CFG-25 — pass the session command so the panel prints the EFFECTIVE per-command
    // filesystem value (e.g. `all` for `code`), not the top-level default.
    configSummary: formatConfigSummary(input.config, input.mode),
    // GS2-115 — the load-time validation warnings, from the capture window this session opens
    // around `initConfig`. `/config` prints them above the summary and flips to a caution tone,
    // the same way it does in the TUI: the registry is one source, so a flagged setting must not
    // be visible on one surface and invisible on the other.
    configWarnings: input.configWarnings,
    // GS2-88 — `/history` `/insights` `/search` work here, from the same core builder the Ink TUI
    // uses. The store is a local SQLite file and the formatters are pure, so there was never
    // anything about these three a renderer owned; `historyAvailability` rides along so a command
    // with nothing to show says which of the possible reasons actually applies.
    ...input.history,
    // GS2-56 — `/debug-dump` is available here. This surface keeps no on-screen
    // transcript array, so `transcript` is empty; the real as-sent history lands in the
    // archive's model-messages.json from the always-on snapshot (that is the point).
    transcript: [],
    resolvedConfig: input.config,
    dumpDebugSession: input.dumpDebugSession,
    // GS2-88 — `turnReasonings` is deliberately NOT passed, and its absence is the honest
    // answer rather than an oversight. This surface's turns come off the string streaming path,
    // where `answerTextOf` keeps the answer and drops the reasoning channel outright, so there is
    // no per-turn thinking anywhere in this process to offer — at turn one or at turn fifty. The
    // shared `/reasoning` reads the absence as the surface having no record, and says so; passing
    // an empty array instead would assert this session had committed no turns, which is the false
    // sentence GS2-88 exists to remove. Serving it here would mean moving this surface onto the
    // typed-event stream, which is a different change.
  };
}

/** GS2-20 — how a session is asked to start: fresh, or inside a stored conversation. */
export interface InteractiveSessionOptions {
  /**
   * Re-enter this conversation (the id `gth history list` prints) instead of opening a new one.
   * Refused, with a notice and exit status 1, when it cannot be: history off, the store unopenable,
   * no such conversation, one with no state to re-enter, or one recorded in another directory.
   *
   * GS2-106 — a parsed reference (the integer or the run id) or a bare integer; the resume seam
   * resolves either to a row, after the checks that do not need one.
   */
  resumeConversationId?: ConversationRef | number;
}

export async function createInteractiveSession(
  sessionConfig: SessionConfig,
  commandLineConfigOverrides: CommandLineConfigOverrides,
  message?: string,
  options: InteractiveSessionOptions = {}
) {
  // GS2-115: capture the load-time advisories (config-validation warnings — unknown keys,
  // deprecated names — emitted via `displayWarning` inside `initConfig`) so `/config` can re-render
  // them here exactly as it does in the Ink TUI. They are printed as they happen on this surface
  // too, since nothing takes over the screen; capture is what lets a user ask for them again after
  // a session's worth of output has scrolled past.
  //
  // The window stays around `initConfig` alone, and `finally` closes it whatever happens. The
  // buffer is module-level state in consoleUtils: a config throw that left it open would silently
  // accumulate every later warning in the process into an array nobody reads.
  let startupAdvisories: string[] = [];
  let config: GthConfig;
  beginWarningCapture();
  try {
    config = { ...(await initConfig(commandLineConfigOverrides)) };
  } finally {
    startupAdvisories = endWarningCapture();
  }

  // GS2-20: the session's checkpointer. Durable (SQLite, in the same file as the history store) when
  // history is on and the DB opens, so the LangGraph state this session builds outlives the process
  // and the conversation can be resumed with its tools and pending work intact; a MemorySaver — with
  // a notice — when it cannot be. Never no saver: with a tool-approval interrupt installed, the
  // absence of one throws MISSING_CHECKPOINTER mid-turn.
  const checkpointer = openSessionCheckpointerSafe(config);

  // GS2-8 — render a structured command notice on the plain-text surface: tone-matched title,
  // then the body lines indented under it.
  //
  // [[EXT-165]] — through `displayNotice`, which writes the WHOLE notice to one stream. Rendered
  // line by line through the ordinary helpers, the title took its stream from its colour while
  // the body took another, so a redirected session kept one half and discarded the other; and
  // because the two halves were filtered at different levels, a quieted console showed a title
  // with no body under it (or, at `display` level, a body with no title over it). The tone is
  // passed through rather than turned into a helper choice here — that mapping is what coupled
  // colour to stream.
  const printNotice = (notice: SlashCommandNotice) => {
    displayNotice(notice.title, notice.lines, { tone: notice.tone ?? 'info' });
  };

  // GS2-20 — `--resume <id>`: decide BEFORE anything else is opened or written whether the stored
  // conversation can be re-entered, through the same seam `/resume` uses mid-session. A refusal
  // is a notice and exit status 1 with nothing changed — no conversation row opened, no session
  // log started — so a mistyped id costs the person nothing but the message.
  let bootResume: ResumeTarget | undefined;
  if (options.resumeConversationId !== undefined) {
    const resolution = await resolveResumeTarget(
      { config, checkpointer, workspace: getProjectDir() },
      options.resumeConversationId,
      'interactive'
    );
    if (!resolution.ok) {
      printNotice(resumeRefusalNotice(resolution.refusal));
      checkpointer.close();
      exit(1);
      return;
    }
    bootResume = resolution.target;
  }

  // GS2-19: open ONE conversation for this interactive session up-front; every turn below is stamped
  // with its id so a multi-turn chat groups under one conversation (not N unrelated rows). Fail-soft:
  // a no-op returning undefined when `history.enabled: false`, in which case turns fall back to
  // per-turn 1-turn conversations.
  //
  // GS2-20: it also carries the thread id, which is the link a resume travels — from the id
  // `gth history list` prints, to the checkpoint holding this session's state. Written HERE, before
  // the runner exists, because `runner.init` can throw partway and a conversation whose thread was
  // never recorded is an entry that can never be resumed.
  //
  // GS2-20: a resumed session opens NO new row — its turns go on recording under the conversation
  // it re-entered, which is what makes the resumed conversation one conversation in `history list`
  // rather than a chain of them. `let`, because `/resume` moves it mid-session and every turn
  // recorded after that must follow.
  let conversationId: number | undefined = bootResume
    ? bootResume.conversationId
    : (openConversationSafe(config, {
        command: sessionConfig.mode,
        // The conversation's PROJECT ROOT, not the directory this session is in: `getProjectDir()`
        // is the discovered config root whenever one was found above us. It is what the resume
        // workspace check compares, so nothing may render it as where the user was.
        project: getProjectDir(),
        model: config.modelDisplayName,
        threadId: checkpointer.threadId,
      }) ?? undefined);

  // GS2-20: tell the checkpointer which row to mark unresumable if a checkpoint write fails later.
  // Optional call — a spec that stubs the checkpointer with a plain object has nothing to bind.
  checkpointer.bindConversation?.(conversationId);

  // Initialize Runner

  const logFileName = getCommandOutputFilePath(config, sessionConfig.mode);
  if (logFileName) {
    initSessionLogging(logFileName, config.streamSessionInferenceLog);
  }
  // B5: interactive code/chat ask for the LEAN backend, the only one Gaunt Sloth ships —
  // config.agent.backend names no other. createResolvers() builds the full toolset, so the session
  // keeps it (filesystem + hardened dev/shell).
  //
  // GS2-123 — the resolvers get the slot `/a2a connect` fills, so the session's `a2a_peer` tool is
  // bound at init, empty; a tool cannot be added once the runner is built (see `A2APeerTool.ts`).
  const a2aPeer = new A2APeerConnection({ config });
  const runner = new GthAgentRunner(
    defaultStatusCallback,
    createResolvers({ a2aPeer: a2aPeer.slot }),
    resolveAgentFactory(config, 'lean')
  );
  // GS2-123 — `/a2a`'s server, if the user exposes one. Built before the `try` so every exit below
  // can stop it before `runner.cleanup()`; it serves nothing until `/a2a expose` is typed, and
  // nothing restores it, so `--resume` never re-exposes. It hands connect and disconnect to the
  // peer connection, which nothing restores either.
  const a2aExpose = new A2AExposeSession({ config, peer: a2aPeer });

  try {
    await runner.init(sessionConfig.mode, config, checkpointer.saver, {
      threadId: checkpointer.threadId,
    });
    // GS2-20 — Ruling 3: a grant made at the approval menu is written against the conversation the
    // moment it lands, so it outlives the process and a resume can install it again. The listener
    // reads the LIVE `conversationId`, because `/resume` moves it; a grant made after that belongs
    // to the conversation the session is then in. Nothing to write against ⇒ the bridge no-ops.
    // Optional call, like `checkpointer.bindConversation`: a spec that stubs the runner with a
    // plain object has nothing to listen with.
    runner.setSessionGrantsListener?.(() => {
      saveConversationGrantsSafe(config, conversationId, runner.getSessionScopedGrants());
    });

    // [[EXT-217]] — background commands on the readline surface.
    //
    // **Chosen: the user is told the moment a background command ends, and the agent hears it with
    // the user's next message**, as a labelled harness notice ahead of it in the same turn.
    // **Rejected: starting a turn on its own, as the Ink TUI does.** This surface reads a whole
    // line in cooked mode through `rl.question`; starting a turn means aborting that read, which
    // throws away whatever the user had half-typed, and then streaming the agent's answer over the
    // prompt line. Andrew's ruling that a notice starts a new turn is made for the TUI; here the
    // end is still never unheard — the person sees it at once and the agent with the next message.
    // Optional calls, like `setSessionGrantsListener` above: a spec that stubs the runner with a
    // plain object has no background commands.
    runner.setBackgroundCommandMode?.('interactive');
    runner.getBackgroundCommands?.().onEnd((end, notified) => {
      if (!notified) return;
      // [[EXT-220]] — a stop the user made with `/background` is reported by that command's own
      // notice; the line below would print the same fact a second time under it.
      if (end.outcome.kind === 'stopped' && end.outcome.by === 'user') return;
      displayInfo(
        `\nBackground command ended: ${describeBackgroundEnd(end)} ` +
          'The agent will see it with your next message.'
      );
    });

    // GS2-123 — a line per served task transition, as the TUI draws one in its transcript.
    a2aExpose.subscribe((event) => {
      const line = a2aTaskEventLine(event);
      if (line.warn) displayWarning(`\n${line.text}`);
      else displayInfo(`\n${line.text}`);
    });

    const rl = createInterface({ input, output });
    let shouldExit = false;
    // GS2-8 — the readline surface shares the SAME command registry as the Ink TUI (one source
    // of truth): every registered command parses, appears in /help, and dispatches here too.
    const registry = createCommandRegistry();
    // GS2-88 — `/history` `/insights` `/search` are served here, from core's one builder, built
    // once at session start exactly as the Ink TUI builds them. Built here rather than per
    // dispatch so both surfaces show the same thing for the same session, and so a slash command
    // never opens the store while the recorder is mid-write. Fail-soft: the builder never throws,
    // and it reports WHY when it has nothing, so a session that cannot read the store says that
    // instead of sending the user to change a config setting that was never the problem.
    const historySlashProps: HistorySlashProps = buildHistorySlashProps(config);
    // Committed-turn counter for the /status command (mirrors the TUI's status-bar counter).
    // GS2-20 — a resumed conversation starts the count where it left off.
    let turnCount = bootResume?.turns.length ?? 0;

    // GS2-20 — what a resume shows: the banner, then every recorded turn replayed as the person
    // and the model said it, so the screen holds the conversation the model is continuing. Plain
    // `display`, not the dialog writers: these are restored transcript lines, not chrome. The
    // prompt marker is the same one the live loop uses, so a restored turn reads like a live one.
    const showRestoredConversation = (target: ResumeTarget): void => {
      printNotice(resumedConversationNotice(target));
      for (const turn of target.turns) {
        display(`${formatInputPrompt('  > ')}${turn.prompt ?? ''}`);
        if (turn.response) display(turn.response);
        display('');
      }
    };

    // GS2-20 — the boot half of `--resume`: the SAME apply call `/resume` makes below, after
    // `runner.init` has built the graph on a thread of its own. Rotating onto the stored thread
    // here rather than initialising on it is deliberate: both spellings then go through one seam,
    // and breaking it breaks both.
    if (bootResume) {
      await applyResumeTarget({ runner, checkpointer }, bootResume);
      showRestoredConversation(bootResume);
    }

    // GS2-56 — wire `/debug-dump` on the readline (`--no-tui`) surface too. Previously this surface
    // injected no writer, so `/debug-dump` reported itself "unavailable" here; it now forwards to the
    // same core writer the TUI uses AND threads the agent's always-on last-model-request snapshot
    // (read at CALL time from the live agent), so the archive carries the full model input even
    // though this surface keeps no on-screen transcript. Fail-soft: no agent handle ⇒ the snapshot is
    // simply omitted (the other artifacts still write). `redact` is resolved by the shared command.
    const dumpDebugSession = (dumpInput: DebugDumpInput): { archiveDir: string } => {
      const agent = runner.getAgent();
      return writeDebugDump({
        transcript: dumpInput.transcript,
        config: dumpInput.config,
        modelDisplayName: dumpInput.modelDisplayName,
        redact: dumpInput.redact,
        modelRequest: agent instanceof GthAbstractAgent ? agent.lastModelRequest : undefined,
        // [[TUI-C27]] — the approvals gate's record of every gated decision, read from the live
        // runner at CALL time for the same reason the model request is.
        approvals: runner.getApprovalCaptures(),
        // [[EXT-159]] — why the last turn ended, and the provider's own stop tokens for it. Read at
        // CALL time like everything above, and threaded whenever it can be read at all: a `null`
        // REASON is the archive's record that no site classified the ending, which is the reading a
        // maintainer most needs. A failed READ is a third thing and omits the section instead, so
        // "nobody classified this turn" and "this session could not report it" stay distinguishable
        // — and a diagnostics field can never be what stops the diagnostics being written.
        termination: readTermination(runner),
      });
    };

    // EXT-18: ref stdin before every rl.question() that can run AFTER an agent turn/stream end.
    // When a run suspends (tool-approval interrupt) or throws, the stream's finally calls
    // stopWaitingForEscape(), which unref's stdin so one-shot commands can exit. A prompt that
    // follows must re-ref stdin first, otherwise nothing keeps the event loop alive and the
    // process exits to the shell before the user can answer. The main `> ` loop is safe because
    // its setRawMode(true) already re-refs; these cooked-mode prompts do not, so they ref here.
    const askLine = (prompt: string): Promise<string> => {
      refStdin();
      return rl.question(prompt);
    };

    // Tool-approval (human-in-the-loop) prompt for gated tools — the shell tool, and at `manual`
    // and `write` the built-in write tools, MCP tools and custom tools (EXT-80). When a run
    // suspends on such a tool call, the runner calls this with the pending call. The opening
    // sentence therefore has to say which kind it is, which is [[TUI-C67]] and core's to render.
    // EXT-9 Tier-2: instead of a bare y/N, offer a scoped choice so the
    // human can stop re-prompting for an operation they trust:
    //   [o]nce        — approve this single invocation only (persists nothing),
    //   [s]ession     — auto-approve this exact command for the rest of the CONVERSATION (GS2-20:
    //                   it is kept with the conversation and comes back on a resume; the key and
    //                   its label stay `session`, which is the name the store gives the scope),
    //   [a]lways      — additionally persist it to the project allow-list,
    //   [d]eny always — refuse it AND record a deny entry, for the conversation or the project,
    //   anything else → reject this one call (fail-closed, and it stays the fallthrough).
    // The runner consults the allow-list BEFORE calling this, so trusted commands never reach
    // this prompt at all. (The Ink TUI surfaces the same scoped prompt via an approval bridge —
    // see `tui/approvalBridges.createApprovalBridge` + the <ApprovalPrompt> component.)
    // [[EXT-154]] — the interrupts whose answer asked for a PROJECT FILE, waiting to be told what
    // they got. Only `[a]` and `[d]` land here; every other answer records nothing and is confirmed
    // where it is chosen.
    //
    // **Keyed by the interrupt object, the correlation the seam documents**, rather than by "the
    // one that is outstanding". This surface does prompt strictly one at a time, but that is a
    // property of the runner's drain loop, not of this module — and holding a claim about someone
    // else's loop here is how one call's persistence ends up confirmed on another call's dialog.
    // Emptied as each is consumed, so nothing accumulates over a long session.
    const rememberAsked = new Set<PendingToolInterrupt>();

    runner.setToolApprovalCallback(async (pending) => {
      // [[EXT-137]] — **the request block, rendered by core and printed linearly here.**
      //
      // This surface has no dock: it prints and it scrolls, so what a person reads immediately
      // before pressing a key is whatever happened to be printed last. That makes the ORDER the
      // whole mitigation, and the order is core's rather than this module's —
      // `approvalRequestRows` puts the explanation first, the call after it and the HOSTS last, so
      // the counterparty's identity is adjacent to the menu however long the note above it ran.
      // The Ink TUI commits the identical rows into its transcript and `transcriptWindow` budgets
      // them, so the three cannot come to disagree about what a human was shown.
      //
      // [[TUI-C26]] §6 — every untrusted half in those rows arrives already framed: neutralised,
      // inside a line-number gutter, with its command-substitution and composition sites listed
      // above it. Model-authored text going to a terminal is not inert — a carriage return reaches
      // column 0, an escape sequence clears the screen, and a newline alone lays down a line that
      // looks exactly like this dialog's own chrome. Nothing is clamped to one line: the command
      // that motivated the framing hid its payload fifteen lines into a commit message, and a clamp
      // discards exactly what the human must rule on.
      displayDialogLine('');
      for (const row of approvalRequestRows(pending, { columns: output.columns })) {
        displayDialogLine(row.text, APPROVAL_ROW_DIALOG_TONES[row.tone]);
      }
      // [[EXT-137]] — the two lines the Ink dock pins, printed here in this surface's equivalent
      // position: immediately above the menu, which is the last thing read before a key is pressed.
      // Both are ours — a constant, and one of four enumerated category sentences — so no amount of
      // padding anywhere in the call can change a byte of either. The category is what makes the
      // line worth reading: it says which CLASS of thing is about to be allowed, which a bare "an
      // answer is needed" cannot, and a reader who is told nothing has no reason to look up.
      displayDialogLine('');
      displayDialogLine(APPROVAL_ASK_LINE, 'warn');
      displayDialogLine(approvalCategoryLine(pending), 'warn');
      // §6/EXT-70 — which sticky controls the gate would actually store something for. The menu
      // below is assembled from these two booleans, never from what they would store.
      const sticky = pending.grantPreview !== undefined;
      const stickyDeny = pending.denyPreview !== undefined;
      setRawMode(false); // ensure typed input is echoed for this confirm
      // EXT-18: wrap the prompt in try/finally so the raw-mode/ref state is not left wedged if
      // rl.question throws. The subsequent streamResume run re-establishes raw mode + ref, but be
      // defensive. askLine() refs stdin first so the prompt actually waits for input (the run just
      // suspended on the tool interrupt, whose stream-end unref'd stdin).
      let answer: string;
      try {
        // §6 — a sticky control is SHOWN only where the gate would actually store something. Where
        // nothing would be remembered — a `catastrophic` outcome (§4.2), a command that does not
        // statically resolve, a tool call nothing can attribute — the menu simply does not offer
        // the choice, because "a control that is offered and then refused reads as a bug rather
        // than as a policy". Hiding it, never disabling it: a disabled control invites the user to
        // hunt for why. The two sticky controls are judged SEPARATELY: the deny entry exists in
        // cases where no grant does, which is the whole reason it is a second condition.
        //
        // Assembled from parts rather than by enumerating the four combinations, so a menu spelling
        // nobody wrote down cannot reach a terminal.
        const controls = [
          '[o]nce',
          ...(sticky ? ['[s]ession', '[a]lways'] : []),
          '[N]o',
          ...(stickyDeny ? ['[d]eny always'] : []),
        ];
        // [[EXT-105]] — the menu is a LINE OF THE DIALOG, so it is written like the rest of it and
        // readline is handed an empty prompt. Left to `rl.question(menu)` it would go to readline's
        // own output — stdout — which is the one line of the dialog it would be worst to lose from a
        // capture and worst to have arrive out of order: the question, below the answer. The cost is
        // one row: readline redraws the line it is editing, so a menu written beside it would be
        // erased on a terminal, and the answer is therefore typed on the row below the menu.
        displayDialogLine(`Approve? ${controls.join(' / ')}:`, 'prompt');
        answer = (await askLine('')).trim().toLowerCase();
      } finally {
        refStdin();
      }
      if (answer === 'o' || answer === 'once') {
        return { type: 'approve', scope: 'once' };
      }
      // CFG-28 (§4.2) / [[TUI-C26]] §1.1 — **a sticky approve is answerable only where the control
      // was OFFERED**, on the same condition that decides whether it was shown. `catastrophic` is
      // one case of it: the runner clamps the allow-list write for that outcome, so a grant is
      // never stored and no grant is on offer — and the others are a command that does not
      // statically resolve and a call nothing can attribute. Typed on a menu that does not carry
      // them, `s` and `a` are unbound answers like any other and fall through to the one-shot
      // refusal below.
      //
      // **The gate has to be on the key, not only on the confirmation.** Bound anywhere else, `a`
      // at a `catastrophic` prompt approves and RUNS the command — nothing between this callback
      // and execution re-reads the verdict — off a menu that has already withdrawn the choice,
      // which is §6's "a control that is offered and then refused" with the withdrawal made
      // cosmetic. The scope is still returned exactly as typed: the clamp on what gets STORED is
      // core's, the single chokepoint for every surface, and this must not start deciding
      // persistence for itself.
      if (sticky && (answer === 's' || answer === 'session')) {
        // GS2-20 — the conversation, not the process: the grant is recorded against the
        // conversation and is in force again when it is resumed.
        displayDialogLine(
          'Approved — this exact command will not ask again in this conversation, even if you ' +
            'resume it later.',
          'notice'
        );
        return { type: 'approve', scope: 'session' };
      }
      if (sticky && (answer === 'a' || answer === 'always')) {
        // [[EXT-154]] — **no sentence here.** This answer asks for a project file and the write has
        // not been attempted yet, so anything written on this line would be a claim about a file
        // nobody has tried to make. Recorded instead, and confirmed by the outcome callback below
        // once the runner says what it landed as. The approve twin of the `[d]` branch, and the one
        // [[EXT-150]] found telling the identical lie beside the reject branch its node named.
        rememberAsked.add(pending);
        return { type: 'approve', scope: 'always' };
      }
      // [[TUI-C26]] §6 — *always reject*: a refusal that is also recorded, so the next identical
      // call is refused by rule without reaching a person. Answered only where the control was
      // OFFERED; typed anywhere else it is an unbound answer like any other and falls through to
      // the one-shot refusal below, which is what keeps the safe action the fallthrough.
      //
      // **One spelling for the control this work adds** — `d`, the one the menu prints. A second
      // that the menu never advertises is how this surface starts drifting from the Ink one, which
      // has no aliases at all.
      //
      // That rule governs what is ADDED here, and the long forms `once`, `session` and `always`
      // accepted above are not exceptions to it: they predate this work and they stay. Each is
      // gated by exactly the condition that gates its own letter — `session`/`always` inside the
      // same `sticky` test as `s`/`a`, `once` on a control that is always offered — so none of them
      // widens what is answerable at any prompt. Read this as the reason not to add a fourth alias,
      // never as licence to delete the three that are here.
      const stickyRejected = stickyDeny && answer === 'd';
      // [[EXT-154]] — the ORDINARY refusal is confirmed here and the remembered one is not, and the
      // split is the whole fix. This line records nothing, so it is true the instant it is written;
      // *always reject* asks for a project file, which [[EXT-107]] makes real and [[EXT-149]] can fail
      // to write, and neither is known until the runner has tried. So the remembering answer is
      // noted and the sentence it earns is committed by the outcome callback below — once, when it
      // is known, never optimistically and then corrected.
      if (stickyRejected) rememberAsked.add(pending);
      else displayDialogLine('Command rejected.', 'notice');
      // EXT-58 (§7): the model is told the moves it has — re-call with a justification, or call a
      // different command — and, when the rater named an already-granted alternative (§4.4), that
      // tool plus the clause saying it needs no approval. A bare "user rejected" leaves the model
      // to guess, which it does by repeating itself or giving up.
      return {
        type: 'reject',
        // [[EXT-107]] — `always`, which is what the label above promised. The lifetime that
        // actually lands is core's to decide (a project file that cannot be written degrades to a
        // session refusal), so this surface asks for the scope and never assumes the outcome.
        ...(stickyRejected ? { scope: 'always' as const } : {}),
        message: buildRejectionMessage({
          source: 'user',
          toolName: pending.name,
          verdict: pending.safetyVerdict,
        }),
      };
    });

    // [[EXT-154]] — **the return leg**, and the reason the two sentences above moved. The runner
    // records a remembering answer only after the callback that gave it has returned, so this is
    // the first moment either one can be described truthfully; written any earlier, the *saved to
    // this project* line sits on screen beside core's own ERROR naming the file it could not write.
    //
    // Nothing here decides anything — by the time it fires the answer is made and the record is
    // written — and an outcome for an interrupt this surface did not note is dropped, which is what
    // keeps `[o]`, `[s]` and the ordinary refusal from being confirmed twice.
    runner.setApprovalOutcomeCallback((outcome) => {
      if (!rememberAsked.delete(outcome.pending)) return;
      displayDialogLine(rememberedAnswerLine(outcome.decision, outcome.lifetime), 'notice');
    });

    // [[TUI-C68]] §6.1 — the ATTACK BANNER on the plain surface. An `attack` verdict says the
    // command's own structure evidenced compromise, and it ends the run; without this the only
    // recovery is a restart, which §12 forbids. Wiring the callback is what opts this session into
    // being asked — every surface that does not wire it keeps the halt (§6.2), so forgetting fails
    // safe rather than opening a hole.
    //
    // **It is not the approval prompt and must not read like one.** No menu, no scope, no key: one
    // typed phrase runs one command, and everything else stops the run — including a bare Enter and
    // any near miss. There is no second attempt on purpose: a re-prompt turns a typo into another
    // chance at an irreversible action.
    //
    // On this surface `rl.question` reads a whole LINE in cooked mode, so `q` and `Esc` are not
    // keystrokes it can intercept — they are simply text that is not the phrase, and stop the run
    // like any other. That is why the shared copy carries no keyboard line: the Ink TUI adds its own
    // keys beside these, and a line here naming keys this surface cannot honour would be false.
    runner.setAttackHaltCallback(async (halt) => {
      const copy = attackBannerCopy();
      const frameWidth = frameWidthFor(output.columns);
      displayDialogLine(`\n${copy.title}`, 'danger');
      const tooNarrow = narrowTerminalNotice(output.columns);
      if (tooNarrow) displayDialogLine(tooNarrow, 'warn');
      // The command and the rater's reason are model-authored text on the last screen between a
      // human and the action. They go through the SAME framing renderer as the approval dialog —
      // neutralised, gutter-numbered, substitution and composition sites listed above — because a
      // banner whose own chrome can be forged by the string it is warning about is worse than none.
      const framedCommand = frameUntrustedCommand(halt.command, { width: frameWidth });
      dialogLines(framedCommand.notices, 'warn');
      displayDialogLine('');
      dialogLines(framedCommand.lines);
      displayDialogLine('');
      displayDialogLine(copy.heading, 'danger');
      displayDialogLine(RATER_REASON_LABEL, 'notice');
      dialogLines(frameUntrustedText(halt.reason, { width: frameWidth }).lines, 'danger');
      // UNCONDITIONAL, on every attack banner whatever the rating said. The banner is rare by
      // construction, so the line cannot become noise, and a static string cannot fail the way a
      // model's explanation can.
      displayDialogLine(copy.irreversible, 'danger');
      dialogLines(copy.controls, 'notice');
      setRawMode(false); // ensure the typed phrase is echoed
      let answer: string;
      try {
        // [[EXT-105]] — the label goes out like every other line of the banner, and readline is
        // handed an empty prompt; see the approval menu above for why the prompt cannot stay on
        // readline's own stream.
        displayDialogLine(copy.prompt, 'prompt');
        answer = await askLine('');
      } finally {
        refStdin();
      }
      // One shot. The matcher is core's, so what the banner SAYS is answerable and what this
      // surface ACCEPTS cannot drift, and every value of the line that is not the phrase is a
      // refusal — which is what keeps the safe answer the fallthrough on a control that otherwise
      // accumulates keystrokes instead of rejecting them.
      if (!grantsRunAnyway(answer)) return 'stop';
      displayDialogLine(copy.granted, 'warn');
      return 'run-anyway';
    });

    // [[TUI-C69]] §5.4/§5.5 — **this session has a live display, so the negotiation is watched
    // rather than only reported.** Wiring it opts this surface into both halves: each round is
    // drawn the moment the gate decides it, and a negotiated approval is held visible for the
    // minimum interval before it takes effect. A surface that wires nothing — an `exec` run, CI —
    // neither draws nor sleeps, which is why one seam carries both.
    //
    // Rendered through core's shared `renderNegotiationRows`, with this surface's own existing
    // voice → tone mapping: the rater's turns `warn` (yellow) as §5.4 requires, the agent's plain,
    // the chrome as a notice. The rows also NAME their speaker, which is the half of the
    // distinction that survives a terminal with no colour at all. The Ink TUI renders the same
    // rows, so the two surfaces cannot describe one exchange differently.
    runner.setNegotiationDisplay({
      round: ({ round, position, agreed, revised }) => {
        // One round at a time, and on THIS surface that is correct: scrollback is append-only, so
        // each round is printed once as it happens and nothing redraws. The Ink dock is the one that
        // needs the whole list (`renderLiveNegotiationRows`), because there the accumulated rounds
        // are re-rendered into a region that cannot scroll and must therefore be bounded.
        for (const row of renderNegotiationRows([round], {
          width: frameWidthFor(output.columns),
          mode: 'live',
          from: position,
          ...(agreed ? { agreed } : {}),
          ...(revised ? { revised } : {}),
        })) {
          if (row.voice === 'rater') displayDialogLine(row.text, 'warn');
          else if (row.voice === 'agent') displayDialogLine(row.text);
          else displayDialogLine(row.text, 'notice');
        }
      },
    });

    if (logFileName) {
      displayInfo(`${sessionConfig.mode} session will be logged to ${logFileName}\n`);
    }

    const processMessage = async (userInput: string) => {
      const logEntry = `## User\n\n${userInput}\n\n## Assistant\n\n`;
      if (logFileName) {
        appendToFile(logFileName, logEntry);
      }
      flushSessionLog(); // Ensure user input is immediately written to file
      // The system prompt (backstory + guidelines + mode prompt + identity) is composed by the
      // agent and handed to its graph, so it is not injected here as a per-turn SystemMessage
      // (which yielded a second, non-first system message that Anthropic rejects).
      // [[EXT-217]] — background-command ends queued since the last turn go ahead of the user's
      // message, as the runner's labelled harness notice (never folded into the user's text).
      const harnessNotice = runner.takeHarnessNotice?.() ?? null;
      const messages: BaseMessage[] = [
        ...(harnessNotice ? [harnessNotice.message] : []),
        new HumanMessage(userInput),
      ];

      // GS2-18: wire the readline (`--no-tui`) interactive path into the local history recorder
      // at its turn boundary, matching the single-shot and Ink-TUI paths. Fail-soft, and a no-op
      // when `history.enabled` is false. GS2-16 threads live token/tool/duration analytics; costUsd
      // stays unset.
      const startedAt = Date.now();
      const responseText = await runner.processMessages(messages);
      // [[EXT-159]] — say why the turn ended, before the prompt comes back.
      //
      // The plain/readline surface is where a user lands whenever the Ink TUI cannot run, and it
      // showed exactly what the TUI did about a stop: the wrapped error string, or on a silent
      // ending nothing at all. Read from the runner rather than inferred from `responseText`,
      // because the endings this exists for — a cancellation, an exhausted approval drain, an empty
      // turn — are the ones that return normally with nothing to infer from.
      try {
        const reason = runner.getTerminationReason();
        displayTermination(reason);
        // [[EXT-158]] + [[EXT-178]] — and, on a turn that ended cleanly, what it left behind.
        // AFTER the termination notice, so on the one turn that could carry both the reader gets
        // the ending first and the detail second — though in practice they are mutually exclusive,
        // since both of these speak only for `completed` and that one never does.
        //
        // The recap is awaited before the prompt comes back. On this surface that is the right
        // trade and on the Ink TUI it is not: here there is nothing on screen but a cursor, so a
        // recap arriving after the prompt would be typed over. `requestRunRecap` answers `null`
        // without contacting anything when the rung is `off`, which is the default, so an
        // unconfigured session waits for nothing.
        //
        // The recap gets a catch of its own, and that is the point rather than tidiness: a failure
        // of the paid, network-facing half must leave the free, deterministic half speaking. One
        // shared `try` would let a provider outage silently delete [[EXT-158]]'s notice.
        let recap = null;
        try {
          recap = await runner.requestRunRecap(reason);
        } catch {
          /* fail-soft: the report below is still drawn, and falls back to the notice */
        }
        displayRunEndReport(runEndReport(recap, runner.getOutstandingWork(), reason));
      } catch {
        /* fail-soft: explaining a turn must never be what ends the session */
      }
      let runStats: GthRunStats = { tools: [] };
      try {
        const s = runner.getRunStats?.();
        if (s) runStats = s;
      } catch {
        /* fail-soft: analytics must never affect the session */
      }
      recordSessionSafe(config, {
        conversationId, // GS2-19: group every turn under this session's conversation
        command: sessionConfig.mode,
        // The turn's PROJECT ROOT, not the directory this session is in — see the same field on
        // the conversation row above.
        project: getProjectDir(),
        model: config.modelDisplayName,
        prompt: userInput,
        response: responseText,
        tokensInput: runStats.tokensInput,
        tokensOutput: runStats.tokensOutput,
        tools: runStats.tools.length > 0 ? runStats.tools : undefined,
        durationMs: Date.now() - startedAt,
      });
      turnCount += 1; // GS2-8 — feeds the /status turn counter
    };

    const endSession = async () => {
      display('Exiting...');
      shouldExit = true;
      // GS2-123 — the exposed server first: its tasks are cancelled and its runners released
      // before this session's own runner is cleaned up.
      await a2aExpose.shutdown();
      await runner.cleanup();
      stopSessionLogging();
      checkpointer.close();
      rl.close();
    };

    const askQuestion = async () => {
      while (!shouldExit) {
        setRawMode(true); // resume raw mode for user input (without it every user input is parroted)
        const userInput = await rl.question(formatInputPrompt('  > '));
        if (!userInput.trim()) {
          continue; // Skip inference if no input
        }
        // Legacy bare `exit` keyword still quits (parity with the TUI's plain-exit handling).
        if (userInput.toLowerCase().trim() === 'exit') {
          await endSession();
          break;
        }

        // GS2-8 — every `/command` dispatches through the SAME registry as the Ink TUI (single
        // source of truth). parseSlashCommand's `/`-vs-path heuristic means a pasted filesystem
        // path (`/usr/home/bob/test.md`) is NOT a command and falls through to the model below.
        const parsed = parseSlashCommand(userInput);
        if (parsed) {
          // EXT-161 — the threshold `/status` reports, read fresh on every dispatch rather than
          // cached in this closure, so it follows an `/autocompact` typed a moment ago. The
          // resolution behind it is memoised per session, so this is a promise wrapper after the
          // first call and never touches the network twice.
          const autocompactStatus = await readAutocompactStatus(runner);
          const result = dispatchSlashCommand(
            parsed,
            registry,
            buildReadlineSlashContext({
              mode: sessionConfig.mode,
              config,
              configWarnings: startupAdvisories,
              turnCount,
              autocompact: autocompactStatus,
              conversationId,
              history: historySlashProps,
              dumpDebugSession,
            })
          );
          if (result.exit) {
            await endSession();
            break;
          }
          if (result.approvals) {
            // CFG-27 — `/approvals <rung>` sets the session rung at the approval-decision layer
            // (the runner posture). Session-scoped, reversible, never persisted. With no argument
            // the command DISPLAYS the posture instead of changing it.
            if ('show' in result.approvals) {
              const refusals = runner.getRefusals();
              printNotice(
                approvalsStatusNotice(
                  runner.getSessionApprovals(),
                  runner.getAllowlistCounts(),
                  refusals,
                  runner.getGrants(),
                  runner.getMcpAnnotationTrust()
                )
              );
              // [[EXT-107]] — the refusals as their own notice, after the posture and nearest the
              // prompt: it is the block the user acts on, and it carries the number `undeny` takes.
              const refused = approvalsRefusalsNotice(refusals);
              if (refused) printNotice(refused);
            } else if ('undeny' in result.approvals) {
              // [[EXT-107]] — lift a refusal by its number. The notice is built from what the
              // runner RETURNS, so it can only describe the refusal actually lifted — including the
              // case where a config entry goes on refusing the call after a saved one is removed.
              printNotice(approvalsUndenyNotice(runner.liftRefusal(result.approvals.undeny.index)));
            } else if ('trust' in result.approvals) {
              // EXT-70 §4.7.1 — believe (or stop believing) specific hints from one server, for
              // this session. The notice is built from what the runner RETURNS, so it can only
              // describe the trust actually in force — including §4.7.4's consequence when the
              // withdrawal is a weakening.
              const { server, hints, believe } = result.approvals.trust;
              printNotice(
                approvalsTrustNotice(runner.setMcpAnnotationTrust(server, hints, believe))
              );
            } else {
              runner.setSessionApprovalRung(result.approvals.rung);
              // Report the posture the runner actually LANDED on, not the one requested.
              printNotice(approvalsRungNotice(runner.getSessionApprovals()));
            }
          } else if (result.autocompact) {
            // EXT-161 — `/autocompact [budget]`: report or move the preventive compaction
            // threshold for this session. The notice is built from the status the runner RETURNS,
            // so it can only describe the threshold actually in force — including the case where
            // there is no resolved model and nothing was changed.
            const request = result.autocompact;
            const status =
              'show' in request
                ? await readAutocompactStatus(runner)
                : await runner.setAutocompactThreshold?.(request.budget);
            printNotice(
              status
                ? autocompactNotice(status, !('show' in request))
                : autocompactUnavailableNotice()
            );
          } else if (result.compact) {
            // GS2-23 — `/compact [focus]`: the runner folds the older conversation in the live
            // graph and reports what LANDED; the notice is built from that, never from what was
            // asked for. Sequential here — the prompt does not come back until the await settles —
            // so nothing on this surface can race the state rewrite. The transcript in scrollback
            // is the person's record and is left exactly as it is.
            displayInfo(COMPACTING_LINE);
            try {
              const outcome = await runner.compactConversation(result.compact);
              printNotice(compactionNotice(outcome, result.compact.focus));
            } catch (err) {
              printNotice(compactionFailedNotice(err instanceof Error ? err.message : String(err)));
            }
          } else if (result.resume) {
            // GS2-20 — `/resume [<id>]`: the mid-session spelling of `--resume`, through the SAME
            // two seam calls the boot path makes above. Bare, it lists what could be resumed —
            // every resumable conversation except this one. With an id it resolves (the five
            // checks, each with its own sentence), applies, moves the recorder onto the resumed
            // conversation, and shows the banner and the restored turns. The conversation being
            // left keeps everything recorded under it; nothing is deleted by moving away.
            const { id } = result.resume;
            if (id === undefined) {
              printNotice(
                resumableConversationsNotice(listResumeCandidates(config, conversationId))
              );
            } else if (id.kind === 'id' && id.id === conversationId) {
              printNotice(resumeSameConversationNotice(id.id));
            } else {
              const resolution = await resolveResumeTarget(
                { config, checkpointer, workspace: getProjectDir(), current: conversationId },
                id,
                'interactive'
              );
              if (!resolution.ok) {
                printNotice(resumeRefusalNotice(resolution.refusal, { inSession: true }));
              } else {
                try {
                  await applyResumeTarget({ runner, checkpointer }, resolution.target);
                  conversationId = resolution.target.conversationId;
                  turnCount = resolution.target.turns.length;
                  showRestoredConversation(resolution.target);
                } catch (err) {
                  printNotice(resumeFailedNotice(err instanceof Error ? err.message : String(err)));
                }
              }
            }
          } else if (result.background) {
            // [[EXT-220]] — `/background`, through the helpers the TUI uses. This surface has no
            // picker, so the bare form prints the list, as `/background list` does.
            const action = result.background;
            const backgroundRegistry = runner.getBackgroundCommands?.();
            if ('open' in action || 'list' in action) {
              printNotice(backgroundListNotice(backgroundRegistry));
            } else if ('output' in action) {
              printNotice(backgroundOutputNotice(backgroundRegistry, action.output));
            } else {
              printNotice(await stopBackgroundCommandAsUser(backgroundRegistry, action.stop));
            }
          } else if (result.a2a) {
            // GS2-123 — `/a2a`, through the session object the TUI uses.
            printNotice(await a2aExpose.apply(result.a2a));
          } else if (
            result.clearTranscript ||
            result.toggleDebug ||
            result.toggleTools ||
            result.reprintReasoning
          ) {
            // TUI-only effects (transcript clear, debug pane, tool-detail fold, reasoning
            // reprint) have no equivalent on the plain readline surface — degrade with a clear
            // pointer instead of silently doing nothing (GS2-8).
            displayInfo(
              `/${parsed.name} is not available without the TUI — start the session on an ` +
                `interactive terminal without --no-tui/GTH_NO_TUI to use it.`
            );
          } else if (result.notice) {
            printNotice(result.notice);
          }
          if (result.message) {
            // Incidental system line (e.g. the /tools→/verbose deprecation pointer).
            if (result.level === 'warning') {
              displayWarning(result.message);
            } else {
              displayInfo(result.message);
            }
          }
          continue; // never send a slash command to the model
        }

        let shouldRetry = false;

        do {
          try {
            await processMessage(userInput);
            shouldRetry = false;
          } catch (err) {
            // [[TUI-C71]] — a run-ending approvals stop carries the command the rater called an
            // attack, and the rater's own words about it. Both are model-authored text on a
            // terminal, so they are painted through the SAME framing renderer as this surface's
            // approval dialog and §6.1 banner — one row per line, each inside the gutter — rather
            // than interpolated into a line the terminal is free to wrap back to column 0.
            if (err instanceof ApprovalStopError) {
              display('\n❌ Error processing message:');
              for (const row of approvalStopRows(err.parts, { columns: output.columns })) {
                display(row);
              }
              display('');
            } else {
              display(
                `\n❌ Error processing message: ${err instanceof Error ? err.message : String(err)}\n`
              );
            }
            // EXT-18: askLine() refs stdin first. This prompt runs in the catch after
            // processMessage threw, by which point the stream's finally has already unref'd
            // stdin (same exit as the approval prompt) - re-ref so it waits for input.
            const retryResponse = await askLine(
              'Do you want to try again with the same prompt? (y/n): '
            );
            shouldRetry = retryResponse.toLowerCase().trim().startsWith('y');

            if (!shouldRetry) {
              display('\nSkipping to next prompt...');
            }
          }
        } while (shouldRetry && !shouldExit);

        if (!shouldExit) {
          display('\n\n');
          displayInfo(sessionConfig.exitMessage);
        }
      }
      rl.close();
    };

    if (message) {
      await processMessage(message);
    } else {
      // TUI-C33 — the ASCII-art launch banner, ABOVE the untouched ready message. Only on this
      // branch: an `-m` run goes straight to work, which is the readline twin of the TUI hiding
      // its intro when it mounts with an initialMessage.
      //
      // Gated on `stdout.isTTY` (as the TUI's viewport bump is) so piped, redirected and non-TTY
      // runs stay clean, and on `getUseColour()` for the escapes, so a monochrome session degrades
      // the banner to plain text instead of dropping it. `stdout.columns` is what every field is
      // truncated against — see launchBanner.ts on why a wrapped line would shatter the art.
      if (output.isTTY) {
        displayLaunchBanner(
          launchBannerText({
            ...launchBannerFields(config.modelDisplayName, config.modelProviderType),
            columns: output.columns,
            colour: getUseColour(),
          })
        );
      }
      display(sessionConfig.readyMessage);
      displayInfo(sessionConfig.exitMessage);
    }
    if (!shouldExit) await askQuestion();
    if (shouldExit) {
      setTimeout(() => {
        exit();
      }, 500);
    }
  } catch (err) {
    await a2aExpose.shutdown();
    await runner.cleanup();
    stopSessionLogging();
    checkpointer.close();
    // [[TUI-C71]] — **the `-m` path lands here, not on the loop's handler.** `processMessage` is
    // called once directly for `gth chat -m …` / `gth code -m …`, outside the interactive loop's
    // try/catch, so a run-ending approvals stop on that invocation reaches this outermost catch
    // with nothing between it and the terminal. It is the same untrusted text and it gets the same
    // framed renderer; only the channel differs, since this one writes to stderr.
    if (err instanceof ApprovalStopError) {
      error(`Error in ${sessionConfig.mode} command:`);
      for (const row of approvalStopRows(err.parts, { columns: output.columns })) error(row);
    } else {
      error(`Error in ${sessionConfig.mode} command: ${err}`);
    }
    exit(1);
  } finally {
    // GS2-20: the backstop, not the usual door. `endSession` closes the connection as soon as the
    // session ends, which is what releases the file promptly; this is here so that a future exit
    // path added to the loop cannot silently stop closing it. Closing twice is safe — the saver's
    // close swallows, and `sessionCheckpointer.spec.ts` pins that.
    checkpointer.close();
  }
}
