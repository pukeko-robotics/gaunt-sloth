/**
 * GS2-125 — the shared secret-reference resolver. Commands are real child processes, run through
 * `process.execPath` (never `sh`, `echo` or a `.cmd`) so every cell holds on the Windows matrix too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const node = process.execPath;
/** A value the failing-command specs print, to prove it never reaches the error. */
const SENTINEL = 'gs2-125-sentinel-secret-value';
/**
 * A script expression that evaluates to {@link SENTINEL} without containing it, because the argv
 * IS the reference and is rightly named in the error: the child reverses a reversed copy.
 */
const SENTINEL_EXPR = `${JSON.stringify([...SENTINEL].reverse().join(''))}.split("").reverse().join("")`;

/** How many of this process's live handles of a kind keep the event loop alive. */
const activeResources = (kind: string): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === kind).length;
const activePipes = (): number => activeResources('PipeWrap');
const activeTimeouts = (): number => activeResources('Timeout');

describe('GS2-125 — resolveSecretValue', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    // Several cells reuse an argv; a cache hit would let them pass without running the command.
    const { clearSecretCache } = await import('#src/config/secretRef.js');
    clearSecretCache();
  });

  it('returns a literal as given', async () => {
    const { resolveSecretValue } = await import('#src/config/secretRef.js');
    await expect(resolveSecretValue('literal-token', { label: 'x' })).resolves.toBe(
      'literal-token'
    );
  });

  describe('fromEnv', () => {
    it('reads the named variable from the given environment', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const value = await resolveSecretValue(
        { fromEnv: 'PEER_TOKEN' },
        { label: 'a2aAgents.peer.headers.Authorization', env: { PEER_TOKEN: 'Bearer abc' } }
      );
      expect(value).toBe('Bearer abc');
    });

    it('defaults to process.env', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const name = 'GS2_125_SECRET_REF_SPEC_VAR';
      process.env[name] = 'from-process-env';
      try {
        await expect(resolveSecretValue({ fromEnv: name }, { label: 'x' })).resolves.toBe(
          'from-process-env'
        );
      } finally {
        delete process.env[name];
      }
    });

    it.each([
      ['unset', {}],
      ['empty', { PEER_TOKEN: '' }],
    ])('fails naming the label and the variable when it is %s', async (_case, env) => {
      const { resolveSecretValue, SecretReferenceError } = await import('#src/config/secretRef.js');
      const result = resolveSecretValue(
        { fromEnv: 'PEER_TOKEN' },
        { label: 'a2aAgents.peer.headers.Authorization', env }
      );
      await expect(result).rejects.toBeInstanceOf(SecretReferenceError);
      await expect(result).rejects.toThrow(
        'a2aAgents.peer.headers.Authorization: fromEnv "PEER_TOKEN" is not set or is empty.'
      );
    });
  });

  describe('fromCommand', () => {
    it('resolves to stdout with trailing whitespace trimmed, leading kept', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const value = await resolveSecretValue(
        { fromCommand: [node, '-e', 'process.stdout.write("  tok en \\r\\n\\n\\t")'] },
        { label: 'x' }
      );
      expect(value).toBe('  tok en');
    });

    it('runs with no shell: an argument a shell would expand arrives literally', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      // `$HOME` and `$(…)` expand under sh, `%PATH%` under cmd.exe, `*` globs under sh, and `;`
      // would end the command. Through execFile each reaches the program byte for byte.
      const shellBait = '$HOME %PATH% $(echo expanded) `echo expanded` * ; exit 7';
      const value = await resolveSecretValue(
        { fromCommand: [node, '-e', 'process.stdout.write(process.argv[1])', shellBait] },
        { label: 'x' }
      );
      expect(value).toBe(shellBait);
    });

    it('does not inherit a pending stdin: a command reading stdin still finishes', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const value = await resolveSecretValue(
        {
          fromCommand: [
            node,
            '-e',
            'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write("read:"+s.length))',
          ],
        },
        { label: 'x', timeoutMs: 20_000 }
      );
      expect(value).toBe('read:0');
    });

    it('a non-zero exit fails naming the label, the argv and the code, never the output', async () => {
      const { resolveSecretValue, SecretReferenceError } = await import('#src/config/secretRef.js');
      const script = `process.stdout.write(${SENTINEL_EXPR});process.stderr.write(${SENTINEL_EXPR});process.exit(3)`;
      const error = await resolveSecretValue(
        { fromCommand: [node, '-e', script] },
        { label: 'commands.api.a2a.token' }
      ).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(SecretReferenceError);
      const err = error as Error;
      expect(err.message).toContain('commands.api.a2a.token: fromCommand [');
      expect(err.message).toContain('exited with code 3');
      expect(err.cause).toBeUndefined();
      // Nothing reachable from the error carries the value: not the message, the stack, or any
      // own property (Node's execFile error would have carried stdout and stderr).
      const everything = JSON.stringify(
        Object.fromEntries(
          Object.getOwnPropertyNames(err).map((k) => [k, String(Reflect.get(err, k))])
        )
      );
      expect(everything).not.toContain(SENTINEL);
    });

    it('empty output (after trimming) fails', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      await expect(
        resolveSecretValue(
          { fromCommand: [node, '-e', 'process.stdout.write(" \\n")'] },
          { label: 'lbl' }
        )
      ).rejects.toThrow(/^lbl: fromCommand \[.*\] printed nothing to stdout\.$/);
    });

    it('the timeout fails naming the limit, never the output', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const script = `process.stdout.write(${SENTINEL_EXPR});setTimeout(()=>{},30000)`;
      const error = await resolveSecretValue(
        { fromCommand: [node, '-e', script] },
        { label: 'lbl', timeoutMs: 500 }
      ).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error?.message).toMatch(
        /^lbl: fromCommand \[.*\] timed out: it did not finish within 500 ms\.$/
      );
      expect(error?.message).not.toContain(SENTINEL);
    });

    it('the timeout ends a command that ignores SIGTERM, at the deadline, and kills it', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const dir = mkdtempSync(join(tmpdir(), 'gs2-125-secretref-'));
      const pidFile = join(dir, 'pid');
      try {
        // Traps SIGTERM, records its pid, and would print a value only after 4 s.
        const script =
          `process.on("SIGTERM",()=>{});require("node:fs").writeFileSync(process.argv[1],String(process.pid));` +
          `setTimeout(()=>process.stdout.write("late-value"),4000)`;
        const started = Date.now();
        const error = await resolveSecretValue(
          { fromCommand: [node, '-e', script, pidFile] },
          { label: 'lbl', timeoutMs: 1500 }
        ).then(
          () => undefined,
          (e: unknown) => e as Error
        );
        const elapsed = Date.now() - started;

        expect(error?.message).toMatch(/timed out: it did not finish within 1500 ms\.$/);
        // Settled by the deadline itself, not by the child's exit (which would be 4 s or more).
        expect(elapsed).toBeLessThan(3500);
        // And the child is gone: SIGKILL cannot be trapped.
        const pid = Number(readFileSync(pidFile, 'utf8'));
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // Only the direct child is killed (spawning it detached to kill its group was rejected: see
    // `stop` in secretRef.ts), so the grandchild here OUTLIVES the deadline, still holding the
    // other end of the pipe. What this pins is that the resolver settles at the deadline anyway
    // and that OUR end of the pipe is released, so nothing keeps this process's event loop alive.
    it('a grandchild holding stdout past the deadline neither delays the refusal nor keeps the process alive', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const dir = mkdtempSync(join(tmpdir(), 'gs2-125-secretref-'));
      const pidFile = join(dir, 'grandchild-pid');
      let grandchildPid: number | undefined;
      try {
        // The child starts a grandchild that INHERITS its stdout, records the grandchild's pid,
        // and both sleep 30 s: a wrapper script whose inner tool is stuck on a prompt.
        const grandchild = 'setTimeout(()=>{},30000)';
        const script =
          `const g=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],` +
          `{stdio:["ignore","inherit","inherit"]});` +
          `require("node:fs").writeFileSync(process.argv[1],String(g.pid));setTimeout(()=>{},30000)`;
        const pipesBefore = activePipes();
        const started = Date.now();
        const error = await resolveSecretValue(
          { fromCommand: [node, '-e', script, pidFile] },
          { label: 'lbl', timeoutMs: 1500 }
        ).then(
          () => undefined,
          (e: unknown) => e as Error
        );
        const elapsed = Date.now() - started;
        grandchildPid = Number(readFileSync(pidFile, 'utf8'));

        expect(error?.message).toMatch(/timed out: it did not finish within 1500 ms\.$/);
        expect(elapsed).toBeLessThan(3500);
        // Nothing of the command's is left keeping this process's event loop alive: our ends of
        // its pipes are closed even though the grandchild may still hold the other ends.
        await vi.waitFor(() => expect(activePipes()).toBeLessThanOrEqual(pipesBefore), {
          timeout: 2000,
        });
      } finally {
        if (grandchildPid !== undefined) {
          try {
            process.kill(grandchildPid);
          } catch {
            // already gone
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('a command that succeeds leaves no deadline timer behind', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      const timersBefore = activeTimeouts();
      const value = await resolveSecretValue(
        { fromCommand: [node, '-e', 'process.stdout.write("ok")'] },
        { label: 'lbl', timeoutMs: 60_000 }
      );
      expect(value).toBe('ok');
      // A timer left armed would hold the CLI open for up to `timeoutMs` after a successful run.
      expect(activeTimeouts()).toBeLessThanOrEqual(timersBefore);
    });

    it('output over the size limit fails saying so, not that it could not run', async () => {
      const { resolveSecretValue, SECRET_COMMAND_MAX_OUTPUT_BYTES } =
        await import('#src/config/secretRef.js');
      const error = await resolveSecretValue(
        { fromCommand: [node, '-e', 'process.stdout.write("x".repeat(2*1024*1024))'] },
        { label: 'lbl' }
      ).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error?.message).toMatch(
        new RegExp(`printed more than ${SECRET_COMMAND_MAX_OUTPUT_BYTES} bytes and was stopped\\.$`)
      );
    });

    it('a program that does not exist fails naming the reference', async () => {
      const { resolveSecretValue } = await import('#src/config/secretRef.js');
      await expect(
        resolveSecretValue({ fromCommand: ['gs2-125-no-such-program-anywhere'] }, { label: 'lbl' })
      ).rejects.toThrow(
        'lbl: fromCommand ["gs2-125-no-such-program-anywhere"] could not be run (ENOENT).'
      );
    });
  });

  it('refuses a malformed value from a JS config without echoing it', async () => {
    const { resolveSecretValue } = await import('#src/config/secretRef.js');
    const malformed = { fromEnv: 'A', fromCommand: [SENTINEL] } as never;
    const error = await resolveSecretValue(malformed, { label: 'lbl' }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/^lbl: expected a string/);
    expect(error?.message).not.toContain(SENTINEL);
  });

  it('resolveSecretRecord resolves every entry under its own label', async () => {
    const { resolveSecretRecord } = await import('#src/config/secretRef.js');
    await expect(
      resolveSecretRecord(
        { Authorization: { fromEnv: 'T' }, 'X-Lit': 'lit' },
        { labelPrefix: 'a2aAgents.peer.headers', env: { T: 'Bearer t' } }
      )
    ).resolves.toEqual({ Authorization: 'Bearer t', 'X-Lit': 'lit' });
    await expect(
      resolveSecretRecord({ 'X-Missing': { fromEnv: 'NOPE' } }, { labelPrefix: 'p', env: {} })
    ).rejects.toThrow('p.X-Missing: fromEnv "NOPE" is not set or is empty.');
  });
});

