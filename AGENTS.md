# Working on bench

bench is a strict TypeScript CLI, compiled by Bun into a single binary.

## Commands

```sh
bun install
bun run typecheck    # bunx tsc --noEmit -p .
bun run test         # bun test src
bun run build        # writes build/bench
```

Run all three checks before you call a change done. The smoke tests use `build/bench` when it is newer than the source and `src/main.ts` otherwise, so build before testing to cover the binary.

## Layout

| Path | Owns |
| --- | --- |
| `src/main.ts` | `runCli(argv, io?, env?, cwd?)`, dispatch, process entrypoint |
| `src/cli/args.ts` | Flag and argument parsing |
| `src/cli/help.ts` | Command map, global flags, and help text |
| `src/cli/command.ts` | The `Command` type: flags, arguments, and a handler |
| `src/cli/style.ts` | Colors: the roles, when they are on, and measuring styled text |
| `src/cli/format.ts` | Shared text formatting: fields, tables, lists |
| `src/cli/commands/` | Command implementations, registered in `index.ts` |
| `src/cli/output.ts` | Output writers and the JSON envelope |
| `src/config/paths.ts` | Config directory lookup |
| `src/config/reader.ts` | Typed, issue-collecting access to a TOML table |
| `src/config/schema.ts` | Config types and per-file validation |
| `src/config/layers.ts` | Combining layers of repo settings, and where each one comes from |
| `src/config/load.ts` | Merging `config.toml` and `config.local.toml`, parsing `.bench.toml` text |
| `src/git/exec.ts` | Running git |
| `src/git/read.ts` | Running git without its side writes |
| `src/git/repo.ts` | Finding the repo around a path |
| `src/git/worktrees.ts` | Read-only worktree inventory and lookup |
| `src/git/mutate.ts` | Planning worktree changes, and running the planned git commands |
| `src/git/merge.ts` | Planning a merge, and its rebase and fast-forward |
| `src/repos/workspace.ts` | Finding `.bench.toml`, loading homes, trust |
| `src/repos/resolve.ts` | Applying config layers to a repo, default branch |
| `src/repos/target.ts` | `--repo` and `--all` lookup |
| `src/repos/hooks.ts` | Hook trust and placeholder values for a repo |
| `src/repos/add.ts` | Planning a new worktree together with its hooks |
| `src/repos/merge.ts` | Planning and merging a branch together with its hooks |
| `src/repos/remove.ts` | Planning and removing a worktree together with its hooks |
| `src/agents/types.ts` | What bench needs from a coding agent: `AgentConnector` |
| `src/agents/registry.ts` | The built-in agents, finding one, and the command that launches it |
| `src/agents/launch.ts` | Running an agent in the current terminal |
| `src/agents/connectors/` | One file for each agent, and one for those in the config |
| `src/mux/types.ts` | What bench needs from a terminal multiplexer: `MuxConnector` |
| `src/mux/registry.ts` | The built-in connectors, and choosing one |
| `src/mux/connectors/` | One file for each multiplexer |
| `src/mux/layout.ts` | Picking a layout, its trust, and the commands of its tabs |
| `src/mux/save-layout.ts` | Turning the tabs of an open space into a layout file |
| `src/mux/spaces.ts` | The safety rules for opening and closing spaces and tabs |
| `src/sessions/types.ts` | The session record, as saved and as shown |
| `src/sessions/store.ts` | Session ids, and reading and writing their files. Handoffs and policies, too |
| `src/sessions/resolve.ts` | Which session a command is about |
| `src/sessions/agents.ts` | Which agent a session gets, and which conversation it goes back to |
| `src/sessions/permissions.ts` | What the agents of a session can do, and passing it on |
| `src/sessions/swap.ts` | Changing the agent of a session, and running the new one |
| `src/sessions/runs.ts` | Saving the conversation an agent reports |
| `src/sessions/lifecycle.ts` | Opening, closing, and observing home sessions |
| `src/sessions/members.ts` | Adding repos to a session, and what became of their worktrees |
| `src/sessions/teardown.ts` | What dropping and finishing a session share |
| `src/sessions/finish.ts` | Merging the branches of a session, then cleaning up |
| `src/sessions/drop.ts` | Dropping a session with its worktrees and space |
| `src/sessions/repair.ts` | Bringing a session's file back in line with git and the multiplexer |
| `src/core/env.ts` | The `Env` type, and dropping git's repo variables |
| `src/core/files.ts` | Canonical paths, `~` expansion, and safe file reads |
| `src/core/names.ts` | The rule for safe names |
| `src/core/lock.ts` | State directory, and locks per repo and per session |
| `src/core/hooks.ts` | Filling in and running hooks |
| `src/core/signals.ts` | Cleanup when a signal ends bench |
| `src/core/errors.ts` | `BenchError`, error codes, exit codes |
| `docs/cli-contract.md` | Public CLI behavior |
| `docs/config.md` | Public config format |
| `docs/sessions.md` | What `bench session` opens and closes, and how to add a connector |
| `docs/agents.md` | How bench launches agents, and how to add one |
| `docs/connectors/` | One page for each multiplexer |
| `docs/worktrees.md` | What `bench wt` reports and changes |
| `src/testing/` | Test helpers, never imported by the app |

