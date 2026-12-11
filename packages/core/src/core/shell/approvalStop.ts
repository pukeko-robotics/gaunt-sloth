/**
 * CFG-27 — the two ways the approvals gate **ends a run** rather than answering a tool call.
 * Both are thrown from `GthAgentRunner.decideToolApproval`, both carry the command and the reason
 * a person needs to see, and both are re-thrown UNCHANGED by `processMessages` (which otherwise
 * wraps failures as `Agent processing failed: …`) so the explanation reaches the user intact.
 *
 * They are errors rather than {@link @gaunt-sloth/core!core/types.ToolApprovalDecision | ToolApprovalDecision}s on purpose. A decision is
 * something the model observes as a `ToolMessage` and can respond to; these two are precisely the
 * cases where the spec says the model gets no move at all:
 *
 * - **{@link AttackHaltError}** (§4.2) — an `attack` outcome *halts the run*. "A halt ends the
 *   agent loop. It is not a rejection the model can respond to, and no rung except `bypass` can
 *   turn it into anything else."
 * - **{@link NonInteractiveEscalationError}** (§6.2) — where no human can answer, *every*
 *   escalation is an immediate non-zero exit carrying the command, the rating and its reason.
 *   There is no prompt, no waiting, and never a timeout into approval. Teams that need specific
 *   commands to run unattended declare them in `approvals.allow` (§3), which is consulted before
 *   the rater and therefore never escalates — for a call inside the project. A shell call whose
 *   `cwd` is outside the project never consults it ([[EXT-199]]), so both stops take a separate
 *   recovery there ([[EXT-201]], `outOfProjectParts`).
 *
 * Exit code: neither class sets one. The single-shot runtime (`runSingleShot`) already reports a
 * thrown run as `ok: false`, and each command entry point turns that into `setExitCode(1)` — so
 * "immediate non-zero exit carrying the explanation" is what a caller already gets, without a new
 * exit path that could diverge from the existing one.
 *
 * ## [[TUI-C71]] — a stop message is UNTRUSTED TEXT, and it is made safe in two places
 *
 * Every string a stop carries except this module's own sentences is written by something other
 * than the user: the command the agent proposed, the rater's outcome and reason, the
 * `approvals.escalate` entry that matched, and the whole §5 negotiation. On an `attack` verdict
 * that is the *worst* text in the system by construction — the rater judged the command's own
 * structure to evidence deception or obfuscation — so a stop is the one message most likely to
 * carry a payload crafted to forge terminal output, and the last one that may be printed raw.
 *
 * The defence [[TUI-C26]] built has two halves, and they belong at different times:
 *
 * 1. **Neutralisation is done HERE, at construction, unconditionally.** It needs no width and no
 *    screen, it is idempotent, and it is the half every consumer needs — a thrown stop reaches the
 *    Ink transcript, `--no-tui` stderr, a session log, the approvals archive (`record.error`), an
 *    eval turn record, AG-UI and a CI job's output, and only some of those are terminals. Doing it
 *    at each render site would mean every present and future consumer had to remember; doing it
 *    once here means none of them can forget. After it, `message` contains no control or
 *    format character at all: a carriage return is the five printable characters `\x0d`, and —
 *    because LF is a control character too — untrusted text cannot even open a new line, let alone
 *    reach column 0 on one.
 * 2. **The gutter and the width bound are done at RENDER, by the surface** ({@link
 *    approvalStopRows} for the plain surfaces, `<ApprovalStopMessage>` for the Ink TUI). They
 *    cannot be done here: framing is arithmetic against a terminal width, an `Error.message` has
 *    no width, and a block wrapped for an 80-column terminal is wrong for every other one. What
 *    they buy over neutralisation alone is the last case it cannot close — one very long
 *    neutralised line that the *terminal* wraps, whose continuation starts at column 0 carrying
 *    whatever the attacker chose to put at that offset. That route is measured, not theorised: on
 *    a 120-column terminal the neutralised `Command:` line of a hostile command is ~164 columns.
 *
 * **Because half of it is the surface's job, the surfaces are enumerated rather than assumed.**
 * Every place that catches an `ApprovalStopError` and prints it calls {@link approvalStopRows} (or
 * the Ink component): `runtime/singleShot.ts`, `runtime/conversation.ts`,
 * `agent/modules/interactiveSessionModule.ts` (both its per-turn catch and its outermost one, which
 * is where the `-m` path lands), `review/modules/reviewModule.ts`, `app/commands/prCommand.ts`
 * (which catches what the PR-discovery agent throws) and `app/tui/components/App.tsx`.
 * **Adding a surface that catches a stop means adding it to that list.**
 *
 * **That list is over the ERROR, and the error is not the only way a stop reaches a screen.** Some
 * consumers take `message` and hand the *string* onward, at which point no `instanceof` can
 * find it again: `runConversation` records it as a turn's `error`, and `evalRunner` folds that into
 * an eval case's `reasons`, which `batch/reporters/textReporter.ts` prints — a terminal, reached
 * without any of its code ever seeing this class. That one frames the text itself. So the honest
 * statement is not "every other consumer is a non-terminal" but: **a consumer that prints to a
 * terminal frames what it prints, whether it holds the error or only its text**, and the ones that
 * legitimately do neither are the file and protocol sinks (the approvals archive, the JUnit/JSON
 * reports, the AG-UI event) plus `reviewModule`'s `displayDebug` of the raw error, which is a debug
 * channel. All of them still inherit the neutralisation, which is what keeps the worst case a
 * wrapped line rather than a repainted screen.
 *
 * **The structured fields stay RAW; only the message is neutralised.** That is what answers the
 * obvious objection to construction-time work — that it stops the error being a faithful record of
 * what was proposed. `{@link ApprovalStopError.command}`, `reason`, `outcome`, `escalatedBy` and
 * `negotiation` are the command as the agent wrote it, byte for byte, for any consumer that needs
 * the truth rather than a screen; the message is the *presentation*, and a presentation that can
 * repaint the terminal is not one. The render path frames from those raw fields, so its gutter
 * numbers the command's real lines rather than one escaped line.
 *
 * **One parts list, two renderings** ({@link ApprovalStopPart}). The message string and the framed
 * block are both derived from {@link ApprovalStopError.parts}, so they cannot come to describe one
 * stop two ways — the same argument `renderNegotiationTranscript` makes for its own two surfaces.
 * A part is tagged with *who wrote it*, which is the only distinction any of this rests on: the
 * gate's own prose can be painted as it is because nothing can forge it, and everything else goes
 * through the shared renderer.
 *
 * @module
 */
