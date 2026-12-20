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
    ['/a2a connect 4100', { connect: { target: { port: 4100 } } }],
    ['/a2a connect 1', { connect: { target: { port: 1 } } }],
    ['/a2a connect 65535', { connect: { target: { port: 65535 } } }],
    ['/a2a connect localhost:4100', { connect: { target: { host: 'localhost', port: 4100 } } }],
    ['/a2a connect 10.0.0.7:8080', { connect: { target: { host: '10.0.0.7', port: 8080 } } }],
    ['/a2a connect [::1]:4100', { connect: { target: { host: '[::1]', port: 4100 } } }],
    ['/a2a connect reviewer', { connect: { target: { agent: 'reviewer' } } }],
    ['/a2a connect my_peer.v2', { connect: { target: { agent: 'my_peer.v2' } } }],
    ['/a2a CONNECT 4100', { connect: { target: { port: 4100 } } }],
    ['/a2a disconnect', { disconnect: true }],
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
    '/a2a disconnect now',
    '/a2a connect',
    '/a2a connect 0',
    '/a2a connect 65536',
    '/a2a connect host:0',
    '/a2a connect host:70000',
    '/a2a connect http:4100',
    '/a2a connect https:example.com:443',
    '/a2a connect user@host:4100',
    '/a2a connect -peer',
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

  it('connect with a second argument is refused without echoing it, so a token never lands in the transcript', () => {
    const result = dispatch('/a2a connect 4100 Bearer-sk-secret-value');
    expect(result.a2a).toBeUndefined();
    expect(JSON.stringify(result.notice)).not.toContain('sk-secret-value');
    expect(result.notice?.title).toBe(
      '/a2a connect takes one target; a token or header goes in an a2aAgents entry, never on ' +
        'the command line'
    );
  });

  /**
   * Review finding 1: a refusal never repeats a target that did not parse, because a token pasted
   * in the wrong place is as likely as a typo. Fake, credential-shaped values, built at run time.
   * Those shaped like an a2aAgents key parse as a name; `a2aConnect.spec.ts` pins their notice.
   */
  const FAKE_CREDENTIALS = [
    ['a header', 'Authorization:Bearer_' + 'Z'.repeat(24)],
    ['a query-style token', 'token=' + 'Q'.repeat(24)],
    ['a host:port with a token for a port', 'localhost:' + '9'.repeat(5) + 'x'],
  ] as const;
  it.each(FAKE_CREDENTIALS)('connect refuses %s without repeating it', (_kind, secret) => {
    const result = dispatch(`/a2a connect ${secret}`);
    expect(result.a2a).toBeUndefined();
    expect(result.notice?.tone).toBe('warn');
    expect(JSON.stringify(result.notice)).not.toContain(secret);
    expect(JSON.stringify(result.notice)).not.toContain(secret.slice(-12));
  });

  it('a mistyped connect does not repeat its target either', () => {
    const secret = 'ghp' + '_' + 'F'.repeat(36);
    const result = dispatch(`/a2a conect ${secret}`);
    expect(result.a2a).toBeUndefined();
    expect(result.notice?.title).toBe('Unknown /a2a form');
    expect(JSON.stringify(result.notice)).not.toContain('F'.repeat(12));
  });

  it('a port out of range is refused without repeating it', () => {
    const notice = parseA2AArgs(['connect', '99999']);
    expect('title' in notice && notice.title).toBe('/a2a connect needs a port from 1 to 65535');
  });

  it('a scheme typed without slashes is refused as a URL, not read as a host named http', () => {
    const notice = parseA2AArgs(['connect', 'http:4100']);
    expect('title' in notice && notice.title).toBe('/a2a connect takes no URL');
  });

  it('says the host:port needs a valid port, without repeating it', () => {
    const notice = parseA2AArgs(['connect', 'host:99999']);
    expect('title' in notice && notice.title).toBe(
      '/a2a connect needs a port from 1 to 65535 after the host'
    );
  });

  it('a URL with its slashes is not a command at all, so /a2a connect never sees it', () => {
    // Design note F3: the reason no form takes a URL. The line goes to the model as prompt text.
    expect(parseSlashCommand('/a2a connect http://127.0.0.1:4100')).toBeNull();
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

  it('status ends with the connected peer, or with how to connect one', () => {
    const peer = { name: 'Reviewer', url: 'http://127.0.0.1:4200' };
    expect(a2aStatusNotice(state, peer).lines.at(-1)).toBe(
      'Connected peer: Reviewer at http://127.0.0.1:4200, reached by the a2a_peer tool. ' +
        '/a2a disconnect disconnects it.'
    );
    expect(a2aStatusNotice(undefined, peer).lines.at(-1)).toMatch(/^Connected peer: Reviewer/);
    expect(a2aStatusNotice(undefined).lines.at(-1)).toBe(
      'No peer connected. /a2a connect <port | host:port | name> connects one.'
    );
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
