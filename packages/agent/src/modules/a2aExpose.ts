/**
 * GS2-123 — the fulfilment of `/a2a`, shared by the readline session and the Ink TUI. One
 * {@link A2AExposeSession} per interactive session owns at most one loopback A2A server, built by
 * GS2-125's `startA2AServerHandle`. See `a2aSlash.ts` for the grammar and the words.
 *
 * ## Lifecycle
 *
 * - **Every exit stops it before the session's runner is cleaned up**: the TUI's `onExit` (which
 *   `/exit` and Ctrl+C reach) and its render-phase `catch`, and readline's `endSession` and outer
 *   `catch`, each call {@link A2AExposeSession.shutdown} first. A crash closes the socket with the
 *   process.
 * - **Never restored.** Nothing about an expose is persisted, so `--resume` cannot re-expose and
 *   `/resume` does not stop one: exposing opens a port and is a deliberate act each session, and
 *   the served conversations live in an in-memory saver of their own, separate from the one being
 *   resumed.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { StatusLevel, type StatusUpdateCallback } from '@gaunt-sloth/core/core/types.js';
import { debugLog } from '@gaunt-sloth/core/utils/debugUtils.js';
import type { SlashCommandNotice } from '#src/modules/slashCommands.js';
import type { ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';
import type {
  A2AServerHandle,
  A2AServerOptions,
  startA2AServerHandle,
} from '#src/modules/apiA2AModule.js';
import {
  a2aAlreadyExposedNotice,
  a2aExposedNotice,
  a2aExposeFailedNotice,
  a2aNotExposedStopNotice,
  a2aPeerUnavailableNotice,
  a2aStartingNotice,
  a2aStatusNotice,
  a2aStoppedNotice,
  type A2AAction,
  type A2AExposeState,
} from '#src/modules/a2aSlash.js';
import type { A2APeerConnection } from '#src/modules/a2aConnect.js';

/**
 * The one host `/a2a expose` binds, whatever `commands.api.host` says. Exposing on a network is
 * `gth api a2a`'s job, with its `publicUrl` and its refusal to bind a non-loopback address without
 * authentication. A command typed into an interactive session should not be the thing that opens
 * this machine to the LAN, so it never reads the host from config.
 */
export const A2A_EXPOSE_HOST = '127.0.0.1';

/**
 * The configuration the exposed agent is served from: this session's resolved config, with
 * `commands.api.a2a.publicUrl` removed so the card names the loopback address actually bound and
 * not a public one this server is not reachable at.
 *
 * **The product decisions below are PROVISIONAL, pending Andrew's ruling** on the GS2-123 design
 * note's open questions. Each is decided here, or at the one call site named, and nowhere else:
 *
 * - **Q1, which conversation a remote message joins: its own.** GS2-125's executor maps each
 *   (caller, contextId) to a thread in its own saver; the human's conversation is never touched.
 *   Decided by serving through `startA2AServerHandle` rather than through the session's runner.
 * - **Q2, a fourth approval mode in which this session's user answers a remote caller's
 *   approvals: no.** `commands.api.a2a.approvalMode` passes through unchanged, so the modes are
 *   GS2-125's three (headless, caller-answered, bypass), and the session's own approval prompt is
 *   never wired to a served runner.
 * - **Q3, whether a loopback expose needs a token by default: no.** Authentication comes from
 *   `commands.api.a2a.token` or `verify` when configured, and otherwise the loopback server runs
 *   without it, as `gth api a2a` does; the expose notice says that any local process can then run
 *   the agent.
 * - **Q5, what is served: a separate agent built from this session's profile, under the `api`
 *   command.** So it binds no shell tool, spawns its own MCP servers, and works in the same
 *   directory as the session.
 */
export function exposeServerConfig(config: GthConfig): GthConfig {
  const api = config.commands?.api;
  if (api?.a2a?.publicUrl === undefined) return config;
  const { publicUrl: _publicUrl, ...a2a } = api.a2a;
  return { ...config, commands: { ...config.commands, api: { ...api, a2a } } };
}

/**
 * Where a served runner's status goes in an interactive session: the debug log, never the
 * console. On the TUI a console write would land over the frame; on readline it would land in the
 * middle of the user's own turn. The model's raw stream is dropped: the remote caller receives it
 * over A2A, and the transcript gets a line per task transition instead.
 */
export const servedStatusToDebugLog: StatusUpdateCallback = (level, message) => {
  if (level === StatusLevel.STREAM) return;
  debugLog(`A2A served agent [${StatusLevel[level] ?? level}]: ${message}`);
};

/** What {@link A2AExposeSession} needs. */
export interface A2AExposeSessionOptions {
  /** The session's resolved config, which the served agent is built from. */
  config: GthConfig;
  /** The server to start. A seam for specs; production loads `startA2AServerHandle` on demand. */
  start?: typeof startA2AServerHandle;
  /**
   * The session's connected peer, which `connect` and `disconnect` are handed to and `status`
   * reports. Without one, those two forms answer that connecting is unavailable.
   */
  peer?: A2APeerConnection;
}

