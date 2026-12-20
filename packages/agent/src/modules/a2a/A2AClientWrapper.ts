/**
 * Wrapper for A2A (Agent-to-Agent) protocol client.
 * @experimental A2A support is experimental and may change.
 *
 * @module
 */
import {
  Client,
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  type AgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
  type Transport,
} from '@a2a-js/sdk/client';
import { Role, type AgentCard, type Message, type Part, type Task } from '@a2a-js/sdk';
import { debugLog, debugLogError } from '@gaunt-sloth/core/utils/debugUtils.js';
import { v4 as uuidv4 } from 'uuid';

/** The A2A spec's well-known agent-card path. The SDK's resolver needs the full CARD url, whereas
 * {@link A2AClientConfig.agentUrl} is the agent's BASE url — so we append this ourselves and hand
 * the resolver an empty relative path, keeping the fetched card URL byte-identical to what the
 * pre-1.0 `A2AClient` string constructor produced. (Letting the resolver append its own default
 * would resolve the path RELATIVE to the base url, silently dropping a base path segment: for
 * `http://host/a2a` it would fetch `http://host/.well-known/agent-card.json`.) */
const AGENT_CARD_PATH = '.well-known/agent-card.json';

/** Configuration for A2A client */
export interface A2AClientConfig {
  /** Unique identifier for the agent */
  agentId: string;
  /** URL endpoint for the A2A agent */
  agentUrl: string;
  /**
   * GS2-125 — HTTP headers sent on every request to the agent: the card fetch and every
   * transport call. Already RESOLVED values (see `resolveSecretRecord` in core's
   * `config/secretRef.ts`); the wrapper never logs them.
   */
  headers?: Record<string, string>;
  /**
   * GS2-125 — the origins that may receive {@link headers}. Unset, any origin the card names may;
   * see {@link headerOriginPolicy} for the whole rule.
   */
  allowedOrigins?: string[];
}

/**
 * GS2-125 — where an agent's configured headers may be sent (decided 2026-12-11, GS2-125's
 * "Where client headers may go").
 *
 * - **No `https` to `http` downgrade.** When `agentUrl` is `https`, a plain `http` URL never
 *   receives them, whatever `allowedOrigins` says.
 * - **`allowedOrigins` set:** only those origins receive them.
 * - **`allowedOrigins` unset:** any origin does. The card's own host already received the
 *   credential on the card fetch, so an interface the card names on another origin is a
 *   misconfiguration risk rather than a new leak, and refusing it would break the common split of a
 *   card on `example.com` with the endpoint on `a2a.example.com`.
 *
 * Origins compare exactly as `URL.origin` gives them, so `localhost` and `127.0.0.1` are different
 * origins.
 */
export interface HeaderOriginPolicy {
  /** Whether an `allowedOrigins` list was configured. */
  readonly restricted: boolean;
  /** Why `url` may not receive the headers, or `undefined` when it may. */
  refusal(url: URL): string | undefined;
}

/** Build the {@link HeaderOriginPolicy} for one agent. Throws when the list cannot work at all. */
export function headerOriginPolicy(
  agentId: string,
  agentUrl: string,
  allowedOrigins?: string[]
): HeaderOriginPolicy {
  const home = new URL(agentUrl);
  const allowed = allowedOrigins?.map((origin) => new URL(origin).origin);
  const listed = allowed?.join(', ');
  if (allowed && !allowed.includes(home.origin)) {
    // The card itself is fetched from `agentUrl`, so a list without its origin refuses every
    // request. Said once, here, rather than as a refusal on the first fetch.
    throw new Error(
      `a2aAgents "${agentId}": the agentUrl origin ${home.origin} is not in allowedOrigins ` +
        `(${listed}), so its headers could not even be sent to fetch the card. Add it to the list.`
    );
  }
  return {
    restricted: allowed !== undefined,
    refusal(url) {
      if (home.protocol === 'https:' && url.protocol === 'http:') {
        return (
          `${url.origin} is plain http while the agentUrl origin ${home.origin} is https, ` +
          `and the configured headers are never sent over a downgrade`
        );
      }
      if (allowed && !allowed.includes(url.origin)) {
        return `${url.origin} is not in allowedOrigins (${listed}) for the agentUrl origin ${home.origin}`;
      }
      return undefined;
    },
  };
}