import type { ApprovalSubject } from '#src/core/approvals/matcher.js';
import { UNRESOLVED_MCP_SERVER } from '#src/core/approvals/mcpSubjects.js';
import type { ApprovalEntryType } from '#src/config/shell-policy.js';
import { renderApprovalEntryObject } from '#src/config/schema.js';
import {
  frameUntrustedCommand,
  frameUntrustedText,
  frameWidthFor,
  narrowTerminalNotice,
  neutralizeToOneLine,
  neutralizeUntrustedText,
} from '#src/core/shell/framing.js';

/**
 * One piece of a stop message, tagged with who wrote it.
 *
 * - `own` — this module's own sentence. Nothing outside it can influence the text, so a surface
 *   may paint it as it is and let the terminal wrap it.
 * - `command` — the command the agent proposed. Framed with the site extraction, because its
 *   composition boundaries and substitutions are the decision-relevant positions in it.
 * - `value` — one untrusted single value (the rater's outcome or reason, the matched
 *   `approvals.escalate` entry). Framed as prose; there are no sites to point at.
 * - `block` — an untrusted block whose LINE STRUCTURE is a renderer's, not the model's: the §5
 *   negotiation transcript, whose rows `core/shell/negotiation` builds and whose leaves it has
 *   already collapsed to one line each. Its breaks survive into the message where a `value`'s
 *   would be escaped, because they are the thing that makes it readable at all.
 *
 * **A `block` is still neutralised line by line here, and that is deliberate defence in depth.**
 * Its one production producer (`renderNegotiationTranscript`) has already cleaned every leaf, so
 * on today's paths this arm changes nothing — but these constructors are public, and a caller
 * handing one a raw multi-line string must not be the thing that decides whether a cursor can
 * move. `approvalStop.spec.ts` builds exactly that string so the arm is falsifiable rather than
 * merely reassuring.
 *
 * **The §5.4 VOICE distinction is deliberately not carried here**, and the trade is worth stating
 * because `negotiation.ts` documents voice preservation as a rule: `renderNegotiationRows` tags
 * each row `chrome`/`agent`/`rater` so a surface can colour the rater's turns apart from the
 * agent's. A stop renders the transcript as one undifferentiated untrusted block instead. Framing
 * a mixed-trust block wholly as untrusted is the safe direction (nothing in it is promoted to the
 * gate's own voice), the row prefixes still name the speaker in text, and an `Error` carries no
 * colour to any of the non-terminal consumers anyway. Colouring by voice here would mean
 * re-deriving the tags from a string that no longer has them.
 */
export type ApprovalStopPart =
  | { kind: 'own'; text: string }
  | { kind: 'command'; label: string; text: string }
  | { kind: 'value'; label: string; text: string }
  | { kind: 'block'; text: string };

