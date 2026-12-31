# Sessions

`bench session` opens your worktrees and directories in your terminal multiplexer. Each one gets a space, with the tabs your [layout](config.md#layouts) describes.

```sh
bench session open fix             # a worktree
bench session open                 # the worktree you are in
bench session open --cwd ~/notes
bench session close fix            # end its terminals, keep the worktree
```

These keep no records. They look at what is open in your multiplexer each time.

A [home session](#home-sessions) is different: it is work on one topic in a [home](config.md#homes), and bench remembers it, also when its space is closed.

```sh
bench session open search --home hq
bench session list
bench session close --in hq/search # keep the session
```

Only [`add-repo`](#add-a-repo) creates a worktree and branch, for a home session. No session command changes or removes one: that is what [`bench wt`](worktrees.md) does, and it never needs a multiplexer.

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

There are two forms, next to [home sessions](#home-sessions). Mixing them is a `USAGE_ERROR`.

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

1. `--layout <name>`, from your global config, or `--layout-file <path>`
2. The repo's `layout`, from [its config](config.md#layers)
3. `default_layout` in your global config
4. One tab with a plain shell

- A layout file has a [`[layout]`](config.md#layouts) table and nothing else. bench only reads the one you pass, and never looks for one.
- A layout name that doesn't exist is an error.
- bench reads the repo's config from its root, not from the worktree. A branch can't bring its own layout.
- `--cwd` uses the config of the repo the directory is in, if there is one.

**Commands.** `command` runs directly, without a shell. For pipes and globs, name the shell: `command = ["sh", "-c", "tail -f *.log | grep error"]`. A tab without a `command` or `role` is a plain shell.

**Directories.** Every tab starts in the space's directory, unless it has a [`cwd`](config.md#layouts). If one doesn't exist, bench opens nothing. The space itself always stays on the worktree or directory you open, so bench finds it again. When the first tab starts somewhere else, bench therefore opens the space with a plain shell called `opening`, and closes that once the real tabs are there.

In a home session, leave out the `cwd` of the agent's tab. `bench agent swap` starts agents in the home's checkout, and an agent may only find a conversation in the directory it began in.

**Agents.** bench launches your agent in the tab with `role = "agent"`: `--agent`, then `default_agent` in your global config. A home session has [more rules](agents.md#which-agent), and goes back to its conversation. `--agent` takes a name, such as `claude`, not a path or arguments. Without a tab with this role, `--agent` is a `USAGE_ERROR`.

If bench can't tell which agent to launch, it stops before it asks the multiplexer anything. It never opens a plain shell instead.

**Trust.** A repo's `.bench.toml` can choose a layout that runs commands or has a tab with a `role` only if the repo is in your [`trusted_roots`](config.md#trust). Otherwise bench stops with `UNTRUSTED_LAYOUT`, whether the file writes the layout itself or names one of yours. A layout you choose always works: with `--layout` or `--layout-file`, in `[repos.<name>]`, or as `default_layout`. So does one with only plain shells.

## Save a layout

```sh
bench session save-layout                      # show the layout of the space you are in
bench session save-layout --out my.toml
bench session open fix --layout-file my.toml
```

It reads the tabs of an open space: their names, order, directories, what runs in them, and which one has the focus. It changes nothing in the multiplexer. The result works with `--layout-file` and in a `.bench.toml`.

| Flag | Effect |
| --- | --- |
| `--space` | Id or name of the space. Without it, the one bench runs in |
| `--out` | Writes to this file. Its directory has to exist |
| `--force` | With `--out`: replaces a file that exists |
| `--exclude-self` | Leaves out the tab bench runs in, such as one a launcher opens for it. If that tab has the focus, the first one left gets it. If no tab is left, that is a `MUX_ERROR` |
| `--no-commands` | Leaves out what runs in the tabs |
| `--plan` | Shows the layout and where it would go, and writes nothing |

- Directories inside the space's own are relative to it. Others start with `~/` or are absolute.
- A shell is saved with its command when it has `-c`, as in `sh -c 'tail -f *.log'`. Any other shell is saved as a tab without a `command`. bench warns when that shell runs a script.
- bench's own tab is saved without a `command`, unless `--exclude-self` leaves it out completely.
- A tab with more than one terminal is saved with its first one, and a tab bench can't look into with only its name. bench warns about both.
- Commands are saved exactly as they run, with every argument. Read the file before you share it: it can contain a password, a prompt, or the id of a conversation. For an agent, `role = "agent"` is usually better than its command.

A space on another machine is a `MUX_CONFLICT`.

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

Mixing the two forms is a `USAGE_ERROR`. Both refuse the space of a home session with `MANAGED_SESSION`; [close that](#close-a-session) with `--in`. If bench can't read a session file, it can't tell whose space it is, and stops with `STATE_ERROR`.

`--if-open` accepts that there is no such space. It never hides other problems: the multiplexer doesn't answer, two spaces have the name, the directory is another one, or the space is on another machine.

bench never closes a space on another machine, also not by its id. That is a `MUX_CONFLICT`.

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
- The last tab of a home session's space is a `MANAGED_SESSION`, because the space ends with it. So is the tab bench launched its [agent](agents.md) in. [Close the session's space](#close-a-session) instead. Other tabs in it are yours to close.
- If bench can't read a session file, it can't tell whose tab it is, and stops with `STATE_ERROR`.

## Home sessions

A session has a home and a topic, written `<home>/<topic>`, such as `hq/search`. All sessions of a home read the same checkout: the one of its default branch. Opening one creates no branch and no worktree. To change something, [add a repo](#add-a-repo).

```sh
bench session open search --home hq --plan
bench session open search --home hq
bench session inspect hq/search
```

### Open a session

`bench session open <topic> --home <home>` opens a space on the home's checkout, saves the session, and shows the space. The space gets the tabs of the [home's layout](#which-layout), like any other space.

| Flag | Effect |
| --- | --- |
| `--name` | Name of the space. Default: `<home>/<topic>` |
| `--layout` | As [above](#which-layout) |
| `--agent` | [Agent](agents.md#which-agent) for the session. It keeps this one |
| `--dont-focus` | Opens the space without showing it |
| `--no-mux-space` | Only saves the session. Needs no multiplexer |

`--home` doesn't mix with `--cwd` or `--repo`, and `--no-mux-space` doesn't mix with `--mux`, `--dont-focus`, or `--name`.

bench refuses unless all of this is true, also for a session that exists:

- The home is in `[homes]`, its `.bench.toml` has a `[home]` table, and you [trust](config.md#trust) it.
- The topic is a valid name, and not the default or a protected branch of the home.
- One worktree has the default branch checked out.

That checkout also has to be clean for a new session, and for a new space. Untracked files count as changes. If the space is open already, bench only warns, and shows it.

bench never fetches or pulls. If the checkout is behind the default branch of the repo's [`remote`](config.md#repo-settings) as of your last fetch, you get a warning.

**Opening it again** shows its space, or creates a new one if you closed it. The session keeps the commit it started from. In a new space, its agent [goes back to its conversation](agents.md#conversations). It gets [permissions](agents.md#permissions) that protect the checkout all sessions read.

**Whose space it is.** bench finds the space by the id it saved. It shows or closes it only if the name, directory, and machine are still the ones it opened, too. Otherwise, and when another space already has the name, it stops with `MUX_CONFLICT`.

**When the multiplexer fails** before the space exists, bench saves no new session.

### Add a repo

```sh
bench session add-repo app --in hq/search --plan
bench session add-repo app --in hq/search
bench session add-repo --self --in hq/search   # the home repo itself
```

`add-repo` creates a worktree of a [member](config.md#homes) of the home, and saves it in the session. It works like [`bench wt add`](worktrees.md#add-a-worktree): the same `worktree_dir`, `post_add` hooks, and refusals. The worktree is named after the topic.

| Flag | Effect |
| --- | --- |
| `--in` | The session. Without it, see [Which session](#which-session) |
| `--self` | Adds the home repo instead of a member. The session still reads the default checkout |
| `--branch` | Branch to create. Default: the topic |
| `--base` | Where the branch starts. Default: the member's `base_branch`, then the repo's default branch |
| `--existing` | Checks out a branch that exists. Not with `--base` or `--track` |
| `--track` | Makes the new branch track its base |
| `--skip-hooks` | Runs no `post_add` hooks |
| `--adopt` | [Attaches a worktree](#adopt-a-worktree) that is there already |

- A session has each repo once. A second time is a `WORKTREE_EXISTS`.
- You have to [trust](config.md#trust) the home. The member's own hooks need trust in the member.
- bench saves the worktree in the session before it runs the hooks. If one fails, the worktree stays, and so does its place in the session.
- It opens no tab. For one, run `bench session open-tab --space <space> --name app --cwd <worktree>`.

`bench wt remove` removes such a worktree like any other. The session then shows it as missing, until you [repair](#repair-a-session) it.

#### Adopt a worktree

```sh
bench session add-repo app --adopt --in hq/search
bench session add-repo app --adopt --branch old-search --in hq/search
```

With `--adopt`, bench saves an existing worktree in the session. It creates nothing, runs no hooks, and doesn't touch the worktree. So `--adopt` doesn't mix with `--base`, `--existing`, `--track`, or `--skip-hooks`.

Without `--branch`, it takes the worktree with the topic as its directory name or branch. Two of them are an `AMBIGUOUS_WORKTREE`.

The worktree has to exist and have a branch checked out. bench refuses:

- A worktree on the default or a protected branch, and the checkout the home's sessions read (`PROTECTED_REF`)
- The main working tree of a normal clone, on any branch (`PROTECTED_REF`)
- A worktree that belongs to another session (`WORKTREE_EXISTS`)

### Which session

`inspect`, `add-repo`, `repair`, `handoff`, `finish`, `drop`, and [`bench agent swap`](agents.md#switch-to-another-agent) take the first match:

1. The session you name, for `add-repo` with `--in`
2. `BENCH_SESSION_ID`, if it is set. bench sets it for the session's [agent](agents.md#report-the-conversation). If it isn't `<home>/<topic>`, that is a `USAGE_ERROR`. If there is no such session, `SESSION_NOT_FOUND`
3. The session whose space your terminal is in. This needs a [multiplexer](#choose-a-multiplexer) that can tell. More than one is `AMBIGUOUS_SESSION`

Otherwise it is `SESSION_NOT_FOUND`. bench never guesses from the current directory or branch.

### List and inspect

`bench session list` reads only the saved sessions. It needs no multiplexer and no config. `--home` lists those of one home. `REPOS` names the repos you added.

`bench session inspect` shows one session. It compares the home's checkout with the commit the session started from, and says when it moved. It also shows its [handoff](agents.md#handoffs), its [agent](agents.md#conversations) with the last conversation, and the worktree of each repo you added: its branch now, and whether it is clean, dirty, or missing.

Both take `--live`, to ask the multiplexer too:

| Status | Meaning |
| --- | --- |
| `open` | The space is there, as bench opened it |
| `closed` | The multiplexer doesn't have it, or the session has no space |
| `unknown` | The multiplexer doesn't answer, is another one, or the space has another name, directory, or machine now. bench says why |

`list --live` also lists the spaces that belong to no session. If it can't tell, they are unknown, not none.

A session file bench can't read is reported and makes `list` exit 1. The other sessions are still listed.

### Repair a session

```sh
bench session repair hq/search --plan
bench session repair hq/search
bench session repair hq/search --no-mux   # only the repos
```

When you close a space, remove a worktree, or switch branches without bench, the saved session falls behind. `repair` compares it with git and your multiplexer, and corrects what it saved. It only changes the session's own file. It never changes a repo, closes a space, or picks up a worktree it finds; [`--adopt`](#adopt-a-worktree) does that.

| What it finds | What it does |
| --- | --- |
| The space is closed | Forgets the space |
| The space is on another directory or machine | Forgets the space, which stays open |
| The space has another name | Saves the new name |
| A worktree is gone, from the disk and from git | Forgets the repo |
| A worktree is on another branch | Saves the new branch |

The rest is yours to fix. bench reports it, keeps what it saved, and still exits 0:

- The space has no name.
- bench can't read a repo.
- A worktree's directory is missing, but git still lists it. Or the directory is there, but git doesn't know it.
- A worktree has no branch checked out.
- The checkout the home's sessions read is missing or on another branch.

If the session has a space and bench can't ask its multiplexer, `repair` changes nothing. `--no-mux` leaves the space alone and repairs the rest. It needs no multiplexer and no config.

### Show or clear a handoff

```sh
bench session handoff hq/search           # where it is, and whether it has anything
bench session handoff hq/search --path    # only the path
bench session handoff hq/search --clear   # delete it
```

A [handoff](agents.md#handoffs) is a file with notes from one agent for the next. `--clear` is fine when there is none. If there is something else in its place, such as a directory, bench stops with `STATE_ERROR` and leaves it alone.

### Close a session

`bench session close --in <home>/<topic>` closes the space and everything in it. The session stays, and so do all worktrees. `--in` doesn't mix with a worktree, `--repo`, `--id`, `--name`, or `--expect-cwd`.

`--if-open` accepts that the space is closed already. It never hides other problems.

It also works from inside the space. bench saves that the space is closed and gives up its lock before it closes it. If the multiplexer then reports an error, bench saves the space again.

### Finish a session

```sh
bench session finish hq/search --plan
bench session finish hq/search
bench session finish hq/search --rebase
```

`finish` lands the work of a session on your machine, and cleans up:

1. **Check everything.** One dirty worktree, untrusted hook, or space bench can't ask about stops it here, before anything changes.
2. **Merge every branch**, like [`bench wt merge`](worktrees.md#merge-a-worktree), with its `pre_merge` and `post_merge` hooks. If one fails, bench stops and removes nothing.
3. **Remove the worktrees**, like [`bench wt remove`](worktrees.md#remove-a-worktree), with its `pre_remove` hooks, and delete the merged branches.
4. **Delete the session, and close its space.**

It never fetches or pushes. Do that yourself when you are ready.

| Flag | Effect |
| --- | --- |
| `--rebase`, `--ff-only` | What to do when a target has new commits: rebase the branch, or refuse. Default: each repo's `merge_strategy` |
| `--keep-branches` | Keeps the merged branches |
| `--keep-worktrees` | Keeps the worktrees and their branches. Not with `--keep-branches` |
| `--skip-hooks` | Runs none of these hooks |
| `--no-mux` | Leaves the space alone, and needs no multiplexer. Not with `--mux` |

**Where it goes.** A branch goes into the member's [`target_branch`](config.md#homes), or else into the repo's default branch. The home itself always goes into its default branch.

**In which order.** A member comes after the ones in its [`depends_on`](config.md#homes), so its hooks see their merged code. Otherwise the order is the one you added them in. The home itself is last.

**If it stops halfway**, fix the problem and run it again. The merges that landed stay, and count as done. bench doesn't run their merge hooks again, also not a `post_merge` hook that failed.

- A branch without new commits has nothing to merge. Its worktree is removed like the others.
- A worktree that is gone, or on another branch than the session knows, stops it. [Repair](#repair-a-session) the session first, or drop it.
- A branch whose upstream doesn't have all its commits stays, with a warning.
- You have to [trust](config.md#trust) the home, since it says where the branches go.

### Drop a session

```sh
bench session drop hq/search --plan
bench session drop hq/search
bench session drop hq/search --keep-worktrees   # only forget the session
```

`drop` discards a session without merging anything. It removes the worktree of each repo in it, also the ones you [adopted](#adopt-a-worktree), then deletes the session with its [handoff](agents.md#handoffs) and [permissions](agents.md#permissions), and closes its space last. `--plan` marks adopted worktrees. The branches stay.

| Flag | Effect |
| --- | --- |
| `--keep-worktrees` | Removes no worktree. Not with the next four flags |
| `--force` | Also removes worktrees with changes or untracked files, and loses them |
| `--delete-branches` | Also deletes the branch each worktree is on, if it is merged |
| `--force-branches` | With `--delete-branches`: deletes the branches even if they aren't merged |
| `--skip-hooks` | Runs no `pre_remove` hooks |
| `--no-mux` | Leaves the space alone, and needs no multiplexer. Not with `--mux` |

Each worktree is removed like with [`bench wt remove`](worktrees.md#remove-a-worktree), with the same refusals and `pre_remove` hooks. bench checks all of them, and the space, before it changes anything. So one dirty worktree stops the whole drop.

- A worktree that is gone, from the disk and from git, is skipped. If only one of them still has it, bench stops.
- A space that is closed already is fine. If bench can't ask the multiplexer, or the space isn't the one it opened, it stops.
- If a hook or git fails halfway, the session stays with the worktrees that are left, and so does its space. Fix the problem and run it again.
- It also works from inside the space. By the time that closes, everything else is done. If the multiplexer reports an error then, the session is gone, but the space is still open.

### Where sessions are saved

In `$BENCH_STATE_DIR`, `$XDG_STATE_HOME/bench`, or `~/.local/state/bench`:

| Path | Holds |
| --- | --- |
| `sessions/<home>/<topic>.<hash>.json` | The session. Only you can read it. The hash keeps apart names that differ only in case |
| `handoffs/<home>/<topic>.<hash>.md` | The [handoff](agents.md#handoffs), if an agent wrote one. bench doesn't set its permissions |
| `policies/<home>/<topic>.<hash>.<agent>.json` | The [permissions](agents.md#permissions) an agent got last. Dropping or finishing the session deletes them |
| `locks/` | Locks, one per session. Other sessions stay free |

bench replaces a session file in one step, and never changes one it can't read: that is a `STATE_ERROR`. So is a file with a field bench doesn't know.

## Plans

Every command here that opens, adds, repairs, closes, finishes, or drops something takes `--plan`. For `add-repo`, it shows the git command and hooks, for `repair` the fixes, and for `finish` and `drop` the git commands, the hooks, and the space. For the others, it names the multiplexer, and only asks it for its list of spaces. When it isn't running, that is a blocker. `open` still shows you the space, layout, and tabs.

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
| `listSpaces` | Lists every space with its id, name, cwd, and tabs, and the terminals in each tab if it knows them. It only reads |
| `findCurrentSpace` | Optional. Finds the space of the terminal bench runs in, from the variables the multiplexer sets. Null when it is somewhere else |
| `createSpace` | Creates a space with one tab, and returns both ids |
| `createTab` | Adds a tab to a space |
| `selectSpace`, `selectTab` | Shows a space, or a tab in it |
| `closeSpace`, `closeTab` | Ends a space, or one tab, and everything in it, without asking |

What bench relies on:

- **Failures are errors.** Every method throws `MUX_ERROR`. When the multiplexer isn't running, `listSpaces` throws too. An empty list means that there are no spaces.
- **A space keeps its id until it closes**, also when it is renamed or the multiplexer restarts. Home sessions find their space by it. An id that changes makes an open space look closed, and an id that is used again can point to someone else's space. bench checks the name and directory too, but only as a second guard.
- **Creating never moves the focus.** bench shows the right tab once all of them are there.
- **`argv` runs directly.** Never join it into a shell line. If the multiplexer only takes a shell line, quote each argument.
- **`cwd` is where the space was opened**, not where its terminal is now. Leave it out when you can't tell. bench then refuses to reuse the space.
- **`machine` is set for a space on another computer.** bench never reuses or closes those, or opens or closes tabs in them.
- **Everything about the multiplexer stays in its connector**: programs, environment variables, and hints. A test checks this for `herdr`. Extend it for yours.

For tmux, for example, a space could be a session and a tab a window.
