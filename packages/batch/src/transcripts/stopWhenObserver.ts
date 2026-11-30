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
 * ## When the run stops
 *
 * **After the matching call's result has arrived, and only once no call seen so far is still
 * waiting for its result.** Stopping when the call is emitted would kill the tool halfway, and the
 * workspace checks would grade a half-written file. The second half is coordinator ruling 4: when
 * the match is one of several parallel calls, every sibling's result must arrive first, so none of
 * them is killed halfway either.
 *
 * A batch of parallel calls is NOT identified by the assistant message id. The committed real
 * capture (`packages/batch/spec/fixtures/claude-stream-json/capture.jsonl`) gives the same id to two
 * parallel `Read` calls and to the `Bash` call of the NEXT round, after the Reads' results, so the
 * id cannot tell a sibling from a later call. "Nothing outstanding" needs no id and is a superset of
 * "every call in that message": siblings stream as separate `tool_use` lines before any of their
 * results (lines 1 and 2 of the capture, then 3 and 4), so by the time the first result arrives
 * every sibling is already outstanding. A subagent's calls are outstanding too, so a match while a
 * subagent (`Task`) runs waits for the subagent to return: it is never killed mid-task.
 *
 * A call with no id can never be paired with its result. Claude Code always sends one; if a decoder
 * ever reported one without, it would stay outstanding, the run would not be stopped, and it would
 * be graded as a run that finished (failing the case when an entry is `required`). That is the safe
 * direction: never a stop that kills a tool.
 *
 * ## What is graded
 *
 * {@link StopObserver.push} returns, at the stop, the byte length of stdout up to and including the
 * line that completed it. The runner grades exactly that prefix. Anything the process printed after
 * it, in the same chunk or later, is not part of the run: the process is being ended, and a call it
 * began in that window was never answered.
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
  /** The first matching call, once one has been seen. */
  let match: { name: string; id: string | undefined; answered: boolean } | undefined;
  let done = false;

  const readLine = (text: string): boolean => {
    for (const event of decoder.readLine(text)) {
      if (event.kind === 'call') {
        if (event.id !== undefined) outstanding.add(event.id);
        if (match === undefined && entries.some((entry) => callSatisfiesStopEntry(event, entry))) {
          match = { name: event.name, id: event.id, answered: false };
        }
      } else {
        outstanding.delete(event.callId);
        if (match !== undefined && match.id === event.callId) match.answered = true;
      }
    }
    return match !== undefined && match.answered && outstanding.size === 0;
  };

  return {
    push(chunk) {
      if (done) return undefined;
      let data = partial.length > 0 ? Buffer.concat([partial, chunk]) : chunk;
      let newline = data.indexOf(NEWLINE);
      while (newline !== -1) {
        const line = data.subarray(0, newline + 1);
        consumed += line.length;
        if (readLine(line.toString('utf8'))) {
          done = true;
          partial = Buffer.alloc(0);
          return { tool: match!.name, stdoutBytes: consumed };
        }
        data = data.subarray(newline + 1);
        newline = data.indexOf(NEWLINE);
      }
      partial = Buffer.from(data);
      return undefined;
    },
  };
}
