/**
 * [[EXT-217]] — how an UNATTENDED run (`gth exec`, `ask`, `batch`, `eval`, `workflow`, everything
 * through `runSingleShot`) waits for its background commands.
 *
 * ## The rule (Andrew, 2026-12-06)
 *
 * The run stays open while background commands are running, delivers each end to the agent as a
 * new turn (a harness notice), and ends only when the agent stops with nothing left running.
 * Without this, an agent that starts a build in the background and then stops would end the run,
 * and the run's teardown would kill its own build.
 *
 * A command that never exits cannot hold the run open forever: one started without `timeoutMs` is
 * killed at `builtInTools.run_shell_command.unattendedTimeout` (see `resolveShellRunPlan`), and an
 * explicit `timeoutMs` is honoured as given.
 *
 * ## What the run reports, decided here
 *
 * - **`answer` is every turn's answer, in order, joined by a blank line.** The run is one job the
 *   user asked for; the final turn alone would drop what the agent said when it started the build,
 *   and the first alone would drop the outcome the run waited for.
 * - **The run stats cover every turn.** `processMessages` resets its tally at the top of each turn,
 *   so a run reading only the last turn's stats would report none of the tools its first turn
 *   called — the very calls `gth eval`'s tool checks assert on. This returns the earlier turns'
 *   stats for the caller to fold into the final read.
 *
 * Multi-turn eval conversations (`runConversation`) do NOT use this: they rebuild the history from a
 * replayed array on every turn, so a notice turn has no stable place in it. They declare no mode,
 * which leaves them `unavailable` — nothing detaches and `background: true` is refused.
 *
 * @module
 */
import type { GthAgentRunner } from '#src/core/GthAgentRunner.js';
import type { GthRunStats } from '#src/core/types.js';
import { displayNotice } from '#src/utils/consoleUtils.js';
import { describeBackgroundEnd } from '#src/core/shell/backgroundCommands.js';

/** What {@link drainBackgroundCommands} hands back to the run. */
export interface BackgroundDrainResult {
  /** Every turn's answer, the first one included, joined by a blank line. */
  answer: string;
  /** The run stats of every turn BEFORE the last one, oldest first. */
  earlierTurnStats: GthRunStats[];
}

/** Join two turns' answers, skipping an empty one. */
function joinAnswers(earlier: string, later: string): string {
  if (!earlier) return later;
  if (!later) return earlier;
  return `${earlier}\n\n${later}`;
}

/**
 * Wait for the runner's background commands, running one turn per delivery of harness notices,
 * until the agent's turn has ended with nothing running and nothing queued.
 *
 * Each wait and each delivery is said on stderr (through `displayNotice`), never on stdout, so a
 * caller that parses `gth exec`'s output sees only what the agent said.
 *
 * @param runner An initialised runner whose surface declared the `unattended` mode.
 * @param firstAnswer The answer of the turn that has just ended.
 */
export async function drainBackgroundCommands(
  runner: GthAgentRunner,
  firstAnswer: string
): Promise<BackgroundDrainResult> {
  // Optional-called, as `runSingleShot` reads `getRunStats?.()`: a runner stand-in that predates
  // background commands has none to wait for.
  const registry = runner.getBackgroundCommands?.();
  let answer = firstAnswer;
  const earlierTurnStats: GthRunStats[] = [];
  if (!registry) return { answer, earlierTurnStats };
  for (;;) {
    if (!registry.hasNotices()) {
      const running = registry.running();
      if (running.length === 0) break;
      displayNotice(
        `Waiting for ${running.length} background command${running.length === 1 ? '' : 's'}`,
        running.map((command) => `${command.handle} (${command.toolName}: ${command.command})`)
      );
      await registry.waitForActivity();
      continue;
    }
    const notice = runner.takeHarnessNotice();
    if (!notice) continue;
    displayNotice('Background command ended', notice.ends.map(describeBackgroundEnd));
    earlierTurnStats.push(readRunStats(runner));
    answer = joinAnswers(answer, await runner.processMessages([notice.message]));
  }
  return { answer, earlierTurnStats };
}

/** The runner's live run stats, fail-soft. */
function readRunStats(runner: GthAgentRunner): GthRunStats {
  try {
    return runner.getRunStats?.() ?? { tools: [] };
  } catch {
    return { tools: [] };
  }
}

/**
 * Fold earlier turns' stats into the final turn's: tokens summed (present only when some turn
 * reported usage), tool names deduplicated in first-seen order, per-call records concatenated.
 */
export function mergeRunStats(earlier: readonly GthRunStats[], last: GthRunStats): GthRunStats {
  if (earlier.length === 0) return last;
  const all = [...earlier, last];
  const sum = (pick: (stats: GthRunStats) => number | undefined): number | undefined => {
    const values = all.map(pick).filter((value): value is number => typeof value === 'number');
    return values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0);
  };
  const tools = [...new Set(all.flatMap((stats) => stats.tools))];
  const toolResults = all.flatMap((stats) => stats.toolResults ?? []);
  const toolCalls = all.flatMap((stats) => stats.toolCalls ?? []);
  const merged: GthRunStats = { ...last, tools };
  const tokensInput = sum((stats) => stats.tokensInput);
  const tokensOutput = sum((stats) => stats.tokensOutput);
  if (tokensInput !== undefined) merged.tokensInput = tokensInput;
  if (tokensOutput !== undefined) merged.tokensOutput = tokensOutput;
  if (all.some((stats) => stats.toolResults !== undefined)) merged.toolResults = toolResults;
  if (all.some((stats) => stats.toolCalls !== undefined)) merged.toolCalls = toolCalls;
  return merged;
}
