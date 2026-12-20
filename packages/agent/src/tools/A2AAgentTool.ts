/**
 * LangChain tool for interacting with A2A protocol agents.
 *
 * ## GS2-125 — answering a remote agent's approvals in this session
 *
 * When the session answers approvals (`gth chat`, `code`, a served agent), the tool opts in to the
 * caller-approvals extension (see `callerApprovals.ts`). A served gth then parks a gated call at
 * `INPUT_REQUIRED` instead of failing it. The tool lifts the request into this session's graph
 * with a LangGraph `interrupt()`, as `gth_subagent` lifts a child's, marked `gthRemoteAgent`. This
 * session's own approval gate then decides it, at the live rung, and the prompt names the remote
 * agent. The answer goes back to the remote task as a follow-up: an approval runs the call there,
 * a rejection reports it.
 *
 * A remote call is about a tool on another machine, so the gate does not consult this session's
 * allow list or grants for it, and records nothing sticky (see `SubagentInterruptOrigin.kind`).
 *
 * A session that cannot answer approvals (`api ag-ui`) does not opt in: a lifted interrupt there
 * would have nobody to answer it. Its calls to a served gth get headless.
 *
 * LangGraph runs a tool body again from the top when the graph resumes, so each call's exchange is
 * kept by tool-call id: a replay walks the rounds already made, and each `interrupt()` returns its
 * stored answer, instead of sending the message again.
 *
 * ## GS2-123 — one exchange for every remote-agent tool
 *
 * The exchange lives in {@link createRemoteAgentCaller}, which both tools that reach another agent
 * share: `a2a_agent_<id>`, whose agent is fixed by config, and `a2a_peer` (`A2APeerTool.ts`), whose
 * agent the user picks with `/a2a connect` while the session runs. The caller is told which agent
 * to reach when a call starts, and the exchange keeps that agent, so a replay after an approval
 * goes back to the same agent even if the user has connected another one since. A replay that
 * finds no exchange is refused rather than sent again (see `isResumedCall`): the agent it would
 * reach and the request the approval would answer are both unknown to it.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import type { Message, Task } from '@a2a-js/sdk';
import { TaskState } from '@a2a-js/sdk';
import { tool } from '@langchain/core/tools';
import { getConfig, interrupt } from '@langchain/langgraph';
import { z } from 'zod';
import { A2AClientWrapper, type A2AClientConfig } from '#src/modules/a2a/A2AClientWrapper.js';
import {
  CALLER_APPROVALS_EXTENSION_URI,
  decisionsFor,
  type CallerActionRequest,
} from '#src/modules/a2a/callerApprovals.js';
import { dataPart, textPart } from '#src/modules/a2a/parts.js';
import { readActionRequests } from '#src/modules/a2a/subagentTool.js';
import { debugLog } from '@gaunt-sloth/core/utils/debugUtils.js';

/** Options for {@link createA2AAgentTool} beyond the agent's own config. */
export interface A2AAgentToolOptions {
  /**
   * GS2-125 — opt in to the caller-approvals extension and lift a parked remote call into this
   * session's approval gate. Only for a session that answers approvals; see the module docs.
   */
  answerRemoteApprovals?: boolean;
}

/**
 * GS2-123 — the agent one call reaches: the client it is reached through, and the name its
 * approval requests are shown under in this session's prompt.
 */
export interface A2ARemoteAgent {
  /** Shown in the approval prompt. Non-empty, one line. */
  name: string;
  client: Pick<A2AClientWrapper, 'sendMessage' | 'sendRaw'>;
}

/** One `INPUT_REQUIRED` round of a remote task. */
interface RemoteRound {
  /** As the remote agent sent them; `id` is absent only from a server that does not mint one. */
  requests: (Omit<CallerActionRequest, 'id'> & { id?: string })[];
  delivered: boolean;
}

