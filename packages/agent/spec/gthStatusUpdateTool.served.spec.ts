import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';

/**
 * GS2-123 — `gth_status_update` called by an agent served from inside an interactive session
 * (`/a2a expose`) sends its line to the served agent's status sink, not to the console the person
 * is looking at. Outside the scope it prints as it always has (control).
 */

const consoleUtils = vi.hoisted(() => ({ displayInfo: vi.fn() }));
vi.mock('@gaunt-sloth/core/utils/consoleUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@gaunt-sloth/core/utils/consoleUtils.js')>()),
  ...consoleUtils,
}));

describe('GS2-123 — gth_status_update in a served-output scope', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('goes to the served sink, not the console', async () => {
    const { get } = await import('#src/tools/gthStatusUpdateTool.js');
    const { runInServedOutputScope } = await import('@gaunt-sloth/core/core/servedOutputScope.js');
    const { StatusLevel } = await import('@gaunt-sloth/core/core/types.js');
    const tool = get({} as GthConfig);
    const sink = vi.fn();

    await runInServedOutputScope(sink, () => tool.invoke('working on it'));

    expect(consoleUtils.displayInfo).not.toHaveBeenCalled();
    expect(sink).toHaveBeenCalledWith(StatusLevel.INFO, 'working on it');
  });

  it('prints outside the scope (control)', async () => {
    const { get } = await import('#src/tools/gthStatusUpdateTool.js');
    await get({} as GthConfig).invoke('working on it');
    expect(consoleUtils.displayInfo).toHaveBeenCalledWith('working on it');
  });
});
