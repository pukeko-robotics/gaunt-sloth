/**
 * GS2-123 — `/a2a`: serve this interactive session's profile as an A2A agent on loopback, or
 * connect the session to a peer agent that its `a2a_peer` tool then talks to.
 *
 * ## How the work is split
 *
 * - **The command in `slashCommands.ts` only parses**, through {@link parseA2AArgs}. It cannot
 *   reach a server, so, like `/background`, it returns an {@link A2AAction} and the surface
 *   fulfils it.
 * - **The fulfilment is in `a2aExpose.ts`, once**: its `A2AExposeSession` owns the server, and
 *   both the readline session and the Ink TUI call it, so the two surfaces word every fact the same.
 *   It hands `connect` and `disconnect` to the session's `A2APeerConnection` (`a2aConnect.ts`).
 * - **This module holds the words**: the usage line, every notice, and the transcript line for each
 *   served task's transition ({@link a2aTaskEventLine}). It imports nothing that serves, so the
 *   slash registry and the App can load it without loading a server.
 *
 * ## The grammar
 *
 * `/a2a` and `/a2a status` report; `/a2a expose [port]` serves on `127.0.0.1`, port 0 (the OS
 * picks) unless one is given; `/a2a stop` stops. `/a2a connect <port | host:port | name>` points
 * `a2a_peer` at `http://127.0.0.1:<port>`, at `http://<host>:<port>`, or at a configured
 * `a2aAgents` entry by its key; `/a2a disconnect` clears it.
 *
 * **No form takes a URL (design note F3).** A slash command line holding a second `/` is sent to
 * the model as prompt text (`parseSlashCommand`), so a grammar that needed one could never be
 * typed. That is why `https` and headers have one route only, a configured `a2aAgents` entry by
 * key: the scheme, the credential and where it may be sent then live in config, by reference. A
 * token or a header is never accepted on the command line, where it would land in the prompt
 * history and the session log; `connect` refuses a second argument without echoing it.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { neutralizeToOneLine } from '@gaunt-sloth/core/core/shell/framing.js';
import type { SlashCommandNotice } from '#src/modules/slashCommands.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';

/**
 * Where `/a2a connect` points `a2a_peer`: a port on `127.0.0.1`, a host and port over plain `http`,
 * or the key of a configured `a2aAgents` entry.
 */
export type A2AConnectTarget =
  { port: number } | { host: string; port: number } | { agent: string };

/** What `/a2a` asks the surface to do. The bare form is `show`. */
export type A2AAction =
  | { show: true }
  | { expose: { port: number } }
  | { stop: true }
  | { connect: { target: A2AConnectTarget } }
  | { disconnect: true };

/** The usage line, shared by every wrong form. */
export const A2A_USAGE =
  'Usage: /a2a [status | expose [port] | stop | connect <port | host:port | name> | disconnect] — ' +
  'expose serves this session’s profile as an A2A agent on 127.0.0.1; connect points the ' +
  'a2a_peer tool at another agent: a port on 127.0.0.1, a host:port over http, or the name of an ' +
  'a2aAgents entry, which is the route to https and to headers.';

/** The largest TCP port. */
const MAX_PORT = 65535;

/** A host name or IPv4 address, or an IPv6 address in brackets, then `:` and the port's digits. */
const HOST_PORT = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(\d{1,5})$/;

/** The key of an `a2aAgents` entry, as `/a2a connect` accepts it. */
const AGENT_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** The schemes whose name, typed as a host, means the user meant a URL. */
const URL_SCHEMES = new Set(['http', 'https']);

/** A warn notice carrying the usage line. */
function usage(title: string): SlashCommandNotice {
  return { title, lines: [A2A_USAGE], tone: 'warn' };
}

/** A port from 1 to 65535 written as decimal digits, or `undefined`. */
function connectPort(text: string): number | undefined {
  const parsed = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_PORT ? parsed : undefined;
}

/**
 * `/a2a connect`'s one target. No URL form, for the reason in the module docs: a URL that still
 * reaches here (a scheme with no slashes, `http:4100`) is refused by name rather than read as a
 * host called `http`.
 *
 * **A refusal never repeats what was typed.** A target that is not a valid port or host:port is
 * as likely to be a token pasted into the wrong place as a typo, and repeating it would put it in
 * the transcript and the session log. So each refusal says what kind of target was expected, and
 * only a target that parsed is ever shown back.
 */
