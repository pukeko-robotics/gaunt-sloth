// A stand-in for a command-line agent, for the `command` eval target's specs (BATCH-57). It never
// calls a model: it replays a captured transcript, or misbehaves on purpose.
//
//   fake-cli.mjs replay <transcript>               print the transcript, exit 0
//   fake-cli.mjs exit <code> <transcript>          print the transcript and some stderr, exit <code>
//   fake-cli.mjs drain-stdin <transcript>          read stdin to its end, then replay
//   fake-cli.mjs garbage                          print text that is not a transcript, exit 0
//   fake-cli.mjs hang <pidfile>                    start a grandchild, write its pid, never exit
//   fake-cli.mjs hang-holding-pipes <pidfile>      the same, but the grandchild leads its own
//                                                  process group and holds stdout/stderr open
//   fake-cli.mjs record <outfile> <transcript> [prompt]
//                                                  write the prompt it received (the trailing
//                                                  argument, else stdin) to <outfile>, then replay
//
// BATCH-58 workspace modes. Each answers with a one-line `result` transcript; the trailing argument
// is the case's prompt.
//   fake-cli.mjs edit-shared <barrierdir> <file> <prompt>
//                                                  append the prompt as a line to <file> in the cwd,
//                                                  meeting the other case at a barrier before and
//                                                  after, then answer with the file's content
//   fake-cli.mjs append <file> <prompt>            append the prompt as a line to <file> in the
//                                                  cwd, then answer with the file's content
//                                                  (BATCH-60: each repeat of a case runs it)
//   fake-cli.mjs call-stub <name> <prompt>         run the first <name>.mjs on PATH with node,
//                                                  passing the prompt, and answer with its stdout
//   fake-cli.mjs cwd <prompt>                      answer with the working directory
//   fake-cli.mjs cat <file> <prompt>               answer with <file>'s content
//   fake-cli.mjs env-var <name> <prompt>           answer with the variable's value
//   fake-cli.mjs write <file> <content>            write <content> to <file> (a setup step)
//   fake-cli.mjs argv-dump <file> [args...]        write its arguments and GTH_B58_SETUP_MARK to
//                                                  <file> as JSON (a setup step)
//
// BATCH-59 `after`-step modes. They print plain text, not a transcript, and take no prompt.
//   fake-cli.mjs print <text> [code]               print <text> to stdout and "fake-cli: stderr
//                                                  tail" to stderr, exit <code> (default 0)
//   fake-cli.mjs print-file <file>                 print <file>'s content (relative to the cwd);
//                                                  exit 66 when it cannot be read
//   fake-cli.mjs print-env <name>                  print the variable's value, or nothing; exit 0
//   fake-cli.mjs kill-self                         end itself with SIGKILL (no exit code)
//
// BATCH-63 probe, usable as a setup step, an after step and the command alike.
//   fake-cli.mjs probe <file> <label> <name> [prompt]
//                                                  append one JSON line to <file> (an absolute
//                                                  path): the label, the cwd, whether <name> is
//                                                  SET (an empty value is set) and its value; with
//                                                  a trailing prompt, answer "probed"
//
// BATCH-59 agent modes, which leave something in the workspace and answer "done".
//   fake-cli.mjs unreadable <file|dir> <path> <recordfile> <prompt>
//                                                  make a file (or an empty directory) at <path>
//                                                  with mode 000, and write the cwd to <recordfile>
//                                                  first, so the spec can always clean it up
//   fake-cli.mjs dangling <path> <prompt>          make <path> a link to a name that does not exist
//   fake-cli.mjs link <file|dir> <target> <path> <prompt>
//                                                  make <path> a link to <target>, as an agent
//                                                  would during its run: a junction for a
//                                                  directory on Windows, a symlink elsewhere
//
// BATCH-69 `stop_when` mode.
//   fake-cli.mjs stream <transcript> <dir> [prompt | flags]
//                                                  write its pid to <dir>/pid, then print the
//                                                  transcript a line at a time. Before each line
//                                                  that carries a tool_result it waits 300ms and
//                                                  writes <dir>/alive-before-line-<n> (1-based),
//                                                  proving it was still running after the call was
//                                                  printed. After the last line it writes
//                                                  <dir>/printed-all; one second later it writes
//                                                  <dir>/finished, and it never exits, so only a
//                                                  kill ends it. Flags, comma-separated:
//                                                  ignore-term (survive SIGTERM), hold-pipes (a
//                                                  grandchild in its own group holds stdout and
//                                                  stderr open; pid in <dir>/grandchild), gated
//                                                  (print the last line only once <dir>/go exists).
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

