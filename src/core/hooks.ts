import { statSync } from "node:fs";
import { type Env, withoutGitRepo } from "./env.ts";
import { BenchError } from "./errors.ts";
import { onInterrupt } from "./signals.ts";

export interface HookSpec {
  name?: string;
  argv: string[];
  timeout_ms?: number;
  fail_closed: boolean;
}

/** All hooks of one phase. They always come from one file. */
export interface HookSet {
  phase: string;
  hooks: readonly HookSpec[];
  /** The file that declares them. */
  source: string;
  trusted: boolean;
}

export const PLACEHOLDERS = ["worktree", "main", "bare_path", "repo", "branch", "handle", "target"] as const;

/** What each placeholder stands for. A null value has a reason, and fails a hook that uses it. */
export type HookValues = Record<(typeof PLACEHOLDERS)[number], string | { missing: string }>;

export interface PlannedHook extends HookSpec {
  phase: string;
  source: string;
  trusted: boolean;
}

export interface HookResult {
  phase: string;
  name?: string;
  argv: string[];
  source: string;
  status: "ok" | "failed";
  /** Why it failed. */
  reason?: string;
  /** Null when it didn't start, or a signal ended it. */
  exit_code: number | null;
  stdout: string;
  stderr: string;
}

export interface HookRun {
  results: HookResult[];
  /** Failures of hooks with fail_closed = false. */
  warnings: string[];
  /** Set when a fail_closed hook failed. The hooks after it didn't run. */
  error?: BenchError;
}

/** How long to wait for output after a hook exits, in case it left a background process behind. */
const DRAIN_MS = 250;

/**
 * Fills in placeholders and checks trust, without running anything. Every problem is an error,
 * whatever fail_closed says: a guard that can't run must not be skipped.
 */
export function planHooks(set: HookSet, values: HookValues): { hooks: PlannedHook[]; errors: BenchError[] } {
  const { phase, source, trusted } = set;
  const errors: BenchError[] = [];
  if (!trusted && set.hooks.length > 0) errors.push(untrustedError(phase, source));

  const hooks = set.hooks.map((hook, index): PlannedHook => {
    const argv = hook.argv.map((arg) =>
      // One pass, so a value that contains braces stays as it is.
      arg.replace(/\{\{([^{}]*)\}\}/g, (placeholder, name: string) => {
        const value = Object.hasOwn(values, name) ? values[name as keyof HookValues] : undefined;
        if (typeof value === "string") return value;
        if (value === undefined) {
          const issue = {
            file: source,
            field: `hooks.${phase}[${index}].argv`,
            message: `uses ${placeholder}, which bench doesn't know`,
          };
          errors.push(
            new BenchError("CONFIG_ERROR", `The ${describe(hook, phase)} uses an unknown placeholder.`, {
              hint: `Use one of ${PLACEHOLDERS.map((known) => `{{${known}}}`).join(", ")}.`,
              details: { issues: [issue] },
            }),
          );
        } else {
          errors.push(new BenchError("HOOK_FAILED", `The ${describe(hook, phase)} needs ${placeholder}, but ${value.missing}.`));
        }
        return placeholder;
      }),
    );
    return { ...hook, phase, argv, source, trusted };
  });
  return { hooks, errors };
}

export function untrustedError(phase: string, source: string): BenchError {
  return new BenchError("UNTRUSTED_HOOK", `${source} sets ${phase} hooks, but you don't trust this repo.`, {
    hint: "Read the hooks. Then add the repo to trusted_roots in your global config, or pass '--skip-hooks'.",
  });
}

/** Runs hooks in order, directly and without a shell. Stops at the first fail_closed hook that fails. */
export async function runHooks(hooks: readonly PlannedHook[], cwd: string, env: Env): Promise<HookRun> {
  const run: HookRun = { results: [], warnings: [] };
  for (const hook of hooks) {
    // planHooks reports this first. Checked again here, right before the code would run.
    if (!hook.trusted) return { ...run, error: untrustedError(hook.phase, hook.source) };
    const result = await runHook(hook, cwd, env);
    run.results.push(result);
    if (result.status === "ok") continue;
    const message = `The ${describe(hook, hook.phase)} failed: ${result.reason}.`;
    if (hook.fail_closed) return { ...run, error: new BenchError("HOOK_FAILED", message) };
    run.warnings.push(message);
  }
  return run;
}

async function runHook(hook: PlannedHook, cwd: string, env: Env): Promise<HookResult> {
  const { phase, name, argv, source, timeout_ms } = hook;
  const base = { phase, ...(name !== undefined && { name }), argv, source };
  const notStarted = (reason: string): HookResult => ({
    ...base,
    status: "failed",
    reason,
    exit_code: null,
    stdout: "",
    stderr: "",
  });

  // Otherwise the system would blame the program for a missing directory.
  if (!isDirectory(cwd)) return notStarted(`the directory ${cwd} doesn't exist`);
  let child: ReturnType<typeof spawnHook>;
  try {
    child = spawnHook(argv, cwd, env);
  } catch (error) {
    return notStarted(`'${argv[0]}' can't start: ${error instanceof Error ? error.message : String(error)}`);
  }

  // The hook leads its own process group, so this also ends what it started.
  const kill = (): void => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const cancel = onInterrupt(kill);
  let timedOut = false;
  const timer =
    timeout_ms === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          kill();
        }, timeout_ms);
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  try {
    await child.exited;
  } finally {
    clearTimeout(timer);
    cancel();
  }
  const output = { exit_code: child.exitCode, stdout: await stdout.finish(), stderr: await stderr.finish() };

  if (timedOut) return { ...base, status: "failed", reason: `it took longer than ${timeout_ms} ms`, ...output };
  if (child.exitCode === 0) return { ...base, status: "ok", ...output };
  const reason = child.exitCode === null ? `it was ended by ${child.signalCode}` : `it exited with code ${child.exitCode}`;
  return { ...base, status: "failed", reason, ...output };
}

function spawnHook(argv: readonly string[], cwd: string, env: Env) {
  return Bun.spawn([...argv], {
    cwd,
    env: { ...withoutGitRepo(env), PWD: cwd },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
}

/** Collects a stream. `finish` returns what arrived, and doesn't wait for a background process to close it. */
function collect(stream: ReadableStream<Uint8Array>): { finish: () => Promise<string> } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  })().catch(() => {});
  return {
    async finish() {
      await Promise.race([done, Bun.sleep(DRAIN_MS)]);
      void reader.cancel().catch(() => {});
      return text + decoder.decode();
    },
  };
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function describe({ name }: HookSpec, phase: string): string {
  return name === undefined ? `${phase} hook` : `${phase} hook '${name}'`;
}
