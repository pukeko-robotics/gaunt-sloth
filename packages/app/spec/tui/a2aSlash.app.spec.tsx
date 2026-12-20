/**
 * GS2-123 — `/a2a` in the Ink `<App>`: each form reaches the agent's `applyA2A` and the notice it
 * resolves with is committed to the transcript; a served task's transition is a system line; a
 * session with no `applyA2A` (the hermetic fixture) says A2A is unavailable rather than doing
 * nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { ServedTaskEvent } from '@gaunt-sloth/agent/modules/a2a/servedExecutor.js';
import type { GthConfig } from '@gaunt-sloth/core/config.js';
import { A2AExposeSession } from '@gaunt-sloth/agent/modules/a2aExpose.js';
import { A2APeerConnection } from '@gaunt-sloth/agent/modules/a2aConnect.js';
import type { TuiAgent } from '#src/tui/types.js';
import { App } from '#src/tui/components/App.js';

const baseProps = {
  mode: 'chat',
  readyMessage: '\nGaunt Sloth is ready to chat. Type your prompt.',
  exitMessage: "Type 'exit' to leave chat · /help for commands\n",
};

function setup() {
  const listeners: Array<(event: ServedTaskEvent) => void> = [];
  const applyA2A = vi.fn(async (action: object) => ({
    title: `A2A did ${JSON.stringify(action)}`,
    lines: ['the body line'],
  }));
  const agent: TuiAgent = {
    async *runTurn() {
      yield { type: 'text', delta: 'ok' };
    },
    applyA2A,
    subscribeA2ATaskEvents: (listener) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
  };
  return { agent, applyA2A, listeners };
}

/** Type a whole line (with a space, so the menu closes) and submit it. */
async function submit(
  stdin: { write: (data: string) => void },
  lastFrame: () => string | undefined,
  line: string
) {
  stdin.write(line);
  // The frame drops a trailing space, so wait on the line without it.
  await vi.waitFor(() => expect(lastFrame()).toContain(`> ${line.trimEnd()}`));
  stdin.write('\r');
}

