/**
 * @module GthDevToolkit
 */
import { BaseToolkit, StructuredToolInterface, tool } from '@langchain/core/tools';
import type { ToolRunnableConfig } from '@langchain/core/tools';
import { z } from 'zod';
import { spawn, spawnSync } from 'child_process';
import path from 'node:path';
// TUI-C31 (a): failure-path warnings/errors travel the tool-output channel (see emitToolOutput
// below) so they reach the managed frame under the Ink TUI instead of raw stdout; the channel's
// default sink still renders them via displayWarning/displayError for every headless surface.
import {
  GthDevToolsConfig,
  getShellDetachAfterMs,
  getShellMaxOutputBytes,
  getShellUnattendedTimeoutMs,
  isShellToolEnabled,
} from '@gaunt-sloth/core/config.js';
import type { GthCommand } from '@gaunt-sloth/core/core/types.js';
import { emitToolOutput } from '@gaunt-sloth/core/core/toolOutputChannel.js';
import { ShellCommandFailedError } from '@gaunt-sloth/core/core/shell/ShellCommandFailedError.js';
import { buildHardlineRefusal, checkHardline } from '@gaunt-sloth/core/core/shell/hardline.js';
import {
  buildShellKillNotice,
  currentBackgroundCommands,
  formatRuntime,
  type BackgroundCommand,
  type BackgroundCommandEnd,
  type BackgroundCommandMode,
  type BackgroundCommandOutcome,
  type BackgroundCommandRegistry,
  type BackgroundStopper,
  type ShellKillCause,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';
import {
  buildCommandEnv,
  describeRemovedOnFailure,
  DEFAULT_COMMAND_ENV_POLICY,
  type CommandEnvPolicy,
} from '#src/tools/shell/env.js';
import { OutputBuffer } from '#src/tools/shell/outputBuffer.js';
import { getShellWorkDir, resolveShellCwd } from '#src/tools/shell/workDir.js';

// EXT-21: `ShellCommandFailedError` lives in core so any agent can recognise a shell failure
// without breaking the agent→core dependency direction (the lean `GthLangChainAgent` lives in core
// and cannot import from agent). Re-exported here so `#src/tools/GthDevToolkit.js` importers
// resolve it too, and every throw below is one and the same core type the softener catches.
export { ShellCommandFailedError } from '@gaunt-sloth/core/core/shell/ShellCommandFailedError.js';

// Grace period (ms) between SIGTERM and the escalation to SIGKILL when a command
// exceeds its timeout. Mirrors opencode's `forceKillAfter` (3s).
const KILL_GRACE_MS = 3_000;

/**
 * Kill the child AND its descendants on timeout.
 *
 * POSIX: the child is spawned `detached`, so it leads its own process group;
 * signalling the NEGATIVE pid (`-pid`) delivers to the whole group — otherwise a
 * shell's children (e.g. a spawned server) would be orphaned and keep running.
 *
 * Windows (EXT-15): there are no POSIX process groups — `process.kill(-pid)`
 * throws `EINVAL`, and `child.kill()` only terminates the `cmd.exe` wrapper while
 * grandchildren keep the piped stdio handles open, so `'close'` never fires and
 * the tool Promise hangs forever (silently cancelling Windows CI). Use `taskkill
 * /T` to kill the whole tree by pid; `/F` (force) mirrors POSIX SIGKILL, while a
 * graceful taskkill mirrors SIGTERM. Swallows the races where it has already exited.
 *
 * Exported for unit testing the platform branch without a Windows host.
 */
export function killProcessGroup(
  child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean },
  signal: NodeJS.Signals
): void {
  if (typeof child.pid !== 'number') return;

  if (process.platform === 'win32') {
    // No process groups on Windows; taskkill /T walks the whole tree by pid.
    const args = ['/PID', String(child.pid), '/T'];
    if (signal === 'SIGKILL') args.push('/F');
    // IMPORTANT: spawnSync does NOT throw when it fails to spawn (e.g. ENOENT if taskkill is
    // missing from PATH) — unlike execSync, it returns an object with an `error` property. So a
    // try/catch would never reach the fallback. Inspect `res.error` explicitly and fall back to
    // the direct child kill (best effort). A non-zero exit (process already gone) is NOT a spawn
    // failure, so it correctly does not trigger the fallback. (`res?.` tolerates test mocks.)
    const res = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
    if (res?.error) {
      try {
        child.kill(signal);
      } catch {
        // Already exited — nothing to do.
      }
    }
    return;
  }

  try {
    // Negative pid → signal the entire process group.
    process.kill(-child.pid, signal);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    // ESRCH: already gone. EPERM: group-kill not permitted — fall through to the
    // direct child kill below. Anything else: also fall back rather than throw.
    if (code === 'ESRCH') return;
  }
  // Fallback: kill just the child (best effort).
  try {
    child.kill(signal);
  } catch {
    // Already exited — nothing to do.
  }
}

/**
 * [[EXT-217]] — how ONE call will run, decided before anything is spawned.
 *
 * A discriminated union so the refused arm cannot be run by accident: it carries no timers to arm.
 */
export type ShellRunPlan =
  | {
      kind: 'run';
      /** Start detached: the call returns a handle at once (`background: true`). */
      startDetached: boolean;
      /**
       * When a foreground command moves to the background, in ms from spawn; `undefined` means it
       * never detaches (it finishes or is killed in the foreground, exactly the pre-EXT-217 shape).
       */
      detachAfterMs: number | undefined;
      /** When the command is killed, in ms from spawn, and why; `undefined` means never on time. */
      kill: ShellKillCause | undefined;
    }
  | {
      kind: 'refused';
      /** The model-facing refusal returned INSTEAD of running anything. */
      message: string;
    };