Tests sit next to the code they cover, as `*.test.ts`.

## Module boundaries

- `src/core/` never imports from the other folders.
- `src/config/` and `src/git/` import only from `src/core/`. They never import from each other.
- `src/repos/` combines config and git, and checks the agents a home names. It never imports from `src/cli/`.
- Only `src/git/exec.ts` starts git. Everything else takes a `Git` runner as an argument. Only `src/core/hooks.ts`, `src/agents/launch.ts`, and the files in `src/mux/connectors/` start other programs.
- Every git call that reads goes through `gitRead`. Only `runCommand` in `src/git/mutate.ts` changes a repo, and it runs exactly the command `--plan` shows. Nothing prunes or fetches.
- Commands that change a repo hold its lock, and plan inside it. `--plan` takes no lock and writes nothing. Tests compare snapshots of the disk.
- Commands that change a repo read its config from the root, never from the current worktree, so guards don't depend on where you run them.
- A protected branch is never rebased. After hooks, commands check that the branch and commit are still the ones the hooks saw.
- Commands that move branches turn off git settings that stash, squash, or move other branches. Git also overwrites ignored files silently, so check for them first.
- `bench wt` is pure git. No `src/cli/commands/wt*.ts` file imports from `src/mux/` or a session file. A test checks it.
- `src/sessions/` combines repos and the multiplexer. It never imports from `src/cli/`, and nothing in `src/mux/` or `src/repos/` imports from it. A test checks it.
- Only `session add-repo`, `session finish`, and `session drop` change a repo, with the same code as `wt add`, `wt merge`, and `wt remove`. Only home sessions (`open --home`, `add-repo`, `repair`, `close --in`, `finish`, `drop`) keep a record. The other forms keep none, and refuse to close a session's space or its last tab.
- Closing a space can end bench itself, so save what has to be saved and release the lock first.
- Session files change only under the session's lock, through `writeSession`. A file bench can't read is a `STATE_ERROR`: never skip it, and never overwrite it.
- A new session is saved only once its space exists, so a multiplexer that fails leaves none behind.
- `add-repo` takes the session's lock first, then the repo's, and saves the member before it runs hooks. Never the other way around.
- `finish` and `drop` check every worktree and the space before they change anything. Both take the session's lock, then those of the repos, save the session after each removal, and close the space last, after they delete the session and release every lock.
- `finish` removes nothing until every branch is merged. It never forces, fetches, or pushes. bench uses `git branch -D` without `--force-branch` only after it proved that the target it merged into, and the upstream, have the commits.
- `repair` changes nothing but the session's file. It never picks up a worktree by itself; only `add-repo --adopt` does. What it can't read, it keeps and reports.
- Never guess a session from the current directory or branch. `src/sessions/resolve.ts` has the only rules.
- Tests use `MockMux` for the rules, and `FakeHerdr` for the Herdr connector. `GIT_ENV` points at programs that don't exist, so no test reaches a real window.
- `.bench.toml` of a bare repo comes from the worktree git has registered for the default branch, never from a guessed path.
- Config names repos by their root. A path to a linked worktree is an error.
- `wt merge`, `wt remove`, a `session finish` with repos, and a `session drop` that removes worktrees stop when any home has a problem, because it could protect the branch. Commands that only read, and `wt add`, warn.
- An untrusted `.bench.toml` never decides what runs, also not by naming a global layout, and never puts worktrees outside its repo.
- Guards fail closed. Never skip a hook silently, and never run one from an untrusted `.bench.toml`.
- `src/mux/` never imports from `src/cli/`. Everything a multiplexer needs, such as its programs, variables, and hints, stays in its file in `src/mux/connectors/`. Only `src/mux/registry.ts` imports those files. A test checks both.
- bench calls the directory of a space or tab `cwd`, as in `--cwd`. A connector translates to and from its multiplexer's own word.
- The `cwd` of a space is always the worktree or directory it was opened for, whatever its tabs do. bench finds spaces by it.
- bench reads a layout file only when `--layout-file` names it, and then trusts it. It never looks for one.
- Connectors do single steps. What is safe to reuse or close is decided in `src/mux/spaces.ts`, for all of them.
- `src/agents/` imports only from `src/core/` and `src/config/`. The flags and hook fields of an agent stay in its file in `src/agents/connectors/`, which only `src/agents/registry.ts` imports. A test checks both.
- Never resume an agent's latest conversation, only the exact id a session saved. All sessions of a home share a directory. `recordRun` is the only code that takes an id from an agent, and it never replaces one.
- A session's run is saved together with its agent's tab, under the session's lock. `recordRun` waits for that lock, because an agent can report before its space is complete. Nothing else waits for a lock.
- Only agents of home sessions get `BENCH_*` variables. Others are launched as they are, without a record.
- `swap` saves the new run under the session's lock, and releases it before the agent starts. It keeps the runs of all other agents, and puts the session back if the agent can't start.
- bench only reads and deletes a handoff, never writes one. `deleteSession` deletes it first, so a later session with the same name never gets it.
- Every agent of a home session gets the policy from `src/sessions/permissions.ts`. Its paths are in no agent's own syntax: a connector translates them, and throws when a rule wouldn't mean the same. `deny_write` always wins. Whatever an agent can't enforce is a warning.
- Test the rules of a connector with the real agent. Two traps so far: `claude` needs `//` for an absolute path, and `codex` can write in the directory it starts in unless `:workspace_roots` says otherwise.
- Policy files are written only right before an agent starts, never by `--plan` or `agent permissions`.
- Never pick a multiplexer by guessing. It comes from `--mux`, `BENCH_MUX`, or the config. Only `bench session` needs one, and `list`, `inspect`, and `open --no-mux-space` work without.
- `src/config/` gets the names of the multiplexers and built-in agents as an argument, because it can't import from `src/mux/` or `src/agents/`.
- `src/cli/` never imports from `src/main.ts`.
- Only `src/cli/output.ts` writes to stdout or stderr or reads stdin, always through `CliIo`.
- Only `src/cli/style.ts` contains ANSI escape codes or names a color. Everything else calls a role, such as `style.warn`, on the `Style` it gets. Only `runCli` decides whether color is on.
- Only the entrypoint block in `src/main.ts` reads `process.argv` or sets the exit code, and only `runCli` reads `process.env` or the current directory. Commands get `env`, `cwd`, `json`, `style`, `warn`, and `readStdin` as input. Everything else throws `BenchError`.
- `COMMAND_GROUPS` in `src/cli/help.ts` is the only command list. Help and dispatch both read it.