describe('GS2-123 — /a2a in the App', () => {
  it('each form reaches applyA2A, and its notice is committed', async () => {
    const { agent, applyA2A } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(lastFrame()).toContain('>'));
      await submit(stdin, lastFrame, '/a2a expose 4100');
      await vi.waitFor(() => expect(lastFrame()).toContain('A2A did {"expose":{"port":4100}}'));
      expect(lastFrame()).toContain('the body line');
      await submit(stdin, lastFrame, '/a2a stop ');
      await vi.waitFor(() => expect(lastFrame()).toContain('A2A did {"stop":true}'));
      await submit(stdin, lastFrame, '/a2a status ');
      await vi.waitFor(() => expect(lastFrame()).toContain('A2A did {"show":true}'));
      await submit(stdin, lastFrame, '/a2a connect 4200');
      await vi.waitFor(() => expect(lastFrame()).toContain('"connect":{"target":{"port":4200}}'));
      await submit(stdin, lastFrame, '/a2a disconnect');
      await vi.waitFor(() => expect(lastFrame()).toContain('A2A did {"disconnect":true}'));
      expect(applyA2A.mock.calls.map(([action]) => action)).toEqual([
        { expose: { port: 4100 } },
        { stop: true },
        { show: true },
        { connect: { target: { port: 4200 } } },
        { disconnect: true },
      ]);
    } finally {
      unmount();
    }
  });

  it('a malformed port is answered with the usage notice and reaches nothing', async () => {
    const { agent, applyA2A } = setup();
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(lastFrame()).toContain('>'));
      await submit(stdin, lastFrame, '/a2a expose 99999');
      await vi.waitFor(() => expect(lastFrame()).toContain('needs a port from 0 to 65535'));
      expect(applyA2A).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  /**
   * Review finding 1: no `/a2a connect` notice repeats a target that did not parse as a port or
   * host:port, so a pasted token does not land in the transcript. The two name-shaped values go
   * through a real `A2AExposeSession` and `A2APeerConnection`, as in the session module. Fake,
   * credential-shaped values, built at run time.
   */
  it.each([
    ['GitHub-token-shaped', 'ghp' + '_' + 'K'.repeat(36), 'No a2aAgents entry has that name'],
    [
      'JWT-shaped',
      'eyJ' + 'hbGciOiJub25lIn0' + '.' + 'eyJzdWIiOiJ4In0' + '.' + 'W'.repeat(20),
      'No a2aAgents entry has that name',
    ],
    [
      'header-shaped',
      'Authorization:Bearer_' + 'V'.repeat(24),
      '/a2a connect needs a port, a host:port or the name of an a2aAgents entry',
    ],
    [
      'query-token-shaped',
      'token=' + 'U'.repeat(24),
      '/a2a connect needs a port, a host:port or the name of an a2aAgents entry',
    ],
  ])('a %s connect target is refused without being repeated', async (_kind, secret, title) => {
    const config = {
      a2aAgents: { alpha: { agentId: 'alpha', agentUrl: 'http://127.0.0.1:1' } },
    } as unknown as GthConfig;
    const session = new A2AExposeSession({ config, peer: new A2APeerConnection({ config }) });
    const notices: unknown[] = [];
    const agent: TuiAgent = {
      async *runTurn() {
        yield { type: 'text', delta: 'ok' };
      },
      applyA2A: async (action) => {
        const notice = await session.apply(action);
        notices.push(notice);
        return notice;
      },
    };
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(lastFrame()).toContain('>'));
      await submit(stdin, lastFrame, `/a2a connect ${secret}`);
      await vi.waitFor(() => expect(lastFrame()).toContain(title));
      expect(JSON.stringify(notices)).not.toContain(secret.slice(-16));
      // The notice is the only thing the transcript gained; it holds no part of the value.
      expect(lastFrame()).not.toContain(secret.slice(-16));
    } finally {
      unmount();
    }
  });

  it('a served task’s transition is a system line in the transcript', async () => {
    const { agent, listeners } = setup();
    const { lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(listeners).toHaveLength(1));
      listeners[0]({
        kind: 'started',
        taskId: 'abcdef0123',
        principal: 'anonymous',
        text: 'please review the diff',
      });
      await vi.waitFor(() =>
        expect(lastFrame()).toContain(
          '[a2a] A2A task abcdef01 from anonymous started: "please review the diff"'
        )
      );
      listeners[0]({ kind: 'completed', taskId: 'abcdef0123', principal: 'anonymous' });
      await vi.waitFor(() =>
        expect(lastFrame()).toContain('[a2a] A2A task abcdef01 from anonymous completed')
      );
    } finally {
      unmount();
    }
  });

  it('an applyA2A that rejects is answered with the failure notice, naming the reason', async () => {
    const { agent, applyA2A } = setup();
    applyA2A.mockRejectedValueOnce(new Error('the port is taken'));
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(lastFrame()).toContain('>'));
      await submit(stdin, lastFrame, '/a2a expose 4100');
      await vi.waitFor(() => expect(lastFrame()).toContain('Could not expose over A2A'));
      expect(lastFrame()).toContain('the port is taken');
      expect(applyA2A).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
    }
  });

  it('a session with no expose behind it says A2A is unavailable', async () => {
    const agent: TuiAgent = {
      async *runTurn() {
        yield { type: 'text', delta: 'ok' };
      },
    };
    const { stdin, lastFrame, unmount } = render(<App {...baseProps} agent={agent} />);
    try {
      await vi.waitFor(() => expect(lastFrame()).toContain('>'));
      await submit(stdin, lastFrame, '/a2a expose');
      await vi.waitFor(() => expect(lastFrame()).toContain('A2A is unavailable in this session'));
    } finally {
      unmount();
    }
  });
});
