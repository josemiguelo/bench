# The herdr connector

Connects bench to the Herdr window on this computer. Select it with `--mux herdr`, `BENCH_MUX=herdr`, or `mux = "herdr"` in your [global config](../config.md#global-config).

The Herdr window has to be open. A bench space is a Herdr space, and a bench tab is a Herdr tab.

| bench | Herdr |
| --- | --- |
| List spaces, and find the one bench runs in | `herdr-app ls` |
| Read what runs in a tab, for `save-layout` | `hc get <terminal> --json` |
| Create a space or tab | `herdr-app do space.new`, `tab.new`, with `--focus false` |
| Show a space or tab | `herdr-app do space.select`, `tab.select` |
| Close a space or tab | `herdr-app do space.close`, `tab.close`, already confirmed |

Herdr calls the `cwd` of a space or tab its `folder`. The connector translates between the two, so bench only ever shows `cwd`.

Herdr sets `HC_TERMINAL_ID` in its terminals. bench looks for that terminal in the list to tell which [session](../sessions.md#which-session) you are in. A terminal without a pane of its own, such as a background agent, isn't in the list.

bench finds `herdr-app` on your `PATH`. To use another one, set `BENCH_HERDR_APP` to a name or a path. It finds `hc` the same way, or through `HERDR_CORE_BIN`, and only needs it for `bench session save-layout`. bench runs no other Herdr program.

If Herdr doesn't answer within 30 seconds, bench gives up with `MUX_ERROR`. Herdr may still finish what bench asked for.
