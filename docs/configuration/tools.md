# Tools

Which tools the agent may use — the built-in toolset, the dev-command and general-purpose shell
tools, and your own custom shell commands — is configured here. This page is part of the
[configuration reference](./index.md); for the interactive approval flow behind the shell tool see
the [shell tool and approvals guide](../guides/shell-tool-and-approvals.md), and for writing your own
tools see the [custom tools guide](../guides/custom-tools.md).

## Turning on the tools the agent may use

Say you want `gth code` to run your test suite when it needs to, and to have a ready-made
`deploy_staging` command it can call. Two knobs cover both: `builtInTools` (the built-in and
dev-command tools) and `customTools` (your own shell commands).

`.gsloth.config.json`:

```json
{
  "llm": { "type": "anthropic", "model": "claude-sonnet-5-5" },
  "customTools": {
    "deploy_staging": {
      "command": "npm run deploy:staging",
      "description": "Deploy the application to staging environment"
    }
  },
  "commands": {
    "code": {
      "filesystem": "all",
      "builtInTools": {
        "gth_checklist": true,
        "run_tests": { "command": "npm test" },
        "run_shell_command": { "detachAfter": 300000 }
      }
    }
  }
}
```

Then start a coding session:

```bash
gth code
```

The agent now has `run_tests` (runs `npm test`), the general-purpose `run_shell_command` (arbitrary
commands, each behind a human-approval prompt — **on by default in `code` mode**, tuned here to hold
the session longer before a command moves to the background), and the `deploy_staging` custom tool. Note the explicit `"gth_checklist": true`:
because a `builtInTools` object **replaces** the default set rather than extending it, any default
you still want must be re-listed.

The rest of this page is the reference for those knobs.

## Built-in Tools (`builtInTools`)

`builtInTools` selects **and configures** which built-in tools the agent loads. It can be set at the
top level or per command (`commands.<command>.builtInTools`); a per-command value replaces the
top-level one. Available tools:

