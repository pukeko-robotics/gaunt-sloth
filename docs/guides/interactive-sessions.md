# Work interactively

Bare `gth` — no subcommand — opens an interactive coding session in the current directory: the
agent can read and edit your project's files and run shell commands you approve, and you steer it
turn by turn. On an unconfigured machine it runs the first-time setup dialog first, then drops you
straight into the session.

## The main use case: open a session and get a change made

Goal: rename a config option across a small project without making the edits yourself.

From the project root:

```bash
gth
```

Type the task at the prompt:

```
Rename the `timeoutMs` option to `requestTimeoutMs` everywhere, including the README.
```

The agent reads the relevant files, edits them in place, and runs shell commands through the
approvals gate — by default the auto-rater lets clearly-safe ones through and asks you about the
rest (`/approvals write` to confirm each one — and every other tool call — yourself, while its
built-in file tools keep working inside your working folder). Follow up in the same conversation —
"now add a CHANGELOG entry" — context carries across turns. Type `exit`, or press Ctrl+C with
nothing typed and no turn running, to leave.

## `gth` vs `gth code` vs `gth chat`

Bare `gth` *is* `gth code` — the no-subcommand default is the code session. The difference between
the two session modes is what the agent may touch:

| Command | Filesystem access | Intent |
|---|---|---|
| `gth code` (or bare `gth`) | read + write, plus dev/shell tools | make changes in your project |
| `gth chat` | read-only | discuss and explore without modifying anything |

To open a session with a first message already in it, pass it to the subcommand (the bare form
takes no arguments):

```bash
gth code "Help me refactor the authentication module"
gth chat "Let's discuss the architecture of this project"
```

## Slash commands

Inside a session, a line starting with `/` is a command, not a prompt. Run `/help` to list all of
them — in the TUI it also lists the key bindings, grouped by where each one works. Typing `/` alone
there opens a searchable command menu. A few worth knowing:

- `/clear` — wipe the transcript and the model's memory of it (it is gone, not scrolled away), and
  with them the approvals record behind the Auto-mode debug tab, so a `/debug-dump` taken afterwards
  does not carry the conversation you just cleared
- `/compact` — fold the older part of the conversation into a summary the model reads in its
  place, keeping the last few messages word for word, so a session that has grown long can keep
  going without starting over. Free text after it (`/compact the migration plan`) says what the
  summary should concentrate on. The transcript on screen stays as it is — only the model's
  context shrinks — and the change is written into the conversation's saved state, so a resumed
  session stays compacted