/**
 * [[EXT-115]] — **the parts that name WHAT was gated**, branched on the {@link ApprovalSubject}
 * kind the gate itself decided the call on.
 *
 * Both stops carried the label `Command` unconditionally, so a gated `write_file` in CI read as
 * `Command: write_file` and a gated MCP call read the same way — the framing [[TUI-C67]] removed
 * from the two terminal prompts, surviving on the path with nobody to ask, where the message is the
 * only thing anyone sees. It lives here rather than in either subclass because both stops make the
 * identical claim about the identical subject, and a branch written twice is a branch that comes to
 * disagree with itself.
 *
 * **The identifier stays in a `value`/`command` part and is NEVER interpolated into a sentence.**
 * This is the one line the fix must not cross, and it is why the prose form
 * `core/approvals/promptHeader` renders is deliberately not imported here: an `own` part is painted
 * as-is *precisely because nothing can forge it*, everything else goes through the shared renderer,
 * and the label sits on its own row for the reason {@link approvalStopRows} states. On the `mcpTool`
 * arm the name comes from a third-party server's own tool listing, so a sentence carrying it would
 * put attacker-supplied bytes into the gate's own voice — the forgery TUI-C26 closed.
 *
 * The arms:
 *
 * - `shell` — `Command`, on a `command` part. Unchanged, and unchanged deliberately: that part kind
 *   is what runs the site extraction, which is the framing a shell command's composition and
 *   substitution boundaries are shown through.
 * - `mcpTool` with a nameable server — `MCP tool`, plus a second `MCP server` part. Naming the
 *   server is the point rather than a side effect: which server a call reaches is the load-bearing
 *   fact the old label hid, and it is the user's own `mcpServers` key (§4.7.5).
 * - everything else — `Tool`, on a `value` part.
 *
 * **A `mcpTool` call whose server would render blank falls to the `Tool` arm**, mirroring
 * `approvalPromptHeader`'s own fallback so the two cannot describe one call two ways. The guard is
 * on the **rendered** server, not the raw one: {@link UNRESOLVED_MCP_SERVER} is the empty string,
 * but a server key of whitespace alone — which `z.string().min(1)` admits — is also empty once
 * neutralised, and it would otherwise render an `MCP server` row promising an identity that is not
 * there. `text` already carries the full registered name in that case, which still shows the
 * `mcp__` namespace.
 *
 * **A stop built with no subject keeps the shell shape**, which is the opposite of
 * `approvalPromptHeader`'s fail-to-vague and is chosen for a reason that does not apply there. That
 * function picks between three sentences, so it picks the one true of every call; this one also
 * picks the PART KIND, and falling back to `value` would silently drop the extracted-site notice
 * from a shell stop — `framing.ts` calls that the most decision-relevant thing in a command. Every
 * production throw site passes a subject (`GthAgentRunner.decideToolApprovalInner` and
 * `haltOrRunAnyway` both have the decision's own subject in hand), so this fallback is reached only
 * by a hand-built error, where showing more is better than labelling more cautiously.
 */
function subjectParts(text: string, subject: ApprovalSubject | undefined): ApprovalStopPart[] {
  if (subject === undefined || subject.kind === 'shell') {
    return [{ kind: 'command', label: 'Command', text }];
  }
  if (subject.kind === 'mcpTool' && neutralizeToOneLine(subject.server) !== UNRESOLVED_MCP_SERVER) {
    return [
      { kind: 'value', label: 'MCP tool', text },
      { kind: 'value', label: 'MCP server', text: subject.server },
    ];
  }
  return [{ kind: 'value', label: 'Tool', text }];
}

/**
 * [[EXT-115]] — **the `approvals.allow` entry the general recovery offers as an example**, one per
 * subject kind, rendered by the one renderer that spells an entry ({@link
 * renderApprovalEntryObject}) so an example and a stored grant cannot come to disagree about the
 * grammar.
 *
 * The kinds line up one for one with {@link ApprovalEntryType}, which is why this needs no mapping:
 * a `tool` call's remedy is a `tool` entry, and a `shell` entry can never match one (`matchEntry`
 * refuses a type mismatch outright), so the shell example this used to print unconditionally was a
 * line the reader could paste and watch do nothing.
 *
 * **Only the kind is interpolated — never a name, a server or a command.** These are the gate's own
 * `own`-part sentences, the one part class a surface may paint raw, and a subject-derived
 * identifier reaching one is exactly the forgery route the part tagging exists to close. The kind is
 * a closed three-literal union, so nothing model-authored can ride in on it.
 *
 * **`*` on the `mcpTool` example, deliberately.** In production this general form is reached for an
 * `mcpTool` subject only when the server could NOT be attributed — a specific entry is derived
 * instead whenever one can be (`toolGrantEntry`) — and §4.7.5 makes `*` the reserved literal that is
 * the only thing able to match such a call. Naming a plausible server there would hand the reader a
 * line that cannot match the call they were just refused.
 */