| Tool | Description |
|------|-------------|
| `gth_checklist` | Planning / todo checklist for multi-step work. Renders as a live checkbox panel in the TUI. **Enabled by default.** |
| `gth_grep` | Regex search over file **contents** (ripgrep-backed, with an in-process fallback) — finds where a symbol or string appears, complementing `search_files`, which matches file **names**. Available in every mode; needs no shell approval. **Enabled by default.** Honors `.aiignore` and takes a `fileSet` option — see [Content search (`gth_grep`)](#content-search-gth_grep) below. |
| `gth_web_fetch` | Fetch content from an HTTP/HTTPS URL. |
| `gth_gh_read_file` | Read a whole file from the pull request under review, through the GitHub API. Loaded by `gth pr`, and by any `gth review` whose content source is `github` — from config or from `--content-source github`; needs an authenticated `gh`. **Enabled by default** on those runs. Takes `enabled` and `maxBytes` options — see [GitHub file reads during a PR review](#github-file-reads-during-a-pr-review-gth_gh_read_file) below. |
| `gth_gh_read_file_diff` | Read the diff of one changed file of a pull request too large to show whole. Loaded on the same runs as `gth_gh_read_file`, but only when the pull request's content left files out. **Enabled by default.** Takes `enabled` and `maxBytes` options — see [Per-file diffs on a very large pull request](#per-file-diffs-on-a-very-large-pull-request-gth_gh_read_file_diff) below. |
| `gth_subagent` | Hand a task to one of the subagents declared in [`subagents`](profiles.md#named-profile-subagents-subagents), which runs it in a context of its own and returns only its answer. Loaded whenever `subagents` declares one that is available; nothing to enable. Switch it off with `"gth_subagent": false` — see [How the agent dispatches a subagent](profiles.md#how-the-agent-dispatches-a-subagent-gth_subagent). |
| `gth_status_update` | Print a short status line to the console. |
| `show_a2ui_surface` | (AG-UI) render an A2UI surface in the web client. |
| `run_tests` / `run_lint` / `run_build` / `run_single_test` | Dev-command tools — run the configured shell command. Only active in `code` / `exec` (and `ask --write`). See [Development Tools](#development-tools-configuration). |
| `run_shell_command` | Opt-in general-purpose shell tool (arbitrary commands, human-approved). **On by default in `code` mode.** See [Shell tool](#development-tools-configuration). |

`builtInTools` accepts **two shapes**:

- a **string array** — each named tool is enabled: `["gth_checklist", "gth_web_fetch"]`;
- an **object registry** keyed by tool name, whose values **enable** (`true`), **force-disable**
  (`false`), or **configure** (an object) each tool.

The default is `["gth_checklist", "gth_grep"]`. Setting your own `builtInTools` **replaces** this set
entirely, so re-list any default you want to keep (e.g. `"gth_checklist": true`, `"gth_grep": true`).
Example — add web fetch while keeping the checklist:

```json
{
  "builtInTools": ["gth_checklist", "gth_web_fetch"]
}
```

The object form also carries the dev/shell tool configuration (in 1.x this lived in a separate
per-command `devTools` key, now removed — see [Migration](../MIGRATION.md)). Example — keep the
checklist, add web fetch, configure the test/build commands, and tune the shell:

```json
{
  "builtInTools": {
    "gth_checklist": true,
    "gth_web_fetch": true,
    "run_tests": { "command": "npm test" },
    "run_build": { "command": "npm run build" },
    "run_shell_command": { "detachAfter": 300000 }
  }
}
```

Turn the (code-mode default-on) shell OFF with `{ "run_shell_command": false }`.

> **Note:** because the object form (like the array form) **replaces** the default set, disabling one
> tool (e.g. `{ "run_shell_command": false }`) also drops the defaults (`gth_checklist`, `gth_grep`)
> unless you list them too. To keep them, add `"gth_checklist": true` / `"gth_grep": true` to the
> registry.

### Content search (`gth_grep`)

`gth_grep` is enabled by default. Its `fileSet` option, set through the `builtInTools` registry,
chooses which files it searches:

| `fileSet` | Corpus searched |
|-----------|-----------------|
| `gitignore` (**default**) | Respects `.gitignore` / `.ignore` and skips hidden dot-files (ripgrep's native behavior). |
| `all` | Everything except the noise directories `.git`, `node_modules`, `dist`, `.idea`. |

```json
{
  "builtInTools": {
    "gth_checklist": true,
    "gth_grep": { "fileSet": "all" }
  }
}
```

Disable it with `{ "gth_grep": { "enabled": false } }` (or `{ "gth_grep": false }`).

**Whatever the `fileSet`, `gth_grep` honors [`.aiignore`](./index.md#ai-ignore-aiignore).**
It searches file contents through its own path rather than through the filesystem tools, so it
applies `.aiignore` itself: no result from a file hidden by `.aiignore` is returned, even under
`fileSet: "all"`, and neither is a result from any file inside a directory that `.aiignore` hides.
(`.gitignore` decides what stays out of version control; `.aiignore` decides what the built-in file
tools may disclose — so a tracked, non-ignored file can still be kept out of `gth_grep` results by
`.aiignore`.)

That covers `gth_grep` and the other built-in file tools, and it is the limit of what `.aiignore`
reaches: a shell command is arbitrary code running as you, and reads whatever your account can read.
What the boundary is worth therefore depends on the mode you run in — see
[What `.aiignore` is worth in each mode](./index.md#what-aiignore-is-worth-in-each-mode).

### GitHub file reads during a PR review (`gth_gh_read_file`)

A large pull request arrives as a truncated diff, which leaves the reviewer judging a hunk whose
surrounding file it cannot see. `gth_gh_read_file` closes that gap: the review agent asks for one
repository-relative path and gets the whole file back, fetched from the pull request's own head
repository and ref through the GitHub API using the authenticated `gh` CLI that `gth pr` already
requires. It never touches your working copy — which is what makes it safe in a
`pull_request_target` job, where the untrusted head is deliberately not checked out — and when `gh`
is missing or unauthenticated it returns an explanation instead of failing the review.

It is enabled by default on `gth pr`, whose content source is `github`, and on any `gth review`
whose content source is `github` — set by `commands.review.contentSource`, by the root
`contentSource`, or by `--content-source github` on the run itself. The flag outranks both config
layers in both directions, so `gth review --content-source git` in a project whose config selects
`github` loads no GitHub tool: that run reviews a local diff with no pull request behind it. No
other command loads it.

Say your CI review must not call the GitHub contents API at all. Turn it off for `gth pr`:

```json
{
  "commands": {
    "pr": {
      "builtInTools": {
        "gth_gh_read_file": false,
        "gth_checklist": true,
        "gth_grep": true
      }
    }
  }
}
```

`{ "gth_gh_read_file": { "enabled": false } }` disables it the same way, and is the form to use when
the entry also carries `maxBytes`.

`gth_checklist` and `gth_grep` are re-listed because a `builtInTools` object **replaces** the set it
would otherwise inherit rather than extending it. Writing only the one key you meant to change is
the easy mistake here: it silently drops both defaults from your PR reviews. The same rule decides
what a per-command registry inherits — nothing. A root `builtInTools` entry for a tool that
`commands.pr.builtInTools` does not name does not carry over into `pr`; that tool falls back to its
default, which for this one means enabled.

To keep the tool but bound how much of the context window a single call can consume, set `maxBytes`
— the ceiling on the decoded file text, `614400` (600 KiB) by default. It is deliberately generous,
because the tool exists for exactly the case where the diff truncated. A file over the ceiling comes
back cut at it and carries a marker naming the tool and the cap, so the model knows it is reading an
incomplete file rather than reasoning about one it only half received:

```json
{
  "builtInTools": {
    "gth_gh_read_file": { "maxBytes": 200000 },
    "gth_checklist": true,
    "gth_grep": true
  }
}
```

Set at the root like this it applies to both `review` and `pr`. An out-of-range or non-numeric
`maxBytes` falls back to the default.

This tool is also the usual reason to reach for `previewLines`, which is a different knob on a
different layer. Reading a file prints a preview of it into your terminal, and across a large review
that is most of what scrolls past. `previewLines` caps that preview; `0` leaves the call as its
one-line summary, which still names the file that was read:

```json
{
  "builtInTools": {
    "gth_gh_read_file": { "maxBytes": 200000, "previewLines": 0 },
    "gth_checklist": true,
    "gth_grep": true
  }
}
```

One quirk is specific to this tool. Its output opens with a line naming the repository, path and ref
it read, followed by a blank line, so a depth of `1` or `2` is spent entirely on that header and
shows none of the file. The useful settings here are `0` for the one-line summary, or `5` and up for
a few lines of content; a small non-zero depth is not broken, it is the header.

**`maxBytes` caps what the tool returns to the model; `previewLines` caps what is drawn for you.**
Setting `maxBytes` to quieten your terminal truncates the file the review is reasoning about, and
setting `previewLines` to save tokens saves none. See
[tool output preview depth](output.md#tool-output-preview-depth-tooloutputpreviewlines) for the root
default that `previewLines` overrides.

### Per-file diffs on a very large pull request (`gth_gh_read_file_diff`)

When a pull request is too large for the model's context, the review sees the diffs of some files
and only the names of the rest (see
[Large pull requests](content-sources.md#large-pull-requests)). On those runs the review agent also
gets `gth_gh_read_file_diff`: it asks for one changed file's path and gets that file's diff, so it
can look at the changes that matter instead of judging them by name. The content tells the model the
pull request is very large and to read diffs selectively, reaching for `gth_gh_read_file` only when
a diff is not enough context.

The diffs come from the files listing the run already fetched for the pull request, so a read costs
no further GitHub call and needs no extra permission. Any path the pull request lists works,
including one with parentheses or spaces. A path it does not list gets the closest listed matches
back; a file GitHub sends no diff for (a binary file, or a diff too large for GitHub to render) says
so and points at `gth_gh_read_file`. Given a `pattern` instead of a path (a glob such as
`src/**/*.ts`, or a directory prefix such as `packages/core/`), it lists up to 50 matching changed
files with their status and line counts, plus how many matched in total.

A pull request that fits the context never gets this tool, and its content is unchanged.

Turn it off with `{ "gth_gh_read_file_diff": false }`. One answer is capped at the smaller of
`maxBytes` (`102400`, 100 KiB, by default) and a sixteenth of the
[pull request content budget](content-sources.md#large-pull-requests), which is 16000 bytes on a 128k-token window (the window assumed when the model's is unknown). The
window share keeps a few reads beside the pull request content inside what automatic compaction
can hold. A diff over
the cap comes back cut at it, with a marker saying it is incomplete:

```json
{
  "commands": {
    "pr": {
      "builtInTools": {
        "gth_gh_read_file_diff": { "maxBytes": 50000 },
        "gth_checklist": true,
        "gth_grep": true
      }
    }
  }
}
```

## Development Tools Configuration

The `code` / `exec` commands (and `ask --write`) can run development tools, configured under the
unified [`builtInTools`](#built-in-tools-builtintools) registry (in 1.x this was a separate
per-command `devTools` key, now removed — see [Migration](../MIGRATION.md)).

The dev-command tools are defined in `packages/agent/src/tools/GthDevToolkit.ts`; each is configured
with a `{ "command": "…" }` object:

- **run_tests**: Executes the full test suite.
- **run_single_test**: Runs a single test file. The test path must be relative.
- **run_lint**: Runs the linter, potentially with auto-fix.
- **run_build**: Builds the project.

These tools execute the configured shell commands and capture their output.

**Note:** a per-command `builtInTools` object (like the root one) **replaces** the root set entirely,
including the default `gth_checklist` planning tool. List `"gth_checklist": true` explicitly in the
command's registry to keep it (as the examples below do).

Example configuration including dev tools (from .gsloth.config.json):

```json
{
  "llm": {
    "type": "xai",
    "model": "grok-4.7"
  },
  "commands": {
    "code": {
      "filesystem": "all",
      "builtInTools": {
        "gth_checklist": true,
        "run_build": { "command": "npm build" },
        "run_tests": { "command": "npm test" },
        "run_lint": { "command": "npm run lint-n-fix" },
        "run_single_test": { "command": "npm test" }
      }
    }
  }
}
```

Note: For `run_single_test`, the command can include a placeholder like `${testPath}` for the test file path.
Security validations are in place to prevent path traversal or injection.

### General-purpose shell tool (`run_shell_command`)

`run_shell_command` lets the agent run arbitrary shell commands it composes itself. It is **ON by
default in `code` mode** (each invocation still goes through the approvals gate), and OFF in
`exec` / `ask --write` unless enabled. Its `builtInTools` entry carries **execution** settings only:

- `true` / `false` — enable / force-disable (an object without `enabled` also defaults ON in `code`).
- `detachAfter` — how long one command may hold the session, in **milliseconds** (default `120000`).
  A command still running then moves to the background and the agent gets its turn back.
- `unattendedTimeout` — in an unattended run (`gth exec` and other one-shot runs), how long a
  command started without its own `timeoutMs` may live, in milliseconds (default `600000`).
- `maxOutputBytes` — byte budget for the captured output returned to the model (default `100000`).

Both time keys live on the `run_shell_command` entry and govern **all five** tools:
`run_shell_command` and the fixed `run_*` commands.

**A long command moves to the background; it is not killed.** When a command is still running at
`detachAfter`, the call returns the output so far and a handle such as `bg-1`. The command keeps
running and the agent carries on. When the command ends, gaunt-sloth tells the agent with a
labelled harness notice that carries the command's output. The agent does not need to wait or poll.
It has two tools for a running command:

- `read_background_output` returns the output since its last read.
- `stop_background_command` ends the command and its whole process tree.

**The agent decides when a command is killed.** Every tool in this group takes two optional
arguments:

- `background: true` starts the command in the background at once. Use it for a dev server or a
  watcher.
- `timeoutMs` kills the command that many milliseconds after it started, in the foreground or in
  the background. It has no ceiling.

A command that finishes before `detachAfter` returns exactly what it always has.

A killed command says that gaunt-sloth killed it and why, and reads differently from a command that
exited non-zero. That way the agent does not read a kill as a broken command and retry it unchanged.

**Nothing outlives the session.** Ending the session or running `/clear` kills every background
command, with its process tree.

**Where it applies:**

| Surface | A background command's end |
|---|---|
| `gth code` (TUI) | starts a new turn for the agent if it has stopped |
| readline chat | is shown at once; the agent sees it with your next message |
| `gth exec` and other one-shot runs | the run stays open until every background command ends, and each end gives the agent a turn |
| ACP, AG-UI, `review` / `pr`, multi-turn eval | nothing runs in the background: `background: true` and a `timeoutMs` above `detachAfter` are refused, and a command is killed at `detachAfter`. Raise `detachAfter` if a command here needs longer |

In an unattended run nobody is there to stop a forgotten dev server, so a command without
`timeoutMs` is killed at `unattendedTimeout`. The kill notice names that setting. An explicit
`timeoutMs` always wins, even past `unattendedTimeout`.

**Working directory (`cwd`).** `run_shell_command` takes an optional `cwd` argument so the agent
can run commands in a specific subdirectory (such as a workspace package) without composing
`cd <dir> && <cmd>`. A relative path resolves against the session working directory, and all paths
are realpath-resolved. A directory that does not exist or is not a directory is refused immediately
without running anything. Inside the project, existing grants for the command apply across any
subdirectory. An out-of-project directory (including `..` traversal, external absolute paths, or
symlinks pointing outside) always requires confirmation at `manual`, `write`, `assisted`, and `auto`
rungs, even if a matching grant exists; only `bypass` runs without prompting. `approvals.allow`
entries and saved grants do not apply outside the project, so where there is nobody to ask such a
command stops the run whatever it is rated, and adding an allow entry will not change that. The
stop names the working directory and the project directory. To run such a command, run it in a
session where a person can confirm it, or use `bypass` as a last resort. Unlike `timeoutMs`,
the fixed `run_*` commands do not accept `cwd` because they are configured statically at the
project root.

**Who may run a command is configured separately**, in the top-level [`approvals`](#approvals)
setting — not here. So is **what a command's environment contains**: by default it inherits your
credentials, and [`commandEnv`](#a-spawned-commands-environment-commandenv) turns scrubbing on.

```json
{
  "commands": {
    "code": {
      "filesystem": "all",
      "builtInTools": {
        "gth_checklist": true,
        "run_shell_command": {
          "detachAfter": 300000,
          "unattendedTimeout": 900000,
          "maxOutputBytes": 200000
        }
      }
    }
  }
}
```

### `approvals`

Approvals are a **top-level** key (settable per command as `commands.<cmd>.approvals`, which
overrides only the fields it names: `mode`, `rater`, `alignmentChecker`, `raterTimeoutMs` and
`allow` replace the root's, while `deny` and `escalate` add to it rather than replacing it — a
command may narrow what runs unprompted, never widen what is prohibited). It takes one of five mode
names — `manual`, `write`,
`assisted` (the default), `auto`, `bypass` — either on its own or as `mode` inside an object
carrying the extras. See
[Migration](../MIGRATION.md#i-approvals-and-the-auto-rater-hard) for the retired keys.

- `mode` — the approvals mode. Defaults to `assisted` in every context, interactive or not. What changes
  without a human is what an escalation *does* (it exits non-zero rather than prompting), not which
  mode the session starts on.
- `rater` — the **name** of an identity profile whose model rates, instead of the session model. A
  name that does not resolve is a config error. Only consulted at `assisted` and `auto`.
- `alignmentChecker` — the **name** of an identity profile for the
  [second check at Auto](../guides/shell-tool-and-approvals.md#at-auto-a-second-check-asks-whether-you-asked-for-it),
  which asks whether a command the rater declined is what you asked for. Defaults to whatever `rater`
  resolves to, so you write this one only to have the two questions asked by different models. A name
  that does not resolve is a config error. Only consulted at `auto`, and it has no timeout of its
  own — `raterTimeoutMs` covers it.
- `allow` — what you trust. Checked before the rater at every mode except `bypass`.
- `deny` — what never runs. A `shell` entry is checked before `allow` and before the rater, and it
  still applies under `bypass`. An entry naming a tool is compared only where the mode gates that
  tool, so not at `assisted`, `auto` or `bypass` — see
  [Which entries a mode consults](../guides/shell-tool-and-approvals.md#which-entries-a-mode-consults).
- `escalate` — what asks you rather than running, whatever the mode would otherwise have done. A
  `shell` entry asks at every mode except `bypass`, where only `deny` is still consulted. An entry
  naming a tool is compared only where the mode gates that tool, so not at `assisted`, `auto` or
  `bypass` — see
  [Which entries a mode consults](../guides/shell-tool-and-approvals.md#which-entries-a-mode-consults).

Entries in all three are explicit objects (`type`, `matcher` and `pattern` are always required);
where more than one list matches, the most restrictive wins. The three are read-only input: they
are merged with what you approve or reject at the prompt, and never written back to your config.

```json
{ "approvals": "assisted" }
```

```json
{
  "approvals": {
    "mode": "auto",
    "rater": "safety-rater",
    "deny": [
      { "type": "shell", "matcher": "glob", "pattern": "npm publish*" },
      { "type": "shell", "matcher": "glob", "pattern": "git push --force*" }
    ]
  }
}
```

Full walkthrough: [Shell tool & approvals](../guides/shell-tool-and-approvals.md).

## Custom Tools Configuration

Custom tools allow you to define custom shell commands that the AI can execute across all commands or specific commands. Unlike development tools (which are predefined and code-specific), custom tools are fully user-defined and can be used for any purpose: deployment, migration, testing, automation, or any other shell command you need. For a worked, realistic example see the [custom tools guide](../guides/custom-tools.md).

### Key Features

- **Available Globally**: Custom tools work in ALL commands (`pr`, `review`, `code`, `ask`, `chat`) by default
- **Per-Command Control**: Each command can override or disable custom tools
- **Parameter Support**: Commands can accept dynamic parameters with security validation
- **Security**: Built-in validation prevents shell injection, directory traversal, and other attacks
- **Environment**: A custom tool's command inherits your credentials by default; see
  [`commandEnv`](#a-spawned-commands-environment-commandenv) to scrub them

### Basic Configuration

Define custom tools at the root level to make them available across all commands:

```json
{
  "llm": {
    "type": "vertexai",
    "model": "gemini-4-argon"
  },
  "customTools": {
    "deploy_staging": {
      "command": "npm run deploy:staging",
      "description": "Deploy the application to staging environment"
    },
    "run_e2e_tests": {
      "command": "npm run test:e2e",
      "description": "Run end-to-end tests"
    }
  }
}
```

### Custom Tools with Parameters

Custom tools can accept parameters that are validated for security:

```json
{
  "customTools": {
    "run_migration": {
      "command": "npm run migrate -- ${migrationName}",
      "description": "Run a specific database migration",
      "parameters": {
        "migrationName": {
          "description": "Name of the migration to run"
        }
      }
    },
    "docker_build": {
      "command": "docker build -t ${imageName}:${tag} .",
      "description": "Build Docker image with specified name and tag",
      "parameters": {
        "imageName": {
          "description": "Name of the Docker image"
        },
        "tag": {
          "description": "Tag for the Docker image"
        }
      }
    }
  }
}
```

### Custom Tools with Timeout

Custom tools can have an optional timeout (in seconds). If the command exceeds this duration it is killed:

```json
{
  "customTools": {
    "deploy_staging": {
      "command": "npm run deploy:staging",
      "description": "Deploy to staging environment",
      "timeout": 120
    }
  }
}
```

When omitted, no timeout is applied.

**Parameter Interpolation:**

- Use `${parameterName}` placeholders in commands
- If no placeholders exist, parameters are appended in definition order
- All parameters are validated to prevent security issues

### Per-Command Configuration

You can override or disable custom tools for specific commands:

**Override for specific command:**

```json
{
  "customTools": {
    "deploy": {
      "command": "npm run deploy:prod",
      "description": "Deploy to production"
    }
  },
  "commands": {
    "pr": {
      "customTools": {
        "deploy": {
          "command": "npm run deploy:staging",
          "description": "Deploy to staging for PR review"
        }
      }
    }
  }
}
```

**Disable for specific command:**

```json
{
  "customTools": {
    "deploy": {
      "command": "npm run deploy",
      "description": "Deploy application"
    }
  },
  "commands": {
    "review": {
      "customTools": false
    }
  }
}
```

**Note:** When a command defines its own `customTools`, it completely replaces the root-level tools for that command (no merging).

### Custom Tools vs Development Tools

| Feature          | Custom Tools                | Dev Tools                                 |
| ---------------- | --------------------------- | ----------------------------------------- |
| **Location**     | Root-level `customTools`    | `builtInTools` registry (root or command) |
| **Availability** | All commands                | `code` / `exec` (and `ask --write`)       |
| **Purpose**      | User-defined shell commands | Predefined build/test/lint + shell tools  |
| **Per-Command**  | Yes                         | Yes (via `commands.<cmd>.builtInTools`)   |
| **Parameters**   | Yes                         | Limited (run_single_test only)            |

Both can be used together:

```json
{
  "customTools": {
    "deploy": {
      "command": "npm run deploy",
      "description": "Deploy application"
    }
  },
  "commands": {
    "code": {
      "filesystem": "all",
      "builtInTools": {
        "gth_checklist": true,
        "run_tests": { "command": "npm test" },
        "run_lint": { "command": "npm run lint-n-fix" }
      }
    }
  }
}
```

### Security Validation

All custom tool parameters are automatically validated to prevent:

- **Shell injection**: Blocks `|`, `&`, `;`, `` ` ``, `$`, `$(`, newlines
- **Directory traversal**: Blocks `..`, `/../`, `\..\\`
- **Absolute paths**: Only relative paths allowed
- **Null bytes**: Blocks `\0` characters

When a call fails validation in an interactive or scripted command, you are asked whether to run
it once anyway. Under the `api` command (`gth api a2a`, `gth api ag-ui`, and an agent exposed with
`/a2a expose`) no one is at the keyboard to ask, so the call is refused with an error naming the
tool and the check it failed. To let a value through on purpose, add the check to that parameter's
`allow` list (below).

Example of a secure custom tool that accepts a file path:

```json
{
  "customTools": {
    "process_file": {
      "command": "node scripts/process.js ${filePath}",
      "description": "Process a file in the project",
      "parameters": {
        "filePath": {
          "description": "Relative path to the file to process"
        }
      }
    }
  }
}
```

### Complete Example

```json
{
  "llm": {
    "type": "anthropic",
    "model": "claude-sonnet-5-5"
  },
  "customTools": {
    "deploy_staging": {
      "command": "npm run deploy:staging",
      "description": "Deploy to staging environment"
    },
    "run_migration": {
      "command": "npm run migrate -- ${name}",
      "description": "Run a database migration",
      "parameters": {
        "name": {
          "description": "Migration name"
        }
      }
    }
  },
  "commands": {
    "pr": {
      "customTools": {
        "validate_pr": {
          "command": "npm run validate:pr",
          "description": "Run PR validation checks"
        }
      }
    },
    "review": {
      "customTools": false
    },
    "code": {
      "filesystem": "all",
      "builtInTools": {
        "gth_checklist": true,
        "run_tests": { "command": "npm test" },
        "run_lint": { "command": "npm run lint-n-fix" }
      }
    }
  }
}
```

#### Skipping Validation Checks with `allow`

Some parameters legitimately require values that would normally be blocked by validation.
For example, deploying to a hardware device via `/dev/ttyUSB0` requires an absolute path.
The `allow` property on individual parameters lets you specify which checks to skip:

```json
{
  "customTools": {
    "deploy_lesson": {
      "command": "mpremote connect ${usbDevice} fs cp ${lesson} :main.py",
      "description": "Deploy lesson to the robot.",
      "parameters": {
        "usbDevice": {
          "description": "USB device of robot. Use `/dev/ttyUSB0` unless advised to use other device.",
          "allow": ["absolute-paths"]
        },
        "lesson": {
          "description": "Lesson to deploy, for example `fixed/lesson2/Move_Forward.py`"
        }
      }
    }
  }
}
```

In this example, only the `usbDevice` parameter allows absolute paths, while `lesson` is still validated normally.

Available `allow` values:

| Value                 | What it permits                                      |
| --------------------- | ---------------------------------------------------- |
| `absolute-paths`      | Absolute paths like `/dev/ttyUSB0` or `/usr/bin/env` |
| `directory-traversal` | Path components containing `..`                      |
| `shell-injection`     | Shell metacharacters (`\|`, `&`, `;`, etc.)          |
| `null-bytes`          | Null byte characters                                 |

Checks **not** listed in `allow` remain enforced. Each parameter can have its own `allow` list, providing fine-grained control over validation.

## A spawned command's environment (`commandEnv`)

`commandEnv` decides what environment a command Gaunt Sloth spawns receives. It covers both kinds of
spawned command: the shell tool (`run_shell_command` and the fixed `run_*` commands) and every
custom tool. It is a **top-level** key only, and every mode obeys it: `chat`, `code`, `exec`, `ask`,
and the AG-UI and ACP servers.

**By default, a spawned command inherits Gaunt Sloth's environment unchanged, credentials
included.** A command that composes `gth` with itself, or runs a live-model check, finds the keys it
needs. The cost is that anything that prints its environment (`env`, `printenv`, a debug dump, a
crash log) puts your keys into the tool result. That result is sent to the model provider and saved
in session history. If that is not acceptable, turn scrubbing on.

With `scrubCredentials: true`, Gaunt Sloth removes every variable whose name ends in `KEY`, `TOKEN`,
`SECRET`, `PASSWORD`, `PASSWD` or `CREDENTIALS`, in any case and with or without an underscore
before it. `OURCOOLSTARTUP_KEY`, `OPENAI_APIKEY`, `DB_PASSWORD` and `MYSERVICETOKEN` all go. It also
removes a fixed list of cloud and provider credentials that no ending catches, such as
`AWS_ACCESS_KEY_ID`. There are no built-in exceptions, and that includes `GITHUB_TOKEN` and
`GH_TOKEN`: a variable a spawned command should keep goes in `passthrough`. Gaunt Sloth's own PR and
issue lookups run `gh` from the `gth` process itself, so they keep working without it.

```json
{
  "commandEnv": {
    "scrubCredentials": true,
    "passthrough": ["GOOGLE_API_KEY", "GH_TOKEN"]
  }
}
```

- `passthrough` takes **exact** variable names, matched case-insensitively. Wildcards are rejected
  when the config loads, so every name a spawned command keeps is written out.
- A project config's `passthrough` list replaces the global config's list rather than adding to it,
  so repeat any global names you still want. `scrubCredentials` can be set in either config.
- The match is deliberately broad, so it can catch a harmless name, such as a public
  `…_PUBLISHABLE_KEY`. When a spawned command exits non-zero with scrubbing on, its result carries one
  extra line naming the variables that were removed (names only, never values). Add the one it
  needed to `passthrough`.
- A `passthrough` list with scrubbing off does nothing, so loading the config prints a warning.
- The `NODE_ENV=production` that Gaunt Sloth sets for its own terminal UI never reaches a spawned
  command, whichever way `scrubCredentials` is set. A `NODE_ENV` you set yourself passes through.

## Allowed tools

`allowedTools` restricts an agent to an explicit allow-list of tool names. It is applied after
every tool source (filesystem, built-in, custom, MCP, A2A and `tools`) has been resolved, so it is
the only knob that can gate individual MCP and A2A tools (e.g. `mcp__jira_getJiraIssue`), which
have no per-source override of their own.

- **omitted or `undefined`**: no filtering, all resolved tools remain available
- **non-empty array**: only tools whose name matches an entry remain available. Entries are exact
  tool names, or **glob patterns** using `*` as a wildcard — e.g. `mcp__jira_*` allows every tool
  from the `jira` MCP server without listing each one by name. An MCP tool is named
  `mcp__<server>_<tool>`, so that glob also matches the tools of a server named, say,
  `jira_staging`; list exact names when one server's name extends another's
- **empty array `[]`**: every tool is disabled; MCP servers are not even contacted (no OAuth),
  which suits agents that only need to reason over the provided prompt, such as review agents

> **Important:** `allowedTools: []` is not the same as omitting `allowedTools`. Use `[]` only
> when you intentionally want a tool-free agent and want to skip MCP/A2A tool discovery. Remove
> the property, or leave it `undefined` in JavaScript config, when you want all configured tools
> to remain available.

It can be set at the top level or per command via `commands.<command>.allowedTools` (the command
value takes precedence):

```json
{
  "commands": {
    "review": { "allowedTools": [] },
    "pr": { "allowedTools": [] }
  }
}
```

## Middleware

Gaunt Sloth supports middleware to intercept and control agent execution at critical points. Middleware provides hooks for cost optimization, conversation management, and custom logic.

### Predefined Middleware

The following predefined middleware are available (reference by name in `middleware`):

#### Anthropic Prompt Caching Middleware

Reduces API costs by caching prompts (Anthropic models only):

```json
{
  "llm": {
    "type": "anthropic",
    "model": "claude-sonnet-5-5"
  },
  "middleware": ["anthropic-prompt-caching"]
}
```

With custom TTL configuration:

```json
{
  "middleware": [
    {
      "name": "anthropic-prompt-caching",
      "ttl": "5m"
    }
  ]
}
```

TTL options: `"5m"` (5 minutes) or `"1h"` (1 hour)

#### Summarization Middleware

Automatically condenses conversation history when approaching token limits:

```json
{
  "middleware": ["summarization"]
}
```

With custom configuration:

```json
{
  "middleware": [
    {
      "name": "summarization",
      "maxTokensBeforeSummary": 8000,
      "messagesToKeep": 5
    }
  ]
}
```

Configuration options:

- `maxTokensBeforeSummary`: Maximum tokens before triggering summarization (default: 10000)
- `messagesToKeep`: Number of recent messages to keep after summarization
- `summaryPrompt`: Custom prompt template for summarization
- `model`: Custom model for summarization (defaults to main LLM)

#### Frontend Image Injection Middleware

For AG-UI web clients that let the model request a photo through a frontend "capture image" tool.
Such a tool runs in the browser and returns its result to the server as a `tool` message whose
content is a JSON string `{"mimeType":"image/...","data":"<base64>"}`. Without this middleware the
model receives that as plain text and cannot see the image. Enabling it converts the capture result
into a vision message (in the shape the active provider decodes) before the next model call:

```json
{
  "middleware": ["frontend-image-injection"]
}
```

It is opt-in — it only runs when listed in `middleware`. The tool name it watches for defaults to
`capture_image`; set `toolName` if your frontend tool is named differently:

```json
{
  "middleware": [
    {
      "name": "frontend-image-injection",
      "toolName": "take_photo"
    }
  ]
}
```

The provider-specific vision-block shape is chosen automatically from the configured model provider,
so the same config works across Anthropic, OpenAI-compatible, Ollama, and Google providers.

### Multiple Middleware

You can combine multiple middleware:

```json
{
  "llm": {
    "type": "anthropic",
    "model": "claude-sonnet-5-5"
  },
  "middleware": [
    "anthropic-prompt-caching",
    {
      "name": "summarization",
      "maxTokensBeforeSummary": 12000
    }
  ]
}
```

### Custom Middleware (JavaScript Config Only)

Custom middleware objects are only available in JavaScript configurations. Always wrap them with LangChain's `createMiddleware` to include the required `MIDDLEWARE_BRAND` marker—plain objects/functions will be rejected by the registry.

```javascript
// .gsloth.config.mjs
import { createMiddleware } from 'langchain';

const requestLogger = createMiddleware({
  name: 'request-logger',
  beforeModel: (state) => {
    // Custom logic before model execution
    console.log('Processing request...');
    return state;
  },
  afterModel: (state) => {
    // Custom logic after model execution
    console.log('Model completed');
    return state;
  },
});

export async function configure() {
  const anthropic = await import('@langchain/anthropic');

  return {
    llm: new anthropic.ChatAnthropic({
      model: 'claude-sonnet-5-5',
    }),
    middleware: ['summarization', requestLogger],
  };
}
```

## Server tools

Some AI providers provide integrated server tools, such as web search.

**.gsloth.config.json for OpenAI Web Search**

```json
{
  "llm": {
    "type": "openai",
    "model": "gpt-6.2-sol"
  },
  "tools": [{ "type": "web_search_preview" }]
}
```

**.gsloth.config.json for Anthropic Web Search**

```json
{
  "llm": {
    "type": "anthropic",
    "model": "claude-sonnet-5-5"
  },
  "tools": [
    {
      "type": "web_search_20250305",
      "name": "web_search",
      "max_uses": 10
    }
  ]
}
```
