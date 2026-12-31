import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Env } from "./env.ts";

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

/** Resolves symlinks when the path exists. Otherwise only cleans it up. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Resolves symlinks in the part of an absolute path that exists. The rest can be missing. */
export function canonicalPrefix(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPrefix(parent), basename(path));
  }
}

/** True when `path` is `root` or below it. Compares whole path segments; both must be canonical. */
export function isInside(root: string, path: string): boolean {
  const steps = relative(root, path);
  return steps !== ".." && !steps.startsWith("../") && !isAbsolute(steps);
}

/** Reads a file. Returns undefined when it doesn't exist; a broken link or a non-file is an error. */
export function readOptionalFile(path: string): string | undefined {
  try {
    // Checked first, because reading a device or a pipe could block forever.
    if (!statSync(path).isFile()) throw new Error("it isn't a regular file");
    return readFileSync(path, "utf8");
  } catch (error) {
    const missing = errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";
    if (missing && lstatOrUndefined(path) === undefined) return undefined;
    throw error;
  }
}

/** Writes a file for the user. Fails with EEXIST unless it may replace one, and then does so in one step, with the same permissions. */
export function writeTextFile(path: string, text: string, { replace }: { replace: boolean }): void {
  const old = replace ? statSync(path, { throwIfNoEntry: false }) : undefined;
  if (old === undefined) return writeFileSync(path, text, { flag: "wx" });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: old.mode & 0o777 });
    chmodSync(temporary, old.mode & 0o777);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Says why a path can't be read, in words that follow the path. */
export function describeReadError(error: unknown): string {
  switch (errorCode(error)) {
    case "ENOENT":
      return "is a broken link";
    case "EACCES":
    case "EPERM":
      return "can't be read: you don't have permission";
    default:
      return `can't be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
