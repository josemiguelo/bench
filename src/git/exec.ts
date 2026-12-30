import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";

export interface GitResult {
  ok: boolean;
  exitCode: number;
  /** Exactly what git printed, including NUL bytes. */
  stdout: string;
  stderr: string;
}

/** Runs git with these arguments. A non-zero exit is a result, not an exception. */
export type Git = (args: readonly string[], extraEnv?: Env) => Promise<GitResult>;

const MAX_CONCURRENT = 8;

/** Variables that point git at a specific repo. They would override `-C`, for example inside a git hook. */
const REPO_VARIABLES = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
];

/** Creates a git runner. It never uses a shell, never prompts, and runs a few processes at a time. */
export function createGit(env: Env): Git {
  const base: Record<string, string | undefined> = { ...env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of REPO_VARIABLES) delete base[name];

  let running = 0;
  const waiting: (() => void)[] = [];

  return async (args, extraEnv) => {
    // A finishing process hands its slot straight to the next one in line.
    if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await run(args, { ...base, ...extraEnv });
    } finally {
      const next = waiting.shift();
      if (next === undefined) running--;
      else next();
    }
  };
}

/** Says why a git command failed, from the first line of its stderr. */
export function describeGitFailure({ stderr, exitCode }: GitResult): string {
  const line = stderr.trim().split("\n", 1)[0]!.replace(/^(fatal|error): /, "");
  return line === "" ? `git exited with code ${exitCode}` : line;
}

async function run(args: readonly string[], env: Env): Promise<GitResult> {
  const child = spawnGit(args, env);
  const [stdout, stderr, exitCode] = await Promise.all([decode(child.stdout), decode(child.stderr), child.exited]);
  return { ok: exitCode === 0, exitCode, stdout, stderr };
}

function spawnGit(args: readonly string[], env: Env) {
  try {
    return Bun.spawn(["git", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (cause) {
    throw new BenchError("GIT_ERROR", "bench can't run git.", {
      hint: "Install git, and check that it's on your PATH.",
      cause,
    });
  }
}

async function decode(stream: ReadableStream<Uint8Array>): Promise<string> {
  const bytes = await new Response(stream).arrayBuffer();
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}
