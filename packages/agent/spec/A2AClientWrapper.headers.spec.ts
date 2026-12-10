/**
 * GS2-125 — configured `headers` reach the wire on EVERY request: the agent-card fetch and the
 * transport call. Nothing is mocked: a real HTTP server (bound to port 0) serves the SDK's own
 * card and JSON-RPC handlers, and records the headers each request arrived with. The one stand-in
 * is the STUB executor below. (`A2AClientWrapper.spec.ts` mocks the SDK client and cannot see the
 * wire, which is why this lives in its own file.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { AgentCard, Role, TaskState, type Message } from '@a2a-js/sdk';
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import {
  UserBuilder,
  agentCardHandler,
  jsonRpcHandler,
  restHandler,
} from '@a2a-js/sdk/server/express';

/** STUB AgentExecutor: answers every message with a completed Task saying "pong". */
class StubAgentExecutor implements AgentExecutor {
  execute = async (ctx: RequestContext, bus: ExecutionEventBus): Promise<void> => {
    const { taskId, contextId } = ctx;
    const reply: Message = {
      messageId: `reply-${taskId}`,
      taskId,
      contextId,
      role: Role.ROLE_AGENT,
      parts: [
        {
          content: { $case: 'text', value: 'pong' },
          metadata: undefined,
          filename: '',
          mediaType: 'text/plain',
        },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
    bus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, message: reply, timestamp: undefined },
        artifacts: [],
        history: [ctx.userMessage],
        metadata: undefined,
      })
    );
  };

  cancelTask = async (): Promise<void> => undefined;
}

interface SeenRequest {
  method: string;
  path: string;
  authorization?: string;
  custom?: string;
}

describe('GS2-125 — A2AClientWrapper sends configured headers on every request', () => {
  let server: Server;
  let baseUrl: string;
  let seen: SeenRequest[];

  beforeEach(async () => {
    vi.resetAllMocks();
    seen = [];
    const app = express();
    app.use((req, _res, next) => {
      seen.push({
        method: req.method,
        path: req.path,
        authorization: req.header('authorization'),
        custom: req.header('x-gth-test'),
      });
      next();
    });
    server = await new Promise<Server>((resolveServer) => {
      const s = app.listen(0, '127.0.0.1', () => resolveServer(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const card = AgentCard.fromJSON({
      name: 'header-probe',
      description: 'Records request headers.',
      version: '1.0.0',
      supportedInterfaces: [
        { url: `${baseUrl}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      ],
      capabilities: { streaming: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [{ id: 'probe', name: 'probe', description: 'probe', tags: ['probe'] }],
    });
    const handler = new DefaultRequestHandler(
      card,
      new InMemoryTaskStore(),
      new StubAgentExecutor()
    );
    app.use('/.well-known/agent-card.json', agentCardHandler({ agentCardProvider: handler }));
    app.use(
      '/rpc',
      jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication })
    );

    // A second agent under /rest-agent whose card advertises ONLY the HTTP+JSON binding, so the
    // client has to take the REST transport.
    const restCard = AgentCard.fromJSON({
      name: 'header-probe-rest',
      description: 'Records request headers over HTTP+JSON.',
      version: '1.0.0',
      supportedInterfaces: [
        {
          url: `${baseUrl}/rest-agent/rest`,
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '1.0',
        },
      ],
      capabilities: { streaming: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [{ id: 'probe', name: 'probe', description: 'probe', tags: ['probe'] }],
    });
    const restRequestHandler = new DefaultRequestHandler(
      restCard,
      new InMemoryTaskStore(),
      new StubAgentExecutor()
    );
    app.use(
      '/rest-agent/.well-known/agent-card.json',
      agentCardHandler({ agentCardProvider: restRequestHandler })
    );
    app.use(
      '/rest-agent/rest',
      restHandler({
        requestHandler: restRequestHandler,
        userBuilder: UserBuilder.noAuthentication,
      })
    );
  });

  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('carries every configured header on the card fetch and on the message call', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const wrapper = new A2AClientWrapper({
      agentId: 'probe',
      agentUrl: baseUrl,
      headers: { Authorization: 'Bearer probe-token', 'X-Gth-Test': 'custom-value' },
    });

    await expect(wrapper.sendMessage('ping')).resolves.toBe('pong');

    const card = seen.filter((r) => r.path === '/.well-known/agent-card.json');
    const rpc = seen.filter((r) => r.path === '/rpc');
    expect(card).toHaveLength(1);
    expect(rpc.length).toBeGreaterThan(0);
    for (const request of [...card, ...rpc]) {
      expect(request).toMatchObject({
        authorization: 'Bearer probe-token',
        custom: 'custom-value',
      });
    }
  });

  it('carries the configured headers over the REST (HTTP+JSON) transport too', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const wrapper = new A2AClientWrapper({
      agentId: 'probe-rest',
      agentUrl: `${baseUrl}/rest-agent`,
      headers: { Authorization: 'Bearer probe-token' },
    });

    await expect(wrapper.sendMessage('ping')).resolves.toBe('pong');

    const card = seen.filter((r) => r.path === '/rest-agent/.well-known/agent-card.json');
    const rest = seen.filter((r) => r.path.startsWith('/rest-agent/rest'));
    expect(card).toHaveLength(1);
    expect(rest.length).toBeGreaterThan(0);
    for (const request of [...card, ...rest]) {
      expect(request.authorization).toBe('Bearer probe-token');
    }
  });

  it('sends no Authorization header when none is configured', async () => {
    const { A2AClientWrapper } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const wrapper = new A2AClientWrapper({ agentId: 'probe', agentUrl: baseUrl });

    await expect(wrapper.sendMessage('ping')).resolves.toBe('pong');

    expect(seen.length).toBeGreaterThan(1);
    for (const request of seen) expect(request.authorization).toBeUndefined();
  });
});

describe('GS2-125 — fetchWithHeaders', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('a configured header replaces a same-named header the caller set, and keeps the rest', async () => {
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const inner = vi.fn().mockResolvedValue(new Response('ok'));
    const wrapped = fetchWithHeaders({ authorization: 'Bearer mine' }, inner);

    await wrapped('http://x.invalid/a', {
      method: 'POST',
      headers: { Authorization: 'Bearer theirs', 'Content-Type': 'application/json' },
    });

    const init = inner.mock.calls[0][1] as RequestInit;
    const sent = new Headers(init.headers);
    expect(init.method).toBe('POST');
    expect(sent.get('authorization')).toBe('Bearer mine');
    expect(sent.get('content-type')).toBe('application/json');
  });

  it('keeps the headers of a Request passed as the first argument', async () => {
    const { fetchWithHeaders } = await import('#src/modules/a2a/A2AClientWrapper.js');
    const inner = vi.fn().mockResolvedValue(new Response('ok'));
    const wrapped = fetchWithHeaders({ 'x-added': '1' }, inner);

    await wrapped(new Request('http://x.invalid/a', { headers: { 'x-from-request': 'r' } }));

    const sent = new Headers((inner.mock.calls[0][1] as RequestInit).headers);
    expect(sent.get('x-from-request')).toBe('r');
    expect(sent.get('x-added')).toBe('1');
  });
});
