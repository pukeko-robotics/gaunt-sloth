/**
 * GS2-125 Task 2 — where a client's configured `a2aAgents` headers may go (decided 2026-12-11):
 * an opt-in `allowedOrigins` list, no `https` to `http` downgrade, and redirects held to the same
 * rule. Real HTTP servers on port 0; `127.0.0.1` and `localhost` are different origins, which is
 * how one machine plays two hosts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http, { type IncomingHttpHeaders, type Server } from 'node:http';

interface Seen {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const servers: Server[] = [];

/** A server that records every request and answers through `respond`. */
async function recorder(
  respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
      respond(req, res, body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return { port: (server.address() as { port: number }).port, seen };
}

const ok = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end('ok');

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
  );
});

describe('GS2-125 — headerOriginPolicy', () => {
  it('refuses an agentUrl whose origin is missing from allowedOrigins', async () => {
    const { headerOriginPolicy } = await import('#src/modules/a2a/A2AClientWrapper.js');
    expect(() =>
      headerOriginPolicy('peer', 'https://a.example/agent', ['https://b.example'])
    ).toThrow('the agentUrl origin https://a.example is not in allowedOrigins (https://b.example)');
  });

  it('never allows an https agent to send headers to plain http, even when listed', async () => {
    const { headerOriginPolicy } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const policy = headerOriginPolicy('peer', 'https://a.example', [
      'https://a.example',
      'http://a.example',
    ]);
    expect(policy.refusal(new URL('http://a.example/rpc'))).toContain(
      'http://a.example is plain http while the agentUrl origin https://a.example is https'
    );
    expect(policy.refusal(new URL('https://a.example/rpc'))).toBeUndefined();
  });

  it('allows any origin when unset, and only the listed ones when set', async () => {
    const { headerOriginPolicy } = await import('#src/modules/a2a/A2AClientWrapper.js');
    expect(
      headerOriginPolicy('p', 'https://a.example').refusal(new URL('https://x.example'))
    ).toBeUndefined();
    const listed = headerOriginPolicy('p', 'https://a.example', ['https://a.example/']);
    expect(listed.refusal(new URL('https://x.example/rpc'))).toContain(
      'https://x.example is not in allowedOrigins (https://a.example)'
    );
  });
});

describe('GS2-125 — the card is checked against the policy', () => {
  const card = (url: string) =>
    ({
      supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    }) as never;

  it('refuses a card naming another origin, naming both', async () => {
    const { headerOriginPolicy, checkCardOrigins } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const policy = headerOriginPolicy('peer', 'https://a.example', ['https://a.example']);
    expect(() => checkCardOrigins('peer', card('https://evil.example/rpc'), policy)).toThrow(
      'a2aAgents "peer": refusing the agent card, because its interface at https://evil.example ' +
        'is not in allowedOrigins (https://a.example) for the agentUrl origin https://a.example.'
    );
  });

  it('refuses a card on an https agent naming a plain-http interface', async () => {
    const { headerOriginPolicy, checkCardOrigins } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const policy = headerOriginPolicy('peer', 'https://a.example');
    expect(() => checkCardOrigins('peer', card('http://a.example/rpc'), policy)).toThrow(
      'plain http while the agentUrl origin https://a.example is https'
    );
  });

  it('refuses end to end: a served card pointing elsewhere, and nothing reaches elsewhere', async () => {
    const elsewhere = await recorder(ok);
    const home = await recorder((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'peer',
          description: 'peer',
          version: '1.0.0',
          supportedInterfaces: [
            {
              url: `http://localhost:${elsewhere.port}/rpc`,
              protocolBinding: 'JSONRPC',
              protocolVersion: '1.0',
            },
          ],
          capabilities: {},
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [{ id: 's', name: 's', description: 's', tags: ['t'] }],
        })
      );
    });
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const homeOrigin = `http://127.0.0.1:${home.port}`;
    const client = new A2AClientWrapper({
      agentId: 'peer',
      agentUrl: homeOrigin,
      headers: { 'X-Api-Key': 'k' },
      allowedOrigins: [homeOrigin],
    });
    await expect(client.sendMessage('hi')).rejects.toThrow(
      `its interface at http://localhost:${elsewhere.port} is not in allowedOrigins (${homeOrigin})`
    );
    expect(home.seen).toHaveLength(1);
    expect(elsewhere.seen).toHaveLength(0);
  });
});