/**
 * [[EXT-217]] — resolve a call's plan from its arguments, the config and the surface's mode.
 *
 * **The agent controls the process, the user controls how long a call holds the session** (Andrew's
 * ruling). So `timeoutMs` only ever kills, the detach time only ever detaches, and the two never
 * stand in for each other except on a surface that cannot run background commands:
 *
 * | Call                                    | interactive / unattended                         |
 * |-----------------------------------------|--------------------------------------------------|
 * | neither argument                        | detach at `detachAfter`; unattended: killed at `unattendedTimeout` |
 * | `timeoutMs` ≤ `detachAfter`             | never detaches; killed at `timeoutMs` in the foreground |
 * | `timeoutMs` > `detachAfter`             | detach at `detachAfter`, killed at `timeoutMs`   |
 * | `background: true`                      | detached at once; unattended: killed at `unattendedTimeout` |
 * | `background: true` + `timeoutMs`        | detached at once, killed at `timeoutMs`          |
 *
 * **There is no ceiling on `timeoutMs`.** EXT-125's ceiling existed to stop one call holding the
 * session; no call can hold it past the detach time now, so it had nothing left to protect.
 *
 * **The unattended default applies to a command that DETACHED as well as to one started with
 * `background: true`.** Both are "a command started without `timeoutMs`" still running with the run
 * waiting on it, and a dev server started in the foreground would otherwise hold an unattended run
 * open forever. Measured from spawn, like `timeoutMs`, so the two kill times mean the same thing.
 *
 * **`unavailable` — a surface that cannot tell the agent a detached command ended (ACP, the AG-UI
 * server, review/pr, a toolkit built outside any runner).** Nothing detaches there, because a
 * detached command would end with nobody able to hear it. So:
 *
 * - `background: true` is REFUSED before anything spawns, with a message saying why;
 * - a `timeoutMs` above the detach time is REFUSED too. Clamping it would kill the command at a time
 *   the agent did not ask for, and honouring it would let one call hold the session past the detach
 *   time, which is the one bound this node promises on every surface. Refusing costs no process and
 *   leaves the agent one legible move, the EXT-125 shape;
 * - otherwise the detach time is the kill time, which is exactly the pre-EXT-217 behaviour.
 *
 * Rejected: deriving the mode from the command name (`exec` → unattended). The mode belongs to the
 * driver, not the verb — ACP runs in `code` mode and cannot deliver a notice — so the surface
 * declares it.
 */
export function resolveShellRunPlan(input: {
  requestedTimeoutMs: number | undefined;
  background: boolean;
  detachAfterMs: number;
  unattendedTimeoutMs: number;
  mode: BackgroundCommandMode;
}): ShellRunPlan {
  const { background, detachAfterMs, unattendedTimeoutMs, mode } = input;
  // Validated here as well as in the schema: a tool argument is model-authored data on the most
  // safety-sensitive path in the repo, and a second check costs one comparison.
  const requested =
    typeof input.requestedTimeoutMs === 'number' &&
    Number.isFinite(input.requestedTimeoutMs) &&
    input.requestedTimeoutMs > 0
      ? input.requestedTimeoutMs
      : undefined;

  if (mode === 'unavailable') {
    if (background) {
      return {
        kind: 'refused',
        message:
          'Refused before running anything: this session cannot run commands in the background, ' +
          'because it has no way to tell you when one ends. No command was executed. Call it ' +
          `again without background; a command here may run for up to ${detachAfterMs}ms.`,
      };
    }
    if (requested !== undefined && requested > detachAfterMs) {
      return {
        kind: 'refused',
        message:
          `Refused before running anything: this call asked for a ${requested}ms timeoutMs, and ` +
          `this session cannot run commands in the background, so no command here may run longer ` +
          `than ${detachAfterMs}ms (builtInTools.run_shell_command.detachAfter). No command was ` +
          `executed. Call it again with timeoutMs at or below ${detachAfterMs}, or split the work ` +
          'into steps that each fit.',
      };
    }
    return {
      kind: 'run',
      startDetached: false,
      detachAfterMs: undefined,
      kill:
        requested !== undefined
          ? { kind: 'timeoutMs', limitMs: requested }
          : { kind: 'detach-limit', limitMs: detachAfterMs },
    };
  }

  const kill: ShellKillCause | undefined =
    requested !== undefined
      ? { kind: 'timeoutMs', limitMs: requested }
      : mode === 'unattended'
        ? { kind: 'unattended-default', limitMs: unattendedTimeoutMs }
        : undefined;

  if (background) {
    return { kind: 'run', startDetached: true, detachAfterMs: undefined, kill };
  }
  if (kill !== undefined && kill.limitMs <= detachAfterMs) {
    // Ends one way or the other before the detach time: never detaches, exactly today's shape.
    return { kind: 'run', startDetached: false, detachAfterMs: undefined, kill };
  }
  return { kind: 'run', startDetached: false, detachAfterMs, kill };
}

/** The model-facing body every result shares: the command echo and its fenced output. */
function commandBody(command: string, capturedText: string): string {
  return (
    `Executing '${command}'...\n\n` + `<COMMAND_OUTPUT>\n` + capturedText + `</COMMAND_OUTPUT>\n`
  );
}

/** The sentence in a detach or start answer saying what will end the command on time, if anything. */
function killPlanSentence(kill: ShellKillCause | undefined): string {
  if (kill === undefined) {
    return 'Nothing will kill it on time: it runs until it exits, you stop it, or the session ends.';
  }
  if (kill.kind === 'unattended-default') {
    return (
      `This unattended run will kill it ${kill.limitMs}ms after it started unless it ends first ` +
      '(the default lifetime for a command started without timeoutMs).'
    );
  }
  return `Its timeoutMs will kill it ${kill.limitMs}ms after it started if it is still running.`;
}

/** The follow-up moves a detach or start answer offers, naming the handle. */
function followUpSentence(handle: string): string {
  return (
    'You will get a harness notice when it ends, so there is no need to wait or poll. To see its ' +
    `output so far call read_background_output with handle "${handle}"; to end it call ` +
    `stop_background_command with handle "${handle}".`
  );
}

