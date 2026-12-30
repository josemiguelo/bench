# Configuration

You declare repos, homes, and layouts in TOML files. bench only reads these files. It never writes them.

```sh
bench config validate    # check everything
bench config show        # print what bench reads, and from which file
```

## Where bench looks

The first match wins:

1. `--config-dir <dir>`
2. `BENCH_CONFIG_DIR`
3. `$XDG_CONFIG_HOME/bench`, when `XDG_CONFIG_HOME` is an absolute path
4. `~/.config/bench`

`--config-dir` and `BENCH_CONFIG_DIR` accept `~`, `~/...`, and paths relative to the current directory. Empty variables count as unset. A directory that doesn't exist is an empty config.

## Drop-in files

```text
~/.config/bench/
  repos.d/*.toml     one repo per file
  homes.d/*.toml     one home per file
  layouts/*.toml     one layout per file
```

bench loads every file, in file-name order. It skips names that start with `.` or don't end in `.toml`.

Files add up; they never override each other. That lets you keep some files in a public dotfiles repo and link private ones in next to them:

```text
repos.d/
  app.toml           from your public dotfiles
  side-project.toml  linked from a private repo
```

Files can refer to each other wherever they come from. Two files that declare the same id are an error that names both.

## Rules for every file

- A field bench doesn't know is an error, at every level.
- Ids and layout names start with a letter or digit and use only letters, digits, `.`, `_`, and `-`. They default to the file name without `.toml`.
- Strings can't be empty or blank, except arguments after the first in a command.
- Commands are lists: the program, then its arguments. bench doesn't pass them through a shell.
- `bench config validate` reports every problem in every file at once.

## Repos

`repos.d/app.toml`:

```toml
bare_path = "~/code/app"
default_branch = "main"
protected_refs = ["release"]
default_layout = "dev"
review_command = ["git", "diff", "main...HEAD"]
depends_on = ["lib"]
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | string | file name | How other files refer to this repo |
| `bare_path` | string | required | Path of the bare repo: absolute, or starting with `~/` |
| `worktree_dir` | string | `all_worktrees` | Where worktrees go, relative to `bare_path`. No `..` |
| `default_branch` | string | required | Main branch |
| `protected_refs` | list of strings | `[]` | Refs to protect. Always includes `default_branch` |
| `default_layout` | string | none | Name of a declared layout |
| `review_command` | command | none | Command that starts a review |
| `depends_on` | list of strings | `[]` | Ids of declared repos this one needs. No cycles |
| `hooks` | table | none | See below |

### Hooks

Each phase takes a list of hooks, in order: `post_add`, `pre_merge`, `pre_remove`, `post_merge`.

```toml
[[hooks.post_add]]
name = "install"
argv = ["bun", "install"]
timeout_ms = 120000

[[hooks.pre_merge]]
argv = ["bun", "test"]

[[hooks.post_merge]]
name = "notify"
argv = ["sh", "-c", "echo merged >> ~/merges.log"]
fail_closed = false
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | none | Label for the hook |
| `argv` | command | required | What to run |
| `timeout_ms` | whole number above 0 | none | Time limit in milliseconds |
| `fail_closed` | boolean | `true` | Whether a failing hook stops the operation |

bench checks hooks today but doesn't run them yet. They run once the `bench wt` commands are available.

## Homes

A home groups repos around one anchor repo and sets which agents can work there.

`homes.d/main.toml`:

```toml
anchor_repo = "app"
env_var = "APP_HOME"
allowed_agents = ["claude", "codex"]
default_agent = "claude"

[members.app]
review_prefix = "APP"

[members.lib]
review_prefix = "LIB"
base_branch = "develop"
target_branch = "main"
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | string | file name | Name of the home |
| `anchor_repo` | string | required | Id of a declared repo |
| `env_var` | string | required | Environment variable for the home. Capital letters, digits, and `_`, starting with a letter |
| `allowed_agents` | list of strings | required | At least one agent name, without repeats. Same characters as ids |
| `default_agent` | string | required | One of `allowed_agents` |
| `members` | table | none | One table per member repo, keyed by repo id |

Each member:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `review_prefix` | string | required | Prefix for the repo's reviews |
| `base_branch` | string | none | Branch new work starts from |
| `target_branch` | string | none | Branch work merges into |

Quote a repo id that contains a dot: `[members."my.lib"]`.

## Layouts

`layouts/dev.toml`:

```toml
default_agent = "claude"

[[tabs]]
name = "edit"
command = ["vi", "."]
focus = true

[[tabs]]
name = "logs"
shell = "tail -f *.log | grep -i error"

[[tabs]]
name = "terminal"
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | file name | How repos refer to this layout |
| `default_agent` | string | none | Agent for this layout |
| `tabs` | list of tables | required | At least one tab, in order |

Each tab:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string | required | Tab title |
| `command` | command | none | Program to run, without a shell |
| `shell` | string | none | Shell command line, for pipes and globs |
| `focus` | boolean | `false` | Whether the tab starts focused. At most one per layout |

A tab sets `command`, `shell`, or neither.
