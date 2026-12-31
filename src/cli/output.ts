import type { BenchError, ErrorCode, ErrorDetails } from "../core/errors.ts";
import { formatStyledIssue } from "./format.ts";
import type { Style } from "./style.ts";

/** Where output goes, and piped input comes from. Tests inject their own. */
export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Whether each stream is a terminal. Absent means no. */
  readonly stdoutIsTTY?: boolean;
  readonly stderrIsTTY?: boolean;
  /** Everything piped in. Empty when nothing is, such as on a terminal. */
  readStdin?(): Promise<string>;
}

export const processIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  get stdoutIsTTY() {
    return Boolean(process.stdout.isTTY);
  },
  get stderrIsTTY() {
    return Boolean(process.stderr.isTTY);
  },
  readStdin: async () => (process.stdin.isTTY ? "" : Bun.stdin.text()),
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
  /** For text on stderr. `human` arrives already styled for stdout. */
  readonly stderrStyle: Style;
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
  writeWarnings(context, warnings);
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
  writeWarnings(context, warnings);
  const style = context.stderrStyle;
  const { issues = [], paths = [] } = details ?? {};
  const lines = [`${style.errorBold("error:")} ${message}`, ...issues.map((issue) => `  ${formatStyledIssue(style, issue)}`), ...paths.map((path) => `  ${path}`)];
  if (hint !== undefined) lines.push(`${style.accent("hint:")} ${hint}`);
  context.io.stderr(`${lines.join("\n")}\n`);
}

export function writeWarnings({ io, stderrStyle }: OutputContext, warnings: readonly string[]): void {
  for (const warning of warnings) io.stderr(`${stderrStyle.warnBold("warning:")} ${warning}\n`);
}

function writeEnvelope(io: CliIo, envelope: SuccessEnvelope | ErrorEnvelope): void {
  io.stdout(`${JSON.stringify(envelope)}\n`);
}
