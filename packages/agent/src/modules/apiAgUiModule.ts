import express, { type RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { EventEncoder } from '@ag-ui/encoder';
import { EventType } from '@ag-ui/core';
import { GthConfig, isUsableModel } from '@gaunt-sloth/core/config.js';
import { GthAbstractAgent } from '@gaunt-sloth/core/core/GthAbstractAgent.js';
import { GthLangChainAgent } from '@gaunt-sloth/core/core/GthLangChainAgent.js';
import {
  retryEventTurnOnContextOverflow,
  type ContextOverflowSeamHost,
} from '@gaunt-sloth/core/core/contextOverflowSeam.js';
import type { AgentStreamEvent } from '@gaunt-sloth/core/core/types.js';
import type { ConversationCompaction } from '@gaunt-sloth/core/core/compaction.js';
import { overflowCompactionNotice, type SlashCommandNotice } from '#src/modules/slashCommands.js';
import {
  defaultStatusCallback,
  displayError,
  displayInfo,
  displayWarning,
} from '@gaunt-sloth/core/utils/consoleUtils.js';
import { getNewRunnableConfig } from '@gaunt-sloth/core/utils/llmUtils.js';
import {
  shouldAnnounceTermination,
  terminationCode,
  terminationNotice,
} from '@gaunt-sloth/core/core/terminationNotice.js';
import {
  outstandingWorkNotice,
  shouldAnnounceOutstandingWork,
  type GthOutstandingWork,
} from '@gaunt-sloth/core/core/outstandingWork.js';
import {
  terminationReasonOf,
  type GthTerminationReason,
} from '@gaunt-sloth/core/core/terminationReason.js';
import { textToNativeToolCalls } from '@gaunt-sloth/core/core/toolCallRepair/index.js';
import {
  AGUI_AGENT_COMMAND,
  buildAgUiCapabilities,
  describeConfiguredModel,
} from '#src/modules/agUiCapabilities.js';
import { HumanMessage, AIMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { BaseMessage } from '@langchain/core/messages';
import { createResolvers } from '#src/resolvers.js';

/**
 * Spike 1 / C-a: a frontend tool as it arrives in the AG-UI run-input `tools`
 * array (CopilotKit's `useFrontendTool` shape) — name + description + a JSON
 * Schema for the parameters.
 */
interface RunInputTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/**
 * Convert a run-input frontend tool into a client-fulfilled LangChain tool.
 * Marking `metadata.client = true` is all that's required: the agent's
 * `extractAndFlattenTools` already swaps such a tool's `invoke`/`call` for an
 * `interrupt({ name })` stub, so the model can *call* the tool and the graph
 * suspends for the browser to fulfil it — the exact mechanism Pukeko's
 * server-side client tools use, now driven by client-declared tools.
 */
function buildClientToolStub(t: RunInputTool): StructuredToolInterface {
  const stub = tool(async () => '', {
    name: t.name,
    description: t.description ?? '',
    // The JSON Schema from the run-input is passed straight through so the model
    // sees the real parameter shape. The stub body never runs (it interrupts).
    schema: (t.parameters as never) ?? { type: 'object', properties: {} },
  });
  (stub as unknown as { metadata?: Record<string, unknown> }).metadata = { client: true };
  return stub;
}

/**
 * Return the first complete JSON value at the start of `s`, ignoring any
 * trailing characters. Used to recover from streamed tool-call argument
 * reassembly that concatenates objects (e.g. `{}{}` or `{"steps":3}{}`) when a
 * model emits parallel tool calls — local models like Ollama/Gemma don't honor
 * `disable_parallel_tool_use`, and their delta streams can merge sibling calls'
 * argument buffers. Returns `undefined` if no complete leading value is found.
 */
function extractFirstJsonValue(s: string): unknown {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === '{' || c === '[') {
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(0, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * Parse a tool call's `arguments` string defensively. A single malformed
 * argument payload must not abort the whole run — the message is part of the
 * persisted history and would otherwise poison every subsequent turn on the
 * thread.
 */
function parseToolArguments(raw: string | undefined, toolName: string): Record<string, unknown> {
  const s = (raw ?? '').trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    const recovered = extractFirstJsonValue(s);
    if (recovered && typeof recovered === 'object') {
      displayWarning(
        `Recovered malformed tool arguments for ${toolName} (${JSON.stringify(s)} -> ${JSON.stringify(recovered)}). ` +
          'Likely parallel tool calls from a model that ignores disable_parallel_tool_use.'
      );
      return recovered as Record<string, unknown>;
    }
    displayWarning(
      `Unparseable tool arguments for ${toolName} (${JSON.stringify(s)}); defaulting to {}.`
    );
    return {};
  }
}

/** An AG-UI wire message as received on the run input (the shape {@link convertMessage} accepts). */
type AgUiWireMessage = {
  role: string;
  content?: string;
  id: string;
  toolCalls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  toolCallId?: string;
};

/** Per-message options for {@link convertMessage}. */
interface ConvertMessageOptions {
  /**
   * Whether an assistant text-emitted tool call may be PROMOTED to a native tool_call for this
   * message. Defaults to `true` (the EXT-35 behaviour). {@link convertMessages} sets this to `false`
   * for a DANGLING history call (one not followed by its tool result) so a stalled replayed call
   * stays plain text — see EXT-43 and that function's doc.
   */
  allowTextCallPromotion?: boolean;
  /**
   * RC-32: the tool NAME to stamp on a `role:'tool'` message, resolved by
   * {@link convertMessages} from the parenting assistant `tool_call`. The AG-UI wire format does
   * not carry it, and a `ToolMessage` without a name is invisible to every result-inspecting
   * middleware — `frontend-image-injection` keys on `msg.name === 'capture_image'`, so a replayed
   * capture silently stopped producing a vision block on every turn after the capture itself.
   * Absent on the standalone {@link convertMessage} path (a queued resume message has no history
   * to resolve against), where the name is simply unknown.
   */
  toolName?: string;
}

/**
 * Convert AG-UI message format to LangChain BaseMessage.
 *
 * `allowedToolNames` is the set of tool names bound to this run (config.tools + any run-input
 * client tools). It gates EXT-35 plain-text tool-call repair on the assistant branch: an incoming
 * assistant message with NO native `toolCalls` whose content is a STANDALONE text-emitted call
 * (bracket / `<function=…>` / Harmony — the dialects small/local models produce) is promoted to a
 * native tool_call so a replayed history turn is a real tool call rather than inert prose. An empty
 * (or absent) allow-list promotes nothing — the prose-safe default. This runs alongside
 * `parseToolArguments` (which rescues malformed args on an ALREADY-native tool_call).
 *
 * EXT-43: `options.allowTextCallPromotion` (default `true`) lets a caller suppress promotion for a
 * single message; {@link convertMessages} uses it to leave a DANGLING history call as text.
 */
export function convertMessage(
  msg: AgUiWireMessage,
  allowedToolNames?: Set<string>,
  options?: ConvertMessageOptions
): BaseMessage {
  const content = typeof msg.content === 'string' ? msg.content : '';
  switch (msg.role) {
    case 'user':
      return new HumanMessage(content);
    case 'assistant': {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        return new AIMessage({
          content: content,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.function.name,
            args: parseToolArguments(tc.function.arguments, tc.function.name),
            type: 'tool_call' as const,
          })),
        });
      }
      // EXT-35: no native tool_calls — a small/local model may have emitted the call as assistant
      // TEXT. Promote a standalone text-emitted call (gated by the bound-tool allow-list + payload
      // cap + standalone-only) to a native tool_call; otherwise fall through to plain text.
      // EXT-43: `allowTextCallPromotion === false` (a dangling history call) short-circuits the
      // promotion so the message stays plain text.
      const repairedToolCalls =
        options?.allowTextCallPromotion !== false && allowedToolNames && allowedToolNames.size > 0
          ? textToNativeToolCalls(content, { allowedToolNames })
          : undefined;
      if (repairedToolCalls) {
        return new AIMessage({ content: '', tool_calls: repairedToolCalls });
      }
      return new AIMessage(content);
    }
    case 'system':
    case 'developer':
      return new SystemMessage(content);
    case 'tool':
      return new ToolMessage({
        content,
        tool_call_id: msg.toolCallId || msg.id,
        ...(options?.toolName ? { name: options.toolName } : {}),
      });
    default:
      return new HumanMessage(content);
  }
}

