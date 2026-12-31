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
- Paths are absolute or start with `~/`. Only [`worktree_dir`](#worktree-directory) can also be relative.
- Strings can't be empty or blank, except arguments after the first in a command.
- Commands are lists: the program, then its arguments. bench doesn't pass them through a shell. For pipes, globs, or variables, name one yourself: `["sh", "-c", "tail -f *.log | grep error"]`.
- `bench config validate` reports every problem in every file at once.

## Global config

```toml
worktree_dir = "worktrees"
default_layout = "dev"
default_agent = "claude"
trusted_roots = ["~/code"]

[homes]
hq = "~/code/hq"

[layouts.dev]
tabs = [
  { name = "edit", command = ["vi", "."], focus = true },
  { name = "logs", command = ["sh", "-c", "tail -f *.log | grep -i error"] },
  { name = "terminal" },
]

[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `worktree_dir` | string | none | Where `bench wt add` puts new worktrees. Only `wt add` needs it. See [Worktree directory](#worktree-directory) |
| `remote` | string | `origin` | Git remote that bench compares with, and whose `HEAD` can name the [default branch](#default-branch). No spaces or `/`, and no `-` at the start |
| `merge_strategy` | string | `ff-only` | What `bench wt merge` does when the target has new commits: `ff-only` refuses, `rebase` rebases the branch first. `--ff-only` and `--rebase` win over it |
| `default_layout` | string | none | Name of a layout in `[layouts]` |
| `default_agent` | string | none | [Agent](agents.md#which-agent) for the layout tab with `role = "agent"`, unless `--agent` names another. Has to be built in, or in `[agents]` |
| `mux` | string | none | Terminal multiplexer for [sessions](sessions.md#choose-a-multiplexer), such as `herdr`. `--mux` and `BENCH_MUX` win over it |
| `trusted_roots` | list of paths | `[]` | See [Trust](#trust) |
| `[homes]` | name = path | none | Your [homes](#homes) |
| `[home_extensions.<home>.members.<name>]` | table | none | Extra [members](#homes) for a home |
| `[agents.<name>]` | table | none | Your own [agents](agents.md#your-own-agents), or other commands for the built-in ones. Its only field is `command` |
| `[layouts.<name>]` | table | none | Named [layouts](#layouts) |
| `[repos.<name>]` | table | none | [Named repos](#named-repos) |

### Named repos

`[repos.<name>]` gives a repo a name and, if you like, settings. It suits repos without a `.bench.toml`, such as upstream forks.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | path | required | Path of the repo's root. See [Paths of repos](#paths-of-repos) |
| any [repo setting](#repo-settings) | | none | Same as in `.bench.toml` |

- Use the name from anywhere: `bench wt list --repo fork`.
- bench applies the settings whenever you work on that repo, also when you are inside it or pass its path.
- Repos you don't name still work from inside them, or with `--repo <path>`.

### Paths of repos

In `[homes]`, `[repos.<name>]`, and members, `path` is the root of a repo: the bare repo, the directory with its `.git` file, or a normal clone. A path to a linked worktree is a `CONFIG_ERROR` that names the root, because settings and protected refs for it wouldn't reach the repo. Every command that works on a repo reports such an entry for it. `bench config show` and `validate` check every path that exists on this machine.

### How config.local.toml merges

| Setting | Rule |
| --- | --- |
| `worktree_dir`, `remote`, `merge_strategy`, `default_layout`, `default_agent`, `mux` | The local value replaces the main one |
| `trusted_roots` | Both lists count |
| `[homes]` | Local adds homes. The same name replaces the path |
| `[agents]` | Local adds agents. The same name replaces the whole entry |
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
- **In a bare repo, or through a home or member name:** the file in the worktree that has the default branch checked out, wherever git has it registered. If there is no such worktree, more than one, or no file in it, the one committed at `HEAD`.

`bench wt add`, `merge`, and `remove`, and `bench session open`, always use the second rule in a bare repo, and the main worktree's file in a normal clone. The same hooks, layout, and protected refs then apply wherever you run them.

For the second case, the default branch comes from `[repos.<name>]`, then the `HEAD` of the remote, then the repo's `HEAD`. The `remote` comes from `[repos.<name>]` or your global config. bench can't use `.bench.toml` to find `.bench.toml`. It never reads a directory git doesn't list as a worktree.

`bench config show` names a committed file as `<repo>@HEAD:.bench.toml`.

### Repo settings

These work in `.bench.toml` and in `[repos.<name>]`:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `default_branch` | string | see below | Main branch |
| `protected_refs` | list of strings | `[]` | Branches to protect. See [Protected refs](#protected-refs) |
| `worktree_dir` | string | global `worktree_dir` | Where `bench wt add` puts new worktrees. See [Worktree directory](#worktree-directory) |
| `remote` | string | global `remote` | Git remote to compare with |
| `merge_strategy` | string | global `merge_strategy` | `ff-only` or `rebase` |
| `layout` | string or [layout](#layouts) | global `default_layout` | Name of a global layout, which must exist, or a layout of its own |
| `hooks` | table | none | See [Hooks](#hooks) |

### Worktree directory

`bench wt add <name>` creates `<worktree_dir>/<name>`. `worktree_dir` can be:

| Form | Example |
| --- | --- |
| Relative to the repo's root, also with `..` | `worktrees`, `../{{repo}}-worktrees` |
| Absolute, or starting with `~/` | `/srv/worktrees/{{repo}}`, `~/worktrees/{{repo}}` |

- `{{repo}}` is the directory name of the repo's root, without `.git` at the end. No other placeholder works here.
- The directory doesn't have to exist.
- In a normal clone, it must be outside the working tree. Otherwise `wt add` stops with `CONFIG_ERROR`. `../{{repo}}-worktrees` works for both bare repos and normal clones.
- A `.bench.toml` can only lead out of the repo if you [trust](#trust) it. Your global config, with `[repos.<name>]`, always can.
- With a directory that several repos share, use `{{repo}}` to keep them apart.

### Layers

bench applies these in order. For each field, and each hook phase, the last one that sets it wins:

1. Global defaults
2. `[repos.<name>]`, with `config.local.toml` merged in
3. The repo's `.bench.toml`

`.bench.toml` wins over `[repos.<name>]`, but never silently. When it changes a value you set there, bench prints a warning that names the setting and both files.

A field you leave out changes nothing. A `.bench.toml` with only hooks keeps your global `default_layout`.

### Protected refs

`protected_refs` add up instead. bench protects the default branch, plus every ref listed in `[repos.<name>]`, in `.bench.toml`, or by any home the repo is a member of. `config.toml`, `config.local.toml`, and [home extensions](#homes) add up too. Each of these can add protection but never remove it. `bench config show --repo <repo>` says which files protect each ref.

When any home has a problem, `bench wt merge` and `bench wt remove` stop with `CONFIG_ERROR`, also with `--plan`: that home could protect the branch. Other commands only warn.

### Conflicts

These are errors, because bench can't tell which one you mean:

- Two `[repos]` entries for the same repo.
- A repo and a home with the same name but different paths.
- A `layout` name your global config doesn't declare. For a name in a repo's `.bench.toml`, `bench wt list` and `bench wt show` only warn, so you can still look at a repo you cloned.
- A `.bench.toml` that disagrees with the way bench found it. In a bare repo, bench uses `default_branch` from `[repos.<name>]` to find the file. If the file then sets a different one, make the two match.

### Default branch

Without a configured `default_branch`, bench uses the `HEAD` of the [`remote`](#global-config), such as `origin/HEAD`, then the repo's `HEAD`. If neither names a branch, the default branch is unknown. bench never guesses `main` or `master`, and always shows where the answer comes from.

### Hooks

Each phase takes a list of hooks, in order: `post_add`, `pre_merge`, `pre_remove`, `post_merge`.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | none | Label for the hook |
| `argv` | command | required | What to run |
| `timeout_ms` | whole number above 0 | none | Time limit in milliseconds |
| `fail_closed` | boolean | `true` | Whether a failing hook stops the operation |

`bench wt add` runs `post_add` in the new worktree. `bench wt remove` runs `pre_remove` in the worktree before it removes anything. `bench wt merge` runs `pre_merge` after the rebase, if there is one, and before the target moves, and `post_merge` after it moved. Both run in the worktree of the merged branch, and neither runs when there is nothing to merge.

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

A layout that a `.bench.toml` writes or names works the same way: if it runs commands, bench opens it only in a trusted repo.

A `worktree_dir` in a `.bench.toml` can lead out of the repo only in a trusted repo. Otherwise `bench wt add` stops with `CONFIG_ERROR`.

A [home](#homes) has to be trusted before bench opens [sessions](sessions.md#home-sessions) in it.

`bench config show` and `--json` report `trusted`.

## Homes

A home is a repo that groups others. It says which repos are members, and can protect their branches. A `[home]` table in `.bench.toml` makes a repo a home. It can be empty:

```toml
[home.members.app]
path = "~/code/app"

[home.members.lib]
path = "~/code/lib"
protected_refs = ["release"]
base_branch = "develop"
target_branch = "develop"

[home.members.docs]
path = "~/code/docs"
depends_on = ["app", "lib"]
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `members` | table | none | One table per member |
| `allowed_agents` | list of names | any agent | The only [agents](agents.md#which-agent) the home's sessions can run. At least one |
| `default_agent` | string | your global one | Agent for the home's sessions. Has to be in `allowed_agents`, if that is set |
| `permissions` | table | none | More [permissions](#permissions-of-a-home) for the home's agents |

bench has to know every agent the home names: built in, or in your `[agents]`. Otherwise it is a `CONFIG_ERROR` for the `config` commands and for a session that needs an agent, and a warning when you only work on the repo.

Each member:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | path | required | Path of the member's root. See [Paths of repos](#paths-of-repos) |
| `protected_refs` | list of strings | `[]` | Branches to protect, on top of the repo's own |
| `base_branch` | string | the repo's default branch | Where [`bench session add-repo`](sessions.md#add-a-repo) starts a new branch. Any ref works, such as `origin/develop` |
| `target_branch` | string | the repo's default branch | The local branch [`bench session finish`](sessions.md#finish-a-session) merges into |
| `depends_on` | list of names | `[]` | Members that `finish` merges before this one |

The names in `depends_on` have to be members of the same home, from `.bench.toml` or an extension. A member that depends on itself, also through others, is a config error.

### Permissions of a home

bench keeps the agents of a home's sessions [out of the checkouts they share](agents.md#permissions). `[home.permissions]` adds to that. Every field is optional:

```toml
[home.permissions]
read = ["~/notes"]
write = ["~/.cache/app"]
deny_write = ["~/notes/archive"]
allow_commands = ["bun test"]
ask_commands = ["git push"]
```

| Field | Type | Meaning |
| --- | --- | --- |
| `read`, `write` | list of paths | What agents can read and change, with everything below it |
| `deny_write` | list of paths | What they can't change. Wins over `write`, also for a path inside of it |
| `allow_commands` | list of strings | How a command starts that they can run without asking |
| `ask_commands` | list of strings | How a command starts that they have to ask for |

Paths are absolute or start with `~/`. Not every agent [supports commands](agents.md#permissions). Like the rest of a session, this needs a [trusted](#trust) home.

List your homes in the global config, so bench can find them and their members by name from anywhere:

```toml
[homes]
hq = "~/code/hq"
```

To add private members to a public home, put them in `config.local.toml`:

```toml
[home_extensions.hq.members.side-project]
path = "~/code/side-project"
```

An extension replaces a member with the same name, except its `protected_refs`: those add up. If it changes the `path`, they apply to the repo at the new path.

## Layouts

A layout says which tabs a space in your terminal multiplexer gets. [sessions.md](sessions.md) explains how bench picks and opens one.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `tabs` | list of tables | required | At least one tab, in order |

Each tab:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | required | Tab title |
| `cwd` | path | the space's directory | Where the tab starts. Absolute, starting with `~/`, or relative to the space's directory |
| `command` | command | none | Program to run, without a shell |
| `role` | string | none | `"agent"` marks the tab for the agent. At most one per layout |
| `focus` | boolean | `false` | Whether the tab starts focused. At most one per layout |

A tab sets `command`, `role`, or neither. With neither, it is a plain shell.

The directory of a `cwd` has to exist when bench opens the space.

Only `role` makes a tab the agent's tab. Its name never does. [agents.md](agents.md) explains which agent it gets.

A repo can have a layout of its own in `.bench.toml`:

```toml
[layout]
tabs = [{ name = "edit", command = ["vi", "."] }, { name = "terminal" }]
```

A `[layout]` table can also be in a file of its own, for [`--layout-file`](sessions.md#which-layout). [`bench session save-layout`](sessions.md#save-a-layout) writes one from the tabs you have open.
