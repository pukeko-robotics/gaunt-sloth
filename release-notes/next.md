# v2.6.0

- Subagents declared in `subagents` are now dispatched: the agent gets a `gth_subagent` tool that hands a task to a subagent running under its own profile, in a context of its own, and gets back only its answer. Your approvals decide each tool call the subagent makes, and the prompt names the subagent. In the TUI, `/debug` shows what each subagent did on its Subagents tab. See [How the agent dispatches a subagent](https://github.com/pukeko-robotics/gaunt-sloth/blob/v2.6.0/docs/configuration/profiles.md#how-the-agent-dispatches-a-subagent-gth_subagent).

## Potentially Breaking Changes

- If you embed `@gaunt-sloth/core` and switch over `AgentStreamEvent` exhaustively, add a case for the new `subagent_event` variant, which carries a subagent's activity. Code that ignores unknown events is unaffected.
