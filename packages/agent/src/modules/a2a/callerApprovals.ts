/**
 * GS2-125 — the caller-approvals extension: how an A2A client asks a served gth to let it answer
 * the approvals its own tasks raise, and the shapes both sides exchange.
 *
 * ## The opt-in signal: an A2A extension, declared on the card
 *
 * The served card lists {@link CALLER_APPROVALS_EXTENSION_URI} under `capabilities.extensions`,
 * `required: false`. A client opts in per message, by naming the URI in the message's
 * `extensions` field or in the `A2A-Extensions` request header (both are read; the SDK client sets
 * the header, and the field survives any transport). A message that names neither gets headless.
 *
 * An extension rather than a metadata flag because it is the protocol's own mechanism for exactly
 * this: a capability the card advertises and a client activates, which the SDK already reads off
 * the card and the request. A metadata key would be a private convention nothing advertises, so a
 * client could not discover that the server answers it.
 *
 * ## The exchange
 *
 * A gated call parks the task at `INPUT_REQUIRED`. Its status message carries one data part in
 * the shape `gth_subagent` lifts (LangChain's human-in-the-loop request), plus an `id` per request:
 * `{ actionRequests: [{ id, name, args, description? }], reviewConfigs: [{ actionName,
 * allowedDecisions: ['approve', 'reject'] }] }`. The client answers with a follow-up message on the
 * same task carrying a data part
 * `{ decisions: [{ id, type: 'approve' } | { id, type: 'reject', message? }] }`, one decision per
 * request, in order, each echoing its request's `id`.
 *
 * **A decision is bound to the call it answers.** The `id` is minted fresh each time a call parks,
 * so an answer can only decide the call its sender was shown. Without it, a resent or delayed
 * approval (an HTTP retry, a proxy replay) would approve whatever call happened to be parked next,
 * one the sender never saw. A follow-up that does not bind (a missing or stale `id`, the wrong
 * number of decisions, no decisions at all) or that reuses a `messageId` already seen on the task
 * is **not an answer**: the call stays parked and the task stays at `INPUT_REQUIRED`, re-sending
 * the request with the reason. A bound decision of any type but `approve` is a refusal, never an
 * approval.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import type { Message } from '@a2a-js/sdk';
import type { PendingToolInterrupt, ToolApprovalReply } from '@gaunt-sloth/core/core/types.js';
import { readData } from '#src/modules/a2a/parts.js';

/** The caller-approvals extension URI: the card declares it, a client names it to opt in. */
export const CALLER_APPROVALS_EXTENSION_URI =
  'https://github.com/pukeko-robotics/gaunt-sloth/a2a/extensions/caller-approvals/v1';

/** The card's declaration of the extension. */
export const CALLER_APPROVALS_EXTENSION = {
  uri: CALLER_APPROVALS_EXTENSION_URI,
  description:
    'Name this extension on a message to answer the approvals your own task raises: a gated ' +
    'call then parks the task at input-required instead of failing it.',
  required: false,
} as const;

/** One pending call, as an `INPUT_REQUIRED` status message carries it. */
export interface CallerActionRequest {
  /** Minted when the call parks; the decision must echo it. See the module docs. */
  id: string;
  name: string;
  args: Record<string, unknown>;
  description?: string;
}

/** The data part value an `INPUT_REQUIRED` status message carries. */
export interface CallerApprovalRequest {
  actionRequests: CallerActionRequest[];
  reviewConfigs: { actionName: string; allowedDecisions: ['approve', 'reject'] }[];
}

/** Whether a message, or the request it came in on, opts in to caller approvals. */
export function optsInToCallerApprovals(
  message: Message | undefined,
  requestedExtensions: readonly string[] | undefined
): boolean {
  return (
    (message?.extensions ?? []).includes(CALLER_APPROVALS_EXTENSION_URI) ||
    (requestedExtensions ?? []).includes(CALLER_APPROVALS_EXTENSION_URI)
  );
}

/**
 * The request for one pending call. A call lifted from a `gth_subagent` child says so in its
 * description, so the caller is not asked about a call the served agent itself did not make.
 */
