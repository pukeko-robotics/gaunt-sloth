/**
 * GS2-123 — the fulfilment of `/a2a connect` and `/a2a disconnect`, shared by the readline session
 * and the Ink TUI through `A2AExposeSession`. One {@link A2APeerConnection} per interactive session
 * owns the {@link A2APeerSlot} that session's `a2a_peer` tool reads (`A2APeerTool.ts`).
 *
 * ## What a connect does
 *
 * It builds an `A2AClientWrapper` for the target, fetches the agent's card, and only then fills the
 * slot, so a bad target, an unreachable agent or a card that is not a gth session's leaves the slot
 * as it was. A configured `a2aAgents` entry, named by its key, is the only route to `https` and to
 * headers: its headers are resolved here through the shared secret resolver, as `getA2ATools` does,
 * and its `allowedOrigins` go to the client unchanged.
 *
 * ## Lifecycle
 *
 * A connected peer is this session's state and nothing else: it is not written anywhere, so
 * `--resume` starts with no peer, and `/resume` keeps the one connected, as it keeps an expose,
 * because the peer is not part of either conversation.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import type { AgentCard } from '@a2a-js/sdk';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { resolveSecretRecord } from '@gaunt-sloth/core/config/secretRef.js';
import { neutralizeToOneLine } from '@gaunt-sloth/core/core/shell/framing.js';
import type { SlashCommandNotice } from '#src/modules/slashCommands.js';
import { A2AClientWrapper, type A2AClientConfig } from '#src/modules/a2a/A2AClientWrapper.js';
import { CALLER_APPROVALS_EXTENSION_URI } from '#src/modules/a2a/callerApprovals.js';
import { A2APeerSlot, A2A_PEER_TOOL_NAME, type A2APeer } from '#src/tools/A2APeerTool.js';
import {
  a2aConnectedNotice,
  a2aConnectFailedNotice,
  a2aConnectSupersededNotice,
  a2aDisconnectedNotice,
  a2aNotConnectedNotice,
  a2aNotGthPeerNotice,
  a2aUnknownPeerNotice,
  type A2AConnectTarget,
  type A2APeerView,
} from '#src/modules/a2aSlash.js';

/** The host a bare port connects to. */
export const A2A_CONNECT_LOOPBACK_HOST = '127.0.0.1';

/** How long a connect waits for the agent's card before giving up. */
export const A2A_CONNECT_TIMEOUT_MS = 10_000;

/** How much of a card's name the notices and the approval prompt show. */
const PEER_NAME_COLUMNS = 60;

/** The client a connect builds: enough to read the card and for `a2a_peer` to call it. */
export type A2APeerClient = Pick<A2AClientWrapper, 'agentCard' | 'sendMessage' | 'sendRaw'>;

/** What {@link A2APeerConnection} needs. */
export interface A2APeerConnectionOptions {
  /** The session's resolved config, where `a2aAgents` entries are looked up. */
  config: GthConfig;
  /** The slot to fill. Defaults to a new one; the surface hands the same one to the resolvers. */
  slot?: A2APeerSlot;
  /** A seam for specs; production builds an `A2AClientWrapper`. */
  createClient?: (config: A2AClientConfig) => A2APeerClient;
  /** A seam for specs; production uses {@link A2A_CONNECT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Whether a card is a gth session's: it offers the caller-approvals extension gth serves. */
export function isGthPeerCard(card: AgentCard): boolean {
  return (card.capabilities?.extensions ?? []).some(
    (extension) => extension?.uri === CALLER_APPROVALS_EXTENSION_URI
  );
}

/** The card's name as one clean, clipped line, or the URL's host when the card names nothing. */
function peerName(card: AgentCard, url: string): string {
  const name = neutralizeToOneLine(card.name ?? '').trim();
  if (name.length === 0) return new URL(url).host;
  return name.length > PEER_NAME_COLUMNS ? `${name.slice(0, PEER_NAME_COLUMNS - 1)}…` : name;
}

/** An error's message, with its cause when it has one (`fetch failed` says little alone). */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  const causeText = cause instanceof Error ? cause.message : undefined;
  return causeText && !error.message.includes(causeText)
    ? `${error.message}: ${causeText}`
    : error.message;
}

