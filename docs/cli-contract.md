# CLI contract

Scripts can rely on everything here.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The command was valid but failed |
| 2 | The command line was wrong |

`--json` never changes the exit code.

## Output

| | stdout | stderr |
| --- | --- | --- |
| Success | Result as text | `warning: <message>` for each problem that didn't stop the command |
| Error | | `error: <message>`, then one indented line per config issue or file in the way, then `hint: <hint>` if there is one |
| Partial failure | Result as text | Warnings, then `error: <message>` |
| Success with `--json` | JSON envelope | |
| Error with `--json` | JSON envelope | |

The layout, spacing, and symbols of text can change. Scripts should read `--json`.

### Color

stdout and stderr decide separately. The first rule that applies wins:

1. `--json` never has color, on either stream.
2. `NO_COLOR` with any value except an empty one turns color off.
3. `TERM=dumb` turns color off.
4. `FORCE_COLOR` with any value except an empty one or `0` turns color on, also in a pipe.
5. Otherwise a stream has color when it is a terminal.

Color never carries meaning on its own: the text says the same without it. bench uses the terminal's own 16 colors and never sets a background.

bench removes escape codes from hook output when it prints it as text. In `--json`, `stdout` and `stderr` of a hook hold exactly what the hook wrote, with control characters escaped as JSON requires.

## JSON envelope

`--json` prints one JSON object on one line.

```json
{ "ok": true, "command": "bench", "data": { "version": "0.1.0" } }
```

```json
{
  "ok": false,
  "command": "wt",
  "error": {
    "code": "UNKNOWN_COMMAND",
    "message": "Unknown command 'wt nope'.",
    "hint": "Run 'bench wt --help' to see its commands."
  }
}
```

