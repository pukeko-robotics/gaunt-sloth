/**
 * GS2-76 — the `agentCard` and `availableAsSubagent` config keys.
 *
 * Validation runs through the real `validateRawGthConfig` (the read side) and the real loader
 * (`initConfig`), so a refused card is refused where a user meets it, with the message they read.
 * The loader cells fake only the home directory, the cwd and the vertexai provider; config files are
 * real files in a temp tree.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const consoleUtilsMock = {
  display: vi.fn(),
  displayError: vi.fn(),
  displayInfo: vi.fn(),
  displayWarning: vi.fn(),
  displaySuccess: vi.fn(),
  displayDebug: vi.fn(),
  setConsoleLevel: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

let mockCwd = '';
vi.mock('#src/utils/systemUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/systemUtils.js')>();
  return {
    ...actual,
    getCurrentWorkDir: () => mockCwd,
    getProjectDir: () => mockCwd,
    isTTY: () => true,
    isStdoutTTY: () => true,
  };
});

const homeDirMock = { dir: '' };
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => homeDirMock.dir };
});

vi.mock('#src/providers/vertexai.js', () => ({
  processJsonConfig: (llm: Record<string, unknown>) => ({ type: 'vertexai', ...llm }),
  postProcessJsonConfig: undefined,
}));

/** A valid A2A 1.0 card exercising every field the schema models, security fields included. */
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
    pushNotifications: false,
    extensions: [
      { uri: 'https://example.com/ext', description: 'An ext', required: true, params: { a: 1 } },
    ],
    extendedAgentCard: false,
  },
  securitySchemes: {
    key: { apiKeySecurityScheme: { description: 'key', location: 'header', name: 'X-Key' } },
    bearer: { httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' } },
    oauth: {
      oauth2SecurityScheme: {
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
    oidc: { openIdConnectSecurityScheme: { openIdConnectUrl: 'https://example.com/oidc' } },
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
      securityRequirements: [{ schemes: { key: { list: [] } } }],
    },
  ],
  signatures: [{ protected: 'eyJhbGciOiJFUzI1NiJ9', signature: 'c2ln', header: { kid: 'k1' } }],
  iconUrl: 'https://example.com/icon.png',
});

/** The smallest card A2A 1.0 accepts. */
const minimalCard = () => ({
  name: 'Mini',
  description: 'Minimal.',
  supportedInterfaces: [
    { url: 'https://mini.example.com', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
  ],
  version: '1.0.0',
  capabilities: {},
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [{ id: 's', name: 'S', description: 'Does S.', tags: ['s'] }],
});

describe('GS2-76 — agentCard config key', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const validate = async (raw: Record<string, unknown>) => {
    const { validateRawGthConfig } = await import('#src/config/schema.js');
    return validateRawGthConfig(raw);
  };

  it('accepts a full A2A 1.0 card and a minimal one, as known top-level keys', async () => {
    for (const card of [fullCard(), minimalCard()]) {
      const result = await validate({ agentCard: card });
      expect(result.errorMessage).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(result.warnings).toEqual([]);
    }
    const { KNOWN_TOP_LEVEL_KEYS } = await import('#src/config/schema.js');
    expect(KNOWN_TOP_LEVEL_KEYS.has('agentCard')).toBe(true);
    expect(KNOWN_TOP_LEVEL_KEYS.has('availableAsSubagent')).toBe(true);
  });

  it.each([
    ['name', 'agentCard.name'],
    ['description', 'agentCard.description'],
    ['version', 'agentCard.version'],
    ['capabilities', 'agentCard.capabilities'],
    ['supportedInterfaces', 'agentCard.supportedInterfaces'],
    ['defaultInputModes', 'agentCard.defaultInputModes'],
    ['defaultOutputModes', 'agentCard.defaultOutputModes'],
    ['skills', 'agentCard.skills'],
  ])('rejects a card missing the required %s, naming the field', async (field, path) => {
    const card: Record<string, unknown> = minimalCard();
    delete card[field];
    const result = await validate({ agentCard: card });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain(`${path}: `);
    expect(result.errorMessage).toContain('required by the A2A 1.0 agent card');
  });

  it('rejects a skill with empty tags, naming the field', async () => {
    const card = minimalCard();
    card.skills[0].tags = [];
    const result = await validate({ agentCard: card });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('agentCard.skills.0.tags: ');
    expect(result.errorMessage).toContain('at least one entry');
  });

  it('rejects a skill with no tags at all, naming the field', async () => {
    const card = minimalCard();
    delete (card.skills[0] as { tags?: string[] }).tags;
    const result = await validate({ agentCard: card });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('agentCard.skills.0.tags: ');
  });

  it.each([
    ['supportedInterfaces', 'agentCard.supportedInterfaces'],
    ['skills', 'agentCard.skills'],
    ['defaultInputModes', 'agentCard.defaultInputModes'],
  ])('rejects an empty required list %s (spec §5.7)', async (field, path) => {
    const card: Record<string, unknown> = minimalCard();
    card[field] = [];
    const result = await validate({ agentCard: card });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain(`${path}: `);
  });

  it('rejects an empty required string, naming the field', async () => {
    const card = minimalCard();
    card.supportedInterfaces[0].protocolVersion = '';
    const result = await validate({ agentCard: card });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('agentCard.supportedInterfaces.0.protocolVersion: ');
  });

  it('rejects a security scheme that sets none, or two, of its oneof arms', async () => {
    const none = { ...minimalCard(), securitySchemes: { x: {} } };
    const noneResult = await validate({ agentCard: none });
    expect(noneResult.ok).toBe(false);
    expect(noneResult.errorMessage).toContain('agentCard.securitySchemes.x: ');
    expect(noneResult.errorMessage).toContain('it sets none');

    const two = {
      ...minimalCard(),
      securitySchemes: {
        x: {
          mtlsSecurityScheme: {},
          httpAuthSecurityScheme: { scheme: 'Bearer' },
        },
      },
    };
    const twoResult = await validate({ agentCard: two });
    expect(twoResult.ok).toBe(false);
    expect(twoResult.errorMessage).toContain(
      'it sets httpAuthSecurityScheme and mtlsSecurityScheme'
    );
  });

  it('accepts an unrecognised card field (spec §5.7: ignore unrecognised fields)', async () => {
    const result = await validate({ agentCard: { ...minimalCard(), futureField: { a: 1 } } });
    expect(result.ok).toBe(true);
  });

  it('rejects a non-object card', async () => {
    const result = await validate({ agentCard: 'Recipe Agent' });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('agentCard: ');
  });
});