function parseConnectTarget(text: string): A2AConnectTarget | SlashCommandNotice {
  if (/^\d+$/.test(text)) {
    const port = connectPort(text);
    return port === undefined ? usage(`/a2a connect needs a port from 1 to ${MAX_PORT}`) : { port };
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined && URL_SCHEMES.has(scheme)) {
    return usage('/a2a connect takes no URL');
  }
  const hostPort = HOST_PORT.exec(text);
  if (hostPort) {
    const port = connectPort(hostPort[2]);
    return port === undefined
      ? usage(`/a2a connect needs a port from 1 to ${MAX_PORT} after the host`)
      : { host: hostPort[1], port };
  }
  if (AGENT_KEY.test(text)) return { agent: text };
  return usage('/a2a connect needs a port, a host:port or the name of an a2aAgents entry');
}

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
  if (verb === 'disconnect' && port === undefined) return { disconnect: true };
  if (verb === 'connect') {
    if (port === undefined) return usage('/a2a connect needs a target');
    // Never echoed: a second argument is most likely a token or a header someone tried to pass,
    // and repeating it would put it in the transcript as well as the history.
    if (rest.length > 0) {
      return usage(
        '/a2a connect takes one target; a token or header goes in an a2aAgents entry, never on ' +
          'the command line'
      );
    }
    const target = parseConnectTarget(port);
    return 'title' in target ? target : { connect: { target } };
  }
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
  // Not echoed either: a mistyped `connect` lands here with its target, which may be a token.
  return {
    title: 'Unknown /a2a form',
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

/** A connected peer, as the notices name it. Both fields are already one clean line. */
export interface A2APeerView {
  /** The name from the peer's card. */
  name: string;
  /** The base URL it was reached at. */
  url: string;
}

/** The status notice's peer line. */
function peerLine(peer: A2APeerView | undefined): string {
  return peer
    ? `Connected peer: ${peer.name} at ${peer.url}, reached by the a2a_peer tool. ` +
        '/a2a disconnect disconnects it.'
    : 'No peer connected. /a2a connect <port | host:port | name> connects one.';
}

/** `/a2a` and `/a2a status`: the expose, then the connected peer. */
export function a2aStatusNotice(
  state: A2AExposeState | undefined,
  peer?: A2APeerView
): SlashCommandNotice {
  if (!state) {
    return {
      title: 'Not exposed over A2A',
      lines: [
        'This session is not serving A2A. /a2a expose [port] serves its profile as an A2A agent ' +
          'on 127.0.0.1. A2A support is experimental.',
        peerLine(peer),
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
      peerLine(peer),
    ],
  };
}

/** A successful `/a2a connect`, naming the peer it replaced, if any. */
export function a2aConnectedNotice(
  peer: A2APeerView,
  replaced: A2APeerView | undefined
): SlashCommandNotice {
  return {
    title: `Connected to ${peer.name} at ${peer.url}`,
    lines: [
      ...(replaced ? [`Replaced ${replaced.name} at ${replaced.url}.`] : []),
      'Ask the agent to talk to it: it reaches the peer with the a2a_peer tool. A request from ' +
        `the peer to approve a call on its side comes to your approval prompt, named ${peer.name}.`,
      'A call already running keeps the peer it started with. /a2a disconnect disconnects. A2A ' +
        'support is experimental.',
    ],
  };
}

/** `/a2a connect` that could not reach the peer or read its card. Nothing changed. */
export function a2aConnectFailedNotice(url: string, reason: string): SlashCommandNotice {
  return {
    title: `Could not connect to ${url}`,
    lines: [clip(reason, A2A_FAILURE_COLUMNS), 'The connected peer, if any, is unchanged.'],
    tone: 'warn',
  };
}

/** `/a2a connect` to an agent whose card is not a gth session's. Nothing changed. */
export function a2aNotGthPeerNotice(name: string, url: string): SlashCommandNotice {
  return {
    title: `${name} at ${url} is not a Gaunt Sloth session`,
    lines: [
      'Its card does not offer the caller-approvals extension a Gaunt Sloth session serves, so ' +
        'a request from it to approve a call could not reach your prompt. /a2a connect is for ' +
        'Gaunt Sloth peers; reach another A2A agent through an a2aAgents entry and its own ' +
        'a2a_agent_<id> tool.',
      'The connected peer, if any, is unchanged.',
    ],
    tone: 'warn',
  };
}

/**
 * `/a2a connect <name>` with no such `a2aAgents` entry. Nothing changed. The name is not repeated:
 * a token pasted where a name belongs reads as a name, and the notice reaches the session log.
 * Listing the configured keys is enough to see the mistake.
 */
export function a2aUnknownPeerNotice(known: string[]): SlashCommandNotice {
  return {
    title: 'No a2aAgents entry has that name',
    lines: [
      known.length === 0
        ? 'This profile configures no a2aAgents. Give a port or host:port instead, or add an ' +
          'entry for an https peer or one that needs headers.'
        : `Configured: ${clip(known.join(', '), A2A_FAILURE_COLUMNS)}.`,
      'The connected peer, if any, is unchanged.',
    ],
    tone: 'warn',
  };
}

/** A `/a2a connect` that a later connect or disconnect overtook while it was fetching the card. */
export function a2aConnectSupersededNotice(url: string): SlashCommandNotice {
  return {
    title: `Did not connect to ${url}`,
    lines: ['A later /a2a connect or /a2a disconnect was typed while this one was under way.'],
    tone: 'warn',
  };
}

/** A completed `/a2a disconnect`. */
export function a2aDisconnectedNotice(peer: A2APeerView): SlashCommandNotice {
  return {
    title: `Disconnected from ${peer.name} at ${peer.url}`,
    lines: [
      'The a2a_peer tool answers that no peer is connected until /a2a connect is run again. A ' +
        'call already running finishes with the peer it started with.',
    ],
  };
}

/** `/a2a disconnect` with no peer connected. */
export function a2aNotConnectedNotice(): SlashCommandNotice {
  return { title: 'No peer connected', lines: ['Nothing to disconnect.'] };
}

/** `/a2a connect` or `disconnect` on a surface with no peer tool behind it. */
export function a2aPeerUnavailableNotice(): SlashCommandNotice {
  return {
    title: 'A2A connect is unavailable in this session',
    lines: ['This session has no a2a_peer tool to connect.'],
    tone: 'warn',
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
