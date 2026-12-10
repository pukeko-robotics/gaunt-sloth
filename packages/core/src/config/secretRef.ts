/**
 * @packageDocumentation
 * GS2-125 — the one resolver for a secret given in config by REFERENCE.
 *
 * A secret value in config (an `a2aAgents` entry's `headers`, and the A2A server's bearer token)
 * may be written three ways:
 *
 * - `{ "fromEnv": "NAME" }` — read from the environment;
 * - `{ "fromCommand": ["secret-tool", "lookup", "service", "gaunt-sloth"] }` — run once as an argv
 *   array with NO shell and a timeout; trailing whitespace is trimmed from stdout;
 * - a literal string — accepted, but the docs lead with the references, because a literal is a
 *   plaintext secret sitting in a config file.
 *
 * WHY ONE SHARED FUNCTION: CFG-4 (secure storage for OAuth credentials and MCP headers) is meant to
 * extend this same resolver to MCP headers rather than build a second one. Keep it in core and keep
 * the shape generic (a value plus a `label` naming where it came from), so any config path can use it.
 *
 * WHAT NEVER HAPPENS: the resolved value is never logged, printed, or placed in an error. Every
 * failure is a fresh {@link SecretReferenceError} naming the label and the reference (the env var
 * name, or the argv) and, for a command, its exit code, signal or timeout. No error object from
 * the child process is rethrown or attached as `cause`, and the command's stderr is never read,
 * so nothing that walks a cause chain can reach the command's output.
 * Callers must not write a resolved value back into the config object either, because the config
 * is what `gth config print` and `/debug-dump` serialise.
 *
 * The zod schema for the same shape is `secretValueSchema` in `schema.ts` (which must stay free of
 * process and filesystem access, so it cannot live here).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { env as systemEnv } from '#src/utils/systemUtils.js';

/** Read the secret from the named environment variable. */
export interface FromEnvSecretReference {
  fromEnv: string;
}

/** Run the argv (no shell) and use its stdout, trailing whitespace trimmed, as the secret. */
export interface FromCommandSecretReference {
  fromCommand: [string, ...string[]];
}

/** A secret given by reference rather than as a literal. */
export type SecretReference = FromEnvSecretReference | FromCommandSecretReference;

/** A config value that is a secret: a literal string, or a {@link SecretReference}. */
export type SecretValue = string | SecretReference;

/** Default limit on how long a `fromCommand` may run before resolution fails. */
export const DEFAULT_SECRET_COMMAND_TIMEOUT_MS = 10_000;

/** The most a `fromCommand` may print before it is stopped and resolution fails (1 MiB). */
export const SECRET_COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;

/** Options for {@link resolveSecretValue}. */
export interface ResolveSecretOptions {
  /**
   * Where the value came from, as a config path (for example `a2aAgents.peer.headers.Authorization`).
   * Every error names it, so a user can find the entry that failed.
   */
  label: string;
  /** The environment `fromEnv` reads. Defaults to core's `systemUtils.env` (the process environment). */
  env?: Record<string, string | undefined>;
  /** Timeout for `fromCommand`, in milliseconds. Defaults to {@link DEFAULT_SECRET_COMMAND_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * A secret could not be resolved. The message names the label and the reference, never the value
 * and never the command's output. It carries no `cause`.
 */
export class SecretReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretReferenceError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when `value` is shaped as a secret reference: an object whose only key is `fromEnv` (a
 * string) or `fromCommand` (an array of strings). Structural, so the redactors can recognise a
 * reference wherever it sits in a config tree and print it as itself.
 */
export function isSecretReference(value: unknown): value is SecretReference {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === 'fromEnv') return typeof value.fromEnv === 'string';
  if (keys[0] === 'fromCommand') {
    return (
      Array.isArray(value.fromCommand) &&
      value.fromCommand.every((part: unknown) => typeof part === 'string')
    );
  }
  return false;
}

/**
 * The reference as a human-readable string, for errors and printed config. Never reads the secret.
 * A literal is described as a literal, without its value.
 */