const [mode, ...rest] = process.argv.slice(2);

function replay(file) {
  process.stdout.write(readFileSync(file, 'utf8'));
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function answer(text) {
  process.stdout.write(
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }) + '\n'
  );
}

// Wait until `count` files ending in `.<stage>` exist in `dir`, having added our own. Bounded, so
// a case that never meets its partner still finishes; giving up writes `<me>.<stage>.timedout`, so
// the spec can tell a real meeting from a wait that ran out.
async function barrier(dir, me, stage, count) {
  writeFileSync(join(dir, `${me}.${stage}`), '');
  for (let i = 0; i < 200; i += 1) {
    if (readdirSync(dir).filter((f) => f.endsWith(`.${stage}`)).length >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  writeFileSync(join(dir, `${me}.${stage}.timedout`), '');
}

if (mode === 'edit-shared') {
  const [barrierDir, file, prompt] = rest;
  await barrier(barrierDir, prompt, 'ready', 2);
  appendFileSync(file, `${prompt}\n`);
  await barrier(barrierDir, prompt, 'written', 2);
  answer(readFileSync(file, 'utf8'));
} else if (mode === 'append') {
  const [file, prompt] = rest;
  appendFileSync(file, `${prompt}\n`);
  answer(readFileSync(file, 'utf8'));
} else if (mode === 'call-stub') {
  const [name, prompt] = rest;
  const dir = (process.env.PATH ?? '')
    .split(delimiter)
    .find((entry) => entry && existsSync(join(entry, `${name}.mjs`)));
  if (dir === undefined) {
    answer(`no ${name}.mjs on PATH`);
  } else {
    const ran = spawnSync(process.execPath, [join(dir, `${name}.mjs`), prompt], {
      encoding: 'utf8',
    });
    answer(ran.stdout.trim());
  }
} else if (mode === 'cwd') {
  answer(process.cwd());
} else if (mode === 'cat') {
  answer(readFileSync(rest[0], 'utf8'));
} else if (mode === 'env-var') {
  answer(process.env[rest[0]] ?? '(unset)');
} else if (mode === 'write') {
  writeFileSync(rest[0], rest[1]);
} else if (mode === 'argv-dump') {
  // A setup step that records what it was given: every argument after <file>, and the marker
  // variable, written to <file> (relative paths land in the step's cwd).
  const [file, ...args] = rest;
  writeFileSync(file, JSON.stringify({ args, mark: process.env.GTH_B58_SETUP_MARK ?? null }));
} else if (mode === 'print') {
  process.stdout.write(rest[0] ?? '');
  process.stderr.write('fake-cli: stderr tail\n');
  process.exitCode = Number(rest[1] ?? 0);
} else if (mode === 'print-file') {
  try {
    process.stdout.write(readFileSync(rest[0], 'utf8'));
  } catch (error) {
    process.stderr.write(`fake-cli: cannot read ${rest[0]}: ${error.message}\n`);
    process.exitCode = 66;
  }
} else if (mode === 'print-env') {
  process.stdout.write(process.env[rest[0]] ?? '');
} else if (mode === 'probe') {
  const [file, label, name, prompt] = rest;
  appendFileSync(
    file,
    JSON.stringify({
      label,
      cwd: process.cwd(),
      set: name in process.env,
      value: process.env[name] ?? null,
    }) + '\n'
  );
  if (prompt !== undefined) answer('probed');
} else if (mode === 'kill-self') {
  process.kill(process.pid, 'SIGKILL');
} else if (mode === 'unreadable') {
  const [kind, path, recordFile] = rest;
  writeFileSync(recordFile, process.cwd());
  if (kind === 'dir') mkdirSync(path, { recursive: true });
  else writeFileSync(path, 'welcome banner\n');
  chmodSync(path, 0o000);
  answer('done');
} else if (mode === 'dangling') {
  symlinkSync('no-such-target.txt', rest[0], 'file');
  answer('done');
} else if (mode === 'link') {
  const [kind, target, path] = rest;
  const type = kind === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
  symlinkSync(target, path, type);
  answer('done');
} else if (mode === 'stream') {
  const [file, dir, flagList] = rest;
  // Flags, comma-separated, in place of a prompt: an unknown word (the runner's prompt) is ignored.
  const flags = new Set((flagList ?? '').split(','));
  // `ignore-term`: survive SIGTERM, so only a SIGKILL ends it.
  if (flags.has('ignore-term')) process.on('SIGTERM', () => {});
  // `hold-pipes`: start a grandchild in its own process group that inherits stdout and stderr, so
  // a kill of our group leaves the pipes open and the runner sees no 'close' until it settles
  // without one. Its pid goes to <dir>/grandchild, for the spec to clean up.
  if (flags.has('hold-pipes')) {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    });
    grandchild.unref();
    writeFileSync(join(dir, 'grandchild'), String(grandchild.pid));
  }
  writeFileSync(join(dir, 'pid'), String(process.pid));
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  for (const [index, line] of lines.entries()) {
    if (line.includes('"tool_result"')) {
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, `alive-before-line-${index + 1}`), '');
    }
    // `gated`: hold the LAST line back until <dir>/go exists, so the spec decides when it prints.
    if (flags.has('gated') && index === lines.length - 1) {
      while (!existsSync(join(dir, 'go'))) await new Promise((r) => setTimeout(r, 20));
    }
    // Wait for each line to be flushed, so the runner sees lines in separate chunks as it would
    // from a real agent.
    await new Promise((r) => process.stdout.write(`${line}\n`, r));
  }
  writeFileSync(join(dir, 'printed-all'), '');
  // A pause first, so a stop that fires on the last line lands before this marker is written.
  await new Promise((r) => setTimeout(r, 1000));
  writeFileSync(join(dir, 'finished'), '');
  setInterval(() => {}, 1000);
} else if (mode === 'replay') {
  replay(rest[0]);
} else if (mode === 'exit') {
  replay(rest[1]);
  process.stderr.write('fake-cli: failing on purpose\n');
  process.exitCode = Number(rest[0]);
} else if (mode === 'drain-stdin') {
  // Read stdin to its end before replaying: an open, never-closed pipe would hang here.
  await readStdin();
  replay(rest[0]);
} else if (mode === 'garbage') {
  process.stdout.write('this is not a transcript\n{"type":"assistant"\n');
} else if (mode === 'hang') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  // Our own pid first, so a reader that finds the grandchild's file can rely on this one.
  writeFileSync(`${rest[0]}.self`, String(process.pid));
  writeFileSync(rest[0], String(grandchild.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'hang-holding-pipes') {
  // A grandchild in its OWN process group that inherits our stdout and stderr: the tree kill's
  // negative pid does not reach it, it keeps the pipes open, and the runner never sees 'close'.
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  grandchild.unref();
  writeFileSync(rest[0], String(grandchild.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'record') {
  const [outfile, transcript, promptArg] = rest;
  const prompt = rest.length >= 3 ? promptArg : await readStdin();
  writeFileSync(outfile, prompt, 'utf8');
  replay(transcript);
} else {
  process.stderr.write(`fake-cli: unknown mode ${mode}\n`);
  process.exitCode = 64;
}
