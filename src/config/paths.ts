import { isAbsolute, join, resolve } from "node:path";
import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";

/** The user's home directory, or undefined when HOME is unset or not absolute. */
export function homeDir(env: Env): string | undefined {
  return env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : undefined;
}

/**
 * Expands a leading `~` or `~/`. Anything else, including `~user`, comes back unchanged.
 * Returns undefined when the path needs a home directory and there is none.
 */
export function expandTilde(path: string, home: string | undefined): string | undefined {
  if (path !== "~" && !path.startsWith("~/")) return path;
  return home === undefined ? undefined : join(home, path.slice(1));
}

/**
 * Finds the config directory: the --config-dir flag, BENCH_CONFIG_DIR, XDG_CONFIG_HOME/bench,
 * then HOME/.config/bench. Empty variables count as unset. Relative paths start at `cwd`.
 * Always returns an absolute path.
 */
export function resolveConfigDir(flag: string | undefined, env: Env, cwd: string): string {
  const home = homeDir(env);
  const explicit = flag ?? (env.BENCH_CONFIG_DIR || undefined);
  if (explicit !== undefined) {
    const expanded = expandTilde(explicit, home);
    if (expanded !== undefined) return resolve(cwd, expanded);
  } else {
    if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, "bench");
    if (home !== undefined) return join(home, ".config", "bench");
  }
  throw new BenchError("CONFIG_ERROR", "bench can't tell where your home directory is.", {
    hint: "Set HOME to an absolute path, or pass an absolute path with '--config-dir <dir>'.",
  });
}