export function describeSecretReference(value: unknown): string {
  if (isSecretReference(value)) {
    if ('fromEnv' in value) return `fromEnv ${JSON.stringify(value.fromEnv)}`;
    return `fromCommand ${JSON.stringify(value.fromCommand)}`;
  }
  if (typeof value === 'string') return 'a literal value';
  return 'an unrecognised value';
}

function runSecretCommand(
  argv: readonly string[],
  timeoutMs: number,
  label: string
): Promise<string> {
  const reference = describeSecretReference({ fromCommand: argv });
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const fail = (why: string): void => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      rejectPromise(new SecretReferenceError(`${label}: ${reference} ${why}.`));
    };
    let child: ChildProcess;
    try {
      // `spawn`, not `execFile`: execFile's own `timeout` only sends a signal and then waits for
      // the child to exit and its stdio to close, so a command ignoring SIGTERM, or a grandchild
      // holding stdout, ran past it. The deadline below settles the promise ITSELF at `timeoutMs`
      // and then stops the command.
      //
      // stdin and stderr are 'ignore': nothing is written to the command (a command that reads
      // stdin sees end-of-file at once), and stderr is never read, so it can carry nothing out.
      // The command stays in gth's own session and process group; see `stop` below for why.
      child = spawn(argv[0], argv.slice(1), {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      // A synchronous spawn failure (for example an argv[0] containing a NUL byte). Its message
      // names only the argv, but it is rebuilt anyway so no error object from the child escapes.
      const code = (error as NodeJS.ErrnoException)?.code;
      fail(`could not be run${code ? ` (${code})` : ''}`);
      return;
    }

    /**
     * Stop the command at the deadline (or on oversized output).
     *
     * First release OUR end of the stdout pipe. A grandchild that inherited it (a wrapper
     * script's `pass` or `secret-tool` blocked on an unlock prompt, say) would otherwise keep the
     * handle referenced and stop this process from exiting after the refusal. That release is
     * what bounds gth itself. Then SIGKILL the direct child, on every platform.
     *
     * REJECTED: spawning the command `detached` and killing its whole process group, which would
     * also reap such a grandchild on POSIX. `detached` calls `setsid`, so the command loses the
     * controlling terminal: a pinentry-curses prompt (`pass` with gpg) cannot draw, and Ctrl-C at
     * the terminal no longer reaches a running secret command. A grandchild outliving the deadline
     * is the lesser harm, because gth exits either way once the pipe is released.
     */
    const stop = (): void => {
      child.stdout?.destroy();
      child.kill('SIGKILL');
    };

    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > SECRET_COMMAND_MAX_OUTPUT_BYTES) {
        fail(`printed more than ${SECRET_COMMAND_MAX_OUTPUT_BYTES} bytes and was stopped`);
        stop();
        return;
      }
      chunks.push(chunk);
    });
    // Build every failure from fields that cannot carry the secret. See the module doc.
    child.on('error', (error: NodeJS.ErrnoException) => {
      fail(`could not be run${error.code ? ` (${error.code})` : ''}`);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      if (code !== null && code !== 0) {
        fail(`exited with code ${code}`);
        return;
      }
      if (signal) {
        fail(`was stopped by signal ${signal}`);
        return;
      }
      const value = Buffer.concat(chunks).toString('utf8').trimEnd();
      if (value.length === 0) {
        fail('printed nothing to stdout');
        return;
      }
      settled = true;
      if (deadline) clearTimeout(deadline);
      resolvePromise(value);
    });

    deadline = setTimeout(() => {
      fail(`timed out: it did not finish within ${timeoutMs} ms`);
      stop();
    }, timeoutMs);
  });
}

/**
 * Resolve a secret value to the string it stands for.
 *
 * - A literal string is returned as given.
 * - `{ fromEnv }` reads `options.env` (default `systemUtils.env`); an unset or empty variable fails.
 * - `{ fromCommand }` runs the argv with no shell (`spawn`, so `$HOME`, `*` and `$(…)` reach
 *   the program literally) within `options.timeoutMs`. A non-zero exit, a signal, the timeout,
 *   or empty output after trimming trailing whitespace fails.
 *
 * Validates the shape at run time too, because a JS/TS config bypasses the JSON schema.
 *
 * @throws {SecretReferenceError} naming `options.label` and the reference, never the value.
 */
