# Sessions

`bench session` opens your worktrees and directories in your terminal multiplexer. Each one gets a space, with the tabs your [layout](config.md#layouts) describes.

```sh
bench session open fix             # a worktree
bench session open                 # the worktree you are in
bench session open --cwd ~/notes
bench session close fix            # end its terminals, keep the worktree
```

These commands keep no records. They look at what is open in your multiplexer each time. They never create, change, or remove a worktree or branch: that is what [`bench wt`](worktrees.md) does, and it never needs a multiplexer.

## Choose a multiplexer

The first match wins:

1. `--mux <name>`
2. `BENCH_MUX`
3. `mux` in your [global config](config.md#global-config)

```toml
mux = "herdr"
```

There is no default, and bench never guesses which one you use. Without a choice, it stops with `MUX_NOT_CONFIGURED` before it changes anything. A name it doesn't know is `UNKNOWN_MUX`, or a config error if it comes from your config. [Connectors](#connectors) lists the names.

## Open a space

There are two forms. Mixing them is a `USAGE_ERROR`.

| | Worktree | Directory |
| --- | --- | --- |
| Command | `bench session open [<name>]` | `bench session open --cwd <dir>` |
| Opens | The worktree with that directory name or branch, or the one you are in | Any directory that exists |
| Other repo | `--repo <path\|name>` | Not allowed |
| Name of the space, without `--name` | `<repo> <worktree>`, such as `app fix` | The directory's name |

The worktree has to exist. Create it first with [`bench wt add`](worktrees.md#add-a-worktree).

| The multiplexer has | bench does |
| --- | --- |
| No space with this name | Creates it with all tabs, then shows the tab with `focus`, or else the first one |
| One, on the same directory | Shows it. Its tabs stay as they are |
| One, on another directory or another machine | Refuses with `MUX_CONFLICT` |
| More than one | Refuses with `MUX_CONFLICT` |

`--name <space>` gives the space another name. `bench session close` then needs that name too: `--name <space>`.

`--dont-focus` opens the space without showing it. The focus stays where it is.

If a tab can't be created, the space stays open with the tabs it has. bench exits 1 and tells you how to close it.

## Which layout

The first match wins:

1. `--layout <name>`, from your global config
2. The repo's `layout`, from [its config](config.md#layers)
3. `default_layout` in your global config
4. One tab with a plain shell

- A layout name that doesn't exist is an error.
- bench reads the repo's config from its root, not from the worktree. A branch can't bring its own layout.
- `--cwd` uses the config of the repo the directory is in, if there is one.

**Commands.** `command` runs directly, without a shell. For pipes and globs, name the shell: `command = ["sh", "-c", "tail -f *.log | grep error"]`. A tab without a `command` or `role` is a plain shell.

**Roles.** `role = "agent"` marks the tab for the agent. bench can't launch it yet, and never opens a plain shell instead: `open` stops with `NOT_IMPLEMENTED` before it asks the multiplexer anything. `--plan` still shows the layout, with that error as a blocker.

**Agents.** The agent for that tab is `--agent`, then `default_agent` in your global config. `--agent` takes a name, such as `claude`, not a path or arguments. Without a tab with this role, `--agent` is a `USAGE_ERROR`.

**Trust.** A repo's `.bench.toml` can choose a layout that runs commands or has a tab with a `role` only if the repo is in your [`trusted_roots`](config.md#trust). Otherwise bench stops with `UNTRUSTED_LAYOUT`, whether the file writes the layout itself or names one of yours. A layout you choose always works: with `--layout`, in `[repos.<name>]`, or as `default_layout`. So does one with only plain shells.

## Open a tab

```sh
bench session open-tab --space app --name logs --cwd . -- tail -f app.log
bench session open-tab --space app --name logs --cwd . -- sh -c 'tail -f *.log | grep error'
```

| Flag | Effect |
| --- | --- |
| `--space` | Id or name of the space. bench tries the id first |
| `--name`, `--cwd` | Name of the tab, and the directory it starts in |
| `-- <args>...` | What to run, directly and without a shell. Without it, a plain shell |
| `--select` | Shows the tab. Otherwise the focus stays where it is |
| `--ensure` | Uses a tab that already has this name. Otherwise that is `MUX_EXISTS`. bench doesn't check what runs in it. More than one such tab is always a `MUX_CONFLICT` |

bench doesn't open or close tabs in a space on another machine. That is a `MUX_CONFLICT`.

## Close a space

```sh
bench session close fix
bench session close --name notes --expect-cwd ~/notes
```

Closing a space ends its terminals and everything in them. It never removes the worktree or branch.

| | Worktree | Any space |
| --- | --- | --- |
| Command | `bench session close [<name>]` | `bench session close --id <id>`, or `--name <space>` |
| Other repo | `--repo <path\|name>` | Not allowed |
| Directory check | Always: the space has to be on the worktree's directory | Only with `--expect-cwd`. The directory can be gone already |

Mixing the two forms is a `USAGE_ERROR`.

`--if-open` accepts that there is no such space. It never hides other problems: the multiplexer doesn't answer, two spaces have the name, or the directory is another one.

To clean up a worktree completely, close its space first, from a terminal outside it:

```sh
bench session close fix --if-open
bench wt remove fix
```

If you close the space you are in, your own terminal ends too. After `bench wt remove`, bench no longer knows the worktree, so close its space with `--name 'app fix'`.

## Close a tab

```sh
bench session close-tab --space app --name logs
bench session close-tab --id <tab-id>
```

Closing a tab ends its terminals.

- Pass either `--id` alone, or both `--space` and `--name`. `--space` takes an id or a name.
- If more than one tab in the space has the name, bench refuses with `MUX_CONFLICT` and lists their ids.
- `--if-open` accepts that there is no such tab or space. It never hides other problems.

## Plans

Every command here takes `--plan`. It names the multiplexer, and only asks it for its list of spaces. When it isn't running, that is a blocker. `open` still shows you the space, layout, and tabs.

## Connectors

A connector teaches bench one multiplexer.

| Name | Multiplexer |
| --- | --- |
| `herdr` | [Herdr](connectors/herdr.md) |

The rules on this page are the same for every connector: when to reuse a space, what counts as a conflict, what `--ensure` and `--if-open` accept, and what `--plan` may do. They are in `src/mux/spaces.ts`. A connector only does single steps.

### Add one

1. Write `src/mux/connectors/<name>.ts`. It exports a factory that takes `env` and `cwd` and returns a `MuxConnector`, as described in `src/mux/types.ts`.
2. Add it to `CONNECTORS` in `src/mux/registry.ts`. `--mux`, `BENCH_MUX`, the config check, and the hints then know its name.
3. Test it against a fake of its program, as in `herdr.test.ts`. Tests must never reach a real multiplexer.
4. Write `docs/connectors/<name>.md` and add it to the table above.

| Method | Does |
| --- | --- |
| `listSpaces` | Lists every space with its id, name, cwd, and tabs. It only reads |
| `createSpace` | Creates a space with one tab, and returns both ids |
| `createTab` | Adds a tab to a space |
| `selectSpace`, `selectTab` | Shows a space, or a tab in it |
| `closeSpace`, `closeTab` | Ends a space, or one tab, and everything in it, without asking |

What bench relies on:

- **Failures are errors.** Every method throws `MUX_ERROR`. When the multiplexer isn't running, `listSpaces` throws too. An empty list means that there are no spaces.
- **Creating never moves the focus.** bench shows the right tab once all of them are there.
- **`argv` runs directly.** Never join it into a shell line. If the multiplexer only takes a shell line, quote each argument.
- **`cwd` is where the space was opened**, not where its terminal is now. Leave it out when you can't tell. bench then refuses to reuse the space.
- **`machine` is set for a space on another computer.** bench never reuses those, or opens or closes tabs in them.
- **Everything about the multiplexer stays in its connector**: programs, environment variables, and hints. A test checks this for `herdr`. Extend it for yours.

For tmux, for example, a space could be a session and a tab a window.