/** One tool call's exchange with the remote agent. */
interface RemoteExchange {
  /** The agent this call reached when it started, which every later round goes back to. */
  remote: A2ARemoteAgent;
  taskId: string;
  contextId: string;
  rounds: RemoteRound[];
  outcome?: string;
}

/** How many calls' exchanges are kept for replay. Older ones are long finished. */
const MAX_KEPT_EXCHANGES = 100;

/**
 * The tool's answer when a resumed call finds no exchange kept for it: refused rather than sent
 * again, because neither the agent it would reach nor the request the approval answered is known.
 */
export const A2A_RESUMED_WITHOUT_EXCHANGE_ANSWER =
  'Not sent: this call was waiting on an approval, and the request that approval answered is no ' +
  'longer held, so it cannot be matched to the answer. Ask the agent again if it is still needed.';

/**
 * The tool's answer when a remote agent parks a task without saying which task it is. See
 * `record`.
 */
export const A2A_UNIDENTIFIED_TASK_ANSWER =
  'Refused: the remote agent asked for an approval without naming its task, so the request ' +
  'cannot be attributed to it and was not shown.';

/**
 * Is the graph resuming the task this tool body runs in? LangGraph re-runs a tool body from the
 * top on resume, and the exchange map is what lets a replay walk the rounds already made instead
 * of sending again. When a resumed call finds no exchange (a new process resumed a checkpoint,
 * or the entry was evicted), sending afresh would put the message to whatever agent is reached
 * now, and the replayed `interrupt()` would hand the earlier answer to a request nobody saw. So a
 * resumed call with no exchange refuses instead.
 *
 * LangGraph exposes no public "is resuming" signal; this reads the task's scratchpad, which is
 * where `interrupt()` itself reads its resume values from (`@langchain/langgraph`'s
 * `interrupt.js`). A resume value pending for this task, or a resume given to the whole graph, is
 * a resume. Outside a graph there is nothing to resume.
 */
function isResumedCall(): boolean {
  let configurable: Record<string, unknown> | undefined;
  try {
    configurable = getConfig()?.configurable;
  } catch {
    return false;
  }
  const scratchpad = configurable?.__pregel_scratchpad as
    { resume?: unknown[]; nullResume?: unknown } | undefined;
  return (scratchpad?.resume?.length ?? 0) > 0 || scratchpad?.nullResume !== undefined;
}

/** Thrown by `record` for a parked task with no id; reported as the tool's answer. */
class UnidentifiedRemoteTaskError extends Error {}

/**
 * Read a result into the exchange: one more round when the task parked, else the outcome.
 *
 * A parked task must name itself. Its id goes into the interrupt's `gthRemoteAgent` mark, and the
 * approval gate recognises a remote agent's request by that mark alone, so a task with no id would
 * have its request judged as this session's own call. It is refused before any interrupt.
 */
function record(exchange: RemoteExchange, result: Message | Task): void {
  const task = 'status' in result ? (result as Task) : undefined;
  if (task) {
    exchange.taskId = task.id;
    exchange.contextId = task.contextId;
  }
  const requests =
    task?.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED
      ? readActionRequests(task.status.message)
      : undefined;
  if (requests && requests.length > 0) {
    if (typeof task?.id !== 'string' || task.id.length === 0) {
      throw new UnidentifiedRemoteTaskError(A2A_UNIDENTIFIED_TASK_ANSWER);
    }
    exchange.rounds.push({ requests, delivered: false });
    return;
  }
  exchange.outcome = A2AClientWrapper.resultText(result);
}

/**
 * GS2-123 — run one tool call against a remote agent. `pick` is asked for the agent only when a
 * call starts: a replay of a call already under way goes back to the agent it started with. When
 * `pick` returns a string, there is no agent to reach, and that string is the tool's answer.
 */
export type RemoteAgentCall = (
  pick: () => A2ARemoteAgent | string,
  message: string,
  runConfig: unknown
) => Promise<string>;

