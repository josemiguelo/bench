import type { BenchError, ErrorCode, ErrorDetails } from "../core/errors.ts";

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
}

export interface ErrorEnvelope {
  ok: false;
  command: string;
  error: { code: ErrorCode; message: string; hint?: string; details?: ErrorDetails };
}

export interface OutputContext {
  readonly io: CliIo;
  readonly json: boolean;
  /** Command path as reported in the envelope, for example `wt list`. */
  readonly command: string;
}

/** Writes a result to stdout: `human` as text, or `data` in the JSON envelope. */
export function writeSuccess(context: OutputContext, data: unknown, human: string): void {
  if (context.json) {
    writeEnvelope(context.io, { ok: true, command: context.command, data });
    return;
  }
  context.io.stdout(`${human}\n`);
}

/** Writes an error: text to stderr, or the JSON envelope to stdout. */
export function writeError(context: OutputContext, error: BenchError): void {
  const { code, message, hint, details } = error;
  if (context.json) {
    writeEnvelope(context.io, {
      ok: false,
      command: context.command,
      error: {
        code,
        message,
        ...(hint !== undefined && { hint }),
        ...(details !== undefined && { details }),
      },
    });
    return;
  }
  const lines = [`error: ${message}`];
  for (const issue of details?.issues ?? []) {
    lines.push(`  ${[issue.file, issue.field, issue.message].filter((part) => part !== undefined).join(": ")}`);
  }
  if (hint !== undefined) lines.push(`hint: ${hint}`);
  context.io.stderr(`${lines.join("\n")}\n`);
}

function writeEnvelope(io: CliIo, envelope: SuccessEnvelope | ErrorEnvelope): void {
  io.stdout(`${JSON.stringify(envelope)}\n`);
}
