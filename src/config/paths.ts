import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { BenchError } from "../core/errors.ts";

export type Env = Readonly<Record<string, string | undefined>>;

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
 * then HOME/.config/bench. Empty variables count as unset. Always returns an absolute path.
 */
export function resolveConfigDir(flag: string | undefined, env: Env): string {
  const home = homeDir(env);
  const explicit = flag ?? (env.BENCH_CONFIG_DIR || undefined);
  if (explicit !== undefined) {
    const expanded = expandTilde(explicit, home);
    if (expanded !== undefined) return resolve(expanded);
  } else {
    if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, "bench");
    if (home !== undefined) return join(home, ".config", "bench");
  }
  throw new BenchError("CONFIG_ERROR", "bench can't tell where your home directory is.", {
    hint: "Set HOME to an absolute path, or pass an absolute path with '--config-dir <dir>'.",
  });
}

/** Lists a directory. Returns undefined when it doesn't exist; a broken link is an error. */
export function readDirectory(path: string): string[] | undefined {
  try {
    return readdirSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT" && lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      return undefined;
    }
    throw error;
  }
}

/** Absolute paths of the `*.toml` files in a drop-in directory, sorted by name, without dotfiles. */
export function listDropIns(dir: string): string[] {
  return (readDirectory(dir) ?? [])
    .filter((name) => name.endsWith(".toml") && !name.startsWith("."))
    .sort()
    .map((name) => join(dir, name));
}

/** Says why a path can't be read, in words that follow the path. */
export function describeReadError(error: unknown): string {
  switch (errorCode(error)) {
    case "ENOENT":
      return "is a broken link";
    case "ENOTDIR":
      return "isn't a directory";
    case "EISDIR":
      return "is a directory, not a file";
    case "EACCES":
    case "EPERM":
      return "can't be read: you don't have permission";
    default:
      return `can't be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
