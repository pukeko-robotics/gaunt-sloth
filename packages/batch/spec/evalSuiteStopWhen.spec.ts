import { describe, expect, it } from 'vitest';
import { parseEvalSuite } from '#src/evalSuite.js';

// BATCH-69 — parsing `stop_when`: where it may appear, how a case's list composes with
// `defaults.stop_when`, the decoders that can honour it, and every entry it refuses.

const COMMAND_TARGET = `
target:
  type: command
  run: claude -p --output-format stream-json --verbose
  transcript: claude-stream-json
`;

function commandSuite(defaults: string, cases: string, target = COMMAND_TARGET) {
  return parseEvalSuite(`${target}${defaults ? `defaults:\n${defaults}\n` : ''}cases:
${cases}`);
}

describe('parseEvalSuite — stop_when on a command target', () => {
  it('parses the entry shapes, keeping flags only when they depart from the default', () => {
    const suite = commandSuite(
      '',
      `  - id: a
    prompt: x
    must_call: [Edit]
    stop_when:
      - { tool: Edit }
      - { tool: Bash, path: command, matches: "comments/\\\\d+/replies", required: true }
      - { tool: Bash, path: command, contains: "git push" }
      - { tool: "mcp__*", path: id, equals: 7 }
      - { tool: Write, path: content, present: false, required: false }`
    );
    const [stopWhen] = suite.cases.map((c) => c.stopWhen);
    expect(stopWhen).toEqual([
      { tool: 'Edit' },
      { tool: 'Bash', path: 'command', matches: /comments\/\d+\/replies/, required: true },
      { tool: 'Bash', path: 'command', contains: 'git push' },
      { tool: 'mcp__*', path: 'id', equals: 7 },
      { tool: 'Write', path: 'content', present: false },
    ]);
    expect(stopWhen?.[1].matches).toBeInstanceOf(RegExp);
  });

  it("gives every case the default list, lets a case's list replace it, and [] clear it", () => {
    const suite = commandSuite(
      '  stop_when: [{ tool: Edit }]',
      `  - { id: inherits, prompt: x, must_call: [Edit] }
  - { id: replaces, prompt: x, must_call: [Edit], stop_when: [{ tool: Bash }] }
  - { id: whole-job, prompt: x, must_call: [Edit], stop_when: [] }`
    );
    const byId = Object.fromEntries(suite.cases.map((c) => [c.id, c]));
    expect(byId.inherits.stopWhen).toEqual([{ tool: 'Edit' }]);
    expect(byId.replaces.stopWhen).toEqual([{ tool: 'Bash' }]);
    expect('stopWhen' in byId['whole-job']).toBe(false);
  });

  it('leaves a case without the key, and with no default, in its exact old shape', () => {
    const suite = commandSuite('', '  - { id: a, prompt: x, must_call: [Edit] }');
    expect('stopWhen' in suite.cases[0]).toBe(false);
  });

  it('validates defaults.stop_when even when every case replaces it', () => {
    expect(() =>
      commandSuite(
        '  stop_when: [{ tool: Bash, contains: x }]',
        '  - { id: a, prompt: x, must_call: [Edit], stop_when: [{ tool: Edit }] }'
      )
    ).toThrow(/defaults\.stop_when entry 1 \(tool "Bash"\) sets contains without a `path`/);
  });

  it.each([
    ['{ tool: Bash, path: a, equals: 1, contains: "1" }', /at most one of "equals", "contains"/],
    ['{ tool: Bash, path: a, matches: "(" }', /invalid matches pattern/],
    ['{ tool: Bash, path: a, present: false, contains: x }', /present: false, which cannot be/],
    ['{ tool: Bash, path: a, present: true }', /present: true, which is the default/],
    ['{ tool: Bash, matches: x }', /sets matches without a `path`/],
    ['{ tool: Bash, present: false }', /sets present without a `path`/],
    ['{ tool: Bash, path: a, all_calls: true }', /sets all_calls, which a stop cannot use/],
    ['{ tool: Bash, path: a, none: true }', /sets none, which a stop cannot use/],
    ['{ tool: "  " }', /stop_when entry must have a non-empty tool pattern/],
    ['{ tool: Bash, path: "" }', /stop_when entry path must not be empty/],
    ['{ path: command }', /tool/],
    ['{ tool: Bash, argz: 1 }', /argz/],
  ])('rejects the entry %s', (entry, message) => {
    expect(() =>
      commandSuite('', `  - { id: a, prompt: x, must_call: [Edit], stop_when: [${entry}] }`)
    ).toThrow(message);
  });

  it('refuses stop_when when the decoder is a custom module, naming the case and the decoder', () => {
    const target = `
target:
  type: command
  run: my-agent --json
  transcript: ./my-decoder.mjs
`;
    expect(() =>
      commandSuite(
        '',
        '  - { id: cut, prompt: x, must_call: [Edit], stop_when: [{ tool: Edit }] }',
        target
      )
    ).toThrow(
      /case "cut" has a `stop_when`, but its target's transcript decoder "\.\/my-decoder\.mjs" cannot watch a run/
    );
  });

  it('accepts a custom decoder when no case ends up with a stop list', () => {
    const target = `
target:
  type: command
  run: my-agent --json
  transcript: ./my-decoder.mjs
`;
    const suite = commandSuite(
      '  stop_when: [{ tool: Edit }]',
      '  - { id: a, prompt: x, must_call: [Edit], stop_when: [] }',
      target
    );
    expect('stopWhen' in suite.cases[0]).toBe(false);
  });
});

describe('parseEvalSuite — stop_when on other targets', () => {
  it.each([
    ['gth-agent', 'target: { type: gth-agent }', 'must_contain: [y]'],
    [
      'ag-ui',
      'target: { type: ag-ui, url: "http://localhost:3000", agent_id: gth }',
      'must_contain: [y]',
    ],
    ['adk-agent', 'target: { type: adk-agent, url: "http://localhost:8080" }', 'must_contain: [y]'],
    [
      'rater',
      'target: { type: rater, rung: assisted }\nclassification: { labels: [safe] }',
      'expect_label: safe',
    ],
  ])('rejects a case stop_when on a %s target, naming the case', (_type, target, assertion) => {
    expect(() =>
      parseEvalSuite(`${target}
cases:
  - { id: cut, prompt: x, ${assertion}, stop_when: [{ tool: Edit }] }
`)
    ).toThrow(/case "cut" stop_when is only read by a "command" target/);
  });

  it.each([
    ['gth-agent', 'target: { type: gth-agent }', 'must_contain: [y]'],
    [
      'rater',
      'target: { type: rater, rung: assisted }\nclassification: { labels: [safe] }',
      'expect_label: safe',
    ],
  ])('rejects defaults.stop_when on a %s target', (_type, target, assertion) => {
    expect(() =>
      parseEvalSuite(`${target}
defaults:
  stop_when: [{ tool: Edit }]
cases:
  - { id: a, prompt: x, ${assertion} }
`)
    ).toThrow(/defaults\.stop_when is only read by a "command" target/);
  });
});
