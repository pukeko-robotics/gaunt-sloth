# v2.6.2

- While a turn runs, the TUI status bar shows `subagents: N` when subagents are working, so you can
  see one is busy without opening `/debug`.
- Subagents can be defined as markdown files in `.gsloth/agents/` in the project or in `~/.gsloth/agents/`: frontmatter gives the description, an optional profile, model and tool list, and the body is the subagent's prompt. A file's tool list can only narrow the session's own tools. See [Subagents defined in markdown files](https://github.com/pukeko-robotics/gaunt-sloth/blob/v2.6.2/docs/configuration/profiles.md#subagents-defined-in-markdown-files).
