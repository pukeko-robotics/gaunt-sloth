/**
 * @packageDocumentation
 * Resolver implementations for the AgentResolvers pattern.
 *
 * Provides `resolveTools` / `cleanupTools` that wire up built-in tools
 * (filesystem, dev, custom), MCP servers, and A2A agents.
 *
 * Provides `resolveMiddleware` / `cleanupMiddleware` that delegate to the
 * agent middleware registry.
 */

import type { GthConfig } from '@gaunt-sloth/core/config.js';
import type {
  GthCommand,
  AgentResolvers,
  McpServerInstruction,
  McpConnectionFailure,
  ToolResolutionSession,
} from '@gaunt-sloth/core/core/types.js';
import type { DynamicStructuredTool, StructuredToolInterface } from '@langchain/core/tools';
import {
  bindMcpToolsets,
  NO_MCP_TOOL_BINDINGS,
  type McpToolBindings,
} from '@gaunt-sloth/core/core/approvals/mcpSubjects.js';
import { debugLog } from '@gaunt-sloth/core/utils/debugUtils.js';
import { displayInfo, displayWarning } from '@gaunt-sloth/core/utils/consoleUtils.js';
import { createA2AAgentTool, type A2AAgentToolOptions } from '#src/tools/A2AAgentTool.js';
import { bindsA2APeerTool, createA2APeerTool, type A2APeerSlot } from '#src/tools/A2APeerTool.js';
import { commandAnswersApprovals } from '@gaunt-sloth/core/config/shell-policy.js';
import { resolveSecretRecord } from '@gaunt-sloth/core/config/secretRef.js';
import { createMcpResourceTools } from '#src/tools/McpResourceTool.js';
import { prepareMcpTools } from '#src/utils/mcpUtils.js';
import { formatMcpConnectFailureMessage } from '#src/utils/mcpAuthError.js';
import { createAuthProviderAndAuthenticate } from '#src/mcp/OAuthClientProviderImpl.js';
import { installMcpTlsTrust } from '#src/mcp/tlsTrust.js';
import { captureFetchErrors, type FetchErrorCapture } from '#src/mcp/fetchErrorCapture.js';
import { MultiServerMCPClient, type StreamableHTTPConnection } from '@langchain/mcp-adapters';
import { StatusLevel, type StatusUpdateCallback } from '@gaunt-sloth/core/core/types.js';
import { MCP_TOOL_NAME_PREFIX } from '@gaunt-sloth/core/constants.js';
import { getSessionSubagentOverrides } from '@gaunt-sloth/core/config/loader.js';
import {
  defaultDiscovery,
  planSubagentOffer,
  type PlanSubagentOfferOptions,
  type SubagentOffer,
} from '@gaunt-sloth/core/core/subagentOffer.js';
import type { GthSubagentToolSession } from '#src/modules/a2a/subagentTool.js';

/** Seams for {@link createResolvers}. Production passes none. */
export interface CreateResolversOptions {
  /** How a subagent's profile is resolved. Defaults to core's side-effect-free resolver. */
  resolveSubagentProfile?: PlanSubagentOfferOptions['resolveProfile'];
  /** Which markdown agent files exist. Defaults to the project's and the home dir's. */
  discoverMarkdownAgents?: PlanSubagentOfferOptions['discoverAgents'];
  /** How a markdown agent's base config is resolved. Defaults to core's side-effect-free resolver. */
  resolveMarkdownAgent?: PlanSubagentOfferOptions['resolveMarkdownAgent'];
  /** Where a subagent's status lines go. Defaults to dropping them. */
  subagentStatusSink?: StatusUpdateCallback;
  /**
   * GS2-123 — where the resolvers' own lines go: MCP progress, an OAuth start, and the warnings
   * for an MCP server that failed to connect or a configuration the client rejected. Defaults to
   * the console.
   *
   * The agent `/a2a expose` serves is built in the same process as an interactive session, and it
   * resolves its tools at expose time and again for each new caller, at any point in the session.
   * Printed, those lines would land over the TUI frame or in the middle of the person's own turn,
   * describing an agent they are not talking to. That server passes its status sink here, so they
   * go where the rest of the served agent's status goes.
   */
  statusSink?: StatusUpdateCallback;
  /**
   * GS2-123 — the slot `/a2a connect` fills. Given, the `a2a_peer` tool is bound over it on the
   * commands `bindsA2APeerTool` names; see `A2APeerTool.ts` for why it is bound from the start.
   * Only the interactive sessions pass one, so a served agent, a subagent and every one-shot
   * command get no `a2a_peer`.
   */
  a2aPeer?: A2APeerSlot;
}

