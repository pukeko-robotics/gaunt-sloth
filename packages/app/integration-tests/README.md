# Gaunt Sloth Integration Tests

This directory contains integration tests for the Gaunt Sloth CLI tool.

## Directory Structure

```
integration-tests/
├── workdir/                      # Test working directory (all tests run here)
│   ├── .gsloth.config.json      # Config copied by setup-config.js
│   ├── .gsloth.guidelines.md    # Test guidelines
│   ├── .gsloth.review.md        # Test review config
│   ├── .aiignore                 # Aiignore patterns for tests
│   ├── glob-aiignore/            # Fixture pair for the .aiignore glob case; both files asserted
│   ├── filewithgoodcode.js      # Test data: good code example
│   ├── filewithbadcode.js       # Test data: bad code example
│   ├── image.png, image2.png    # Test data: binary images
│   └── gth_*.md                  # Session files (created during tests)
├── workdir-with-profiles/       # Profile tests working directory
├── configs/                      # Config templates for different providers
├── support/                      # Test helper utilities
│   ├── cliUnderTest.mjs         # Resolves the CLI these tests spawn (read this before adding one)
│   ├── commandRunner.ts         # Helpers to run the CLI: runGth and friends
│   ├── outputChecker.ts         # Helper to verify output content
│   └── reviewScoreExtractor.ts  # Helper to extract review scores
├── setup-config.js              # Setup script (copies config to workdir)
└── *.it.ts                       # Integration test files
```

**Important**: All integration tests (except profile tests) run from `workdir/` as their working directory. Test data and configuration files should only be placed in `workdir/`, not in the integration-tests root.

## Test tiers (model-size floor)

A test's filename carries a **tier** — the *smallest model class expected to pass it*, i.e. its
complexity floor. The tier is **orthogonal to the model you run it against**: it only selects *which*
tests run; the *model* is chosen by the provider config. Any provider can run any tier — a frontier
model trivially passes the easy tiers.

- **`*.xx-small.it.ts`** — passes on a small local model (gemma via ollama). The fast, free iteration
  loop; also the local pre-merge gate. Cheap, few tokens, CI-matrix-able.
- **`*.small.it.ts`** — needs a stronger cheap model (gpt-oss-120b, e.g. the `groq` config).
  *Reserved — no existing test carries it yet.*
- **untagged `*.it.ts`** — frontier tests that need a full cloud model.

Selection is a plain vitest filename-substring filter, and the tier names nest (`xx-small` is a
substring of `small`), so a filter runs *that tier and everything cheaper*:

```bash
pnpm run it ollama xx-small     # the local-gemma fast loop (see "Local ollama" below)
pnpm run it groq small          # runs small + xx-small on gpt-oss-120b
pnpm run it anthropic           # no filter → everything, including frontier
```

An `x-small` tier (a mid model such as gemma-31b) can be reintroduced the day a test needs a floor
*between* xx-small and small — nothing does today, so the scale stays at two named tiers.

### Config names are file names, not provider types

The argument after `pnpm run it` names a file in `configs/`, so one provider can have several
entries pinning different models — `google-genai` and `google-genai-flash-lite`, `vertexai` and
`vertexai-preview`. Any new name must be added to `setup-config.js`'s `validConfigs`, which
exits 1 on an unknown name before vitest starts.

### The `openai` config pins the lowest reasoning effort

`configs/openai.gsloth.config.json` sets `llm.reasoning.effort` to `none`, the lowest setting
OpenAI's current models accept (they reject `minimal` with a 400), and it must keep it. On OpenAI's
small reasoning models a strict `json_schema` request whose schema has a nullable inside an array
item can enter an unterminated constrained decode at default effort: the model emits closing
punctuation for ever, no HTTP response is ever produced, and the call dies at whatever budget the
caller set. It is probabilistic, so it reads as provider flakiness rather than as anything
reproducible. The lowest effort setting is the one measured to avoid it; whether `gpt-6-luna` hangs at
higher effort has not been measured, so do not raise it without measuring.

Reasoning effort is a generation setting: it cannot change the schema that is sent, so it does not
weaken what `structuredOutput.xx-small.it.ts` guards on this provider (a request the API rejects for
leaving an optional key out of `required`). It does apply to **every** openai case, because a config
here is per provider and the openai leg runs unfiltered as `BIG_TEST_PROVIDER`.

### The `openrouter` config prefers the Xiaomi upstream

