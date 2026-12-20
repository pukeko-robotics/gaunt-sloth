/**
 * GS2-124 — the unit suite must never read the developer's real `~/.gsloth/agents`.
 *
 * **Why a guard and not a convention.** Markdown agent discovery runs inside the production
 * resolvers whenever a session is lent, and its default directory is the real home. A spec that
 * builds the default resolvers without the `discoverMarkdownAgents` seam would read whatever agent
 * files the developer has, and the next spec asserting on bound tool names or the runner's warnings
 * would go red only on a machine that has some. That failure is machine-dependent and silent
 * everywhere else, so it is turned into a loud one here: discovery that resolves to the HOME the
 * suite runs under throws, and the violation is also recorded and re-thrown after the test, in
 * case the call site swallowed the first throw.
 *
 * Discovery is wrapped, not replaced, so specs that point it at a temp tree (or fake `homedir`) run
 * the real function. The real home is read from the environment at startup, which no spec's
 * `vi.mock('node:os')` can move.
 *
 * Lives beside `package.json` rather than under `spec/` for the reason the app package's
 * `vitest.setup.ts` gives: the root config collects every file under `spec/` as a test file.
 */
import { resolve } from 'node:path';
import { afterEach, vi } from 'vitest';

const realHome = process.env.HOME ?? process.env.USERPROFILE;
const violations: string[] = [];

vi.mock('#src/config/markdownAgents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/config/markdownAgents.js')>();
  const { getGlobalGslothDir } = await import('#src/utils/globalConfigUtils.js');
  return {
    ...actual,
    discoverMarkdownAgents: (options: Parameters<typeof actual.discoverMarkdownAgents>[0] = {}) => {
      const dir = resolve(options.globalGslothDir ?? getGlobalGslothDir());
      if (realHome && dir === resolve(realHome, '.gsloth')) {
        const message =
          `A spec reached markdown agent discovery in the real home (${dir}). ` +
          'Pass the discoverMarkdownAgents / discoverAgents seam, or fake homedir.';
        violations.push(message);
        throw new Error(message);
      }
      return actual.discoverMarkdownAgents(options);
    },
  };
});

afterEach(() => {
  if (violations.length === 0) return;
  const found = violations.splice(0);
  throw new Error(found[0]);
});