describe('GS2-125 — isSecretReference / describeSecretReference', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    // Several cells reuse an argv; a cache hit would let them pass without running the command.
    const { clearSecretCache } = await import('#src/config/secretRef.js');
    clearSecretCache();
  });

  it('recognises exactly the two reference shapes', async () => {
    const { isSecretReference } = await import('#src/config/secretRef.js');
    expect(isSecretReference({ fromEnv: 'A' })).toBe(true);
    expect(isSecretReference({ fromCommand: ['a', 'b'] })).toBe(true);
    expect(isSecretReference('literal')).toBe(false);
    expect(isSecretReference({ fromEnv: 'A', extra: 1 })).toBe(false);
    expect(isSecretReference({ fromCommand: 'a b' })).toBe(false);
    expect(isSecretReference({ fromCommand: ['a', 1] })).toBe(false);
    expect(isSecretReference(null)).toBe(false);
    expect(isSecretReference([])).toBe(false);
  });

  it('describes a reference by itself and a literal without its value', async () => {
    const { describeSecretReference } = await import('#src/config/secretRef.js');
    expect(describeSecretReference({ fromEnv: 'A' })).toBe('fromEnv "A"');
    expect(describeSecretReference({ fromCommand: ['secret-tool', 'lookup'] })).toBe(
      'fromCommand ["secret-tool","lookup"]'
    );
    expect(describeSecretReference(SENTINEL)).toBe('a literal value');
  });
});