/** The resolvers' two kinds of line; see {@link CreateResolversOptions.statusSink}. */
interface ResolverConsole {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Create a full set of resolvers for the GthLangChainAgent.
 *
 * Each call returns a fresh set of resolvers with their own MCP client
 * instance, avoiding shared module-level state and race conditions.
 */
export function createResolvers(options: CreateResolversOptions = {}): AgentResolvers {
  const sink = options.statusSink;
  const say: ResolverConsole = sink
    ? {
        info: (message) => sink(StatusLevel.INFO, message),
        warn: (message) => sink(StatusLevel.WARNING, message),
      }
    : { info: (message) => displayInfo(message), warn: (message) => displayWarning(message) };
  let mcpClientInstance: MultiServerMCPClient | null = null;
  // GS2-25 — the subagent tool of the most recent resolution, and the offer it was built from.
  let subagentSession: GthSubagentToolSession | undefined;
  let subagentOffer: SubagentOffer | undefined;
  // EXT-32: per-server MCP discovery `instructions` captured during the most recent resolveTools.
  // Kept on the resolver so the composed system prompt (via getMcpServerInstructions) AND a future
  // MCP debug tab ([[TUI-C20]]) can read the SAME captured text without re-querying the servers.
  let mcpServerInstructions: McpServerInstruction[] = [];
  // Per-server MCP connection failures captured during the most recent resolveTools. Kept on the
  // resolver (like mcpServerInstructions) so the TUI can re-surface a failure that would otherwise
  // print once via displayWarning and scroll out of sight the moment Ink repaints — both as a
  // persistent chrome notice and as a per-server line in the /debug MCP tab.
  let mcpConnectionFailures: McpConnectionFailure[] = [];
  // EXT-211: registered MCP tool name → the configured server it was loaded under, from the most
  // recent resolveTools. The only source of server attribution for an MCP tool name.
  let mcpToolBindings: McpToolBindings = NO_MCP_TOOL_BINDINGS;
  // Record a failure by server name; dedup so a retry (or the getTools backstop firing after
  // onConnectionError already recorded) can't list the same server twice.
  const recordMcpFailure = (server: string, error: unknown): void => {
    const reason = error instanceof Error ? error.message : String(error);
    if (!mcpConnectionFailures.some((f) => f.server === server)) {
      mcpConnectionFailures.push({ server, reason });
    }
  };

  const resolveTools = async (
    config: GthConfig,
    command?: GthCommand,
    session?: ToolResolutionSession
  ): Promise<StructuredToolInterface[]> => {
    const tools: StructuredToolInterface[] = [];
    // Each MCP tool, grouped under the configured server it was loaded for (EXT-211, step 2c).
    const mcpToolsets: [string, readonly StructuredToolInterface[]][] = [];
    // Fresh capture per resolution; a stale value must never leak across re-inits.
    mcpServerInstructions = [];
    mcpConnectionFailures = [];
    mcpToolBindings = NO_MCP_TOOL_BINDINGS;

    // 1. Get built-in tools (filesystem, devTools, customTools, etc.)
    try {
      const { getDefaultTools } = await import('#src/builtInToolsConfig.js');
      const defaultTools = await getDefaultTools(config, command);
      debugLog(`Default tools loaded: ${defaultTools.length}`);
      tools.push(...defaultTools);
    } catch (error) {
      debugLog(`Built-in tools not available: ${error}`);
    }

    // 2. Get MCP tools
    const fetchErrors = captureFetchErrors();
    try {
      mcpClientInstance = await getMcpClient(config, recordMcpFailure, fetchErrors, say);
      if (mcpClientInstance) {
        // EXT-211: one discovery that keeps the adapter's per-server grouping. The grouping is the
        // only moment a tool's server is known exactly, so the bindings are recorded from it below;
        // a flat list would leave nothing but the registered name, which cannot be parsed back.
        // listToolsets() skips the adapter's cross-server collision check (getTools() runs it), so
        // step 2c's bindMcpToolsets performs that check over these tools plus the resource tools.
        const catalog = await mcpClientInstance.listToolsets();
        const rawMcpTools: DynamicStructuredTool[] = [];
        for (const [serverName, serverTools] of Object.entries(catalog)) {
          mcpToolsets.push([serverName, serverTools]);
          rawMcpTools.push(...serverTools);
        }
        // Use a simple status callback for prepareMcpTools
        const statusCallback: StatusUpdateCallback = (_level: StatusLevel, message: string) => {
          say.info(message);
        };
        const mcpTools = prepareMcpTools(statusCallback, config, rawMcpTools) ?? [];
        debugLog(`MCP tools loaded: ${mcpTools.length}`);
        tools.push(...(mcpTools as StructuredToolInterface[]));
      }
    } catch (error) {
      debugLog(`MCP tools error: ${error}`);
      // EXT-31: both connection-level failures (incl. expired/invalid auth) AND per-tool schema-load
      // errors under throwOnLoadError are caught inside the adapter's connection setup and routed
      // to the function-form onConnectionError callback in getMcpClient (surface + skip, no
      // re-throw), so they do NOT reach here. This backstop catches a wholesale throw: chiefly the
      // adapter's strict validation of the mcpServers entries, which rejects the WHOLE configuration
      // in the MultiServerMCPClient constructor when any one entry carries a key it does not know —
      // so one stale key drops every MCP tool (accepted, and documented for users). Surface it
      // neutrally so MCP tool loading can never fail silently, while the session degrades
      // gracefully (built-in and A2A tools below still load).
      say.warn(
        `MCP integration tools could not be fully loaded; continuing without them. ` +
          `Underlying error: ${error}`
      );
      // A wholesale throw here isn't per-server, so onConnectionError may not have recorded anything.
      // If nothing was captured, attribute the failure to every configured server so the TUI notice
      // and MCP tab still name what's unavailable rather than silently showing empty tool lists.
      if (mcpConnectionFailures.length === 0) {
        for (const serverName of Object.keys(config.mcpServers || {})) {
          recordMcpFailure(serverName, error);
        }
      }
    } finally {
      fetchErrors.stop();
    }

    // 2b. EXT-32: capture each connected MCP server's discovery `instructions` string (from its MCP
    // `initialize` handshake, exposed by the SDK Client via getInstructions()). This is ISOLATED
    // from the getTools() block above so a getClient/getInstructions failure can never discard
    // successfully-loaded MCP tools nor log a misleading "MCP tools error". Per-server try/catch so
    // one unreachable/instruction-less server does not abort the rest. Absent/empty/whitespace-only
    // instructions contribute nothing (trimmed, then omitted). The captured value is injected —
    // fenced + per-server-labelled — into the agent's composed system prompt.
    if (mcpClientInstance) {
      // Narrow the mutable `| null` field once so the synthesized resource tools can close over a
      // non-null client (like A2A tools close over their wrapper).
      const activeClient = mcpClientInstance;
      const serverNames = Object.keys(config.mcpServers || {});
      for (const serverName of serverNames) {
        try {
          const client = await mcpClientInstance.getClient(serverName);
          const instructions = client?.getInstructions()?.trim();
          if (instructions) {
            mcpServerInstructions.push({ server: serverName, instructions });
          }
          // EXT-48: if this server advertises the `resources` capability, synthesize two
          // agent-callable tools (mcp__<server>_list_resources / _read_resource) bound to the
          // live client + server name, and push them into the SAME tools array the agent
          // consumes — no agent-backend edit. On-by-default when advertised; opt-out is the
          // existing allowedTools glob (mcp__<server>_*). Concrete-URI list/read only —
          // resource TEMPLATES are deferred. Reuses this loop's per-server try/catch: a server
          // that lacks resources or throws on capability/synthesis contributes no resource tools
          // and does not abort the rest.
          if (client?.getServerCapabilities()?.resources) {
            const resourceTools = createMcpResourceTools(activeClient, serverName);
            mcpToolsets.push([serverName, resourceTools]);
            tools.push(...resourceTools);
          }
        } catch (error) {
          debugLog(`MCP instructions capture error for '${serverName}': ${error}`);
        }
      }
      debugLog(`MCP servers with instructions: ${mcpServerInstructions.length}`);
    }

    // 2c. EXT-211: record which configured server each MCP tool was loaded under — the adapter's
    // tools and our synthesized resource tools alike. Approval subjects, BATCH-43's payload
    // recovery, the advertised inventory and the TUI MCP tab all attribute a tool through this map,
    // because a server key may contain the adapter's separator and a registered name therefore does
    // not determine its server. Two tools registered under one name would make the map ambiguous,
    // so a collision drops every MCP tool, exactly as the adapter's own cross-server collision
    // check does, rather than letting one binding overwrite the other.
    try {
      mcpToolBindings = bindMcpToolsets(mcpToolsets);
    } catch (error) {
      // By name, not identity: prepareMcpTools may hand back rebuilt tool objects.
      const dropped = new Set(
        mcpToolsets.flatMap(([, serverTools]) => serverTools.map((tool) => tool.name))
      );
      const kept = tools.filter((tool) => !dropped.has(tool.name));
      tools.length = 0;
      tools.push(...kept);
      say.warn(
        `MCP integration tools could not be fully loaded; continuing without them. ` +
          `Underlying error: ${error}`
      );
      for (const [serverName] of mcpToolsets) recordMcpFailure(serverName, error);
    }

    // 3. Get A2A tools
    // GS2-125 — an `a2aAgents` tool answers a remote agent's approvals in this session only when
    // this session answers approvals at all; see `A2AAgentTool.ts`.
    const a2aToolOptions: A2AAgentToolOptions = {
      answerRemoteApprovals:
        commandAnswersApprovals(command) || session?.answersApprovals?.() === true,
    };
    const a2aTools = await getA2ATools(config, a2aToolOptions);
    debugLog(`A2A tools loaded: ${a2aTools.length}`);
    tools.push(...a2aTools);
    // GS2-123 — `a2a_peer`, over the slot `/a2a connect` fills, with the same approval options.
    if (options.a2aPeer && bindsA2APeerTool(command)) {
      tools.push(createA2APeerTool(options.a2aPeer, a2aToolOptions));
    }

    // 4. GS2-25 — `gth_subagent`, built here because this is where every command's tools are
    // resolved (so it is offered on exactly the commands that get `gth_checklist`) and where the
    // parent session is lent to the tools. The offer decided here is what the runner's per-entry
    // warnings read back through getSubagentOffer.
    const previous = subagentSession;
    subagentSession = undefined;
    subagentOffer = undefined;
    await previous?.sweep();
    // GS2-124 — planned whenever a session is lent, not only when `subagents` is declared: the
    // markdown agent files are declarations too, and `planSubagentOffer` returns nothing when
    // neither source declares anything.
    if (session) {
      subagentOffer = await planSubagentOffer(config, command, {
        overrides: getSessionSubagentOverrides(),
        resolveProfile: options.resolveSubagentProfile,
        discoverAgents: options.discoverMarkdownAgents,
        resolveMarkdownAgent: options.resolveMarkdownAgent,
      });
      if (subagentOffer && subagentOffer.offered.length > 0) {
        const { GthSubagentToolSession } = await import('#src/modules/a2a/subagentTool.js');
        subagentSession = new GthSubagentToolSession({
          offered: subagentOffer.offered,
          command,
          overrides: getSessionSubagentOverrides(),
          session,
          statusSink: options.subagentStatusSink,
        });
        tools.push(subagentSession.tool);
      }
    }

    return tools;
  };

  const cleanupTools = async (): Promise<void> => {
    if (mcpClientInstance) {
      try {
        await mcpClientInstance.close();
      } catch {
        // Ignore cleanup errors
      }
      mcpClientInstance = null;
    }
  };

  const resolveMiddleware = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    middleware: any[] | undefined,
    config: GthConfig
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any[]> => {
    try {
      const { resolveMiddleware: resolve } = await import('#src/middleware/registry.js');
      return await resolve(middleware, config);
    } catch (error) {
      debugLog(`Middleware resolution error: ${error}`);
      return [];
    }
  };

  const cleanupMiddleware = async (): Promise<void> => {
    // No cleanup needed for middleware currently
  };

  // EXT-32: expose the captured per-server MCP instructions for the shared prompt composition (and,
  // later, the [[TUI-C20]] MCP debug tab). Returns a defensive copy so callers can't mutate the
  // captured state. Empty until resolveTools has run (or when no server supplied instructions).
  const getMcpServerInstructions = (): McpServerInstruction[] => [...mcpServerInstructions];

  // Defensive copy so callers can't mutate the captured state. Empty until resolveTools has run
  // (or when every configured server connected). Read by the TUI notice bar and the /debug MCP tab.
  const getMcpConnectionFailures = (): McpConnectionFailure[] => [...mcpConnectionFailures];

  // Read-only by type, and replaced (never mutated) on each resolution.
  const getMcpToolBindings = (): McpToolBindings => mcpToolBindings;

  return {
    resolveTools,
    cleanupTools,
    resolveMiddleware,
    cleanupMiddleware,
    getMcpServerInstructions,
    getMcpConnectionFailures,
    getMcpToolBindings,
    getSubagentOffer: () => subagentOffer,
    discoverSubagentFiles: () =>
      (options.discoverMarkdownAgents ?? defaultDiscovery)(getSessionSubagentOverrides()),
    onTurnBoundary: async () => {
      await subagentSession?.sweep();
    },
  };
}

// --- Private helpers ---

async function getMcpClient(
  config: GthConfig,
  recordFailure: (server: string, error: unknown) => void,
  fetchErrors: FetchErrorCapture,
  say: ResolverConsole
): Promise<MultiServerMCPClient | null> {
  debugLog('Setting up MCP client...');

  // Install any configured TLS trust (custom CA / insecure latch) BEFORE the client connects.
  // Process-global (see tlsTrust.ts) and idempotent, so it also covers LLM/tool fetches — desired.
  await installMcpTlsTrust(config);

  const rawMcpServers = { ...(config.mcpServers || {}) } as Record<
    string,
    StreamableHTTPConnection
  >;
  debugLog(`MCP servers count: ${Object.keys(rawMcpServers).length}`);

  const mcpServers = {} as Record<string, StreamableHTTPConnection>;
  for (const serverName of Object.keys(rawMcpServers)) {
    const server = rawMcpServers[serverName] as StreamableHTTPConnection;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (server.url && server && (server.authProvider as any) === 'OAuth') {
      say.info(`Starting OAuth for ${server.url}`);
      try {
        const authProvider = await createAuthProviderAndAuthenticate(server);
        mcpServers[serverName] = {
          ...server,
          authProvider,
        };
      } catch (error) {
        // EXT-31: an OAuth handshake/refresh failure happens BEFORE the MCP client exists, so it
        // can't reach the connect-time onConnectionError callback below. Surface it here (named +
        // actionable) and skip only THIS server so the others still load — never a silent drop.
        recordFailure(serverName, error);
        say.warn(formatMcpConnectFailureMessage(serverName, error, { oauth: true }));
      }
    } else {
      mcpServers[serverName] = server;
    }
  }

  if (Object.keys(mcpServers).length > 0) {
    debugLog('Creating MultiServerMCPClient...');
    return new MultiServerMCPClient({
      throwOnLoadError: true,
      prefixToolNameWithServerName: true,
      // Single-sourced so every reader of the `mcp__` namespace agrees with the names built here.
      // A tool's server is read from the bindings (step 2c), never from this prefix.
      additionalToolNamePrefix: MCP_TOOL_NAME_PREFIX,
      mcpServers: mcpServers,
      // EXT-31: per-server surfacing. The function form of onConnectionError lets a failed server be
      // classified + surfaced and then SKIPPED (added to the client's failedServers set) rather than
      // aborting getTools() — so one integration's expired auth no longer swallows every other
      // server's tools. Auth failures (401/403/expired token/refused handshake) get a named re-auth
      // message; other failures are surfaced plainly as non-auth. Degradation stays graceful.
      onConnectionError: ({ serverName, error }: { serverName: string; error?: unknown }) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const oauth = (rawMcpServers[serverName]?.authProvider as any) === 'OAuth';
        recordFailure(serverName, error);
        // The adapter's error carries the original as its cause; the capture is the fallback for
        // an error that arrives without one.
        const cause = fetchErrors.errorFor(rawMcpServers[serverName]?.url);
        say.warn(formatMcpConnectFailureMessage(serverName, error, { oauth, cause }));
      },
    });
  } else {
    debugLog('No MCP servers configured');
    return null;
  }
}

