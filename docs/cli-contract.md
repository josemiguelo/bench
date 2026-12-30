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
| Error | | `error: <message>`, then `hint: <hint>` if there is one |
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
- `--help` returns `{ "help": "<text>" }` as `data`. `--version` returns `{ "version": "<version>" }`.
- Match on `code`. The wording of `message` and `hint` can change.

`--json` applies even when the rest of the command line is wrong, as long as it appears before `--`.

## Error codes

| Code | Exit | Meaning |
| --- | --- | --- |
| `USAGE_ERROR` | 2 | The command line is incomplete or contradictory |
| `UNKNOWN_COMMAND` | 2 | The group or command doesn't exist |
| `UNKNOWN_FLAG` | 2 | The flag doesn't exist |
| `MISSING_FLAG_VALUE` | 2 | A flag needs a value and has none |
| `UNEXPECTED_FLAG_VALUE` | 2 | A boolean flag was given a value |
| `NOT_IMPLEMENTED` | 1 | The command is planned but not available yet |
| `INTERNAL_ERROR` | 1 | bench hit a bug |

## Global flags

| Flag | Effect |
| --- | --- |
| `-h`, `--help` | Shows help for bench or the named group |
| `-V`, `--version` | Shows the version |
| `--json` | Prints the JSON envelope |

- `bench` alone shows help and exits 0. `bench <group>` alone is a `USAGE_ERROR`.
- `bench <group> <command> --help` shows the group's help.
- `--version` wins over `--help`.
- Unknown commands and flags are errors even with `--help` or `--version`.

## Flag rules

- Flags and positional arguments can come in any order.
- Boolean flags take no value: `--flag`, never `--flag=true`. Repeating one has no extra effect.
- Value flags accept `--flag value`, `--flag=value`, `-f value`, and `-f=value`.
- A value that starts with a dash needs `=`: `--flag=-x`. A lone `-` is a normal value.
- Empty values are missing values.
- Repeating a value flag is a `USAGE_ERROR`.
- Short flags can't be combined (`-ab`) or joined to a value (`-fvalue`).

## The `--` separator

The first `--` ends bench's own arguments. Everything after it is kept verbatim, including flags, empty strings, and further `--` tokens.
