/**
 * BATCH-69 — the `stop_when` observer: it watches a `command` run's stdout as it streams and says
 * when the run should be ended, so that gth can grade an early decision without paying for the rest
 * of the job.
 *
 * The runner feeds it every stdout chunk. It reads complete lines through the decoder's own line
 * reader ({@link StoppableTranscriptDecoder.readLine}), matches each requested call against the
 * case's entries with `tool_call_json_path`'s matcher (`callSatisfiesStopEntry`), and reports the
 * stop once. The runner then ends the process tree; this module never touches a process.
 *
 * ## When the run stops: at the first safe point after the matching call
 *
 * Stopping when the call is emitted would kill the tool halfway, and the workspace checks would
 * grade a half-written file. Coordinator ruling 4 extends that to parallel calls: when the match is
 * one of several `tool_use` blocks in one assistant message, every sibling must have returned too.
 *
 * **Claude Code runs each call as soon as its block arrives, so a sibling can appear AFTER an
 * earlier sibling's result.** A live run (`spec/fixtures/claude-stream-json/parallel-interleaved.jsonl`,
 * anonymised one id to one id) printed `Read alpha`, alpha's result, then `Read beta` under the SAME
 * message id 600 ms later, then beta's result. "Nothing outstanding" alone would stop between
 * alpha's result and beta's call, with beta about to run. And non-partial stream-json has no line
 * that ends a message, so the message holding the match is known to be complete only when the main
 * agent's NEXT message starts: the agent is called again only once every result is back.
 *
 * So the run stops at the first **safe point** after a matching call has been seen. A safe point is
 * a main-agent `assistant` line that
 *
 * - starts a new message (its id differs from the main agent's previous line, or it has none),
 * - holds no `tool_use` block, and
 * - arrives while no call seen so far is waiting for its result.
 *
 * The stop is reported BEFORE that line: the graded output ends with the last result of the turn
 * that made the matching call.
 *
 * **The bound is "the first later step that does not open with a tool call", not "the next step".**
 * A new message that opens with a `tool_use` is not a safe point, because that tool is already
 * running: its call is outstanding and the observer waits for the next safe point. Each following
 * message that opens directly with a call pushes the stop back one more step, so an agent that
 * chains tool calls with no text or thinking between them can run to the end of the job. That is
 * the price of never killing a tool halfway. (With a thinking model a message usually opens with a
 * thinking line, which is a safe point.)
 *
 * **A match whose first safe point would be the run's own `result` line is not a stop.** That line
 * means the agent has finished by itself, so there is nothing left to cut and nothing to save:
 * the observer stops reading, reports no stop, and the run finishes and is graded as a finished
 * run, with its cost, token counts and outcome. {@link StopObserver.matched} still names the call,
 * which the runner reports beside the finished run.
 *
 * A subagent's lines (a non-null `parent_tool_use_id`) never make a safe point; its calls are
 * outstanding like any other, and the `Task` that started it is outstanding until it returns, so a
 * match made by or during a subagent waits for the subagent to finish.
 *
 * The committed BATCH-57 capture (`capture.jsonl`) cannot show a message boundary inside a turn: its
 * ids were anonymised to one value for two different messages, so it reads there as one message
 * and a stop on its first `Read` lands only at the final text. The parallel specs use the
 * interleaved capture instead.
 *
 * ## What is graded
 *
 * {@link StopObserver.push} returns, at the stop, the byte length of stdout before the safe-point
 * line. The runner grades exactly that prefix. Anything after it, in the same chunk or later, is not
 * part of the run: the process is being ended.
 *
 * ## Lines are split on bytes
 *
 * Chunks are split on the newline BYTE before being decoded as UTF-8. Decoding each chunk to text
 * first would split a multi-byte character that straddles two chunks into replacement characters,
 * and the line holding it would no longer parse as JSON: a `path:` entry on that call would quietly
 * never match.
 *
 * @module
 */
import type { StopWhenEntry } from '#src/evalTypes.js';
import { callSatisfiesStopEntry } from '#src/toolChecks.js';
import type { StoppableTranscriptDecoder } from '#src/transcripts/transcriptTypes.js';

/** The stop, as {@link StopObserver.push} reports it. */
export interface StopObserverStop {
  /** The name of the call that matched, as the agent called it (not the entry's pattern). */
  tool: string;
  /** How many bytes of stdout, from the start, make up the run that is graded. */
  stdoutBytes: number;
}

/** Feeds stdout to the stop rule. One per run. */
export interface StopObserver {
  /**
   * Read one stdout chunk. Returns the stop the first time the rule is met, and `undefined` on every
   * other call, including every call after the stop.
   */
  push(chunk: Buffer): StopObserverStop | undefined;
  /**
   * The name of the first call an entry matched, or `undefined` while none has. Set from the line
   * that made the call, whether or not a stop follows: a run that reaches its own `result` line
   * after a match is not stopped, and the runner reads this to report the match on the finished run.
   */
  matched(): string | undefined;
}

const NEWLINE = 0x0a;

/** Build the observer for one run of a case whose effective `stop_when` is `entries`. */
export function createStopObserver(
  entries: readonly StopWhenEntry[],
  decoder: Pick<StoppableTranscriptDecoder, 'readLine'>
): StopObserver {
  /** Bytes of stdout already read as complete lines. */
  let consumed = 0;
  /** The start of a line that has not ended yet. */
  let partial: Buffer = Buffer.alloc(0);
  /** Ids of calls requested and not yet answered. */
  const outstanding = new Set<string>();
  /** The name of the first matching call, once one has been seen. */
  let matched: string | undefined;
  /** The message id of the main agent's latest line; `null` before the first. */
  let lastMainMessage: string | undefined | null = null;
  let done = false;

  /**
   * Read one line; `true` when it is a safe point after a match (see the module docblock). The
   * `result` line is never one: the run has reached its own end, so the observer stops reading and
   * leaves the run to finish.
   */
  const isSafePoint = (text: string): boolean => {
    for (const event of decoder.readLine(text)) {
      if (event.kind === 'end') {
        done = true;
        return false;
      } else if (event.kind === 'message') {
        if (!event.main) continue;
        const startsMessage = event.id === undefined || event.id !== lastMainMessage;
        lastMainMessage = event.id;
        if (matched !== undefined && startsMessage && !event.hasToolUse && outstanding.size === 0) {
          return true;
        }
      } else if (event.kind === 'call') {
        if (event.id !== undefined) outstanding.add(event.id);
        if (
          matched === undefined &&
          entries.some((entry) => callSatisfiesStopEntry(event, entry))
        ) {
          matched = event.name;
        }
      } else {
        outstanding.delete(event.callId);
      }
    }
    return false;
  };

  return {
    push(chunk) {
      if (done) return undefined;
      let data = partial.length > 0 ? Buffer.concat([partial, chunk]) : chunk;
      let newline = data.indexOf(NEWLINE);
      while (newline !== -1) {
        const line = data.subarray(0, newline + 1);
        if (isSafePoint(line.toString('utf8'))) {
          done = true;
          partial = Buffer.alloc(0);
          return { tool: matched!, stdoutBytes: consumed };
        }
        if (done) {
          partial = Buffer.alloc(0);
          return undefined;
        }
        consumed += line.length;
        data = data.subarray(newline + 1);
        newline = data.indexOf(NEWLINE);
      }
      partial = Buffer.from(data);
      return undefined;
    },
    matched: () => matched,
  };
}