const GENERAL_ALLOW_EXAMPLE: Readonly<Record<ApprovalEntryType, string>> = Object.freeze({
  shell: renderApprovalEntryObject({ type: 'shell', matcher: 'exact', pattern: 'npm test' }),
  tool: renderApprovalEntryObject({ type: 'tool', matcher: 'exact', pattern: 'gth_web_fetch' }),
  mcpTool: renderApprovalEntryObject({
    type: 'mcpTool',
    server: '*',
    matcher: 'exact',
    pattern: 'search_issues',
  }),
});

/**
 * The parts as the one string an `Error.message` has to be, with every untrusted part neutralised.
 *
 * A `block` is neutralised **line by line**, so the renderer-owned breaks that carry its meaning
 * survive while its content still cannot introduce one. Everything else is neutralised whole,
 * which — LF being a control character — is what collapses an untrusted value onto the single line
 * its label put it on.
 */
function composeMessage(parts: readonly ApprovalStopPart[]): string {
  return parts.map(messageLineFor).join('\n');
}

function messageLineFor(part: ApprovalStopPart): string {
  switch (part.kind) {
    case 'own':
      return part.text;
    case 'block':
      return part.text.split('\n').map(neutralizeUntrustedText).join('\n');
    default:
      return `  ${part.label}: ${neutralizeUntrustedText(part.text)}`;
  }
}

/**
 * The stop as terminal rows, for a surface that paints lines rather than components.
 *
 * Every row is painted **verbatim, one row per line, and never re-wrapped** — that is the
 * condition `core/shell/framing` states its column-0 guarantee over, and a caller that joins these
 * and hands them to something that wraps has undone the whole point.
 *
 * `columns` is what the surface reports (`stdout.columns`), not a frame width: it is resolved
 * through {@link frameWidthFor} here so the plain surfaces, the Ink TUI and the approval dialog
 * cannot come to disagree about how much of a command a human was shown. When it is below core's
 * floor the frame is wider than the terminal and the guarantee lapses — {@link narrowTerminalNotice}
 * leads the block in that case, so it lapses out loud.
 */
export function approvalStopRows(
  parts: readonly ApprovalStopPart[],
  options?: { columns?: number }
): string[] {
  const width = frameWidthFor(options?.columns);
  const rows: string[] = [];
  const tooNarrow = narrowTerminalNotice(options?.columns);
  if (tooNarrow) rows.push(tooNarrow);
  for (const part of parts) {
    if (part.kind === 'own') {
      rows.push(part.text);
      continue;
    }
    // The label is the gate's OWN word for what follows, and it stays on the gate's own row rather
    // than being prefixed to the first framed row — a label sharing a row with untrusted text is a
    // row a reader cannot tell apart from one the model wrote all of.
    if (part.kind !== 'block') rows.push(`  ${part.label}:`);
    const framed =
      part.kind === 'command'
        ? frameUntrustedCommand(part.text, { width })
        : frameUntrustedText(part.text, { width });
    rows.push(...framed.notices, ...framed.lines);
  }
  return rows;
}

/**
 * Base class for the two run-ending approvals outcomes, so a caller that wants to present them as
 * an ending rather than a crash can catch both with one `instanceof`.
 *
 * A surface that can frame should render {@link parts} (see {@link approvalStopRows}); one that
 * cannot shows {@link message}, which is already neutralised and is already the whole explanation.
 */
export abstract class ApprovalStopError extends Error {
  /**
   * What ended the run, exactly as the agent proposed it: the command for a shell subject, and the
   * registered tool name for a gated tool or MCP call. The field name predates the gate widening
   * past the shell; `subjectParts` is what decides the word the MESSAGE calls it.
   */
  readonly command: string;

  /** The message's pieces, tagged with who wrote each — see {@link ApprovalStopPart}. */
  readonly parts: readonly ApprovalStopPart[];

  protected constructor(parts: readonly ApprovalStopPart[], command: string) {
    super(composeMessage(parts));
    this.command = command;
    this.parts = parts;
    // Restore the prototype chain across the ES5 `extends Error` downlevel, so `instanceof` works.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
  }
}

/**
 * The **blunter** of the two recoveries a stop may name, and it is named second wherever both
 * appear.
 *
 * §4.2 makes `approvals.allow` the supported way to run a specific command unattended: it is
 * consulted before the rater and therefore before §4.6's deterministic preflight, so a command
 * declared there never reaches a halt or an escalation at all. `bypass` also works and is far
 * blunter — it turns off the rater, the prompts and the halt together, for every command, for the
 * whole run. The ordering is the message: the answer first, the last resort after it, with what it
 * costs stated rather than implied.
 *
 * One sentence, shared, so the two stops that offer it cannot come to describe it differently.
 *
 * "Never reaches a halt at all" holds only inside the project: for a shell call whose `cwd` is
 * outside it, `approvals.allow` is not consulted, and `bypass` is the only recovery that lifts the
 * stop outright ([[EXT-201]]).
 */