## Add a command

1. Define it with `defineCommand` in `src/cli/commands/`: its own flags and arguments, and a `run` that returns `{ data, human }`. `run` throws `BenchError` on failure and never prints. Style `human` only: `data` never contains escape codes from bench. If only part of the work fails, it returns `error` next to the result. Only a command that hands over the terminal uses `warn` and returns `exitCode`.
2. Register it in `src/cli/commands/index.ts` under its path, such as `wt list`. The path must be in `COMMAND_GROUPS`.
3. Document its `data` in `docs/cli-contract.md`.

## Conventions

- Commands have no short flags. Only the global `-h` and `-V` exist. Examples always use the long form.
- Zero runtime dependencies. Dev dependencies are fine when they earn their place.
- Code works on Linux and macOS. Avoid platform-specific paths and tools.
- The build uses CommonJS bytecode, so don't use top-level `await`.
- Imports include the `.ts` extension.
- Error codes, exit codes, the JSON envelope, and the config format are public. Update the docs and tests with any change.
- Config fields keep their TOML names (`bare_path`) in types and JSON.
- State that bench can't read is `unknown` with a reason. Never fall back to clean, 0, or an empty list.
- Git tests use real repos from `RepoFixture`, with the user's git config turned off.
- Commands work without config. Only `wt add` needs a setting: `worktree_dir` has no default, and bench never guesses it.
- Never guess a default branch. Report `default_branch_source` with it.
- No silent overrides: when one file changes a value another file sets for the same repo, warn and name both files. `protected_refs` only ever add up.
- Text reads well without color. Color only repeats what the words or symbols already say. Pad with `formatBlock` and `formatTable`, never with `padEnd` on styled text.
- Config checks collect every issue. They never stop at the first.
- Error messages say what went wrong in plain words. Hints say what to do next.
- Docs and comments are short, direct, and in the present tense.
- This repo is public. Keep out private names, hostnames, and machine-specific paths.
