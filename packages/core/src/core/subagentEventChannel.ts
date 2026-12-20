/**
 * GS2-25 — the live route for a subagent's activity: a sibling of `toolOutputChannel`, carrying
 * what a `gth_subagent` child does while it runs as {@link SubagentStreamEvent}s keyed by the
 * parent's tool-call id.
 *
 * ## Why a channel of its own
 *
 * The parent's typed events come from its own graph stream, which a tool cannot write into, so a
 * child's events need a side route into the TUI the same way live tool output does. They do not
 * share `toolOutputChannel`'s listener because they are not the parent's: the TUI folds every
 * `tool_output` into the parent's live turn, so a child's activity sent that way would draw rows in
 * the parent's frame for calls the parent never made. Sent here, each event arrives wrapped in
 * `subagent_event` with the parent call it belongs to. The turn fold ignores that variant and the
 * subagent tree folds it, so the main frame shows only the parent's own `gth_subagent` row.
 *
 * ## The scope
 *
 * {@link runInSubagentScope} marks everything a child does while it runs, through Node's
 * `AsyncLocalStorage`, with the parent call it runs under. Code that emits from inside a child
 * without knowing it is in one — a tool the child shares with the parent, its status callback —
 * reads {@link currentSubagentScope} to route itself here. `toolOutputChannel.emitToolOutput` is the
 * main reader; see its docs for what leaks without it.
 *
 * The scope is a store of its own, not LangChain's. The `gth_subagent` tool clears LangChain's
 * runnable context for the child (so the child graph is not a subgraph of the parent's), and that
 * clearing must not also clear this mark. Measured (handoff probe
 * `gs2-25-p2c-probe-als-resubscribe.mjs`): the store reaches the executor on the streamed dispatch
 * and on the unary follow-up, inside LangChain's cleared context.
 *
 * Single subscriber, like `toolOutputChannel`: one process hosts at most one interactive TUI
 * session. With no subscriber an event is dropped. A subagent's working is kept out of the parent's
 * context by design, and on a surface with no tree to show it on there is nowhere it belongs.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentStreamEvent } from '#src/core/types.js';
import { currentServedOutputScope } from '#src/core/servedOutputScope.js';

/** The `subagent_event` variant of {@link AgentStreamEvent}. */
export type SubagentStreamEvent = Extract<AgentStreamEvent, { type: 'subagent_event' }>;

/**
 * The `name` a child's status notice carries. A status notice belongs to no tool call, so it
 * travels as a `tool_output` notice with no `id` under this name.
 */
export const SUBAGENT_STATUS_NOTICE_NAME = 'status';

/** What the scope records: the parent's `gth_subagent` tool-call id the child runs under. */
export interface SubagentScope {
  readonly parentId: string;
}

export type SubagentEventListener = (event: SubagentStreamEvent) => void;

const scopeStore = new AsyncLocalStorage<SubagentScope>();

let activeListener: SubagentEventListener | null = null;

/**
 * Run `work` inside a subagent scope for `parentId`. Everything `work` starts, including what
 * outlives its promise (a child's spawned process reporting its output later), stays in the scope.
 */
export function runInSubagentScope<T>(parentId: string, work: () => T): T {
  return scopeStore.run({ parentId }, work);
}

/** The subagent scope the caller runs in, or `undefined` when it is the parent's own code. */
export function currentSubagentScope(): SubagentScope | undefined {
  return scopeStore.getStore();
}

/**
 * Subscribe to subagent events. Returns an unsubscribe that clears only its own registration, so a
 * stale unsubscribe never detaches a newer subscriber.
 */
export function subscribeSubagentEvents(listener: SubagentEventListener): () => void {
  activeListener = listener;
  return () => {
    if (activeListener === listener) activeListener = null;
  };
}

/**
 * Emit one child event for the parent call `parentId`. Dropped when nothing subscribes.
 *
 * GS2-123 — also dropped inside a served-output scope (see `servedOutputScope.ts`): the listener
 * is the person's own TUI turn, and a subagent of an agent served from this process is not theirs.
 * The served agent has no tree to show the event in, so there is nowhere else it belongs.
 */
export function emitSubagentEvent(parentId: string, event: AgentStreamEvent): void {
  if (currentServedOutputScope()) return;
  activeListener?.({ type: 'subagent_event', parentId, event });
}
