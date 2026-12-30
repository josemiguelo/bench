import { type BenchError, type ErrorCode, type ErrorDetails, formatIssue } from "../core/errors.ts";

/** Where output goes. Tests inject their own writers. */
export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

export interface SuccessEnvelope {
  ok: true;
  command: string;
  data: unknown;
  warnings?: readonly string[];
}

export interface ErrorEnvelope {
  ok: false;
  command: string;
  /** What did work, when only part of the command failed. */
  data?: unknown;
  warnings?: readonly string[];
  error: { code: ErrorCode; message: string; hint?: string; details?: ErrorDetails };
}

export interface OutputContext {
  readonly io: CliIo;
  readonly json: boolean;
  /** Command path as reported in the envelope, for example `wt list`. */
  readonly command: string;
}

/** Writes a result to stdout: `human` as text, or `data` in the JSON envelope. */
export function writeSuccess(
  context: OutputContext,
  data: unknown,
  human: string,
  warnings: readonly string[] = [],
): void {
  if (context.json) {
    writeEnvelope(context.io, { ok: true, command: context.command, data, ...(warnings.length > 0 && { warnings }) });
    return;
  }
  context.io.stdout(`${human}\n`);
  writeWarnings(context.io, warnings);
}

/** Writes an error: text to stderr, or the JSON envelope to stdout. `data` goes in the envelope only. */
export function writeError(
  context: OutputContext,
  error: BenchError,
  data?: unknown,
  warnings: readonly string[] = [],
): void {
  const { code, message, hint, details } = error;
  if (context.json) {
    writeEnvelope(context.io, {
      ok: false,
      command: context.command,
      ...(data !== undefined && { data }),
      ...(warnings.length > 0 && { warnings }),
      error: {
        code,
        message,
        ...(hint !== undefined && { hint }),
        ...(details !== undefined && { details }),
      },
    });
    return;
  }
  writeWarnings(context.io, warnings);
  const lines = [`error: ${message}`, ...(details?.issues ?? []).map((issue) => `  ${formatIssue(issue)}`)];
  if (hint !== undefined) lines.push(`hint: ${hint}`);
  context.io.stderr(`${lines.join("\n")}\n`);
}

function writeWarnings(io: CliIo, warnings: readonly string[]): void {
  for (const warning of warnings) io.stderr(`warning: ${warning}\n`);
}

function writeEnvelope(io: CliIo, envelope: SuccessEnvelope | ErrorEnvelope): void {
  io.stdout(`${JSON.stringify(envelope)}\n`);
}
