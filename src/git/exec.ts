import { type Env, withoutGitRepo } from "../core/env.ts";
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

/** Creates a git runner. It never uses a shell, never prompts, and runs a few processes at a time. */
export function createGit(env: Env): Git {
  const base = { ...withoutGitRepo(env), GIT_TERMINAL_PROMPT: "0" };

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

/** Says why a git command failed: the first error in its stderr, or else the first line. */
export function describeGitFailure({ stderr, exitCode }: GitResult): string {
  // Progress ends with a carriage return, so an error can follow it on the same line.
  const lines = stderr.trim().split(/[\r\n]+/);
  const line = (lines.find((candidate) => /^(fatal|error): /.test(candidate)) ?? lines[0]!).replace(/^(fatal|error): /, "");
  return line === "" ? `git exited with code ${exitCode}` : line;
}

async function run(args: readonly string[], env: Env): Promise<GitResult> {
  const child = spawnGit(args, env);
  const [stdout, stderr, exitCode] = await Promise.all([decode(child.stdout), decode(child.stderr), child.exited]);
  return { ok: exitCode === 0, exitCode, stdout, stderr };
}

function spawnGit(args: readonly string[], env: Env) {
  try {
    // Every call passes an absolute -C. Starting at the root keeps git working after bench
    // removes the directory it was started in.
    return Bun.spawn(["git", ...args], { cwd: "/", env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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
