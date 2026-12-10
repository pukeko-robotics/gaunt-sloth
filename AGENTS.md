# Gaunt Sloth Internal Development Guidelines

This file provides guidance to any AI coding agent (Claude Code, Cursor, etc.) working with this repository.

## Technologies Used

NodeJS · Typescript · Vitest for tests · LangChain and LangGraph · Ink for the terminal UI · Zod
for schemas.

**No version numbers here on purpose — `package.json` is the source of truth.**

Where to look, since a monorepo makes it less obvious than one file:

- **Node**: the `engines` field. **Vitest / Typescript / lint + format**: the root `package.json`.
- **Everything else**: `packages/*/package.json` — the runtime deps live per package (LangChain
  across several, Ink only in the app).
- **When the exact version matters, read the installed package, not the declared range.**
  `pnpm-workspace.yaml` carries `overrides` that deliberately override what a package asks for, so
  the range in a `package.json` is not always what resolves.

## Core Development Principles

Vendor and system abstractions and wrappers should be used in most cases.

### Documentation

Docs in this repo are **normative**: they state what is true and what to do now. They are not a
changelog. `README.md` especially is the face of the project, not a memorial.

Do not write what a value used to be, when it changed, which ticket changed it, or how a bug came
to be found. Avoid "previously…", "this used to…", "as of `<date>`…", and incident retellings.

