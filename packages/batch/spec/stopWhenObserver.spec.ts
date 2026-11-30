import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStopObserver } from '#src/transcripts/stopWhenObserver.js';
import {
  decodeStoppedClaudeStreamJson,
  readClaudeStreamJsonLine,
} from '#src/transcripts/claudeStreamJson.js';
import type { StopWhenEntry } from '#src/evalTypes.js';

// BATCH-69 — the `stop_when` observer on its own: when it fires, what it cuts, and the byte-level
// line splitting it depends on. The runner's process handling is covered in the app's
// commandStopWhen spec.

const HERE = fileURLToPath(new URL('.', import.meta.url));
const linesOf = (name: string): string[] =>
  readFileSync(resolve(HERE, `fixtures/claude-stream-json/${name}`), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => `${line}\n`);

// The BATCH-57 capture. 1 system · 2 Read A · 3 Read B · 4 result A · 5 result B · 6 Bash ·
// 7 result · 8 thinking · 9 text · 10 result. Its message ids were anonymised to ONE value for
// lines 2–6, so it shows no message boundary until line 8.
const CAPTURE = linesOf('capture.jsonl');
// A live run, anonymised one id to one id. 1 system · 2 Read alpha (message 1) · 3 result alpha ·
// 4 Read beta (message 1 again: a parallel sibling printed AFTER the first result) · 5 result beta
// · 6 text (message 2) · 7 result.
const INTERLEAVED = linesOf('parallel-interleaved.jsonl');
const DECODER = { readLine: readClaudeStreamJsonLine };

/** Byte length of the first `n` lines. */
function bytesOf(lines: string[], n: number): number {
  return Buffer.byteLength(lines.slice(0, n).join(''));
}

/** Feed `chunks` in order; return the stop and the index of the chunk that produced it. */
function feed(entries: StopWhenEntry[], chunks: Buffer[]) {
  const observer = createStopObserver(entries, DECODER);
  for (const [index, chunk] of chunks.entries()) {
    const stop = observer.push(chunk);
    if (stop !== undefined) return { stop, index };
  }
  return undefined;
}

const perLine = (lines: string[]) => lines.map((line) => Buffer.from(line));
const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const assistant = (message: string, blocks: unknown[], parent: string | null = null) =>
  line({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { id: message, content: blocks },
  });
const use = (message: string, id: string, name: string, parent: string | null = null) =>
  assistant(message, [{ type: 'tool_use', id, name, input: {} }], parent);
const text = (message: string) => assistant(message, [{ type: 'text', text: 'ok' }]);
const answer = (id: string, parent: string | null = null) =>
  line({
    type: 'user',
    parent_tool_use_id: parent,
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });

