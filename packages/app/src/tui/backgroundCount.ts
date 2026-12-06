import type { BackgroundCommandRegistry } from '@gaunt-sloth/core/core/shell/backgroundCommands.js';

/**
 * [[EXT-219]] — report a registry's running count to `listener`: once at once, then on every
 * change the registry signals (a command started or ended, including the kill `/clear` and session
 * end make). Returns the unsubscribe.
 *
 * The count is read off `running()` at each signal, so it is always the registry's own answer and
 * nothing here keeps a second tally that could drift from it. A missing registry, or one without
 * the change signal (a spec's runner stand-in), reports nothing and returns a no-op.
 */
export function subscribeBackgroundCountFor(
  registry:
    | (Pick<BackgroundCommandRegistry, 'running'> &
        Partial<Pick<BackgroundCommandRegistry, 'onChange'>>)
    | undefined,
  listener: (count: number) => void
): () => void {
  if (!registry?.onChange) return () => {};
  const report = () => listener(registry.running().length);
  const off = registry.onChange(report);
  report();
  return off;
}