/** Time to wait for a stopped command's process to close before answering the stop anyway. */
const STOP_CLOSE_WAIT_MS = 5_000;

// Helper function to create a tool with dev type. The fn's second parameter is LangChain's
// ToolRunnableConfig — when the framework invokes the tool with a ToolCall, `config.toolCall.id`
// identifies the call, which TUI-C17 threads into the live-output channel for attribution.
function createGthTool<T extends z.ZodSchema>(
  fn: (args: z.infer<T>, config?: ToolRunnableConfig) => Promise<string>,
  config: {
    name: string;
    description: string;
    schema: T;
  },
  gthDevType: 'execute'
): StructuredToolInterface {
  const toolInstance = tool(fn, config);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (toolInstance as any).gthDevType = gthDevType;
  return toolInstance;
}

/**
 * [[EXT-125]], reshaped by [[EXT-217]] — the per-call `timeoutMs` argument, shared by EVERY command
 * tool in this toolkit. It only ever kills the process, and it has no ceiling.
 *
 * `.int().min(1)` and NOT `.positive()`: zod-4 serialises `.positive()` as JSON-Schema
 * `exclusiveMinimum`, which Google Gemini's function-declaration subset rejects outright — see the
 * GS2-56 guard in `packages/agent/spec/builtInToolsGeminiSchema.spec.ts`.
 *
 * Milliseconds are in the argument's NAME because the repo has both conventions — the shell entry's
 * keys are ms while a custom tool's `timeout` is seconds — and a model guessing wrong by a factor of
 * a thousand is a silently absurd budget in either direction.
 *
 * **The detach time is deliberately absent from every argument** (Andrew: "the waitMs should be
 * controlled by config and should not be handed to the agent to avoid confusion with timeout"). The
 * description says a long command moves to the background, without the number.
 */
const timeoutMsArg = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe(
    'Optional. Kill the command (and its whole process tree) if it is still running this many ' +
      'milliseconds after it starts. It does nothing else. Omit it to let the command run until it ' +
      'exits or you stop it; a command that runs long moves to the background and you get your ' +
      'turn back either way.'
  );

/**
 * [[EXT-217]] — start the command detached. The call returns a handle at once.
 *
 * Part of the call's arguments, so it travels with the call through the approvals gate. The
 * approval given before the command starts covers its whole run, in the foreground and the
 * background alike (Andrew: "The initial approval should be enough").
 */
const backgroundArg = z
  .boolean()
  .optional()
  .describe(
    'Optional. Start the command in the background: the call returns a handle at once and you ' +
      'get a harness notice when it ends. Use it for a long build or test run you want to keep ' +
      'working beside, or for a process that does not exit on its own, such as a dev server.'
  );

/**
 * Schema definitions for built-in tools.
 *
 * **[[EXT-199]] deliberate decision: the fixed `run_*` tools do NOT take `cwd`.**
 * Three reasons:
 *  1. **Configured at project root:** Fixed tools (`run_tests`, `run_build`, `run_lint`) run
 *     commands statically authored in `.gsloth.config.*` specifically meant for the project root.
 *  2. **Zero-friction vs unprompted escape:** Fixed commands execute without an approval gate.
 *     Accepting `cwd` on fixed tools would allow directory traversal outside the project on an
 *     unprompted path, or require introducing approval prompts to historically unprompted tools.
 *  3. **`run_shell_command` already covers subdirectory execution:** If the agent needs to run
 *     tests or linting in a specific workspace directory, `run_shell_command` with `cwd` provides
 *     the exact mechanism with full approval gating and safety verification.
 *
 * **[[EXT-125]] decided, and [[EXT-217]] kept: the fixed `run_*` tools take the same per-call
 * arguments as `run_shell_command` — `timeoutMs`, and now `background`.** The model cannot choose
 * what runs there (the command is the user's own string), so an argument that moves when it runs or
 * when it is killed grants strictly less than it does on `run_shell_command`, and every tool goes
 * through the same seam in {@link GthDevToolkit.executeCommand}. `run_tests` in the background is
 * likely the most used case of all. Rejected, and recorded so it is not silently re-adopted:
 * leaving the fixed tools without arguments, on the ground that zero model-authored input is a
 * smaller surface; the dangerous surface is the command string, which is user-authored here.
 *
 * `run_single_test` gains numbers and booleans, never a second string: `testPath` goes through
 * {@link GthDevToolkit.validateParameterValue} because it is interpolated into a shell command, and
 * a value that is never interpolated must never be routed through a string sanitizer.
 */
const RunTestsArgsSchema = z.object({ timeoutMs: timeoutMsArg, background: backgroundArg });
const RunLintArgsSchema = z.object({ timeoutMs: timeoutMsArg, background: backgroundArg });
const RunBuildArgsSchema = z.object({ timeoutMs: timeoutMsArg, background: backgroundArg });
const RunSingleTestArgsSchema = z.object({
  testPath: z.string().describe('Relative path to the test file to run'),
  timeoutMs: timeoutMsArg,
  background: backgroundArg,
});
const RunShellCommandArgsSchema = z.object({
  command: z.string().describe('The shell command to run'),
  timeoutMs: timeoutMsArg,
  background: backgroundArg,
  /**
   * [[EXT-29]] (spec §5.1, §7) — **the move §7 already promises the model and it could not make.**
   * The rejection message names *"call the same command with a justification"* among the moves
   * available after a refusal; without an argument to carry one, the only way to act on that was
   * to re-send the identical call, which is what makes an agent repeat itself and burn §5.3's cap
   * without producing information.
   *
   * It reaches the rater as fenced, untrusted data, weighed asymmetrically (§5.1): a
   * justification may only ever make an outcome LESS severe, and a stated intent that does not
   * match what the command does is grounds for rejection rather than for a discount. Never sent
   * for its own sake — an unprompted one is noise the rater still has to read.
   */
  justification: z
    .string()
    .optional()
    .describe(
      'Optional. Why this command is the right one, in a sentence or two — supply it when ' +
        'RE-CALLING a command that was rejected, so the reviewer can weigh what you are trying ' +
        'to do. Address the objection you were given rather than restating the request; a ' +
        'justification that does not match what the command actually does is rejected outright.'
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      'Optional. Working directory to run the command in. Relative paths resolve against the ' +
        'session work directory. If omitted, runs in the session work directory.'
    ),
});

