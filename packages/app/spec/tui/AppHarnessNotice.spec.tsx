/**
 * EXT-217 — in the TUI, a background command that ends while the agent is idle starts a turn of
 * its own, so "run the tests in the background and tell me" actually tells the user without them
 * typing first.
 *
 * Driven through a fake agent whose harness queue the test controls. The claims:
 *
 *  - an end after the agent's turn has finished starts a NEW turn, shown as a notice (never as a
 *    user message), and that turn's stream is rendered;
 *  - an end that arrives DURING a turn is held and delivered once that turn finishes — one turn per
 *    delivery, never a turn on top of a running one.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { AgentStreamEvent } from '@gaunt-sloth/core/core/types.js';
import type { HarnessTurn, TuiAgent } from '#src/tui/types.js';
import { App } from '#src/tui/components/App.js';

const baseProps = {
  mode: 'chat',
  readyMessage: '\nGaunt Sloth is ready to chat. Type your prompt.',
  exitMessage: "Type 'exit' to leave chat · /help for commands\n",
};

/** A fake agent with a harness queue the test fills and an end it can announce. */
function agentWithHarness(userTurn: () => AsyncGenerator<AgentStreamEvent>) {
  const listeners = new Set<() => void>();
  const queue: HarnessTurn[] = [];
  const harnessRuns: string[] = [];
  const agent: TuiAgent = {
    runTurn: userTurn,
    subscribeHarnessNotices(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    takeHarnessTurn() {
      return queue.shift() ?? null;
    },
  };
  /** Queue an end and announce it, the way the runner's registry does. */
  const end = (line: string, reply: string) => {
    queue.push({
      lines: [line],
      async *run() {
        harnessRuns.push(line);
        yield { type: 'text', delta: reply };
      },
    });
    for (const listener of listeners) listener();
  };
  return { agent, end, harnessRuns };
}

describe('EXT-217 — a background command ending starts a turn in the TUI', () => {
  it('an end after the turn has finished starts a new turn, shown as a notice', async () => {
    const { agent, end, harnessRuns } = agentWithHarness(async function* () {
      yield { type: 'text', delta: 'started it in the background' };
    });
    const { frames, lastFrame, unmount } = render(
      <App {...baseProps} agent={agent} initialMessage="run the tests in the background" />
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('started it in the background'));
    await vi.waitFor(() => expect(lastFrame()).toContain('ready'));

    end('bg-1 (run_tests: npm test) exited with code 0 after 2s.', 'All 12 tests passed.');

    await vi.waitFor(() => {
      const all = frames.join('\n');
      expect(all).toContain('Harness notice: background command ended');
      expect(all).toContain('bg-1 (run_tests: npm test) exited with code 0 after 2s.');
      expect(all).toContain('All 12 tests passed.');
    });
    expect(harnessRuns).toEqual(['bg-1 (run_tests: npm test) exited with code 0 after 2s.']);
    unmount();
  });

  it('an end during a turn is held until that turn finishes, then delivered once', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let observedDuringTurn = -1;
    const { agent, end, harnessRuns } = agentWithHarness(async function* () {
      yield { type: 'text', delta: 'working' };
      await gate;
      observedDuringTurn = harnessRuns.length;
      yield { type: 'text', delta: ' and done' };
    });
    const { frames, unmount } = render(<App {...baseProps} agent={agent} initialMessage="go" />);
    await vi.waitFor(() => expect(frames.join('\n')).toContain('working'));

    end('bg-1 ended.', 'noted the end');
    // Give the deferred pump its tick: it must see the running turn and hold the end.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harnessRuns).toEqual([]);

    release();
    await vi.waitFor(() => expect(frames.join('\n')).toContain('noted the end'));
    expect(observedDuringTurn).toBe(0);
    expect(harnessRuns).toEqual(['bg-1 ended.']);
    unmount();
  });
});
