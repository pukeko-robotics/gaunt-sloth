/**
 * TUI-C30 — the surface-agnostic tool-display registry: how a tool CALL is summarised
 * (`name(arg=val, …)`) and how its OUTPUT is previewed (up to {@link TOOL_OUTPUT_PREVIEW_LINES}
 * greyed lines, diff-coloured for `write_file`/`edit_file`), shared by BOTH render surfaces:
 *
 *  - the Ink TUI's `ToolCallPanel` (`packages/app/src/tui/components/LiveTurn.tsx`), and
 *  - the plain/readline (`--no-tui`, piped, single-shot) surface
 *    (`core/plainToolIndication.ts`).
 *
 * Everything here is PURE STRINGS plus a style tag per line ({@link ToolDisplayLine}), so the
 * module knows nothing about Ink or ANSI: the TUI maps styles to `<Text>` props and the plain
 * surface maps them to raw ANSI via {@link renderToolLineAnsi}. The shape mirrors vue-ui's
 * PLAT-17 `toolDisplay.ts` (name → glyph + which args to summarise + optional result formatter,
 * with a generic fallback — cf. openclaw's `TOOL_DISPLAY_CONFIG` and opencode's
 * `collapseToolOutput`) so the surfaces stay analogous without sharing code.
 *
 * Design rules (from the node spec):
 *  - **One canonical output cap: {@link TOOL_OUTPUT_PREVIEW_LINES} lines** (and a per-line column
 *    cap), applied by {@link capToolDisplayLines} with a `… (+N more lines)` overflow marker.
 *    This is a RENDER-time cap only — the model-facing `OutputBuffer`/EXT-9 head-tail caps are a
 *    separate layer beneath it and are never touched here.
 *  - **Secret redaction reuses the GS2-47 `redactSecrets` lineage** (literal env/config secrets +
 *    provider key patterns) — no new redactor. Applied to the params summary and every
 *    preview/body line, fail-safe (redact MORE on any error, never leak).
 *  - **Untrusted text is NEUTRALISED before it can reach a terminal** ([[TUI-C102]]). A tool
 *    result is a file's bytes, a fetched page, an MCP server's response or a command's stdout,
 *    and a string is not inert on a terminal: SGR colour plus cursor positioning lets it paint
 *    something shaped like gsloth's own approval prompt a few rows from the real one. Every
 *    rendered line AND the params summary go through {@link neutralizeUntrustedText} — the same
 *    neutraliser `core/shell/framing` gives the approval dialog and the attack banner, reused
 *    rather than reimplemented so the two paths cannot come to disagree about what is inert.
 *  - **`write_file`/`edit_file` render the change as a diff derived from the tool's ARGS**
 *    (added = `added` style/green, removed = `removed` style/red); monochrome keeps the `+`/`-`
 *    prefixes so the diff still reads without colour (DL-7 graceful degradation).
 *
 * @module
 */
import { GH_READ_FILE_TOOL_NAME, getToolPreviewLines } from '#src/config/shell-policy.js';
import type { GthConfig } from '#src/config/types.js';
import { neutralizeToOneLine, neutralizeUntrustedText } from '#src/core/shell/framing.js';
import type { GthCommand } from '#src/core/types.js';
import { displayWidth, sliceEndToWidth, sliceToWidth } from '#src/utils/displayWidth.js';
import { alignTailToSeparator, isPathArgument } from '#src/utils/pathArguments.js';
import { collectSecretValues, redactText } from '#src/utils/redactSecrets.js';
import { env } from '#src/utils/systemUtils.js';

/** The single canonical output-preview cap (lines). No other preview length exists anywhere. */
export const TOOL_OUTPUT_PREVIEW_LINES = 10;

/**
 * [[TUI-C108]] — the fewest preview lines a FAILED call is rendered with, whatever depth the user
 * configured. See {@link buildToolPreviewLines} for why a failure is the one case the configured
 * depth does not get the last word on.
 */
export const TOOL_ERROR_PREVIEW_FLOOR_LINES = 3;

/**
 * Per-line cap for preview lines, in terminal COLUMNS (a one-line minified bundle must not flood a
 * row). Every cap in this module is a column budget, never a character count: a character count is
 * not a width — see `#src/utils/displayWidth.js`.
 */
export const TOOL_PREVIEW_LINE_MAX_COLUMNS = 200;

/** Per-value cap inside a params summary, in terminal COLUMNS. */
export const TOOL_PARAM_VALUE_MAX_COLUMNS = 48;

/** Whole params-summary cap (everything inside the parentheses), in terminal COLUMNS. */
export const TOOL_SUMMARY_MAX_COLUMNS = 120;

/** The overflow/truncation marker used everywhere in this module. */
export const ELLIPSIS = '…';

/**
 * Columns {@link ELLIPSIS} itself occupies, which every truncator has to reserve out of its budget
 * before slicing. Derived rather than written as `1` so it stays true of whatever marker is used.
 */
export const ELLIPSIS_WIDTH = displayWidth(ELLIPSIS);

/**
 * Style tag for one rendered line. The two surfaces map these to their own colour systems
 * (Ink `<Text>` props / raw ANSI): `dim` = greyed preview text, `added`/`removed` = diff
 * green/red. DL-8 colour semantics; monochrome surfaces render the raw text unchanged.
 */
export type ToolDisplayStyle = 'dim' | 'added' | 'removed';

/** One line of a tool call's rendered body/preview. */
export interface ToolDisplayLine {
  text: string;
  style: ToolDisplayStyle;
}

/**
 * Everything a formatter may look at for one tool call. Both surfaces build this from their
 * own state (the TUI from `ToolCallViewModel`, the plain surface from the message stream).
 */
