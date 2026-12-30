import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import { createHerdrConnector } from "./connectors/herdr.ts";
import type { MuxConnector, MuxConnectorFactory, MuxContext } from "./types.ts";

/** The built-in connectors, by the name `--mux` takes. */
const CONNECTORS: ReadonlyMap<string, MuxConnectorFactory> = new Map([["herdr", createHerdrConnector]]);

/** For checking config and for hints. */
export function availableMuxNames(): string[] {
  return [...CONNECTORS.keys()];
}

export interface MuxChoice {
  /** From `--mux`. */
  flag: string | undefined;
  env: Env;
  config: { mux?: string };
}

/** Takes the name from `--mux`, then BENCH_MUX, then the config. Never guesses which one is running. */
export function resolveMuxName({ flag, env, config }: MuxChoice): string {
  // An empty variable counts as unset.
  const name = flag ?? (env.BENCH_MUX || config.mux);
  const available = `Available: ${availableMuxNames().join(", ")}.`;
  if (name === undefined) {
    throw new BenchError("MUX_NOT_CONFIGURED", "bench doesn't know which terminal multiplexer to use.", {
      hint: `Pass '--mux <name>', set BENCH_MUX, or set mux in your config.toml. ${available}`,
    });
  }
  if (CONNECTORS.has(name)) return name;
  const origin = flag !== undefined ? "--mux" : env.BENCH_MUX ? "BENCH_MUX" : "mux in your config";
  throw new BenchError("UNKNOWN_MUX", `bench has no connector for '${name}' (from ${origin}).`, { hint: available });
}

export function createMux(choice: MuxChoice, context: MuxContext): MuxConnector {
  return CONNECTORS.get(resolveMuxName(choice))!(context);
}
