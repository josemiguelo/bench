# Agents

bench launches a coding agent in the tab with `role = "agent"` of your [layout](config.md#layouts). In a [home session](sessions.md#home-sessions), it also goes back to the same conversation when you open the session again.

```toml
default_agent = "claude"
default_layout = "work"

[layouts.work]
tabs = [{ name = "agent", role = "agent", focus = true }, { name = "terminal" }]
```

```sh
bench session open fix                             # default_agent, in a worktree
bench session open fix --agent codex
bench session open search --home hq --agent agy    # a home session
bench session open search --home hq --plan         # show the exact command
```

## Built-in agents

| Name | Command | Goes back to a conversation with | Who chooses its id |
| --- | --- | --- | --- |
| `agy` | `agy` | `--conversation <id>` | The agent. Needs [a hook](#report-the-conversation) |
| `claude` | `claude` | `--resume <id>` | bench, with `--session-id` |
| `codex` | `codex --no-daemon` | `resume <id>` | The agent. Needs [a hook](#report-the-conversation) |

## Your own agents

`[agents.<name>]` in your global config adds an agent, or changes the command of a built-in one:

```toml
[agents.helper]
command = ["helper", "--interactive"]

[agents.claude]
command = ["claude", "--model", "opus"]
```

- `command` runs directly, without a shell. It is required, unless the agent is built in.
- For a built-in agent, bench adds its own arguments after yours. Your command replaces the whole one from the table above, so keep what you need of it.
- bench can't go back to a conversation of an agent you add. It always starts a new one.

A name that is neither built in nor in `[agents]` is `UNKNOWN_AGENT`, or a config error if it comes from your config.

## Which agent

For a worktree or directory: `--agent`, then `default_agent` in your global config.

For a home session, the first match wins:

1. The agent the session already works with
2. `--agent`
3. `default_agent` in the home's [`[home]` table](config.md#homes)
4. `default_agent` in your global config

- If there is none, that is a `CONFIG_ERROR`.
- A session works with one agent. Another `--agent` is a `SESSION_AGENT_CONFLICT`. To change it, [switch](#switch-to-another-agent).
- If the home sets `allowed_agents`, every one of these has to be in it, also the one a saved session works with. If you take an agent off the list, its sessions don't open anymore until you switch them to another one.
- `--no-mux-space` checks all of this and saves the agent. It launches when the session gets a space.
- With a layout without a tab for an agent, none of this matters.

## Conversations

All sessions of a home share one directory, so "the latest conversation here" could be another session's. bench never uses that. It saves the id of the conversation, and only goes back to exactly that one.

| The session has | Opening its space |
| --- | --- |
| No conversation id for the agent | Starts a new conversation |
| One | Goes back to it |

If the space is open already, bench shows it and launches nothing. For worktrees and directories, bench keeps no record, so their agent always starts new.

`bench session inspect` shows the agent, the conversation, and whether the agent confirmed it.

Since bench chooses the id for `claude`, it saves it at once. If you close the space before the conversation has a message, `claude` may not have kept it, and can't go back to it.

## Switch to another agent

```sh
bench agent swap codex                         # the session of this terminal
bench agent swap codex --in hq/search --plan   # show what would run
bench agent swap claude --fresh                # start a new conversation
```

`bench agent swap` runs another agent in the current terminal, wherever you are. It starts in the home's checkout, with the same [variables](#report-the-conversation) as an agent that `open` launches. From then on the session works with this agent, also when you open it again.

The session keeps the conversation of every agent it had. When you swap back, the agent goes on with its own, unless you pass `--fresh`. That forgets the old conversation of this agent.

| Flag | Meaning |
| --- | --- |
| `--in <home>/<topic>` | The session. Without it, [the usual rules](sessions.md#which-session) decide |
| `--fresh` | Start a new conversation |
| `--no-handoff` | Don't mention the [handoff](#handoffs) |
| `--plan` | Show the agent, conversation, handoff, variables, and command. Changes nothing |

- bench doesn't stop the agent you had. Quit it first, then swap in a shell of the session's space.
- bench waits for the agent, passes signals on to it, and exits with its exit code. For an agent that a signal ended, that is 128 plus the signal's number. bench holds no lock meanwhile.
- The agent gets the session's [permissions](#permissions), as when you open the session.
- If the agent can't start, that is an `AGENT_ERROR`, and the session keeps the agent it had.
- The agent needs the terminal, so `--json` only works together with `--plan`.

### Handoffs

A handoff is a file where an agent writes down what the next one has to know. It lives in bench's state directory, not in your repo:

```sh
file=$(bench session handoff --path)
mkdir -p "$(dirname "$file")"
echo "Search works. Next: the empty state." > "$file"
```

bench never writes it. It only creates the directory when it launches an agent. Ask your agent to write it before you swap. If the file has any text, `swap` starts the new agent with this prompt:

```text
Read the handoff checkpoint at <path> and continue the session.
```

An agent of your own takes no prompt, so bench prints a warning with the path instead. `session open` doesn't use the handoff.

The file stays until you clear it, so every later swap passes it on again. [`bench session handoff`](sessions.md#show-or-clear-a-handoff) shows and clears it. Dropping or finishing the session deletes it.

## Permissions

All sessions of a home read the same checkout, so an agent that changes it changes it for every session. Whenever bench launches an agent in a home session, it passes rules along that prevent this:

| The agent can | Paths |
| --- | --- |
| Not write | The home's checkout, and every worktree of the home and its members that is on a protected branch |
| Write | The topic's worktree of the home and of each member, also before it exists. The worktrees the session has. What git changes in a bare repo when you commit there. The directory of the home's [handoffs](#handoffs) |
| Read | The home, its members, and the handoffs |

Not writing always wins. To add rules, set [`[home.permissions]`](config.md#permissions-of-a-home).

```sh
bench agent permissions                              # the session of this terminal
bench agent permissions --in hq/search --agent codex # as codex gets them
```

It shows the rules, where they come from, and the arguments for the agent. It changes nothing.

bench translates the rules for each agent:

| Agent | How | Commands |
| --- | --- | --- |
| `claude` | `--settings` with a file | `allow_commands` and `ask_commands` |
| `agy` | `--settings` with a file. It includes the rules from your own `settings.json`, as they are at that moment | `allow_commands` and `ask_commands` |
| `codex` | `-c` with a permission profile, for its sandbox | Not supported. bench warns when you set some |
| Your own | Not at all. bench warns that nothing limits the agent | Not supported |

How far this goes depends on the agent:

- `codex` runs its commands in a sandbox, so the rules count for everything they do.
- `claude` applies them to its own file tools and to redirects such as `> file`. Another shell command you let it run can still change a file, so don't allow commands that do.
- `agy` applies them to its own file tools. Its docs don't say what they mean for shell commands.
- To commit in a worktree, an agent needs to write a repo's `refs`. So the rules don't keep it from moving a branch with git.
- In a normal clone, git's data is inside the main worktree. If that is on a protected branch, `codex` can't commit in the clone's other worktrees. Bare repos don't have this problem, once they have a `logs` directory.
- An agent keeps the rules it started with. Open or swap again after you change them, or add a repo that isn't in the topic's usual place.
- A member that bench can't open, or that has no usable `worktree_dir`, is left out with a warning.
- For `claude` and `agy`, a path with `*`, `?`, `[`, `]`, or `\` is a `CONFIG_ERROR`, because they would read it as a pattern.
- Don't put `--settings` in your own `command`. bench adds its own after it.

Agents in worktrees and directories that aren't home sessions run without any of this.

## Report the conversation

`agy` and `codex` choose the id themselves. Without a report, the next open starts a new conversation. To report it, let a hook of the agent run this when a conversation starts, and pass the hook's JSON on stdin:

```sh
[ -z "$BENCH_RUN_ID" ] || bench agent record-run >/dev/null
```

The check skips agents that bench didn't launch in a home session. bench reads `session_id` from the JSON of `claude` and `codex`, and `conversationId` from that of `agy`. For `claude`, a report is optional: it confirms the id bench chose. How to set up a hook is in the docs of your agent.

bench launches the agent of a home session with these variables, and its hooks inherit them:

| Variable | Value |
| --- | --- |
| `BENCH_SESSION_ID` | `<home>/<topic>`. Other `bench session` commands in the tab [use it](sessions.md#which-session), too |
| `BENCH_HOME`, `BENCH_TOPIC` | Its two parts |
| `BENCH_AGENT` | Name of the agent |
| `BENCH_RUN_ID` | New for each launch |
| `BENCH_STATE_DIR` | Where bench saves the session |

You can also pass everything yourself:

```sh
bench agent record-run --session hq/search --agent codex --run-id <uuid> --conversation-id <id>
```

`record-run` refuses with `STATE_ERROR`, and saves nothing, when:

- The run isn't the last one bench launched for this agent in the session.
- The session already knows another conversation for it. This also keeps out an agent that your agent starts, since it inherits the variables.
- Another session has the conversation, or bench can't read a session file and so can't tell.
- The JSON comes from a subagent of `agy`.

The same report twice is fine. If another command is changing the session, `record-run` waits up to 5 seconds, because the agent can be faster than the rest of its space.

## Add a connector

1. Write `src/agents/connectors/<name>.ts`. It exports an `AgentConnector`, as described in `src/agents/types.ts`.
2. Add it to `CONNECTORS` in `src/agents/registry.ts`. `--agent`, the config check, and the hints then know its name.
3. If it can start with a prompt and stay interactive, set `supports_prompt`. Then it gets [handoffs](#handoffs).
4. If it can take rules for paths, set `supports_permissions` and write `compilePermissions`. Try the rules with the real agent, most of all in the directory it starts in.
5. Extend the tests in `src/agents/registry.test.ts`. One of them checks that the agent's flags and fields stay in its connector.
6. Add it to the tables above.
