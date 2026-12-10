import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import {
  resetToolDisplaySecretsCacheForTests,
  setToolDisplayConfig,
} from '@gaunt-sloth/core/core/toolDisplay.js';
import {
  foldSubagentTree,
  SUBAGENT_TOOL_NAME,
  type SubagentTreeViewModel,
} from '#src/tui/viewModel.js';
import { DebugPanel } from '#src/tui/components/DebugPanel.js';

/**
 * REL-22 — the debug panel's Subagents tab paints the subagent's type, its description and its
 * result, all model-written. Measured before the treatment, a provider-shaped key, a configured
 * literal secret and an SGR colour sequence in any of the three painted onto the panel unchanged.
 *
 * Every case goes through `foldSubagentTree`, because the treatment sits on the producers
 * (`parseTaskArgs` and the fold's result branch): a panel mounted with hand-built nodes would bypass
 * the code under test. The panel is then rendered for real, so each cell asserts on what is painted
 * as well as on the node.
 *
 * **The frames are deliberately NOT passed through `stripAnsi`.** Ink itself drops a bare BEL and a
 * clear-screen sequence, but passes SGR through (measured), so the control-character assertions are
 * on the printable escape being PRESENT: an assertion that a raw byte is absent would pass with the
 * treatment removed.
 *
 * **No payload here is a real key.** All are synthetic.
 */

const BEL = String.fromCharCode(7);
const ESC = String.fromCharCode(27);

/** Provider-key-shaped and obviously synthetic: matches the `sk-` pattern and nothing else. */
const PROVIDER_SHAPED = 'sk-EXAMPLEONLYnotarealkey0000000';

/**
 * The ordering control's payload: a configured literal secret carrying a control character. Only
 * this shape can tell the two orderings apart, because the provider patterns anchor on printable
 * ASCII that neutralisation never touches (see REL-19's spec). Matched verbatim, the literal stops
 * matching the moment its BEL is rewritten to the printable escape.
 */
const CONFIGURED_SECRET = `plan${BEL}literal-secret`;

/** Registered as an inline config secret, the half of the harvest only core can see. */
const CONFIG_WITH_INLINE_SECRET = { llm: { apiKey: CONFIGURED_SECRET } };

function fold(type: string, description: string, result?: string): SubagentTreeViewModel {
  return foldSubagentTree([
    { type: 'tool_start', id: 's1', name: SUBAGENT_TOOL_NAME },
    { type: 'tool_args', id: 's1', delta: JSON.stringify({ subagent: type, task: description }) },
    { type: 'tool_end', id: 's1' },
    ...(result === undefined ? [] : [{ type: 'tool_result' as const, id: 's1', content: result }]),
  ]);
}

function paint(tree: SubagentTreeViewModel): string {
  const { lastFrame, unmount } = render(
    <DebugPanel
      subagents={tree}
      historyLines={[]}
      systemLines={[]}
      toolsLines={[]}
      mcpLines={[]}
      responseLines={[]}
      autoLines={[]}
      activeTab="subagents"
      scrollOffset={0}
      focused={false}
      viewportHeight={10}
      maximized={false}
      searchQuery=""
      searchActive={false}
      matchCount={0}
      currentMatchIndex={0}
      currentMatchLine={-1}
    />
  );
  const frame = lastFrame() ?? '';
  unmount();
  return frame;
}

