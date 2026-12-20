/**
 * GS2-125 — `gth api a2a`: the gaunt-sloth agent served as an A2A 1.0 endpoint.
 *
 * ## Routes
 *
 * - `GET /.well-known/agent-card.json` — the card. Public, as A2A expects: a caller reads it to
 *   learn how to authenticate.
 * - `/a2a/jsonrpc` — the JSON-RPC binding (`JSONRPC`).
 * - `/a2a/rest` — the HTTP+JSON binding (`HTTP+JSON`).
 *
 * The card's `supportedInterfaces` name those two, at the address the socket actually bound (or
 * `commands.api.a2a.publicUrl`), whatever a configured `agentCard` says: a card naming any other
 * URL would send callers somewhere this server is not.
 *
 * Both protocol versions are served on the same URLs. A request is v0.3 when its `A2A-Version`
 * header is absent or 0.x, as the SDK decides it: the card route then returns the v0.3 card and
 * the bindings run the SDK's v0.3 compat layer, so a v0.3 caller such as an ADK agent can call gth.
 *
 * ## Access control, in the order a request meets it
 *
 * Everything under `/a2a` passes one middleware before the SDK sees the request, so both bindings
 * are covered by the same check and neither can be reached around it.
 *
 * 1. **Authentication.** `commands.api.a2a.token` (a bearer token, compared in constant time) or a
 *    `verify` hook from a JS/TS config, never both. Missing or wrong: 401. With neither, the server
 *    runs only on a loopback address.
 * 2. **Authorization.** An optional `authorize({ principal, request })` hook. Anything but `true`
 *    refuses the request with 403, so no task starts and no message is accepted.
 *
 * Express middleware rather than the SDK's `UserBuilder`, because a `UserBuilder` runs inside the
 * SDK's handler, after the body is parsed and with no way to answer 401: an unauthenticated caller
 * would reach the SDK as an anonymous user. The principal is handed on to the SDK's `UserBuilder`
 * afterwards, so tasks are still scoped per caller.
 *
 * ## Binding
 *
 * Loopback by default, like `api ag-ui`. A bind that is not loopback needs authentication, checked
 * twice: on the requested host before binding, and on the bound address after, because a hostname
 * can resolve to anything. A wildcard bind also needs `publicUrl`, since `http://0.0.0.0:…` in a
 * card reaches nothing.
 *
 * ## How the agent runs
 *
 * One `GthAgentRunner` per principal, built under the `api` command with `answersApprovals: true`
 * (see `GthAgentInitOptions.answersApprovals` for why that is an option and not a new command).
 * The first is built at startup, so a broken configuration fails then. Runs go through
 * `GthServedExecutor`, where the approval modes, cancel, streaming and the thread mapping are
 * described. A `gth_subagent` child inherits `answersApprovals`, so its gated calls are lifted to
 * the runner and answered the same way as the agent's own.
 *
 * `approvalMode: 'bypass'` is refused at startup without `token` or `verify`, and so, since a
 * non-loopback bind needs one of them anyway, on any bind without authentication.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import { AgentCard } from '@a2a-js/sdk';
import { DefaultRequestHandler, InMemoryTaskStore, UnauthenticatedUser } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express';
import { MemorySaver } from '@langchain/langgraph';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type { AgentCardConfig } from '@gaunt-sloth/core/config/schema.js';
import type {
  A2APrincipal,
  A2AServerConfig,
  A2AServerRequest,
} from '@gaunt-sloth/core/config/types.js';
import { resolveSecretValue } from '@gaunt-sloth/core/config/secretRef.js';
import { GthAgentRunner } from '@gaunt-sloth/core/core/GthAgentRunner.js';
import {
  defaultStatusCallback,
  displayError,
  displayInfo,
  displayWarning,
} from '@gaunt-sloth/core/utils/consoleUtils.js';
import { createResolvers } from '#src/resolvers.js';
import { runInServedOutputScope } from '@gaunt-sloth/core/core/servedOutputScope.js';
import { GthServedExecutor, type ServedTaskEvent } from '#src/modules/a2a/servedExecutor.js';
import { StatusLevel, type StatusUpdateCallback } from '@gaunt-sloth/core/core/types.js';
import { CALLER_APPROVALS_EXTENSION } from '#src/modules/a2a/callerApprovals.js';
import { SYNTHESISED_AGENT_CARD_VERSION, toSdkAgentCard } from '#src/modules/a2a/agentCard.js';
import {
  DEFAULT_API_HOST,
  formatUrlHost,
  isLoopbackAddress,
  wildcardFamilyOf,
} from '#src/modules/serverAddress.js';

/** The command a served agent is built under. See the module docs. */
export const A2A_AGENT_COMMAND = 'api';