/** One interactive session's `/a2a` state. See the module docs. */
export class A2AExposeSession {
  private readonly config: GthConfig;
  private readonly start: typeof startA2AServerHandle | undefined;
  private readonly peer: A2APeerConnection | undefined;
  private handle: A2AServerHandle | undefined;
  private starting: Promise<void> | undefined;
  private stopping: Promise<unknown> | undefined;
  private closed = false;
  private readonly listeners = new Set<(event: ServedTaskEvent) => void>();

  constructor(options: A2AExposeSessionOptions) {
    this.config = options.config;
    this.start = options.start;
    this.peer = options.peer;
  }

  /** Be told of each served task's transitions. Returns the unsubscribe. */
  subscribe(listener: (event: ServedTaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The running expose, or `undefined`. */
  state(): A2AExposeState | undefined {
    const handle = this.handle;
    if (!handle) return undefined;
    return {
      url: handle.url,
      cardUrl: handle.cardUrl,
      auth: handle.auth,
      approvalMode: handle.approvalMode,
      tasksInFlight: handle.tasksInFlight(),
    };
  }

  /** Fulfil one parsed `/a2a`, resolving with the notice to show. */
  async apply(action: A2AAction): Promise<SlashCommandNotice> {
    if ('expose' in action) return this.expose(action.expose.port);
    if ('stop' in action) return this.stop();
    if ('connect' in action) {
      return this.peer ? this.peer.connect(action.connect.target) : a2aPeerUnavailableNotice();
    }
    if ('disconnect' in action) {
      return this.peer ? this.peer.disconnect() : a2aPeerUnavailableNotice();
    }
    return a2aStatusNotice(this.state(), this.peer?.peer());
  }

  /** `/a2a expose [port]`. Refused while exposed or starting. */
  async expose(port: number): Promise<SlashCommandNotice> {
    if (this.handle) return a2aAlreadyExposedNotice(this.handle.url);
    if (this.starting) return a2aStartingNotice();
    if (this.closed) return a2aExposeFailedNotice('This session is ending.');
    let failure: string | undefined;
    this.starting = (async () => {
      try {
        const start =
          this.start ?? (await import('#src/modules/apiA2AModule.js')).startA2AServerHandle;
        const options: A2AServerOptions = {
          statusCallback: servedStatusToDebugLog,
          onTaskEvent: (event) => this.emit(event),
        };
        /**
         * The exposed agent is a runner of its own, built by the server under the `api` command —
         * never this session's runner. GS2-125's executor would break the session it was handed,
         * three ways and one safety rule (design note F1):
         *
         * - **grants**: it resumes each task's thread with empty grants, and resuming replaces the
         *   runner's session-scoped grants, so every remote task would erase the human's;
         * - **the approval callback**: it clears the callback at the end of every task, which would
         *   unwire this session's own approval prompt;
         * - **interleaving**: resuming refuses while a turn runs, so a remote task and a human turn
         *   could not share one runner;
         * - **provenance**: `chat` and `code` carry the user's provenance and `api` does not, so a
         *   remote message run on this session's runner would be judged by the rater as the user's
         *   own words.
         */
        this.handle = await start(exposeServerConfig(this.config), port, A2A_EXPOSE_HOST, options);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
    if (failure !== undefined) return a2aExposeFailedNotice(failure);
    if (this.closed) {
      // The session ended while the server was starting; `shutdown` waited for this and stops it.
      return a2aExposeFailedNotice('This session is ending.');
    }
    return a2aExposedNotice(this.state()!);
  }

  /** `/a2a stop`: stop serving and say how many tasks were cancelled. */
  async stop(): Promise<SlashCommandNotice> {
    if (this.starting) return a2aStartingNotice();
    const handle = this.handle;
    if (!handle) return a2aNotExposedStopNotice();
    this.handle = undefined;
    const stopping = handle.stop();
    this.stopping = stopping;
    try {
      const { cancelled } = await stopping;
      return a2aStoppedNotice(handle.url, cancelled);
    } finally {
      if (this.stopping === stopping) this.stopping = undefined;
    }
  }

  /**
   * Stop whatever is served, for the session's exit. Waits for an expose still starting, so a
   * server that finishes binding during the exit is stopped too, and for an `/a2a stop` still in
   * progress, so the served runners are released before the session's own runner is cleaned up
   * and the process exits. Idempotent; never throws.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.starting?.catch(() => undefined);
    await this.stopping?.catch(() => undefined);
    const handle = this.handle;
    this.handle = undefined;
    if (!handle) return;
    try {
      await handle.stop();
    } catch (error) {
      debugLog(`A2A expose shutdown: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private emit(event: ServedTaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        debugLog(
          `A2A task event listener: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
}
