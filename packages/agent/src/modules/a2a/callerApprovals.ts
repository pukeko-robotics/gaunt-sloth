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
 * the shape `gth_subagent` lifts (LangChain's human-in-the-loop request):
 * `{ actionRequests: [{ name, args, description? }], reviewConfigs: [{ actionName,
 * allowedDecisions: ['approve', 'reject'] }] }`. The client answers with a follow-up message on the
 * same task carrying a data part `{ decisions: [{ type: 'approve' } | { type: 'reject', message? }] }`,
 * one decision per request. Anything else is read as a refusal, never as an approval.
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
export function callerApprovalRequest(pending: PendingToolInterrupt): CallerApprovalRequest {
  const description = pending.origin
    ? `Requested by the subagent ${pending.origin.name}.`
    : undefined;
  return {
    actionRequests: [
      { name: pending.name, args: pending.args ?? {}, ...(description ? { description } : {}) },
    ],
    reviewConfigs: [{ actionName: pending.name, allowedDecisions: ['approve', 'reject'] }],
  };
}

const UNREADABLE_ANSWER =
  "The caller's answer to this approval could not be read, so the call was refused.";

/**
 * The caller's answer, from a follow-up message, as the runner's approval reply.
 *
 * **An approval is always `once`, and a refusal never carries a scope.** A remote caller's answer
 * must not write a sticky grant or refusal: at `always` that would edit this machine's project
 * allow or deny file, and at `session` it would land in a store every caller of this principal's
 * runner shares. Anything other than exactly one recognisable decision is a refusal.
 */
export function readCallerDecision(message: Message | undefined): ToolApprovalReply {
  const decisions = readData(message, 'decisions');
  if (!Array.isArray(decisions) || decisions.length !== 1) {
    return { type: 'reject', message: UNREADABLE_ANSWER };
  }
  const decision = decisions[0] as { type?: unknown; message?: unknown } | null;
  if (decision?.type === 'approve') return { type: 'approve', scope: 'once' };
  if (decision?.type === 'reject') {
    return typeof decision.message === 'string' && decision.message.trim().length > 0
      ? { type: 'reject', message: decision.message }
      : { type: 'reject' };
  }
  return { type: 'reject', message: UNREADABLE_ANSWER };
}