/** Where the card is served. */
export const A2A_AGENT_CARD_PATH = '/.well-known/agent-card.json';
/** Where the JSON-RPC binding is mounted. */
export const A2A_JSONRPC_PATH = '/a2a/jsonrpc';
/** Where the HTTP+JSON binding is mounted. */
export const A2A_REST_PATH = '/a2a/rest';

/** The scheme name the card declares for the built-in bearer token. */
export const A2A_BEARER_SCHEME_NAME = 'bearer';

/** The largest request body the hooks path reads, as the SDK's own `express.json()` allows. */
const HOOK_BODY_LIMIT = '100kb';

/** How the server authenticates, decided once at startup. */
type ServerAuth =
  | { kind: 'none' }
  | { kind: 'bearer'; digest: Buffer }
  | { kind: 'verify'; verify: NonNullable<A2AServerConfig['verify']> };

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Is the REQUESTED host one only this machine can reach? Loopback literals and `localhost`. Used
 * before binding; the bound address is checked again afterwards with {@link isLoopbackAddress}.
 */
function isLoopbackHostName(host: string): boolean {
  return host.toLowerCase() === 'localhost' || isLoopbackAddress(host);
}

/**
 * Does an `A2A-Version` header ask for the v0.3 protocol? The SDK's own rule: an absent or empty
 * header means 0.3, and so does any version from 0.3 up to, not including, 1.0.
 */
function isLegacyVersionHeader(value: string | undefined): boolean {
  const version = value?.trim() ?? '';
  if (version === '') return true;
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  return Number(match[1]) === 0 && Number(match[2]) >= 3;
}

/** Resolve `commands.api.a2a`'s authentication into a {@link ServerAuth}, or throw. */
async function resolveServerAuth(a2a: A2AServerConfig): Promise<ServerAuth> {
  if (a2a.token !== undefined && a2a.verify !== undefined) {
    // Two authenticators would need a rule for which one decides, and either rule surprises
    // someone: a token that also passes, or a verifier the token quietly skips. One at a time.
    throw new Error(
      'commands.api.a2a sets both token and verify. Use one: the bearer token, or a verify hook ' +
        'that checks whatever the caller presents (it can check a token too).'
    );
  }
  if (a2a.verify !== undefined) {
    if (typeof a2a.verify !== 'function') {
      throw new Error('commands.api.a2a.verify must be a function, set from a JS or TS config.');
    }
    // The card must declare what the server enforces. Without schemes it would tell callers no
    // authentication is needed, and every one of them would then be refused.
    if (Object.keys(a2a.securitySchemes ?? {}).length === 0) {
      throw new Error(
        'commands.api.a2a.verify is set but commands.api.a2a.securitySchemes is not, so the agent ' +
          'card would declare no authentication while every unauthenticated request is refused. ' +
          'Declare the scheme your verify hook checks.'
      );
    }
    return { kind: 'verify', verify: a2a.verify };
  }
  if (a2a.token !== undefined) {
    const token = await resolveSecretValue(a2a.token, { label: 'commands.api.a2a.token' });
    if (token.trim().length === 0) {
      throw new Error('commands.api.a2a.token is empty, and an empty token would admit anyone.');
    }
    return { kind: 'bearer', digest: sha256(token) };
  }
  return { kind: 'none' };
}

