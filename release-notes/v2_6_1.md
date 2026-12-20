# v2.6.1

- `@gaunt-sloth/core` raises the minimum versions of its optional provider peers to the ones the CLI
  ships, for example `@langchain/openai` 1.9.0 and `@langchain/ollama` 1.3.2. A project that uses core
  as a library and pins an older provider now gets an unmet-peer warning; move that provider to the
  new minimum.
