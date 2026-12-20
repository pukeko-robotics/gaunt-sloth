/**
 * GS2-123 — `/a2a`'s grammar and words: every form parses to its action through the real
 * registry, every wrong form gets the usage notice and never becomes an action, and the transcript
 * line for a served task is neutralised and clipped.
 */
import { describe, expect, it } from 'vitest';
import {
  createCommandRegistry,
  dispatchSlashCommand,
  parseSlashCommand,
  type SlashCommandContext,
} from '#src/modules/slashCommands.js';
import {
  A2A_USAGE,
  a2aStatusNotice,
  a2aStoppedNotice,
  a2aTaskEventLine,
  parseA2AArgs,
} from '#src/modules/a2aSlash.js';

const ctx = { mode: 'chat', modelDisplayName: 'm' } as unknown as SlashCommandContext;
const dispatch = (line: string, duringRun = false) =>
  dispatchSlashCommand(parseSlashCommand(line)!, createCommandRegistry(), ctx, { duringRun });

describe('/a2a — the grammar', () => {
  it.each([
    ['/a2a', { show: true }],
    ['/a2a status', { show: true }],
    ['/a2a STATUS', { show: true }],
    ['/a2a expose', { expose: { port: 0 } }],
    ['/a2a expose 0', { expose: { port: 0 } }],
    ['/a2a expose 4100', { expose: { port: 4100 } }],
    ['/a2a expose 65535', { expose: { port: 65535 } }],
    ['/a2a stop', { stop: true }],
  ])('%s asks for %j', (line, action) => {
    const result = dispatch(line);
    expect(result.a2a).toEqual(action);
    expect(result.notice).toBeUndefined();
  });

  it.each([
    '/a2a expose 65536',
    '/a2a expose -1',
    '/a2a expose 80x',
    '/a2a expose 1e3',
    '/a2a expose 4100 4101',
    '/a2a stop now',
    '/a2a status please',
    '/a2a connect 4100',
    '/a2a disconnect',
    '/a2a frobnicate',
  ])('%s gets the usage notice and no action', (line) => {
    const result = dispatch(line);
    expect(result.a2a).toBeUndefined();
    expect(result.notice?.tone).toBe('warn');
    expect(result.notice?.lines).toEqual([A2A_USAGE]);
  });

  it('names the bad port in the title', () => {
    const notice = parseA2AArgs(['expose', '99999']);
    expect('title' in notice && notice.title).toBe(
      '/a2a expose needs a port from 0 to 65535, not 99999'
    );
  });

  it('is available while a turn runs', () => {
    expect(dispatch('/a2a', true).a2a).toEqual({ show: true });
  });

  it('a line holding a URL is not a command at all, so it can never be an /a2a action', () => {
    // parseSlashCommand's path heuristic: a second `/` makes the line prompt text. Pinned here
    // because the grammar was designed around it: no /a2a form takes a URL.
    expect(parseSlashCommand('/a2a expose http://127.0.0.1:4100')).toBeNull();
  });

  it('is listed in the registry, so /help and the menu show it', () => {
    expect(createCommandRegistry().map((c) => c.name)).toContain('a2a');
  });
});

describe('/a2a — the notices', () => {
  const state = {
    url: 'http://127.0.0.1:4100',
    cardUrl: 'http://127.0.0.1:4100/.well-known/agent-card.json',
    auth: 'none' as const,
    approvalMode: 'headless' as const,
    tasksInFlight: 2,
  };

  it('status names the URL, card, auth, approval mode and tasks in flight', () => {
    const notice = a2aStatusNotice(state);
    expect(notice.title).toBe('Exposed over A2A at http://127.0.0.1:4100');
    expect(notice.lines[0]).toBe(`Agent card: ${state.cardUrl}`);
    expect(notice.lines[1]).toMatch(/^Authentication: none\. Any process on this machine/);
    expect(notice.lines[2]).toMatch(/^Approvals: headless\./);
    expect(notice.lines[3]).toBe('2 tasks in progress.');
  });

  it('status when nothing is exposed says so', () => {
    expect(a2aStatusNotice(undefined).title).toBe('Not exposed over A2A');
  });

  it('stop says how many tasks it cancelled', () => {
    expect(a2aStoppedNotice(state.url, 0).lines).toEqual(['No tasks were in progress.']);
    expect(a2aStoppedNotice(state.url, 1).lines).toEqual(['Cancelled 1 task in progress.']);
    expect(a2aStoppedNotice(state.url, 3).lines).toEqual(['Cancelled 3 tasks in progress.']);
  });
});

describe('/a2a — the line per served task', () => {
  const base = { taskId: '0123456789abcdef', principal: 'anonymous' };

  it('started shows the principal and the first 80 characters, on one line', () => {
    const text = `${'x'.repeat(100)}`;
    const line = a2aTaskEventLine({ kind: 'started', ...base, text });
    expect(line.text).toBe(`A2A task 01234567 from anonymous started: "${'x'.repeat(79)}…"`);
    expect(line.warn).toBe(false);
  });

  it('a remote message cannot move the cursor or break the line', () => {
    const line = a2aTaskEventLine({ kind: 'started', ...base, text: 'hi\nthere\x1b[2J' });
    expect(line.text).not.toContain('\n');
    expect(line.text).not.toContain('\x1b');
  });

  // The principal can come from a verify hook, so it is caller-shaped text too.
  it('a principal cannot move the cursor or break the line, and is clipped to 40 columns', () => {
    const principal = `eve\n\x1b[2J${'x'.repeat(100)}`;
    const line = a2aTaskEventLine({ kind: 'completed', ...base, principal });
    expect(line.text).not.toContain('\n');
    expect(line.text).not.toContain('\x1b');
    const who = line.text.slice('A2A task 01234567 from '.length, -' completed'.length);
    expect(who.length).toBe(40);
    expect(who.endsWith('…')).toBe(true);
    expect(who.startsWith('eve')).toBe(true);
  });

  it.each([
    [{ kind: 'parked', calls: ['write_file'] }, 'is waiting for the caller to approve write_file'],
    [{ kind: 'completed' }, 'completed'],
    [{ kind: 'cancelled' }, 'was cancelled'],
  ] as const)('%j reads "%s"', (event, words) => {
    expect(a2aTaskEventLine({ ...base, ...event } as never).text).toBe(
      `A2A task 01234567 from anonymous ${words}`
    );
  });

  it('failed carries the reason and is a warning', () => {
    const line = a2aTaskEventLine({ kind: 'failed', ...base, reason: 'nobody can answer it' });
    expect(line.text).toBe('A2A task 01234567 from anonymous failed: nobody can answer it');
    expect(line.warn).toBe(true);
  });
});
