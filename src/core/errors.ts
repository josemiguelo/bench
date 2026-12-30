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
  NOT_IMPLEMENTED: EXIT_FAILURE,
  INTERNAL_ERROR: EXIT_FAILURE,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;
export type ErrorExitCode = (typeof EXIT_CODES)[ErrorCode];

export class BenchError extends Error {
  override readonly name = "BenchError";
  readonly code: ErrorCode;
  readonly exitCode: ErrorExitCode;
  readonly hint: string | undefined;

  constructor(code: ErrorCode, message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.code = code;
    this.exitCode = EXIT_CODES[code];
    this.hint = options.hint;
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
