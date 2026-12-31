# Configuration

bench works without any config. Add some when you want defaults, names for your repos, or homes that group them.

| File | Holds |
| --- | --- |
| `~/.config/bench/config.toml` | Your global defaults, homes, layouts, and named repos |
| `~/.config/bench/config.local.toml` | Private or per-machine additions, merged on top |
| `.bench.toml` in a repo | That repo's own settings |

All of them are optional. bench only reads these files. It never writes them.

```sh
bench config validate         # check everything
bench config show             # print what bench reads, and from which file
bench config show --repo app  # include the settings of one repo
```

Both commands cover the global files and every home's `.bench.toml`. Inside a git repo, or with `--repo`, they cover that repo too, even if it has no `.bench.toml`. `config show` then prints its settings with every layer applied.

## Where bench looks for the global files

The first match wins:

1. `--config-dir <dir>`
2. `BENCH_CONFIG_DIR`
3. `$XDG_CONFIG_HOME/bench`, when `XDG_CONFIG_HOME` is an absolute path
4. `~/.config/bench`

`--config-dir` and `BENCH_CONFIG_DIR` accept `~`, `~/...`, and paths relative to the current directory. Empty variables count as unset. bench reads only `config.toml` and `config.local.toml` there.

## Rules for every file

- A field bench doesn't know is an error, at every level.
- Names of homes, repos, members, layouts, and agents start with a letter or digit and use only letters, digits, `.`, `_`, and `-`. Quote names that contain a dot: `[layouts."my.layout"]`.
- Paths are absolute or start with `~/`. `worktree_dir` is the exception: it is relative to the repo, without `..`.
- Strings can't be empty or blank, except arguments after the first in a command.
- Commands are lists: the program, then its arguments. bench doesn't pass them through a shell.
- `bench config validate` reports every problem in every file at once.

## Global config

```toml
default_layout = "dev"
default_agent = "claude"
review_command = ["git", "diff", "origin/HEAD...HEAD"]
trusted_roots = ["~/code"]

[homes]
hq = "~/code/hq"

[layouts.dev]
tabs = [
  { name = "edit", command = ["vi", "."], focus = true },
  { name = "logs", shell = "tail -f *.log | grep -i error" },
  { name = "terminal" },
]

[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `worktree_dir` | string | `all_worktrees` | Where a repo keeps its worktrees, relative to the repo |
| `default_layout` | string | none | Name of a layout in `[layouts]` |
| `default_agent` | string | none | Agent to use when nothing else sets one |
| `mux` | string | none | Terminal multiplexer for [sessions](sessions.md#choose-a-multiplexer), such as `herdr`. `--mux` and `BENCH_MUX` win over it |
| `review_command` | command | none | Command that starts a review |
| `trusted_roots` | list of paths | `[]` | See [Trust](#trust) |
| `[homes]` | name = path | none | Your [homes](#homes) |
| `[home_extensions.<home>.members.<name>]` | table | none | Extra [members](#homes) for a home |
| `[layouts.<name>]` | table | none | Named [layouts](#layouts) |
| `[repos.<name>]` | table | none | [Named repos](#named-repos) |

### Named repos

`[repos.<name>]` gives a repo a name and, if you like, settings. It suits repos without a `.bench.toml`, such as upstream forks.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | path | required | Path of the repo |
| any [repo setting](#repo-settings) | | none | Same as in `.bench.toml` |

- Use the name from anywhere: `bench wt list --repo fork`.
- bench applies the settings whenever you work on that repo, also when you are inside it or pass its path.
- Repos you don't name still work from inside them, or with `--repo <path>`.

### How config.local.toml merges

| Setting | Rule |
| --- | --- |
| `worktree_dir`, `default_layout`, `default_agent`, `mux`, `review_command` | The local value replaces the main one |
| `trusted_roots` | Both lists count |
| `[homes]` | Local adds homes. The same name replaces the path |
| `[layouts]` | Local adds layouts. The same name replaces the whole layout |
| `[home_extensions]` | Local adds members. The same member name replaces the member, except `protected_refs`, which add up |
| `[repos]` | Local adds repos. For the same name, it replaces the fields and hook phases it sets, except `protected_refs`, which add up. It needs `path` only for a new name |

Two homes can't point to the same repo. TOML itself rejects a name that appears twice in one file.

Keep `config.toml` with your public dotfiles and `config.local.toml` out of them.

## Repo config

Put `.bench.toml` in the root of a repo. Every field is optional:

```toml
default_branch = "main"
protected_refs = ["release"]
layout = "dev"

