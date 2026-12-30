# The herdr connector

Connects bench to the Herdr window on this computer. Select it with `--mux herdr`, `BENCH_MUX=herdr`, or `mux = "herdr"` in your [global config](../config.md#global-config).

The Herdr window has to be open. A bench space is a Herdr space, and a bench tab is a Herdr tab.

| bench | Herdr |
| --- | --- |
| List spaces | `herdr-app ls` |
| Create a space or tab | `herdr-app do space.new`, `tab.new`, with `--focus false` |
| Show a space or tab | `herdr-app do space.select`, `tab.select` |
| Close a space or tab | `herdr-app do space.close`, `tab.close`, already confirmed |
| `view open-tab --worktree` | `hc label <terminal> herdr-open.worktree=<folder>`, so Herdr layouts can show the tab as a worktree |

bench finds both programs on your `PATH`. To use others, set these to a name or a path:

| Variable | Default |
| --- | --- |
| `BENCH_HERDR_APP` | `herdr-app` |
| `BENCH_HC` | `hc` |

If Herdr doesn't answer within 30 seconds, bench gives up with `MUX_ERROR`. Herdr may still finish what bench asked for.
