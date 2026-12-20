/**
 * GS2-124 — `buildSystemMessages` takes a markdown subagent's prompt as an optional last part.
 * Without one, every existing caller's prompt must be byte-identical to what it was.
 */
import { describe, expect, it } from 'vitest';
import type { GthConfig } from '#src/config.js';

const config = {
  noDefaultPrompts: true,
  includeCurrentDateAfterGuidelines: false,
  prompts: {},
} as unknown as GthConfig;

const text = (messages: { content: unknown }[]) => messages.map((m) => String(m.content)).join('');

describe('GS2-124 — buildSystemMessages and the subagent prompt', () => {
  it('without a subagent prompt, the prompt is the one every existing command builds', async () => {
    const { buildSystemMessages } = await import('#src/utils/llmUtils.js');
    expect(text(buildSystemMessages(config, 'MODE-PROMPT', undefined))).toBe(
      text(buildSystemMessages(config, 'MODE-PROMPT'))
    );
    expect(text(buildSystemMessages(config, 'MODE-PROMPT', ''))).toBe(
      text(buildSystemMessages(config, 'MODE-PROMPT'))
    );
  });

  it('appends the subagent prompt as the last part', async () => {
    const { buildSystemMessages } = await import('#src/utils/llmUtils.js');
    const base = text(buildSystemMessages(config, 'MODE-PROMPT'));
    expect(base).toContain('MODE-PROMPT');
    expect(text(buildSystemMessages(config, 'MODE-PROMPT', 'AGENT-BODY'))).toBe(
      `${base}\nAGENT-BODY`
    );
  });
});