[[hooks.post_add]]
name = "install"
argv = ["bun", "install"]
timeout_ms = 120000

[[hooks.pre_merge]]
argv = ["bun", "test"]
```

### Which .bench.toml counts

- **In a worktree or a normal clone:** the file in that worktree, committed or not. If it has none, the repo has none.
- **In a bare repo, or through a home or member name:** the file in `<repo>/<worktree_dir>/<default branch>`. If there is none, the one committed at `HEAD`.

`bench wt add`, `merge`, and `remove`, and `bench session open`, always use the second rule in a bare repo, and the main worktree's file in a normal clone. The same hooks, layout, and protected refs then apply wherever you run them.

For the second case, `worktree_dir` and the default branch come from your global config, then from the repo's `HEAD`. bench can't use `.bench.toml` to find `.bench.toml`.

`bench config show` names a committed file as `<repo>@HEAD:.bench.toml`.

### Repo settings

These work in `.bench.toml` and in `[repos.<name>]`:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `default_branch` | string | see below | Main branch |
| `protected_refs` | list of strings | `[]` | Branches to protect. See [Protected refs](#protected-refs) |
| `worktree_dir` | string | global `worktree_dir` | Where worktrees go, relative to the repo |
| `layout` | string or [layout](#layouts) | global `default_layout` | Name of a global layout, which must exist, or a layout of its own |
| `review_command` | command | global `review_command` | Command that starts a review |
| `depends_on` | list of strings | `[]` | Names of repos this one needs. bench doesn't check them yet |
| `hooks` | table | none | See [Hooks](#hooks) |

### Layers

bench applies these in order. For each field, and each hook phase, the last one that sets it wins:

1. Global defaults
2. `[repos.<name>]`, with `config.local.toml` merged in
3. The repo's `.bench.toml`

`.bench.toml` wins over `[repos.<name>]`, but never silently. When it changes a value you set there, bench prints a warning that names the setting and both files.

A field you leave out changes nothing. A `.bench.toml` with only hooks keeps your global `default_layout`.

### Protected refs

`protected_refs` add up instead. bench protects the default branch, plus every ref listed in `[repos.<name>]`, in `.bench.toml`, or by any home the repo is a member of. `config.toml`, `config.local.toml`, and [home extensions](#homes) add up too. Each of these can add protection but never remove it. `bench config show --repo <repo>` says which files protect each ref.

### Conflicts

These are errors, because bench can't tell which one you mean:

- Two `[repos]` entries for the same repo.
- A repo and a home with the same name but different paths.
- A `layout` name your global config doesn't declare. For a name in a repo's `.bench.toml`, `bench wt list` and `bench wt show` only warn, so you can still look at a repo you cloned.
- A `.bench.toml` that disagrees with the way bench found it. In a bare repo, bench uses `worktree_dir` and `default_branch` from `[repos.<name>]` to find the file. If the file then sets a different value, make the two match.

### Default branch

Without a configured `default_branch`, bench uses `origin/HEAD`, then the repo's `HEAD`. If neither names a branch, the default branch is unknown. bench never guesses `main` or `master`, and always shows where the answer comes from.

### Hooks

Each phase takes a list of hooks, in order: `post_add`, `pre_merge`, `pre_remove`, `post_merge`.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | none | Label for the hook |
| `argv` | command | required | What to run |
| `timeout_ms` | whole number above 0 | none | Time limit in milliseconds |
| `fail_closed` | boolean | `true` | Whether a failing hook stops the operation |

`bench wt add` runs `post_add` in the new worktree. `bench wt remove` runs `pre_remove` in the worktree before it removes anything. `bench wt merge` runs `pre_merge` after the rebase and before the target moves, and `post_merge` after it moved. Both run in the worktree of the merged branch, and neither runs when there is nothing to merge.

Hooks run one after the other, without a shell and without input. bench shows their output when they are done. The first one that fails stops the rest, unless it has `fail_closed = false`: then bench warns and goes on. A program that is missing or too slow counts as failed. On a timeout, bench also ends what the hook started.

Arguments can contain placeholders:

| Placeholder | Value |
| --- | --- |
| `{{worktree}}` | Path of the worktree |
| `{{main}}` | Path of the worktree that has the default branch |
| `{{bare_path}}` | The repo's git directory: the bare repo, or `.git` in a normal clone |
| `{{repo}}` | Name of the repo |
| `{{branch}}` | Branch of the worktree |
| `{{handle}}` | Directory name of the worktree |
| `{{target}}` | Branch the merge goes into. Only merge hooks have it |

```toml
[[hooks.pre_remove]]
name = "keep-env"
argv = ["cmp", "{{worktree}}/.env", "{{main}}/.env"]
```

An unknown placeholder, or one without a value, stops the command before anything happens, even with `fail_closed = false`. For example, `{{main}}` has no value when no worktree has the default branch.

`--skip-hooks` skips all of them. `--plan` shows them with their placeholders filled in.

### Trust

A `.bench.toml` can name commands, and anyone who can change the repo can change them. bench marks a repo as trusted only when it is inside one of your `trusted_roots`. `~/code` covers `~/code/app`, but not `~/code-other`.

Hooks from your global config always run. Hooks from a `.bench.toml` run only in a trusted repo. Otherwise bench stops with `UNTRUSTED_HOOK`, and never skips them silently. It also stops when an untrusted `.bench.toml` turns off hooks you set in `[repos.<name>]`.

A layout written in a `.bench.toml` works the same way: if it runs commands, bench opens it only in a trusted repo.

`bench config show` and `--json` report `trusted`.

## Homes

A home is a repo that groups others. It says which agents can work there and which repos are members. A `[home]` table in `.bench.toml` makes a repo a home:

```toml
[home]
env_var = "HQ_HOME"
allowed_agents = ["claude", "codex"]
default_agent = "claude"
self_review_prefix = "HQ"

