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
const CAPTURE = readFileSync(resolve(HERE, 'fixtures/claude-stream-json/capture.jsonl'), 'utf8');
const LINES = CAPTURE.trimEnd()
  .split('\n')
  .map((line) => `${line}\n`);
const DECODER = { readLine: readClaudeStreamJsonLine };

/** Byte length of the capture's first `n` lines. */
function bytesOfLines(n: number): number {
  return Buffer.byteLength(LINES.slice(0, n).join(''));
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

const perLine = () => LINES.map((line) => Buffer.from(line));

describe('createStopObserver — when the run stops', () => {
  it("waits for every outstanding call of a parallel batch, not just the match's own result", () => {
    // Line 2 matches; its result is line 4, but its sibling (line 3) is answered on line 5.
    const fired = feed([{ tool: 'Read' }], perLine());
    expect(fired).toEqual({ stop: { tool: 'Read', stdoutBytes: bytesOfLines(5) }, index: 4 });
  });

  it('stops on the first matching call, after its result', () => {
    const fired = feed([{ tool: 'Bash', path: 'command', equals: 'ls' }], perLine());
    expect(fired).toEqual({ stop: { tool: 'Bash', stdoutBytes: bytesOfLines(7) }, index: 6 });
  });

  it('reports the name the agent called, not the pattern that matched', () => {
    expect(feed([{ tool: 'B*' }], perLine())?.stop.tool).toBe('Bash');
  });

  it('never fires when nothing matches, or when the path check fails', () => {
    expect(feed([{ tool: 'Write' }], perLine())).toBeUndefined();
    expect(feed([{ tool: 'Bash', path: 'command', equals: 'pwd' }], perLine())).toBeUndefined();
    expect(
      feed([{ tool: 'Bash', path: 'description', present: false }], perLine())
    ).toBeUndefined();
  });

  it('fires once: later chunks report nothing', () => {
    const observer = createStopObserver([{ tool: 'Read' }], DECODER);
    const stops = perLine().map((chunk) => observer.push(chunk));
    expect(stops.filter((stop) => stop !== undefined)).toHaveLength(1);
  });

  it('cuts at the completing line when the whole output arrives in one chunk', () => {
    const fired = feed([{ tool: 'Read' }], [Buffer.from(CAPTURE)]);
    expect(fired?.stop.stdoutBytes).toBe(bytesOfLines(5));
  });

  it('does not read a line until its newline arrives', () => {
    const observer = createStopObserver([{ tool: 'Read' }], DECODER);
    for (const line of LINES.slice(0, 4)) expect(observer.push(Buffer.from(line))).toBeUndefined();
    const last = Buffer.from(LINES[4]);
    expect(observer.push(last.subarray(0, last.length - 1))).toBeUndefined();
    expect(observer.push(last.subarray(last.length - 1))).toEqual({
      tool: 'Read',
      stdoutBytes: bytesOfLines(5),
    });
  });

  it('matches a call whose arguments hold a multi-byte character split across two chunks', () => {
    const call = JSON.stringify({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'café.md' } }],
      },
    });
    const result = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    });
    const bytes = Buffer.from(`${call}\n${result}\n`);
    // Split inside the two-byte "é".
    const at = bytes.indexOf(Buffer.from('é')) + 1;
    const fired = feed(
      [{ tool: 'Write', path: 'file_path', equals: 'café.md' }],
      [bytes.subarray(0, at), bytes.subarray(at)]
    );
    expect(fired?.stop).toEqual({ tool: 'Write', stdoutBytes: bytes.length });
  });

  it("waits for a subagent's calls to be answered before stopping on a main-agent call", () => {
    const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
    const use = (id: string, name: string, parent: string | null = null) =>
      line({
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_use', id, name, input: {} }] },
      });
    const answer = (id: string, parent: string | null = null) =>
      line({
        type: 'user',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
      });
    const chunks = [
      use('task', 'Task'),
      use('edit', 'Edit'),
      answer('edit'), // the match is answered, but the Task is still running
      use('sub-read', 'Read', 'task'),
      answer('sub-read', 'task'),
      answer('task'),
    ];
    expect(feed([{ tool: 'Edit' }], chunks)?.index).toBe(5);
  });
});

describe('decodeStoppedClaudeStreamJson', () => {
  it('decodes output with no result line, with no cost, tokens or outcome', () => {
    const decoded = decodeStoppedClaudeStreamJson(LINES.slice(0, 7).join(''));
    expect(decoded).toEqual({
      answer: '',
      toolCalls: expect.any(Array),
      toolResults: expect.any(Array),
    });
    expect(decoded.toolCalls.map((call) => call.name)).toEqual(['Read', 'Read', 'Bash']);
    expect(decoded.toolResults.map((result) => result.isError)).toEqual([true, false, false]);
  });

  it('answers with the last assistant text before the stop', () => {
    expect(decodeStoppedClaudeStreamJson(LINES.slice(0, 9).join('')).answer).toMatch(
      /^`present\.txt` contains/
    );
  });

  it('still refuses a result for a call it never saw', () => {
    expect(() => decodeStoppedClaudeStreamJson(LINES[3])).toThrow(/no earlier tool_use/);
  });
});