describe('createStopObserver — when the run stops', () => {
  it('waits for a parallel sibling printed after the first result, then stops before the next message', () => {
    // Read alpha matches on line 2 and is answered on line 3, but its sibling Read beta (line 4,
    // same message) runs after that. The stop comes at line 6, the next message, cut before it.
    const fired = feed([{ tool: 'Read' }], perLine(INTERLEAVED));
    expect(fired).toEqual({
      stop: { tool: 'Read', stdoutBytes: bytesOf(INTERLEAVED, 5) },
      index: 5,
    });
  });

  it('stops before the next message after the first matching call', () => {
    const fired = feed([{ tool: 'Bash', path: 'command', equals: 'ls' }], perLine(CAPTURE));
    expect(fired).toEqual({ stop: { tool: 'Bash', stdoutBytes: bytesOf(CAPTURE, 7) }, index: 7 });
  });

  it('reads a shared message id as one message: no stop until the id changes', () => {
    // On the BATCH-57 capture a match on line 2 cannot stop before line 8.
    const fired = feed([{ tool: 'Read' }], perLine(CAPTURE));
    expect(fired?.stop.stdoutBytes).toBe(bytesOf(CAPTURE, 7));
  });

  it('reports the name the agent called, not the pattern that matched', () => {
    expect(feed([{ tool: 'B*' }], perLine(CAPTURE))?.stop.tool).toBe('Bash');
  });

  it('never fires when nothing matches, or when the path check fails', () => {
    expect(feed([{ tool: 'Write' }], perLine(CAPTURE))).toBeUndefined();
    expect(
      feed([{ tool: 'Bash', path: 'command', equals: 'pwd' }], perLine(CAPTURE))
    ).toBeUndefined();
    expect(
      feed([{ tool: 'Bash', path: 'description', present: false }], perLine(CAPTURE))
    ).toBeUndefined();
  });

  it('fires once: later chunks report nothing', () => {
    const observer = createStopObserver([{ tool: 'Read' }], DECODER);
    const stops = perLine(CAPTURE).map((chunk) => observer.push(chunk));
    expect(stops.filter((stop) => stop !== undefined)).toHaveLength(1);
  });

  it('cuts before the safe point when the whole output arrives in one chunk', () => {
    const fired = feed([{ tool: 'Read' }], [Buffer.from(INTERLEAVED.join(''))]);
    expect(fired?.stop.stdoutBytes).toBe(bytesOf(INTERLEAVED, 5));
  });

  it('does not read a line until its newline arrives', () => {
    const observer = createStopObserver([{ tool: 'Read' }], DECODER);
    for (const chunk of perLine(INTERLEAVED.slice(0, 5))) {
      expect(observer.push(chunk)).toBeUndefined();
    }
    const next = Buffer.from(INTERLEAVED[5]);
    expect(observer.push(next.subarray(0, next.length - 1))).toBeUndefined();
    expect(observer.push(next.subarray(next.length - 1))).toEqual({
      tool: 'Read',
      stdoutBytes: bytesOf(INTERLEAVED, 5),
    });
  });

  it('does not stop at a new message that opens with a tool call: that tool is already running', () => {
    const chunks = [
      use('m1', 'e', 'Edit'),
      answer('e'),
      use('m2', 'b', 'Bash'), // a new message, but its Bash has started
      answer('b'),
      text('m3'),
    ];
    expect(feed([{ tool: 'Edit' }], chunks)?.index).toBe(4);
  });

  it('does not stop at a text line inside the same message: a sibling call may still follow it', () => {
    const chunks = [
      use('m1', 'e', 'Edit'),
      answer('e'),
      text('m1'), // the same message goes on, and its next block is another call
      use('m1', 'b', 'Bash'),
      answer('b'),
      text('m2'),
    ];
    expect(feed([{ tool: 'Edit' }], chunks)?.index).toBe(5);
  });

  it('lands at the first later step that does not open with a tool call, however far that is', () => {
    // An agent that chains tool calls with no text between them: each new message opens with a
    // call that is already running, so none is a safe point until the final text.
    const chunks = [
      use('m1', 'r', 'Read'),
      answer('r'),
      use('m2', 'e', 'Edit'),
      answer('e'),
      use('m3', 'c', 'Bash'),
      answer('c'),
      use('m4', 'p', 'Bash'),
      answer('p'),
      text('m5'),
      line({ type: 'result', subtype: 'success' }),
    ];
    const fired = feed([{ tool: 'Read' }], chunks);
    expect(fired?.index).toBe(8);
    // The graded prefix holds every call the agent made after the match.
    expect(fired?.stop.stdoutBytes).toBe(Buffer.concat(chunks.slice(0, 8)).length);
  });

  it('never stops at the terminal result line: the run finished, and the match is still reported', () => {
    const chunks = [
      use('m1', 'r', 'Read'),
      answer('r'),
      use('m2', 'e', 'Edit'),
      answer('e'),
      line({ type: 'result', subtype: 'success' }),
    ];
    const observer = createStopObserver([{ tool: 'Read' }], DECODER);
    expect(chunks.map((chunk) => observer.push(chunk))).toEqual(chunks.map(() => undefined));
    expect(observer.matched()).toBe('Read');
  });

  it('reports no match when nothing matched', () => {
    const observer = createStopObserver([{ tool: 'Write' }], DECODER);
    for (const chunk of perLine(CAPTURE)) observer.push(chunk);
    expect(observer.matched()).toBeUndefined();
  });

  it('reads an assistant line with no message id as a new message', () => {
    const noId = (blocks: unknown[]) =>
      line({ type: 'assistant', parent_tool_use_id: null, message: { content: blocks } });
    const chunks = [
      noId([{ type: 'tool_use', id: 'e', name: 'Edit', input: {} }]),
      answer('e'),
      noId([{ type: 'text', text: 'done' }]),
    ];
    expect(feed([{ tool: 'Edit' }], chunks)?.index).toBe(2);
  });

  it('matches a call whose arguments hold a multi-byte character split across two chunks', () => {
    const call = assistant('m1', [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'café.md' } },
    ]);
    const bytes = Buffer.concat([call, answer('t1'), text('m2')]);
    // Split inside the two-byte "é".
    const at = bytes.indexOf(Buffer.from('é')) + 1;
    const fired = feed(
      [{ tool: 'Write', path: 'file_path', equals: 'café.md' }],
      [bytes.subarray(0, at), bytes.subarray(at)]
    );
    expect(fired?.stop).toEqual({ tool: 'Write', stdoutBytes: bytes.length - text('m2').length });
  });

  it("waits for a subagent to return, and a subagent's lines are never a safe point", () => {
    const chunks = [
      assistant('m1', [
        { type: 'tool_use', id: 'task', name: 'Task', input: {} },
        { type: 'tool_use', id: 'edit', name: 'Edit', input: {} },
      ]),
      answer('edit'), // the match is answered, but the Task is still running
      use('s1', 'sub-read', 'Read', 'task'),
      answer('sub-read', 'task'),
      text('s2'), // a subagent message: not a safe point (and the Task is outstanding)
      answer('task'),
      text('m2'),
    ];
    // The subagent's text line carries a parent id; give it one.
    chunks[4] = assistant('s2', [{ type: 'text', text: 'ok' }], 'task');
    expect(feed([{ tool: 'Edit' }], chunks)?.index).toBe(6);
  });
});