/**
 * Convert a whole AG-UI history array to LangChain messages, applying TWO symmetric replay guards
 * so a poisoned history can never abort every subsequent turn on the thread.
 *
 * EXT-43 (forward, dangling-CALL): EXT-35's per-message promotion is unconditional, which is correct
 * for a call that WILL be executed this turn. But when replaying HISTORY, promoting a STALLED text
 * call (one the client recorded but that never ran) yields an `AIMessage` with `tool_calls` and NO
 * following `tool_result` — a shape a strict provider (Anthropic) 400s on, where the pre-EXT-35
 * plain text was valid. So promotion is allowed ONLY when the assistant message is immediately
 * followed by a `tool` result message; a dangling call stays plain text (`allowTextCallPromotion:
 * false`).
 *
 * RC-18 (backward, orphan-RESULT): the mirror image. A replayed `role:'tool'` message whose matching
 * `tool_call` id is absent from EVERY PRECEDING assistant message is an ORPHAN — converting it to a
 * `ToolMessage` yields a tool result with no preceding `AIMessage.tool_calls`, which the same strict
 * provider 400s on (`Invalid parameter: messages with role 'tool' must be a response to a preceding
 * message with 'tool_calls'`, INVALID_TOOL_RESULTS). Such orphans arise when a terminal
 * (`returnDirect`) tool call's result is reconstructed by the client without its parenting assistant
 * `tool_call`. We DROP the orphan (match on tool_call_id, NOT adjacency; keep genuine pairs; do NOT
 * fabricate a synthetic call — mirroring EXT-43's demote-don't-invent spirit). Ids are accumulated
 * in iteration order, so a result whose matching call appears only LATER is still an orphan.
 *
 * RC-32 (tool NAME restoration): the AG-UI wire message for a `tool` result carries `toolCallId`
 * but no tool name, so a naively-converted `ToolMessage` has none — and every middleware that
 * inspects results by name is blind to it. `frontend-image-injection` keys on
 * `msg.name === 'capture_image'`, so a captured photo reached the model on the resume turn (where
 * the graph builds the ToolMessage itself, with a name) and then vanished from every later turn,
 * leaving the model to answer questions about a picture it could no longer see. The name is
 * recoverable from the parenting assistant `tool_call`, which this function already walks for the
 * RC-18 guard, so it is resolved there and stamped back on.
 *
 * The live middleware path (`GthLangChainAgent`, fixing the CURRENT turn) is unaffected — the two
 * guards and the name restoration are history-replay only.
 */
export function convertMessages(
  messages: AgUiWireMessage[],
  allowedToolNames?: Set<string>
): BaseMessage[] {
  // tool_call id → tool NAME, for calls emitted by PRECEDING assistant messages, accumulated as we
  // iterate in order. Membership is the RC-18 orphan test (a `tool` result whose tool_call_id is
  // absent has no preceding assistant tool_call); the name is what RC-32 stamps back onto the
  // replayed ToolMessage, since the AG-UI wire format carries the id but not the name.
  const seenToolCalls = new Map<string, string>();
  const converted: BaseMessage[] = [];

  messages.forEach((msg, index) => {
    // RC-18 backward orphan-RESULT guard.
    if (msg.role === 'tool') {
      const toolCallId = msg.toolCallId || msg.id;
      if (!seenToolCalls.has(toolCallId)) {
        displayWarning(
          `Dropping orphan tool result (tool_call_id ${JSON.stringify(toolCallId)}) with no ` +
            'preceding assistant tool_call in the replayed history; converting it would 400 the ' +
            'provider (INVALID_TOOL_RESULTS).'
        );
        return; // drop — do not convert to a ToolMessage
      }
      converted.push(
        convertMessage(msg, allowedToolNames, { toolName: seenToolCalls.get(toolCallId) })
      );
      return;
    }

    // Record this assistant's native tool_call ids BEFORE any following tool result is checked, so
    // a genuine call→result pair (id present on a preceding assistant) survives the guard above.
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (tc?.id) seenToolCalls.set(tc.id, tc.function?.name);
      }
    }

    // EXT-43 forward dangling-CALL guard (PRESERVED, unchanged).
    const followedByToolResult = messages[index + 1]?.role === 'tool';
    converted.push(
      convertMessage(msg, allowedToolNames, {
        allowTextCallPromotion: followedByToolResult,
      })
    );
  });

  return converted;
}

/**
 * Construct the AG-UI agent for the configured backend (B5).
 *
 * There is one backend, the lean {@link GthLangChainAgent}, so `agent.backend` selects nothing
 * here. The return type stays the shared {@link GthAbstractAgent} base — the
 * `.init`/`.streamWithEvents`/`.streamWithEventsResume` surface used below — so a second backend
 * would slot in without touching the server.
 */
function createConfiguredAgent(_cfg: GthConfig): GthAbstractAgent {
  return new GthLangChainAgent(defaultStatusCallback, createResolvers());
}

/**
 * [[EXT-159]] — why the run that just ended ended, or `null` when no site classified it.
 *
 * Read off the AGENT rather than a runner, because this is the one surface that drives
 * `streamWithEvents` directly: there is no runner here to ask, and an enumeration of surfaces built
 * from the runner's callers would have missed this server entirely.
 *
 * Fail-soft. Explaining why a run ended must never be the thing that ends it, and a request handler
 * is the last place that can afford a throw.
 */