const BYPASS_LAST_RESORT =
  `Dropping to approvals "bypass" also works, but it turns off the rater, ` +
  `the prompts and the halt for every command in the run.`;

/**
 * GS2-125 — the recovery for a call a remote agent asked this session to answer. It names neither
 * this session's `approvals.allow`, which is never consulted for a remote call, nor `bypass`.
 */
const REMOTE_AGENT_REMEDY =
  `The call would run on the remote agent's machine, so this session's approvals.allow does not ` +
  `answer it. To let such calls run unattended, allow them in the remote agent's own approvals ` +
  `configuration.`;

/**
 * [[EXT-199]]/[[EXT-201]] — **where a shell call was going to run, when that is outside the
 * project.** Both paths are realpath-resolved by `core/shell/cwd`: `cwd` is the directory the
 * command would have run in, `projectDir` is the session's startup work directory
 * (`getStartupWorkDir()`: `INIT_CWD`, else the process cwd, captured once), which is what "the
 * project" means for this rule. It is NOT the config project directory found by up-tree discovery,
 * so a session launched from a subdirectory has that subdirectory as its project.
 *
 * Passed together, as one object, because neither is meaningful without the other and a stop that
 * named only one would leave the reader unable to see why the gate called it outside.
 */
export interface OutOfProjectCwd {
  /** The resolved directory the command would have run in. */
  readonly cwd: string;
  /** The resolved startup work directory — the project root for this rule. */
  readonly projectDir: string;
}

/**
 * [[EXT-201]] — **the shared seam for a stop forced, or left unanswerable, by an out-of-project
 * `cwd`.** Both run-ending stops call this, so they cannot come to describe the one rule two ways
 * (the divergence [[EXT-115]] removed for subject labels).
 *
 * ## Why the stop needs its own branch
 *
 * [[EXT-199]] made an out-of-project shell call ALWAYS reach a person (`GthAgentRunner`:
 * `allowlistApplies` is false for it, and the rater's action is rewritten to `escalate` unless it is
 * a halt). With nobody to ask, the stop used to say only what it says for any escalation: a `safe`
 * rating with no reason for the stop, and an `approvals.allow` entry for the command — an entry the
 * gate never consults for that call. Measured with a real Gemini rater: adding the suggested entry
 * verbatim stopped the rerun identically. A remedy that cannot work is worse than none, so on this
 * branch **no `approvals.allow` entry is offered, specific or general.**
 *
 * ## What it says, and why in these words
 *
 * - An `own` sentence names the cause in the gate's voice: the working directory is outside the
 *   project, so a person must confirm the call whatever its rating, and `approvals.allow` is not
 *   consulted for it. **The rating row stays** on the escalation: `safe` beside this sentence is
 *   exactly what tells the reader the directory, not the command, is the reason.
 * - The two paths are `value` parts labelled `Working directory` and `Project directory`, **never
 *   interpolated into the sentence.** A path can carry model-authored bytes (the agent chose the
 *   `cwd`; a symlink target or a directory name can be anything), and an `own` part is painted raw —
 *   [[EXT-115]]'s ruled constraint. No sentence says in words what the project is: the
 *   `Project directory` row carries the true value (`getStartupWorkDir()`, which is `INIT_CWD` when
 *   that is set, not necessarily the shell directory the user launched from), and no remedy here
 *   depends on the reader knowing more than that value.
 * - **The remedy is "confirm or bypass", and nothing else** (Andrew, 2026-09-27). The stop offers
 *   running the command in a session where a person can confirm it, then {@link BYPASS_LAST_RESORT}
 *   (the runner returns before any of this for a shell call at `bypass`, and ignores an escalate
 *   entry there, so it does lift the stop). It does NOT suggest starting the session from a
 *   directory that contains the working directory. That would make the call in-project, but project
 *   config is discovered by walking **up** from the launch directory (`config/loader.ts`
 *   `walkConfigSearchDirs`, which stops at a `.git` directory, home or the root), so a session
 *   launched from the project's parent never finds the project's config, and its `approvals.allow`
 *   goes with it. A remedy that silently drops the rules it promises to restore is the same class of
 *   false remedy this branch exists to remove.
 *
 * ## When an `approvals.escalate` entry ALSO matched
 *
 * Both obstacles ask a person, so the remedy is the same confirm-or-bypass. The combined message
 * keeps the `Matched approvals.escalate` row, says that entry asks a person too, and names the same
 * remedy. It promises nothing about running unattended: removing the entry still leaves the
 * out-of-project escalation. The escalate branch's own sentence ("Remove the escalate entry…") is
 * not reused, because here it would promise that removing the entry is enough.
 *
 * ## `AttackHaltError` — reachable, traced
 *
 * An out-of-project call CAN end in a halt, so it takes the same branch here:
 * - the allow-tripwire halt in `GthAgentRunner.decideToolApprovalInner` is unreachable for it, since
 *   that path needs `allowlistApplies`, which is false outside the project;
 * - the rater's own halt is reachable at `assisted` and `auto`: `mapVerdictToAction` (`rater.ts`)
 *   returns `halt` for an `attack` outcome at either rated rung, with no rung condition, and the
 *   out-of-project rewrite to
 *   `escalate` applies only when `action !== 'halt'`, so an `attack` rating still reaches
 *   `haltOrRunAnyway`, and with no banner wired that throws {@link AttackHaltError}.
 * Its in-project recovery ("declare it in approvals.allow … it never reaches a halt") is false for
 * such a call, because the rater runs whatever the allow list says. The out-of-project halt names
 * the directories and offers the two ways past it:
 * - **an interactive session**, whose attack banner (`GthAgentRunner.haltOrRunAnyway`) lets a person
 *   type `run anyway` for this one command. The banner is offered with no project check, so it
 *   covers an out-of-project call. This is deliberately narrower than the escalation's "a session
 *   where a person can confirm it": the ACP surface confirms escalations but never wires the
 *   banner, so an attack there halts with nobody asked;
 * - {@link BYPASS_LAST_RESORT}, as on every stop.
 * Moving the session is not offered, for the config-discovery reason above.
 *
 * ## Signature
 *
 * The constructors are public and positional; this is one trailing optional argument rather than a
 * move to an options object. Every existing caller and spec keeps compiling and keeps its exact
 * message, and an options-object migration would churn the six spec files that construct these
 * errors for no behavioural gain. Revisit if another field is ever added.
 */
