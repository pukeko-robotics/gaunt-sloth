# v2.5.2

- New `/background` slash command: list the shell commands running in the background, show what
  one has written so far, or stop one. In the TUI, `/background` alone opens a list you move through
  with the arrow keys: Enter, `v` or `o` shows the output, Delete or `x` stops the command, Esc
  closes it. When you stop a command, the agent is told that you stopped it.
