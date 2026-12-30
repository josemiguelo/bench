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
| `src/main.ts` | `runCli(argv, io?, env?)`, dispatch, process entrypoint |
| `src/cli/args.ts` | Flag and argument parsing |
| `src/cli/help.ts` | Command map, global flags, and help text |
| `src/cli/command.ts` | The `Command` type: flags plus a handler |
| `src/cli/commands/` | Command implementations, registered in `index.ts` |
| `src/cli/output.ts` | Output writers and the JSON envelope |
| `src/config/paths.ts` | Config directory lookup, `~` expansion, drop-in listing |
| `src/config/schema.ts` | Config types and per-file validation |
| `src/config/load.ts` | Loading, cross-file checks, issue collection |
| `src/core/errors.ts` | `BenchError`, error codes, exit codes |
| `docs/cli-contract.md` | Public CLI behavior |
| `docs/config.md` | Public config format |

Tests sit next to the code they cover, as `*.test.ts`.

## Module boundaries

- `src/core/` never imports from `src/config/` or `src/cli/`.
- `src/config/` never imports from `src/cli/`.
- `src/cli/` never imports from `src/main.ts`.
- Only `src/cli/output.ts` writes to stdout or stderr, always through `CliIo`.
- Only the entrypoint block in `src/main.ts` reads `process.argv` or sets the exit code, and only `runCli` reads `process.env`. Commands get `env` as input. Everything else throws `BenchError`.
- `COMMAND_GROUPS` in `src/cli/help.ts` is the only command list. Help and dispatch both read it.

## Add a command

1. Define it with `defineCommand` in `src/cli/commands/`: its own flags, and a `run` that returns `{ data, human }`. `run` throws `BenchError` on failure and never prints.
2. Register it in `src/cli/commands/index.ts` under its path, such as `wt list`. The path must be in `COMMAND_GROUPS`.
3. Document its `data` in `docs/cli-contract.md`.

## Conventions

- Zero runtime dependencies. Dev dependencies are fine when they earn their place.
- Code works on Linux and macOS. Avoid platform-specific paths and tools.
- The build uses CommonJS bytecode, so don't use top-level `await`.
- Imports include the `.ts` extension.
- Error codes, exit codes, the JSON envelope, and the config format are public. Update the docs and tests with any change.
- Config fields keep their TOML names (`bare_path`) in types and JSON.
- Config checks collect every issue. They never stop at the first.
- Error messages say what went wrong in plain words. Hints say what to do next.
- Docs and comments are short, direct, and in the present tense.
- This repo is public. Keep out private names, hostnames, and machine-specific paths.
