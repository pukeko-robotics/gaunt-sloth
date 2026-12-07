/**
 * [[EXT-220]] — `/background`: list, show and stop the session's background shell commands.
 *
 * Today only the agent can read or stop a background command, through `read_background_output`
 * and `stop_background_command`. This module is the user's door to the same registry, shared by
 * both interactive surfaces the way the rest of the slash layer is.
 *
 * ## How the work is split
 *
 * - **The command in `slashCommands.ts` only parses.** It cannot reach the runner, so — like
 *   `/compact` and `/resume` — it returns a {@link BackgroundAction} and the surface fulfils it.
 * - **The fulfilment is here, once**: {@link backgroundListNotice}, {@link backgroundOutputNotice}
 *   and {@link stopBackgroundCommandAsUser} take the registry and return the notice to show. The
 *   readline session and the Ink TUI both call them, so the two surfaces cannot word the same
 *   fact differently, and the unit specs exercise exactly what each surface runs.
 * - **Bare `/background`** is the one place the surfaces differ: the TUI opens an interactive list
 *   (`BackgroundList.tsx`), readline — which has no picker — prints {@link backgroundListNotice}.
 *
 * ## What the user sees, and what the agent is told
 *
 * - **Output** is the command's `BackgroundCommand.peekOutput` (core): everything it has written,
 *   capped by the same `OutputBuffer` window the agent's read uses, and **never consumed** — a
 *   user looking must not take text away from what the agent reads next.
 * - **Stop** kills the whole process tree exactly as `stop_background_command` does, through the
 *   same `stop`, with `'user'` as the stopper. The agent IS told, by a harness notice (there is no
 *   tool call of its to answer), and the notice says the USER stopped it. See
 *   `BackgroundCommand.stop` (core) for why it differs from the agent's own stop.
 * - **No approval is asked.** Every one of these commands was approved when it started; listing,
 *   reading or stopping it runs nothing new.
 *
 * Command lines and output are untrusted text on a terminal, so every line shown here is redacted
 * and then neutralised with the shared helpers the tool panels use, in that order.
 *
 * @module
 */