/** The `Bearer` credential of a request, or `undefined`. */
function presentedBearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer +(\S+) *$/i.exec(header);
  return match?.[1];
}

/**
 * Compare a presented token with the configured one in constant time. Both sides are hashed
 * first, so the comparison is over equal lengths and the token's length does not leak either.
 */
function bearerMatches(presented: string | undefined, digest: Buffer): boolean {
  if (presented === undefined) return false;
  return timingSafeEqual(sha256(presented), digest);
}

/** What the hooks see of a request. */
function hookRequest(req: Request, rawBody: Buffer | undefined): A2AServerRequest {
  return {
    method: req.method,
    path: req.originalUrl.split('?')[0],
    headers: { ...req.headers },
    body: req.body,
    rawBody,
    remoteAddress: req.socket.remoteAddress,
  };
}

/** Read the whole body as bytes, and parse it as JSON for the SDK, which then skips its parse. */
const readRawBody = express.raw({ type: () => true, limit: HOOK_BODY_LIMIT });

/**
 * The access middleware in front of both bindings. See the module docs for the order.
 *
 * The hooks get the body, raw and parsed, because a verifier may check a signature over it and an
 * authorizer may decide by the method called. So with a hook configured, this middleware reads the
 * body itself and leaves the parsed value on `req.body`; the SDK's own `express.json()` sees a
 * finished request and skips. A body that is not JSON is left `undefined`, and the SDK refuses the
 * request as malformed. Without hooks the body is not touched here.
 */
function accessMiddleware(
  auth: ServerAuth,
  authorize: A2AServerConfig['authorize'],
  principals: WeakMap<Request, A2APrincipal>,
  warn: (message: string) => void
): RequestHandler {
  const needsBody = auth.kind === 'verify' || authorize !== undefined;
  const unauthorized = (res: Response, bearer: boolean) => {
    if (bearer) res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ error: 'Unauthorized' });
  };

  const decide = async (req: Request, res: Response, next: NextFunction, rawBody?: Buffer) => {
    let principal: A2APrincipal;
    const request = needsBody ? hookRequest(req, rawBody) : undefined;
    if (auth.kind === 'bearer') {
      // Checked once, on entry below, before any body is read.
      principal = { id: 'bearer-token' };
    } else if (auth.kind === 'verify') {
      try {
        const verdict = await auth.verify(request!);
        // An empty id is refused, not read as anonymous: conversations are keyed by it.
        if (
          !verdict ||
          typeof verdict.principal?.id !== 'string' ||
          verdict.principal.id.length === 0
        ) {
          return unauthorized(res, false);
        }
        principal = verdict.principal;
      } catch (error) {
        warn(`A2A verify hook threw, so the request was refused: ${errorText(error)}`);
        return unauthorized(res, false);
      }
    } else {
      principal = { id: 'anonymous' };
    }

    if (authorize) {
      let allowed = false;
      try {
        allowed = (await authorize({ principal, request: request! })) === true;
      } catch (error) {
        warn(`A2A authorize hook threw, so the request was refused: ${errorText(error)}`);
      }
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
    }
    principals.set(req, principal);
    next();
  };

  return (req, res, next) => {
    // The bearer check needs only the headers, so an unauthenticated caller's body is never read.
    if (auth.kind === 'bearer' && !bearerMatches(presentedBearer(req), auth.digest)) {
      return unauthorized(res, true);
    }
    if (!needsBody) {
      void decide(req, res, next).catch(next);
      return;
    }
    readRawBody(req, res, (error?: unknown) => {
      if (error) return next(error);
      const raw = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;
      req.body = undefined;
      if (raw) {
        try {
          req.body = JSON.parse(raw.toString('utf8'));
        } catch {
          // Left undefined: the SDK answers a missing body in its own error shape.
        }
      }
      void decide(req, res, next, raw).catch(next);
    });
  };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The served card: the configured `agentCard` when there is one, otherwise a synthesised one, with
 * the interfaces, capabilities and security this server actually has.
 */