describe('readClaudeStreamJsonLine', () => {
  it('reports each assistant line as a message before its calls, and the result line as the end', () => {
    expect(readClaudeStreamJsonLine(INTERLEAVED[3])).toEqual([
      { kind: 'message', id: 'msg_FAKE1001', main: true, hasToolUse: true },
      { kind: 'call', name: 'Read', id: 'toolu_FAKE1002', args: expect.stringContaining('beta') },
    ]);
    expect(readClaudeStreamJsonLine(INTERLEAVED[5])).toEqual([
      { kind: 'message', id: 'msg_FAKE1002', main: true, hasToolUse: false },
    ]);
    expect(readClaudeStreamJsonLine(INTERLEAVED[6])).toEqual([{ kind: 'end' }]);
  });
});

describe('decodeStoppedClaudeStreamJson', () => {
  it('decodes output with no result line, with no cost, tokens or outcome', () => {
    const decoded = decodeStoppedClaudeStreamJson(CAPTURE.slice(0, 7).join(''));
    expect(decoded).toEqual({
      answer: '',
      toolCalls: expect.any(Array),
      toolResults: expect.any(Array),
    });
    expect(decoded.toolCalls.map((call) => call.name)).toEqual(['Read', 'Read', 'Bash']);
    expect(decoded.toolResults.map((result) => result.isError)).toEqual([true, false, false]);
  });

  it('answers with the last assistant text before the stop', () => {
    expect(decodeStoppedClaudeStreamJson(CAPTURE.slice(0, 9).join('')).answer).toMatch(
      /^`present\.txt` contains/
    );
  });

  it('still refuses a result for a call it never saw', () => {
    expect(() => decodeStoppedClaudeStreamJson(CAPTURE[3])).toThrow(/no earlier tool_use/);
  });
});
