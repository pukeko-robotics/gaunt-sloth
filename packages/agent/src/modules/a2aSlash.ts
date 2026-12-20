/**
 * GS2-123 — `/a2a`: serve this interactive session's profile as an A2A agent on loopback.
 *
 * ## How the work is split
 *
 * - **The command in `slashCommands.ts` only parses**, through {@link parseA2AArgs}. It cannot
 *   reach a server, so, like `/background`, it returns an {@link A2AAction} and the surface
 *   fulfils it.
 * - **The fulfilment is in `a2aExpose.ts`, once**: its `A2AExposeSession` owns the server, and
 *   both the readline session and the Ink TUI call it, so the two surfaces word every fact the same.
 * - **This module holds the words**: the usage line, every notice, and the transcript line for each
 *   served task's transition ({@link a2aTaskEventLine}). It imports nothing that serves, so the
 *   slash registry and the App can load it without loading a server.
 *
 * ## The grammar
 *
 * `/a2a` and `/a2a status` report; `/a2a expose [port]` serves on `127.0.0.1`, port 0 (the OS
 * picks) unless one is given; `/a2a stop` stops. No form takes a URL: a slash command line
 * holding a second `/` is sent to the model as prompt text (`parseSlashCommand`), so a grammar
 * that needed one could never be typed.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { neutralizeToOneLine } from '@gaunt-sloth/core/core/shell/framing.js';
import type { SlashCommandNotice } from '#src/modules/slashCommands.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';

/** What `/a2a` asks the surface to do. The bare form is `show`. */
export type A2AAction = { show: true } | { expose: { port: number } } | { stop: true };

/** The usage line, shared by every wrong form. */
export const A2A_USAGE =
  'Usage: /a2a [status | expose [port] | stop] — expose serves this session’s profile as an A2A ' +
  'agent on 127.0.0.1; with no port the system picks a free one.';

/** The largest TCP port. */
const MAX_PORT = 65535;

/** How much of a served task's message its `started` line shows. */
export const A2A_TASK_TEXT_COLUMNS = 80;

/** How much of a failure's reason its `failed` line shows. */
const A2A_FAILURE_COLUMNS = 200;

/**
 * Parse `/a2a`'s arguments into an action, or a usage notice for a wrong form. A port is decimal
 * digits from 0 to 65535 and nothing else, so `8080abc`, `-1` and `1e3` are refused rather than
 * read as something the user did not type.
 */
export function parseA2AArgs(args: string[]): A2AAction | SlashCommandNotice {
  const [sub, port, ...rest] = args;
  if (sub === undefined) return { show: true };
  const verb = sub.toLowerCase();
  if (verb === 'status' && port === undefined) return { show: true };
  if (verb === 'stop' && port === undefined) return { stop: true };
  if (verb === 'expose' && rest.length === 0) {
    if (port === undefined) return { expose: { port: 0 } };
    const parsed = /^\d{1,5}$/.test(port) ? Number(port) : NaN;
    if (Number.isInteger(parsed) && parsed <= MAX_PORT) return { expose: { port: parsed } };
    return {
      title: `/a2a expose needs a port from 0 to ${MAX_PORT}, not ${neutralizeToOneLine(port)}`,
      lines: [A2A_USAGE],
      tone: 'warn',
    };
  }
  return {
    title: `Unknown /a2a form: ${neutralizeToOneLine(args.join(' '))}`,
    lines: [A2A_USAGE],
    tone: 'warn',
  };
}

/** What a running expose reports, as `A2AExposeSession` reads it from the server. */
export interface A2AExposeState {
  url: string;
  cardUrl: string;
  auth: 'none' | 'bearer' | 'verify';
  approvalMode: 'headless' | 'bypass';
  tasksInFlight: number;
}

function authLine(auth: A2AExposeState['auth']): string {
  switch (auth) {
    case 'none':
      return (
        'Authentication: none. Any process on this machine can run the agent; set ' +
        'commands.api.a2a.token to require a token.'
      );
    case 'bearer':
      return 'Authentication: bearer token (commands.api.a2a.token).';
    case 'verify':
      return 'Authentication: the verify hook (commands.api.a2a.verify).';
  }
}

function approvalsLine(mode: A2AExposeState['approvalMode']): string {
  return mode === 'bypass'
    ? 'Approvals: bypass. Every gated call runs without asking (commands.api.a2a.approvalMode).'
    : 'Approvals: headless. A gated call fails its task, unless the caller opts in to answering ' +
        'it, as a gth client does.';
}