export function buildServedAgentCard(
  config: GthConfig,
  baseUrl: string,
  auth: 'none' | 'bearer' | 'verify',
  a2a: A2AServerConfig = {}
): AgentCard {
  const description = 'A Gaunt Sloth agent served over A2A.';
  const base: AgentCardConfig = config.agentCard ?? {
    name: 'Gaunt Sloth',
    description,
    version: SYNTHESISED_AGENT_CARD_VERSION,
    supportedInterfaces: [],
    capabilities: {},
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'gaunt-sloth', name: 'Gaunt Sloth', description, tags: ['general'] }],
  };
  const card: AgentCardConfig = {
    ...base,
    // v1.0 first, so a v1.0 client picks a v1.0 interface. The v0.3 entries are the same URLs: the
    // SDK routes a request by its `A2A-Version` header (absent means 0.3), and its compat layer
    // requires the card to declare a v0.3 interface before it will serve one.
    supportedInterfaces: [
      { url: `${baseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: `${baseUrl}${A2A_REST_PATH}`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      { url: `${baseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
      { url: `${baseUrl}${A2A_REST_PATH}`, protocolBinding: 'HTTP+JSON', protocolVersion: '0.3' },
    ],
    // Streaming is served by the SDK from the executor's events. The one extension is the opt-in
    // for answering a task's own approvals (see `callerApprovals.ts`).
    capabilities: { streaming: true, extensions: [{ ...CALLER_APPROVALS_EXTENSION }] },
  };
  delete card.securitySchemes;
  delete card.securityRequirements;
  if (auth === 'bearer') {
    card.securitySchemes = {
      [A2A_BEARER_SCHEME_NAME]: { httpAuthSecurityScheme: { scheme: 'Bearer' } },
    };
    card.securityRequirements = [{ schemes: { [A2A_BEARER_SCHEME_NAME]: { list: [] } } }];
  } else if (auth === 'verify') {
    if (a2a.securitySchemes) card.securitySchemes = a2a.securitySchemes;
    if (a2a.securityRequirements) card.securityRequirements = a2a.securityRequirements;
  }
  return toSdkAgentCard(card);
}

/**
 * GS2-123 — what a caller embedding the server can change. `gth api a2a` passes none of these and
 * behaves exactly as it does without them.
 *
 * @experimental A2A support is experimental and may change.
 */
export interface A2AServerOptions {
  /**
   * Where the served runners' status and the server's own lines go, instead of the console. An
   * interactive session passes one, because a served agent writing to stdout would scribble over
   * the TUI's frame or the readline prompt. The runners' raw model stream arrives here too, at
   * `StatusLevel.STREAM`; the caller of the task receives it over A2A already.
   *
   * Passing one also says that the server shares its process with a session it does not belong
   * to, so everything else the served agent produces is kept off that session too: the resolvers'
   * MCP lines, a gate profile's announcement, its tools' live output and `gth_status_update`, and
   * the process-wide display and crash state the session's own runner registered. Without one
   * (`gth api a2a`), the server is the only agent in its process and prints as it always has.
   */
  statusCallback?: StatusUpdateCallback;
  /** Told of each served task's transitions. See {@link ServedTaskEvent}. */
  onTaskEvent?: (event: ServedTaskEvent) => void;
}

/**
 * GS2-123 — a running A2A server, with what an embedding caller needs to report and stop it.
 *
 * @experimental A2A support is experimental and may change.
 */
export interface A2AServerHandle {
  readonly server: Server;
  /** The address the socket bound, as a URL. */
  readonly url: string;
  /** Where the agent card is served (under `publicUrl` when one is configured). */
  readonly cardUrl: string;
  /** How requests authenticate. */
  readonly auth: 'none' | 'bearer' | 'verify';
  /** `commands.api.a2a.approvalMode`, `headless` when unset. */
  readonly approvalMode: 'headless' | 'bypass';
  /** Tasks accepted and not yet ended: queued, running or parked. */
  tasksInFlight(): number;
  /**
   * Stop serving: refuse new connections, drop open ones, cancel every task and release the
   * served runners. Resolves once all of that is done, with how many tasks were cancelled.
   */
  stop(): Promise<{ cancelled: number }>;
}

/**
 * Start the A2A server.
 *
 * `host` is the interface to bind; its precedence is the argument (a caller's `--host`), then
 * `commands.api.host`, then `DEFAULT_API_HOST` (IPv4 loopback). Authentication and the card come
 * from `commands.api.a2a` (see `A2AServerConfig`). Resolves once the socket is bound, with the
 * server; rejects, binding nothing or closing what it bound, when the configuration is refused.
 *
 * @experimental A2A support is experimental and may change.
 */
export async function startA2AServer(
  config: GthConfig,
  port: number,
  host?: string,
  options?: A2AServerOptions
): Promise<Server> {
  return (await startA2AServerHandle(config, port, host, options)).server;
}

/**
 * {@link startA2AServer}, resolving with a {@link A2AServerHandle} rather than the bare server, for
 * a caller that has to report what it serves and stop it cleanly (`/a2a expose`).
 *
 * @experimental A2A support is experimental and may change.
 */
export async function startA2AServerHandle(
  config: GthConfig,
  port: number,
  host?: string,
  options: A2AServerOptions = {}
): Promise<A2AServerHandle> {
  const sink = options.statusCallback;
  // The server's own lines: to the console for `gth api a2a`, to the sink when one is given.
  const info = (message: string) => (sink ? sink(StatusLevel.INFO, message) : displayInfo(message));
  const warn = (message: string) =>
    sink ? sink(StatusLevel.WARNING, message) : displayWarning(message);
  const fail = (message: string) =>
    sink ? sink(StatusLevel.ERROR, message) : displayError(message);
  const requestedHost = host ?? config.commands?.api?.host ?? DEFAULT_API_HOST;
  const a2a: A2AServerConfig = config.commands?.api?.a2a ?? {};
  const auth = await resolveServerAuth(a2a);

  if (auth.kind === 'none' && !isLoopbackHostName(requestedHost)) {
    throw new Error(
      `Refusing to serve A2A on ${requestedHost} without authentication: anyone who can reach ` +
        `it could run the agent. Set commands.api.a2a.token (a fromEnv or fromCommand reference ` +
        `keeps it out of the config file), or bind a loopback address.`
    );
  }
  if (wildcardFamilyOf(requestedHost) !== null && a2a.publicUrl === undefined) {
    throw new Error(
      `Binding ${requestedHost} needs commands.api.a2a.publicUrl: the agent card must name the ` +
        `URL callers reach this server at, and ${requestedHost} is not one.`
    );
  }

  if (a2a.approvalMode === 'bypass' && auth.kind === 'none') {
    throw new Error(
      'Refusing to serve A2A with commands.api.a2a.approvalMode set to bypass and no ' +
        'authentication: every caller would run the tools on this machine without anyone being asked. ' +
        'Set commands.api.a2a.token (or a verify hook), or remove approvalMode.'
    );
  }

  const checkpointer = new MemorySaver();
  // One runner per principal (see `GthServedExecutor`). Each gets its own resolvers, so its own
  // subagent slot. Built under `api`, with `answersApprovals`, so the agent interrupts on the
  // full gated set and the runner's gate decides each call.
  //
  // GS2-123 — with a sink, the server runs inside an interactive session's process, and nothing
  // the served agent produces may reach that session's screen or its live turn: the person is
  // told of each served task by one transcript line, and a remote caller's conversation is not
  // theirs to read. So the resolvers, the runner and every task's run are each pointed at the
  // sink as well (see `A2AServerOptions.statusCallback`).
  const createRunner = async () => {
    const runner = new GthAgentRunner(
      sink ?? defaultStatusCallback,
      createResolvers(sink ? { statusSink: sink } : {})
    );
    try {
      await runner.init(A2A_AGENT_COMMAND, config, checkpointer, {
        answersApprovals: true,
        ...(sink ? { sharesProcess: true as const } : {}),
      });
    } catch (error) {
      await runner.cleanup().catch(() => undefined);
      throw error;
    }
    return runner;
  };
  // The first runner is built now, so a configuration that cannot build one fails at startup
  // rather than on the first request. It serves the first caller.
  const spareRunner = await createRunner();
  const executor = new GthServedExecutor({
    createRunner,
    checkpointer,
    approvalMode: a2a.approvalMode,
    spareRunner,
    onTaskEvent: options.onTaskEvent,
    ...(sink ? { runScope: (work) => runInServedOutputScope(sink, work) } : {}),
  });

  const principals = new WeakMap<Request, A2APrincipal>();
  const userBuilder = async (req: Request) => {
    const principal = principals.get(req);
    if (!principal) return new UnauthenticatedUser();
    return { isAuthenticated: true, userName: principal.id };
  };

  // The card names the bound address, which is known only after `listen`. Until it is, the routes
  // answer 503; `listen` resolves the boot promise only after they are ready.
  let card: AgentCard | undefined;
  let bindings: { jsonRpc: RequestHandler; rest: RequestHandler } | undefined;
  const notReady = (res: Response) => res.status(503).json({ error: 'Starting' });

  const app = express();
  app.disable('x-powered-by');
  // The v1.0 card is served here rather than by the SDK's `agentCardHandler`, which writes
  // `JSON.stringify` of the SDK's in-memory model: a oneof such as a security scheme goes out as
  // `{ scheme: { $case, value } }` instead of the A2A JSON `{ httpAuthSecurityScheme: { … } }`.
  // `AgentCard.toJSON` is the protocol's JSON form, which any A2A client reads, and the SDK's own
  // resolver parses it too. A v0.3 request (no `A2A-Version` header, or a 0.x one) goes to the
  // SDK's handler with its compat layer on, which translates the card to the v0.3 shape.
  const legacyCardHandler = agentCardHandler({
    agentCardProvider: async () => {
      if (!card) throw new Error('The agent card is not ready.');
      return card;
    },
    cache: { maxAge: 0 },
    legacyCompat: { enabled: true },
  });
  app.use(A2A_AGENT_CARD_PATH, (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!card) return notReady(res);
    if (isLegacyVersionHeader(req.header('A2A-Version'))) return legacyCardHandler(req, res, next);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Vary', 'A2A-Version');
    res.json(AgentCard.toJSON(card));
  });
  app.use('/a2a', accessMiddleware(auth, a2a.authorize, principals, warn));
  app.use(A2A_JSONRPC_PATH, (req, res, next) =>
    bindings ? bindings.jsonRpc(req, res, next) : notReady(res)
  );
  app.use(A2A_REST_PATH, (req, res, next) =>
    bindings ? bindings.rest(req, res, next) : notReady(res)
  );

  // From here the agent is built and may hold MCP connections and child processes. Every way out
  // that does not hand back a running server releases them, or the error is printed and the
  // process stays alive on them.
  // Once only, and shared: the server's `close` event and `stop` below both ask, and the second
  // must wait for the first rather than find the lanes already cleared and return early.
  let released: Promise<void> | undefined;
  const releaseAgent = () => (released ??= executor.close().catch(() => undefined));
  const server = await new Promise<Server>((resolve, reject) => {
    let settled = false;
    // As in `startAgUiServer`: the listen callback also runs for a bind that failed, so the
    // socket's `listening` flag is the witness, and the `error` event carries the reason.
    const listening = app.listen(port, requestedHost, () => {
      if (!listening.listening) return;
      settled = true;
      resolve(listening);
    });
    listening.on('error', (err: Error) => {
      if (settled) {
        fail(`A2A server error: ${err.message}`);
        return;
      }
      settled = true;
      const failure = new Error(
        `A2A server failed to listen on port ${port} (host ${requestedHost}): ${err.message}`
      );
      void releaseAgent().then(() => reject(failure));
    });
  });

  const address = server.address();
  const bound = typeof address === 'object' && address !== null ? address : null;
  if (!bound || (auth.kind === 'none' && !isLoopbackAddress(bound.address))) {
    // The requested host looked local and resolved to something that is not, or the socket
    // reports no address at all to check. Either way nothing was measured to be loopback.
    await new Promise<void>((done) => server.close(() => done()));
    await releaseAgent();
    throw new Error(
      `Refusing to serve A2A without authentication: ${requestedHost} bound ` +
        `${bound ? bound.address : 'no inspectable address'}, which is not a loopback address. ` +
        `Set commands.api.a2a.token, or bind 127.0.0.1.`
    );
  }

  const baseUrl =
    a2a.publicUrl?.replace(/\/+$/, '') ?? `http://${formatUrlHost(bound.address)}:${bound.port}`;
  card = buildServedAgentCard(config, baseUrl, auth.kind, a2a);
  const requestHandler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  // v0.3 compat on both bindings, so a v0.3 caller (an ADK agent) can reach gth. It sits behind
  // the same access middleware as v1.0: the middleware is mounted on `/a2a`, in front of both.
  const legacyCompat = { enabled: true };
  bindings = {
    jsonRpc: jsonRpcHandler({ requestHandler, userBuilder, legacyCompat }),
    rest: restHandler({ requestHandler, userBuilder, legacyCompat }),
  };

  server.on('close', () => {
    void releaseAgent();
  });

  const url = `http://${formatUrlHost(bound.address)}:${bound.port}`;
  const cardUrl = `${baseUrl}${A2A_AGENT_CARD_PATH}`;
  info(`A2A server listening at ${url}`);
  info(`A2A agent card: ${cardUrl}`);
  if (auth.kind === 'none') {
    info(
      `A2A server is bound to ${bound.address}, a loopback address, and has no authentication: ` +
        `any process on this machine can run the agent. Set commands.api.a2a.token to require one.`
    );
  } else if (!isLoopbackAddress(bound.address)) {
    warn(
      `A2A server is bound to ${bound.address}, which is not a loopback address, so any host ` +
        `that can route to it can reach this server on port ${bound.port}. Requests must ` +
        `authenticate (${auth.kind === 'bearer' ? 'bearer token' : 'verify hook'}).`
    );
  }

  /**
   * Both `close` and `closeAllConnections`, in that order. `close` alone stops new connections but
   * waits for open ones, and a streaming request (`message/stream`, or a task parked at
   * `input-required` with its stream open) holds one for as long as the task lives, so the stop
   * would hang on exactly the task it is meant to cancel. The executor's teardown (cancel every
   * run, answer parked approvals, clean up the runners) hangs off the server's `close` event,
   * which fires only once every connection is gone. `closeAllConnections` is in every Node this
   * repo supports (`engines` is 24 and up; it arrived in 18.2).
   */
  const stop = async (): Promise<{ cancelled: number }> => {
    const cancelled = executor.tasksInFlight;
    await new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
    await releaseAgent();
    return { cancelled };
  };

  return {
    server,
    url,
    cardUrl,
    auth: auth.kind,
    approvalMode: a2a.approvalMode ?? 'headless',
    tasksInFlight: () => executor.tasksInFlight,
    stop,
  };
}