describe('GS2-125 — redirects are held to the same rule', () => {
  async function redirecting(status: number, to: (port: number) => string, target: number) {
    return recorder((req, res) => {
      if (req.url === '/start') {
        res.writeHead(status, { location: to(target) });
        res.end();
        return;
      }
      res.end('landed');
    });
  }

  it('drops the configured headers on a cross-origin hop when no list is set', async () => {
    const target = await recorder(ok);
    const origin = await redirecting(307, (p) => `http://localhost:${p}/landed`, target.port);
    const { fetchWithHeaders, headerOriginPolicy } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const agentUrl = `http://127.0.0.1:${origin.port}`;
    const send = fetchWithHeaders(
      { Authorization: 'Bearer t', 'X-Api-Key': 'k' },
      fetch,
      headerOriginPolicy('peer', agentUrl)
    );
    const response = await send(`${agentUrl}/start`, { method: 'POST', body: '{"a":1}' });
    expect(await response.text()).toBe('ok');
    expect(origin.seen[0].headers['x-api-key']).toBe('k');
    expect(target.seen).toHaveLength(1);
    expect(target.seen[0].headers['x-api-key']).toBeUndefined();
    expect(target.seen[0].headers.authorization).toBeUndefined();
    // 307 keeps the method and the body.
    expect(target.seen[0].method).toBe('POST');
    expect(target.seen[0].body).toBe('{"a":1}');
  });

  it('keeps the headers on a same-origin hop', async () => {
    const origin = await redirecting(307, () => '/landed', 0);
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const send = fetchWithHeaders({ 'X-Api-Key': 'k' });
    await send(`http://127.0.0.1:${origin.port}/start`);
    expect(origin.seen.map((s) => [s.url, s.headers['x-api-key']])).toEqual([
      ['/start', 'k'],
      ['/landed', 'k'],
    ]);
  });

  it('refuses a hop to an origin outside allowedOrigins, naming both, and sends it nothing', async () => {
    const target = await recorder(ok);
    const origin = await redirecting(302, (p) => `http://localhost:${p}/landed`, target.port);
    const { fetchWithHeaders, headerOriginPolicy } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const agentUrl = `http://127.0.0.1:${origin.port}`;
    const send = fetchWithHeaders(
      { 'X-Api-Key': 'k' },
      fetch,
      headerOriginPolicy('peer', agentUrl, [agentUrl])
    );
    await expect(send(`${agentUrl}/start`)).rejects.toThrow(
      `Refusing to follow a redirect from ${agentUrl} to http://localhost:${target.port}`
    );
    expect(target.seen).toHaveLength(0);
  });

  it('follows exactly 20 redirects and refuses the 21st', async () => {
    // `/hop/<n>` redirects to `/hop/<n+1>` while n is below `stopAt`, then answers.
    const chain = (stopAt: number) =>
      recorder((req, res) => {
        const n = Number((req.url ?? '').split('/').pop());
        if (n >= stopAt) return res.end('landed');
        res.writeHead(302, { location: `/hop/${n + 1}` }).end();
      });
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');

    const twenty = await chain(20);
    const response = await fetchWithHeaders({ 'X-Api-Key': 'k' })(
      `http://127.0.0.1:${twenty.port}/hop/0`
    );
    expect(await response.text()).toBe('landed');
    expect(twenty.seen).toHaveLength(21);

    const endless = await chain(Number.POSITIVE_INFINITY);
    await expect(
      fetchWithHeaders({ 'X-Api-Key': 'k' })(`http://127.0.0.1:${endless.port}/hop/0`)
    ).rejects.toThrow('redirected more than 20 times');
    // The first request and 20 followed hops; the 21st redirect is not followed.
    expect(endless.seen).toHaveLength(21);
  });

  it('refuses a redirect to a scheme other than http or https', async () => {
    const origin = await redirecting(302, () => 'data:text/plain,forged', 0);
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const send = fetchWithHeaders({ 'X-Api-Key': 'k' });
    await expect(send(`http://127.0.0.1:${origin.port}/start`)).rejects.toThrow(
      'to a data: URL: only http and https redirects are followed'
    );
  });

  it('follows a hop to a listed origin with the headers', async () => {
    const target = await recorder(ok);
    const origin = await redirecting(308, (p) => `http://localhost:${p}/landed`, target.port);
    const { fetchWithHeaders, headerOriginPolicy } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const agentUrl = `http://127.0.0.1:${origin.port}`;
    const send = fetchWithHeaders(
      { 'X-Api-Key': 'k' },
      fetch,
      headerOriginPolicy('peer', agentUrl, [agentUrl, `http://localhost:${target.port}`])
    );
    await send(`${agentUrl}/start`);
    expect(target.seen[0].headers['x-api-key']).toBe('k');
  });

  it('turns a POST answered with 303 into a GET without a body', async () => {
    const origin = await redirecting(303, () => '/landed', 0);
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    await fetchWithHeaders({ 'X-Api-Key': 'k' })(`http://127.0.0.1:${origin.port}/start`, {
      method: 'POST',
      body: 'x',
    });
    expect(origin.seen[1]).toMatchObject({ url: '/landed', method: 'GET', body: '' });
  });

  it('does not send a first request the policy refuses', async () => {
    const { fetchWithHeaders, headerOriginPolicy } =
      await import('#src/modules/a2a/A2AClientWrapper.js');
    const fetchImpl = vi.fn();
    const send = fetchWithHeaders(
      { 'X-Api-Key': 'k' },
      fetchImpl as unknown as typeof fetch,
      headerOriginPolicy('peer', 'https://a.example')
    );
    await expect(send('http://a.example/rpc')).rejects.toThrow('plain http');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
