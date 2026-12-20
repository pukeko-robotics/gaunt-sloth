/**
 * GS2-123 — `a2a_peer`: the tool through which this session's agent talks to the A2A agent the user
 * connected with `/a2a connect`, usually another gth session exposed with `/a2a expose`.
 *
 * ## Why it is bound from session start, empty (design note F2)
 *
 * A runner resolves its tools once, in `init`, and hands them to the graph it builds there. Nothing
 * re-initialises a runner during a session, and doing so would throw away the graph and every MCP
 * connection. So a tool cannot be added when the user connects a peer: the tool has to exist from
 * the start, and `/a2a connect` only fills its {@link A2APeerSlot}. Until then a call answers
 * {@link A2A_NO_PEER_ANSWER}.
 *
 * ## Why approvals take no path of their own
 *
 * The call logic is `A2AAgentTool.ts`'s {@link createRemoteAgentCaller}, the same one every
 * `a2aAgents` tool uses. A peer's gated call parks at `INPUT_REQUIRED`, is lifted into this graph
 * with `interrupt()` marked `gthRemoteAgent`, and this session's approval gate decides it, named
 * after the peer, exactly as for a configured agent. GS2-125's ruling on who answers a remote
 * agent's approval (always a prompt in an interactive session, one line at `bypass`, never this
 * session's rung, rater or allow list) is applied by that gate, once. A second route here would be
 * a second copy of that rule, which is how GS2-125 Task 3 found it missing.
 *
 * ## Which agent a call reaches
 *
 * The slot is read when a call starts. A call already under way, including one waiting on an
 * approval, keeps the agent it started with, so a connect, a disconnect or a swap affects only the
 * next call.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import type { GthCommand } from '@gaunt-sloth/core/core/types.js';
import { debugLog } from '@gaunt-sloth/core/utils/debugUtils.js';
import {
  createRemoteAgentCaller,
  type A2AAgentToolOptions,
  type A2ARemoteAgent,
} from '#src/tools/A2AAgentTool.js';

/** The tool's name. */
export const A2A_PEER_TOOL_NAME = 'a2a_peer';

/** What the tool answers while no peer is connected. */
export const A2A_NO_PEER_ANSWER =
  'No peer is connected; the user can connect one with /a2a connect.';

/** A connected peer. */
export interface A2APeer extends A2ARemoteAgent {
  /** The base URL it was reached at, for the user's notices. */
  url: string;
}

/** The one peer a session's `a2a_peer` reaches, or none. Filled and cleared by `/a2a`. */
export class A2APeerSlot {
  private peer: A2APeer | undefined;

  /** The connected peer, or `undefined`. */
  current(): A2APeer | undefined {
    return this.peer;
  }

  /** Connect `peer`, returning the one it replaced. */
  set(peer: A2APeer): A2APeer | undefined {
    const previous = this.peer;
    this.peer = peer;
    return previous;
  }

  /** Disconnect, returning the peer that was connected. */
  clear(): A2APeer | undefined {
    const previous = this.peer;
    this.peer = undefined;
    return previous;
  }
}

/**
 * Whether a session running `command` is offered `a2a_peer`.
 *
 * **PROVISIONAL, pending Andrew's ruling on the GS2-123 design note's Q4.** Decided here and
 * nowhere else: the tool is bound in every `chat` and `code` session, so `/a2a connect` works
 * without a config edit, at the cost of one more small tool schema in every turn. The alternative
 * on the table is binding it only when a config key opts in.
 */
export function bindsA2APeerTool(command: GthCommand | undefined): boolean {
  return command === 'chat' || command === 'code';
}

/**
 * Build `a2a_peer` over `slot`. See the module docs.
 * @experimental
 */
export function createA2APeerTool(slot: A2APeerSlot, options: A2AAgentToolOptions = {}) {
  const call = createRemoteAgentCaller(options);
  return tool(
    async ({ message }: { message: string }, runConfig) => {
      debugLog(`Tool ${A2A_PEER_TOOL_NAME} called with message: ${message}`);
      return call(() => slot.current() ?? A2A_NO_PEER_ANSWER, message, runConfig);
    },
    {
      name: A2A_PEER_TOOL_NAME,
      description:
        'Send a message to the peer agent the user connected with /a2a connect, usually another ' +
        'Gaunt Sloth session, and return its answer. Use it when the user asks you to talk to, ' +
        'ask or hand work to the peer. Answers that no peer is connected when there is none.',
      schema: z.object({
        message: z.string().describe('The message or task description to send to the peer.'),
      }),
    }
  );
}
