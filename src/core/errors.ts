export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

/** Every error code bench reports, with the exit code it maps to. Codes are a public contract. */
const EXIT_CODES = {
  USAGE_ERROR: EXIT_USAGE,
  UNKNOWN_COMMAND: EXIT_USAGE,
  UNKNOWN_FLAG: EXIT_USAGE,
  MISSING_FLAG_VALUE: EXIT_USAGE,
  UNEXPECTED_FLAG_VALUE: EXIT_USAGE,
  CONFIG_ERROR: EXIT_FAILURE,
  NOT_IN_GIT_REPO: EXIT_FAILURE,
  REPO_NOT_FOUND: EXIT_FAILURE,
  AMBIGUOUS_REPO: EXIT_FAILURE,
  WORKTREE_NOT_FOUND: EXIT_FAILURE,
  AMBIGUOUS_WORKTREE: EXIT_FAILURE,
  GIT_ERROR: EXIT_FAILURE,
  LOCKED: EXIT_FAILURE,
  HOOK_FAILED: EXIT_FAILURE,
  UNTRUSTED_HOOK: EXIT_FAILURE,
  PROTECTED_REF: EXIT_FAILURE,
  DIRTY_WORKTREE: EXIT_FAILURE,
  UNMERGED_BRANCH: EXIT_FAILURE,
  WORKTREE_EXISTS: EXIT_FAILURE,
  BRANCH_EXISTS: EXIT_FAILURE,
  BRANCH_NOT_FOUND: EXIT_FAILURE,
  DIRTY_TARGET: EXIT_FAILURE,
  NOT_FAST_FORWARD: EXIT_FAILURE,
  MERGE_CONFLICT: EXIT_FAILURE,
  MUX_NOT_CONFIGURED: EXIT_FAILURE,
  UNKNOWN_MUX: EXIT_FAILURE,
  MUX_ERROR: EXIT_FAILURE,
  MUX_NOT_FOUND: EXIT_FAILURE,
  MUX_EXISTS: EXIT_FAILURE,
  MUX_CONFLICT: EXIT_FAILURE,
  UNTRUSTED_LAYOUT: EXIT_FAILURE,
  HOME_NOT_FOUND: EXIT_FAILURE,
  SESSION_NOT_FOUND: EXIT_FAILURE,
  AMBIGUOUS_SESSION: EXIT_FAILURE,
  MANAGED_SESSION: EXIT_FAILURE,
  STATE_ERROR: EXIT_FAILURE,
  UNKNOWN_AGENT: EXIT_FAILURE,
  AGENT_ERROR: EXIT_FAILURE,
  SESSION_AGENT_CONFLICT: EXIT_FAILURE,
  INTERNAL_ERROR: EXIT_FAILURE,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;
export type ErrorExitCode = (typeof EXIT_CODES)[ErrorCode];

/** One problem in one config file. `message` reads on from `field`: "bare_path: is required". */
export interface ConfigIssue {
  readonly file: string;
  /** Path of the field inside the file, such as `hooks.post_add[0].argv`. Absent for whole-file problems. */
  readonly field?: string;
  readonly message: string;
}

export function formatIssue({ file, field, message }: ConfigIssue): string {
  return [file, field, message].filter((part) => part !== undefined).join(": ");
}

/** Structured extras for an error. Part of the JSON envelope. */
export interface ErrorDetails {
  /** Problems in the config files. */
  readonly issues?: readonly ConfigIssue[];
  /** Files that are in the way, relative to their worktree. */
  readonly paths?: readonly string[];
}

interface BenchErrorOptions {
  hint?: string;
  details?: ErrorDetails;
  cause?: unknown;
}

export class BenchError extends Error {
  override readonly name = "BenchError";
  readonly code: ErrorCode;
  readonly exitCode: ErrorExitCode;
  readonly hint: string | undefined;
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, options: BenchErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.code = code;
    this.exitCode = EXIT_CODES[code];
    this.hint = options.hint;
    this.details = options.details;
  }
}

/** The same error, with more advice after its own. */
export function addHint({ code, message, hint, details, cause }: BenchError, more: string): BenchError {
  return new BenchError(code, message, { hint: hint === undefined ? more : `${hint} ${more}`, details, cause });
}

/** Runs something that can fail, and returns the BenchError instead of throwing it. */
export async function attempt<T>(work: () => T | Promise<T>): Promise<T | BenchError> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BenchError) return error;
    throw error;
  }
}

/** Wraps anything that isn't already a BenchError as INTERNAL_ERROR. */
export function toBenchError(error: unknown): BenchError {
  if (error instanceof BenchError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new BenchError("INTERNAL_ERROR", `Something went wrong inside bench: ${detail}`, {
    hint: "This is a bug in bench. Please report it with the command you ran.",
    cause: error,
  });
}