`configs/openrouter.gsloth.config.json` sets `llm.provider` to
`{ "order": ["xiaomi"], "allow_fallbacks": true }`. OpenRouter serves `xiaomi/mimo-v2.6-flash` from
two upstreams at the same price, Xiaomi and DeepInfra, and without a preference it may pick
DeepInfra's shared pool. That pool rejects requests with HTTP 429 (`engine_overloaded`,
"temporarily rate-limited upstream") when it is busy, and the release pipeline's platforms job runs
four openrouter cells at once, so a busy pool fails every attempt of every case on several cells
together. Retrying does not help, because the pool stays busy for longer than a test's retries last.

The preference is routing only: the model, and therefore what each case exercises, is unchanged.
Fallbacks stay on, so a Xiaomi outage falls back to DeepInfra rather than failing outright. If the
model changes, re-check which upstreams serve it before keeping this block.

### Two kinds of test live here

Most tests **spawn the real CLI** through `support/commandRunner.ts` and assert on its output and
exit code. A few instead **call a runtime function directly** against the configured provider, for
code that has no CLI entry point or that a verb only reaches indirectly:

- `providerContract.it.ts` **pins** one vendor's config, because it targets that vendor's contract.
- `structuredOutput.xx-small.it.ts` uses the **ambient** provider — whichever
  `pnpm run it <provider>` selected — so one file exercises every model in every matrix. It skips
  cleanly when the ambient provider's key is absent, and prints a line saying which provider it
  resolved and whether it ran, because a silent skip exits 0 and reads exactly like a pass.

### Local ollama (free, no API key)

`pnpm run it ollama <tier>` drives a **local ollama** model — no API key, runs anywhere ollama is up.
The model is an independent axis via `OLLAMA_IT_MODEL` (default `gemma4:12b`):

```bash
pnpm run it ollama xx-small                              # gemma4:12b
OLLAMA_IT_MODEL=gemma4:31b pnpm run it ollama xx-small   # same tests, a bigger local model
```

If the ollama daemon (or the requested model tag) isn't present, the ollama run **SKIPs and exits 0**
— so it is safe to run on any box, including one without a GPU.

## Running the Tests

To run the integration tests:

1. Make sure you have an Anthropic, VertexAI or Groq API key set in your environment:
   ```
   export ANTHROPIC_API_KEY=your-api-key
   ```

2. Build

  ```
  pnpm run build
  ```

3. Navigate to the project root directory and run:
   ```
   pnpm run it anthropic
   ```

Or `pnpm run it vertexai` or `pnpm run it groq small`, or — free and key-less —
`pnpm run it ollama xx-small` against a local gemma (see "Test tiers" above).

please note if you are on free tier of Groq review and PR tests are likely to fail,
because tokens limit has been hit.

   Or run a specific test file:
   ```
   pnpm run it anthropic askCommand.it.ts
   pnpm run it anthropic reviewCommand.it.ts
   pnpm run it anthropic prCommand.it.ts
   ```

## Working Directory

All integration tests run from the `workdir/` subdirectory as their current working directory. This means:

- Configuration files are loaded from `workdir/.gsloth.config.json`
- Test data files are read from `workdir/`
- Session files (`gth_*.md`) are created in `workdir/`
- File operations in tests are relative to `workdir/`

The `setup-config.js` script automatically copies the selected provider config to `workdir/.gsloth.config.json` before running tests.

## Adding New Tests

When adding new integration tests:

1. **Test code** (`.it.ts` files) goes in the `integration-tests/` root
2. **Test data** files go in `integration-tests/workdir/`
3. Use `runGth()`, `runGthExpectingExitCode()` or `startGth()` from `support/commandRunner.ts`
   without specifying a workdir parameter (it defaults to `workdir/`). Pass only the CLI's own
   arguments — the helpers supply the binary.
4. For profile-specific tests, use `PROFILES_WORKDIR` constant pointing to `workdir-with-profiles/`

### How the CLI under test is resolved

Every spawn runs **this checkout's** `packages/app/cli.js`, resolved by a path anchored on
`support/cliUnderTest.mjs` and started with `process.execPath`. Never spawn the CLI by name: a
package runner resolves a bare name against `node_modules/.bin`, then `PATH`, then the public
registry, so a name can silently reach a globally installed build, or a stranger's package, instead
of the code the branch changed. `packages/app/spec/itHarnessCliUnderTest.spec.ts` fails if such a
launcher appears anywhere in this directory.

The run refuses to start unless the resolved entry point runs and reports the version in
`packages/app/package.json`, and each spawn gets `INIT_CWD` set explicitly to its own working
directory — that is what up-tree config discovery walks from, so it is a contract of the harness
rather than something inherited from whatever launched it.

## Notes

- PR tests require the GitHub CLI to be installed and authenticated
- Some tests use real GitHub PRs and issues for testing
- The tests expect specific responses from the AI based on the content
- Test data files in `workdir/` are used for code review and file operation tests
- Session files created during tests are automatically cleaned up by the next test run
