# Worktrees

```sh
bench wt list                   # the repo you are in
bench wt show <name>            # one of its worktrees in full
bench wt list -R <path|name>    # another repo
bench wt list --all             # every repo your config names
```

These work in any git repo without config: bare repos, normal clones, linked worktrees, and their subdirectories. bench needs git 2.36 or newer.

`<name>` is a worktree's exact directory name or branch. If it matches more than one worktree, bench lists them and exits 1 with `AMBIGUOUS_WORKTREE`.

## Which repo

| You pass | bench uses |
| --- | --- |
| nothing | The repo around the current directory |
| `-R`, `--repo` with a path | The repo around that path. Paths start with `/`, `./`, `../`, or `~/`, or are `.` or `..` |
| `-R`, `--repo` with a name | The home, [named repo](config.md#named-repos), or [member](config.md#homes) with that name in your config |
| `--all` (only `wt list`) | Every home, named repo, and member in your config, each once |

If a name stands for different repos, bench exits 1 with `AMBIGUOUS_REPO`. Pass the path instead.

If a home can't be read while you work on another repo, bench goes on and prints a warning. It also warns when a repo's `.bench.toml` overrides a setting from its `[repos.<name>]` entry, or names a layout you don't have.

## Read-only

These commands never change a repo:

- They never fetch, not even missing objects in a partial clone. `origin/...` is as fresh as your last `git fetch`.
- They never prune. A worktree whose directory is gone stays registered and shows as `missing`.
- They take no optional locks, so `git status` doesn't rewrite the index.

## The table

```text
app (/home/you/code/app)
  default branch: main (from origin/HEAD)
  NAME  BRANCH    STATUS   VS origin/main     FLAGS              PATH
  main  main      clean    even               default,protected  /home/you/code/app/all_worktrees/main
  fix   team/fix  dirty    2 ahead, 1 behind  -                  /home/you/code/app/all_worktrees/fix
  old   old       unknown  5 behind           prunable,missing   /home/you/code/app/all_worktrees/old
```

bench lists every worktree git has registered, wherever it is on disk. In a normal clone that includes the clone itself, flagged `main-worktree`. A bare repo itself is not a worktree, so bench leaves it out.

The second line says where the default branch comes from: your global config, the repo's `.bench.toml`, `origin/HEAD`, or `HEAD`. See [Default branch](config.md#default-branch).

With `--all`, if bench can't read one repo, it shows the error in that repo's place, lists the others, and exits 1. See the [CLI contract](cli-contract.md#command-data).

## Unknown

`unknown` means bench couldn't find out. It is never a stand-in for clean or 0, so treat it as "check by hand". `bench wt show` and `--json` give the reason.

| Unknown | Common reasons |
| --- | --- |
| Status | The directory is missing, or git can't read it |
| Comparison | The ref doesn't exist, the branch has no commits yet, or the default branch is unknown |
| Default branch | Not configured, and neither `origin/HEAD` nor `HEAD` names a branch |

## Fields

`--json` returns these for each worktree:

| Field | Type | Meaning |
| --- | --- | --- |
| `handle` | string | Directory name: the last part of `path` |
| `path` | string | Absolute path with symlinks resolved. As git recorded it when the directory is missing |
| `exists` | boolean | Whether the path is on disk |
| `is_main` | boolean | The main worktree of a normal clone |
| `branch` | string or null | Branch name, such as `team/fix`. Null when detached |
| `ref` | string or null | Full ref, such as `refs/heads/team/fix` |
| `head_oid` | string or null | Checked-out commit. Null when there are no commits yet |
| `detached` | boolean | No branch is checked out |
| `locked` | boolean | Locked with `git worktree lock` |
| `lock_reason` | string | Absent when git has no reason |
| `prunable` | boolean | `git worktree prune` would remove it |
| `prunable_reason` | string | Absent when git has no reason |
| `is_default` | boolean | The branch is the repo's `default_branch` |
| `is_protected` | boolean | The branch is in the repo's [protected refs](config.md#protected-refs) |
| `status` | string | `clean`, `dirty`, or `unknown`. Untracked files count as dirty, ignored files don't |
| `status_reason` | string | Present only when `status` is `unknown` |
| `vs_origin_default` | comparison | Against `origin/<default_branch>` |
| `vs_local_default` | comparison | Against the local `<default_branch>` |

A comparison is one of:

```json
{ "ref": "origin/main", "status": "ok", "ahead": 2, "behind": 1 }
```

```json
{ "ref": "origin/main", "status": "unknown", "reason": "origin/main doesn't exist" }
```

`ref` is null when the default branch is unknown.

In a fork, `origin/HEAD` often names the upstream branch. If you work from another one, say so in your global config:

```toml
[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
```
