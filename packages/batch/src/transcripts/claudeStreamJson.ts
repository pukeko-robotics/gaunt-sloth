/**
 * BATCH-57 — the built-in `claude-stream-json` decoder: Claude Code's
 * `claude -p --output-format stream-json --verbose` output, one JSON object per line.
 *
 * Built from a real captured transcript (`spec/fixtures/claude-stream-json/capture.jsonl`), not
 * from a remembered schema. The lines it reads, and only these:
 *
 * - `{"type":"assistant","message":{"content":[…]}}` — each `tool_use` block is one requested call
 *   (`id`, `name`, `input`). Claude Code prints one line per content block, so parallel calls arrive
 *   as several lines that share one message id; calls are therefore keyed by the BLOCK's `id`, and
 *   a repeated block id is recorded once. The arguments are `JSON.stringify(input)`, the same
 *   derivation the gth-agent target applies to a whole message's `tool_calls`. `wire_tool_inputs`
 *   repeats the input and is not read.
 * - `{"type":"user","message":{"content":[…]}}` — each `tool_result` block is one result. Its
 *   `tool_use_id` names the call it answers, and the call's name comes from that `tool_use`, so a
 *   parallel round grades correctly whatever order the results arrive in. `is_error` is absent on
 *   a successful result in the capture, so absent means `false`. The payload is the block's
 *   `content` — what the model observed — passed through when it is a string and JSON-stringified
 *   otherwise (Claude Code sends block arrays for some tools), which is core's
 *   `toolResultContentText` rule. The line's `tool_use_result` is Claude Code's own richer record,
 *   which the model never saw, and is not read.
 * - `{"type":"result",…}` — the terminal line. It is REQUIRED, the way the AG-UI decoder requires
 *   `RUN_FINISHED`: a transcript without one was cut off, and grading a cut-off run as a complete
 *   one would turn a crash into an assertion failure.
 *
 * Everything else — `system` lines, `thinking` and `text` blocks, unknown line types, and lines that
 * are not JSON at all — is skipped, so a newer Claude Code that adds a line type still decodes.
 *
 * ## Decisions
 *
 * **The answer is the `result` line's `result` string.** In the capture it is byte-identical to the
 * last assistant `text` block. It is the CLI's own statement of the final answer, it is what
 * `--output-format json` prints alone, and it does not depend on how a multi-block final message
 * happens to be split across lines. Only when the result carries no `result` string (a successful
 * one that omits it, or an early ending such as `error_max_turns`, which has none) does the decoder
 * fall back to the last assistant text block, and to `''` when there is none.
 *
 * **A non-success subtype is reported as the run's outcome (BATCH-62).** A `subtype` other than
 * `success` returns the decoded transcript with `outcome` set to that subtype, whatever `is_error`
 * says, and `outcomeReason` set to the sentence this decoder used to throw. That covers a limit the
 * suite set (`error_max_turns`, `error_max_budget_usd`) and an error that is not a limit at all
 * (`error_during_execution`) alike: this decoder does not judge which endings are worth grading. The
 * runner grades a run only when the case's `grade_when` lists its subtype, so **listing an error
 * subtype grades an errored run**, which is the suite author's choice to make. Unlisted, the case is
 * a harness error with exactly that sentence, as before the key existed: an assertion failing
 * against an unfinished trace would read as the agent's choice when it was the harness's limit.
 * Every subtype is returned as it is printed, so a subtype a newer Claude Code adds can be listed
 * without a code change here.
 *
 * **The dividing line between what can be listed and what throws is having a subtype name of its
 * own.** `is_error: true` under `subtype: success` (which Claude Code prints for, among others, an
 * API or authentication error ending the session) has none: its only name is `success`, which
 * `grade_when` refuses because a finished run is always graded, and inventing a name here would be a
 * wire value Claude Code never printed. So it throws, and can never be graded. A `result` line with
 * no string `subtype` throws for the same reason.
 *
 * **Subagent events are included.** A line with a non-null `parent_tool_use_id` belongs to a
 * subagent the main agent started (the `Task`/`Agent` tool), and its calls are part of the trace.
 * Leaving them out would let `must_not_call: [Bash]` pass while a subagent ran Bash, a false green
 * that is worse than a strict trace. Tool-use ids are unique across the session, so pairing is
 * unaffected.
 *
 * **Tokens are the `result` line's `usage`.** Input is `input_tokens` plus both cache counts,
 * because Anthropic reports cached prompt tokens outside `input_tokens` (the capture's
 * `input_tokens` is 4 for a 99k-token run); output is `output_tokens`.
 *
 * **Cost is the `result` line's `total_cost_usd` (BATCH-65)**, Claude Code's own figure for the run
 * in US dollars. It is read from the same terminal line whatever the subtype, so a run graded under
 * `grade_when` keeps it. It is kept only when it is a finite, non-negative number; anything else
 * (absent, a string, a negative, `1e999` which JSON parses to `Infinity`) means no cost, not zero,
 * because a zero would claim the run was free and a wrong figure would corrupt every total it joins.
 *
 * A result for a call the transcript never showed throws: there is no honest name to file it under,
 * and `must_error` keyed on a guessed name could pass or fail for the wrong reason.
 *
 * @module
 */