export function callerApprovalRequest(
  pending: PendingToolInterrupt,
  id: string
): CallerApprovalRequest {
  const description = pending.origin
    ? `Requested by the subagent ${pending.origin.name}.`
    : undefined;
  return {
    actionRequests: [
      {
        id,
        name: pending.name,
        args: pending.args ?? {},
        ...(description ? { description } : {}),
      },
    ],
    reviewConfigs: [{ actionName: pending.name, allowedDecisions: ['approve', 'reject'] }],
  };
}

/**
 * The client side: the decisions a gth `a2aAgents` tool sends for one parked round, from the value
 * its own session's drain loop resumed the lifted interrupt with. Only `type`, a rejection's
 * `message`, and the `id` of the request each decision answers go to the remote agent; the id
 * binds the decision to the call the session was shown. Anything that is not one decision per
 * request is answered with refusals, so a malformed resume can never approve a call.
 *
 * @param answer - The resume value.
 * @param requests - The round's requests, as the remote agent sent them.
 */
export function decisionsFor(answer: unknown, requests: readonly { id?: unknown }[]): unknown[] {
  const idOf = (index: number) =>
    typeof requests[index]?.id === 'string' ? { id: requests[index].id as string } : {};
  const decisions = (answer as { decisions?: unknown } | undefined)?.decisions;
  if (Array.isArray(decisions) && decisions.length === requests.length) {
    return decisions.map((d, index) => {
      const decision = d as { type?: unknown; message?: unknown } | null;
      if (decision?.type === 'approve') return { ...idOf(index), type: 'approve' };
      return typeof decision?.message === 'string'
        ? { ...idOf(index), type: 'reject', message: decision.message }
        : { ...idOf(index), type: 'reject' };
    });
  }
  return requests.map((_, index) => ({
    ...idOf(index),
    type: 'reject',
    message: 'The approval answer for this remote call was malformed.',
  }));
}

const UNREADABLE_ANSWER =
  "The caller's answer to this approval could not be read, so the call was refused.";

/**
 * What a follow-up message amounts to: an answer to the parked request, or not an answer at all
 * (`notAnswer`, the reason to send back), in which case the call stays parked.
 */
export type CallerDecisionReading = { reply: ToolApprovalReply } | { notAnswer: string };

/**
 * The caller's answer, from a follow-up message, as the runner's approval reply.
 *
 * **It must bind to the parked request** (see the module docs): exactly one decision per request,
 * each echoing its request's `id`. Anything that does not bind is `notAnswer`.
 *
 * **An approval is always `once`, and a refusal never carries a scope.** A remote caller's answer
 * must not write a sticky grant or refusal: at `always` that would edit this machine's project
 * allow or deny file, and at `session` it would land in a store every caller of this principal's
 * runner shares. A bound decision whose type is not `approve` or `reject` is a refusal.
 *
 * @param message - The follow-up message.
 * @param request - The request the task is parked on.
 */
export function readCallerDecision(
  message: Message | undefined,
  request: CallerApprovalRequest
): CallerDecisionReading {
  const expected = request.actionRequests.map((action) => action.id);
  const decisions = readData(message, 'decisions');
  if (!Array.isArray(decisions) || decisions.length === 0) {
    return { notAnswer: 'The message carried no decisions for the parked call.' };
  }
  if (decisions.length !== expected.length) {
    return {
      notAnswer:
        `The message carried ${decisions.length} decisions for ${expected.length} parked ` +
        `call(s); send exactly one per call.`,
    };
  }
  const bound = decisions.every(
    (decision, index) =>
      typeof (decision as { id?: unknown } | null)?.id === 'string' &&
      (decision as { id: string }).id === expected[index]
  );
  if (!bound) {
    return {
      notAnswer:
        'The decision does not name the call parked now (its id is missing or is from an ' +
        'earlier request), so it was not applied.',
    };
  }
  const decision = decisions[0] as { type?: unknown; message?: unknown };
  if (decision.type === 'approve') return { reply: { type: 'approve', scope: 'once' } };
  if (decision.type === 'reject') {
    return {
      reply:
        typeof decision.message === 'string' && decision.message.trim().length > 0
          ? { type: 'reject', message: decision.message }
          : { type: 'reject' },
    };
  }
  return { reply: { type: 'reject', message: UNREADABLE_ANSWER } };
}
