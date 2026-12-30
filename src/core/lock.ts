import { createHash } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Env } from "./env.ts";
import { BenchError } from "./errors.ts";
import { expandTilde, homeDir } from "./files.ts";
import { onInterrupt } from "./signals.ts";

/**
 * Finds the state directory: BENCH_STATE_DIR, XDG_STATE_HOME/bench, then HOME/.local/state/bench.
 * Empty variables count as unset. Doesn't create anything.
 */
export function resolveStateDir(env: Env, cwd: string): string {
  const home = homeDir(env);
  if (env.BENCH_STATE_DIR) {
    const expanded = expandTilde(env.BENCH_STATE_DIR, home);
    if (expanded !== undefined) return resolve(cwd, expanded);
  } else {
    if (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)) return join(env.XDG_STATE_HOME, "bench");
    if (home !== undefined) return join(home, ".local", "state", "bench");
  }
  throw new BenchError("CONFIG_ERROR", "bench can't tell where your home directory is.", {
    hint: "Set HOME or BENCH_STATE_DIR to an absolute path.",
  });
}

/** The lock file for a repo, named after its git directory. */
export function lockPath(stateDir: string, repo: string): string {
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 32);
  return join(stateDir, "locks", `${hash}.lock`);
}

/**
 * Runs `work` while holding the lock for a repo. Throws LOCKED at once when another process has
 * it; it never waits, and never breaks a lock.
 */
export async function withRepoLock<T>(stateDir: string, repo: string, work: () => Promise<T>): Promise<T> {
  const path = lockPath(stateDir, repo);
  const content = `${JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), repo })}\n`;
  acquire(path, content);
  const release = (): void => {
    // Leave the file alone if someone removed ours and took the lock.
    if (readLock(path) === content) unlinkSync(path);
  };
  const cancel = onInterrupt(release);
  try {
    return await work();
  } finally {
    cancel();
    release();
  }
}

function acquire(path: string, content: string): void {
  const dir = resolve(path, "..");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // "wx" fails when the file exists, so only one process can create it.
    const file = openSync(path, "wx", 0o600);
    try {
      writeSync(file, content);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw lockedError(path);
    throw new BenchError("CONFIG_ERROR", `bench can't create a lock in ${dir}: ${(error as Error).message}`, {
      hint: "Make that directory writable, or set BENCH_STATE_DIR to another one.",
      cause: error,
    });
  }
}

function lockedError(path: string): BenchError {
  const holder = parseHolder(readLock(path));
  if (holder === undefined) {
    return new BenchError("LOCKED", "Another bench command is changing this repo.", {
      hint: `Try again when it's done. If no bench command is running, delete ${path}.`,
    });
  }
  const { pid, started_at } = holder;
  if (isRunning(pid)) {
    return new BenchError("LOCKED", `Another bench command is changing this repo (process ${pid}, since ${started_at}).`, {
      hint: "Try again when it's done.",
    });
  }
  return new BenchError("LOCKED", `A bench command that is no longer running left this repo locked (process ${pid}, ${started_at}).`, {
    hint: `Check the repo, then delete ${path}.`,
  });
}

function readLock(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function parseHolder(content: string | undefined): { pid: number; started_at: string } | undefined {
  try {
    const { pid, started_at } = JSON.parse(content ?? "") as Record<string, unknown>;
    return Number.isSafeInteger(pid) && Number(pid) > 0 ? { pid: Number(pid), started_at: String(started_at) } : undefined;
  } catch {
    // The other process may not have written it yet.
    return undefined;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it runs as another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}