- `/resume <id>` — move this session onto a recorded conversation and continue it: the screen shows
  the conversation's banner and its recorded turns, the model picks up with the state it had, and
  the approvals you granted in it are in force again. `/resume` alone offers the conversations that
  can be resumed — in the full-screen TUI you move through them with the arrow keys and press Enter
  to resume the highlighted one (Esc leaves the session where it is); on the plain terminal surface
  they are printed and you resume one by id. The same thing from a shell is `gth chat --resume <id>`,
  `gth code --resume <id>` or `gth history resume <id>` — see
  [Resuming a conversation](../COMMANDS.md#resuming-a-conversation)
- `/autocompact` — show the size the conversation is folded at automatically, and where that number
  came from. With an argument it moves the threshold for this session: `/autocompact 300000`,
  `/autocompact 300K`, `/autocompact 0.9M`, or `/autocompact 80%` for a share of the model's
  context window. While your config has `autocompact: false` the command refuses to set one and
  says so — nothing changes until the key is removed or given a threshold. See
  [When the session compacts without being asked](#when-the-session-compacts-without-being-asked)
- `/status` — mode, the model and the provider serving it, turn count, the id of the conversation
  being recorded (the number `/resume` and `gth history resume` take), and the automatic-compaction
  threshold with its source
- `/model` — show the current model / provider. The provider is shown because a model name alone is
  ambiguous: the same name is served by more than one of them, and which one is in play changes
  cost, rate limits and where your traffic goes. A config that builds its own model object has no
  provider name to report, so those sessions show the model alone
- `/verbose` — expand or collapse tool-call detail (Ctrl+T does the same, at any time)
- `/history` — the conversations recorded on this machine, most recent first; the same listing
  `gth history list` prints. `/insights` is the analytics over the same store, and
  `/search <terms>` runs a full-text search across it. All three read the local store and never the
  network, and all three work on both surfaces. When they have nothing to show they say which of
  the reasons applies — recording switched off in your config, on with nothing recorded yet, or a
  store that would not open
- `/reasoning` — reprint a turn's thinking (`/reasoning 2` for turn 2). **Full-screen TUI only.**
  The plain readline surface (`--no-tui`) streams the answer and keeps no per-turn thinking record,
  so there is nothing there to reprint; the command says so rather than pretending the session is
  empty
- `/approvals` — show the current mode, the rater, the allow/deny counts, what you have approved so
  far, what is refused and which MCP annotation hints you believe. In the TUI it also opens a
  picker: the four modes as rows, arrow keys to move, Enter to choose, Esc to keep the one you are
  on. `write` has no row — it is a variant of `manual` rather than a further step — but
  `/approvals manual|write|assisted|auto|bypass` sets any of the five directly, for this session
- `/approvals undeny <number>` — lift one of the refusals `/approvals` lists, by the number beside
  it. Each line says where its refusal came from: a line in your config's `approvals.deny`, a
  **deny always** you saved to this project, or one held for this conversation only (it is kept
  with the conversation, so resuming it brings the refusal back; another conversation does not
  have it). The first is removed by editing your config; the other two this command lifts
- `/approvals trust <server> <hint…>` — believe one MCP server's tool annotations, named by the key
  you gave it under `mcpServers`; `/approvals untrust` stops believing them. Each hint
  (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) is believed separately, so
  `/approvals trust jira readOnlyHint` leaves that server's `openWorldHint` disbelieved. Session
  only. Untrusting makes those tools read as more dangerous than when you approved them, so your
  saved approvals for that server are withdrawn at their next call — the command tells you so
- `/background` — the shell commands running in the background (see
  [Long commands run in the background](shell-tool-and-approvals.md#long-commands-run-in-the-background)).
  `/background list` shows each one's handle, how long it has run and its command, and the last few
  that ended with how they ended; `/background output <handle>` shows what one has written so far;
  `/background stop <handle>` stops it and its whole process tree, and the agent is told you
  stopped it. In the full-screen TUI, `/background` alone opens the list: arrow keys to move, Enter,
  `v` or `o` to show the highlighted command's output, Delete or `x` to stop it, Esc to close. Typing
  does not filter the list. On the plain terminal surface it prints the list. Works while the agent
  is working
- `/a2a` — serve this session's profile as an A2A agent on `127.0.0.1`, so another agent on this
  machine can hand it tasks: `/a2a expose [port]`, `/a2a stop`. Or connect this session to another
  one, which the agent then talks to with its `a2a_peer` tool: `/a2a connect <port | host:port |
  name>`, `/a2a disconnect`. `/a2a` or `/a2a status` shows both. **Experimental.** See
  [Letting another agent talk to this session](#letting-another-agent-talk-to-this-session) and
  [Talking to another session from this one](#talking-to-another-session-from-this-one)
- `/mouse` — turn mouse reporting on or off (`/mouse off` to get text selection back)
- `/debug-dump` — write a diagnostic archive for a bug report (see [debug-dump](../debug-dump.md))
- `/exit` (or `/quit`) — leave the session

A pasted filesystem path such as `/usr/local/bin` is not swallowed as a command — only a line with
no further `/` after the leading one is parsed as one.

Typed out with arguments, a command needs its exact name. A prefix works only in the TUI's menu,
which runs the name it highlights: `/approval` and Enter run `/approvals`, but typing the space in
`/approval auto` closes the menu, and that line is an unknown command. When what you typed is close
to a real command the reply says which one, so you can retype it in full — on a session without the
menu, that reply is the only shortcut there is.

### When the session compacts without being asked

`/compact` is the deliberate version of something the session does on its own, **on by default**.
Before each request the session estimates how large the conversation has become, and if it has
passed the threshold for your model it folds the older messages into a summary first, then sends the
turn. It says so in one line and carries on:

```
Context is nearly full (about 163420 tokens, past the 160000-token compaction threshold for this
model's 200000-token window), so 9 earlier messages were folded into a summary before this call.
6 kept verbatim.
```

The transcript on screen is untouched — only what the model sees shrinks — and the change is written
into the conversation's saved state, so a resumed session stays compacted.

`/status` and `/autocompact` both print the threshold in force and where it came from, which is the
first thing to look at if a session folds sooner or later than you expected.

#### Where the threshold comes from

The number is the model's real context window, less the room held back for the reply. The window is
resolved in this order:

1. the `num_ctx` your config sends on **Ollama** (`llm.numCtx`, 16384 by default), capped by the
   model's own maximum when the daemon reports one;
2. the [models.dev](https://models.dev) catalog, which is where cloud models' windows come from —
   the same catalog `gth models` shows prices from, cached locally and refreshed daily;
3. the model profile built into the provider's own package, as a backstop.

**If none of them knows the model, nothing is compacted preventively** and `/status` says so. That
is deliberate: a guessed threshold you cannot see is worse than none, because it would fold
conversations that had room to spare. Set the number yourself if you hit this — the config key
below, or `/autocompact` for one session — or run `gth models` once to fill the catalog cache for
your provider.

**A percentage needs a window; an absolute count does not.** So `"80%"` is the one setting that
protects every model whose window resolves and does nothing on the models where none of the three
sources answered — there is no number to take a share of. `/status` says which of the two you are
looking at, and names the percentage back to you rather than leaving you to wonder whether the key
was read at all. A plain count like `300K` fires whatever the window turns out to be.

**When the third source answers with no catalog cached to check it, `/status` and `/autocompact`
call the window unverified.** Those built-in tables are measured to overstate some models, and an
overstated window is one a `"80%"` threshold aims past — so the setting is honoured, and the
uncertainty is on screen beside it. `gth models --refresh` fills the catalog and settles it.

#### Setting it yourself: the `autocompact` key

Fold once the prompt passes 300,000 tokens:

```json
{
  "autocompact": 300000
}
```

Accepted forms:

| Value | Means |
|---|---|
| absent, or `true` | on, at the threshold derived from the model's window |
| `false` | off — the conversation is never folded before a request |
| `300000` | a plain token count |
| `"300K"`, `"0.9M"`, `"1.5k"` | a suffixed count; `K` is 1000 and `M` is 1,000,000 |
| `"80%"` | a share of the model's resolved context window |
| `{ "enabled": true, "threshold": "80%" }` | the same, spelled out |

A value the parser cannot read is a config error naming the text you wrote — it never quietly
becomes a number. `gth init` writes a threshold for the model you pick, so a config created that way
already carries a visible number you can edit.

`/autocompact` changes it for the running session only; the key above is how you make it stick.

#### When a turn overflows anyway

The check above is an estimate, so a turn can still be rejected by the provider for being too large.
When that happens the session folds the older messages and sends the turn again rather than ending
with an error:

```
The context overflowed, so 9 earlier messages were folded into a summary (13→5 messages). Retrying.
```

That is the plain readline surface (`--no-tui`). The TUI says the same thing as a notice inside the
turn, at the point where the fold happened: the tool calls above it ran and still count, and the
answer below it was made with the summary standing in for the older messages. The editor
integrations put the same lines in the conversation, and the AG-UI server (`gth api ag-ui`) sends
the web client a `context_compacted` custom event carrying the same numbers and the same notice, at
the same point in the run — a client that does not handle it shows the turn with the fold
unannounced. Every surface retries, and the preventive check above runs on every surface too.

A turn is retried once. If the conversation still does not fit after being compacted, the turn ends
and says why — folding it again would only eat the recent messages it just kept, so the next move is
yours: `/clear` and start fresh, or ask for something narrower.

#### When a per-minute quota is exhausted

When calling Google Gemini models through the Gemini API on a low-tier key, a turn can hit the
provider's per-minute token quota (`429 RESOURCE_EXHAUSTED`). When the provider names a short wait
(90 seconds or less), the session announces the wait and pauses before retrying rather than ending
with an error:

```
The provider's quota is exhausted; waiting 51 seconds before retrying.
```

The tool calls that ran earlier in the turn are preserved in the session state and are not
re-executed when the turn resumes. At most two cooldowns are permitted per turn; a third failure
or a longer wait past 90 seconds ends the run with a `rate_limited` termination notice.

### Running a command with a message half-written

Typing `/` only opens the menu on an empty line, so with `please refactor the fo` already in the
prompt there is nothing to type it into. In the TUI, press **Ctrl+G** (**Ctrl+/** works too, on
terminals that send it — macOS sends nothing for it) and the menu opens *above* your message
instead. Type to filter, `↑`/`↓` to move, `Tab` to complete the highlighted name, Enter to run it.
To close it, press `Esc`, press **Ctrl+G** again, or press Backspace with nothing typed in it. When more commands match than fit above your message the list scrolls with the
highlight, and a dim `↓ 7 more` line says how many are out of view. What you type goes into the
menu, not into the message: the message stays on screen
untouched, and it comes back with the cursor where you left it once the command has run — including
after `/approvals`, which takes over the screen with its own picker while it runs.

It works mid-turn as well, with the same rule as a typed command — the ones that are safe while the
agent is working (`/approvals`, `/background`, `/verbose`, `/debug`, `/model`, `/status`, `/autocompact`, …) run, and `/clear`,
`/compact`, `/help`, `/exit` and `/quit` ask you to wait for the turn to finish. Closing the menu
never stops the reply: with the menu open, `Esc` only closes it. Press `Esc` again once it is gone
to stop the turn.

## Writing a longer message

*In the TUI. The plain readline surface (`--no-tui`) keeps readline's own line editing and puts its
own history on the arrow keys, so none of this applies there — a message is one line, and `↑`
recalls the previous one.*

Enter sends the message. To keep writing instead, press **Ctrl+J**, or end the line with a backslash
and press Enter: the message carries onto a second line, marked `…`, and Enter sends the whole thing
once you are done. Pasting several lines at once does the same without either key. `Ctrl+J` inserts
a newline wherever the cursor is, and it has no effect on the text around it — the backslash form
always consumes the backslash, so a message written that way cannot end in one.

Fixing something you have already written works the way it does at a shell prompt:

| | |
|---|---|
| **←** / **→** | a character |
| **Alt**+**←** / **Alt**+**→** (**Ctrl**+**←** / **Ctrl**+**→** in some terminals) | a word |
| **Ctrl+A** / **Ctrl+E**, or **Home** / **End** | the start / the end of the line you are on |
| **↑** / **↓** | between the lines of a multi-line message — or through the slash-command menu, while that is open |
| **Backspace** | delete the character before the cursor |
| **Delete**, or **Ctrl+D** | delete the character after the cursor |
| **Alt**+**Backspace**, or **Ctrl+W** | delete the word before the cursor |
| **Alt**+**Delete**, or **Ctrl+Delete** | delete the word after the cursor |
| **Ctrl+U** / **Ctrl+K** | delete back to the start / on to the end of the line you are on |
| **Ctrl+C** | scrap the whole message — with nothing typed it stops the turn, or leaves |
| **Ctrl+Y** | put back what the last of those deletions removed |

Both spellings of the word jump are always live, so whichever one your terminal sends for
**Option**/**Alt** + arrow will work. `Ctrl+A`/`Ctrl+E`, `Home`/`End`, `Ctrl+U` and `Ctrl+K` all work
on the line the cursor is on, not on the whole message — so `Ctrl+E` then `Ctrl+U` is how you clear
one line of several.

`Ctrl+Y` holds one deletion, the most recent of the word and line ones or of a `Ctrl+C` that scrapped
the message; `Backspace` and `Delete` do not change it, so it stays predictable while you type.
`Ctrl+D` deletes forward here and never ends the session — use `/exit`, `/quit`, or `Ctrl+C` with
nothing typed and no turn running, for that.

## TUI or plain readline (`--tui` / `--no-tui`, `tui`)

Sessions have two surfaces. On a real interactive terminal, `gth` renders the Ink TUI — the full
terminal UI with the slash-command menu, collapsible tool-call panels, and a docked debug view.
Anywhere it can't — stdin/stdout is not a TTY, `TERM=dumb`, `CI` is set, `GTH_NO_TUI` is set, or
the optional `ink` dependency didn't install — it falls back to a plain readline prompt with the
same slash commands. Two global flags force the choice for one run:

```bash
gth --no-tui        # force the plain readline session
gth --tui code      # force the TUI (e.g. an interactive shell that happens to set CI)
```

If your terminal and the TUI don't get along, make the choice permanent with the `tui` key instead
of typing a flag every time. Put it in your project config to settle it for one repo, or in the
global `~/.gsloth/.gsloth.config.json` to settle it everywhere:

```json
{ "tui": false }
```

Five things decide which surface starts, **highest first**:

| | Condition | Result |
|---|---|---|
| 1 | stdin/stdout is not a terminal, `TERM=dumb`, or `ink` is not installed | plain readline |
| 2 | `--tui` or `--no-tui` was passed | that surface |
| 3 | `GTH_NO_TUI` is set to any non-empty value | plain readline |
| 4 | `tui` is set in your config (project layer over global) | that surface |
| 5 | otherwise | the TUI, unless `CI` is set |

Row 1 asks what the terminal can do rather than what you want, which is why it sits above your
preferences: `"tui": true` in a piped or `TERM=dumb` run quietly gives you readline instead of
failing. Row 3 is the escape hatch for a machine you can't edit a config file on, so it outranks
row 4 — and row 4 outranks the `CI` heuristic in row 5, which is how you get the TUI in an
interactive shell that happens to export `CI`.

## Mouse and text selection

The TUI turns on terminal mouse reporting at launch, so clickable parts of the interface respond and
the wheel scrolls the conversation (see [Reading back over the conversation](#reading-back-over-the-conversation)).
While it is on, your terminal gives the button press to Gaunt Sloth rather than using it to start a
selection, so **hold Shift (Option in some macOS terminals) while dragging** to select and copy as
usual. Shift+drag is the answer whenever dragging stops selecting — the selection itself behaves
exactly as your terminal's normally does.

Only what is on screen can be selected: the session takes the whole terminal, so text you have
scrolled past is not there to drag over. Scroll it back into view first.

Click the sloth in the launch banner and it does something — a blink, a nod, a look around, or an
eye-roll, picked at random. It only ever animates on a click, never on its own, and it goes away
once the first exchange starts.

If you would rather have unmodified selection back, turn reporting off mid-session — it takes effect
immediately and the session carries on:

```
/mouse off
```

`/mouse on` re-enables it and `/mouse` alone toggles. To make the choice permanent, set
`useMouse` to `false` in your config; to fix a terminal that mishandles reporting before a session
even starts, run `GTH_NO_MOUSE=1 gth chat`. See
[output configuration](../configuration/output.md#mouse-usemouse-gth_no_mouse) for the full
precedence order.

The plain readline surface (`--no-tui`) has no mouse layer at all, so nothing changes there and
`/mouse` reports itself unavailable.

## Reading back over the conversation

The session takes the whole terminal, so the conversation lives in the app rather than in your
terminal's scrollback — your terminal's own scroll keys will not reach it. Scroll it with:

| | |
|---|---|
| mouse wheel | three lines a notch |
| **Shift** + wheel | one screen, in terminals that forward Shift with the wheel — some (Konsole among them) never do, and there a shifted notch scrolls three lines like any other |
| **PageUp** / **PageDown** | one screen (**Fn**+**↑**/**↓** on a keyboard without those keys) |
| **Ctrl+Home** / **Ctrl+End** | the beginning / the end of the session |

While you are reading back, new output does not drag you away from it — a reply that arrives keeps
growing below and the lines you are reading stay where they are. Start typing, or press
**Ctrl+End**, to jump back to the newest output; both work whether or not a reply is still arriving,
and the character you typed still reaches the prompt. **Escape** jumps back too, but only once
nothing is running: while a reply is arriving the first **Escape** stops it (see
[Interrupting a response](#interrupting-a-response)), and it takes a second one to jump back.

With mouse reporting off (`/mouse off`, `useMouse: false`, `GTH_NO_MOUSE=1`) the wheel does nothing
and the keys above are the whole story; nothing becomes unreachable. The plain readline surface
(`--no-tui`) has no viewport of its own — there you scroll your terminal, as ever.

## Watching a response arrive

While a model is thinking, the TUI shows a `💭 Thinking` line with the newest couple of lines of
that thinking underneath it — enough to tell what it is working on without the thinking crowding out
the answer. Tool calls appear as one summary line each, with the first few lines of their output
below them.

Press **Ctrl+T** (or run `/verbose`) to open all of that out into full detail: the raw arguments and
the complete output of every tool call, and the whole of the thinking. It applies to the entire
conversation on screen, not just the turn in flight, so it works just as well on a turn you have
scrolled back to. The same key folds it away again.

## Interrupting a response

Press **Escape** while the agent is working to stop the current response; the session stays open
and keeps its context. In the TUI, **Ctrl+C** stops it too when there is nothing typed at the
prompt — the two keys are the same interrupt there, so the reflex either hand reaches for works.
With a message half-written, Ctrl+C scraps that message first and leaves the turn running (press it
again to stop the turn), and with nothing typed and nothing running it ends the session, as `/exit`,
`/quit` and typing `exit` always do.

The plain readline surface (`--no-tui`) keeps its own convention: `Q` interrupts (a hint box above
the response says so), a Ctrl+C during a response requests the interrupt first, and a second Ctrl+C
force-exits — the escape hatch when a stuck tool call has wedged the run.

## Saving a transcript

Sessions write nothing to disk by default. Pass the global `-w` flag to save the conversation as it
runs:

```bash
gth -w true code       # .gsloth/gth_<timestamp>_CODE.md (project root if no .gsloth dir)
gth -w true chat       # gth_<timestamp>_CHAT.md
gth -w pairing.md code # a filename of your choosing
```

## Letting another agent talk to this session

> **Experimental.** A2A support may change in future releases.

Say you have a `gth chat` session open on one project and want a `gth code` session in another
terminal to ask it questions. In the chat session, expose it:

```text
/a2a expose 4100
```

It answers with where it is served, how callers authenticate and who answers approvals:

```text
Exposed over A2A at http://127.0.0.1:4100
Agent card: http://127.0.0.1:4100/.well-known/agent-card.json
Authentication: none. Any process on this machine can run the agent; set commands.api.a2a.token to require a token.
Approvals: headless. A gated call fails its task, unless the caller opts in to answering it, as a gth client does.
Remote messages run on a separate agent built from this profile, each in its own conversation; this conversation is not shared. A2A support is experimental.
/a2a stop stops serving.
```

In the code session, connect to it with `/a2a connect 4100` and ask the agent to talk to it, as
[Talking to another session from this one](#talking-to-another-session-from-this-one) shows. When
the exposed agent wants to run a tool that needs approval, the question appears in the code
session's own approval prompt, naming the exposed agent, and your answer decides it. The chat
session shows a line for each task it is handed: when
it starts (who sent it and the start of the message), waits for that approval, completes, fails
with the reason, or is cancelled. In the chat session, `/a2a stop` stops serving and says how many
tasks it cancelled.

What gets served is a second agent built from the exposed session's configuration, the same agent
[`gth api a2a`](../COMMANDS.md#api-a2a) would serve from it: it runs under the `api` command, so the
`commands.api` settings apply, it has no shell tool, and it starts its own MCP servers. It does have
your [custom tools](custom-tools.md), unless `commands.api.customTools` says otherwise, so a caller
can still have it run those commands. A custom tool call whose arguments fail validation is refused
there, never offered to you as a one-time override. Each caller's
messages go into a conversation of their own; your conversation in the session is not shared with
them. The address is always `127.0.0.1`, whatever `commands.api.host` says; to serve on a network,
use `gth api a2a`. Authentication and the approval mode come from `commands.api.a2a`, as for
`gth api a2a`.

Leaving the session stops the server. Nothing about it is restored: neither `--resume` nor
`/resume` exposes a session again, and `/resume` leaves a running one serving.

## Talking to another session from this one

> **Experimental.** A2A support may change in future releases.

Say a `gth chat` session in another terminal has run `/a2a expose 4100`, as in
[Letting another agent talk to this session](#letting-another-agent-talk-to-this-session), and you
want your `gth code` session to ask it something. Connect to it:

```text
/a2a connect 4100
```

The session fetches the other agent's card and names it:

```text
Connected to Gaunt Sloth at http://127.0.0.1:4100
Ask the agent to talk to it: it reaches the peer with the a2a_peer tool. A request from the peer to approve a call on its side comes to your approval prompt, named Gaunt Sloth.
A call already running keeps the peer it started with. /a2a disconnect disconnects. A2A support is experimental.
```

The name is the one on the other session's agent card: `Gaunt Sloth` unless its profile sets an
`agentCard`. Then ask in plain words, for example "ask the peer which config file sets the model".
The agent sends the message with its `a2a_peer` tool and gets the answer back. Every `chat` and
`code` session has that tool; until you connect, it tells the agent that no peer is connected.

When the other session's agent wants to run a tool that needs approval, the question appears in
your approval prompt, named after the peer: approving runs the call there, refusing reports the
refusal back to it. Your approval level, rater, allow list and saved grants never answer it. At
`bypass` it is approved without asking, with one line naming the peer and the call (see
[Approvals the remote agent asks for](../configuration/mcp.md#approvals-the-remote-agent-asks-for)).

`/a2a connect` takes one of:

- **a port**, for `http://127.0.0.1:<port>`;
- **`host:port`**, for plain `http` to another host, such as `/a2a connect devbox.local:4100`;
- **the name of an [`a2aAgents`](../configuration/mcp.md#a2a-agent-to-agent-protocol-support-experimental)
  entry** in your configuration. This is the only way to reach an `https` agent or one that needs
  headers: the entry carries the URL, the headers by reference and `allowedOrigins`. A token or
  header is never accepted on the command line, and a URL cannot be typed there either, because a
  line with a second `/` is sent to the agent as a message rather than run as a command.

Only another Gaunt Sloth session is accepted: an agent whose card does not offer gth's
caller-approvals extension is refused by name, since its approval requests could not reach your
prompt. Reach other A2A agents through an `a2aAgents` entry and its own `a2a_agent_<id>` tool. A
target that cannot be reached, or does not answer within 10 seconds, is reported too, and in every
refused case the peer you were connected to stays connected.

`/a2a connect` again replaces the peer, and `/a2a disconnect` clears it. Either one applies from the
agent's next call: a call already running, even one waiting on your approval, finishes with the peer
it started with. `/a2a status` ends with the connected peer. The connection lasts for this session
only: `--resume` starts with none, and `/resume` keeps the one you have. Subagents the agent hands
work to never get `a2a_peer`.

## Related

- Every `chat` / `code` flag: [Commands](../COMMANDS.md#code).
- One-shot, scriptable runs instead of a session: [Scripting & CI](scripting-and-ci.md).
- What the agent may touch — filesystem levels, the shell tool, approvals, the tool allow-list:
  [Tools](../configuration/tools.md) and [Shell tool & approvals](shell-tool-and-approvals.md).
