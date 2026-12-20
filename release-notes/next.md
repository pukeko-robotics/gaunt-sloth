# v2.6.2

- Subagents can be defined as markdown files in `.gsloth/agents/` in the project or in `~/.gsloth/agents/`: frontmatter gives the description, an optional profile, model and tool list, and the body is the subagent's prompt. A file's tool list can only narrow the session's own tools. See [Subagents defined in markdown files](https://github.com/pukeko-robotics/gaunt-sloth/blob/v2.6.2/docs/configuration/profiles.md#subagents-defined-in-markdown-files).