export interface ToolCallDisplayInput {
  /** The gth tool name (`read_file`, `run_shell_command`, a custom tool's name). */
  name: string;
  /** The raw streamed args JSON (possibly partial mid-stream, possibly invalid). */
  argsText?: string;
  /** The final model-facing tool result, when it has arrived. */
  result?: string;
  /** Live streamed child output (TUI only — the `tool_output` channel's accumulation). */
  output?: string;
  /** The real `ToolMessage.status === 'error'` signal (TUI-C7) — never sniffed from text. */
  isError?: boolean;
  /**
   * [[TUI-C69]] §5.4 — the gate refused this call BACK TO THE AGENT as a negotiation round, so the
   * status row reads as a clarification request rather than as a failure. See
   * {@link toolStatusDisplay}. Display-only, and additive to {@link isError}.
   */
  raterClarification?: boolean;
  /**
   * True when the live child output ALREADY streamed raw to the user's terminal (the plain
   * surface's default sink). Formatters then suppress the duplicated output body and render
   * only the closing status — the TUI-C17 "output AND result repeat each other" dedupe.
   */
  liveOutputAlreadyShown?: boolean;
}

/**
 * [[TUI-C69]] §5.4 — **what a finished tool call's status row says, glyph, word and tone**, for
 * both surfaces at once.
 *
 * `tone` rather than a colour name, because the two surfaces paint through different systems (Ink
 * `<Text color>` and raw ANSI) and only one of them has a `magenta`. What is shared is the
 * DISTINCTION, which is the thing a divergence would break.
 */
export type ToolStatusTone = 'success' | 'warn' | 'error';

/** Glyph + word + tone for one finished call. */
export interface ToolStatusDisplay {
  glyph: string;
  label: string;
  tone: ToolStatusTone;
}

/**
 * [[TUI-C69]] §5.4 — **an intermediate rating rejection is a clarification request, never a
 * failure**, and this is the one place that decides so for every surface.
 *
 * A `destructive` rating at `auto` does not end anything: it goes back to the agent naming what
 * would make the command acceptable (§5.2), and on the happy path the very next round succeeds.
 * Drawn in the same red `✗ … [error]` vocabulary a genuinely failed tool gets, it teaches the user
 * that a working safety mechanism is a malfunction — which is the fastest way to make someone want
 * it switched off. It is measured, not hypothetical: a live `auto` run rendered a round-1 rejection
 * as `▾ ✗ 🔧 run_shell_command(command=git clone …)  [error]`.
 *
 * **The glyph and the word carry the distinction, not the colour.** A monochrome terminal — and a
 * user who cannot tell red from orange — must still be able to tell a refused round from a broken
 * command, so `⚠` and the words differ before any tone is applied.
 *
 * **`raterClarification` outranks `isError`, and both are facts.** The call did not run, so
 * LangChain's error status is correct and every reader that grades on it is right to; what this
 * answers is the different question of how to TONE the row. Neither is ever sniffed from the
 * result text — legitimate output may begin with "Error handling…".
 */
export function toolStatusDisplay(
  input: Pick<ToolCallDisplayInput, 'isError' | 'raterClarification'>
): ToolStatusDisplay {
  if (input.raterClarification) {
    // **The words name the actor as well as the event.** "clarification requested" alone leaves
    // the reader to guess who asked, and the one thing they must not conclude is that the command
    // was wrong: the auto-rater asked the agent to narrow it, and the argument is still running.
    return { glyph: '⚠', label: 'auto-rater: clarification requested', tone: 'warn' };
  }
  if (input.isError) return { glyph: '✗', label: 'error', tone: 'error' };
  return { glyph: '✓', label: 'done', tone: 'success' };
}

/** One registry entry: glyph + which args the summary shows + an optional body formatter. */
interface ToolDisplayEntry {
  /** Leading glyph for the call line (falls back to {@link FALLBACK_GLYPH}). */
  glyph?: string;
  /**
   * TUI-C32 residual c — this tool genuinely emits the shell result shape (`<COMMAND_OUTPUT>…`),
   * so its child output streams live and the shell body formatter + live-output dedupe apply. A
   * REGISTERED tool that is NOT flagged is never shell-shaped even if its result happens to
   * contain the marker string (e.g. `read_file` reading a file that quotes `<COMMAND_OUTPUT>`).
   * Unregistered/custom tool names fall back to shape-detection (they own user-defined names and
   * DO share the shape — cf. `GthCustomToolkit`/`GthDevToolkit`).
   */
  shellShaped?: boolean;
  /**
   * Arg keys to include in the params summary, in order. `undefined` → all args in their
   * streamed order; `[]` → none (renders `name()`).
   */
  summariseArgs?: string[];
  /**
   * Optional per-tool body formatter. Returns the FULL (uncapped) body lines, or `null` to
   * fall through to the generic output+result rendering (e.g. when args are unparsable).
   */
  formatBody?: (
    input: ToolCallDisplayInput,
    args: Record<string, unknown> | null
  ) => ToolDisplayLine[] | null;
}

const FALLBACK_GLYPH = '⚙';
const FILE_GLYPH = '📁';
const SHELL_GLYPH = '🔧';

/* ------------------------------------------------------------------------- *
 * Small shared helpers                                                       *
 * ------------------------------------------------------------------------- */

/**
 * Tolerant parse of a (possibly partial) streamed args JSON. Mirrors the view-model's
 * defensive posture: a half-streamed or malformed buffer never throws — it returns `null`.
 */
