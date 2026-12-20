/**
 * GS2-123 — the mark on everything an agent served from inside an interactive session does, so
 * that what it produces goes to its own status sink and never to the person's screen or turn.
 *
 * ## Why
 *
 * `/a2a expose` serves a second agent from the process an interactive session runs in. The two
 * share the process's console and its live channels. The tool-output channel
 * (`toolOutputChannel.emitToolOutput`) has one listener per process, the person's live TUI turn,
 * and the subagent channel the same. Unmarked, a served custom tool's "Executing" notice and its
 * output would arrive in the person's turn while one runs, attributed to a tool call that turn
 * never made, and be printed raw over the frame between turns on readline. That would put a remote
 * caller's conversation into this transcript, which the design rules out: the person sees one line
 * per served task, and the rest goes to the served agent's status sink (the debug log).
 *
 * ## The scope
 *
 * {@link runInServedOutputScope} marks a served task's run, through Node's `AsyncLocalStorage`,
 * with the sink its output goes to. Code that emits without knowing whose run it is in (a tool
 * shared by every agent in the process, a channel) reads {@link currentServedOutputScope}. It is
 * checked before the subagent scope, because a served agent's `gth_subagent` child is inside both,
 * and the child's output belongs to the served agent, not to the person's subagent tree.
 *
 * `gth api a2a` and `gth api ag-ui` never enter the scope: they are the only agent in their
 * process, and their output goes to the console as it always has.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StatusUpdateCallback } from '#src/core/types.js';

/** What the scope records: where a served run's output goes. */
export interface ServedOutputScope {
  readonly sink: StatusUpdateCallback;
}

const scopeStore = new AsyncLocalStorage<ServedOutputScope>();

/**
 * Run `work` inside a served-output scope whose output goes to `sink`. Everything `work` starts,
 * including what outlives its promise (a tool's child process reporting output later), stays in it.
 */
export function runInServedOutputScope<T>(sink: StatusUpdateCallback, work: () => T): T {
  return scopeStore.run({ sink }, work);
}

/** The served-output scope the caller runs in, or `undefined` outside a served run. */
export function currentServedOutputScope(): ServedOutputScope | undefined {
  return scopeStore.getStore();
}
