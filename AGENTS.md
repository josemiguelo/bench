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
| `src/cli/format.ts` | Shared text formatting: fields, tables, lists |
| `src/cli/commands/` | Command implementations, registered in `index.ts` |
| `src/cli/output.ts` | Output writers and the JSON envelope |
| `src/config/paths.ts` | Config directory lookup, `~` expansion |
| `src/config/reader.ts` | Typed, issue-collecting access to a TOML table |
| `src/config/schema.ts` | Config types and per-file validation |
| `src/config/layers.ts` | Combining layers of repo settings, and where each one comes from |
| `src/config/load.ts` | Merging `config.toml` and `config.local.toml`, parsing `.bench.toml` text |
| `src/git/exec.ts` | Running git |
| `src/git/read.ts` | Running git without its side writes |
| `src/git/repo.ts` | Finding the repo around a path |
| `src/git/worktrees.ts` | Read-only worktree inventory and lookup |
| `src/repos/workspace.ts` | Finding `.bench.toml`, loading homes, trust |
| `src/repos/resolve.ts` | Applying config layers to a repo, default branch |
| `src/repos/target.ts` | `--repo` and `--all` lookup |
| `src/core/env.ts` | The `Env` type |
| `src/core/files.ts` | Canonical paths and safe file reads |
| `src/core/errors.ts` | `BenchError`, error codes, exit codes |
| `docs/cli-contract.md` | Public CLI behavior |
| `docs/config.md` | Public config format |
| `docs/worktrees.md` | What the worktree inventory reports |
| `src/testing/` | Test helpers, never imported by the app |

Tests sit next to the code they cover, as `*.test.ts`.

## Module boundaries

- `src/core/` never imports from the other folders.
- `src/config/` and `src/git/` import only from `src/core/`. They never import from each other.
- `src/repos/` combines config and git. It never imports from `src/cli/`.
- Only `src/git/exec.ts` starts git. Everything else takes a `Git` runner as an argument.
- Every git call goes through `gitRead` today. Nothing prunes, fetches, or takes locks, and tests check that nothing on disk changes.
- `src/cli/` never imports from `src/main.ts`.
- Only `src/cli/output.ts` writes to stdout or stderr, always through `CliIo`.
- Only the entrypoint block in `src/main.ts` reads `process.argv` or sets the exit code, and only `runCli` reads `process.env` or the current directory. Commands get `env` and `cwd` as input. Everything else throws `BenchError`.
- `COMMAND_GROUPS` in `src/cli/help.ts` is the only command list. Help and dispatch both read it.

## Add a command

1. Define it with `defineCommand` in `src/cli/commands/`: its own flags and arguments, and a `run` that returns `{ data, human }`. `run` throws `BenchError` on failure and never prints. If only part of the work fails, it returns `error` next to the result.
2. Register it in `src/cli/commands/index.ts` under its path, such as `wt list`. The path must be in `COMMAND_GROUPS`.
3. Document its `data` in `docs/cli-contract.md`.

## Conventions

- Zero runtime dependencies. Dev dependencies are fine when they earn their place.
- Code works on Linux and macOS. Avoid platform-specific paths and tools.
- The build uses CommonJS bytecode, so don't use top-level `await`.
- Imports include the `.ts` extension.
- Error codes, exit codes, the JSON envelope, and the config format are public. Update the docs and tests with any change.
- Config fields keep their TOML names (`bare_path`) in types and JSON.
- State that bench can't read is `unknown` with a reason. Never fall back to clean, 0, or an empty list.
- Git tests use real repos from `RepoFixture`, with the user's git config turned off.
- `wt` commands work without config. Never make a config file a requirement.
- Never guess a default branch. Report `default_branch_source` with it.
- No silent overrides: when one file changes a value another file sets for the same repo, warn and name both files. `protected_refs` only ever add up.
- Config checks collect every issue. They never stop at the first.
- Error messages say what went wrong in plain words. Hints say what to do next.
- Docs and comments are short, direct, and in the present tense.
- This repo is public. Keep out private names, hostnames, and machine-specific paths.
