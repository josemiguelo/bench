# Views

bench opens your worktrees in your terminal multiplexer. Each one gets a space, with the tabs your [layout](config.md#layouts) describes.

```sh
bench wt open fix                  # a worktree
bench wt open                      # the worktree you are in
bench wt add fix --open            # create it, then open it
bench wt remove fix --close-view   # remove it, then close its space
bench view open ~/notes            # any folder
```

You need a multiplexer only for these. Everything else in bench works without one.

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

The space of a worktree is named `<repo> <worktree>`, such as `app fix`. With `bench view open` it has the folder's name, or `--name`.

| The multiplexer has | bench does |
| --- | --- |
| No space with this name | Creates it with all tabs, then shows the tab with `focus`, or else the first one |
| One, on the same folder | Shows it. Its tabs stay as they are |
| One, on another folder or another machine | Refuses with `VIEW_CONFLICT` |
| More than one | Refuses with `VIEW_CONFLICT` |

`--background` opens the space without showing it.

If a tab can't be created, the space stays open with the tabs it has. bench exits 1 and tells you how to close it.

## Which layout

The first match wins:

1. `--layout <name>`, from your global config
2. The repo's `layout`, from [its config](config.md#layers)
3. `default_layout` in your global config
4. One tab with a plain shell

- A layout name that doesn't exist is an error.
- bench reads the repo's config from its root, not from the worktree. A branch can't bring its own layout.
- `bench view open` uses the config of the repo the folder is in, if there is one.

**Agents.** `<agent>` in a tab's `command` or `shell` stands for the agent: `--agent`, then the layout's `default_agent`, then the global one. If a tab uses it and none is set, bench stops. `--agent` takes one program, without arguments.

**Commands.** `command` runs without a shell. `shell` runs with `zsh -c`, so it needs zsh. A tab with neither is a plain shell.

**Trust.** A layout written in a repo's `.bench.toml` can run commands only if the repo is in your [`trusted_roots`](config.md#trust). Otherwise bench stops with `UNTRUSTED_LAYOUT`. Layouts in your global config always work, also when a repo picks one by name.

## Open a tab

```sh
bench view open-tab --space app --name logs --folder . -- tail -f app.log
bench view open-tab --space app --name logs --folder . --shell 'tail -f *.log | grep error'
```

| Flag | Effect |
| --- | --- |
| `--space` | Id or name of the space. bench tries the id first |
| `--name`, `--folder` | Name of the tab, and the folder it starts in |
| `--shell`, or `-- <args>...` | What to run. Without either, a plain shell |
| `--select` | Shows the tab. Otherwise it opens in the background |
| `--ensure` | Uses a tab that already has this name. Otherwise that is `VIEW_EXISTS`. bench doesn't check what runs in it |
| `--worktree` | Marks the new tab as a worktree. If the multiplexer can't do that, bench stops before it opens the tab |

## Close a space

```sh
bench view close --name 'app fix' --expect-folder ~/code/app/all_worktrees/fix
```

Closing a space ends its terminals and everything in them.

- Pass either `--name` or `--id`.
- `--expect-folder` closes the space only if it is on that folder. The folder can be gone already.
- `--if-open` accepts that there is no such space. It never hides other problems: the multiplexer doesn't answer, two spaces have the name, or the folder is another one.

`bench wt remove --close-view` checks the folder and works like `--if-open`. It closes the space last. If you run it in that same space, your terminal closes too, so you may not see the result.

## Close a tab

```sh
bench view close-tab --space app --name logs
bench view close-tab --id <tab-id>
```

Closing a tab ends its terminals.

- Pass either `--id` alone, or both `--space` and `--name`. `--space` takes an id or a name.
- If more than one tab in the space has the name, bench refuses with `VIEW_CONFLICT` and lists their ids.
- `--if-open` accepts that there is no such tab or space. It never hides other problems.

## Plans

Every command here takes `--plan`. It names the multiplexer, and only asks it for its list of spaces. When it isn't running, you still see the space, layout, and tabs:

- `wt open` and the `view` commands then can't go on, so that is a blocker.
- `wt add --open` and `wt remove --close-view` print a warning. They would still change the worktree, then fail on the space.

## Connectors

A connector teaches bench one multiplexer.

| Name | Multiplexer |
| --- | --- |
| `herdr` | [Herdr](connectors/herdr.md) |

The rules on this page are the same for every connector: when to reuse a space, what counts as a conflict, what `--ensure` and `--if-open` accept, and what `--plan` may do. They are in `src/mux/views.ts`. A connector only does single steps.

### Add one

1. Write `src/mux/connectors/<name>.ts`. It exports a factory that takes `env` and `cwd` and returns a `MuxConnector`, as described in `src/mux/types.ts`.
2. Add it to `CONNECTORS` in `src/mux/registry.ts`. `--mux`, `BENCH_MUX`, the config check, and the hints then know its name.
3. Test it against a fake of its program, as in `herdr.test.ts`. Tests must never reach a real multiplexer.
4. Write `docs/connectors/<name>.md` and add it to the table above.

| Method | Does |
| --- | --- |
| `listSpaces` | Lists every space with its id, name, folder, and tabs. It only reads |
| `createSpace` | Creates a space with one tab, and returns both ids |
| `createTab` | Adds a tab to a space |
| `selectSpace`, `selectTab` | Shows a space, or a tab in it |
| `closeSpace`, `closeTab` | Ends a space, or one tab, and everything in it, without asking |
| `markWorktreeTab` | Optional. Marks a tab as a worktree |

What bench relies on:

- **Failures are errors.** Every method throws `MUX_ERROR`. When the multiplexer isn't running, `listSpaces` throws too. An empty list means that there are no spaces.
- **Creating never moves the focus.** bench shows the right tab once all of them are there.
- **`argv` runs directly.** Never join it into a shell line. If the multiplexer only takes a shell line, quote each argument.
- **`folder` is where the space was opened**, not where its terminal is now. Leave it out when you can't tell. bench then refuses to reuse the space.
- **`machine` is set for a space on another computer.** bench never reuses those.
- **Everything about the multiplexer stays in its connector**: programs, environment variables, and hints. A test checks this for `herdr`. Extend it for yours.

For tmux, for example, a space could be a session and a tab a window.
