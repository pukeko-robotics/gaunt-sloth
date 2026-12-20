import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';
import { StatusLevel } from '#src/core/types.js';

/**
 * GS2-123 — a runner that shares its process with an interactive session it does not belong to
 * (the agent `/a2a expose` serves) leaves that session's process-wide state alone: the
 * tool-display config the session's previews read, the crash-report context, and the console,
 * where a gate profile's "Activating profile" line would otherwise land.
 *
 * Each cell has a control: the same init without `sharesProcess` makes the registration, so a cell
 * that went quiet because the call moved or was renamed would go red on its control.
 */

const toolDisplay = vi.hoisted(() => ({ setToolDisplayConfig: vi.fn() }));
vi.mock('#src/core/toolDisplay.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#src/core/toolDisplay.js')>()),
  ...toolDisplay,
}));

const crash = vi.hoisted(() => ({ updateCrashContext: vi.fn() }));
vi.mock('#src/utils/crashHandler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#src/utils/crashHandler.js')>()),
  ...crash,
}));

const rater = vi.hoisted(() => ({ resolveRaterModel: vi.fn() }));
vi.mock('#src/core/shell/raterModel.js', () => rater);

const agent = {
  init: vi.fn(),
  setVerbose: vi.fn(),
  cleanup: vi.fn(),
};

/** Names a gate profile, so `init` loads one. */
const config = {
  llm: {},
  approvals: { mode: 'auto', rater: 'big-rater' },
} as unknown as GthConfig;

async function initRunner(sharesProcess: boolean) {
  const { GthAgentRunner } = await import('#src/core/GthAgentRunner.js');
  const status = vi.fn();
  const runner = new GthAgentRunner(status, undefined, () => agent as never);
  await runner.init('api', config, undefined, sharesProcess ? { sharesProcess: true } : {});
  return { status };
}

describe('GS2-123 — GthAgentRunner init with sharesProcess', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    rater.resolveRaterModel.mockImplementation(
      async (_profile: string, _key: string, options?: { announce?: (line: string) => void }) => {
        options?.announce?.('Activating profile: big-rater');
        return { withStructuredOutput: vi.fn() };
      }
    );
  });

  it('does not register its config for the tool display or the crash report', async () => {
    await initRunner(true);
    expect(toolDisplay.setToolDisplayConfig).not.toHaveBeenCalled();
    expect(crash.updateCrashContext).not.toHaveBeenCalled();
  });

  it('registers both without it (control)', async () => {
    await initRunner(false);
    expect(toolDisplay.setToolDisplayConfig).toHaveBeenCalledWith(config, 'api');
    expect(crash.updateCrashContext).toHaveBeenCalledWith(expect.objectContaining({ config }));
  });

  it('announces a gate profile through its own status callback, not the console', async () => {
    const { status } = await initRunner(true);
    expect(rater.resolveRaterModel).toHaveBeenCalledWith(
      'big-rater',
      'approvals.rater',
      expect.objectContaining({ announce: expect.any(Function) })
    );
    expect(status).toHaveBeenCalledWith(StatusLevel.INFO, 'Activating profile: big-rater');
  });

  it('leaves the announcement to the loader without it (control)', async () => {
    const { status } = await initRunner(false);
    expect(rater.resolveRaterModel).toHaveBeenCalledWith('big-rater', 'approvals.rater');
    expect(status).not.toHaveBeenCalledWith(StatusLevel.INFO, 'Activating profile: big-rater');
  });
});