function terminationOf(agent: GthAbstractAgent | null | undefined): GthTerminationReason | null {
  try {
    return agent?.getTerminationReason?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * [[EXT-158]] — the checklist work the run that just ended left outstanding, or `null`.
 *
 * Read off the agent for exactly the reason {@link terminationOf} is, and it is why the recording
 * site for the typed-event path lives inside `GthAbstractAgent.streamWithEvents` rather than in
 * `GthAgentRunner`: this server drives that method directly, so a fact recorded only by the runner
 * would be absent on the one surface with no runner in it. Fail-soft for the same reason too.
 */
function outstandingOf(agent: GthAbstractAgent | null | undefined): GthOutstandingWork | null {
  try {
    return agent?.getOutstandingWork?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * [[EXT-174]] — the `name` of the AG-UI `CUSTOM` event that tells the client the session folded the
 * older conversation into a summary mid-turn, because the provider rejected the turn for size, and
 * is asking the model again. Its `value` is an {@link AgUiContextCompactedValue}.
 *
 * At most one per run. Everything the client has rendered for the run stands: the retry continues
 * the same thread from its state, so the tool calls announced before this event ran and their
 * results are what the model continues from. What follows is the same turn with less history behind
 * it, as a new text message. A client that does not handle the name renders a correct turn with the
 * fold unannounced — the degradation the event exists to prevent, and the reason it is `CUSTOM`
 * rather than a text message a client would show as the assistant's words and replay to the model.
 */
export const AGUI_CONTEXT_COMPACTED_EVENT = 'context_compacted';

/** [[EXT-174]] — the `value` of an {@link AGUI_CONTEXT_COMPACTED_EVENT} event. */
export interface AgUiContextCompactedValue {
  /** Why the fold happened. Only the rejected request today; named so a preventive fold could not be mistaken for one. */
  cause: 'context_overflow';
  /** What the fold did, in the numbers `/compact` reports. */
  compaction: ConversationCompaction;
  /**
   * The notice as the other surfaces render it, so a client can show the sentence without inventing
   * wording of its own — the same pairing of fact and prose `RUN_FINISHED`'s `result.termination`
   * carries.
   */
  notice: SlashCommandNotice;
}

/**
 * The interface the AG-UI server binds when nothing says otherwise: IPv4 loopback.
 *
 * A default is a decision someone inherits rather than makes, so this one is the safe half of the
 * choice — the server is an **unauthenticated** agent endpoint, and a wildcard default puts it on
 * the coffee-shop wifi, the office LAN and the container's published port without anyone deciding
 * that. The LAN client is a real user and keeps a door: `--host` / `commands.api.host`.
 *
 * It is deliberately NOT in `DEFAULT_CONFIG`. The value has to hold for a programmatic caller of
 * {@link startAgUiServer} whose config never went through the loader, and one definition at the
 * bind site cannot drift from a second one in the defaults table. `DEFAULT_CONFIG`'s `prompts` key
 * is absent for the same reason: defaulted at the read site.
 *
 * Exported, and deliberately imported nowhere in this repo — it is not a dangling export. An
 * embedder calling {@link startAgUiServer} directly has no flag and no loader to tell it what an
 * omitted host means, and `@gaunt-sloth/agent`'s exports map reaches this module, so the value is
 * readable rather than guessable; `GthConfig`'s `commands.api.host` docblock sends readers here by
 * name. The two CLI doors do not import it on purpose: each passes `undefined` when its flag is
 * absent so the default is applied once, below, and neither door can outrank the config file with
 * a default of its own. `apiCommand.ts` also loads this module lazily, inside the action, so a
 * static import for a help string would pull the agent into command registration.
 */
export const DEFAULT_AGUI_HOST = '127.0.0.1';

/**
 * Is `address` a loopback address — one only this machine can reach?
 *
 * The whole `127.0.0.0/8` block, not just `127.0.0.1`: `--host 127.0.0.2` is as local as
 * `127.0.0.1`, and a check that missed it would print the reachable-from-the-network warning for a
 * server nothing off the machine can reach. IPv6 loopback is the single address `::1`.
 *
 * The `::ffff:` mapped form is stripped because it is a bindable host in its own right, not
 * because of anything a dual-stack listener does to an accepted connection: `--host
 * ::ffff:127.0.0.1` binds, and `server.address()` hands that string back verbatim. Measured, such
 * a socket refuses both the LAN address and `[::1]`, so it is loopback — and without the strip the
 * server would tell the user a loopback-only socket is not a loopback address.
 *
 * Takes what `server.address()` returned, never what was requested.
 */
function isLoopbackAddress(address: string): boolean {
  const mapped = address.toLowerCase().replace(/^::ffff:/, '');
  return mapped === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped);
}

/**
 * Which family of interfaces `address` binds when it is a wildcard, or `null` when it names one
 * particular interface.
 *
 * The two wildcards are not the same claim, and one sentence covering both is false for one of
 * them. Measured on a real socket, a client dialling `[::1]` is REFUSED against a `0.0.0.0` bind
 * and answered against a `::` bind: `0.0.0.0` is every IPv4 interface and no IPv6 one, while `::`
 * on a dual-stack host takes both families. `::ffff:0.0.0.0` binds and reports verbatim exactly as
 * `0.0.0.0` does, refusing `[::1]` the same way, so it carries the IPv4 claim rather than the
 * dual-stack one.
 *
 * Takes what `server.address()` returned, never what was requested.
 */
function wildcardFamilyOf(address: string): 'ipv4' | 'dual' | null {
  if (address === '0.0.0.0' || address === '::ffff:0.0.0.0') return 'ipv4';
  if (address === '::') return 'dual';
  return null;
}

/**
 * `address` as the host part of a URL: an IPv6 literal is bracketed, everything else is itself.
 * A colon is what distinguishes the two — an IPv4 address and a hostname never contain one.
 */
function formatUrlHost(address: string): string {
  return address.includes(':') ? `[${address}]` : address;
}

/**
 * Start the AG-UI server.
 *
 * `host` is the interface to bind, and its precedence is the argument (what the caller's `--host`
 * flag said), then `commands.api.host`, then {@link DEFAULT_AGUI_HOST}. It is passed to `listen`
 * unvalidated, on purpose: there is no silent wrong answer to prevent here the way there is for a
 * port (`listen(NaN)` binds an arbitrary port, where a host node cannot resolve raises on the
 * `error` event and is rejected below), and any list of accepted literals would refuse `::`, a
 * specific interface address, or a hostname — all legitimate. An **empty** host is the one value
 * that is rewritten, because `listen` treats it as falsy and binds the wildcard, which is the
 * opposite of anything an empty value could have meant.
 *
 * `corsOrigin` is the browser origin allowed to call this server, and it takes the same shape of
 * precedence: the argument (the caller's `--cors-origin` flag), then `commands.api.cors.allowOrigin`,
 * then the default below. It is resolved here rather than at either CLI door for the reason
 * {@link DEFAULT_AGUI_HOST} gives about the host — one definition, reached by both doors and by a
 * programmatic caller alike.
 *
 * **Why an argument at all**, when the header value is already a config key: the port and the origin
 * are one decision. Whatever moves the web client — a per-worktree port allocation, a second client
 * on the same machine, a `WEB_PORT` in a `.env` — changes its origin at the same moment, and a
 * config file cannot be rewritten by the thing that computed the port. Without the override the
 * client relocates and every request it makes is then refused by a preflight still naming the origin
 * it no longer has (OPS-16).
 *
 * **Singular**, matching the config key it overrides rather than the ADK server's plural
 * `--adk.web.cors.origins`: that server matches an incoming origin against a list and echoes the one
 * that matched, while this one sets the header verbatim, and `Access-Control-Allow-Origin` carries
 * exactly one origin. A list here would produce a header no browser accepts.
 *
 * A **blank** origin falls through to the config rather than being sent, because an empty
 * `Access-Control-Allow-Origin` matches nothing and would block every browser client — the opposite
 * of what supplying the flag can have meant. That is the same reasoning as the empty host above and
 * the opposite outcome, since there the empty value had a live meaning to `listen` worth overriding.
 *
 * Resolves with the bound `http.Server` once it is listening: the one handle that says which port a
 * `port: 0` request actually got, and the one way to stop the server. The CLI door ignores it.
 */
export async function startAgUiServer(
  config: GthConfig,
  port: number,
  host?: string,
  corsOrigin?: string
): Promise<Server> {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  const requested = host ?? config.commands?.api?.host;
  const requestedHost =
    typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : DEFAULT_AGUI_HOST;

  // CORS — the origin from the argument, then commands.api.cors in config, then the default; the
  // other two headers are config-only, since neither tracks where the client moved to.
  const requestedCorsOrigin =
    typeof corsOrigin === 'string' && corsOrigin.trim() !== '' ? corsOrigin.trim() : undefined;
  const allowOrigin =
    requestedCorsOrigin ?? config.commands?.api?.cors?.allowOrigin ?? 'http://localhost:3000';
  const corsMethods = config.commands?.api?.cors?.allowMethods ?? 'POST, GET, OPTIONS';
  const corsHeaders = config.commands?.api?.cors?.allowHeaders ?? 'Content-Type, Accept';

  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', allowOrigin);
    res.setHeader('Access-Control-Allow-Methods', corsMethods);
    res.setHeader('Access-Control-Allow-Headers', corsHeaders);
    if (_req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Initialize agent.
  // Note this would need a refactoring if it is to be used for a public web server,
  // For connecting local WEB to local CLI agent, this is absolutely OK, since one thread is OK.
  //
  // GS2-20 — considered for the durable saver and deliberately left in memory. On this surface the
  // CLIENT is the source of truth for history: it replays the whole message list every turn and a
  // fresh run rotates to a new checkpoint thread precisely so the replay is the sole history (see
  // this file's note on why the client's threadId must never key the checkpoint). Persisting those
  // rotating threads would accumulate state nothing ever reads back. Serving a resume here means
  // deciding what the client asks for first, which is [[GS2-106]]'s question rather than this one.
  const checkpointSaver = new MemorySaver();
  const agent = createConfiguredAgent(config);
  await agent.init(AGUI_AGENT_COMMAND, config, checkpointSaver);

  displayInfo(`AG-UI agent initialized`);

  // C-a (spike): agents that additionally bind the client-declared run-input
  // `tools`. Keyed by a stable signature of the toolset so the initial run and
  // its resume share ONE compiled graph — LangGraph resumes from the
  // checkpointer, but the graph shape must match the suspended one. Built lazily
  // on first sighting of a given toolset.
  const toolAgentCache = new Map<string, GthAbstractAgent>();

  // The client is the source of truth for history — it re-sends the full message list every turn.
  // The checkpointer is NOT where that history lives; it exists so a graph suspended at an
  // `interrupt()` survives between the run that suspends it and the POST that resumes it.
  //
  // Those two roles cannot share one thread. `add_messages` can only reconcile an incoming message
  // with the checkpoint when the message carries an `id` the checkpoint already knows; a replayed
  // client message has none, so the reducer mints a fresh id and APPENDS. Each turn therefore
  // stacks the whole replayed history on top of the previous turn's checkpoint. For text that is
  // invisible bloat, but once a tool result is in the history the thread is dead: two `tool_result`
  // blocks under one `tool_use` id is the one duplication providers reject outright.
  //
  // So a fresh run gets a fresh checkpoint thread, making the replayed history the sole history —
  // the same rotation `runConversation` performs for the CLI's multi-turn replay — while a resume
  // stays on the thread whose graph is actually suspended. The client's own `threadId` remains the
  // protocol-facing identity reported in RUN_STARTED / RUN_FINISHED; only the checkpoint key
  // rotates.
  const checkpointThreads = new Map<string, string>();

  function rotateCheckpointThread(clientThreadId: string): string {
    const retired = checkpointThreads.get(clientThreadId);
    const fresh = randomUUID();
    checkpointThreads.set(clientThreadId, fresh);
    // Reclaim the superseded thread so a long-lived local server does not accumulate one dead
    // checkpoint per turn. Housekeeping only — never a reason to fail a run.
    const saver = checkpointSaver as { deleteThread?: (id: string) => Promise<void> };
    if (retired && typeof saver.deleteThread === 'function') {
      // Called from inside the `.then` so a SYNCHRONOUS throw is caught too — invoking it directly
      // would evaluate it before `.catch` is attached and take the request handler down with it.
      void Promise.resolve()
        .then(() => saver.deleteThread?.(retired))
        .catch(() => {});
    }
    return fresh;
  }

  function toolSignature(tools: RunInputTool[]): string {
    return JSON.stringify(
      tools
        .map((t) => [t.name, t.parameters ?? {}])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    );
  }

  async function getAgentForTools(tools: RunInputTool[]): Promise<GthAbstractAgent> {
    const sig = toolSignature(tools);
    const cached = toolAgentCache.get(sig);
    if (cached) return cached;
    const clientStubs = tools.map(buildClientToolStub);
    // Run-input client tools are authoritative. Drop any config.tools entry that
    // collides by name so we never register two client-tool instances of the
    // same name: LangChain v1's AgentNode rejects a same-name/different-instance
    // client tool ("You have modified a tool ..."). This lets a server config
    // also declare the (client-fulfilled) tools — as pukeko's robot tools do —
    // without breaking; the run-input stub is the one actually used.
    const clientStubNames = new Set(
      clientStubs.map((t) => (t as { name?: string }).name).filter(Boolean) as string[]
    );
    const baseTools = ((config.tools as { name?: string }[] | undefined) ?? []).filter(
      (t) => !(t?.name && clientStubNames.has(t.name))
    ) as unknown[];
    const reqConfig = {
      ...config,
      tools: [...baseTools, ...clientStubs],
    } as GthConfig;
    const reqAgent = createConfiguredAgent(reqConfig);
    await reqAgent.init(AGUI_AGENT_COMMAND, reqConfig, checkpointSaver);
    toolAgentCache.set(sig, reqAgent);
    displayInfo(
      `AG-UI: bound ${clientStubs.length} client tool(s): ${tools.map((t) => t.name).join(', ')}`
    );
    return reqAgent;
  }

  // AG-UI endpoint — standard path per AG-UI protocol
  app.post('/agents/:agentId/run', async (req, res) => {
    const { threadId, runId, messages, forwardedProps, tools } = req.body;
    const effectiveThreadId = threadId || randomUUID();
    const effectiveRunId = runId || randomUUID();

    // C-a (spike): if the client declared frontend tools in the run-input, serve
    // this run from an agent that binds them as interrupt stubs. Otherwise use
    // the server's statically-configured agent.
    const hasClientTools = Array.isArray(tools) && tools.length > 0;
    const activeAgent = hasClientTools ? await getAgentForTools(tools as RunInputTool[]) : agent;

    // EXT-35: the names of the tools bound to THIS run (server config.tools + any run-input client
    // tools) — the allow-list for plain-text tool-call repair in convertMessage. Only a text-emitted
    // call naming one of these is promoted to a native tool_call; an empty set promotes nothing.
    const allowedToolNames = new Set<string>(
      [
        ...((config.tools as Array<{ name?: string }> | undefined) ?? []).map((t) => t?.name),
        ...(hasClientTools ? (tools as RunInputTool[]).map((t) => t.name) : []),
      ].filter((name): name is string => Boolean(name))
    );

    const encoder = new EventEncoder({ accept: req.headers.accept });
    res.setHeader('Content-Type', encoder.getContentType());
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Cancel in-flight inference when the client goes away (e.g. the frontend's
    // Stop button calls HttpAgent.abortRun(), which aborts the fetch). Without
    // this the LangGraph run — and the local model — keeps generating into a
    // dead socket.
    //
    // Listen on the *response* 'close', not the request's: req 'close' fires as
    // soon as the POST body is consumed (right after express.json() reads it),
    // which would abort every run instantly. res 'close' fires when the
    // connection actually goes away. `finished`, set just before res.end(),
    // distinguishes a normal completion (close after we're done) from a real
    // client disconnect (close while still streaming).
    const ac = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) ac.abort();
    });

    try {
      // RUN_STARTED
      res.write(
        encoder.encode({
          type: EventType.RUN_STARTED,
          threadId: effectiveThreadId,
          runId: effectiveRunId,
        })
      );

      const messageId = randomUUID();

      // C-a (spike): detect CopilotKit's resume shape. CopilotKit fulfils a
      // frontend tool client-side and then RE-RUNS the agent with the full
      // message history, the tool result appended as a trailing `tool` message
      // — it does NOT send `forwardedProps.command.resume`. When that lands on a
      // thread whose graph is suspended at our interrupt() stub, translate the
      // trailing tool result into a graph resume so the suspended run continues
      // (instead of starting a fresh run that just re-calls the tool).
      const lastMsg =
        Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : undefined;
      const isCopilotToolResume =
        hasClientTools && forwardedProps?.command?.resume === undefined && lastMsg?.role === 'tool';
      const isResume = isCopilotToolResume || forwardedProps?.command?.resume !== undefined;

      // RC-33: the tool results this request's own history already carries. A `TOOL_CALL_RESULT`
      // for one of these must NOT be echoed back — the client is where it came from.
      //
      // The echo is right for a server-side tool: streaming it is the client's only way to learn
      // what the tool returned. It is wrong for a CLIENT-fulfilled (frontend) tool, whose result
      // the client computed, appended to its own history, and posted to us. `@ag-ui/client` does
      // not dedupe on the way back in: its TOOL_CALL_RESULT branch locates the parenting assistant
      // message, walks PAST any tool messages already sitting after it, and splices the echo in
      // unconditionally. The client's history then holds two `tool` messages under one
      // `toolCallId`, it replays both on the next turn, and the provider rejects the pair
      // ("each tool_use must have a single result") — killing every turn after a capture.
      //
      // Keyed on what the client sent us in THIS request rather than on the toolset, so it stays
      // correct without carrying tool-call state between runs, and can never suppress a result the
      // client does not already hold.
      const clientHeldToolResultIds = new Set<string>(
        (Array.isArray(messages) ? messages : [])
          .filter((m: { role?: string }) => m?.role === 'tool')
          .map((m: { toolCallId?: string; id?: string }) => m.toolCallId || m.id)
          .filter((id: string | undefined): id is string => Boolean(id))
      );

      // A resume must reach the suspended graph, so it stays on the thread the interrupted run
      // used; anything else is a fresh run and gets a fresh checkpoint thread (see
      // `rotateCheckpointThread`). The fallback covers a resume for which we hold no mapping —
      // a client resuming across a server restart — where the client's own id is the best guess.
      const checkpointThreadId = isResume
        ? (checkpointThreads.get(effectiveThreadId) ?? effectiveThreadId)
        : rotateCheckpointThread(effectiveThreadId);

      // Get runnable config with thread_id for checkpointing. config.recursionLimit
      // (when set by the consumer) caps the agent's super-steps per run.
      const runConfig = {
        ...getNewRunnableConfig(config.recursionLimit),
        configurable: { thread_id: checkpointThreadId },
      };

      // Stream the response with typed events. Text runs MUST be delimited
      // (START…CONTENT…END) around tool calls and reasoning: the AG-UI client
      // finalizes a text message once a tool call for it begins, so any text that
      // resumes after a TOOL_CALL_START on the SAME messageId is silently dropped
      // (the "swallowed last line before a tool call" bug). Give each contiguous
      // text run its own id and END it before any tool/reasoning event; tool calls
      // parent to the most recent assistant message id. (GS2-22 / RC-10.)
      let textRunId: string | null = null;
      let lastAssistantId: string = messageId;
      let reasoningMessageId: string | null = null;
      const endTextRun = () => {
        if (textRunId) {
          res.write(encoder.encode({ type: EventType.TEXT_MESSAGE_END, messageId: textRunId }));
          textRunId = null;
        }
      };
      /**
       * [[TUI-C100]] — tool calls this response has STARTED and not yet ended.
       *
       * AG-UI's `TOOL_CALL_END` closes a call's DEFINITION, which is a different fact from the
       * runtime's `tool_end` ("this call has finished"): the runtime now withholds that until a
       * call's own result is known, and a call suspended for a client to fulfil never gets one at
       * all. The protocol does not tolerate the gap — its verifier rejects `RUN_FINISHED` while any
       * tool call is still active, and rejects an `END` for a call it never saw start — so the
       * framing is closed here, from what this response actually emitted, rather than inferred from
       * a runtime event that may legitimately not arrive.
       *
       * Interleaved calls are fine: the verifier keys active calls by id, so a sibling's `START`
       * between another call's `START` and `END` is valid.
       */
      const openToolCalls = new Set<string>();
      const endToolCall = (toolCallId: string) => {
        if (!openToolCalls.delete(toolCallId)) return;
        res.write(encoder.encode({ type: EventType.TOOL_CALL_END, toolCallId }));
      };
      const endReasoning = () => {
        if (reasoningMessageId) {
          res.write(
            encoder.encode({
              type: EventType.REASONING_MESSAGE_END,
              messageId: reasoningMessageId,
            })
          );
          reasoningMessageId = null;
        }
      };

      /**
       * The turn the client asked for — one of three ways of starting the same thread. Which one it
       * was makes no difference to anything after the first attempt.
       */
      const startTurn = (): AsyncGenerator<AgentStreamEvent> => {
        if (isCopilotToolResume) {
          const resumeContent =
            typeof lastMsg.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg.content);
          return activeAgent.streamWithEventsResume(resumeContent, runConfig, [], ac.signal);
        }
        if (forwardedProps?.command?.resume !== undefined) {
          // Follow-up messages piggy-backed on the resume: deliver them to the
          // agent on its next decision turn via Command.update (see
          // GthLangChainAgent.streamWithEventsResume). Accepts plain strings or
          // AG-UI message objects.
          const queued = forwardedProps.command.queuedMessages;
          const queuedMessages: BaseMessage[] = Array.isArray(queued)
            ? queued
                .map((s: unknown) =>
                  typeof s === 'string'
                    ? new HumanMessage(s)
                    : convertMessage(s as Parameters<typeof convertMessage>[0], allowedToolNames)
                )
                .filter((m): m is BaseMessage => Boolean(m))
            : [];
          return activeAgent.streamWithEventsResume(
            forwardedProps.command.resume,
            runConfig,
            queuedMessages,
            ac.signal
          );
        }
        // The system prompt (backstory + guidelines + mode prompt + identity) is composed by the
        // agent itself (GthLangChainAgent) and handed to the graph, so it is not prepended here. A
        // separate, non-first SystemMessage would be rejected by Anthropic.
        // EXT-43: convertMessages (not a bare map) applies the dangling-call guard so a stalled
        // text call replayed in history is not promoted to a native tool_call with no result.
        const langChainMessages: BaseMessage[] = convertMessages(
          (messages || []) as Parameters<typeof convertMessages>[0],
          allowedToolNames
        );
        return activeAgent.streamWithEvents(langChainMessages, runConfig, ac.signal);
      };

      // [[EXT-174]] — **compact and retry once on a context overflow, through the same seam every
      // other surface uses.** This server drives the agent's stream directly, and the seam was a
      // private method of `GthAgentRunner`, so a turn the provider rejected for size ended here as
      // a `RUN_ERROR` where the readline session, the TUI and the editor integrations folded the
      // conversation and carried on. Two ways to close that were weighed from what the code costs:
      //
      // ROUTING THIS SERVER THROUGH `processMessagesWithEvents` was rejected. That driver does
      // three things per turn that are right for a terminal and wrong on this wire. (1) It closes
      // every tool call it saw start and never saw end with an error `tool_result` ("This call did
      // not run."), which is exactly the state of a call the graph suspended for the BROWSER to
      // fulfil — the encoder below would forward it as a `TOOL_CALL_RESULT`, and the client would
      // hold a failed result for the tool it is about to run. That alone breaks client tools.
      // (2) It drains pending approval interrupts through the runner's own gate, which DECIDES them
      // (bypass → allow-list → rater → a human callback that defaults to reject); this server
      // leaves such a graph parked, and changing that is a decision about approvals, not about
      // overflow. (3) It drives one runner-owned thread, where this handler rotates a checkpoint
      // thread per fresh run and pins the suspended one for a resume — and it has no entry point
      // for a client resume at all (`streamWithEventsResume` with the client's value and queued
      // messages). Routing would mean a runner per toolset, a per-request thread API and a new
      // resume driver: three new runner surfaces to reach one seam, plus a semantic fork in the
      // driver for (1).
      //
      // A SEAM OF THIS SERVER'S OWN — catch, classify, compact, retry written a third time — was
      // rejected for the reason EXT-167 gave when it made both runner drivers call one function:
      // three copies of a decision drift.
      //
      // So the seam itself moved. The decision and the retry loop live in `contextOverflowSeam.ts`,
      // the runner's private methods delegate to them, and this handler calls the same functions
      // with its own agent, thread and model. There is exactly one implementation; what keeps it
      // one is that neither caller holds a copy to edit, and a spec on each side pins that the
      // shared loop is what it reaches.
      //
      // The retry continues the SAME thread with an empty message list whichever shape the first
      // attempt took. On a resume, the client's value has already been delivered to the suspended
      // tool and its result committed to state before the model step threw, so re-sending the
      // resume would answer an interrupt that no longer exists, and re-sending the history would
      // append a second copy of it. The browser is told with the `context_compacted` event, put on
      // the wire below as a `CUSTOM` event.
      const overflowHost: ContextOverflowSeamHost = {
        agent: activeAgent,
        runConfig,
        model: config.llm,
        statusUpdate: defaultStatusCallback,
      };
      const eventStream = retryEventTurnOnContextOverflow(
        (attempt) =>
          attempt === 0 ? startTurn() : activeAgent.streamWithEvents([], runConfig, ac.signal),
        overflowHost
      );

      for await (const event of eventStream) {
        switch (event.type) {
          case 'text': {
            if (!textRunId) {
              textRunId = randomUUID();
              lastAssistantId = textRunId;
              res.write(
                encoder.encode({
                  type: EventType.TEXT_MESSAGE_START,
                  messageId: textRunId,
                  role: 'assistant',
                })
              );
            }
            res.write(
              encoder.encode({
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: textRunId,
                delta: event.delta,
              })
            );
            break;
          }
          case 'tool_start': {
            // Close any open text run first so its final line isn't swallowed.
            endTextRun();
            openToolCalls.add(event.id);
            res.write(
              encoder.encode({
                type: EventType.TOOL_CALL_START,
                toolCallId: event.id,
                toolCallName: event.name,
                parentMessageId: lastAssistantId,
              })
            );
            break;
          }
          case 'tool_args': {
            res.write(
              encoder.encode({
                type: EventType.TOOL_CALL_ARGS,
                toolCallId: event.id,
                delta: event.delta,
              })
            );
            break;
          }
          case 'tool_end': {
            endToolCall(event.id);
            break;
          }
          case 'tool_result': {
            // A result always follows the call's own END, so close it here if the runtime did not
            // (a call started in an earlier response, whose framing this one never opened, is
            // simply not open and is left alone).
            endToolCall(event.id);
            // RC-33: never hand a result back to the client that the client itself supplied.
            if (clientHeldToolResultIds.has(event.id)) break;
            res.write(
              encoder.encode({
                type: EventType.TOOL_CALL_RESULT,
                toolCallId: event.id,
                content: event.content,
                role: 'tool',
                messageId: randomUUID(),
              })
            );
            break;
          }
          case 'reasoning_start': {
            // Close any open text run before a reasoning message begins.
            endTextRun();
            reasoningMessageId = randomUUID();
            res.write(
              encoder.encode({
                type: EventType.REASONING_MESSAGE_START,
                messageId: reasoningMessageId,
                role: 'reasoning',
              })
            );
            break;
          }
          case 'reasoning_delta': {
            if (reasoningMessageId) {
              res.write(
                encoder.encode({
                  type: EventType.REASONING_MESSAGE_CONTENT,
                  messageId: reasoningMessageId,
                  delta: event.delta,
                })
              );
            }
            break;
          }
          case 'reasoning_end': {
            endReasoning();
            break;
          }
          case 'context_compacted': {
            // [[EXT-174]] — the session folded the conversation mid-turn and is asking the model
            // again. AG-UI has no event for a notice about the session, and each event it does
            // have fails for the reason EXT-167 rejected the stream's own variants: a text message
            // reaches the client's history and is replayed to the model as the assistant's words
            // on the next turn; a tool result needs a call; `RUN_FINISHED`'s `result` is the end of
            // the run, and this happened in the middle of it. `CUSTOM` is the protocol's extension
            // point — the client's verifier passes it at any point in a run, and a client with no
            // handler for the name ignores it, which is the right degradation. The value carries
            // the numbers AND the rendered notice, as `RUN_FINISHED.result.termination` does: a
            // client can act on the fact without parsing prose, and show the sentence without
            // inventing wording of its own.
            //
            // Any open text run or reasoning message is closed first, as before a tool call: what
            // follows was produced with the summary in place of the older messages, so it is a new
            // message rather than an append to one the client already holds — and a
            // `TEXT_MESSAGE_START` while another text message is open is a protocol error.
            endTextRun();
            endReasoning();
            const value: AgUiContextCompactedValue = {
              cause: event.cause,
              compaction: event.compaction,
              notice: overflowCompactionNotice(event.compaction),
            };
            res.write(
              encoder.encode({
                type: EventType.CUSTOM,
                name: AGUI_CONTEXT_COMPACTED_EVENT,
                value,
              })
            );
            break;
          }
          case 'subagent_event':
            // GS2-25 — a subagent's own activity. The client gets the parent's `gth_subagent` call
            // and its final answer only; the child's calls are not part of this run. (This stream
            // is the agent's own and never merges the subagent channel, so this is defensive.)
            break;
        }
      }

      // Close any still-open text run at the end of the stream.
      endTextRun();
      // [[TUI-C100]] — and any tool call whose definition is still open: one suspended for the
      // client to fulfil, or one the graph interrupted at the approval gate. A run may not finish
      // with a tool call left active.
      for (const toolCallId of [...openToolCalls]) endToolCall(toolCallId);

      // [[EXT-159]] — why the run ended, carried out to the browser on the event that ends it.
      //
      // This surface drives the agent directly rather than through the runner, so the reason is
      // read off the agent — the same value the runner would have handed on, from the same sites.
      // It rides in `result`, which the protocol leaves open for exactly this, as the reason value
      // itself PLUS the rendered notice: a client can act on the classification without parsing our
      // prose, and can show the sentence without inventing its own wording for twenty categories.
      const ended = terminationOf(activeAgent);
      // [[EXT-158]] — and the other thing a client cannot see for itself: the run ended cleanly
      // with its own checklist still carrying work. Read off the agent for the reason the
      // termination is — this surface has no runner — and carried the same way, as the fact PLUS
      // the rendered notice, so a client can act on the counts without parsing our prose.
      //
      // Built as ONE `result` object rather than two conditional spreads of the same key. The two
      // facts are mutually exclusive today by construction (`shouldAnnounceTermination` declines
      // exactly the `completed` ending `shouldAnnounceOutstandingWork` requires), and a pair of
      // spreads would work only for as long as that holds — silently dropping the first the day it
      // stops, which is the kind of change nobody makes deliberately.
      const outstanding = outstandingOf(activeAgent);
      const result: Record<string, unknown> = {};
      if (ended && shouldAnnounceTermination(ended)) {
        result.termination = terminationNotice(ended);
      }
      if (outstanding && shouldAnnounceOutstandingWork(outstanding, ended)) {
        result.outstandingWork = outstandingWorkNotice(outstanding);
      }
      // RUN_FINISHED
      res.write(
        encoder.encode({
          type: EventType.RUN_FINISHED,
          threadId: effectiveThreadId,
          runId: effectiveRunId,
          ...(Object.keys(result).length > 0 ? { result } : {}),
        })
      );

      finished = true;
      res.end();
    } catch (error) {
      // A client-initiated abort isn't an error — the socket is already gone, so
      // there's nothing to write to. Only surface RUN_ERROR for real failures.
      if (ac.signal.aborted) {
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      // [[EXT-159]] — the classification travels with the failure, in the protocol's own `code`
      // field. `message` is the provider's prose, which is all this class of fault has ever
      // arrived as; `code` is the one short token that says which of a dozen unrelated causes it
      // was, and a client reads it without matching a sentence. Read from the ERROR first: the
      // reason was attached to it at the site that classified it, and that inner site's answer
      // outranks anything a later reader can derive.
      const failed = terminationReasonOf(error) ?? terminationOf(activeAgent);
      res.write(
        encoder.encode({
          type: EventType.RUN_ERROR,
          message: errorMessage,
          ...(failed ? { code: terminationCode(failed) } : {}),
        })
      );
      res.end();
    }
  });

  // CFG-61 — did a model actually resolve? Both status endpoints answer from this rather than from
  // the fact that a request arrived, which is the whole of what they used to report.
  //
  // The test is {@link isUsableModel}, core's own, imported rather than re-implemented: the loader
  // asks it to decide whether the provider layer still has work to do, and this asks it to decide
  // whether the server can answer a run. They are one question, and two copies of it would drift
  // into the server calling a value a model that the loader would have sent away to be built.
  //
  // Importing a VALUE from core's config barrel costs this module nothing at load time, which is
  // worth stating because `apiCommand` keeps its own import of this file lazy on purpose and a
  // reader may reasonably wonder. `GthLangChainAgent` — constructed below, so unambiguously a
  // runtime import — itself imports values from that barrel, so it was already evaluated in this
  // module's graph before this line existed. Measured on the built output, not assumed.
  //
  // Asked here rather than as a guard above `agent.init`, for two reasons. Refusing the boot would
  // put this server's answer where no client can read it — an embedder that starts the server to
  // find out what it got would get an exception instead of an endpoint — and it would leave the
  // unhealthy branch of both handlers unreachable, so no test could ever show them reporting
  // anything but `ok`. It is also asked ONCE, above both handlers, so the two endpoints cannot
  // contradict each other about the same config.
  //
  // `startAgUiServer` is an exported entry point, and its note on DEFAULT_AGUI_HOST says why that
  // matters: an embedder calls it with a config that never went through the loader, so the server
  // cannot assume the routing that would have built a raw `{ type, model }` spec ever ran.
  const modelResolved = isUsableModel(config.llm);

  // Health check.
  //
  // This is a readiness answer and its readers key on the HTTP code, not the body — a CI probe, a
  // container orchestrator, a port smoke test. With no model every run this server exists to serve
  // fails, so the honest code is 503: unavailable, not degraded. The body names the cause, because
  // a bare code sends whoever reads it to the logs to find out which of a dozen things went wrong.
  //
  // The healthy answer is unchanged, `{ status: 'ok' }` with no added key, because clients and the
  // AG-UI integration test already read it by exact shape. Only the branch that was lying moved.
  app.get('/health', (_req, res) => {
    if (!modelResolved) {
      res.status(503).json({
        status: 'error',
        reason: 'No model resolved: this server cannot answer a run.',
      });
      return;
    }
    res.json({ status: 'ok' });
  });

  // Agent metadata — lets clients display which model/provider is serving them. The read itself
  // lives in agUiCapabilities so this route and the capability declaration cannot describe the
  // same model differently.
  app.get('/info', (_req, res) => {
    if (!modelResolved) {
      // 200, unlike `/health`: the metadata request itself succeeded, and here the payload IS the
      // answer rather than the code — a client asking what is serving it gets told, and told the
      // truth. `status` carries it, and `provider`/`model` are null rather than echoed back from
      // the config, because `modelDisplayName` and a raw spec's own `model` are both the name the
      // user ASKED for. Reporting one names a model that was never built, which is the same false
      // report as `ok` and harder to spot, since it reads exactly like a working server.
      res.json({ status: 'error', provider: null, model: null });
      return;
    }
    // The resolved branch reads through the shared helper rather than inline: it is the same read
    // the capability declaration makes, so the two routes cannot describe a working model
    // differently. The helper is the CFG-61 inline read unchanged, moved, not rewritten. What the
    // guard above does NOT share with the declaration is documented on the helper itself.
    res.json({ status: 'ok', ...describeConfiguredModel(config) });
  });

  // [[EXT-166]] — AG-UI capability discovery. The protocol defines the declaration's shape and the
  // client hook and no transport for it, so this follows the ADK middleware's convention: JSON on a
  // sibling path of the run endpoint, for a client to parse with `AgentCapabilitiesSchema`.
  //
  // `:agentId` is ignored here exactly as the run route above ignores it — one configured agent
  // answers on every id, and a capability declaration that varied by a path segment the run route
  // does not read would describe a routing this server does not do.
  //
  // The body is built per request rather than once at boot because the declaration is a snapshot of
  // the current state ("if tools are added, the next call reflects them"), and because building it
  // here would be the second source of truth agUiCapabilities.ts exists to avoid.
  //
  // ## Two paths, ONE handler
  //
  // `/agents/:agentId/capabilities` is canonical: it is the shorter path and the one this server
  // documents. `/agents/:agentId/run/capabilities` is an alias, and it exists because the ag-ui
  // TypeScript client does not get told the URL — it DERIVES it. `ADKAgent.capabilitiesUrl()`
  // appends `/capabilities` to the agent's own run URL, so a stock client pointed at our run
  // endpoint asks for the longer path and would get a 404 from the canonical route alone.
  //
  // That method is `protected`, so a consumer can override it — but the reason for copying this
  // convention at all is to be discoverable by a client written against any other ag-ui server, and
  // an endpoint every consumer must subclass to find does not deliver that. The override stays
  // possible; it stops being required.
  //
  // **One handler bound to both, deliberately.** Registering a second inline body here would put
  // the second source of truth that `agUiCapabilities.ts` exists to remove one route registration
  // away from it — and the copy that drifts is always the one nobody is reading.
  const capabilitiesHandler: RequestHandler = (_req, res) => {
    res.json(buildAgUiCapabilities(config, agent));
  };
  app.get('/agents/:agentId/capabilities', capabilitiesHandler);
  app.get('/agents/:agentId/run/capabilities', capabilitiesHandler);

  return new Promise<Server>((resolve, reject) => {
    let settled = false;

    // The listen callback firing is NOT evidence of a bind. Express wraps the callback in `once()`
    // and registers it as the server's `error` listener as well as its `listening` one, so a bind
    // that failed runs it exactly like a bind that succeeded — and the presence of that listener is
    // also what keeps node from making an EADDRINUSE loud. The socket is the only witness:
    // `server.listening` says whether the bind happened, and the `error` event carries why it did
    // not. Announcing a server on a port another process holds is worse than a wrong message — the
    // per-worktree port allocation that keeps two lanes apart depends on a collision being loud.
    const server = app.listen(port, requestedHost, () => {
      if (!server.listening) {
        // The bind failed. The `error` handler below has the reason and rejects; saying anything
        // here would be the banner this guard exists to withhold.
        return;
      }
      settled = true;
      // Everything below is read off the bound socket rather than from the arguments, because the
      // two are not always the same: port 0 asks the OS to choose one, and a host such as
      // `localhost` is a name the resolver turns into whichever address actually got bound.
      // Repeating the request would name an endpoint that connects to nothing, and — the reason
      // this server had a security bug — would describe a reachability the socket does not have.
      const address = server.address();
      const bound = typeof address === 'object' && address !== null ? address : null;
      if (!bound) {
        // `address()` gave a pipe path, or nothing. It cannot happen behind the `listening` guard
        // with a numeric port, and if it ever did, the one thing not to do is fall back to the
        // requested host and claim a reachability nothing measured. Name the port asked for and
        // make no claim about the interface at all.
        displayInfo(`AG-UI server listening on port ${port}`);
        resolve(server);
        return;
      }
      const urlHost = formatUrlHost(bound.address);
      displayInfo(`AG-UI server listening at http://${urlHost}:${bound.port}`);
      displayInfo(`AG-UI endpoint: POST http://${urlHost}:${bound.port}/agents/{agentId}/run`);
      // Four addresses, four sentences, because a sentence naming one condition that fires for
      // more of them is false on the ones it does not describe. A wildcard and a specific
      // non-loopback interface are both reachable off this machine and differ only in what makes
      // them so; loopback is not reachable off it at all. The two wildcards differ from each
      // other as well, which is why `0.0.0.0` gets its own clause: it is every IPv4 interface and
      // no IPv6 one, so calling it every network interface describes `::` instead.
      if (isLoopbackAddress(bound.address)) {
        displayInfo(
          `AG-UI server is bound to ${bound.address}, a loopback address, so only clients on this ` +
            `machine can reach it. To accept connections from the network, pass --host 0.0.0.0 ` +
            `(or :: for IPv6 as well) or set commands.api.host.`
        );
      } else {
        const wildcard = wildcardFamilyOf(bound.address);
        let scope: string;
        if (wildcard === 'ipv4') {
          scope = 'which is every IPv4 network interface on this machine, ';
        } else if (wildcard === 'dual') {
          scope = 'which is every network interface on this machine, ';
        } else {
          scope = 'which is not a loopback address, ';
        }
        displayWarning(
          `WARNING: AG-UI server is bound to ${bound.address}, ` +
            scope +
            `so any host that can route to it can reach this server on port ${bound.port}. ` +
            `The endpoint is unauthenticated: reaching it is enough to run the agent with the ` +
            `tools this configuration gives it.`
        );
      }
      resolve(server);
    });

    server.on('error', (err: Error) => {
      if (settled) {
        // The server was up and has now failed. Nothing is waiting on the boot promise any more,
        // and express's own callback has already been spent, so without this the failure would be
        // absorbed in silence.
        displayError(`AG-UI server error: ${err.message}`);
        return;
      }
      settled = true;
      // The host is named too: a host that does not resolve, or an address this machine does not
      // hold, fails through here, and a message carrying only the port cannot say which of the two
      // it was.
      reject(
        new Error(
          `AG-UI server failed to listen on port ${port} (host ${requestedHost}): ${err.message}`
        )
      );
    });
  });
}