- `command` is the part of the command path bench recognizes, such as `wt list` or `wt`. It is `bench` when there is none.
- `ok` is `true` exactly when the exit code is 0.
- `data` can also appear next to `error`, when only part of the command failed. It then holds everything that worked.
- `warnings` is a list of strings. It is absent when there are none.
- `hint` is absent when there is nothing to suggest.
- `details` is present only when an error has more to report: `issues` for [config errors](#config-errors), or `paths`, the files in the way of a merge.
- `--help` returns `{ "help": "<text>" }` as `data`. `--version` returns `{ "version": "<version>" }`.
- Match on `code`. The wording of `message` and `hint` can change.

`--json` applies even when the rest of the command line is wrong, as long as it appears before `--`.

## Command data

Fields that aren't set are absent.

| Command | `data` |
| --- | --- |
| `config show` | `config_dir`, `exists`, `files[]`, the global settings, `trusted_roots[]`, `homes[]`, `agents[]` (`name`, `command`, `source`), `layouts[]`, `repos[]`, `origins`, `repo` |
| `config validate` | `config_dir`, `exists`, `files[]`, `valid` (always `true`), `counts` (`homes`, `layouts`, `repos`), `repos[]` (`name`, `bench_file`, `trusted`): the homes, and the current or `--repo` repo |
| `wt list` | `repos[]`: a repo with `worktrees[]`, or `name`, `path`, and `error` (`code`, `message`, `details`) |
| `wt show` | `repo` and `worktree` |
| `wt add` | `repo`, `created`, `worktree`, `hooks[]` (results) |
| `wt add --plan` | `repo`, `plan` (always `true`), `worktree` (`handle`, `path`, `branch`, `existing`, `base`, `base_oid`), and the [plan fields](#plans) |
| `wt merge` | `repo`, `merged`, `already_up_to_date`, `rebased`, `source` (`handle`, `path`, `branch`, `old_oid`, `new_oid`), `target` (`branch`, `worktree` or null, `old_oid`, `new_oid`), `commits[]` (`oid`, `subject`, newest first), `unrelated_target_changes[]` (paths), `hooks[]` (results of both phases) |
| `wt merge --plan` | `repo`, `plan` (always `true`), `source` (`handle`, `path`, `branch`, `oid`), `target` (`branch`, `oid`, `worktree` or null), `strategy` (`ff-only` or `rebase`), `already_up_to_date`, `needs_rebase`, `commits[]`, `unrelated_target_changes[]`, and the [plan fields](#plans) |
| `wt remove` | `repo`, `worktree` as it was before the removal, `removed`, `branch` (`name`, `deleted`), `hooks[]` (results) |
| `wt remove --plan` | `repo`, `plan` (always `true`), `worktree`, `branch` (`name`, `action`: `keep` or `delete`, `merged`: true, false, or null), and the [plan fields](#plans) |

**Config.** Fields use the names in [config.md](config.md). `exists` says whether there is a global config file. `source`, `bench_file`, and `origins` say which file a value comes from. `origins` has one key per setting, such as `layout` or `hooks.post_add`. The global `remote` and `merge_strategy` are absent when unset. `repo` always has both, and `origins` doesn't name them when they are the defaults. In `config show`, `repos[]` holds the merged `[repos.<name>]` entries, and `repo` is the current or `--repo` repo with all layers applied. It is null outside a git repo. Its `home` is present when it is a home itself, with `members[]`. For both, and for each home member with `protected_refs`, `protected_ref_origins` lists the files that protect each ref.

**Repos.** `wt` commands describe a repo with `name`, `path`, `bare`, `trusted`, `bench_file` (or null), `default_branch` (or null), `default_branch_source`: `config` (global config), `repo` (`.bench.toml`), `remote/HEAD` (the `HEAD` of `remote`), `HEAD`, or `unknown`, and `remote`, the name of the remote.

**Worktrees.** Fields are in [worktrees.md](worktrees.md#fields).

When a `.bench.toml` overrides a setting from `[repos.<name>]`, `warnings` names the setting and both files. A `.bench.toml` with an unknown layout or agent name is a `CONFIG_ERROR` for the `config` commands and a warning for the `wt` commands.

An invalid global config stops every command that reads it with `CONFIG_ERROR`. A home with a problem is an error for the `config` commands, `wt merge`, `wt remove`, a `session finish` with repos, and a `session drop` that removes worktrees, also with `--plan`: it could protect the branch. For the other commands it is a warning.

`wt list --all` lists every repo even when some can't be read. It then exits 1 with the error code of the first one that failed, and `data` holds all repos. Without `--all`, a repo bench can't read returns only the error.

### Sessions

[sessions.md](sessions.md) explains what these commands do.

| Command | `data` |
| --- | --- |
| `session open` | `kind`: `worktree`, with `repo` and `worktree`, or `cwd`, for `--cwd`. Then `space` (an opened space) |
| `session open --plan` | `kind` and what comes with it, `plan` (always `true`), `space` (a planned space), `can_proceed`, `blockers[]` |
| `session open --home` | `kind` (`home`), `action` (`created` or `reused`), `session` (a session), `state_path`, `space` (an opened space) or null, `agent` (`name`, `mode`: `fresh` or `resume`, `run_id`, `conversation_id` or null) or null when bench launched none |
| `session open --home --plan` | `kind` (`home`), `plan` (always `true`), `action` (`create` or `reuse`), `session` (`id`, `home`, `topic`, `home_repo`), `state_path`, `space` (a planned space) or null, `agent` (`name`, `mode`, `conversation_id` to resume or null, `argv`, `policy_file` or null, `permission_args` or null when a blocker says why there are none) or null, `can_proceed`, `blockers[]` |
| `session list` | `sessions[]` (a session with `state_path`), `unreadable[]` (`path`, `error`). With `--live` also `mux`, `untracked_spaces[]` (`id`, `name`, `cwd`, `machine`) or null when unknown, and the space status in each session |
| `session inspect` | `session`, `source` (`argument`, `BENCH_SESSION_ID`, or `terminal`), `state_path`, `handoff` (as below, or null with a warning when bench can't read it), `reading`, `member_states[]`. With `--live` also `mux` and the space status |
| `session add-repo` | `session` as it is saved now, `state_path`, `repo`, `member` (a member), `worktree`, `hooks[]` (results) |
| `session add-repo --plan` | `plan` (always `true`), `session` (`id`, `home`, `topic`), `repo`, `member` (`id`, `self`), `adopt`, `worktree` as in `wt add --plan`, and the [plan fields](#plans) |
| `session repair` | `changed`, `applied[]` (fixes), `manual_issues[]`, `session` as it is saved now, `state_path` |
| `session repair --plan` | `plan` (always `true`), `session` (`id`, `home`, `topic`), `state_path`, `fixes[]`, `manual_issues[]`, `can_proceed`, `blockers[]` |
| `session finish` | `session` (`id`, `home`, `topic`), `state_path`, `keep_branches`, `keep_worktrees`, `finished`, `members[]` (finished members, in the order they are merged), `space` (a dropped space) or null |
| `session finish --plan` | `plan` (always `true`), `session`, `state_path`, `keep_branches`, and `keep_worktrees` as above, `members[]` (finished members), `space` (a dropped space) or null, `skip_hooks`, `can_proceed`, `blockers[]` |
| `session drop` | `session` (`id`, `home`, `topic`), `state_path`, `keep_worktrees`, `dropped`, `members[]` (dropped members), `space` (a dropped space) or null |
| `session drop --plan` | `plan` (always `true`), `session`, `state_path`, and `keep_worktrees` as above, `members[]` (dropped members), `space` (a dropped space) or null, `skip_hooks`, `can_proceed`, `blockers[]` |
| `session save-layout` | `mux`, `space` (`id`, `name`, `cwd` or null), `layout` (`tabs[]`, as in the config), `toml` (the same as text), `out` (a path or null), `written`. The text output without `--out` is only the TOML. With `--exclude-self`, `layout` and `toml` don't have the tab bench runs in |
| `session save-layout --plan` | `plan` (always `true`), the same fields with `written` false, `can_proceed`, `blockers[]`. If bench can't read the space, that is an error, not a blocker |
| `session open-tab` | `tab`: `mux`, `action` (`created` or `reused`), `space` (`id`, `name`), `id`, `name`, `cwd`, `argv` (null for a plain shell), `terminal` (null when reused or unknown), `selected` |
| `session open-tab --plan` | `plan` (always `true`), `mux`, `action` (`create`, `reuse`, or `unknown`), `space` or null, `id` or null, the request, `can_proceed`, `blockers[]` |
| `session close` | `mux`, `closed`, then `id` and `name`, or `reason`: `not_open` |
| `session close --plan` | `plan` (always `true`), `mux`, `action` (`close`, `not_open`, or `unknown`), `space` (`id`, `name`, `cwd`) or null, `can_proceed`, `blockers[]` |
| `session close --in` | The same as `session close`, and `session` as it is saved now |
| `session close --in --plan` | The same as `session close --plan`, and `session` |
| `session close-tab` | `mux`, `closed`, then `id`, `name`, and `space` (`id`, `name`), or `reason`: `not_open` |
| `session close-tab --plan` | `plan` (always `true`), `mux`, `action` (`close`, `not_open`, or `unknown`), `tab` (`id`, `name`) or null, `space` (`id`, `name`) or null, `can_proceed`, `blockers[]` |
| `session handoff` | `session` (`id`, `home`, `topic`), `path`, `exists`, `nonempty` (false with only whitespace), `bytes` |
| `session handoff --clear` | `session`, `path`, `cleared` (false when there was none) |
| `agent swap --plan` | `plan` (always `true`), `session` (`id`, `home`, `topic`), `state_path`, `cwd`, `active` (the agent now) or null, `agent`, `mode` (`fresh` or `resume`) or null, `conversation_id` to resume or null, `handoff` (`path`, `exists`, `nonempty`, `bytes`) or null when bench can't read it, `prompt` or null, `policy_file` or null, `permission_args` or null, `env`, `argv`, `can_proceed`, `blockers[]`. `mode`, `env`, and `argv` are null when bench doesn't know the agent |
| `agent permissions` | `session` (`id`, `home`, `topic`), `sources[]`, `deny_write[]`, `write[]`, `read[]`, `allow_commands[]`, `ask_commands[]`, `agent` or null, `compiled` (`supports_permissions`, `policy_file` or null, `args[]`) or null without an agent |
| `agent record-run` | `session` (`id`, `home`, `topic`), `agent`, `run_id`, `conversation_id`, `started_at`, `confirmed_at`, `already_confirmed`, `state_path` |

`mux` is the name of the multiplexer. It is in the `space` of `session open` and the `tab` of `session open-tab`, or next to `action` or `closed`.

- **An opened space** has `mux`, `action` (`created` or `reused`), `id`, `name`, `cwd`, `selected`, `tabs[]` (`id`, `name`), and `layout` (`name`, `source`, `agent`, each can be null). With `--layout-file`, `name` is null and `source` is the file. `agent` is null unless a tab has `role = "agent"`, and in a plan when bench can't tell which one. A reused space can have other tabs than the layout.
- **A planned space** has `mux`, `action` (`create`, `reuse`, or `unknown`), `id` or null, `name`, `cwd`, `select`, `layout`, `tabs[]` (`name`, `cwd`, `argv`, `role`: `agent` or null, `focus`), and `error` when the action is `unknown`. A tab's `cwd` is null when it starts in the space's directory. If bench can't tell that directory, it is as the layout writes it. A tab's `argv` is null for a plain shell. With a `role`, it is what launches the agent, or null when a blocker says why bench can't. `<new-uuid>` in it stands for an id that bench makes up when it opens the session. For a home session, `cwd` is null when bench can't tell the checkout. `layout` is null, with no tabs, when you don't trust the home.
- **A session** has `id` (`<home>/<topic>`), `home`, `topic`, `home_repo` (`path`, `default_branch`, `reading_cwd`, `base_oid`), `space` (`mux`, `space_id`, `space_name`, `agent_tab_id` or null) or null, `agent`, `members[]`, `created_at`, and `updated_at`. In a plan, the fields of `home_repo` that bench can't tell are null.
- **A session's `agent`** has `active`, the name of the agent it works with or null, and `runs`, the last launch of each agent by name: `run_id`, `conversation_id` or null, `started_at`, and `confirmed_at` or null until the agent [reports](agents.md#report-the-conversation) the conversation.
- **A member** has `id`, `self` (whether it is the home repo itself), `repo_path`, `handle`, `worktree_path`, `branch`, `base` and `base_oid` (both null for a branch that existed), `created` (whether bench created the worktree; false with `--adopt`), and `added_at`.
- **`member_states[]`** has each member's worktree as it is now: `id`, `exists`, `branch` or null, `head_oid` or null, `status`: `clean`, `dirty`, or `unknown`, with `status_reason`.
- **A fix** has `kind`, `message`, and: for `clear_space` a `reason`: `space_closed` or `space_mismatch`; for `update_space_name` `from` and `to`; for `remove_member` `id` and `worktree_path`; for `update_member_branch` `id`, `from`, and `to`.
- **A manual issue** has `kind`, `message`, `hint`, and the `id` of the member it is about. `kind` is `space_unnamed`, `home_unreadable`, `home_checkout_missing`, `home_checkout_branch`, `member_unreadable`, `member_unregistered`, `member_missing`, or `member_detached`. These don't change the exit code.
- **A dropped member** has `id`, `self`, `adopted`, `repo_path`, `worktree_path`, and `action`: `remove`, `keep` (with `--keep-worktrees`), `already_gone`, or `unknown` when something blocks it. Then `removed`, `branch` (`name`, `deleted`), and `hooks[]` (results). In a plan, `worktree`, `branch`, `commands[]`, and `hooks[]` as in `wt remove --plan` instead. Unless the action is `remove`, the first two are null and the lists are empty.
- **A finished member** has `id`, `self`, `adopted`, `repo_path`, `worktree_path`, `merge`, and `removal`. `merge` has the fields of `wt merge` without `repo`, or is null when bench stopped before it or undid its rebase. `removal` has `removed`, `branch` (`name`, `deleted`), and `hooks[]` (results), or is null when bench stopped before it, and with `--keep-worktrees`. In a plan, they have the fields of `wt merge --plan` and `wt remove --plan` with `commands[]` and `hooks[]`, but without `repo` and the other [plan fields](#plans). `merge` is null when bench can't plan it. There, `branch.merged` says whether the target has the branch already.
- **A dropped space** has `action` (`close`, `already_closed`, `skipped` with `--no-mux`, or `unknown`), `mux`, `id`, and `name`, and without `--plan` also `closed`.
- **The space status** is `space_status`: `open`, `closed`, or `unknown`, with `space_status_reason`. A multiplexer that doesn't answer is a warning.
- **`reading`** is the home's checkout now: `path`, `branch` or null, `head_oid` or null, `base_oid`, and `moved`: true, false, or null with a `reason`.

### Plans

`--plan` exits 0 even when something blocks the change. Check `can_proceed`.

| Field | Meaning |
| --- | --- |
| `commands[]` | The exact git commands, each a list of arguments |
| `hooks[]` | `phase`, `name`, `argv` with placeholders filled in, `source`, `trusted`, `timeout_ms`, `fail_closed` |
| `skip_hooks` | Whether `--skip-hooks` was passed. The hooks are still listed |
| `can_proceed` | Whether nothing blocks the change |
| `blockers[]` | Every reason not to go on: `code`, `message`, `hint`, `details` |

Without `--plan`, the first blocker is the error. A request that makes no sense, such as an invalid name, is an error with `--plan` too.

### Hook results

Each has `phase`, `name`, `argv`, `source`, `status` (`ok` or `failed`), `reason` when it failed, `exit_code` (null when it didn't start or a signal ended it), `stdout`, and `stderr`.

### Changes that stop halfway

`data` appears next to `error` once hooks or git have run, and says what happened:

- `wt add` with a failed `post_add` hook: the worktree exists, `created` is true.
- `wt merge` with a failed `pre_merge` hook, or a new blocker after the rebase or the hooks: `merged` is false. `rebased` says whether the branch was rebased. It stays rebased. When the hooks moved a branch, `old_oid` and `new_oid` show it.
- `wt merge` with a failed `post_merge` hook: `merged` is true. The target has moved.
- `wt remove` with a failed `pre_remove` hook, a new blocker after the hooks, or a branch or commit the hooks changed: `removed` is false. `worktree` is what bench saw before a changed branch or commit.
- `wt remove --delete-branch` when git can't delete the branch: `removed` is true, `branch.deleted` is false.
- `session add-repo` with a failed `post_add` hook: the worktree exists, and the session has it as a member.
- `session finish` when a merge fails: `finished` is false, and every `removal` is null. The merges before it have landed. The session keeps every member and its space.
- `session finish` when a hook or git stops the cleanup: `finished` is false, and everything is merged. The session keeps the members that aren't removed, and its space.
- `session finish` when the multiplexer can't close the space: `finished` is true, `space.closed` is false.
- `session drop` when a hook or git stops it: `dropped` is false, and `members[]` says what was `removed`. The session keeps the other members and its space.
- `session drop` when the multiplexer can't close the space: `dropped` is true, `space.closed` is false.
- `session open` and `session open-tab` when only part worked: `action` is `created`, and `tabs[]` or `selected` says how far it got. With `--home`, the session is saved.
- `session list` with a session file bench can't read: `sessions[]` has the others, `unreadable[]` the rest.

## Config errors

`CONFIG_ERROR` lists every problem in the config files in `details.issues`:

```json
{
  "code": "CONFIG_ERROR",
  "message": "Your config has a problem.",
  "hint": "Fix the files above, then run 'bench config validate'.",
  "details": {
    "issues": [
      { "file": "/home/you/code/app/.bench.toml", "field": "home.members.lib.path", "message": "is required" }
    ]
  }
}
```

- `file` is an absolute path. For a file read from a commit it is `<repo>@HEAD:.bench.toml`.
- `field` is a path inside the file, such as `hooks.post_add[0].argv`. It is absent when the problem is the whole file.
- `details` is absent when the problem isn't in a config file, such as a config or state directory bench can't use, or when `worktree_dir` isn't set, leads into a normal clone's working tree, or leaves an untrusted repo.

## Error codes

| Code | Exit | Meaning |
| --- | --- | --- |
| `USAGE_ERROR` | 2 | The command line is incomplete or contradictory, or a directory to open, also the `cwd` of a tab, doesn't exist. Or `session save-layout` can't write to `--out` |
| `UNKNOWN_COMMAND` | 2 | The group or command doesn't exist |
| `UNKNOWN_FLAG` | 2 | The flag doesn't exist |
| `MISSING_FLAG_VALUE` | 2 | A flag needs a value and has none |
| `UNEXPECTED_FLAG_VALUE` | 2 | A boolean flag was given a value |
| `CONFIG_ERROR` | 1 | The config is invalid, bench can't find or read it, bench can't use its state directory, a path in it leads to a linked worktree, a home has a problem during `wt merge`, `wt remove`, `session finish`, or `session drop`, `wt add` has no usable `worktree_dir`, the home of a session isn't trusted or has no `[home]`, a file for `--layout-file` is missing or invalid, or a layout needs an agent and nothing names one, or the home doesn't allow it, or bench can't write safe [permissions](agents.md#permissions) for it |
| `NOT_IN_GIT_REPO` | 1 | The current directory, or the `--repo` path, isn't in a git repo |
| `REPO_NOT_FOUND` | 1 | The `--repo` path doesn't exist, or no home, named repo, or member has this name |
| `AMBIGUOUS_REPO` | 1 | The `--repo` name stands for more than one repo |
| `WORKTREE_NOT_FOUND` | 1 | No worktree has this directory name or branch, or the directory to open is missing |
| `AMBIGUOUS_WORKTREE` | 1 | The name matches more than one worktree |
| `GIT_ERROR` | 1 | git is missing, can't read the repo, or refuses the change. Also: a worktree that is locked, has no branch to merge, or changed its branch or commit while the hooks ran |
| `LOCKED` | 1 | Another bench command is changing this repo or session, or left its lock behind |
| `HOOK_FAILED` | 1 | A hook with `fail_closed` failed, or a hook needs a value bench doesn't have |
| `UNTRUSTED_HOOK` | 1 | The repo's `.bench.toml` sets hooks, and the repo isn't in `trusted_roots` |
| `PROTECTED_REF` | 1 | The worktree to remove has the default or a protected branch, or is the repo itself. Or the branch to rebase is protected. Or a session's topic has the name of a protected branch, or the worktree to adopt has one, is the repo itself, or is the checkout the home's sessions read |
| `DIRTY_WORKTREE` | 1 | The worktree has changes, or bench can't tell. For a session, that is the home's checkout |
| `UNMERGED_BRANCH` | 1 | The branch isn't merged into the default branch, git would refuse to delete it, or bench can't tell |
| `WORKTREE_EXISTS` | 1 | The path is taken, the branch is already checked out, the session already has this repo, or another session has the worktree |
| `BRANCH_EXISTS` | 1 | The new branch already exists |
| `BRANCH_NOT_FOUND` | 1 | The branch, base, or merge target doesn't exist, or the worktree to adopt has no branch checked out |
| `DIRTY_TARGET` | 1 | The merge target has staged changes, has files the merge would touch, is being rebased or bisected, or bench can't tell |
| `NOT_FAST_FORWARD` | 1 | The target has commits the branch doesn't have, and the strategy is `ff-only`. Or the target moved while bench was working |
| `MERGE_CONFLICT` | 1 | The rebase stopped, usually on a conflict. bench undid it |
| `MUX_NOT_CONFIGURED` | 1 | The command needs a terminal multiplexer, and neither `--mux`, `BENCH_MUX`, nor your config names one |
| `UNKNOWN_MUX` | 1 | bench has no connector with the name from `--mux` or `BENCH_MUX` |
| `MUX_ERROR` | 1 | bench can't reach the multiplexer, or it reports a problem. Or `session save-layout` has no tab to save |
| `MUX_NOT_FOUND` | 1 | The multiplexer has no such space or tab |
| `MUX_EXISTS` | 1 | The space already has a tab with this name |
| `MUX_CONFLICT` | 1 | More than one space or tab has this name, or the space is on another directory or machine. Or a session's space has another name than bench gave it, or is in another multiplexer |
| `UNTRUSTED_LAYOUT` | 1 | The layout that the repo's `.bench.toml` writes or names runs commands or has a tab with a `role`, and the repo isn't in `trusted_roots` |
| `HOME_NOT_FOUND` | 1 | `[homes]` has no home with this name |
| `SESSION_NOT_FOUND` | 1 | There is no such session, or you named none and bench can't tell which one you mean |
| `AMBIGUOUS_SESSION` | 1 | The terminal's space belongs to more than one session |
| `MANAGED_SESSION` | 1 | The space, or the space this is the last tab of, belongs to a session. Only `session close --in` closes it. Or bench launched the session's agent in the tab |
| `STATE_ERROR` | 1 | bench can't read or save a session file or handoff, or the session was created in another checkout. Or `agent record-run` got a run or conversation that isn't the session's |
| `UNKNOWN_AGENT` | 1 | The agent is neither built in nor in `[agents]` |
| `AGENT_ERROR` | 1 | `agent swap` can't start the agent, such as when it isn't installed |
| `SESSION_AGENT_CONFLICT` | 1 | The session already works with another agent than `--agent` |
| `INTERNAL_ERROR` | 1 | bench hit a bug |

## Global flags

| Flag | Effect |
| --- | --- |
| `-h`, `--help` | Shows help for bench or the named group |
| `-V`, `--version` | Shows the version |
| `--json` | Prints the JSON envelope |

- `bench` alone shows help and exits 0. `bench <group>` alone is a `USAGE_ERROR`.
- `bench <group> <command> --help` shows the command's own flags.
- `--version` wins over `--help`.
- When both a command and a flag are unknown, the first one on the command line is reported.
- Unknown commands and flags are errors even with `--help` or `--version`.

## Flag rules

- Global flags can come anywhere before `--`. A command's own flags come after its name: `bench config show --config-dir <dir>`.
- After the command name, flags and positional arguments can come in any order.
- Boolean flags take no value: `--flag`, never `--flag=true`. Repeating one has no extra effect.
- Value flags accept `--flag value` and `--flag=value`.
- A value that starts with a dash needs `=`: `--flag=-x`. A lone `-` is a normal value.
- Empty values are missing values.
- Repeating a value flag is a `USAGE_ERROR`.
- The only short flags are `-h` and `-V`. They can't be combined.

## The `--` separator

The first `--` ends bench's own arguments. Everything after it is kept verbatim, including flags, empty strings, and further `--` tokens. Only `session open-tab` uses these arguments. Other commands reject them with `USAGE_ERROR`.