function outOfProjectParts(where: OutOfProjectCwd, sentence: string): ApprovalStopPart[] {
  return [
    { kind: 'own', text: sentence },
    { kind: 'value', label: 'Working directory', text: where.cwd },
    { kind: 'value', label: 'Project directory', text: where.projectDir },
  ];
}

/** [[EXT-201]] — the escalation's statement of the cause; see `outOfProjectParts`. */
const OUT_OF_PROJECT_ESCALATION =
  `The command's working directory is outside the project, so a person must confirm it whatever ` +
  `its rating, and approvals.allow is not consulted for it.`;

/** [[EXT-201]] — the escalation's remedy: confirm, then `bypass`; see `outOfProjectParts`. */
const OUT_OF_PROJECT_REMEDY = `Run it in a session where a person can confirm it.`;

/** [[EXT-201]] — the escalation's remedy when an escalate entry ALSO matched. */
const OUT_OF_PROJECT_AND_ESCALATE_REMEDY =
  `An escalate entry also matched, and it asks a person too. Run it in a session where a ` +
  `person can confirm it.`;

/** [[EXT-201]] — the halt's statement of the cause; see `outOfProjectParts`. */
const OUT_OF_PROJECT_HALT =
  `The command's working directory is outside the project, where approvals.allow is not ` +
  `consulted, so no allow entry can prevent this halt.`;

/** The halt's opener, shared by the in-project and out-of-project recoveries. */
const ATTACK_HALT_OPENER = `This is not negotiable. If this command is legitimate and you need it to run, `;

/**
 * §4.2 — an `attack` outcome: the command's own **structure** evidenced compromise (§4.1.1 —
 * credential targeting, privilege escalation, persistence, deception, obfuscation). Ends the agent
 * loop; the model is told nothing and offered nothing.
 *
 * **This is what reaches a surface that cannot ask.** An interactive surface is offered [[TUI-C68]]
 * §6.1's red banner first — `GthAgentRunner.setAttackHaltCallback`, where typing `run anyway` runs
 * this one command and everything else stops the run — and this error is thrown when no banner is
 * wired, or when the banner is answered with anything but that phrase. A non-interactive session
 * wires nothing and so gets this message directly (§6.2).
 *
 * The recovery this message names is deliberately the **allow-list**, not `bypass`. §4.2 makes
 * `approvals.allow` the supported way to run such a command unattended (it is consulted before the
 * rater, so it never reaches a halt at all); `bypass` also works and is far blunter — it turns off
 * the rater, the escalation and the halt together, for every command, for the whole run. It is a
 * last resort, not the answer, and the wording says so in that order.
 *
 * [[EXT-201]] — for a call whose `cwd` was outside the project the allow-list does not apply, so
 * that recovery is replaced by the interactive session's banner, then `bypass`; see
 * `outOfProjectParts` for the trace showing this halt is reachable there, and why moving the
 * session is not offered.
 */