function tasksLine(count: number): string {
  if (count === 0) return 'No tasks in progress.';
  return count === 1 ? '1 task in progress.' : `${count} tasks in progress.`;
}

/** `/a2a` and `/a2a status`. */
export function a2aStatusNotice(state: A2AExposeState | undefined): SlashCommandNotice {
  if (!state) {
    return {
      title: 'Not exposed over A2A',
      lines: [
        'This session is not serving A2A. /a2a expose [port] serves its profile as an A2A agent ' +
          'on 127.0.0.1. A2A support is experimental.',
      ],
    };
  }
  return {
    title: `Exposed over A2A at ${state.url}`,
    lines: [
      `Agent card: ${state.cardUrl}`,
      authLine(state.auth),
      approvalsLine(state.approvalMode),
      tasksLine(state.tasksInFlight),
      '/a2a stop stops serving.',
    ],
  };
}

/** A successful `/a2a expose`. */
export function a2aExposedNotice(state: A2AExposeState): SlashCommandNotice {
  return {
    title: `Exposed over A2A at ${state.url}`,
    lines: [
      `Agent card: ${state.cardUrl}`,
      authLine(state.auth),
      approvalsLine(state.approvalMode),
      'Remote messages run on a separate agent built from this profile, each in its own ' +
        'conversation; this conversation is not shared. A2A support is experimental.',
      '/a2a stop stops serving.',
    ],
  };
}

/** `/a2a expose` while already exposed. */
export function a2aAlreadyExposedNotice(url: string): SlashCommandNotice {
  return {
    title: `Already exposed over A2A at ${url}`,
    lines: ['Run /a2a stop first to serve on another port.'],
    tone: 'warn',
  };
}

/** `/a2a expose` or `/a2a stop` while an expose is still starting. */
export function a2aStartingNotice(): SlashCommandNotice {
  return {
    title: 'An A2A expose is still starting',
    lines: ['Wait for it to report, then run the command again.'],
    tone: 'warn',
  };
}

/** `/a2a expose` that could not start. The reason names a configuration key, never a secret. */
export function a2aExposeFailedNotice(reason: string): SlashCommandNotice {
  return {
    title: 'Could not expose over A2A',
    lines: [neutralizeToOneLine(reason)],
    tone: 'warn',
  };
}

/** `/a2a` on a surface with no session behind it to serve (the TUI's hermetic fixture). */
export function a2aUnavailableNotice(): SlashCommandNotice {
  return {
    title: 'A2A is unavailable in this session',
    lines: ['This session has no agent configuration to serve.'],
    tone: 'warn',
  };
}

/** `/a2a stop` with nothing exposed. */
export function a2aNotExposedStopNotice(): SlashCommandNotice {
  return {
    title: 'Not exposed over A2A',
    lines: ['Nothing to stop.'],
  };
}

/** A completed `/a2a stop`. */
export function a2aStoppedNotice(url: string, cancelled: number): SlashCommandNotice {
  return {
    title: `Stopped serving A2A at ${url}`,
    lines: [
      cancelled === 0
        ? 'No tasks were in progress.'
        : `Cancelled ${cancelled === 1 ? '1 task' : `${cancelled} tasks`} in progress.`,
    ],
  };
}

/** One line, neutralised, clipped to `columns` with an ellipsis. */
function clip(text: string, columns: number): string {
  const line = neutralizeToOneLine(text);
  return line.length > columns ? `${line.slice(0, columns - 1)}…` : line;
}

/**
 * The transcript line for one served task's transition. `warn` marks a failure, which a surface
 * paints as a warning. The message and the reason are remote or model text, so both are
 * neutralised to one line and clipped; the principal can come from a verify hook, so it is too.
 */
export function a2aTaskEventLine(event: ServedTaskEvent): { text: string; warn: boolean } {
  const who = `A2A task ${event.taskId.slice(0, 8)} from ${clip(event.principal, 40)}`;
  switch (event.kind) {
    case 'started':
      return {
        text: `${who} started: "${clip(event.text, A2A_TASK_TEXT_COLUMNS)}"`,
        warn: false,
      };
    case 'parked':
      return {
        text: `${who} is waiting for the caller to approve ${clip(event.calls.join(', '), 80)}`,
        warn: false,
      };
    case 'completed':
      return { text: `${who} completed`, warn: false };
    case 'failed':
      return { text: `${who} failed: ${clip(event.reason, A2A_FAILURE_COLUMNS)}`, warn: true };
    case 'cancelled':
      return { text: `${who} was cancelled`, warn: false };
  }
}