[home.members.app]
path = "~/code/app"
review_prefix = "APP"

[home.members.lib]
path = "~/code/lib"
review_prefix = "LIB"
base_branch = "develop"
target_branch = "main"
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | string | directory name | Name of the home. The name in your `[homes]` wins |
| `env_var` | string | required | Environment variable for the home. Capital letters, digits, and `_`, starting with a letter |
| `allowed_agents` | list of strings | required | At least one agent name, without repeats |
| `default_agent` | string | required | One of `allowed_agents` |
| `self_review_prefix` | string | none | Prefix for reviews of the home itself |
| `members` | table | none | One table per member |

Each member:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | path | required | Path of the member's repo |
| `review_prefix` | string | required | Prefix for the repo's reviews |
| `base_branch` | string | none | Branch new work starts from |
| `target_branch` | string | none | Branch work merges into |
| `protected_refs` | list of strings | `[]` | Branches to protect, on top of the repo's own |

List your homes in the global config, so bench can find them and their members by name from anywhere:

```toml
[homes]
hq = "~/code/hq"
```

To add private members to a public home, put them in `config.local.toml`:

```toml
[home_extensions.hq.members.side-project]
path = "~/code/side-project"
review_prefix = "SIDE"
```

An extension replaces a member with the same name, except its `protected_refs`: those add up. If it changes the `path`, they apply to the repo at the new path.

## Layouts

A layout says which tabs a space in your terminal multiplexer gets. [sessions.md](sessions.md) explains how bench picks and opens one. `<agent>` in a `command` or `shell` stands for the agent.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `default_agent` | string | none | Agent for this layout |
| `tabs` | list of tables | required | At least one tab, in order |

Each tab:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | required | Tab title |
| `command` | command | none | Program to run, without a shell |
| `shell` | string | none | Command line for `zsh -c`, for pipes and globs |
| `role` | string | none | `"agent"` marks the tab for the agent. At most one per layout |
| `focus` | boolean | `false` | Whether the tab starts focused. At most one per layout |

A tab sets at most one of `command`, `shell`, and `role`. With none of them, it is a plain shell.

Only `role` makes a tab the agent's tab. Its name never does. bench can't launch such a tab yet: [`session open`](sessions.md#which-layout) stops with `NOT_IMPLEMENTED`.

A repo can have a layout of its own in `.bench.toml`:

```toml
[layout]
tabs = [{ name = "edit", command = ["vi", "."] }, { name = "terminal" }]
```
