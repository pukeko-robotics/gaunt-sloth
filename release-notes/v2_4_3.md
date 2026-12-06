# v2.4.3

- A `command` eval case can end the agent's run at a chosen tool call with `stop_when`, such as its first `Edit`, and grade what it had done by then, so a case that tests an early decision no longer pays for the rest of the job. The report marks the run `stopped on Edit`; a stopped run has no reported cost. See [Ending a run at a chosen tool call](https://github.com/pukeko-robotics/gaunt-sloth/blob/v2.4.3/docs/COMMANDS.md#ending-a-run-at-a-chosen-tool-call).
