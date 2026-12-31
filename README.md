# bench

bench is a CLI for your git worktrees, terminal sessions, and coding agents. It ships as one binary with no runtime dependencies and runs on Linux and macOS.

**Status:** early. All commands below work.

## Explicit over hidden

- **No guessing.** Unknown commands, unknown flags, and missing values are errors.
- **Failures are visible.** Every error has a stable code and a non-zero exit code.
- **Config is optional and traceable.** bench works in any git repo without config. When you add some, it tells you which file each value comes from.
- **Unknown is never good news.** When bench can't read a worktree's state, it says `unknown` and why. It never reports clean or 0.
- **Output is predictable.** Results go to stdout and errors to stderr. With `--json`, you get one JSON object on stdout either way.
- **Your arguments stay yours.** bench never interprets anything after `--`.

## Commands

| Group | Commands |
| --- | --- |
| `bench config` | `show`, `validate` |
| `bench wt` | `list`, `show`, `add`, `merge`, `remove` |
| `bench session` | `list`, `inspect`, `open`, `add-repo`, `repair`, `handoff`, `close`, `finish`, `drop`, `open-tab`, `close-tab`, `save-layout` |
| `bench agent` | `swap`, `permissions`, `record-run` |

Run `bench --help` or `bench <group> --help` for details.

## Look at your worktrees

Run this in any git repo. You don't need any config:

```sh
bench wt list       # the repo you are in
bench wt show main  # one worktree, by directory name or branch
bench wt list --repo ~/code/app
```

These commands only read. They never fetch, prune, or change a repo. [docs/worktrees.md](docs/worktrees.md) explains the output.

## Add and remove worktrees

`wt add` needs `worktree_dir` in your [config](#configure), the directory for new worktrees. In a normal clone, it must be outside the working tree, such as `../{{repo}}-worktrees`:

```sh
bench wt add fix --plan            # see what would happen
bench wt add fix                   # new branch and worktree from the default branch
bench wt remove fix                # keeps the branch
bench wt remove fix --delete-branch
```

bench never removes the default or a protected branch. It refuses to remove uncommitted work or an unmerged branch unless you say so, and your own hooks can guard a removal. [docs/worktrees.md](docs/worktrees.md#remove-a-worktree) has the rules.

## Merge a worktree

```sh
bench wt merge fix --plan          # see what would happen
bench wt merge fix                 # into the default branch
bench wt merge fix --rebase        # rebase first if the default branch has new commits
```

bench runs your `pre_merge` hooks on the branch, and then fast-forwards the target. If the target has new commits, it refuses, unless you pass `--rebase` or set `merge_strategy = "rebase"`. It never squashes, stashes, or pushes, and it keeps the worktree and branch. [docs/worktrees.md](docs/worktrees.md#merge-a-worktree) has the rules.

## Open a session

bench can open a worktree, or any directory, in your terminal multiplexer, with the tabs from your layout:

```sh
export BENCH_MUX=herdr             # or set mux in your config
bench session open fix
bench session open --cwd ~/notes
bench session close fix            # keeps the worktree
```

In a [home](docs/config.md#homes), a session is work on one topic. bench remembers it when you close its space:

```sh
bench session open search --home hq
bench session add-repo app --in hq/search   # a worktree of a member repo
bench session list --live
bench session inspect hq/search
bench session close --in hq/search
bench session finish hq/search --plan       # merge its branches, then clean up
bench session drop hq/search --plan         # clean up without merging
```

[docs/sessions.md](docs/sessions.md) covers layouts, single tabs, home sessions, and closing spaces, and how to add another multiplexer. Herdr is the only one built in so far.

## Launch your agent

Give a tab in your layout `role = "agent"`, and bench runs `claude`, `codex`, `agy`, or a command of your own in it:

```sh
bench session open fix --agent codex
bench session open search --home hq --agent claude
```

A home session goes back to its own conversation when you open it again, never to the latest one in the directory. `bench agent swap codex` switches it to another agent, and passes on what the last one wrote in the session's handoff. bench also tells the agent to stay out of the checkout all sessions share; `bench agent permissions` shows the rules. `codex` and `agy` need a small hook for that. [docs/agents.md](docs/agents.md) has the details.

## Configure

Config is optional. A repo can carry its own settings in `.bench.toml`:

```toml
default_branch = "main"
protected_refs = ["release"]
```

Your defaults, repo names, and homes that group repos go in `~/.config/bench/config.toml`. Private additions go in `config.local.toml` next to it.

```toml
worktree_dir = "worktrees"

[repos.app]
path = "~/code/app"
```

Then you can use names from anywhere:

```sh
bench config validate
bench config show
bench wt list --repo app
bench wt list --all
```

[docs/config.md](docs/config.md) covers every field.

## Build and test

You need [Bun](https://bun.sh) 1.4.3 or newer, and git 2.36 or newer.

```sh
bun install
bun run build        # writes build/bench
./build/bench --help

bun run test
bun run typecheck
```

## Docs

- [Configuration](docs/config.md): global and repo config, homes, layouts, hooks, trust
- [Worktrees](docs/worktrees.md): what `bench wt` reports, and how it adds, merges, and removes worktrees
- [Sessions](docs/sessions.md): how bench uses your terminal multiplexer, and how to add one
- [Agents](docs/agents.md): which agent a tab gets, how sessions keep their conversation, and how to add an agent
- [CLI contract](docs/cli-contract.md): exit codes, JSON output, flag rules, error codes
- [AGENTS.md](AGENTS.md): repo layout and conventions for contributors and coding agents
