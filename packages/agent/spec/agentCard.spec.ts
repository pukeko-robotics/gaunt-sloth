/**
 * GS2-76 — the subagent card resolver and the `availableAsSubagent` read-site default.
 *
 * Nothing is mocked: the resolver is pure, the codec is the SDK's own `AgentCard`, and validation is
 * core's real `agentCardSchema`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentCard } from '@a2a-js/sdk';
import { agentCardSchema } from '@gaunt-sloth/core/config/schema.js';

/** A valid A2A 1.0 card in config's JSON form, with every modelled field set to a non-default. */
const fullCard = () => ({
  name: 'Recipe Agent',
  description: 'Helps with recipes.',
  supportedInterfaces: [
    {
      url: 'https://agent.example.com/a2a',
      protocolBinding: 'JSONRPC',
      tenant: 'kitchen',
      protocolVersion: '1.0',
    },
  ],
  provider: { url: 'https://example.com', organization: 'Example' },
  version: '2.1.0',
  documentationUrl: 'https://example.com/docs',
  capabilities: {
    streaming: true,
    pushNotifications: true,
    extensions: [
      { uri: 'https://example.com/ext', description: 'An ext', required: true, params: { a: 1 } },
    ],
    extendedAgentCard: true,
  },
  securitySchemes: {
    key: { apiKeySecurityScheme: { description: 'key', location: 'header', name: 'X-Key' } },
    bearer: { httpAuthSecurityScheme: { description: 'b', scheme: 'Bearer', bearerFormat: 'JWT' } },
    oauth: {
      oauth2SecurityScheme: {
        description: 'o',
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://example.com/auth',
            tokenUrl: 'https://example.com/token',
            refreshUrl: 'https://example.com/refresh',
            scopes: { read: 'Read access' },
            pkceRequired: true,
          },
        },
        oauth2MetadataUrl: 'https://example.com/.well-known/oauth',
      },
    },
    cc: {
      oauth2SecurityScheme: {
        flows: {
          clientCredentials: {
            tokenUrl: 'https://example.com/token',
            refreshUrl: 'https://example.com/r',
            scopes: { w: 'Write' },
          },
        },
      },
    },
    device: {
      oauth2SecurityScheme: {
        flows: {
          deviceCode: {
            deviceAuthorizationUrl: 'https://example.com/device',
            tokenUrl: 'https://example.com/token',
            refreshUrl: 'https://example.com/r',
            scopes: { d: 'Device' },
          },
        },
      },
    },
    oidc: {
      openIdConnectSecurityScheme: {
        description: 'oidc',
        openIdConnectUrl: 'https://example.com/oidc',
      },
    },
    mtls: { mtlsSecurityScheme: { description: 'mutual TLS' } },
  },
  securityRequirements: [{ schemes: { oauth: { list: ['read'] } } }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain', 'application/json'],
  skills: [
    {
      id: 'cook',
      name: 'Cook',
      description: 'Cooks things.',
      tags: ['cooking'],
      examples: ['Make soup'],
      inputModes: ['text/plain'],
      outputModes: ['text/plain'],
      securityRequirements: [{ schemes: { key: { list: ['k'] } } }],
    },
  ],
  signatures: [{ protected: 'eyJhbGciOiJFUzI1NiJ9', signature: 'c2ln', header: { kid: 'k1' } }],
  iconUrl: 'https://example.com/icon.png',
});

const spec = { name: 'searcher', description: 'Searches the repo.', profile: 'flash' };

describe('GS2-76 — agent card resolver', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('the full config card passes core validation and round-trips through the SDK codec unchanged', async () => {
    // This is the runtime half of the conformance check: config's JSON form and the SDK's model
    // agree on every field VALUE, not only on field names (the compile-time half, in agentCard.ts).
    const card = fullCard();
    expect(agentCardSchema.safeParse(card).success).toBe(true);
    const { toSdkAgentCard } = await import('#src/modules/a2a/agentCard.js');
    expect(AgentCard.toJSON(toSdkAgentCard(card))).toEqual(card);
  });

  it('returns the child config own card when one is set', async () => {
    const { resolveSubagentAgentCard } = await import('#src/modules/a2a/agentCard.js');
    const card = fullCard();
    const resolved = resolveSubagentAgentCard({ layer: 'profile-own', agentCard: card }, spec);
    expect(resolved.name).toBe('Recipe Agent');
    expect(resolved.provider).toEqual({ url: 'https://example.com', organization: 'Example' });
    expect(AgentCard.toJSON(resolved)).toEqual(card);
  });

  it('synthesises a card from the subagents entry when the child config has none', async () => {
    const { resolveSubagentAgentCard } = await import('#src/modules/a2a/agentCard.js');
    const { IN_PROCESS_PROTOCOL_BINDING } = await import('#src/modules/a2a/InProcessTransport.js');
    const resolved = resolveSubagentAgentCard({ layer: 'profile-own' }, spec);
    expect(resolved.name).toBe('searcher');
    expect(resolved.description).toBe('Searches the repo.');
    expect(resolved.skills).toHaveLength(1);
    expect(resolved.skills[0].tags.length).toBeGreaterThan(0);
    expect(resolved.supportedInterfaces[0].protocolBinding).toBe(IN_PROCESS_PROTOCOL_BINDING);
    expect(resolved.capabilities?.streaming).toBe(true);
  });

  it('the synthesised card passes the same validation a configured card does', async () => {
    const { synthesiseSubagentAgentCard } = await import('#src/modules/a2a/agentCard.js');
    for (const entry of [spec, { name: 'bare', profile: 'p' }, { ...spec, description: '  ' }]) {
      const parsed = agentCardSchema.safeParse(synthesiseSubagentAgentCard(entry));
      expect(parsed.error).toBeUndefined();
      expect(parsed.success).toBe(true);
    }
  });

  it('gives a description-less entry a non-empty description naming the profile', async () => {
    const { synthesiseSubagentAgentCard } = await import('#src/modules/a2a/agentCard.js');
    const card = synthesiseSubagentAgentCard({ name: 'bare', profile: 'cheap' });
    expect(card.description).toContain('"cheap"');
    expect(card.skills[0].description).toBe(card.description);
  });
});

describe('GS2-76 — availableAsSubagent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('defaults to true when absent', async () => {
    const { isAvailableAsSubagent } = await import('#src/modules/a2a/agentCard.js');
    expect(isAvailableAsSubagent({})).toBe(true);
    expect(isAvailableAsSubagent({ availableAsSubagent: undefined })).toBe(true);
  });

  it('is honoured as false, and true stays true', async () => {
    const { isAvailableAsSubagent } = await import('#src/modules/a2a/agentCard.js');
    expect(isAvailableAsSubagent({ availableAsSubagent: false })).toBe(false);
    expect(isAvailableAsSubagent({ availableAsSubagent: true })).toBe(true);
  });
});
