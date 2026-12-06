# v2.5.1

- Gemini 2.5 Flash on Google AI Studio is now served by a Gemini 3 model, so a `thinkingBudget` of 0
  is no longer sent for it and thinking cannot be switched off for that model there. Vertex AI still
  honours a budget of 0.
