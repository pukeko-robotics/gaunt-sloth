# Model Context Protocol (MCP)

Gaunt Sloth connects to [MCP](https://modelcontextprotocol.io/) servers and exposes their tools to
the agent in `chat` and `code`. It speaks OAuth (for hosted servers like Atlassian's), plain
`http`/`sse`, and local `stdio` servers. This page is part of the
[configuration guide](./index.md); MCP servers are declared under the top-level `mcpServers` key.

Each MCP tool reaches the agent as `mcp__<server>_<tool>`, where `<server>` is your key under
`mcpServers`: the `getJiraIssue` tool of a server keyed `jira` is `mcp__jira_getJiraIssue`. That is
the name to use in [`allowedTools`](./tools.md#allowed-tools) and in `gth eval` suites. Two servers
whose tools would end up with the same name cannot be loaded together: the session then offers no
MCP tools at all, with a warning naming the clash, until one of the keys is renamed.

**One unknown key in any server entry drops every MCP tool.** Server entries are checked strictly
when the session starts, and a key the MCP client does not recognise — a misspelling, or an option
it no longer supports — rejects the whole `mcpServers` block, not only that server. The session
still starts, with a warning naming the key, and runs with no MCP tools until the key is corrected
or removed.

## Connect the Atlassian Jira MCP server

Goal: let `gth chat` and `gth code` read and update Jira issues by connecting Atlassian's hosted
Jira MCP server over OAuth — the tested, confirmed-working setup.

Add the server under `mcpServers` in your `.gsloth.config.json`:

```json
{
  "llm": {
    "type": "vertexai",
    "model": "gemini-4-argon",
    "temperature": 0
  },
  "mcpServers": {
    "jira": {
      "url": "https://mcp.atlassian.com/v1/mcp",
      "authProvider": "OAuth",
      "transport": "http"
    }
  }
}
```

Then start a session — `gth chat` — and ask it to do something in Jira. On the first run that needs
the server, your browser opens automatically; complete the Atlassian OAuth login and the tools
become available. Tokens are cached (see [Token storage](#token-storage) below), so later sessions
skip the browser step.

### Also using Jira as the requirement source for `pr`

The MCP server above gives `chat` and `code` live Jira tools. If you additionally want `gth pr` to
pull an issue in as the requirements it reviews against, add `requirementSourceConfig` and point the
`pr` command at it — that path is the Jira REST integration, not MCP, so both can coexist in one
config:

```json
{
  "requirementSourceConfig": {
    "jira": {
      "cloudId": "YOURCLOUDID",
      "displayUrl": "https://YOURDOMAIN.atlassian.net/browse/"
    }
  },
  "commands": {
    "pr": {
      "contentSource": "github",
      "requirementSource": "jira"
    }
  }
}
```

See [content sources → JIRA](./content-sources.md#jira) for how to find your `cloudId` and for the
authentication that path needs.

## Static auth headers (bearer tokens)

When the server just needs a token — an API key, a JWT — you don't need OAuth: give the server
entry a `headers` map, and every request to it carries those headers verbatim.

```json
{
  "mcpServers": {
    "unimarket": {
      "transport": "http",
      "url": "https://dev-mcp/mcp",
      "headers": {
        "Authorization": "Bearer eyAbra.Cadabra"
      }
    }
  }
}
```

To call the same server as different users (different tokens), put one such entry in each
[identity profile](profiles.md#identity-profiles)'s config — that per-identity pattern is the
backbone of [authorization evals for MCP servers](../guides/evals-for-mcp-servers.md).

## OAuth-enabled MCP Servers

Gaunt Sloth has an OAuth client for MCP, confirmed to work with the public Atlassian Jira MCP
server (the [example above](#connect-the-atlassian-jira-mcp-server)). Set `authProvider: "OAuth"` on
the server entry.

**OAuth Authentication Flow:**

1. When you first use a command that requires the MCP server, your browser will open automatically
2. Complete the OAuth authentication in your browser
3. The authentication tokens are stored securely in `~/.gsloth/.gsloth-auth/`
4. Future sessions will use the stored tokens automatically

### Token storage

- OAuth tokens are stored in JSON files under `~/.gsloth/.gsloth-auth/`
- Each server's tokens are stored in a separate file named after the server URL
- The storage location is cross-platform (Windows, macOS, Linux)

**When the server rejects a stored token** (it was revoked, or has expired), Gaunt Sloth clears it
from the token file. At startup it then reopens the browser and runs the OAuth login again on its
own. If this happens mid-session, the MCP tool call fails and the browser login opens on the next
start (the CLI also prints a warning to the console).

**If authentication gets stuck for another reason**, delete that server's token file under
`~/.gsloth/.gsloth-auth/` and run the command again — with no cached token, Gaunt Sloth reopens the
browser and runs the OAuth login from scratch.

## MCP stdio Server Configuration

To configure a local MCP server, add it to `mcpServers` with `transport: "stdio"` and the command to
launch it. For example, the reference sequential-thinking MCP:

```json
{
  "llm": {
    "type": "vertexai",
    "model": "gemini-4-argon"
  },
  "mcpServers": {
    "sequential-thinking": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"]
    }
  }
}
```

This launches the MCP server with `npx` and communicates with it over stdio.

## TLS trust for HTTPS MCP servers (custom CA / self-signed certs)

An `http`/`sse` MCP server behind a **private or corporate CA** (for example a dev backend with a
self-signed certificate) makes Node's `fetch` reject the connection — you'll see the server "detected"
but with **no tools**, and `gth <cmd> ask` prints `TypeError: fetch failed`
(`SELF_SIGNED_CERT_IN_CHAIN`). This is common when a team is developing a new MCP server.

Add a top-level `tls` block to trust the extra CA — no need to prepend `NODE_EXTRA_CA_CERTS` on
every invocation:

```jsonc
{
  "llm": { "type": "vertexai", "model": "gemini-3.8-flash" },
  "tls": {
    // CA cert file(s) to trust IN ADDITION to Node's built-in roots.
    // Paths resolve relative to the project dir, or use ~ / an absolute path.
    "extraCaCerts": ["support/security-material/my-dev-ca.crt"]
  },
  "mcpServers": {
    "my-server": {
      "transport": "http",
      "url": "https://my-dev-host:8443/mcp"
    }
  }
}
```

A cert path that can't be read is warned about and skipped (fail-soft), never fatal.

**Escape hatch — disabling verification (insecure):**

```jsonc
{
  "tls": {
    "rejectUnauthorized": false // DANGER — see below
  }
}
```

> ⚠️ **Security:** `rejectUnauthorized: false` disables TLS certificate verification for **all**
> outbound HTTPS this process makes — **not just MCP, but LLM provider calls too** — which exposes
> them to man-in-the-middle attacks. Gaunt Sloth prints a loud warning every session while it is
> active. Use it only against trusted dev endpoints; prefer `tls.extraCaCerts` to trust a specific
> CA. Both settings are **process-global** (the underlying trust store applies to the whole process),
> so they apply to every server and every LLM call, not one MCP entry.

## A2A (Agent-to-Agent) Protocol Support (Experimental)

> **Note:** A2A support is an experimental feature and may change in future releases.

Gaunt Sloth supports the [A2A protocol](https://google.github.io/A2A/) for connecting to external AI
agents. This allows delegating tasks to specialized agents. Add `a2aAgents` to your configuration
file:

```json
{
  "llm": {
    "type": "anthropic",
    "model": "claude-sonnet-5-5"
  },
  "a2aAgents": {
    "myAgent": {
      "agentId": "my-agent-id",
      "agentUrl": "http://localhost:8080/a2a"
    }
  }
}
```

Each agent becomes available as a tool named `a2a_agent_<agentId>` in `chat` and `code` commands.
In an interactive session, `/a2a connect <key>` also points the `a2a_peer` tool at the entry whose
key you give, when that agent is another Gaunt Sloth session (see
[Talking to another session from this one](../guides/interactive-sessions.md#talking-to-another-session-from-this-one)).

`headers` are sent on every request to the agent, including the agent-card fetch. Give a
credential by reference rather than as a literal:

```json
{
  "a2aAgents": {
    "myAgent": {
      "agentId": "my-agent-id",
      "agentUrl": "https://agents.example.com/a2a",
      "headers": {
        "Authorization": { "fromEnv": "MY_AGENT_AUTHORIZATION" },
        "X-Api-Key": { "fromCommand": ["secret-tool", "lookup", "service", "my-agent"] }
      }
    }
  }
}
```

### Credentials by reference

A header value here, and the server token `commands.api.a2a.token` of
[`gth api a2a`](../COMMANDS.md#api-a2a), can each be one of:

- `{ "fromEnv": "NAME" }` – the environment variable `NAME`.
- `{ "fromCommand": ["program", "arg", ...] }` – the output of that program, run with those
  arguments, without a shell and with a 10-second timeout, with trailing whitespace trimmed.
- A plain string, used as is.

The value is resolved when the session (or the server) starts, and a `fromCommand` runs once per
process. An unset variable, or a command that fails, times out or prints nothing, stops the start
with an error naming the setting and the reference, never the value. `gth config print` shows a
reference as written and hides every literal header value.

To keep a token in the GNOME keyring, store it once (`secret-tool` prompts for the value, so it
never lands in your shell history):

```bash
secret-tool store --label='My agent' service my-agent
```

then read it back with `fromCommand`, as in the `X-Api-Key` header above:
`{ "fromCommand": ["secret-tool", "lookup", "service", "my-agent"] }`. The macOS Keychain's
`security` tool and a Windows credential store read from PowerShell take the same shape: a program
and its arguments that print the secret.

### Approvals the remote agent asks for

When the remote agent is a served gth ([`gth api a2a`](../COMMANDS.md#api-a2a)), the `a2aAgents`
tool offers to answer the remote agent's approvals in every command except `gth api ag-ui`. A call
the remote agent needs approved then comes to this session:

- **At `manual`, `write`, `assisted` and `auto`** it always goes to a person. This session's
  approval level, its rater, its allow list and its saved grants never answer it, because it is a
  tool on the other machine, and nothing you answer is remembered for the next call.
  - In `chat` and `code` you are asked every time, and the prompt names the remote agent:
    approving runs the call there, refusing reports the refusal back to it.
  - In a one-shot run (`exec`, `ask`, `pr`, `review`) there is no one to ask, so the run stops
    with an error naming the call and the remote agent. To let such calls run unattended, allow
    them in the remote agent's own `approvals` configuration.
- **At `bypass`** this session approves it without asking, and shows one line naming the remote
  agent and the call.

An entry in this session's `approvals.deny` still refuses a remote agent's call, at every level and
without asking, and the refusal names the remote agent.

You are not asked about calls the remote agent's own approval level lets through, and a remote
agent running with `approvalMode: bypass` never asks. Under `gth api ag-ui` the tool does not offer,
so the remote agent decides by its own approval mode.

### Where the headers may go

By default the headers go to whichever URLs the agent's card names. To keep them on known hosts,
list the origins that may receive them:

```json
"allowedOrigins": ["https://agents.example.com"]
```

A card naming an interface on any other origin is then refused, and so is a redirect to one. Listing
the `agentUrl` origin alone keeps the headers on that host. Whatever the list says, when `agentUrl`
is `https` the headers are never sent to a plain `http` URL. A redirect to another origin with no
list set is followed without the headers.

A complete working example, against a local time agent on Vertex AI — `writeOutputToFile: false`
keeps an interactive experiment from writing every run out to a file:

```json
{
  "llm": {
    "type": "vertexai",
    "model": "gemini-4-argon",
    "location": "global"
  },
  "a2aAgents": {
    "timeAgent": {
      "agentId": "hello-time-agent",
      "agentUrl": "http://localhost:8080/a2a"
    }
  },
  "writeOutputToFile": false
}
```

---

Looking to pull Jira issues in as review requirements for `pr` / `review` instead? That is the Jira
REST API integration, documented under [content sources → JIRA](./content-sources.md#jira). To gate
which MCP tools the agent may call, see [allowed tools](./tools.md#allowed-tools).