/** The statuses `fetch` follows as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** The most redirects one request follows, as `fetch` itself allows. */
const MAX_REDIRECTS = 20;

/**
 * GS2-125 — wrap `fetch` so every request carries `headers`. A configured header REPLACES a
 * same-named header the SDK set, because the configured one is the user's explicit credential.
 * Handles both a URL and a `Request` as the first argument.
 *
 * With a `policy`, a request to a URL the policy refuses is not sent at all.
 *
 * **Redirects are followed here, not by `fetch`**, because `fetch` drops only `Authorization` on a
 * cross-origin redirect and forwards every other header. Measured on Node 24 (GS2-125 Task 2): a
 * 307 from one origin to another arrived without `Authorization` but with `X-Api-Key`, so a key in
 * a custom header would follow a redirect anywhere. Each hop is held to the same rule as the first
 * request: a hop the policy refuses is not followed and the request fails, naming both origins.
 * With no `allowedOrigins` list, a hop to another origin is followed WITHOUT the configured headers,
 * which is what `fetch` already does for `Authorization`, extended to every header the user
 * configured. A caller that asks for `redirect: 'manual'` or `'error'` itself gets exactly that.
 */
export function fetchWithHeaders(
  headers: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
  policy?: HeaderOriginPolicy
): typeof fetch {
  return async (input, init) => {
    const merged = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => merged.set(name, value));
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);

    let url = new URL(input instanceof Request ? input.url : input.toString());
    const firstRefusal = policy?.refusal(url);
    if (firstRefusal) {
      throw new Error(`Refusing to send the configured A2A headers: ${firstRefusal}.`);
    }
    if (init?.redirect === 'manual' || init?.redirect === 'error') {
      return fetchImpl(input, { ...init, headers: merged });
    }

    // The body is read once so a 307/308 can send it again; a stream could not be replayed.
    const request = new Request(input, init);
    let method = request.method;
    let body: ArrayBuffer | undefined =
      request.body === null ? undefined : await request.arrayBuffer();
    for (let hop = 0; ; hop++) {
      const response = await fetchImpl(url, {
        ...init,
        method,
        headers: merged,
        body,
        redirect: 'manual',
      });
      const location = response.headers.get('location');
      if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
      if (hop >= MAX_REDIRECTS) {
        throw new Error(
          `A2A request to ${url.origin} redirected more than ${MAX_REDIRECTS} times.`
        );
      }
      const next = new URL(location, url);
      // As `fetch` does: a redirect to any other scheme (`data:`, `file:`) is a network error, not
      // a response the server gets to forge.
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error(
          `Refusing to follow a redirect from ${url.origin} to a ${next.protocol} URL: only http ` +
            `and https redirects are followed.`
        );
      }
      const refusal = policy?.refusal(next);
      if (refusal) {
        throw new Error(
          `Refusing to follow a redirect from ${url.origin} to ${next.origin}: ${refusal}.`
        );
      }
      if (next.origin !== url.origin && !policy?.restricted) {
        for (const name of Object.keys(headers)) merged.delete(name);
      }
      // As `fetch` does: 303 always becomes a GET, and so does a POST answered with 301 or 302.
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === 'POST')
      ) {
        method = 'GET';
        body = undefined;
        merged.delete('content-type');
        merged.delete('content-length');
      }
      await response.body?.cancel();
      url = next;
    }
  };
}

/**
 * GS2-125 — check a resolved card against the header policy: every interface it names must be one
 * the configured headers may go to, or the card is refused with both origins named. Only applied
 * when headers are configured, since the rule is about where they go.
 */