/**
 * GS2-123 — the call logic every remote-agent tool shares, with its own exchanges kept for replay.
 * See the module docs.
 * @experimental
 */
export function createRemoteAgentCaller(options: A2AAgentToolOptions = {}): RemoteAgentCall {
  const exchanges = new Map<string, RemoteExchange>();

  const lifted = async (exchange: RemoteExchange, callId: string): Promise<string> => {
    const { remote } = exchange;
    for (let index = 0; ; index++) {
      if (exchange.outcome !== undefined) return exchange.outcome;
      const round = exchange.rounds[index];
      if (!round) return 'The remote agent stopped without an answer.';
      // No try/catch around this call: on a first pass it throws LangGraph's GraphInterrupt, which
      // must reach the graph untouched for this session to suspend.
      const answer = interrupt({
        actionRequests: round.requests,
        reviewConfigs: round.requests.map((request) => ({
          actionName: request.name,
          allowedDecisions: ['approve', 'reject'],
        })),
        gthRemoteAgent: {
          name: remote.name,
          taskId: exchange.taskId,
          parentToolCallId: callId,
        },
      });
      if (!round.delivered) {
        round.delivered = true;
        record(
          exchange,
          await remote.client.sendRaw(
            [dataPart({ decisions: decisionsFor(answer, round.requests) })],
            { taskId: exchange.taskId, contextId: exchange.contextId }
          )
        );
      }
    }
  };

  return async (pick, message, runConfig) => {
    const callId = (runConfig as { toolCall?: { id?: string } } | undefined)?.toolCall?.id;
    try {
      if (options.answerRemoteApprovals && callId) {
        let exchange = exchanges.get(callId);
        if (!exchange) {
          if (isResumedCall()) return A2A_RESUMED_WITHOUT_EXCHANGE_ANSWER;
          const remote = pick();
          if (typeof remote === 'string') return remote;
          exchange = { remote, taskId: '', contextId: '', rounds: [] };
          exchanges.set(callId, exchange);
          while (exchanges.size > MAX_KEPT_EXCHANGES) {
            exchanges.delete(exchanges.keys().next().value as string);
          }
          record(
            exchange,
            await remote.client.sendRaw([textPart(message)], {
              extensions: [CALLER_APPROVALS_EXTENSION_URI],
            })
          );
        }
        return await lifted(exchange, callId);
      }
      const remote = pick();
      if (typeof remote === 'string') return remote;
      return await remote.client.sendMessage(message);
    } catch (error) {
      // LangGraph's suspension is control flow, not a failure: it must reach the graph.
      if ((error as Error)?.name === 'GraphInterrupt') throw error;
      if (error instanceof UnidentifiedRemoteTaskError) return error.message;
      return `Error communicating with agent: ${(error as Error).message}`;
    }
  };
}

/**
 * Creates a LangChain tool for communicating with an A2A agent.
 * The tool will be named `a2a_agent_<agentId>`.
 * @param config - A2A agent configuration, with any `headers` already resolved to strings
 * @param options - See {@link A2AAgentToolOptions}.
 * @returns The tool for the agent
 * @experimental
 */
export const createA2AAgentTool = (config: A2AClientConfig, options: A2AAgentToolOptions = {}) => {
  const remote: A2ARemoteAgent = { name: config.agentId, client: new A2AClientWrapper(config) };
  const call = createRemoteAgentCaller(options);
  return tool(
    async ({ message }: { message: string }, runConfig) => {
      debugLog(`Tool a2a_agent_${config.agentId} called with message: ${message}`);
      return call(() => remote, message, runConfig);
    },
    {
      name: `a2a_agent_${config.agentId}`,
      description: `Interact with the external A2A agent '${config.agentId}'. Use this tool to delegate tasks or ask questions to the external agent.`,
      schema: z.object({
        message: z.string().describe('The message or task description to send to the agent.'),
      }),
    }
  );
};