import {
  formatRuntime,
  type BackgroundCommandEnd,
  type BackgroundCommandEntry,
  type BackgroundCommandRegistry,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import {
  neutralizeToOneLine,
  neutralizeUntrustedText,
} from '@gaunt-sloth/core/core/shell/framing.js';
import { redactForToolDisplay } from '@gaunt-sloth/core/core/toolDisplay.js';
import type { SlashCommandNotice } from '#src/modules/slashCommands.js';

/**
 * What `/background` asks the surface to do. `open` is the bare form: the TUI opens its list, and
 * readline treats it as `list`.
 */
export type BackgroundAction =
  { open: true } | { list: true } | { output: string } | { stop: string };

/** The usage line, shared by every wrong form. */
export const BACKGROUND_USAGE =
  'Usage: /background [list | output <handle> | stop <handle>] — the handle is what the list ' +
  'shows, e.g. bg-1 (or just 1).';

/** How much of a command line a list row shows before clipping it. */
const COMMAND_COLUMNS = 60;

/**
 * Parse `/background`'s arguments into an action, or a usage notice for a wrong form. A handle may
 * be given as `bg-1` or `1`, in any case.
 */
export function parseBackgroundArgs(args: string[]): BackgroundAction | SlashCommandNotice {
  const [sub, handle, ...rest] = args;
  if (sub === undefined) return { open: true };
  const verb = sub.toLowerCase();
  if (verb === 'list' && handle === undefined) return { list: true };
  if ((verb === 'output' || verb === 'stop') && handle !== undefined && rest.length === 0) {
    const normalised = normaliseHandle(handle);
    return verb === 'output' ? { output: normalised } : { stop: normalised };
  }
  const missingHandle = (verb === 'output' || verb === 'stop') && handle === undefined;
  return {
    title: missingHandle
      ? `/background ${verb} needs a handle`
      : `Unknown /background form: ${args.join(' ')}`,
    lines: [BACKGROUND_USAGE],
    tone: 'warn',
  };
}

/** `1` and `BG-1` both mean `bg-1`; anything else is kept as typed, to be named as unknown. */
function normaliseHandle(handle: string): string {
  if (/^\d+$/.test(handle)) return `bg-${handle}`;
  return /^bg-\d+$/i.test(handle) ? handle.toLowerCase() : handle;
}

/** One untrusted line, safe to paint: redacted first, then neutralised. */
function safeLine(text: string): string {
  return neutralizeUntrustedText(redactForToolDisplay(text));
}

/** A command line on one row, redacted, neutralised and clipped. */
export function displayCommand(command: string, columns = COMMAND_COLUMNS): string {
  const line = neutralizeToOneLine(redactForToolDisplay(command));
  return line.length > columns ? `${line.slice(0, columns - 1)}…` : line;
}

/** How an end reads in a list row: short, and naming who stopped it. */
export function endReason(end: BackgroundCommandEnd): string {
  const after = formatRuntime(end.runtimeMs);
  switch (end.outcome.kind) {
    case 'exited':
      return end.outcome.exitCode === 0
        ? `finished after ${after}`
        : `exited with code ${end.outcome.exitCode} after ${after}`;
    case 'killed':
      return `killed after ${after} (${
        end.outcome.cause.kind === 'timeoutMs' ? 'its timeoutMs ran out' : 'its time limit'
      })`;
    case 'stopped':
      return end.outcome.by === 'user'
        ? `stopped by you after ${after}`
        : `stopped by the agent after ${after}`;
    case 'failed':
      return `failed after ${after}`;
  }
}

/**
 * One command as one row: handle, state (how long it has run, or how it ended) and the command
 * line. Used by the printed list and the TUI's interactive list alike, so they read the same.
 */
export function backgroundRowLabel(entry: BackgroundCommandEntry, now: number): string {
  const { command, end } = entry;
  const state = end ? endReason(end) : `running ${formatRuntime(now - command.startedAt)}`;
  return `${command.handle}  ${state}  ${displayCommand(command.command)}`;
}

/** The registry when this session can run background commands, else `undefined`. */
function usable(
  registry: BackgroundCommandRegistry | undefined
): BackgroundCommandRegistry | undefined {
  return registry && registry.mode !== 'unavailable' ? registry : undefined;
}

/** Said when the surface has no registry, or one that cannot run background commands. */
export function backgroundUnavailableNotice(): SlashCommandNotice {
  return {
    title: 'No background commands here',
    lines: ['This session cannot run commands in the background, so there is nothing to list.'],
  };
}

/**
 * Said instead of opening (or printing) an empty list: nothing running, nothing recently ended.
 * The TUI never opens an empty list, for the reason `ResumePicker` gives — a list with no rows is a
 * modal the user can only Esc out of.
 */
export function backgroundEmptyNotice(): SlashCommandNotice {
  return {
    title: 'No background commands',
    lines: [
      'Nothing is running in the background and nothing has ended recently. A shell command ' +
        'moves to the background when it runs long or the agent starts it that way.',
    ],
  };
}

/** Whether there is anything for `/background` to list. */
export function hasBackgroundEntries(registry: BackgroundCommandRegistry | undefined): boolean {
  return (usable(registry)?.entries().length ?? 0) > 0;
}

/** `/background list` (and bare `/background` in readline): every command, one row each. */
export function backgroundListNotice(
  registry: BackgroundCommandRegistry | undefined,
  now: number = Date.now()
): SlashCommandNotice {
  const live = usable(registry);
  if (!live) return backgroundUnavailableNotice();
  const entries = live.entries();
  if (entries.length === 0) return backgroundEmptyNotice();
  const running = entries.filter((entry) => !entry.end).length;
  return {
    title: `Background commands (${running} running)`,
    lines: [
      ...entries.map((entry) => backgroundRowLabel(entry, now)),
      '/background output <handle> shows what one has written; /background stop <handle> stops it.',
    ],
  };
}

/** Said for a handle the registry does not know (never existed, or too long ago to be kept). */
function unknownHandleNotice(handle: string): SlashCommandNotice {
  return {
    title: `No background command ${safeLine(handle)}`,
    lines: ['/background list shows the handles this session has.'],
    tone: 'warn',
  };
}

/**
 * `/background output <handle>`: what the command has written so far (or in all, once ended),
 * through the capped, non-consuming view.
 */
export function backgroundOutputNotice(
  registry: BackgroundCommandRegistry | undefined,
  handle: string,
  now: number = Date.now()
): SlashCommandNotice {
  const live = usable(registry);
  if (!live) return backgroundUnavailableNotice();
  const entry = live.entry(handle);
  if (!entry) return unknownHandleNotice(handle);
  const { command, end } = entry;
  const state = end ? endReason(end) : `running, ${formatRuntime(now - command.startedAt)} so far`;
  const text = command.peekOutput();
  const body = text.length === 0 ? ['(no output yet)'] : text.replace(/\n$/, '').split('\n');
  return {
    title: `Output of ${command.handle} (${state})`,
    lines: [`$ ${displayCommand(command.command, 200)}`, ...body.map(safeLine)],
  };
}

/**
 * `/background stop <handle>` and the list's stop key: stop one command the way
 * `stop_background_command` does, as the user. Resolves with the notice for what landed.
 */
export async function stopBackgroundCommandAsUser(
  registry: BackgroundCommandRegistry | undefined,
  handle: string
): Promise<SlashCommandNotice> {
  const live = usable(registry);
  if (!live) return backgroundUnavailableNotice();
  const entry = live.entry(handle);
  if (!entry) return unknownHandleNotice(handle);
  if (entry.end || !entry.command.isRunning()) {
    return {
      title: `${entry.command.handle} has already ended`,
      lines: [
        entry.end
          ? `${entry.command.handle}: ${endReason(entry.end)}. There is nothing to stop.`
          : 'There is nothing to stop.',
      ],
    };
  }
  const end = await entry.command.stop('user');
  if (!end) {
    return {
      title: `Stopping ${entry.command.handle}`,
      lines: [
        'Sent the kill to its whole process tree, but it has not closed yet. It will show as ' +
          'stopped once it does.',
      ],
      tone: 'warn',
    };
  }
  return {
    title: `Stopped ${end.handle}`,
    lines: [
      `${displayCommand(end.command)} — ${endReason(end)}.`,
      'The agent is told that you stopped it.',
    ],
  };
}
