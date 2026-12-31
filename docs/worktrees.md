# Worktrees

```sh
bench wt list                     # the repo you are in
bench wt show <name>              # one of its worktrees in full
bench wt list --repo <path|name>  # another repo
bench wt list --all               # every repo your config names
bench wt add <name>               # create a worktree
bench wt merge <name>             # merge its branch
bench wt remove <name>            # remove one
```

These commands only work with git. To open a worktree in your terminal multiplexer, use [`bench session`](sessions.md). To give a home session a worktree, use [`bench session add-repo`](sessions.md#add-a-repo).

`list` and `show` work in any git repo without config: bare repos, normal clones, linked worktrees, and their subdirectories. bench needs git 2.36 or newer.

`<name>` is a worktree's exact directory name or branch. If it matches more than one worktree, bench lists them and exits 1 with `AMBIGUOUS_WORKTREE`. For `add`, it is the new directory's name.

## Which repo

| You pass | bench uses |
| --- | --- |
| nothing | The repo around the current directory |
| `--repo` with a path | The repo around that path. Paths start with `/`, `./`, `../`, or `~/`, or are `.` or `..` |
| `--repo` with a name | The home, [named repo](config.md#named-repos), or [member](config.md#homes) with that name in your config |
| `--all` (only `wt list`) | Every home, named repo, and member in your config, each once |

If a name stands for different repos, bench exits 1 with `AMBIGUOUS_REPO`. Pass the path instead.

If a home has a problem while you work on another repo, `list`, `show`, and `add` go on and print a warning. `merge` and `remove` stop with `CONFIG_ERROR`, because that home could [protect](config.md#protected-refs) the branch. It also warns when a repo's `.bench.toml` overrides a setting from its `[repos.<name>]` entry, or names a layout you don't have.

## Read-only

`list`, `show`, and every `--plan` never change a repo:

- They never fetch, not even missing objects in a partial clone. Branches of a remote, such as `origin/main`, are as fresh as your last `git fetch`.
- They never prune. A worktree whose directory is gone stays registered and shows as `missing`.
- They take no optional locks, so `git status` doesn't rewrite the index.

## Add a worktree

```sh
bench wt add fix                                # new branch fix, from the default branch
bench wt add fix --branch team/fix --base v1.2  # another branch name and base
bench wt add fix --branch team/fix --existing   # a branch you already have
bench wt add fix --base origin/fix --track      # a new branch that tracks its base
bench wt add fix --plan                         # show what would happen
```

- The worktree goes in `<worktree_dir>/<name>`. Set [`worktree_dir`](config.md#worktree-directory) in your global config or in the repo's `.bench.toml`. It has no default: without it, `add` stops with `CONFIG_ERROR`. No other command needs it.
- In a normal clone, `worktree_dir` must be outside the working tree, for example `../{{repo}}-worktrees`.
- A `worktree_dir` from the repo's own `.bench.toml` can lead out of the repo only if you [trust](config.md#trust) it.
- `<name>` starts with a letter or digit and uses only letters, digits, `.`, `_`, and `-`.
- If bench doesn't know the default branch, pass `--base`.
- A new branch has no upstream, even when the base is a remote branch. `--track` makes the base its upstream. It needs a branch as the base, and doesn't work with `--existing`.
- bench never fetches, so the base is as fresh as your last `git fetch`.

Then bench runs your [`post_add` hooks](config.md#hooks) in the new worktree. If one fails, bench exits 1 and the worktree stays.

## Merge a worktree

```sh
bench wt merge fix               # into the default branch
bench wt merge                   # the worktree you are in
bench wt merge fix --into dev    # into another local branch
bench wt merge fix --rebase      # rebase first if needed
bench wt merge fix --ff-only     # never rebase
bench wt merge fix --plan        # show what would happen
```

bench goes through these steps, and stops at the first problem:

1. **Check** the source and the target.
2. **Rebase** the branch onto the target, in its own worktree, if the target has new commits and the strategy is `rebase`. With `ff-only`, the default, bench refuses instead with `NOT_FAST_FORWARD`. Choose with `--rebase` or `--ff-only`, or set [`merge_strategy`](config.md#global-config).
3. **Run your [`pre_merge` hooks](config.md#hooks)** on exactly the commits that will land.
4. **Move the target forward.** This is always a fast-forward.
5. **Run your `post_merge` hooks.**

If the target already has every commit, bench says so, runs no hooks, and exits 0. It still refuses a dirty source, so you don't take uncommitted work for merged.

bench never commits for you, squashes, stashes, fetches, or pushes. It never removes the worktree or the branch.

| bench refuses | Because |
| --- | --- |
| To work while any home in your config has a problem | The home could protect a branch |
| A source with uncommitted changes, untracked files, or an unknown status | They wouldn't be merged |
| A target worktree with staged changes, or an unknown status | They could end up in the wrong commit |
| A target worktree with uncommitted files the merge touches | They would be lost. bench lists them |
| Ignored files, such as `.env`, that an incoming commit also has, or when bench can't check for them | Git would overwrite them without asking |
| To rebase a [protected](config.md#protected-refs) branch | Its commits would get new IDs. A fast-forward from it works |
| A target nobody has checked out, while bench can't tell if a detached worktree is rebasing or bisecting it | Moving it would break that |
| A worktree that is locked, has no branch checked out, or is in the middle of a rebase | Finish or unlock it first |

Other uncommitted changes in the target's worktree stay as they are. bench lists them as unrelated changes.

**The rebase**

- It gives the branch's commits new IDs. If you pushed the branch, don't rebase it, or push it again with `--force-with-lease`.
- It drops merge commits and replays the commits they brought in. bench warns you.
- On a conflict, bench undoes the rebase, lists the files, and exits 1 with `MERGE_CONFLICT`. `--plan` can't foresee conflicts.
- If a `pre_merge` hook fails after it, the branch stays rebased. The target doesn't move.
- If you interrupt bench during the rebase, it can stay open. Run `git rebase --abort` in that worktree.

bench checks everything again after the hooks. If they left files behind, added commits, switched the branch, or the target moved, the merge doesn't happen.

## Remove a worktree

```sh
bench wt remove fix                   # keep the branch
bench wt remove                       # the worktree you are in
bench wt remove fix --delete-branch   # delete the merged branch too
bench wt remove fix --plan            # show what would happen
```

| bench refuses | Unless you pass |
| --- | --- |
| The default branch or a [protected](config.md#protected-refs) one | Nothing. There is no way around it |
| To work while any home in your config has a problem | Nothing. Fix the config first |
| A worktree locked with `git worktree lock` | Nothing. Unlock it first |
| Changes, untracked files, or an unknown status | `--force`. The files are gone for good |
| A failing or untrusted [`pre_remove` hook](config.md#hooks) | `--skip-hooks` |
| With `--delete-branch`: a branch that isn't merged, or bench can't tell | `--force-branch` |

- `--force` never skips hooks, and never deletes an unmerged branch.
- Ignored files don't count as changes, so they go without `--force`. To keep something such as `.env`, guard it with a `pre_remove` hook.
- bench checks everything before it removes anything, and again after the hooks. If the hooks switched the branch or moved it to another commit, nothing is removed, also with `--force`.
- Merged means that the local default branch contains the branch. `git branch -d` must agree: it compares with the branch's upstream, or else with `HEAD`. A squash merge doesn't count.
- When no branch or tag contains the commit of a detached worktree, bench warns you and prints the commit.
- After you remove the worktree you are in, your shell is still in the deleted directory. `cd` out of it.

## Locks

While `add`, `merge`, or `remove` works, it locks the repo, so a second bench command fails with `LOCKED` instead of waiting. `--plan` takes no lock. Other tools, such as git itself, don't see the lock.

Locks are in `locks/` in the first of these:

1. `BENCH_STATE_DIR`
2. `$XDG_STATE_HOME/bench`, when `XDG_STATE_HOME` is an absolute path
3. `~/.local/state/bench`

If bench is killed, its lock can stay behind. bench never breaks a lock. The error names the file to delete.

## The table

```text
app (/home/you/code/app)
  default branch: main (from origin/HEAD)
  NAME  BRANCH    STATUS   VS origin/main     FLAGS              PATH
  main  main      clean    even               default,protected  /home/you/code/app/worktrees/main
  fix   team/fix  dirty    2 ahead, 1 behind  -                  /home/you/code/app/worktrees/fix
  old   old       unknown  5 behind           prunable,missing   /home/you/code/app/worktrees/old
```

bench lists every worktree git has registered, wherever it is on disk. In a normal clone that includes the clone itself, flagged `main-worktree`. A bare repo itself is not a worktree, so bench leaves it out.

The second line says where the default branch comes from: your global config, the repo's `.bench.toml`, the `HEAD` of the [remote](config.md#global-config), or the repo's `HEAD`. See [Default branch](config.md#default-branch).

With `--all`, if bench can't read one repo, it shows the error in that repo's place, lists the others, and exits 1. See the [CLI contract](cli-contract.md#command-data).

## Unknown

`unknown` means bench couldn't find out. It is never a stand-in for clean or 0, so treat it as "check by hand". `bench wt show` and `--json` give the reason.

| Unknown | Common reasons |
| --- | --- |
| Status | The directory is missing, or git can't read it |
| Comparison | The ref doesn't exist, the branch has no commits yet, or the default branch is unknown |
| Default branch | Not configured, and neither the remote's `HEAD` nor the repo's names a branch |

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
| `vs_remote_default` | comparison | Against `<remote>/<default_branch>`. The [remote](config.md#global-config) is `origin` unless you set another |
| `vs_local_default` | comparison | Against the local `<default_branch>` |

A comparison is one of:

```json
{ "ref": "origin/main", "status": "ok", "ahead": 2, "behind": 1 }
```

```json
{ "ref": "origin/main", "status": "unknown", "reason": "origin/main doesn't exist" }
```

`ref` is null when the default branch is unknown.

In a fork, `origin/HEAD` often names the upstream branch. If you work from another one, say so in your global config. To compare with another remote, set `remote` there too:

```toml
[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
```