export function checkCardOrigins(
  agentId: string,
  card: AgentCard,
  policy: HeaderOriginPolicy
): AgentCard {
  for (const face of card.supportedInterfaces ?? []) {
    if (!URL.canParse(face.url)) {
      throw new Error(
        `a2aAgents "${agentId}": refusing the agent card, because an interface URL does not parse.`
      );
    }
    const refusal = policy.refusal(new URL(face.url));
    if (refusal) {
      throw new Error(
        `a2aAgents "${agentId}": refusing the agent card, because its interface at ${refusal}.`
      );
    }
  }
  return card;
}

/**
 * GS2-76 — configuration for an A2A client over a transport the caller already holds, such as the
 * in-process transport a subagent is reached through (`InProcessTransport`). No card is fetched:
 * the caller supplies the card the transport serves, so one client contract covers external
 * agents (by url) and internal subagents (by transport) alike.
 */
export interface A2ATransportClientConfig {
  /** Unique identifier for the agent */
  agentId: string;
  /** The transport every call goes through. */
  transport: Transport;
  /** The agent's card, as the client's capability source (streaming, push, extended card). */
  agentCard: AgentCard;
}

/**
 * A single A2A turn's result with its conversation-continuity handles (BATCH-14). Unlike the
 * text-only {@link A2AClientWrapper.sendMessage}, this carries the `contextId`/`taskId` the server
 * returned so a caller can thread them into follow-up turns (an ADK agent keeps conversational
 * context by `contextId`). Both are optional because a response may be a bare `Message` (which
 * carries them only optionally) or a `Task` (which always carries `contextId`, and `id` as the
 * taskId).
 */
export interface A2AMessageResult {
  /** The agent's answer text, extracted from the response's text parts. */
  text: string;
  /** The A2A context id to thread into subsequent turns for conversational continuity. */
  contextId?: string;
  /** The A2A task id, when the response was a Task (`Task.id`) or a task-scoped Message. */
  taskId?: string;
}

/** Optional conversation-continuity handles to attach to an outgoing A2A message (BATCH-14). */
export interface A2ASendContext {
  contextId?: string;
  taskId?: string;
}

/**
 * Wrapper around the A2A SDK client for communicating with external agents.
 * @experimental
 */
export class A2AClientWrapper {
  private clientPromise: Promise<Client>;
  /** Where the agent is reached, for log lines: its url, or the transport's protocol name. */
  private readonly endpoint: string;
  private readonly agentId: string;