import type {
  DecodedToolCall,
  DecodedToolResult,
  DecodedTranscript,
  TranscriptDecoder,
  TranscriptLineEvent,
} from '#src/transcripts/transcriptTypes.js';

/** The built-in name this decoder registers under. */
export const CLAUDE_STREAM_JSON = 'claude-stream-json';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentBlocks(line: JsonObject): JsonObject[] {
  const message = line.message;
  if (!isObject(message) || !Array.isArray(message.content)) return [];
  return message.content.filter(isObject);
}

function payloadText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (content === undefined) return undefined;
  try {
    return JSON.stringify(content);
  } catch {
    return undefined;
  }
}

/**
 * A well-formed `tool_use` block as a call (a non-empty string name; the id when it has one; the
 * arguments as uncapped JSON text), or `undefined` for any other block. The decoder and the
 * `stop_when` line reader both read calls through this one function, so what the observer can stop
 * on is exactly what the grader records.
 */
function toolUseCall(block: JsonObject): DecodedToolCall | undefined {
  if (block.type !== 'tool_use' || typeof block.name !== 'string' || !block.name) return undefined;
  const id = typeof block.id === 'string' && block.id ? block.id : undefined;
  return { name: block.name, ...(id ? { id } : {}), args: payloadText(block.input ?? {}) ?? '{}' };
}

function numberOr0(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** What one pass over a stream-json transcript found, before the terminal line is judged. */
interface ScannedTranscript {
  toolCalls: DecodedToolCall[];
  toolResults: DecodedToolResult[];
  lastText: string | undefined;
  result: JsonObject | undefined;
}

/** Read every line the module docblock lists; the terminal `result` line is returned, not judged. */
function scanClaudeStreamJson(stdout: string): ScannedTranscript {
  const toolCalls: DecodedToolCall[] = [];
  const toolResults: DecodedToolResult[] = [];
  const callNames = new Map<string, string>();
  let lastText: string | undefined;
  let result: JsonObject | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = parseLine(rawLine);
    if (line === undefined) continue;

    if (line.type === 'assistant') {
      for (const block of contentBlocks(line)) {
        const call = toolUseCall(block);
        if (call !== undefined) {
          if (call.id && callNames.has(call.id)) continue;
          if (call.id) callNames.set(call.id, call.name);
          toolCalls.push(call);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          lastText = block.text;
        }
      }
    } else if (line.type === 'user') {
      for (const block of contentBlocks(line)) {
        if (block.type !== 'tool_result') continue;
        const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
        const name = callNames.get(callId);
        if (name === undefined) {
          throw new Error(
            `a tool_result answers tool_use_id "${callId}", which no earlier tool_use in the ` +
              'transcript declared, so the result cannot be attributed to a tool.'
          );
        }
        const content = payloadText(block.content);
        toolResults.push({
          name,
          isError: block.is_error === true,
          ...(content !== undefined ? { content } : {}),
        });
      }
    } else if (line.type === 'result') {
      result = line;
    }
  }
  return { toolCalls, toolResults, lastText, result };
}

/** One line as a JSON object, or `undefined` for a blank line, non-JSON text or a non-object. */
function parseLine(rawLine: string): JsonObject | undefined {
  const text = rawLine.trim();
  if (!text) return undefined;
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isObject(line) ? line : undefined;
}

