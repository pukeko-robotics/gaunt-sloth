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
 * name, or the argv) and, for a command, its exit code, signal or timeout. Node's own `execFile`
 * error is deliberately NOT rethrown or attached as `cause`: it carries the child's stdout and
 * stderr, and its message embeds stderr, so any printer that walks a cause chain would leak.
 * Callers must not write a resolved value back into the config object either, because the config
 * is what `gth config print` and `/debug-dump` serialise.
 *
 * The zod schema for the same shape is `secretValueSchema` in `schema.ts` (which must stay free of
 * process and filesystem access, so it cannot live here).
 */
import { execFile } from 'node:child_process';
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
    let child: ReturnType<typeof execFile>;
    try {
      // No `timeout` option: execFile's timeout only sends `killSignal` and then waits for the
      // child to exit and its stdio to close, so a command that ignores SIGTERM, or a grandchild
      // holding stdout open, would run past it, and the error would blame the wrong cause. The
      // deadline below settles the promise ITSELF at `timeoutMs` and then kills the child outright.
      child = execFile(
        argv[0],
        argv.slice(1),
        {
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: SECRET_COMMAND_MAX_OUTPUT_BYTES,
        },
        (error, stdout) => {
          if (settled) return;
          if (error) {
            // Build a fresh error from the fields that cannot carry the secret. See the module doc.
            const failure = error as NodeJS.ErrnoException & {
              signal?: NodeJS.Signals | null;
              code?: number | string | null;
            };
            if (typeof failure.code === 'number') {
              fail(`exited with code ${failure.code}`);
            } else if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
              fail(`printed more than ${SECRET_COMMAND_MAX_OUTPUT_BYTES} bytes and was stopped`);
            } else if (typeof failure.code === 'string') {
              fail(`could not be run (${failure.code})`);
            } else if (failure.signal) {
              fail(`was stopped by signal ${failure.signal}`);
            } else {
              fail('failed');
            }
            return;
          }
          const value = String(stdout).trimEnd();
          if (value.length === 0) {
            fail('printed nothing to stdout');
            return;
          }
          settled = true;
          if (deadline) clearTimeout(deadline);
          resolvePromise(value);
        }
      );
    } catch (error) {
      // A synchronous spawn failure (for example an argv[0] containing a NUL byte). Its message
      // names only the argv, but it is rebuilt anyway so no error object from the child escapes.
      const code = (error as NodeJS.ErrnoException)?.code;
      fail(`could not be run${code ? ` (${code})` : ''}`);
      return;
    }
    deadline = setTimeout(() => {
      fail(`timed out: it did not finish within ${timeoutMs} ms`);
      child.kill('SIGKILL');
    }, timeoutMs);
    // Nothing is written to the child; close its stdin so a command that reads it does not wait.
    child.stdin?.end();
  });
}

/**
 * Resolve a secret value to the string it stands for.
 *
 * - A literal string is returned as given.
 * - `{ fromEnv }` reads `options.env` (default `systemUtils.env`); an unset or empty variable fails.
 * - `{ fromCommand }` runs the argv with no shell (`execFile`, so `$HOME`, `*` and `$(…)` reach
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
  return runSecretCommand(argv, options.timeoutMs ?? DEFAULT_SECRET_COMMAND_TIMEOUT_MS, label);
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
