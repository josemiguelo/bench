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
| Success | Result as text | |
| Error | | `error: <message>`, then one indented line per config issue, then `hint: <hint>` if there is one |
| Success with `--json` | JSON envelope | |
| Error with `--json` | JSON envelope | |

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
- `hint` is absent when there is nothing to suggest.
- `details` is present only when an error has more to report. See [Config errors](#config-errors).
- `--help` returns `{ "help": "<text>" }` as `data`. `--version` returns `{ "version": "<version>" }`.
- Match on `code`. The wording of `message` and `hint` can change.

`--json` applies even when the rest of the command line is wrong, as long as it appears before `--`.

## Command data

Fields that aren't set are absent.

| Command | `data` |
| --- | --- |
| `config show` | `config_dir`, `exists`, `repos[]`, `homes[]`, `layouts[]`. Items use the field names in [config.md](config.md), with defaults filled in and a `source` file path. |
| `config validate` | `config_dir`, `exists`, `valid` (always `true`), `counts` (`repos`, `homes`, `layouts`) |

Both exit 0 with `exists: false` when the config directory doesn't exist, and exit 1 with `CONFIG_ERROR` when the config is invalid.

## Config errors

`CONFIG_ERROR` lists every problem in the config files in `details.issues`:

```json
{
  "code": "CONFIG_ERROR",
  "message": "Your config has a problem.",
  "hint": "Fix the files above, then run 'bench config validate'.",
  "details": {
    "issues": [
      { "file": "/home/you/.config/bench/repos.d/app.toml", "field": "bare_path", "message": "is required" }
    ]
  }
}
```

- `file` is an absolute path: a config file, or a directory bench can't read.
- `field` is a path inside the file, such as `hooks.post_add[0].argv`. It is absent when the problem is the whole file.
- `details` is absent when bench can't work out where the config directory is.

## Error codes

| Code | Exit | Meaning |
| --- | --- | --- |
| `USAGE_ERROR` | 2 | The command line is incomplete or contradictory |
| `UNKNOWN_COMMAND` | 2 | The group or command doesn't exist |
| `UNKNOWN_FLAG` | 2 | The flag doesn't exist |
| `MISSING_FLAG_VALUE` | 2 | A flag needs a value and has none |
| `UNEXPECTED_FLAG_VALUE` | 2 | A boolean flag was given a value |
| `CONFIG_ERROR` | 1 | The config is invalid, or bench can't find or read it |
| `NOT_IMPLEMENTED` | 1 | The command is planned but not available yet |
| `INTERNAL_ERROR` | 1 | bench hit a bug |

## Global flags

| Flag | Effect |
| --- | --- |
| `-h`, `--help` | Shows help for bench or the named group |
| `-V`, `--version` | Shows the version |
| `--json` | Prints the JSON envelope |

- `bench` alone shows help and exits 0. `bench <group>` alone is a `USAGE_ERROR`.
- `bench <group> <command> --help` shows the command's own flags, or the group's help while the command isn't available.
- `--version` wins over `--help`.
- When both a command and a flag are unknown, the first one on the command line is reported.
- Unknown commands and flags are errors even with `--help` or `--version`.

## Flag rules

- Global flags can come anywhere before `--`. A command's own flags come after its name: `bench config show --config-dir <dir>`.
- After the command name, flags and positional arguments can come in any order.
- Boolean flags take no value: `--flag`, never `--flag=true`. Repeating one has no extra effect.
- Value flags accept `--flag value`, `--flag=value`, `-f value`, and `-f=value`.
- A value that starts with a dash needs `=`: `--flag=-x`. A lone `-` is a normal value.
- Empty values are missing values.
- Repeating a value flag is a `USAGE_ERROR`.
- Short flags can't be combined (`-ab`) or joined to a value (`-fvalue`).

## The `--` separator

The first `--` ends bench's own arguments. Everything after it is kept verbatim, including flags, empty strings, and further `--` tokens. Commands that take no arguments reject it with `USAGE_ERROR`.
