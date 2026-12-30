# bench

bench is a CLI for your git worktrees, terminal views, and coding-agent sessions. It ships as one binary with no runtime dependencies and runs on Linux and macOS.

**Status:** early. `bench config` works. The other commands below are mapped out but not available yet: running one exits 1 with `NOT_IMPLEMENTED`.

## Explicit over hidden

- **No guessing.** Unknown commands, unknown flags, and missing values are errors.
- **Failures are visible.** Every error has a stable code and a non-zero exit code.
- **Config is declared.** bench reads your repos, homes, and layouts from TOML files, and tells you which file each one comes from.
- **Output is predictable.** Results go to stdout and errors to stderr. With `--json`, you get one JSON object on stdout either way.
- **Your arguments stay yours.** bench never interprets anything after `--`.

## Commands

| Group | Commands |
| --- | --- |
| `bench config` | `show`, `validate` |
| `bench wt` | `list`, `show`, `add`, `open`, `merge`, `remove` |
| `bench view` | `open`, `tab`, `close` |
| `bench session` | `open`, `list`, `inspect`, `add-repo`, `handoff`, `repair`, `finish`, `drop` |
| `bench agent` | `swap`, `permissions` |

Run `bench --help` or `bench <group> --help` for details.

## Configure

Declare a repo in `~/.config/bench/repos.d/app.toml`:

```toml
bare_path = "~/code/app"
default_branch = "main"
```

Then check it and see what bench reads:

```sh
bench config validate
bench config show
```

[docs/config.md](docs/config.md) covers every field.

## Build and test

You need [Bun](https://bun.sh) 1.4.3 or newer.

```sh
bun install
bun run build        # writes build/bench
./build/bench --help

bun run test
bun run typecheck
```

## Docs

- [Configuration](docs/config.md): config files, every field, hooks, layouts
- [CLI contract](docs/cli-contract.md): exit codes, JSON output, flag rules, error codes
- [AGENTS.md](AGENTS.md): repo layout and conventions for contributors and coding agents
