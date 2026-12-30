# Working on bench

bench is a strict TypeScript CLI, compiled by Bun into a single binary.

## Commands

```sh
bun install
bun run typecheck    # bunx tsc --noEmit -p .
bun run test         # bun test src
bun run build        # writes build/bench
```

Run all three checks before you call a change done. The smoke tests use `build/bench` when it exists and `src/main.ts` otherwise, so rebuild before testing or you test an old binary.

## Layout

| Path | Owns |
| --- | --- |
| `src/main.ts` | `runCli(argv, io?)`, dispatch, process entrypoint |
| `src/cli/args.ts` | Flag and argument parsing |
| `src/cli/help.ts` | Command map and help text |
| `src/cli/output.ts` | Output writers and the JSON envelope |
| `src/core/errors.ts` | `BenchError`, error codes, exit codes |
| `docs/cli-contract.md` | Public CLI behavior |

Tests sit next to the code they cover, as `*.test.ts`.

## Module boundaries

- `src/core/` never imports from `src/cli/`.
- `src/cli/` never imports from `src/main.ts`.
- Only `src/cli/output.ts` writes to stdout or stderr, always through `CliIo`.
- Only the entrypoint block in `src/main.ts` reads `process.argv` or sets the exit code. Everything else throws `BenchError`.
- `COMMAND_GROUPS` in `src/cli/help.ts` is the only command list. Help and dispatch both read it.

## Conventions

- Zero runtime dependencies. Dev dependencies are fine when they earn their place.
- Code works on Linux and macOS. Avoid platform-specific paths and tools.
- The build uses CommonJS bytecode, so don't use top-level `await`.
- Imports include the `.ts` extension.
- Error codes, exit codes, and the JSON envelope are public. Update `docs/cli-contract.md` and the tests with any change.
- Error messages say what went wrong in plain words. Hints say what to do next.
- Docs and comments are short, direct, and in the present tense.
- This repo is public. Keep out private names, hostnames, and machine-specific paths.