/**
 * Build one tool per `a2aAgents` entry.
 *
 * GS2-125 — an entry's `headers` are resolved here, once per tool resolution, through the shared
 * secret resolver, and only the resolved COPY is handed to the client; the config object keeps the
 * reference, so `gth config print` and `/debug-dump` never see a resolved value. A header that
 * cannot be resolved (an unset `fromEnv`, a failing or silent `fromCommand`) THROWS, refusing the
 * session with a message naming the entry and the reference, rather than warning and dropping the
 * tool as an unreachable MCP server is: a missing credential is a configuration error the user must
 * see, and an agent silently reached without its credential would only fail later, less clearly.
 */
async function getA2ATools(
  config: GthConfig,
  toolOptions: A2AAgentToolOptions = {}
): Promise<StructuredToolInterface[]> {
  debugLog('Setting up A2A tools...');
  const tools: StructuredToolInterface[] = [];

  for (const [key, agentConfig] of Object.entries(config.a2aAgents ?? {})) {
    debugLog(`Adding A2A agent tool: ${key}`);
    const { agentId, agentUrl, headers, allowedOrigins } = agentConfig;
    // The schema validates each layer alone, so a layer may omit these (it overrides one field
    // of an inherited entry); the MERGED entry is the first place their absence is an error.
    const missing = [
      ...(typeof agentId === 'string' && agentId.length > 0 ? [] : ['agentId']),
      ...(typeof agentUrl === 'string' && agentUrl.length > 0 ? [] : ['agentUrl']),
    ];
    if (missing.length > 0 || typeof agentId !== 'string' || typeof agentUrl !== 'string') {
      throw new Error(
        `a2aAgents.${key}: ${missing.join(' and ')} must be set (a non-empty string) once all ` +
          `config layers are merged.`
      );
    }
    const resolvedHeaders = headers
      ? await resolveSecretRecord(headers, { labelPrefix: `a2aAgents.${key}.headers` })
      : undefined;
    tools.push(
      createA2AAgentTool(
        {
          agentId,
          agentUrl,
          ...(resolvedHeaders ? { headers: resolvedHeaders } : {}),
          ...(allowedOrigins ? { allowedOrigins } : {}),
        },
        toolOptions
      )
    );
  }

  return tools;
}