/** The view of a peer the notices print. */
function view(peer: A2APeer): A2APeerView {
  return { name: peer.name, url: peer.url };
}

/** One interactive session's connected peer. See the module docs. */
export class A2APeerConnection {
  /** The slot the session's `a2a_peer` reads. */
  readonly slot: A2APeerSlot;
  private readonly config: GthConfig;
  private readonly createClient: (config: A2AClientConfig) => A2APeerClient;
  private readonly timeoutMs: number;
  /** Bumped by every connect and disconnect, so a slow connect cannot undo a later command. */
  private generation = 0;

  constructor(options: A2APeerConnectionOptions) {
    this.config = options.config;
    this.slot = options.slot ?? new A2APeerSlot();
    this.createClient = options.createClient ?? ((config) => new A2AClientWrapper(config));
    this.timeoutMs = options.timeoutMs ?? A2A_CONNECT_TIMEOUT_MS;
  }

  /** The connected peer, as the notices name it, or `undefined`. */
  peer(): A2APeerView | undefined {
    const peer = this.slot.current();
    return peer ? view(peer) : undefined;
  }

  /** `/a2a connect <target>`. Fills the slot only once the peer's card has been read and checked. */
  async connect(target: A2AConnectTarget): Promise<SlashCommandNotice> {
    const generation = ++this.generation;
    let clientConfig: A2AClientConfig;
    if ('agent' in target) {
      const entries = this.config.a2aAgents ?? {};
      const entry = Object.hasOwn(entries, target.agent) ? entries[target.agent] : undefined;
      if (!entry) return a2aUnknownPeerNotice(target.agent, Object.keys(entries));
      if (typeof entry.agentUrl !== 'string' || entry.agentUrl.length === 0) {
        return a2aConnectFailedNotice(
          `a2aAgents.${target.agent}`,
          `a2aAgents.${target.agent}.agentUrl must be set.`
        );
      }
      try {
        clientConfig = {
          agentId: entry.agentId || target.agent,
          agentUrl: entry.agentUrl,
          ...(entry.headers
            ? {
                headers: await resolveSecretRecord(entry.headers, {
                  labelPrefix: `a2aAgents.${target.agent}.headers`,
                }),
              }
            : {}),
          ...(entry.allowedOrigins ? { allowedOrigins: entry.allowedOrigins } : {}),
        };
      } catch (error) {
        // The resolver names the reference, never the value.
        return a2aConnectFailedNotice(entry.agentUrl, reasonOf(error));
      }
    } else {
      const host = 'host' in target ? target.host : A2A_CONNECT_LOOPBACK_HOST;
      clientConfig = { agentId: A2A_PEER_TOOL_NAME, agentUrl: `http://${host}:${target.port}` };
    }
    const url = clientConfig.agentUrl;

    let client: A2APeerClient;
    let card: AgentCard;
    try {
      // The constructor can throw: an `allowedOrigins` list that leaves out the agent's own origin.
      client = this.createClient(clientConfig);
      card = await this.withTimeout(client.agentCard(), url);
    } catch (error) {
      return a2aConnectFailedNotice(url, reasonOf(error));
    }
    if (generation !== this.generation) return a2aConnectSupersededNotice(url);
    const name = peerName(card, url);
    if (!isGthPeerCard(card)) return a2aNotGthPeerNotice(name, url);

    const peer: A2APeer = { name, url, client };
    const replaced = this.slot.set(peer);
    return a2aConnectedNotice(view(peer), replaced ? view(replaced) : undefined);
  }

  /** `/a2a disconnect`. */
  disconnect(): SlashCommandNotice {
    this.generation++;
    const previous = this.slot.clear();
    return previous ? a2aDisconnectedNotice(view(previous)) : a2aNotConnectedNotice();
  }

  private withTimeout<T>(promise: Promise<T>, url: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(`${url} did not answer with an agent card within ${this.timeoutMs / 1000} s.`)
          ),
        this.timeoutMs
      );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
}