Keep the *operative* reason a rule exists — the one that stops someone quietly reverting it — and
drop the narrative around it. History belongs in the commit message, the release notes (see
[Release Notes](#release-notes)) and the issue tracker. When one change both fixes something and
updates a doc: the corrected statement goes in the doc, the story goes in the commit message.

### UX / TUI guidelines

Any change to the terminal UI (`packages/app/src/tui/`) or user-facing CLI feedback must follow
the **[TUI / CLI UX Guidelines](maintenance/ux-guidelines.md)** — the code-grounded ruleset for command
notices, `/clear` behaviour, tool-call panels, markdown, layout, the keyboard model, and colour
semantics. It implements Project TAKAHĒ's cross-surface Design Language (the `DL-n` principles).
When you add or change a user-facing behaviour, cite the DL principle it serves and update that doc.

### Imports

Project uses import alias with `#src/*.js` pointing to `src/` and after build resolving to generated `dist/`.
Please abstain from using relative imports, only use them when no other choices are available
(currently the only exception is entry point cli.js)

### Architecture and Flow

- Make sure proper separation of LangChain components (LLMs, chains, agents, tools)
- Check for clear data flow between components
- Ensure proper state management in LangGraph workflows
- Validate error handling and fallback mechanisms

### Security

- Make sure API key handling and environment variables
- Make sure no personal data is present in code
- **Make sure that API keys are NOT accidentally included into diff.**
- Check for proper input sanitization
- Verify output validation and sanitization

### Committing

**Write the commit message to a file and commit with `git commit -F <file>` — never `git commit
-m`.** This is a hard safety rule, not a style preference. Inside double quotes bash treats a
backtick or `$(…)` as **shell command substitution**, so a message that quotes code the way ordinary
prose does is *executed* before git ever runs; that failure has already destroyed a working tree on
a developer machine. A file path carries no shell metacharacters, so with `-F` no part of the
message can reach a shell — and multi-paragraph bodies, quotes and trailers survive with no
escaping.

- **Create the message file with your file-write tool** — never `echo "..." > msg.txt` and never a
  heredoc of any kind. Both put the identical prose back into a shell argument one layer up, which is
  where this hazard silently returns: an unquoted heredoc substitutes like double quotes, and a
  quoted one closes early at any line of the prose equal to its delimiter.
- Messages are plain English: what changed and why. No code, no shell commands, no backticks, no
  markup.
- The same applies to any long prose on a command line — prefer `gh pr create --body-file` and
  `gh release create --notes-file` over `--body` / `--notes`.

### Output

Use [consoleUtils.ts](packages/core/src/utils/consoleUtils.ts) to output to users.
Do not use console.log directly.

One exception: `writeDeferredExitOutput` in `packages/app/src/tui/tuiSessionModule.tsx` writes the
TUI's must-survive-the-exit blocks straight to `systemUtils`' stdout, because every `consoleUtils`
helper is gated on the console level while the in-frame TUI notice that text is the twin of is not —
so the gate would drop the surviving line for a user who had turned the console quiet. The reasoning
is kept at the call site.

### System

Use [systemUtils.ts](packages/core/src/utils/systemUtils.ts) to access system variables and functions such as
process.env, process.stdout, etc.

### LLM

Use [llmUtils.ts](packages/core/src/utils/llmUtils.ts) to access LLM.

### Middleware

Starting with v1.0.0, Gaunt Sloth uses LangChain middleware pattern instead of hooks.

Middleware provides hooks to intercept and control agent execution at critical points:
- `beforeModel`: Called before model invocation
- `afterModel`: Called after model response
- `beforeAgent`: Called before agent initialization
- `afterAgent`: Called after agent completion
- `wrapModelCall`: Wrap model calls with full control
- `wrapToolCall`: Wrap tool calls with full control

**Predefined Middleware:**
- `anthropic-prompt-caching`: Reduces API costs by caching prompts (Anthropic only)
- `summarization`: Condenses conversation history when approaching token limits

**Configuration:**
- Middleware is configured in the `middleware` array in config
- JSON configs support predefined middleware (string or config object)
- JS configs support both predefined and custom middleware objects

**Implementation:**
- Middleware registry is in [packages/agent/src/middleware/registry.ts](packages/agent/src/middleware/registry.ts)
- Middleware types are in [packages/agent/src/middleware/types.ts](packages/agent/src/middleware/types.ts)
- Provider-specific middleware can be auto-injected via `postProcessJsonConfig()` in preset files

### AG-UI Server (`@gaunt-sloth/agent`)

`startAgUiServer()` ([packages/agent/src/modules/apiAgUiModule.ts](packages/agent/src/modules/apiAgUiModule.ts))
exposes the agent over the AG-UI protocol at `POST /agents/:agentId/run`,
streaming typed SSE events, and declares what it can do at
`GET /agents/:agentId/capabilities` — also served at `/agents/:agentId/run/capabilities`, the path
an ag-ui client derives from its run URL, from the same handler so the two cannot diverge.

**The capability declaration is derived, never written by hand**
([agUiCapabilities.ts](packages/agent/src/modules/agUiCapabilities.ts)): the tool list comes from the
agent's own advertised inventory, the identity from the package manifest, and the event-driven
categories from the set of events the run path emits, which a spec holds equal to the run path's
actual emission sites. A literal capability block is correct the day it is written and silently
wrong from the first change to what it describes. **Absent means undeclared, not unsupported** — the
same file carries why `humanInTheLoop` is absent rather than `false`, and why
`identity.metadata.model` is omitted rather than nulled when no model resolved. Read it before
adding a category or filling one in.

**The endpoint is unauthenticated, so the bind is the only thing limiting who
can run the agent.** It defaults to IPv4 loopback and widens only on an explicit
`--host` / `commands.api.host`. Everything the server says about that — the
banner's address and which reachability sentence it prints — is
read off `server.address()` once the socket is bound, never off the value that
was requested: a message describing an intention rather than the mechanism is
worse than none, because it converts an unexamined risk into an
examined-and-dismissed one. Keep any new startup output on that footing.

Request handling:
- A request carrying `forwardedProps.command.resume` resumes a graph suspended
  by `interrupt()` (client-fulfilled tools); otherwise it starts a fresh run.
- The client is the source of truth for history: it sends the full message list
  every turn. Replayed client messages carry no id the checkpoint recognises, so
  `add_messages` cannot reconcile them — it mints an id and appends. A fresh run
  therefore rotates to a new checkpoint thread, making the replayed history the
  sole history; only a resume stays on the suspended graph's thread. Never key
  the checkpoint on the client's `threadId` directly: replaying a history that
  contains a tool result onto its own previous checkpoint duplicates that result
  under one `tool_use` id, which providers reject and which bricks the thread.

**Be defensive when converting client messages.** A single malformed message
must never abort a run — because it is part of the persisted history, it would
otherwise poison every subsequent turn on the thread. In particular, tool-call
`arguments` strings are parsed via `parseToolArguments()`, not raw `JSON.parse`:
local models (Ollama/Gemma) do not honor `disable_parallel_tool_use`, and their
streamed delta reassembly can concatenate sibling calls' argument buffers into
invalid JSON such as `{}{}` or `{"steps":3}{}`. The parser recovers the first
complete JSON value, warns via `displayWarning`, and falls back to `{}`. Keep
new client-message parsing on this resilient path.

## Tool Use

Precedence for your tool use:
1. Your built-in tools (e.g. Read, Edit, Write, Glob, Grep, etc.)
2. Bash commands that are documented in this file and in README.md
3. Other bash commands

**Examples of what to avoid:**
- ❌ `cat file.txt` → ✅ Use Read tool
- ❌ `grep pattern file.txt` → ✅ Use Grep tool
- ❌ `echo content > file.txt` → ✅ Use Write tool
- ❌ `find . -name "*.js"` → ✅ Use Glob tool

Abstain from using bash commands when you already have a built-in tool,
every time you use a bash command that is not in allow-list, it needs approval and slows down the process.

## Tests and evals

[TESTING.md](TESTING.md) is the map of every test and eval entry point — what each covers, how to
run it, what it costs, and whether it gates a merge, the release, or nothing. Read it before
deciding where a new test goes. The sections below cover the entry points you will reach for most.

## Integration tests

Running all integration tests (takes ~10 minutes):

```bash
pnpm run it vertexai
```

Command accepts another argument which is a partial file name to filter tests,

for example `pnpm run it vertexai review` will run all tests that contain `review` in the file name.

Faster integration tests have `simple` suffix, which allows running a subset of tests quickly,
this also helps with less intelligent models:

```bash
pnpm run it vertexai xx-small
```

Run multiple integration test patterns:
```bash
pnpm run it vertexai prCommand reviewCommand
```

### Local real-LLM smoke gate (ollama)

Before merging a change to the **agent runtime, the provider layer, or the CLI verbs**, run the
whole-agent functional gate:

```bash
pnpm run it ollama xx-small
```

It runs the **`xx-small` integration-test tier** — the `ask`/`exec`/`code`/`review`/`pr` verbs plus a
marker/synthesis smoke — driving the **real `gth` CLI** against a **local ollama model** (`gemma4:12b`
by default, overridable via `OLLAMA_IT_MODEL`). Each marker case asserts the verb runs, calls a tool,
and **synthesizes** the planted marker from the tool result (a permanent decoy-marker case proves that
check bites), catching whole-agent regressions the unit suite can't — the GS2-59 class: gemma-over-
ollama returned empty content on the post-tool turn while every unit test stayed green. It is
**local-GPU-only** and **SKIPs (exit 0)** when ollama is absent, so it is safe to run anywhere; it is
deliberately **not** in CI. Model is an independent axis (`OLLAMA_IT_MODEL=gemma4:31b …`); see
[`packages/app/integration-tests/README.md`](packages/app/integration-tests/README.md#test-tiers-model-size-floor).

### TUI PTY e2e gate (it-tui)

Before merging a change that touches the **Ink TUI** (`packages/app/src/tui/**`, its slash
commands, or the PTY e2e fixtures/tests), run the terminal-level end-to-end suite:

```bash
pnpm run it-tui
```

It drives the **real `gth chat --tui` binary in a pseudo-terminal** (`@microsoft/tui-test`,
`packages/app/tui-e2e/`), fed by the deterministic fixture agent, so it is **hermetic and key-free**
(no live model / API key) and catches TUI rendering / input / slash-command regressions the unit
suite can't — e.g. a slash-command notice whose exact wording no unit test asserts (the [TUI-C28]
class: the GS2-47 redact-by-default rewrite silently broke the `/debug-dump` e2e). It runs the same
on Linux, macOS **and Windows**, and **Windows is a first-class cell**: `os.homedir()` reads
`%USERPROFILE%` there and path separators / CRLF differ, so a change that is green locally can still
fail on Windows — the Windows cell can only be proven by the CI run, not a local run.

Unlike the ollama smoke, this one **is** in CI: it is a **release gate** (`release.yml` calls the
reusable `tui-e2e.yml` over the full Linux + macOS + Windows matrix, and `release` cannot publish
until it is green), and it is hand-dispatchable against any branch for verification:

```bash
gh workflow run tui-e2e.yml --ref <branch>   # then read the Windows cell in the run
```

Run it locally before merge; do not trust a "green" claim you did not run — re-run it yourself
(the QA-7 lesson), and treat the Windows cell as a CI result you observe, not one you assert.

### Building and Testing

```bash
# Build the project
pnpm run build

# Run tests
pnpm test

# Run linting
pnpm run lint

# Auto-fix simple lint issues
pnpm run lint-n-fix

# Format code
pnpm run format

# Check the docs (needs a build first; a CI step of test-and-lint). Two checks: the package blocks
# generated into README.md and AGENTS.md must agree with the package manifests, then the site is
# rendered. `pnpm typedoc` alone exits 0 with hundreds of warnings — this is what turns a broken
# anchor, or any warning the committed baseline does not account for, red. Report BOTH of the
# render's numbers: the summary is "0 errors and N warnings", and calling that "docs:check 0" hides
# a new warning. Regenerate the package blocks with: node scripts/sync-package-docs.mjs --write
pnpm run docs:check

# Install globally for development
pnpm install -g ./
```

## Release Notes

The notes for the release in development live in `release-notes/next.md`.
[release-notes/RELEASE-NOTES-HOWTO.md](release-notes/RELEASE-NOTES-HOWTO.md) is the full guide; the
essentials are here.

### Writing Release Notes

1. **Every user-facing change adds a bullet to `release-notes/next.md` before it merges** — part of
   the pre-merge routine, beside the checks and reviews, not necessarily the same commit. Internal
   work (refactors, tests, CI, docs-only changes) adds nothing. Whoever merges makes sure it is there
2. **Title format**: the file opens with `# v{version}` — the version alone. A descriptive suffix, as
   in `# v2.0.0-beta.2 The Alignment Check`, is earned by a release carrying a new feature or a
   change that is big **to someone using the tool**; work that was significant to the project and is
   a non-event for a user keeps the flat heading
3. **Length**: one short bullet per change; most releases end at three to seven lines. When
   something genuinely important ships, one or two paragraphs for that feature is enough
4. **Style**: Keep language dry and factual, not excited or marketing-oriented
5. **Links**: every link is a full `https://` URL pinned to that release's own tag. **Neither
   relative form works in both places a notes file is read.** On the Release page GitHub prepends
   `blob/<tag>/` and normalizes, so `../docs/COMMANDS.md` climbs past the tag and becomes
   `blob/docs/COMMANDS.md` — a branch that does not exist. In the repo-file view the base is
   `release-notes/`, so `docs/COMMANDS.md` means `release-notes/docs/COMMANDS.md`, which is not
   there. Each form is dead exactly where the other works; only an absolute URL survives both. See
   [release-notes/RELEASE-NOTES-HOWTO.md](release-notes/RELEASE-NOTES-HOWTO.md)
6. **Hand-written notes for a big release** are written by rewriting `next.md`, never as a separate
   `v<version>.md`

**The release pipeline publishes `next.md`.** `scripts/release-notes-for.mjs` reads it: the `#`
heading becomes the GitHub Release title and the rest becomes its body. With no `next.md`, or
nothing under its heading, the Release ships with a **blank body** — nothing is synthesised to fill
it. **After the publish, the post-bump archives it** as `v` + the shipped version with every dot
replaced by an underscore + `.md` (`2.0.0-beta.3` → `v2_0_0-beta_3.md`) and opens a fresh `next.md`
for the next version, in the same commit as the bump. **Nothing merges while a release is running**,
or its bullet is archived under the version that just shipped.

A dispatch that would ship blank says so before it publishes: `validate-inputs`, the release run's
first job, runs `scripts/release-notes-preflight.mjs`, which warns when `next.md` is missing or
empty, or its heading names another version. It never fails the run — a missing prose file must not
stop a shipping fix — so the warning is information the dispatcher acts on, not a gate.

### Structure

A short file needs no headings at all — bullets under the H1 are enough, and most releases end
there. A release large enough to sort uses the sections that apply, and only those:

- **New Features**: Major functionality additions
- **Potentially Breaking Changes**: Changes that might require user action
- **Bug Fixes**: Resolved issues
- **Improvements**: Refactoring, performance, architecture improvements
- **Maintenance**: Dependency updates, minor fixes

### Guidelines

- Focus on user-facing changes and impacts
- Omit internal implementation details like specific test counts or documentation updates unless relevant
- Use concrete examples where helpful
- For breaking changes, explain what users need to do
- Reference examples: `v2_0_0-beta_3.md` for the usual short shape, `v2_0_0-beta_2.md` for a release
  big enough to need sections

### Example Structure

```markdown
# v2.0.0-beta.3

- One line per change, from the user's side of it.
- A second change.
```

A release carrying a new feature, sorted into sections:

```markdown
# v1.1.0 Custom Tools

## New Features
- **Custom Tools Configuration:** Description of the feature...

## Potentially Breaking Changes
- Removed unused configuration property...

## Improvements
- Architectural changes that benefit users...
```

## Codebase Architecture

Gaunt Sloth is a command line AI assistant for software developers, primarily focused on code reviews and question answering.

### High-Level Structure

1. **Commands**: The CLI exposes dedicated commands for each workflow:
   - `askCommand`: Q&A against supplied files, diffs, or providers
   - `reviewCommand`: General diff reviews (stdin, files, providers)
   - `prCommand`: Review GitHub pull requests with optional requirements ingestion
   - `chatCommand`: Starts an interactive chat session (default command)
   - `codeCommand`: Interactive coding session with full workspace FS access
   - `initCommand`: Bootstraps `.gsloth.config.*` for a chosen provider

2. **Modules**:
   - `questionAnsweringModule`: Builds prompts and orchestrates Q&A runs
   - `reviewModule`: Handles diff/pr reviews and requirement stitching
   - `interactiveSessionModule`: Powers chat/code sessions via `createInteractiveSession`

3. **LLM Providers**: Via LangChain the tool works with:
   - Anthropic (Claude), Google Vertex AI (Gemini), Google AI Studio, Groq
   - DeepSeek, OpenAI & OpenAI-compatible (e.g., OpenRouter, or YourProviderAPI at a custom base URL)
   - xAI and any other provider configured through JS configs

4. **Content Providers / Inputs**:
   - `file`: Reads local project files
   - `text`: Passes literal strings/stdin
   - `ghPrDiffProvider`: Uses GitHub CLI to fetch PR diffs
   - `ghIssueProvider`: Pulls GitHub issue descriptions
   - `jiraIssueProvider`: Jira REST API (PAT)
   - `jiraIssueLegacyProvider`: Jira REST API v2 with legacy tokens

### Configuration System

- Configurations are stored in `.gsloth.config.js`, `.gsloth.config.json`, or `.gsloth.config.mjs`
- Guidelines are in `.gsloth.guidelines.md`
- Output files are saved to project root or `.gsloth/` directory if it exists
- Environment variables can be used for API keys (e.g., `ANTHROPIC_API_KEY`, `GROQ_API_KEY`)

## Important Architectural Concepts

1. **Command Pattern**: Commands are separated into module and handler code
2. **Provider Pattern**: Abstract interfaces for fetching content
3. **Configuration-driven**: Heavy use of configuration files
4. **Output Persistence**: Outputs can be saved to local files (opt-in via `writeOutputToFile`; off by default)
5. **Integration**: GitHub CLI and Jira integration for PR reviews

## Testing (Important)

Tests are located in `spec/`. Integration tests are located in `integration-tests/`.

- In spec files never import mocked files themselves, mock them, and a tested file should import them.
- Always import the tested file dynamically within the test.
- Mocks are hoisted, so it is better to simply place them at the top of the file to avoid confusion.
- Make sure that beforeEach is always present and always calls vi.resetAllMocks(); as a first thing.
- Create variables with vi.fn() without adding implementations to them, then apply these functions with vi.mock outside
  of the describe.
- Apply mock implementations and return values to mocks within individual tests.
- When mock implementations are common for all test cases, apply them in beforeEach.
- Make sure test actually testing a function, rather than simply testing the mock.

### Which specifier to mock (`#src/…` vs `@gaunt-sloth/<pkg>/…`)

`vi.mock` keys on the **resolved module**, not on the string. Both spellings are in use across the
suites and **either is correct for a module exactly one package owns** — `resolveWorkspaceImports`
in the root `vitest.config.ts` maps them onto the same source file, so a spec outside `core` that
mocks `@gaunt-sloth/core/utils/systemUtils.js` does intercept what `core`'s own
`#src/utils/systemUtils.js` import resolves to. There is deliberately no single canonical spelling:
`#src/…` is the in-package self-import (the one `tsc` honours at build time), `@gaunt-sloth/<pkg>/…`
names a package explicitly, and both are wanted.

**The convergence holds only while one package owns that relative path.** Where two own it the
spellings resolve to different modules on purpose, `#src/…` following the importer's own package and
`@gaunt-sloth/<pkg>/…` following the package named. On those paths pick the spelling that names the
module you mean, and do not assume a mock on one reaches the other. The shared paths at the time of
writing were `commands/commandUtils.ts`, `utils/fileUtils.ts`, `core/debugCapture.ts` and
`index.ts` — treat that as an illustration rather than a list to trust, since a second owner can be
added at any time and nothing reds when one is. The resolver is the authority; if it matters, check
which packages ship the path.

The invariant is pinned mechanically, so this cannot rot silently: the resolver-level cells live in
`packages/app/spec/resolveWorkspaceImports.spec.ts` and the end-to-end one in
`packages/app/spec/mockSpecifierIdentityGate.spec.ts`. If the resolver ever stopped normalising the
two spellings, every outside-`core` spec mocking a package specifier would keep passing while
asserting on a stub production never writes to — an assertion that cannot fail — and those cells are
the only thing that would notice.

Example test

```typescript
import {beforeEach, describe, expect, it, vi} from 'vitest';

const consoleUtilsMock = {
    display: vi.fn(),
    displayError: vi.fn(),
    displayInfo: vi.fn(),
    displayWarning: vi.fn(),
    displaySuccess: vi.fn(),
    displayDebug: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const fsUtilsMock = {
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
};
vi.mock('node:fs', () => fsUtilsMock);

describe('specialUtil', () => {
    beforeEach(() => {
        vi.resetAllMocks(); // Always reset all mocks in beforeEach

        // Set up default mock values
        fsUtilsMock.existsSync.mockImplementation(() => true);
    });

    it('specialFunction should eventually write test contents to a file', async () => {
        fsUtilsMock.readFileSync.mockImplementation((path: string) => {
            if (path.includes('inputFile.txt')) return 'TEST CONTENT';
            return '';
        });

        const {specialFunction} = await import('#src/specialUtil.js'); // Always import tested file within the test

        // Function under test
        specialFunction();

        expect(fsUtilsMock.writeFileSync).toHaveBeenCalledWith('outputFile.txt', 'TEST CONTENT\nEXTRA CONTENT');
        expect(consoleUtilsMock.displayDebug).not.toHaveBeenCalled();
        expect(consoleUtilsMock.displayWarning).not.toHaveBeenCalled();
        expect(consoleUtilsMock.display).not.toHaveBeenCalled();
        expect(consoleUtilsMock.displayError).not.toHaveBeenCalled();
        expect(consoleUtilsMock.displayInfo).not.toHaveBeenCalled();
        expect(consoleUtilsMock.displaySuccess).toHaveBeenCalledWith('Successfully transferred to outputFile.txt');
    });
});
```

When mocking class constructors follow this pattern:

```javascript
// With export default
const gthFileSystemToolkitGetToolsMock = vi.fn();
vi.mock('#src/tools/GthFileSystemToolkit.js', () => {
    const GthFileSystemToolkit = vi.fn();
    GthFileSystemToolkit.prototype.getTools = gthFileSystemToolkitGetToolsMock;
    return {
        default: GthFileSystemToolkit,
    };
});

// With named exports
const otherToolkitMock = vi.fn();
vi.mock('#src/tools/OtherToolkit.js', () => {
    const OtherToolkit = vi.fn();
    OtherToolkit.prototype.getTools = otherToolkitMock;
    return {
        OtherToolkit,
    };
});
```

### Configs in tests

When you create incomplete configs please cast them as Partial,
for example `Partial<RawGthConfig>`
and later cast them to RawGthConfig when providing them as argument to function
which expects full interface. Even better option is to provide all properties.

## Releasing the Packages

<!-- BEGIN GENERATED locked-packages -->

<!-- Written from packages/*/package.json by scripts/sync-package-docs.mjs. Do not edit between
     the markers by hand: change a manifest, or that script, then run
     node scripts/sync-package-docs.mjs --write -->

Five of the seven packages are version-locked and released together — the scoped
set `@gaunt-sloth/{agent,batch,core,review}` plus the fat `gaunt-sloth` CLI (dir
`packages/app`). The `@gaunt-sloth/eval-reporter-junit` and
`@gaunt-sloth/eval-reporter-teamcity` plugins are versioned on their own track
and are deliberately not part of that set.

<!-- END GENERATED locked-packages -->

`packages/core/package.json` is the version source of truth and the others are
kept in lockstep.

Releases run through a single manually-dispatched GitHub Actions pipeline
(`.github/workflows/release.yml`, `workflow_dispatch`) that gates on lint+unit,
then on four parallel gates it cannot publish without — integration tests,
platform integration tests, the TUI PTY e2e matrix, and the eval suite.
It follows versioning Model B — **ship the version currently in
`packages/core/package.json`, then post-bump `main` to the next version** — so
the dispatch inputs (`bump`/`preid`/`explicit_version`) describe the *next*
version, not the one being published.

### The version in the repo has NOT been published

**It is what the next dispatch will ship.** Post-bump means the pipeline
publishes the current number and only then writes the following one into
`main`, so the number you read on `main` is always one release *ahead* of the
registry. Reason from that in both directions:

- **The newest version on npm is one step behind the repo.** A change that is
  merged and sitting on `main` is absent from every install elsewhere until a
  dispatch runs. `npm view gaunt-sloth versions` is the only answer to "what
  shipped"; `package.json` never is.
- **A version number on `main` is not evidence a release carrying it exists.**
  Do not describe it as released, do not tell a user to install it, and do not
  bump it by hand to make a change look shipped — the post-bump commit belongs
  to the pipeline, and a hand bump just skips a version.

**A prerelease channel switch costs no extra dispatch, and does not half-ship
the new channel.** `preid` is chosen on the dispatch that ships the *previous*
channel's last version, so the post-bump leaves that channel's `.0` — say
`2.0.0-beta.0` — staged on `main`, unpublished. **The next dispatch is that
channel's FIRST release, not a second one.** Until it runs, nothing on the new
channel has shipped and the dist-tag does not exist.

Don't drive the publish steps (`release:bump`, `release:publish`, etc.) by hand;
use the pipeline. For the full procedure see
[maintenance/RELEASE-HOWTO.md](./maintenance/RELEASE-HOWTO.md).

## Development Workflow

Please follow this workflow:

- Analyze requirements.
- Develop changes.
- Make sure all tests pass `pnpm run test` and fix if possible.
    - Request relevant documentation if some of the test failures are unclear.
- Once all tests are green check lint with `pnpm run lint`.
    - If any lint failures are present try fixing them with `pnpm run lint-n-fix`.
    - If autofix didn't help, try fixing them yourself.
    - Prefer testing all user outputs, including testing the absence of unexpected outputs.
