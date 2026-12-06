# v2.5.1

- Gemini 2.5 Flash on Google AI Studio is now served by a Gemini 3 model, so a `thinkingBudget` of 0
  is no longer sent for it and thinking cannot be switched off for that model there. Vertex AI still
  honours a budget of 0.
- In the interactive TUI, the status bar shows `bg: N` beside the turn counter while N background commands are running, and the "Harness notice" that reports a background command ending is drawn in plain grey, so it reads as gaunt-sloth's detail rather than the model's answer.
- A new profile created with no current config to copy from and no `--model` now defaults to
  Claude Sonnet 5.5 (`claude-sonnet-5-5`) instead of the retiring Claude Sonnet 4.5.