describe('REL-22 — the Subagents debug tab paints treated text only', () => {
  beforeEach(() => {
    // A literal leaked from an earlier spec in this worker could make a redaction pass for the
    // wrong reason.
    resetToolDisplaySecretsCacheForTests();
  });

  afterEach(() => {
    resetToolDisplaySecretsCacheForTests();
  });

  it('redacts a provider-shaped key in the type, the description and the result', () => {
    const tree = fold(
      `kind ${PROVIDER_SHAPED}`,
      `ask ${PROVIDER_SHAPED} now`,
      `got ${PROVIDER_SHAPED} ok`
    );
    const [node] = tree.nodes;
    expect(node.type).toBe('kind <redacted>');
    expect(node.description).toBe('ask <redacted> now');
    expect(node.result).toBe('got <redacted> ok');

    const frame = paint(tree);
    // Positive anchors first: the rows actually painted.
    expect(frame).toContain('✓ kind <redacted>');
    expect(frame).toContain('↳ ask <redacted> now');
    expect(frame).toContain('got <redacted> ok');
    expect(frame).not.toContain('EXAMPLEONLY');
  });

  it('neutralises an SGR sequence in the type, the description and the result', () => {
    const tree = fold(`kind${ESC}[31mRED`, `ask ${ESC}[31mred now`, `got ${ESC}[31mred ok`);
    const [node] = tree.nodes;
    expect(node.type).toBe('kind\\x1b[31mRED');
    expect(node.description).toBe('ask \\x1b[31mred now');
    expect(node.result).toBe('got \\x1b[31mred ok');

    const frame = paint(tree);
    expect(frame).toContain('✓ kind\\x1b[31mRED');
    expect(frame).toContain('↳ ask \\x1b[31mred now');
    expect(frame).toContain('got \\x1b[31mred ok');
    // Ink's own colour codes are fine; the model's ESC never reaches the frame as a raw byte.
    expect(frame).not.toContain(`${ESC}[31m`);
  });

  it('redacts a configured literal secret in the description BEFORE neutralisation rewrites its control character', () => {
    setToolDisplayConfig(CONFIG_WITH_INLINE_SECRET);
    const tree = fold('worker', `note ${CONFIGURED_SECRET} here`);
    expect(tree.nodes[0].description).toBe('note <redacted> here');

    const frame = paint(tree);
    expect(frame).toContain('↳ note <redacted> here');
    // Neutralise first and the BEL becomes a printable escape, the literal no longer matches, and
    // the value paints as `plan\x07literal-secret`.
    expect(frame).not.toContain('literal-secret');
    expect(frame).not.toContain('\\x07');
  });

  it('redacts a configured literal secret in the result BEFORE neutralisation rewrites its control character', () => {
    setToolDisplayConfig(CONFIG_WITH_INLINE_SECRET);
    const tree = fold('worker', 'go', `found ${CONFIGURED_SECRET} there`);
    expect(tree.nodes[0].result).toBe('found <redacted> there');

    const frame = paint(tree);
    expect(frame).toContain('found <redacted> there');
    expect(frame).not.toContain('literal-secret');
    expect(frame).not.toContain('\\x07');
  });

  it('the tree keys on the gth_subagent tool', () => {
    // Pins the name every cell above folds under, so they cannot pass against a stale constant.
    expect(SUBAGENT_TOOL_NAME).toBe('gth_subagent');
  });

  it('redacts and neutralises every child string the node paints: tool names, notice, text tail and the tools restriction', () => {
    const tree = foldSubagentTree([
      { type: 'tool_start', id: 's1', name: SUBAGENT_TOOL_NAME },
      {
        type: 'tool_args',
        id: 's1',
        delta: JSON.stringify({
          subagent: 'worker',
          task: 'go',
          tools: [`read_file`, `t${ESC}[31m ${PROVIDER_SHAPED}`],
        }),
      },
      {
        type: 'subagent_event',
        parentId: 's1',
        event: { type: 'tool_start', id: 'c1', name: `tool${ESC}[31m ${PROVIDER_SHAPED}` },
      },
      {
        type: 'subagent_event',
        parentId: 's1',
        event: {
          type: 'tool_output',
          name: 'status',
          chunk: `note${ESC}[31m ${PROVIDER_SHAPED}`,
          isNotice: true,
        },
      },
      // The key is split across two text deltas, so only treating the accumulated text catches it.
      {
        type: 'subagent_event',
        parentId: 's1',
        event: { type: 'text', delta: `said ${PROVIDER_SHAPED.slice(0, 12)}` },
      },
      {
        type: 'subagent_event',
        parentId: 's1',
        event: { type: 'text', delta: `${PROVIDER_SHAPED.slice(12)} and${ESC}[31mred` },
      },
    ]);
    const [node] = tree.nodes;
    expect(node.tools).toEqual(['read_file', 't\\x1b[31m <redacted>']);
    expect(node.activity.map((a) => a.name)).toEqual(['tool\\x1b[31m <redacted>']);
    expect(node.notice).toBe('note\\x1b[31m <redacted>');
    expect(node.tail).toBe('said <redacted> and\\x1b[31mred');

    const frame = paint(tree);
    expect(frame).toContain('tools: read_file, t\\x1b[31m <redacted>');
    expect(frame).toContain('⋯ tool\\x1b[31m <redacted>');
    expect(frame).toContain('· note\\x1b[31m <redacted>');
    expect(frame).toContain('│ said <redacted> and\\x1b[31mred');
    expect(frame).not.toContain('EXAMPLEONLY');
    expect(frame).not.toContain(`${ESC}[31m`);
  });

  it('keeps the result line breaks, so the panel still indents each line', () => {
    const tree = fold('worker', 'go', `first\nsecond${BEL}\nthird`);
    expect(tree.nodes[0].result).toBe('first\nsecond\\x07\nthird');

    const frame = paint(tree);
    expect(frame).toContain('      first');
    expect(frame).toContain('      second\\x07');
    expect(frame).toContain('      third');
  });
});
