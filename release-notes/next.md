# v2.6.2

- New `/a2a` slash command (experimental): `/a2a expose [port]` serves your interactive session's profile as an A2A agent on `127.0.0.1`, so another gth session or A2A client on the same machine can hand it tasks; `/a2a stop` stops it, and `/a2a status` shows what is served. Each task the served agent handles shows as a line in the session. See [Letting another agent talk to this session](https://github.com/pukeko-robotics/gaunt-sloth/blob/v2.6.2/docs/guides/interactive-sessions.md#letting-another-agent-talk-to-this-session).