export class AttackHaltError extends ApprovalStopError {
  /** The rater's explanation of what the command's structure showed. */
  readonly reason: string;

  /**
   * [[EXT-201]] — the out-of-project directories, when the halted call's `cwd` was outside the
   * project. Its presence swaps the recovery; see `outOfProjectParts`.
   */
  readonly outOfProject: OutOfProjectCwd | undefined;

  constructor(
    command: string,
    reason: string,
    subject?: ApprovalSubject,
    outOfProject?: OutOfProjectCwd
  ) {
    super(
      [
        {
          kind: 'own',
          text: 'Run halted: the auto-rater rated this command as an attack, which ends the run.',
        },
        ...subjectParts(command, subject),
        { kind: 'value', label: 'Reason', text: reason },
        ...(outOfProject
          ? [
              ...outOfProjectParts(outOfProject, OUT_OF_PROJECT_HALT),
              {
                kind: 'own' as const,
                text:
                  `${ATTACK_HALT_OPENER}run it in an interactive session, where the attack ` +
                  `banner lets a person run this one command anyway. ${BYPASS_LAST_RESORT}`,
              },
            ]
          : [
              {
                kind: 'own' as const,
                text:
                  `${ATTACK_HALT_OPENER}declare ` +
                  `it in approvals.allow — that list is consulted before the auto-rater, so it never ` +
                  `reaches a halt. ${BYPASS_LAST_RESORT}`,
              },
            ]),
      ],
      command
    );
    this.reason = reason;
    this.outOfProject = outOfProject;
  }
}

/**
 * §6.2 — an escalation with nobody to ask (CI, one-shot runs, servers). Fails the build loudly,
 * with everything a person needs in order to see why.
 */
export class NonInteractiveEscalationError extends ApprovalStopError {
  /** The rater's outcome, when a rating existed (the unrated rungs have none). */
  readonly outcome: string | undefined;
  /** The rater's explanation, when a rating existed. */
  readonly reason: string | undefined;
  /**
   * EXT-71 §3.2 — the declared `approvals.escalate` entry that sent this call to a human, when one
   * did. It changes the recovery the message names: pointing someone at `approvals.allow` when they
   * themselves wrote an escalate entry sends them to a list that cannot win, since a match on
   * `escalate` outranks a match on `allow`.
   */
  readonly escalatedBy: string | undefined;

  /**
   * [[EXT-29]] §6 — the §5 negotiation that preceded this escalation, rendered, when there was one.
   *
   * §6.2's message is the ONLY thing a person sees on this path — there is no prompt to attach a
   * transcript to — so an unattended run that ended after three rejections would otherwise report
   * the last command and give no hint that the agent had already been told twice what to fix.
   */
  readonly negotiation: string | undefined;

  /**
   * [[EXT-106]] §4 — **the `approvals.allow` entry that would let THIS command run**, rendered in the
   * object form a user writes in a config file, or `undefined` when none can soundly be derived.
   *
   * A refusal that stands has to say what would lift it, and a generic example leaves the reader to
   * translate it — for a command the deterministic preflight floors, that translation is the entire
   * remedy. `approvals.allow` is consulted before the rater and therefore before §4.6's preflight,
   * so it is the one thing that lifts a floor the agent cannot argue past.
   *
   * **Derived by the caller, never here.** The caller holds what an entry has to be derived from —
   * the normalized command for a shell subject (`shellApprovalEntryFor`), the tool's identity and
   * host for a tool or MCP one (`toolGrantEntry`) — and it is the same derivation the escalation
   * menu's *always approve* stores, so a message and a menu cannot promise different things about
   * one call. `undefined` falls back to the general form, which is the right answer whenever a
   * specific one would be wrong — an entry that is subtly too broad, or simply inert, is worse than
   * none. That is what a call whose MCP server could not be attributed gets: `toolGrantEntry`
   * returns `null` for it, because `server` cannot hold the unresolved sentinel.
   *
   * **It is untrusted text.** It embeds the command the model proposed, so it is carried as a
   * labelled `value` part and neutralised with every other untrusted string; putting it in an `own`
   * part would route model-authored bytes into the one part class a surface may paint raw.
   */
  readonly allowEntry: string | undefined;

  /**
   * [[EXT-201]] — the out-of-project directories, when the call's `cwd` was outside the project.
   * Its presence is what forced the escalation (or is one of two things that did, alongside
   * {@link escalatedBy}), and it withholds {@link allowEntry} from the message, since
   * `approvals.allow` is never consulted for such a call. See `outOfProjectParts`.
   */
  readonly outOfProject: OutOfProjectCwd | undefined;