  constructor(config: A2AClientConfig | A2ATransportClientConfig) {
    this.agentId = config.agentId;
    if ('transport' in config) {
      // GS2-76 — the SDK's own `Client` over the given transport: no card fetch, no factory.
      this.endpoint = `${config.transport.protocolName} transport`;
      this.clientPromise = Promise.resolve(new Client(config.transport, config.agentCard));
      return;
    }
    this.endpoint = config.agentUrl;
    // `@a2a-js/sdk` 1.0 removed the `A2AClient` class outright; a client is now built by a
    // `ClientFactory` from the agent card. `legacyCompat` is enabled on the card resolver AND on
    // every transport factory so we keep talking to agents still on protocol v0.3 — which is what
    // Google ADK agents (our only real A2A peer today, see evals/adk/) currently speak. With it
    // on, the resolver detects a v0.3-shaped card, translates it to the v1.0 model and stamps each
    // synthesized interface `protocolVersion: '0.3'`, and the matching factory then instantiates
    // the v0.3 wire transport. A v1.0 agent is served by the native transports unchanged, so this
    // wrapper speaks to both.
    //
    // GS2-125 — configured headers reach the wire through ONE fetch wrapper handed to the card
    // resolver and to both transport factories (which forward it to the v0.3 transports too), so
    // the card fetch is authenticated as well as the calls. With no headers no `fetchImpl` is
    // passed at all, leaving the SDK's own fetch path untouched.
    //
    // The same wrapper holds every request, redirects included, to the header origin policy, and
    // the card resolver is wrapped so a card naming an interface the headers may not reach is
    // refused before a transport is chosen (see `headerOriginPolicy`). None of it applies with no
    // headers, because the rule is about where they go.
    const headers = config.headers ?? {};
    const hasHeaders = Object.keys(headers).length > 0;
    const policy = hasHeaders
      ? headerOriginPolicy(config.agentId, config.agentUrl, config.allowedOrigins)
      : undefined;
    const fetchOption = hasHeaders ? { fetchImpl: fetchWithHeaders(headers, fetch, policy) } : {};
    const legacyCompat = { enabled: true };
    const baseResolver = new DefaultAgentCardResolver({ legacyCompat, ...fetchOption });
    const agentId = config.agentId;
    const cardResolver: AgentCardResolver = policy
      ? {
          resolve: async (baseUrl, path) =>
            checkCardOrigins(agentId, await baseResolver.resolve(baseUrl, path), policy),
          normalizeAgentCard: (card) =>
            checkCardOrigins(agentId, baseResolver.normalizeAgentCard(card), policy),
        }
      : baseResolver;
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        cardResolver,
        transports: [
          new JsonRpcTransportFactory({ legacyCompat, ...fetchOption }),
          new RestTransportFactory({ legacyCompat, ...fetchOption }),
        ],
      })
    );
    // Client construction is async (it fetches the card), so we hold the promise and await it per
    // send. Empty path = "the base url IS the card url" — see AGENT_CARD_PATH.
    const cardUrl = `${config.agentUrl.replace(/\/+$/, '')}/${AGENT_CARD_PATH}`;
    this.clientPromise = factory.createFromUrl(cardUrl, '');
    // Guard against an unhandled rejection if the wrapper is constructed but never used; real
    // callers still observe the rejection when they await `clientPromise` inside a send method.
    void this.clientPromise.catch(() => undefined);
  }

  /**
   * Sends a message to the A2A agent and returns the response.
   * @param messageText - The message to send to the agent
   * @returns The agent's response as a string
   */
  async sendMessage(messageText: string): Promise<string> {
    debugLog(`Sending message to A2A agent ${this.agentId} at ${this.endpoint}: ${messageText}`);
    try {
      const client = await this.clientPromise;
      const result = await client.sendMessage(
        A2AClientWrapper.buildSendRequest(messageText, uuidv4())
      );

      debugLog(`Received response from A2A agent: ${JSON.stringify(result)}`);

      return A2AClientWrapper.extractResult(result).text;
    } catch (error) {
      debugLogError('Error sending message to A2A agent', error);
      throw error;
    }
  }

  /**
   * BATCH-14 — send one message and return its text ALONG WITH the A2A `contextId`/`taskId` needed to
   * thread a multi-turn conversation. Reads the real `@a2a-js/sdk` result shapes rather than a
   * loose envelope:
   *
   * - A **Message** result carries its text in `parts` and `contextId`/`taskId` directly (both
   *   optional, and empty-string when absent in the v1.0 proto model).
   * - A **Task** result — what Google ADK agents commonly return — carries text in
   *   `status.message.parts` (falling back to the last artifact's parts), `contextId` (required), and
   *   the taskId as `Task.id`.
   *
   * `context.contextId`/`taskId` are attached to the OUTGOING message only when defined, so a
   * first-turn send stays byte-identical to a contextless one.
   *
   * @param messageText - The message to send to the agent.
   * @param context - Optional context/task ids to continue an existing conversation.
   * @returns The agent's text answer plus the context/task ids from its response.
   */
  async sendMessageWithContext(
    messageText: string,
    context?: A2ASendContext
  ): Promise<A2AMessageResult> {
    debugLog(
      `Sending message (with context) to A2A agent ${this.agentId} at ` +
        `${this.endpoint}: ${messageText}` +
        (context?.contextId ? ` [contextId=${context.contextId}]` : '')
    );
    try {
      const client = await this.clientPromise;
      const result = await client.sendMessage(
        A2AClientWrapper.buildSendRequest(messageText, uuidv4(), context)
      );

      debugLog(`Received response from A2A agent: ${JSON.stringify(result)}`);

      return A2AClientWrapper.extractResult(result);
    } catch (error) {
      debugLogError('Error sending message (with context) to A2A agent', error);
      throw error;
    }
  }

  /**
   * GS2-125 — send one message and return the raw result, for the caller-approvals exchange (see
   * `callerApprovals.ts`): a `Task` parked at `INPUT_REQUIRED` is the case the caller reads.
   *
   * @param parts - The message's parts: the task's text, or a follow-up's `decisions` data part.
   * @param options.extensions - The extension URIs the message names (the opt-in).
   * @param options.taskId - The task a follow-up answers; with `contextId`, both from that task.
   */
  async sendRaw(
    parts: Part[],
    options: { extensions?: string[]; taskId?: string; contextId?: string } = {}
  ): Promise<Message | Task> {
    const client = await this.clientPromise;
    const message: Message = {
      messageId: uuidv4(),
      contextId: options.contextId ?? '',
      taskId: options.taskId ?? '',
      role: Role.ROLE_USER,
      parts,
      metadata: undefined,
      extensions: options.extensions ?? [],
      referenceTaskIds: [],
    };
    const result = await client.sendMessage({
      tenant: '',
      message,
      configuration: undefined,
      metadata: undefined,
    });
    return result as Message | Task;
  }

  /**
   * GS2-123 — the agent's card, as the client resolved it. Fetching the card is the first thing a
   * url-built client does, so this is also how `/a2a connect` learns whether the agent is there
   * at all: it rejects when the card could not be fetched or was refused.
   */
  async agentCard(): Promise<AgentCard> {
    const client = await this.clientPromise;
    return client.getAgentCard();
  }

  /** The text of a result, as {@link sendMessage} reports it. */
  static resultText(result: Message | Task): string {
    return A2AClientWrapper.extractResult(result).text;
  }

  /** Build the outgoing `SendMessageRequest`. The v1.0 data model is generated from the A2A
   * protobufs, so every field is required rather than optional: `role` is the numeric {@link Role}
   * enum (not `'user'`), a text part is `{ content: { $case: 'text', value } }` (not
   * `{ kind: 'text', text }`), and the continuity handles are empty strings rather than absent
   * when there is no conversation to continue. */
  private static buildSendRequest(
    messageText: string,
    messageId: string,
    context?: A2ASendContext
  ) {
    const message: Message = {
      messageId,
      contextId: context?.contextId ?? '',
      taskId: context?.taskId ?? '',
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text', value: messageText },
          metadata: undefined,
          filename: '',
          mediaType: 'text/plain',
        },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
    return { tenant: '', message, configuration: undefined, metadata: undefined };
  }

  /** Normalize a `Message | Task` A2A result into text + continuity handles (BATCH-14). Static +
   * tolerant of missing optional fields so it can be reused and unit-tested directly. */
  private static extractResult(result: Message | Task): A2AMessageResult {
    if (A2AClientWrapper.isTask(result)) {
      const statusParts = result.status?.message?.parts;
      const artifactParts = result.artifacts?.[result.artifacts.length - 1]?.parts;
      const text =
        A2AClientWrapper.extractText(statusParts ?? artifactParts) || JSON.stringify(result);
      return {
        text,
        contextId: result.contextId || undefined,
        taskId: result.id || undefined,
      };
    }
    const text = A2AClientWrapper.extractText(result?.parts) || JSON.stringify(result);
    // The proto model uses '' (not undefined) for an absent id; normalize back to undefined so a
    // caller can't thread an empty handle into the next turn.
    return {
      text,
      contextId: result?.contextId || undefined,
      taskId: result?.taskId || undefined,
    };
  }

  /** v1.0 dropped the `kind` discriminator that told a Message from a Task, so discriminate
   * structurally: `messageId` is required on every Message and never present on a Task. */
  private static isTask(result: Message | Task): result is Task {
    return typeof (result as Message)?.messageId !== 'string';
  }

  /** Concatenate the text of every {@link https://github.com/a2aproject/A2A TextPart} in `parts`
   * (ignoring file/data parts), or `''` when there is no text part. */
  private static extractText(parts: Part[] | undefined): string {
    if (!parts || parts.length === 0) return '';
    return parts
      .filter((part) => part?.content?.$case === 'text')
      .map((part) => part.content?.value as string)
      .join('\n');
  }
}