describe('GS2-76 — availableAsSubagent config key', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('accepts true and false and rejects a non-boolean, naming the key', async () => {
    const { validateRawGthConfig } = await import('#src/config/schema.js');
    expect(validateRawGthConfig({ availableAsSubagent: true }).ok).toBe(true);
    expect(validateRawGthConfig({ availableAsSubagent: false }).ok).toBe(true);
    const bad = validateRawGthConfig({ availableAsSubagent: 'no' });
    expect(bad.ok).toBe(false);
    expect(bad.errorMessage).toContain(
      'availableAsSubagent: availableAsSubagent must be true or false.'
    );
  });

  it('is not defaulted into the resolved config (the default lives at the read site)', async () => {
    const { DEFAULT_CONFIG } = await import('#src/config/defaults.js');
    expect('availableAsSubagent' in DEFAULT_CONFIG).toBe(false);
  });
});

describe('GS2-76 — the loader keeps a card whole and refuses an invalid one', () => {
  let projectRoot: string;
  let homeRoot: string;

  beforeEach(() => {
    vi.resetAllMocks();
    projectRoot = mkdtempSync(resolve(tmpdir(), 'gsloth-gs2-76-project-'));
    homeRoot = mkdtempSync(resolve(tmpdir(), 'gsloth-gs2-76-home-'));
    mkdirSync(resolve(projectRoot, '.git'), { recursive: true });
    mkdirSync(resolve(homeRoot, '.gsloth'), { recursive: true });
    mockCwd = projectRoot;
    homeDirMock.dir = homeRoot;
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  });

  const write = (dir: string, content: Record<string, unknown>) =>
    writeFileSync(resolve(dir, '.gsloth.config.json'), JSON.stringify(content));

  it('a project card REPLACES a global card whole; no global field leaks into it', async () => {
    write(resolve(homeRoot, '.gsloth'), {
      llm: { type: 'vertexai', model: 'm' },
      agentCard: fullCard(),
    });
    write(projectRoot, { llm: { type: 'vertexai', model: 'm' }, agentCard: minimalCard() });

    const { initConfig } = await import('#src/config/loader.js');
    const config = await initConfig({});

    // A field-wise merge would carry the global card's provider, securitySchemes, signatures and
    // the rest into the project card.
    expect(config.agentCard).toEqual(minimalCard());
  });

  it('carries availableAsSubagent: false through to the resolved config', async () => {
    write(projectRoot, { llm: { type: 'vertexai', model: 'm' }, availableAsSubagent: false });
    const { initConfig } = await import('#src/config/loader.js');
    const config = await initConfig({});
    expect(config.availableAsSubagent).toBe(false);
  });

  it('refuses a profile config whose card is invalid, naming the field', async () => {
    const card = minimalCard();
    card.skills[0].tags = [];
    write(projectRoot, { llm: { type: 'vertexai', model: 'm' }, agentCard: card });
    const { initConfig } = await import('#src/config/loader.js');
    await expect(initConfig({})).rejects.toThrow(/agentCard\.skills\.0\.tags: /);
  });
});