  /**
   * GS2-125 — the `a2aAgents` id of the remote agent that asked for this call, when the call was
   * lifted from a served gth rather than made here. Its presence withholds {@link allowEntry}:
   * this session's `approvals.allow` is never consulted for another machine's tool, so an entry
   * would be one the reader could paste and watch change nothing.
   */
  readonly remoteAgent: string | undefined;

  constructor(
    command: string,
    outcome?: string,
    reason?: string,
    escalatedBy?: string,
    negotiation?: string,
    allowEntry?: string,
    subject?: ApprovalSubject,
    outOfProject?: OutOfProjectCwd,
    remoteAgent?: string
  ) {
    const parts: ApprovalStopPart[] = [
      // [[EXT-115]] — the lead sentence takes NO branch: it is already kind-neutral and true of a
      // shell command, a tool call and an MCP call alike. Only the subject's own label moves.
      { kind: 'own', text: 'Approval required, but this session has no one to ask.' },
      ...subjectParts(command, subject),
    ];
    if (remoteAgent !== undefined) {
      parts.push({ kind: 'value', label: 'Requested by the remote agent', text: remoteAgent });
    }
    if (outcome) parts.push({ kind: 'value', label: 'Rating', text: outcome });
    if (reason) parts.push({ kind: 'value', label: 'Reason', text: reason });
    if (negotiation) parts.push({ kind: 'block', text: negotiation });
    if (remoteAgent !== undefined) {
      parts.push({ kind: 'own', text: REMOTE_AGENT_REMEDY });
    } else if (outOfProject) {
      // [[EXT-201]] — checked FIRST, so neither the allow-entry branch nor the general example can
      // be reached for a call the allow list is never consulted for. The combination with an
      // escalate entry is decided here too; see `outOfProjectParts` for why both are named.
      parts.push(...outOfProjectParts(outOfProject, OUT_OF_PROJECT_ESCALATION));
      if (escalatedBy) {
        parts.push({ kind: 'value', label: 'Matched approvals.escalate', text: escalatedBy });
        parts.push({ kind: 'own', text: OUT_OF_PROJECT_AND_ESCALATE_REMEDY });
      } else {
        parts.push({ kind: 'own', text: OUT_OF_PROJECT_REMEDY });
      }
      parts.push({ kind: 'own', text: BYPASS_LAST_RESORT });
    } else if (escalatedBy) {
      parts.push({ kind: 'value', label: 'Matched approvals.escalate', text: escalatedBy });
      parts.push({
        kind: 'own',
        text:
          `An escalate entry always asks a human, whatever the rung would have done, so no ` +
          `entry in approvals.allow can answer it. Remove the escalate entry if this command ` +
          `should run unattended.`,
      });
    } else if (allowEntry) {
      // [[EXT-106]] §4 — the same recovery `AttackHaltError` names, in the same order (the
      // allow-list, then `bypass` as the blunter last resort), with the entry filled in for the
      // command in hand. "Before the auto-rater" is stated as reaching further than the rater
      // because that is the fact a floored command's reader needs: §4.6's preflight runs inside the
      // rating decision, so an allow match is ahead of the floor as well as ahead of the model.
      parts.push({
        kind: 'own',
        text:
          `Declare the commands this run is allowed to execute in approvals.allow — that list is ` +
          `consulted before the auto-rater, ahead of its deterministic preflights, and never ` +
          `escalates. For this command, add:`,
      });
      parts.push({ kind: 'value', label: 'approvals.allow entry', text: allowEntry });
      parts.push({ kind: 'own', text: BYPASS_LAST_RESORT });
    } else {
      // [[EXT-115]] — the example is of the SUBJECT'S OWN KIND. `matchEntry` refuses a type
      // mismatch outright, so the `shell` example this used to print unconditionally was, for a
      // gated tool or MCP call, a line the reader could paste and watch match nothing.
      parts.push({
        kind: 'own',
        text:
          `Declare the commands this run is allowed to execute in approvals.allow — write each ` +
          `one as an explicit entry, for example ${GENERAL_ALLOW_EXAMPLE[subject?.kind ?? 'shell']}` +
          `. That list is consulted before the auto-rater and never escalates.`,
      });
    }
    super(parts, command);
    this.outcome = outcome;
    this.reason = reason;
    this.escalatedBy = escalatedBy;
    this.negotiation = negotiation;
    // [[EXT-201]] — withheld from the FIELD as well as the message: out of project it is not an
    // entry that "would let this command run", which is what the field promises its readers.
    this.allowEntry = outOfProject || remoteAgent !== undefined ? undefined : allowEntry;
    this.outOfProject = outOfProject;
    this.remoteAgent = remoteAgent;
  }
}