describe('GS2-125 — the fromCommand cache', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    const { clearSecretCache } = await import('#src/config/secretRef.js');
    clearSecretCache();
  });

  /** A command that appends one line to `counter` each run and prints `value`. */
  const countingCommand = (counter: string, value: string): [string, ...string[]] => [
    node,
    '-e',
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n"); process.stdout.write(${JSON.stringify(value)})`,
  ];
  const runs = (counter: string): number => {
    try {
      return readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  it('runs one reference once for the life of the process, including concurrent calls', async () => {
    const { resolveSecretValue } = await import('#src/config/secretRef.js');
    const dir = mkdtempSync(join(tmpdir(), 'gs2-125-secretref-'));
    try {
      const counter = join(dir, 'runs');
      const ref = { fromCommand: countingCommand(counter, 'cached-value') };
      const [a, b] = await Promise.all([
        resolveSecretValue(ref, { label: 'one' }),
        resolveSecretValue(ref, { label: 'two' }),
      ]);
      const c = await resolveSecretValue(ref, { label: 'three' });
      expect([a, b, c]).toEqual(['cached-value', 'cached-value', 'cached-value']);
      expect(runs(counter)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not remember a failure, so the next resolution runs the command again', async () => {
    const { resolveSecretValue } = await import('#src/config/secretRef.js');
    const dir = mkdtempSync(join(tmpdir(), 'gs2-125-secretref-'));
    try {
      const counter = join(dir, 'runs');
      const ref = {
        fromCommand: [
          node,
          '-e',
          `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n"); process.exit(3)`,
        ] as [string, ...string[]],
      };
      await expect(resolveSecretValue(ref, { label: 'one' })).rejects.toThrow('exited with code 3');
      await expect(resolveSecretValue(ref, { label: 'two' })).rejects.toThrow('two:');
      expect(runs(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs again after clearSecretCache', async () => {
    const { resolveSecretValue, clearSecretCache } = await import('#src/config/secretRef.js');
    const dir = mkdtempSync(join(tmpdir(), 'gs2-125-secretref-'));
    try {
      const counter = join(dir, 'runs');
      const ref = { fromCommand: countingCommand(counter, 'v') };
      await resolveSecretValue(ref, { label: 'one' });
      clearSecretCache();
      await resolveSecretValue(ref, { label: 'two' });
      expect(runs(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