export async function resolveSecretValue(
  value: SecretValue,
  options: ResolveSecretOptions
): Promise<string> {
  const { label } = options;
  if (typeof value === 'string') return value;
  if (!isSecretReference(value)) {
    throw new SecretReferenceError(
      `${label}: expected a string, { "fromEnv": "NAME" } or { "fromCommand": ["program", ...args] }.`
    );
  }
  if ('fromEnv' in value) {
    const name = value.fromEnv;
    if (name.length === 0) {
      throw new SecretReferenceError(`${label}: fromEnv names no variable.`);
    }
    const env = options.env ?? systemEnv;
    const resolved = env[name];
    if (resolved === undefined || resolved === '') {
      throw new SecretReferenceError(
        `${label}: ${describeSecretReference(value)} is not set or is empty.`
      );
    }
    return resolved;
  }
  const argv = value.fromCommand;
  if (argv.length === 0 || argv[0].length === 0) {
    throw new SecretReferenceError(`${label}: fromCommand names no program.`);
  }
  const key = JSON.stringify(argv);
  const cached = commandSecretCache.get(key);
  if (cached) return cached;
  const pending = runSecretCommand(
    argv,
    options.timeoutMs ?? DEFAULT_SECRET_COMMAND_TIMEOUT_MS,
    label
  );
  commandSecretCache.set(key, pending);
  // A failure is not remembered: the next caller runs the command again, so a keyring that was
  // locked a moment ago, or a prompt the user dismissed, gets another chance.
  pending.then(
    (resolved) => {
      if (commandSecretCache.get(key) === pending) resolvedCommandSecrets.set(key, resolved);
    },
    () => {
      if (commandSecretCache.get(key) === pending) commandSecretCache.delete(key);
    }
  );
  return pending;
}

/**
 * The process-lifetime cache of `fromCommand` results, keyed by the argv (as JSON).
 *
 * WHY: a long-running surface builds its agent more than once. `gth api ag-ui` re-inits per new
 * client-tool set and an A2A server resolves its token at startup and its peers' headers at each
 * init, so without a cache a keyring-backed command would run, and possibly prompt, every time.
 *
 * - Only `fromCommand` is cached. `fromEnv` costs nothing and prompts nothing, and caching it would
 *   hide a variable the process changed on purpose.
 * - The in-flight promise is stored, so two concurrent resolutions of one reference share one run.
 *   A concurrent caller therefore sees the first caller's label in a failure message.
 * - A failure is dropped from the cache, so it is retried next time.
 * - The key is the reference alone: the same argv under two config paths runs once.
 */
const commandSecretCache = new Map<string, Promise<string>>();

/** The settled values of {@link commandSecretCache}, for the dump redactor. Same keys. */
const resolvedCommandSecrets = new Map<string, string>();

/**
 * Forget every cached `fromCommand` result. For tests, and for an embedder that knows a secret
 * was rotated; nothing in gaunt-sloth calls it.
 */
export function clearSecretCache(): void {
  commandSecretCache.clear();
  resolvedCommandSecrets.clear();
}

/**
 * Every `fromCommand` value this process has resolved and still caches. The dump redactor
 * (`collectSecretValues`) scrubs them: a value that came from a command appears nowhere in the
 * config, so without this a dump could carry it verbatim.
 */
export function cachedSecretValues(): string[] {
  return [...resolvedCommandSecrets.values()];
}

/**
 * Resolve every value of a record of secret values (a headers map, say), in parallel. Each entry's
 * label is `<labelPrefix>.<key>`. Rejects with the first {@link SecretReferenceError}.
 */
export async function resolveSecretRecord(
  values: Record<string, SecretValue>,
  options: Omit<ResolveSecretOptions, 'label'> & { labelPrefix: string }
): Promise<Record<string, string>> {
  const { labelPrefix, ...rest } = options;
  const entries = await Promise.all(
    Object.entries(values).map(
      async ([key, value]) =>
        [key, await resolveSecretValue(value, { ...rest, label: `${labelPrefix}.${key}` })] as const
    )
  );
  return Object.fromEntries(entries);
}