/** [[EXT-217]] — the handle argument of the two follow-up tools. */
const BackgroundHandleArgsSchema = z.object({
  handle: z
    .string()
    .describe('The handle the command was given when it moved to the background, e.g. "bg-1".'),
});

const TEST_PATH_PLACEHOLDER = '${testPath}';

export default class GthDevToolkit extends BaseToolkit {
  tools: StructuredToolInterface[];
  private commands: GthDevToolsConfig;
  /**
   * The active command, threaded through so the EXT-12 absent-config default for the shell
   * tool (ON in `code`, OFF elsewhere) is resolved consistently with the approval-interrupt
   * wiring. Omitted → historical OFF-by-default behaviour.
   */
  private readonly command: GthCommand | undefined;
  /**
   * EXT-126 — the resolved `commandEnv` setting: whether credentials are scrubbed from a spawned
   * command's environment, and which names pass. Omitted → nothing scrubbed (the default).
   */
  private readonly commandEnv: CommandEnvPolicy;
  /**
   * [[EXT-217]] — the session's background-command registry, captured at construction from the
   * runner's ambient seam ({@link currentBackgroundCommands}); the toolkit is built during
   * `runner.init`, inside that seam. `undefined` outside any runner, which runs as the
   * `unavailable` mode: nothing detaches and `background: true` is refused.
   */
  private readonly backgroundCommands: BackgroundCommandRegistry | undefined;

  constructor(
    commands: GthDevToolsConfig = {},
    command?: GthCommand | undefined,
    commandEnv: CommandEnvPolicy = DEFAULT_COMMAND_ENV_POLICY,
    backgroundCommands: BackgroundCommandRegistry | undefined = currentBackgroundCommands()
  ) {
    super();
    this.backgroundCommands = backgroundCommands;
    this.commands = commands;
    this.command = command;
    this.commandEnv = commandEnv;
    this.tools = this.createTools();
  }