/** Decode Claude Code `stream-json` output. See the module docblock for what is read and why. */
export const decodeClaudeStreamJson: TranscriptDecoder = (stdout) => {
  const { toolCalls, toolResults, lastText, result } = scanClaudeStreamJson(stdout);

  if (result === undefined) {
    throw new Error(
      'the transcript has no final "result" line, so the run did not complete (it was cut off, ' +
        'or the command does not print `--output-format stream-json --verbose`).'
    );
  }
  const subtype = typeof result.subtype === 'string' ? result.subtype : undefined;
  const detail = typeof result.result === 'string' && result.result ? `: ${result.result}` : '';
  const endedEarly = `Claude Code ended the run with result "${subtype ?? '(none)'}"${detail}`;
  // No usable subtype, or an error flagged under `success`: not an ending a suite can list, so a
  // throw, which no `grade_when` can turn into a graded run. See the module docblock.
  if (!subtype || (subtype === 'success' && result.is_error === true)) {
    throw new Error(endedEarly);
  }

  const answer = typeof result.result === 'string' ? result.result : (lastText ?? '');
  const usage = isObject(result.usage) ? result.usage : undefined;
  const cost = result.total_cost_usd;
  const costUsd = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  return {
    answer,
    toolCalls,
    toolResults,
    ...(subtype !== 'success' ? { outcome: subtype, outcomeReason: endedEarly } : {}),
    ...(usage
      ? {
          tokensInput:
            numberOr0(usage.input_tokens) +
            numberOr0(usage.cache_creation_input_tokens) +
            numberOr0(usage.cache_read_input_tokens),
          tokensOutput: numberOr0(usage.output_tokens),
        }
      : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
};

/**
 * BATCH-69 — decode the transcript of a run that a `stop_when` entry stopped. The runner passes
 * only the output before the line at which the stop fired, so there is no `result` line, and that
 * is expected rather than a cut-off: the stop was gth's deliberate end, and this is what keeps the
 * missing line from being reported as a harness error. Everything else is read as
 * {@link decodeClaudeStreamJson} reads it.
 *
 * - **The answer is the last assistant text block**, or `''`; there is no `result` string.
 * - **No tokens and no cost.** Both come only from the `result` line, which is never in the graded
 *   output of a stopped run, so the case counts as unreported in the cost line rather than as free.
 * - **No `outcome`.** The runner sets the stop's own outcome; this decoder did not see an ending.
 *
 * A `result` line in the snapshot cannot occur: a run whose first safe point after the match is
 * its `result` line is not stopped at all, and is decoded by {@link decodeClaudeStreamJson} as a
 * finished run. If one ever did occur here, it is ignored, because the stop is what ended the run.
 * A `tool_result` for an undeclared call still throws, as it does for a finished run.
 */
export function decodeStoppedClaudeStreamJson(stdout: string): DecodedTranscript {
  const { toolCalls, toolResults, lastText } = scanClaudeStreamJson(stdout);
  return { answer: lastText ?? '', toolCalls, toolResults };
}

/**
 * BATCH-69 — what one stream-json line says, for the `stop_when` observer. Every `assistant` line
 * yields a `message` event first: its `message.id`, whether it is the main agent's (a null or absent
 * `parent_tool_use_id`) and whether it holds a `tool_use` block. Then each `tool_use` block is a
 * call (its id, name and LIVE argument text, uncapped), each `tool_result` block of a `user` line
 * is the id of the call it answers, and a `result` line is the end. Subagent lines are read like
 * the main agent's, as the decoder reads them. Any other line yields nothing.
 */
export function readClaudeStreamJsonLine(rawLine: string): TranscriptLineEvent[] {
  const line = parseLine(rawLine);
  if (line === undefined) return [];
  const events: TranscriptLineEvent[] = [];
  if (line.type === 'result') return [{ kind: 'end' }];
  if (line.type === 'assistant') {
    const message = isObject(line.message) ? line.message : undefined;
    const messageId = typeof message?.id === 'string' && message.id ? message.id : undefined;
    events.push({
      kind: 'message',
      ...(messageId ? { id: messageId } : {}),
      main: line.parent_tool_use_id === null || line.parent_tool_use_id === undefined,
      hasToolUse: contentBlocks(line).some((block) => block.type === 'tool_use'),
    });
    for (const block of contentBlocks(line)) {
      const call = toolUseCall(block);
      if (call !== undefined) events.push({ kind: 'call', ...call });
    }
  } else if (line.type === 'user') {
    for (const block of contentBlocks(line)) {
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        events.push({ kind: 'result', callId: block.tool_use_id });
      }
    }
  }
  return events;
}