export function parseToolArgsSafe(argsText: string | undefined): Record<string, unknown> | null {
  if (!argsText || !argsText.trim()) return null;
  try {
    const parsed = JSON.parse(argsText) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The live gth config, registered once per run so `getDefaultSecrets` can harvest INLINE
 * config secrets (a pasted `apiKey`/`token` value) via the GS2-47 config walk — not only the
 * env-derived literals. `GthAgentRunner.init` sets this next to the crash-context hand-off, so
 * both render surfaces (the plain observer and the Ink TUI) see it. `undefined` (no config yet)
 * degrades to env-only collection + the provider patterns, exactly as before.
 */
let displayConfig: unknown = undefined;

/**
 * TUI-C105 — the run's command, registered beside the config so the per-tool preview depth honours
 * `commands.<command>.builtInTools` exactly as every other `builtInTools` knob does. `undefined`
 * (no command, or a caller that does not know one) reads the ROOT registry only.
 */
let displayCommand: GthCommand | undefined = undefined;

/**
 * Register the live config for inline-secret collection (TUI-C32 residual a) and, since TUI-C105,
 * for the configurable preview depth ({@link buildToolPreviewLines}). Resets the secret cache so
 * the next `getDefaultSecrets` recomputes with the config's inline literals folded in.
 * Idempotent; a later call with a fresh config supersedes the previous one.
 */
export function setToolDisplayConfig(config: unknown, command?: GthCommand): void {
  displayConfig = config;
  displayCommand = command;
  cachedSecrets = null;
}

/**
 * Lazily-computed default secret literals for redaction (GS2-47 technique 1), harvested from the
 * process env AND the registered config (inline `apiKey`/`token` values) the same way
 * `/debug-dump` does. Cached because `collectSecretValues` walks the whole env + config; the set
 * cannot change mid-process in any way this render path must react to (a new config resets it via
 * {@link setToolDisplayConfig}). `redactText` additionally always applies the provider-key
 * patterns (technique 2).
 */
let cachedSecrets: string[] | null = null;
function getDefaultSecrets(): string[] {
  if (cachedSecrets === null) {
    try {
      const secrets = new Set(collectSecretValues(displayConfig, env ?? {}));
      for (const config of additionalSecretConfigs) {
        for (const value of collectSecretValues(config, env ?? {})) secrets.add(value);
      }
      cachedSecrets = [...secrets];
    } catch {
      cachedSecrets = []; // patterns still apply via redactText
    }
  }
  return cachedSecrets;
}

/**
 * GS2-25 — configs besides the session's whose inline secrets must also be redacted on a tool
 * panel; see {@link addToolDisplaySecretConfig}.
 */
const additionalSecretConfigs = new Set<unknown>();

/**
 * GS2-25 — add a config's inline secrets (a pasted `apiKey` or `token`) to tool-display redaction
 * beside the session's own, and return the function that removes it again.
 *
 * {@link setToolDisplayConfig} holds one config, the session's. A subagent runs on its own
 * profile's config, which can carry a key the session's config does not, and that child's tools
 * render on the same panels. Without this its key would be shown in the clear on every surface,
 * however carefully the session's own secrets are withheld. A set rather than a replacement, so a
 * child never displaces the parent's secrets, and each registration is removed by its own handle.
 *
 * An added config is harvested exactly as the session's is: its inline literals, and the value of
 * every environment variable its `apiKeyEnvironmentVariable` fields name.
 */
export function addToolDisplaySecretConfig(config: unknown): () => void {
  additionalSecretConfigs.add(config);
  cachedSecrets = null;
  return () => {
    additionalSecretConfigs.delete(config);
    cachedSecrets = null;
  };
}

/**
 * Redact one display string with the same secret set every tool panel is rendered through.
 *
 * **Why this exists here rather than the caller harvesting its own secrets.** The redaction itself
 * is `redactText`, which is pure and lives in `utils/redactSecrets.js`; what is NOT pure is the
 * secret SET, and that set is this module's state. It is assembled by `collectSecretValues` from
 * the process env plus the config registered through {@link setToolDisplayConfig} — a seam the
 * agent runner calls, into core. A caller outside core can import `collectSecretValues` (it is
 * exported), but it has no registered config to hand it, so an outside harvest would silently drop
 * the inline-config literals (technique 1b) and produce a redaction *weaker* than the panel beside
 * it — the failure mode being visibly redacted output that is not actually the same guarantee. It
 * would also stand up a second cache to keep in step with this one.
 *
 * So the boundary is drawn at the string: a display caller sends text in and gets redacted text
 * back, and the secret values never leave this module. That also keeps the answer to "what counts
 * as a secret on a rendered surface" in one place, which is the property that made the shared
 * redactor worth having.
 *
 * Deliberately **not** wrapped in its own `try`/`catch`: `redactText` is already fail-safe
 * end-to-end (it returns the withheld marker on any internal error, never the raw text) and the
 * secret harvest degrades to `[]` with the provider patterns still applying. A second error policy
 * layered on top is how a fail-safe becomes a fail-open.
 *
 * **Redact before any other treatment**, neutralisation included — see `formatParamValue` for the
 * full reasoning. A literal secret carrying a control character stops matching the moment that
 * character is rewritten to a printable escape.
 */
export function redactForToolDisplay(text: string): string {
  return redactText(text, getDefaultSecrets());
}

/** Test seam: drop the cached secret literals + registered config so specs can vary both. */
export function resetToolDisplaySecretsCacheForTests(): void {
  cachedSecrets = null;
  displayConfig = undefined;
  // GS2-25 — added configs too, or one spec's child secrets leak into the next in the same worker.
  additionalSecretConfigs.clear();
  // TUI-C105 — the command is registered by the same call and must be dropped by the same reset,
  // or a spec that sets a per-command depth leaks it into whatever runs next in the same worker.
  displayCommand = undefined;
}

/**
 * TUI-C105 — the configured preview depth for one tool, or {@link TOOL_OUTPUT_PREVIEW_LINES} when
 * nothing is configured. Reads the config registered by {@link setToolDisplayConfig}, which is the
 * seam TUI-C32 already put here; no new plumbing.
 *
 * Wrapped fail-safe for the same reason `getDefaultSecrets` is: `displayConfig` is typed
 * `unknown` because a JS/MJS config is arbitrary user code, this runs on EVERY rendered tool call,
 * and a render path is never allowed to throw into the run. Anything unexpected falls back to the
 * canonical cap, which is what an unconfigured session renders anyway.
 */
function resolveToolPreviewLines(toolName: string): number {
  try {
    const config = displayConfig as
      Pick<GthConfig, 'commands' | 'builtInTools' | 'toolOutputPreviewLines'> | undefined;
    return getToolPreviewLines(config, toolName, displayCommand, TOOL_OUTPUT_PREVIEW_LINES);
  } catch {
    return TOOL_OUTPUT_PREVIEW_LINES;
  }
}

/**
 * Truncate to `max` terminal COLUMNS with the {@link ELLIPSIS} marker, reserving the marker's own
 * width out of the budget. Slicing goes through the shared width primitive: a code-point count
 * would read a CJK or emoji value as shorter than it renders and hand it back whole, over-running
 * the row it is drawn on.
 *
 * Whether the value fits is put to the SLICE rather than to the ruler, because the slice stops at
 * the budget: a value that over-runs is recognised from its first `max` columns, where measuring
 * it reads all of it — and the values arriving here are whole tool-output lines, which
 * {@link TOOL_PREVIEW_LINE_MAX_COLUMNS} exists precisely because they can be a megabyte long.
 */
function truncate(value: string, max: number): string {
  const fitted = sliceToWidth(value, max);
  if (fitted === value) return value;
  return sliceToWidth(value, max - ELLIPSIS_WIDTH) + ELLIPSIS;
}

/**
 * [[TUI-C111]] — {@link truncate} from the other end: keep the TAIL behind a leading
 * {@link ELLIPSIS}, aligned to a path separator where one survives. For path arguments, whose file
 * name is the part that tells two calls apart. Columns are counted from the end by the shared width
 * primitive, so a wide character or a cluster is kept whole or not at all.
 */
function truncateStart(value: string, max: number): string {
  if (sliceToWidth(value, max) === value) return value;
  return ELLIPSIS + alignTailToSeparator(sliceEndToWidth(value, max - ELLIPSIS_WIDTH));
}

/**
 * Render one arg value for the summary: strings neutralised onto one line + truncated, the rest
 * JSON-ish.
 *
 * ORDER MATTERS (fix-cycle-1 finding, extended by [[TUI-C102]]): **redaction runs BEFORE any
 * transformation.** Truncating first would bisect a literal secret longer than the value cap so it
 * no longer literal-matches — its head would render in the call summary on both surfaces (a
 * partial leak); whitespace-collapsing first could likewise alter a literal out of matching; and
 * **neutralising first breaks the same match**, since a secret whose literal carries a control
 * character stops matching the moment that character is rewritten to `\x0b`. So: redact the RAW
 * text, then neutralise onto one line, then truncate (`<redacted>` contains no whitespace, no
 * control characters and is shorter than the cap, so the later steps can never damage the marker).
 *
 * {@link neutralizeToOneLine} is the approval dialog's own helper and does the whitespace collapse
 * this used to do locally — deliberately reused, because a private collapse was exactly how this
 * path came to look tidy while an ESC walked through it: JavaScript's `\s` covers LF, CR and TAB
 * but not ESC, BEL, the C1 range or the bidi overrides.
 */
function formatParamValue(key: string, value: unknown, secrets: readonly string[]): string {
  if (isPathArgument(key)) {
    // [[TUI-C111]] — a `paths` array is cut ELEMENT by element before it is stringified: one cut
    // over the stringified array would keep the head of the first path and lose every file name.
    // The array as a whole is then bounded by the whole-summary cap rather than the per-value one,
    // which would otherwise cut the first element's file name off again.
    if (Array.isArray(value)) {
      const elements = value.map((element) =>
        typeof element === 'string' ? formatPathValue(element, secrets) : element
      );
      return neutralizeToOneLine(redactText(JSON.stringify(elements), secrets));
    }
    if (typeof value === 'string') return formatPathValue(value, secrets);
  }
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (value === undefined) {
    text = 'undefined';
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return truncate(neutralizeToOneLine(redactText(text, secrets)), TOOL_PARAM_VALUE_MAX_COLUMNS);
}

/** One path value: the same redact → neutralise → cut order as {@link formatParamValue}, cut from the start. */
function formatPathValue(path: string, secrets: readonly string[]): string {
  return truncateStart(
    neutralizeToOneLine(redactText(path, secrets)),
    TOOL_PARAM_VALUE_MAX_COLUMNS
  );
}

/**
 * Split untrusted text into the lines the body renders, dropping a single trailing newline's
 * phantom empty last element.
 *
 * `\r\n` is ONE break, because that is what a Windows-authored file means by it. A **lone** `\r`
 * is deliberately NOT a break: it is left for {@link neutralizeUntrustedText} to make visible as
 * `\x0d`, since a bare carriage return is the cursor-to-column-0 overwrite trick far more often
 * than it is a line ending, and turning it into a break would hide that it was ever there.
 *
 * That rule is `splitLogicalLines` in `core/shell/framing`, matched deliberately rather than
 * re-decided here. The approval dialog splits the command it frames exactly this way, and this
 * node exists because the tool path and the approval path had come to disagree about what is
 * inert; a splitter that differed would re-open that divergence one layer down. It weakens
 * nothing — the attack is the lone `\r`, which still reaches the neutraliser — while the pair
 * every terminal already draws as one break stops putting a visible `\x0d` on the end of every
 * line of every CRLF-authored file, which is one of the commonest things this product reads.
 */
function toLines(text: string): string[] {
  const lines = text.replace(/\r\n/gu, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Map raw text lines to styled lines. */
function styled(lines: string[], style: ToolDisplayStyle): ToolDisplayLine[] {
  return lines.map((text) => ({ text, style }));
}

/* ------------------------------------------------------------------------- *
 * Shell-shaped results (<COMMAND_OUTPUT>) — run_* / run_shell_command /      *
 * custom toolkit tools all share this body shape, so it is detected by       *
 * SHAPE, not by name (custom tool names are user-defined).                   *
 * ------------------------------------------------------------------------- */

const COMMAND_OUTPUT_RE = /<COMMAND_OUTPUT>\n?([\s\S]*?)<\/COMMAND_OUTPUT>\n?([\s\S]*)$/;

/**
 * Parse the shared shell-result shape (`Executing '…'…\n\n<COMMAND_OUTPUT>…</COMMAND_OUTPUT>\n\n
 * <status line>`). Returns the captured output body and the trailing status text, or `null`
 * when the result is not shell-shaped.
 */
export function parseCommandOutputResult(
  result: string | undefined
): { body: string; tail: string } | null {
  if (!result) return null;
  const match = COMMAND_OUTPUT_RE.exec(result);
  if (!match) return null;
  return { body: match[1] ?? '', tail: (match[2] ?? '').trim() };
}

/**
 * TUI-C32 residual c — may this tool NAME be treated as shell-shaped at all? A registered entry
 * must be explicitly {@link ToolDisplayEntry.shellShaped}; an unregistered/custom name falls back
 * to shape-detection (custom toolkit tools own user-defined names yet share the result shape). A
 * registered non-shell tool (`read_file`, `list_directory`, …) is therefore NEVER shell-parsed
 * just because its result happens to contain the `<COMMAND_OUTPUT>` marker.
 */
function nameAllowsShellShape(name: string): boolean {
  const entry = TOOL_DISPLAY_REGISTRY[name];
  return entry ? entry.shellShaped === true : true;
}

/**
 * TUI-C32 residual c — is THIS tool call genuinely a shell-shaped result (name allows it AND the
 * result actually carries the `<COMMAND_OUTPUT>` shape)? Used by the plain surface to decide
 * `liveOutputAlreadyShown` (the child streamed live via the tool-output channel's default sink),
 * so a non-shell tool whose result merely quotes the marker no longer has its body suppressed.
 */
export function isShellShapedResult(name: string, result: string | undefined): boolean {
  return nameAllowsShellShape(name) && parseCommandOutputResult(result) !== null;
}

/**
 * Body formatter for shell-shaped calls: the child's output (preferring the LIVE streamed
 * output — verbatim what the child printed — over the result's `<COMMAND_OUTPUT>` copy of it,
 * which is the TUI-C17 dedupe) followed by the closing status line. When the live output
 * already streamed raw to the terminal (plain surface), only the status tail is rendered so
 * nothing the user just watched is repeated.
 */
function formatShellBody(input: ToolCallDisplayInput): ToolDisplayLine[] | null {
  const parsed = parseCommandOutputResult(input.result);
  // Not shell-shaped: only handle the still-running live-output case (a named run_* entry with
  // no result yet). Anything with a non-shell result falls through to the generic rendering so
  // e.g. a hardline refusal text is never dropped.
  if (!parsed && (input.result || !input.output)) return null;
  const lines: ToolDisplayLine[] = [];
  if (!input.liveOutputAlreadyShown) {
    // TUI-C32 residual d — the streamed live output is normally the verbatim, most-complete copy,
    // so it is preferred (TUI-C17 dedupe). But if the live channel dropped straggler/tail chunks
    // it can be a strict PREFIX of the result's `<COMMAND_OUTPUT>` copy (which the model always
    // receives in full) — in that case fall back to the fuller copy so the expanded view can still
    // recover what the stream missed. The common case (live === result, an independent/capped
    // result, or an empty live output) is unchanged: only a genuine dropped-tail prefix overrides.
    const live = input.output ?? '';
    const resultBody = parsed?.body ?? '';
    const body = resultBody.length > live.length && resultBody.startsWith(live) ? resultBody : live;
    if (body.trim().length > 0) lines.push(...styled(toLines(body), 'dim'));
  }
  if (parsed && parsed.tail.length > 0) {
    lines.push(...styled(toLines(parsed.tail), 'dim'));
  }
  return lines.length > 0 ? lines : null;
}

/* ------------------------------------------------------------------------- *
 * write_file / edit_file — diff-coloured rendering derived from the ARGS     *
 * ------------------------------------------------------------------------- */

/** `write_file` body: every content line is an ADDED diff line (there is no old content). */
function formatWriteFileBody(
  input: ToolCallDisplayInput,
  args: Record<string, unknown> | null
): ToolDisplayLine[] | null {
  if (input.isError) return null; // fall through: the error text is the story, not the diff
  const content = args?.content;
  if (typeof content !== 'string') return null;
  const lines = styled(
    toLines(content).map((l) => `+ ${l}`),
    'added'
  );
  if (input.result && input.result.trim().length > 0) {
    lines.push(...styled(toLines(input.result.trim()), 'dim'));
  }
  return lines;
}

/** `edit_file` body: per edit, the removed oldText lines then the added newText lines. */
function formatEditFileBody(
  input: ToolCallDisplayInput,
  args: Record<string, unknown> | null
): ToolDisplayLine[] | null {
  if (input.isError) return null; // fall through: show the recoverable error text instead
  const edits = args?.edits;
  if (!Array.isArray(edits) || edits.length === 0) return null;
  const lines: ToolDisplayLine[] = [];
  let rendered = 0;
  for (const raw of edits) {
    const oldText = (raw as { oldText?: unknown })?.oldText;
    const newText = (raw as { newText?: unknown })?.newText;
    if (typeof oldText !== 'string' || typeof newText !== 'string') continue;
    if (rendered > 0) lines.push({ text: `${ELLIPSIS}`, style: 'dim' }); // hunk separator
    rendered += 1;
    lines.push(
      ...styled(
        toLines(oldText).map((l) => `- ${l}`),
        'removed'
      )
    );
    lines.push(
      ...styled(
        toLines(newText).map((l) => `+ ${l}`),
        'added'
      )
    );
  }
  return rendered > 0 ? lines : null;
}

/* ------------------------------------------------------------------------- *
 * The registry                                                               *
 * ------------------------------------------------------------------------- */

/**
 * Named entries. Anything not listed uses the generic fallback (all args summarised,
 * output+result previewed dim) — plus the SHAPE-based shell formatter, which also covers
 * user-named custom toolkit tools (they share the `<COMMAND_OUTPUT>` result shape).
 */
const TOOL_DISPLAY_REGISTRY: Record<string, ToolDisplayEntry> = {
  read_file: { glyph: FILE_GLYPH, summariseArgs: ['path', 'offset', 'limit', 'head', 'tail'] },
  // TUI-C105 — the review/pr GitHub file-read tool. Registered for the FILE glyph and so the
  // summary keeps naming the file if the tool ever grows a second argument: the generic fallback
  // summarises every parsed arg, which is why an unregistered entry here already rendered
  // `gth_gh_read_file(path=…)` whenever the call's args were tracked. `path` is its only argument —
  // owner/repo/ref are bound from the PR context and deliberately NOT model-supplied
  // (`packages/review/src/tools/ghReadFileTool.ts`).
  //
  // DECISION — the display KEEPS the tool's `Full contents of <owner/repo/path@ref>:` preamble
  // rather than stripping it for rendering: when a provider streams no tool-call id, the display
  // layer never learns the args, and that preamble is then the only place the filename appears at
  // any depth. Stripping it would make exactly the run this node came from strictly worse. No
  // `formatBody` is registered, so the generic body rendering is unchanged.
  //
  [GH_READ_FILE_TOOL_NAME]: { glyph: FILE_GLYPH, summariseArgs: ['path'] },
  read_multiple_files: { glyph: FILE_GLYPH, summariseArgs: ['paths'] },
  gth_read_binary: { glyph: FILE_GLYPH, summariseArgs: ['path'] },
  write_file: { glyph: FILE_GLYPH, summariseArgs: ['path'], formatBody: formatWriteFileBody },
  edit_file: {
    glyph: FILE_GLYPH,
    summariseArgs: ['path', 'dryRun'],
    formatBody: formatEditFileBody,
  },
  create_directory: { glyph: FILE_GLYPH },
  list_directory: { glyph: FILE_GLYPH },
  list_directory_with_sizes: { glyph: FILE_GLYPH },
  directory_tree: { glyph: FILE_GLYPH },
  move_file: { glyph: FILE_GLYPH },
  search_files: { glyph: FILE_GLYPH },
  get_file_info: { glyph: FILE_GLYPH },
  delete_file: { glyph: FILE_GLYPH },
  delete_directory: { glyph: FILE_GLYPH },
  list_allowed_directories: { glyph: FILE_GLYPH },
  run_shell_command: {
    glyph: SHELL_GLYPH,
    summariseArgs: ['command'],
    formatBody: formatShellBody,
    shellShaped: true,
  },
  run_tests: { glyph: SHELL_GLYPH, formatBody: formatShellBody, shellShaped: true },
  run_single_test: {
    glyph: SHELL_GLYPH,
    summariseArgs: ['testPath'],
    formatBody: formatShellBody,
    shellShaped: true,
  },
  run_lint: { glyph: SHELL_GLYPH, formatBody: formatShellBody, shellShaped: true },
  run_build: { glyph: SHELL_GLYPH, formatBody: formatShellBody, shellShaped: true },
  // Dormant, deliberately: the `task` tool went with the deepagents runtime (EXT-114), and nothing
  // emits one until GS2-25 lands the lean subagent primitive. Kept rather than swept because an
  // unregistered name falls back to the generic glyph, so an unused row renders nothing and says
  // nothing to anyone until a producer returns.
  task: { glyph: '🤖', summariseArgs: ['subagent_type', 'description'] },
};

/** The registry glyph for a tool name (generic `⚙` when unknown). */
export function getToolGlyph(name: string): string {
  return TOOL_DISPLAY_REGISTRY[name]?.glyph ?? FALLBACK_GLYPH;
}

/* ------------------------------------------------------------------------- *
 * Params summary                                                             *
 * ------------------------------------------------------------------------- */

/**
 * One-line call summary: `name(arg=val, other=…)`. Key args only (per the registry entry, or
 * all args for unknown tools), each value inlined + truncated, the whole parenthesised part
 * capped at {@link TOOL_SUMMARY_MAX_COLUMNS}, and everything secret-redacted (literals +
 * provider patterns). Unparsable (mid-stream/malformed) args render as `name(…)` — never a
 * raw JSON dump. `secrets` defaults to the env-derived literals; pass explicitly for tests.
 *
 * Redaction runs BEFORE every truncation step (per value in `formatParamValue`, and again
 * before the whole-summary cap): truncating first would bisect a literal secret longer than a
 * cap so it no longer literal-matches, leaking its head into the rendered summary
 * (fix-cycle-1 finding). The final pass over the assembled string is defense in depth only —
 * `redactText` is idempotent, so re-redacting already-marked text is safe.
 */
export function summariseToolCall(
  name: string,
  argsText: string | undefined,
  secrets: readonly string[] = getDefaultSecrets()
): string {
  const label = name || '(tool)';
  const args = parseToolArgsSafe(argsText);
  if (args === null) {
    const hasRawArgs = !!argsText && argsText.trim().length > 0 && argsText.trim() !== '{}';
    // [[TUI-C102]] — THIS RETURN RUNS THE SAME PASS AS THE ONE AT THE END, and it is the branch
    // taken most often: a partially streamed args buffer does not parse, so every frame between
    // `tool_start` (which supplies the name) and the final `tool_args` delta renders here, and a
    // call whose args never become valid JSON renders here permanently. What it paints is the
    // tool NAME, which is not ours — an MCP server names its own tools, and under prompt
    // injection the model chooses what to stream. Returning it untreated put raw ANSI on the row
    // [[TUI-C99]] turns into the approval row. Redact first, then neutralise, for the reason
    // spelled out at the main return below; the ellipsis and the `(tool)` fallback are module
    // constants and hold nothing either step can act on.
    return neutralizeUntrustedText(
      redactText(hasRawArgs ? `${label}(${ELLIPSIS})` : `${label}()`, secrets)
    );
  }
  const entry = TOOL_DISPLAY_REGISTRY[name];
  const keys =
    entry?.summariseArgs !== undefined
      ? entry.summariseArgs.filter((k) => args[k] !== undefined)
      : Object.keys(args);
  const parts = keys.map((k) => `${k}=${formatParamValue(k, args[k], secrets)}`);
  // Anything parsed but not summarised (write_file's content, unlisted keys) is signalled with
  // a trailing ellipsis so the summary never silently pretends to be the whole call.
  const hasHiddenArgs =
    entry?.summariseArgs !== undefined && Object.keys(args).some((k) => !keys.includes(k));
  if (hasHiddenArgs) parts.push(ELLIPSIS);
  // Redact before the whole-summary cap too, so this truncation can no more bisect a secret
  // out of literal-matching than the per-value one can.
  const inner = truncate(redactText(parts.join(', '), secrets), TOOL_SUMMARY_MAX_COLUMNS);
  // [[TUI-C102]] — the values were neutralised one by one above (each needed it before its own
  // width budget could mean anything); this last pass covers the two strings that never went
  // through `formatParamValue`: the tool NAME and the arg KEYS. Neither is ours — an MCP
  // server names its own tools, and an unregistered tool's keys are whatever the model streamed.
  // Idempotent over the values, whose escape alphabet (`\`, `x`, `u`, `{`, `}`, hex) holds nothing
  // for it to rewrite.
  return neutralizeUntrustedText(redactText(`${label}(${inner})`, secrets));
}

/* ------------------------------------------------------------------------- *
 * Body + preview                                                             *
 * ------------------------------------------------------------------------- */

/**
 * The FULL (uncapped) body lines for a call: the registry formatter when one applies, else the
 * shape-based shell formatter, else the generic fallback (live output lines, then the final
 * result — both dim). Every line is secret-redacted and then neutralised. Used by the TUI's
 * EXPANDED panel; cap it with {@link capToolDisplayLines} for the collapsed preview.
 */
export function buildToolBodyLines(
  input: ToolCallDisplayInput,
  secrets: readonly string[] = getDefaultSecrets()
): ToolDisplayLine[] {
  const args = parseToolArgsSafe(input.argsText);
  const entry = TOOL_DISPLAY_REGISTRY[input.name];
  let lines = entry?.formatBody?.(input, args) ?? null;
  // TUI-C32 residual c — only fall back to the shape-based shell formatter for names that may be
  // shell-shaped (flagged registry entries + unregistered custom tools), so a registered non-shell
  // tool whose result merely contains `<COMMAND_OUTPUT>` is rendered generically, not shell-parsed.
  if (lines === null && nameAllowsShellShape(input.name)) lines = formatShellBody(input);
  if (lines === null) {
    lines = [];
    if (input.output && input.output.trim().length > 0 && !input.liveOutputAlreadyShown) {
      lines.push(...styled(toLines(input.output), 'dim'));
    }
    if (input.result && input.result.trim().length > 0) {
      lines.push(...styled(toLines(input.result), 'dim'));
    }
  }
  // [[TUI-C102]] — THE ORDER OF THESE TWO STEPS, AND OF THE CAP THAT FOLLOWS THEM, IS LOAD-BEARING.
  //
  //  1. REDACT the raw text. A secret literal that carries a control character stops matching the
  //     moment that character is rewritten to `\x0b`, so neutralising first would leave the secret
  //     on the screen — the same argument `formatParamValue` makes about truncating first.
  //  2. NEUTRALISE what redaction returns, so nothing downstream ever holds an escape.
  //  3. CAP last ({@link capToolDisplayLines}, via {@link buildToolPreviewLines}). A neutralised
  //     line is WIDER than the raw one — `\x1b[2J` is 8 printable columns where the sequence was 0
  //     — and the cap measures a line by what it RENDERS as. Because the escapes are already gone
  //     when it looks, the width it measures and the text it slices are the same string. Capping
  //     first would measure the raw line, discount escapes that the neutralised text no longer
  //     has, and hand back a row that over-runs the terminal it is drawn on.
  //
  // INVARIANT this step relies on: **a line arriving here holds no `\n`.** Neutralisation would
  // rewrite one to a literal `\x0a` and silently collapse multi-line output onto a single row.
  // Every producer was checked: the generic fallback, {@link formatShellBody},
  // {@link formatWriteFileBody} and {@link formatEditFileBody} all split through {@link toLines},
  // and {@link TOOL_DISPLAY_REGISTRY} is module-private, so there is no third-party `formatBody`.
  // A new formatter must split its own output rather than return an embedded newline.
  //
  // OUT OF SCOPE, deliberately: `/debug-dump` (GS2-46) stays an UNSANITIZED archive. Neutralising
  // is about what a TERMINAL does with a string; a dump is written to a file, is read with tools
  // that render bytes as bytes, and exists to reproduce a failure — escaping its contents would
  // destroy the evidence it is collected for. It is redacted for secrets, which is the property
  // that actually travels with a file someone may attach to an issue.
  return lines.map((l) => ({
    ...l,
    text: neutralizeUntrustedText(redactText(l.text, secrets)),
  }));
}

/** The strings the expanded panel paints beside the body, ready to draw. */
export interface ToolExpansionText {
  /** The streamed args text as one row's content, or `null` when the call carries no args. */
  args: string | null;
  /** The routed notice, one element per row the expansion draws. */
  noticeLines: string[];
}

/**
 * [[TUI-C102]] — the two untrusted strings the EXPANDED tool panel paints OUTSIDE the body: the
 * raw streamed args text and the routed "🔧 Executing …" notice. Neither passes through
 * {@link buildToolBodyLines}, and neither is ours: `argsText` is whatever the model streamed —
 * under prompt injection, attacker-chosen, and for a shell call it is the command itself — and a
 * notice quotes that same command back. Under [[TUI-C99]] this expansion is the route by which a
 * human inspects a call they are being asked to permit, so it gets the treatment the rest of the
 * display path already has.
 *
 * **Both the renderer and the row-count oracle must call this, on the same input.** Neutralised
 * text is WIDER than the raw text it replaces, so a renderer that neutralises beside an estimator
 * that measures the raw string disagree about how many rows the panel occupies — and a row
 * miscount shows as content in the wrong place on screen rather than as an error anywhere. One
 * helper for both sides is what stops them drifting apart again.
 *
 * Same order as everywhere else on this path: **redact the raw text, then neutralise.** A secret
 * literal that carries a control character stops literal-matching the moment that character is
 * rewritten. Redaction is here at all because the collapsed summary above this row already
 * redacts, and an expansion that did not would print, under `/verbose`, the secret the row above
 * it hid.
 *
 * The notice splits through the module's own `toLines`, so a `\r\n` inside a quoted command is one
 * break there too; the args text is a single value and keeps its own newlines as visible `\x0a`,
 * which is what a streamed JSON buffer carrying a real newline actually contains.
 */
export function buildToolExpansionText(
  input: { argsText?: string; notice?: string },
  secrets: readonly string[] = getDefaultSecrets()
): ToolExpansionText {
  const clean = (text: string): string => neutralizeUntrustedText(redactText(text, secrets));
  return {
    args: input.argsText ? clean(input.argsText) : null,
    noticeLines: input.notice ? toLines(input.notice).map(clean) : [],
  };
}

/**
 * Apply the canonical render cap: at most `maxLines` lines (each capped at
 * {@link TOOL_PREVIEW_LINE_MAX_COLUMNS} columns with `…`), plus a dim `… (+N more lines)` overflow
 * marker when anything was cut. The marker line is IN ADDITION to the cap so exactly how much
 * was hidden is always stated (DL-4 transparency).
 *
 * This stays a GENERIC width utility and does not neutralise: it measures a line by what it
 * RENDERS as, so a caller passing genuinely styled text (the renderer's own SGR) gets a cap that
 * counts the columns the user sees rather than the escapes' own bytes.
 *
 * **No production caller passes styled text today.** {@link buildToolPreviewLines} is the only
 * one, and its lines arrive already neutralised from {@link buildToolBodyLines}, so on the tool
 * path there is nothing left to discount. The discount is kept because this is public API — core
 * exports every module — and a width utility that mismeasured styled text would be wrong for any
 * caller that did pass some. It is a property of the utility, not a live requirement of the tool
 * path, and the spec covering it says the same.
 */
export function capToolDisplayLines(
  lines: ToolDisplayLine[],
  maxLines: number = TOOL_OUTPUT_PREVIEW_LINES
): ToolDisplayLine[] {
  const capped = lines.slice(0, maxLines).map((l) => ({
    ...l,
    text: truncate(l.text, TOOL_PREVIEW_LINE_MAX_COLUMNS),
  }));
  const hidden = lines.length - capped.length;
  if (hidden > 0) {
    capped.push({
      text: `${ELLIPSIS} (+${hidden} more line${hidden === 1 ? '' : 's'})`,
      style: 'dim',
    });
  }
  return capped;
}

/**
 * The collapsed inline preview: {@link buildToolBodyLines} capped at the depth this tool resolves
 * to — the per-tool `builtInTools.<tool>.previewLines`, else the root `toolOutputPreviewLines`,
 * else the canonical {@link TOOL_OUTPUT_PREVIEW_LINES}. Both render surfaces call this, so the
 * setting reaches the Ink TUI and the plain observer through one change rather than two.
 *
 * **Depth `0` returns NO lines at all — not even the overflow marker** — so the call renders as its
 * summary line alone. That is a deliberate, local exception to the DL-4 transparency rule the
 * marker exists to serve: everywhere else "how much was hidden" is worth a row, but a user who has
 * asked for one line is not served by being given two, and the whole point of the setting is that
 * a tool call stops occupying a block. The marker returns at any depth above 0.
 *
 * **[[TUI-C108]] — a FAILED call floors at {@link TOOL_ERROR_PREVIEW_FLOOR_LINES}, and that is the
 * second exception.** The two are read together: depth 0 says "a tool call stops occupying a
 * block", and this says that a call which did not work is not a tool call occupying a block, it is
 * the reason the run is about to go wrong. An errored `ToolMessage` carries its explanation in its
 * content — the softened shell and MCP failures put the child's output and the error message
 * there — so honouring a depth of 0 would print `✗ name(args…)` and nothing else, which reports
 * that something broke while withholding what. The floor is on the OUTCOME, never on the console
 * level, so a scripted run that quiets successes still gets a failure that explains itself.
 *
 * A user on the default 10, or any depth above the floor, is unaffected: the floor only ever
 * raises a depth below it, so this cannot shorten anything.
 *
 * **Both surfaces get it**, because both call this function. The Ink TUI's expansion affordance
 * makes a floored failure less urgent there, not wrong: the alternative is the two surfaces
 * disagreeing about what depth 0 means for a failure, which is exactly the divergence this
 * function exists to prevent.
 *
 * One case is out of reach by construction: a shell-shaped result renders with
 * `liveOutputAlreadyShown` on the plain surface, so its body is empty before any cap applies and
 * there is nothing for the floor to keep. Nothing is lost — that child's output already streamed
 * raw and ungated through the tool-output channel, at every console level.
 *
 * The cap stays step 3 of the [[TUI-C102]] order (redact → neutralise → cap): the depth decides
 * only HOW MANY already-neutralised lines survive, and the short-circuit above drops all of them
 * rather than reordering anything. Nothing here can put an escape back on a row.
 */
export function buildToolPreviewLines(
  input: ToolCallDisplayInput,
  secrets: readonly string[] = getDefaultSecrets()
): ToolDisplayLine[] {
  const resolved = resolveToolPreviewLines(input.name);
  const maxLines = input.isError ? Math.max(TOOL_ERROR_PREVIEW_FLOOR_LINES, resolved) : resolved;
  if (maxLines <= 0) return [];
  return capToolDisplayLines(buildToolBodyLines(input, secrets), maxLines);
}

/* ------------------------------------------------------------------------- *
 * ANSI adapter (plain surface)                                               *
 * ------------------------------------------------------------------------- */

const ANSI_BY_STYLE: Record<ToolDisplayStyle, string> = {
  dim: '\x1b[2m',
  added: '\x1b[32m',
  removed: '\x1b[31m',
};
const ANSI_RESET = '\x1b[0m';

/**
 * Render one styled line as a raw string for the plain surface. Each line is SELF-STYLED
 * (its own SGR open + reset) so lines compose safely regardless of surrounding styling.
 * With `colour` false the raw text is returned unchanged — the clean monochrome degradation
 * for non-TTY/piped output (DL-7); diff lines still read via their `+`/`-` prefixes.
 */
export function renderToolLineAnsi(line: ToolDisplayLine, colour: boolean): string {
  if (!colour) return line.text;
  return `${ANSI_BY_STYLE[line.style]}${line.text}${ANSI_RESET}`;
}