  /**
   * Get tools filtered by operation type
   */
  getFilteredTools(allowedOperations: 'execute'[]): StructuredToolInterface[] {
    return this.tools.filter((tool) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const toolType = (tool as any).gthDevType;
      return allowedOperations.includes(toolType);
    });
  }

  /**
   * Validate parameter value to prevent security issues
   */
  validateParameterValue(paramValue: string, paramName: string): string {
    // Check for absolute paths
    if (path.isAbsolute(paramValue)) {
      throw new Error(`Absolute paths are not allowed for parameter '${paramName}'`);
    }

    // Check for directory traversal attempts
    if (paramValue.includes('..') || paramValue.includes('\\..\\') || paramValue.includes('/../')) {
      throw new Error(`Directory traversal attempts are not allowed in parameter '${paramName}'`);
    }

    // Check for pipe attempts and other shell injection
    if (
      paramValue.includes('|') ||
      paramValue.includes('&') ||
      paramValue.includes(';') ||
      paramValue.includes('`') ||
      paramValue.includes('$') ||
      paramValue.includes('$(') ||
      paramValue.includes('\n') ||
      paramValue.includes('\r')
    ) {
      throw new Error(`Shell injection attempts are not allowed in parameter '${paramName}'`);
    }

    // Check for null bytes
    if (paramValue.includes('\0')) {
      throw new Error(`Null bytes are not allowed in parameter '${paramName}'`);
    }

    // Normalize the path to remove any redundant separators
    const normalizedValue = path.normalize(paramValue);

    // Double-check after normalization
    if (normalizedValue.includes('..')) {
      throw new Error(`Directory traversal attempts are not allowed in parameter '${paramName}'`);
    }

    return normalizedValue;
  }

  /**
   * Build the command for running a single test file
   */
  private buildSingleTestCommand(testPath: string): string {
    if (this.commands.run_single_test) {
      if (this.commands.run_single_test.includes(TEST_PATH_PLACEHOLDER)) {
        // Interpolate if placeholder is available
        return this.commands.run_single_test.replace(TEST_PATH_PLACEHOLDER, testPath);
      } else {
        // Concatenate if no placeholder
        return `${this.commands.run_single_test} ${testPath}`;
      }
    } else {
      throw new Error('No test command configured');
    }
  }

  /**
   * Execute a shell command with the EXT-9 Tier-1 hardening applied:
   *  1. stdin closed + process-group kill (no hang on interactive commands; a kill takes the whole
   *     tree),
   *  2. output capped with a head/tail window + temp-file spillover,
   *  3. the child env built by `buildCommandEnv`: credentials scrubbed only when the
   *     `commandEnv.scrubCredentials` setting is on (EXT-126), the synthesised `NODE_ENV` always
   *     dropped,
   *  4. an unbypassable hardline blocklist (refuses catastrophic commands BEFORE
   *     spawn — fires even when confirmation is bypassed by approvals.mode: bypass).
   *
   * **[[EXT-217]] — when the call ends, and when the command does.** {@link resolveShellRunPlan}
   * decides both before the spawn. A command that finishes before the detach time resolves exactly
   * as it always has (the bodies below are byte-identical to the pre-EXT-217 ones). One still
   * running at the detach time — or started with `background: true` — is handed to the session's
   * {@link BackgroundCommandRegistry}: the call RESOLVES with a handle and the output so far, the
   * process keeps running, and its end is reported later, exactly once, by a harness notice (or by
   * the stop tool's result when the agent stopped it).
   *
   * After the detach the command's output goes ONLY to its handle's buffer, never to the live
   * tool-output channel: the call it belonged to has ended, and the channel's headless default sink
   * writes raw to stdout, where a backgrounded dev server would corrupt what `gth exec` prints.
   *
   * Resolves with a model-facing string on a CLEAN exit (`code === 0`) or a detach. EXT-20: a
   * non-zero exit and a kill in the foreground instead REJECT with a {@link ShellCommandFailedError}
   * that carries the FULL model-facing body — the agent's `GthLeanShellExitSoftening` middleware
   * converts that throw into an error `ToolMessage` (status:'error' → ✗) while preserving the
   * output. GS2-36: spawn-level failures (`child.on('error')`) ALSO reject with a
   * {@link ShellCommandFailedError} (exitCode null) so the same softener makes them recoverable.
   */
  private async executeCommand(
    command: string,
    toolName: string,
    toolCallId?: string,
    requestedTimeoutMs?: number,
    requestedCwd?: string,
    background = false
  ): Promise<string> {
    // TUI-C17: the "Executing" notice + live child output go through the tool-output channel.
    // With no subscriber (every non-TUI surface) the channel's default sink reproduces the
    // historical behaviour exactly (displayInfo notice, raw stdout chunks); under the Ink TUI
    // the session subscribes and folds them into the managed frame instead.
    emitToolOutput({
      toolCallId,
      toolName,
      kind: 'notice',
      text: `🔧 Executing ${toolName}: ${command}`,
    });

    // (4) Hardline blocklist — checked here so it fires regardless of the approval mode,
    // allow-lists, or any confirmation path. Refuse WITHOUT executing. The approvals gate consults
    // the SAME floor before it rates or prompts ([[EXT-29]] §4.2), so a matching command normally
    // never reaches this line; this call is the guarantee that holds when nothing gated it at all.
    const hardline = checkHardline(command);
    if (hardline) {
      const refusal = buildHardlineRefusal(command, hardline);
      // TUI-C31 (a): route through the tool-output channel so the refusal lands in the managed
      // frame under the TUI (headless still gets displayWarning via the default sink, verbatim).
      emitToolOutput({ toolCallId, toolName, kind: 'warning', text: `\n⛔ ${refusal}` });
      return refusal;
    }

    // [[EXT-217]] — the call's plan, resolved HERE, beside the hardline refusal and before the
    // spawn, so a refused call costs no process; and resolved from config and the surface's
    // declared mode, so nothing the model sent can lengthen how long a call holds the session.
    const registry = this.backgroundCommands;
    const plan = resolveShellRunPlan({
      requestedTimeoutMs,
      background,
      detachAfterMs: getShellDetachAfterMs(this.commands),
      unattendedTimeoutMs: getShellUnattendedTimeoutMs(this.commands),
      mode: registry?.mode ?? 'unavailable',
    });
    if (plan.kind === 'refused') {
      // Returned, not thrown, and for the same reason the hardline refusal above is: nothing ran,
      // so there is no command outcome to report. A ShellCommandFailedError here would file a fact
      // about this tool's gate under a type whose name asserts the COMMAND failed.
      emitToolOutput({ toolCallId, toolName, kind: 'warning', text: `\n⏱ ${plan.message}` });
      return plan.message;
    }
    const maxOutputBytes = getShellMaxOutputBytes(this.commands);

    // [[EXT-199]] — validate and resolve cwd if provided.
    // Validated in the tool schema and again here in the resolver before spawn.
    let spawnCwd: string;
    if (requestedCwd !== undefined) {
      const resolved = resolveShellCwd(requestedCwd);
      if (resolved.kind === 'refused') {
        // Refusal: nonexistent or non-directory cwd runs nothing.
        emitToolOutput({ toolCallId, toolName, kind: 'warning', text: `\n📁 ${resolved.message}` });
        return resolved.message;
      }
      spawnCwd = resolved.cwd;
    } else {
      spawnCwd = getShellWorkDir();
    }

    // (3) EXT-126: the child env per the `commandEnv` setting (credentials kept by default).
    const childEnv = buildCommandEnv(this.commandEnv);

    return new Promise((resolve, reject) => {
      const child = spawn(command, {
        shell: true,
        // EXT-22 (S4) / EXT-23: spawn in the SAME directory the filesystem tools are rooted at, so
        // the shell tool and the fs tools operate on one path namespace instead of diverging.
        // Resolved through the shared seam (see tools/shell/workDir.ts) and evaluated at call time.
        // [[EXT-199]] honours per-call cwd, falling back to getShellWorkDir() when omitted.
        cwd: spawnCwd,
        // (1) Never let the child block on stdin (e.g. git commit opening $EDITOR).
        stdio: ['ignore', 'pipe', 'pipe'],
        // (1) POSIX: own process group so we can kill the whole tree on timeout
        // (see killProcessGroup). No-op/harmful on Windows, which uses taskkill /T.
        detached: process.platform !== 'win32',
        // (3) Child env: credentials removed only when `commandEnv.scrubCredentials` is on.
        env: childEnv.env,
      });
      const startedAt = Date.now();

      /**
       * `foreground` until the call resolves or rejects; `background` once the command detached;
       * `done` once the process has closed (or failed to start).
       */
      let phase: 'foreground' | 'background' | 'done' = 'foreground';
      // (2) Bounded capture for the call's own result; live streaming is uncapped.
      const foreground = new OutputBuffer(maxOutputBytes);
      // [[EXT-217]] — after the detach: what the agent has not yet read, bounded the same way.
      let unread = new OutputBuffer(maxOutputBytes);
      // [[EXT-220]] — the user's view: all of it, never consumed; see `peekOutput`.
      const everything = new OutputBuffer(maxOutputBytes);
      let killedBy: ShellKillCause | undefined;
      /** Who ended a background command on purpose: the agent's stop, or the session's end. */
      let endedBy: BackgroundStopper | 'session' | undefined;
      let handle = '';
      let killTimer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;
      let detachTimer: NodeJS.Timeout | undefined;
      let onStopped: ((end: BackgroundCommandEnd) => void) | undefined;
      let markClosed: () => void = () => {};
      const closed = new Promise<void>((resolveClosed) => {
        markClosed = resolveClosed;
      });

      const clearTimers = (): void => {
        if (killTimer) clearTimeout(killTimer);
        if (graceTimer) clearTimeout(graceTimer);
        if (detachTimer) clearTimeout(detachTimer);
      };

      // The kill, armed from spawn whether the command ends up in the foreground or the background:
      // `timeoutMs` (and the two defaults standing in for it) is measured from when the command
      // started, never from when it detached.
      if (plan.kill) {
        const cause = plan.kill;
        killTimer = setTimeout(() => {
          killedBy = cause;
          killProcessGroup(child, 'SIGTERM');
          // Escalate to SIGKILL after a short grace if it didn't die.
          graceTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS);
          // graceTimer must not keep the event loop alive on its own.
          graceTimer.unref?.();
        }, cause.limitMs);
        killTimer.unref?.();
      }

      /** Render a background command's end with the wording a foreground result uses. */
      const renderEnd = (outcome: BackgroundCommandOutcome): string => {
        if (outcome.kind === 'failed') return outcome.message;
        const body = commandBody(command, unread.finalize().text);
        switch (outcome.kind) {
          case 'exited': {
            if (outcome.exitCode === 0)
              return body + `\n\nCommand '${command}' completed successfully`;
            const scrubNote = describeRemovedOnFailure(childEnv.removed);
            return (
              body +
              `\n\nCommand '${command}' exited with code ${outcome.exitCode}` +
              (scrubNote ? `\n${scrubNote}` : '')
            );
          }
          case 'killed':
            return body + '\n\n' + buildShellKillNotice(command, outcome.cause);
          case 'stopped':
            // [[EXT-220]] — a user's stop says so: the agent never asked for it, and reading
            // "your call" it would believe it had.
            return outcome.by === 'user'
              ? body +
                  `\n\nCommand '${command}' was stopped by the user from the /background ` +
                  'command, not by you. It did not finish and has no exit code.'
              : body +
                  `\n\nCommand '${command}' was stopped by your stop_background_command call. ` +
                  'It did not finish and has no exit code.';
        }
      };

      /** Record a background command's end, once. See `BackgroundCommandRegistry.recordEnd`. */
      const finishBackground = (outcome: BackgroundCommandOutcome): void => {
        phase = 'done';
        clearTimers();
        const end: BackgroundCommandEnd = {
          handle,
          command,
          toolName,
          outcome,
          runtimeMs: Date.now() - startedAt,
          body: renderEnd(outcome),
        };
        // Exactly one report per end: a harness notice unless the agent stopped it (its stop call
        // reports it) or the session ended (nobody is left to tell). [[EXT-220]] — a user's stop
        // has no tool call to carry it, so it is a notice like an exit nobody asked for.
        registry?.recordEnd(end, endedBy === undefined || endedBy === 'user');
        onStopped?.(end);
        markClosed();
      };

      const control: BackgroundCommand = {
        get handle() {
          return handle;
        },
        command,
        toolName,
        startedAt,
        isRunning: () => phase === 'background',
        readOutput: () => {
          const captured = unread.finalize();
          unread = new OutputBuffer(maxOutputBytes);
          return { running: phase === 'background', body: commandBody(command, captured.text) };
        },
        // The capped text alone: the COMMAND_OUTPUT fence is framing for the model, not the user.
        peekOutput: () => everything.finalize().text,
        stop: (by: BackgroundStopper = 'agent') => {
          if (phase !== 'background') return Promise.resolve(null);
          endedBy = by;
          return new Promise<BackgroundCommandEnd | null>((resolveStop) => {
            const wait = setTimeout(() => resolveStop(null), STOP_CLOSE_WAIT_MS);
            wait.unref?.();
            onStopped = (end) => {
              clearTimeout(wait);
              resolveStop(end);
            };
            // SIGKILL at once, no SIGTERM grace: someone asked for it to end, and nobody reads
            // what a graceful shutdown would print (the precedent is 99c14185's stopped eval run).
            killProcessGroup(child, 'SIGKILL');
          });
        },
        killNow: () => {
          if (phase !== 'background') return;
          endedBy = endedBy ?? 'session';
          killProcessGroup(child, 'SIGKILL');
        },
        closed: () => closed,
      };

      /**
       * [[EXT-217]] — hand the command to the background and give the agent its turn back.
       *
       * The answer is a SUCCESS result, not an error: nothing failed, the command is running, and
       * an error status would invite the one wrong move (re-running it). It says the command has
       * not finished and has no exit code yet, so it cannot be read as a clean exit either.
       */
      const detach = (): void => {
        if (phase !== 'foreground' || !registry) return;
        phase = 'background';
        handle = registry.nextHandle();
        const captured = foreground.finalize();
        // [[EXT-220]] — the user's view starts with what the command wrote before it detached.
        // Seeded here rather than fed from spawn so a command that never detaches holds one copy
        // of its output, not two.
        everything.append(foreground.getFull());
        registry.adopt(control);
        emitToolOutput({
          toolCallId,
          toolName,
          kind: 'notice',
          text: `↪ ${toolName} continues in the background as ${handle}`,
        });
        if (plan.startDetached) {
          resolve(
            `Started '${command}' in the background as ${handle}. ` +
              `${killPlanSentence(plan.kill)} ${followUpSentence(handle)}`
          );
          return;
        }
        resolve(
          commandBody(command, captured.text) +
            `\n\nCommand '${command}' is still running after ${plan.detachAfterMs}ms, so it has ` +
            `moved to the background as ${handle} and you have your turn back. It has not ` +
            `finished and has no exit code yet. ${killPlanSentence(plan.kill)} ` +
            followUpSentence(handle)
        );
      };

      const onData = (data: unknown): void => {
        const chunk = String(data);
        if (phase === 'foreground') {
          emitToolOutput({ toolCallId, toolName, kind: 'output', text: chunk });
          foreground.append(chunk);
        } else if (phase === 'background') {
          unread.append(chunk);
          everything.append(chunk);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);

      child.on('close', (code) => {
        if (phase === 'done') return;
        if (phase === 'background') {
          finishBackground(
            endedBy === 'agent' || endedBy === 'user'
              ? { kind: 'stopped', by: endedBy }
              : killedBy
                ? { kind: 'killed', cause: killedBy }
                : { kind: 'exited', exitCode: code }
          );
          return;
        }
        phase = 'done';
        clearTimers();
        markClosed();

        const captured = foreground.finalize();
        const body = commandBody(command, captured.text);

        if (killedBy) {
          // EXT-20: a kill is a failure — reject so the softening middleware flips the tool result
          // to status:'error' (✗). The FULL body is preserved on the error.
          reject(
            new ShellCommandFailedError({
              // [[EXT-125]] / [[EXT-217]] — the tail names what killed it and the move that
              // changes the next attempt, and shares NO sentence with the exit-code tail below: a
              // model that cannot tell a kill from a failure can only re-run the same command.
              output: body + '\n\n' + buildShellKillNotice(command, killedBy),
              exitCode: null,
              command,
              toolName,
            })
          );
          return;
        }

        if (code === 0) {
          resolve(body + `\n\nCommand '${command}' completed successfully`);
        } else {
          // EXT-20: a non-zero exit is a failure — reject (was resolve) so the softening
          // middleware surfaces the ✗ (isError) signal while preserving the full output body.
          // EXT-126: with scrubbing on, one extra line names what was removed (names only), so a
          // command that failed for want of a key says so instead of only the child's own error.
          const scrubNote = describeRemovedOnFailure(childEnv.removed);
          reject(
            new ShellCommandFailedError({
              output:
                body +
                `\n\nCommand '${command}' exited with code ${code}` +
                (scrubNote ? `\n${scrubNote}` : ''),
              exitCode: code,
              command,
              toolName,
            })
          );
        }
      });

      child.on('error', (error) => {
        if (phase === 'done') return;
        // The message is phrased as an action-oriented recovery hint (EXT-34 hermes style).
        const errorMsg =
          `Failed to start command '${command}': ${error.message}. ` +
          'Check that the command/executable exists and the working directory is valid, then retry.';
        if (phase === 'background') {
          finishBackground({ kind: 'failed', message: errorMsg });
          return;
        }
        phase = 'done';
        clearTimers();
        markClosed();
        // GS2-36: a spawn-level failure used to reject a plain Error, which the softener
        // (GthLeanShellExitSoftening) does not recognise — so it propagated to GthAgentRunner as a
        // fatal `Stream processing failed` and crashed the run. Reject a ShellCommandFailedError
        // (exitCode null, like a timeout-kill) so the softener converts it into a recoverable
        // status:'error' ToolMessage and the model can route around it.
        // TUI-C31 (a): route through the tool-output channel so the spawn-error advisory lands in
        // the managed frame under the TUI (headless still gets displayError via the default sink).
        emitToolOutput({ toolCallId, toolName, kind: 'error', text: errorMsg });
        reject(
          new ShellCommandFailedError({
            output: errorMsg,
            exitCode: null,
            command,
            toolName,
          })
        );
      });

      if (plan.startDetached) {
        detach();
      } else if (plan.detachAfterMs !== undefined) {
        detachTimer = setTimeout(detach, plan.detachAfterMs);
        detachTimer.unref?.();
      }
    });
  }

  /**
   * [[EXT-217]] — the session's registry when it can run background commands, else `undefined`.
   */
  private backgroundRegistry(): BackgroundCommandRegistry | undefined {
    const registry = this.backgroundCommands;
    return registry && registry.mode !== 'unavailable' ? registry : undefined;
  }

  /** [[EXT-217]] — the answer for a handle that is not running, shared by both follow-up tools. */
  private notRunningAnswer(handle: string): string {
    const registry = this.backgroundRegistry();
    if (!registry) {
      return 'This session cannot run commands in the background, so there is no background command to act on.';
    }
    const ended = registry.getEnded(handle);
    if (ended) {
      return (
        `Background command ${handle} has already ended. Its end, with the output it wrote after ` +
        'your last read, is reported to you separately (a harness notice, or the result of your ' +
        'stop call).'
      );
    }
    return `There is no background command with handle "${handle}" in this session.`;
  }

  /** [[EXT-217]] — `read_background_output`: a handle's output since the last read. */
  private readBackgroundOutput(handle: string): string {
    const running = this.backgroundRegistry()?.get(handle);
    if (!running || !running.isRunning()) return this.notRunningAnswer(handle);
    const { body } = running.readOutput();
    return (
      `Output from background command ${handle} since your last read:\n` +
      body +
      `\n\nBackground command ${handle} is still running ` +
      `(${formatRuntime(Date.now() - running.startedAt)} so far). You will get a harness notice ` +
      'when it ends.'
    );
  }

  /** [[EXT-217]] — `stop_background_command`: kill a handle's whole process tree. */
  private async stopBackgroundCommand(handle: string): Promise<string> {
    const running = this.backgroundRegistry()?.get(handle);
    if (!running || !running.isRunning()) return this.notRunningAnswer(handle);
    const end = await running.stop();
    if (!end) {
      return (
        `Sent the kill to background command ${handle}'s whole process tree, but it had not ` +
        `closed within ${STOP_CLOSE_WAIT_MS}ms.`
      );
    }
    return end.body;
  }

  private createTools(): StructuredToolInterface[] {
    const tools: StructuredToolInterface[] = [];

    if (this.commands.run_tests) {
      tools.push(
        createGthTool(
          async (
            args: z.infer<typeof RunTestsArgsSchema>,
            config?: ToolRunnableConfig
          ): Promise<string> => {
            return await this.executeCommand(
              this.commands.run_tests!,
              'run_tests',
              config?.toolCall?.id,
              args.timeoutMs,
              undefined,
              args.background ?? false
            );
          },
          {
            name: 'run_tests',
            description:
              'Execute the test suite for this project. Runs the configured test command and returns the output.' +
              `\nThe configured command is [${this.commands.run_tests!}].`,
            schema: RunTestsArgsSchema,
          },
          'execute'
        )
      );
    }

    if (this.commands.run_single_test) {
      tools.push(
        createGthTool(
          async (
            args: z.infer<typeof RunSingleTestArgsSchema>,
            config?: ToolRunnableConfig
          ): Promise<string> => {
            const validatedPath = this.validateParameterValue(args.testPath, 'testPath');
            const command = this.buildSingleTestCommand(validatedPath);
            return await this.executeCommand(
              command,
              'run_single_test',
              config?.toolCall?.id,
              args.timeoutMs,
              undefined,
              args.background ?? false
            );
          },
          {
            name: 'run_single_test',
            description:
              'Execute a single test file. Runs the configured test command with the specified test file path. ' +
              'The test path must be relative and cannot contain directory traversal attempts or shell injection. ' +
              `\nThe base command is [${this.commands.run_single_test}].`,
            schema: RunSingleTestArgsSchema,
          },
          'execute'
        )
      );
    }

    if (this.commands.run_lint) {
      tools.push(
        createGthTool(
          async (
            args: z.infer<typeof RunLintArgsSchema>,
            config?: ToolRunnableConfig
          ): Promise<string> => {
            return await this.executeCommand(
              this.commands.run_lint!,
              'run_lint',
              config?.toolCall?.id,
              args.timeoutMs,
              undefined,
              args.background ?? false
            );
          },
          {
            name: 'run_lint',
            description:
              'Run the linter on the project code. Executes the configured lint command and returns any linting errors or warnings.' +
              `\nThe configured command is [${this.commands.run_lint!}].`,
            schema: RunLintArgsSchema,
          },
          'execute'
        )
      );
    }

    if (this.commands.run_build) {
      tools.push(
        createGthTool(
          async (
            args: z.infer<typeof RunBuildArgsSchema>,
            config?: ToolRunnableConfig
          ): Promise<string> => {
            return await this.executeCommand(
              this.commands.run_build!,
              'run_build',
              config?.toolCall?.id,
              args.timeoutMs,
              undefined,
              args.background ?? false
            );
          },
          {
            name: 'run_build',
            description:
              'Build the project. Executes the configured build command and returns the build output.' +
              `\nThe configured command is [${this.commands.run_build!}].`,
            schema: RunBuildArgsSchema,
          },
          'execute'
        )
      );
    }

    // Opt-in general-purpose shell tool. Unlike the fixed run_* commands, the model supplies
    // the command, so the guardrail is the per-command confirmation dialog wired by the agent
    // (`interruptOn`), not a parameter sanitizer — a real shell command
    // legitimately contains pipes / `$` / `;`, so validateParameterValue must NOT be applied.
    if (isShellToolEnabled(this.commands, this.command)) {
      tools.push(
        createGthTool(
          async (
            args: z.infer<typeof RunShellCommandArgsSchema>,
            config?: ToolRunnableConfig
          ): Promise<string> => {
            return await this.executeCommand(
              args.command,
              'run_shell_command',
              config?.toolCall?.id,
              args.timeoutMs,
              args.cwd,
              args.background ?? false
            );
          },
          {
            name: 'run_shell_command',
            description:
              'Run an arbitrary shell command in the project working directory and return its ' +
              'combined stdout/stderr and exit status. Use for any task the fixed run_* tools do ' +
              'not cover (e.g. git, package managers, file inspection). Each call is subject to ' +
              'human approval before it runs unless approval has been disabled. A command still ' +
              'running after a while moves to the background and you get your turn back with a ' +
              'handle; you are told when it ends. A command killed by its timeoutMs is KILLED, ' +
              'which is not the same as failing — the result says so.',
            schema: RunShellCommandArgsSchema,
          },
          'execute'
        )
      );
    }

    // [[EXT-217]] — the two follow-up tools, wherever a command tool exists. There is deliberately
    // NO wait tool (Andrew: "Agent can passively wait"): the harness notifies the agent when a
    // background command ends, and a wait tool would be a second door through which one call
    // could hold the session past the detach time.
    //
    // Advertised on every surface, including those that cannot run background commands, where they
    // answer that there is nothing to act on. Rejected: advertising them only where the surface is
    // capable, because the toolkit is built during `runner.init` and the surface may declare its
    // mode on either side of that, so the tool list would depend on call order.
    if (tools.length > 0) {
      tools.push(
        createGthTool(
          async (args: z.infer<typeof BackgroundHandleArgsSchema>): Promise<string> =>
            this.readBackgroundOutput(args.handle),
          {
            name: 'read_background_output',
            description:
              'Read what a background command has written since your last read. A command moves ' +
              'to the background when it runs long or was started with background: true, and ' +
              'its result names the handle. Reading never stops or waits for the command.',
            schema: BackgroundHandleArgsSchema,
          },
          'execute'
        ),
        createGthTool(
          async (args: z.infer<typeof BackgroundHandleArgsSchema>): Promise<string> =>
            this.stopBackgroundCommand(args.handle),
          {
            name: 'stop_background_command',
            description:
              'Stop a background command: kill its whole process tree and return the output it ' +
              'wrote since your last read. Use it when a background command is no longer needed ' +
              'or appears hung.',
            schema: BackgroundHandleArgsSchema,
          },
          'execute'
        )
      );
    }

    return tools;
  }
}
