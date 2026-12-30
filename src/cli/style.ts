import type { Env } from "../core/env.ts";

// The only file with ANSI escape codes. It uses the terminal's own 16 colors and never a
// background, so output follows the user's theme.

/** What a piece of text means. Commands pick a role, never a color. */
export type StyleRole = keyof typeof ROLES;

export type Style = Readonly<Record<StyleRole, (text: string) => string>>;

type Sgr = readonly [open: number, close: number];

const BOLD: Sgr = [1, 22];
const DIM: Sgr = [2, 22];
const RED: Sgr = [31, 39];
const GREEN: Sgr = [32, 39];
const YELLOW: Sgr = [33, 39];
const MAGENTA: Sgr = [35, 39];
const CYAN: Sgr = [36, 39];

const ROLES = {
  /** The title of a result. */
  header: [BOLD],
  /** The title of a part, or of a table column. */
  section: [BOLD],
  /** The name of a value. */
  label: [DIM],
  ok: [GREEN],
  warn: [YELLOW],
  warnBold: [BOLD, YELLOW],
  error: [RED],
  errorBold: [BOLD, RED],
  /** Names to notice: commands, flags, branches. */
  accent: [CYAN],
  /** Marks that set something apart, such as `protected`. */
  badge: [MAGENTA],
  dim: [DIM],
  bold: [BOLD],
} as const satisfies Record<string, readonly Sgr[]>;

/**
 * Styles for one stream. Bold and dim end with the same code, so don't nest one inside the other.
 * Colors can go inside either.
 */
export function createStyle(enabled: boolean): Style {
  const entries = Object.entries(ROLES).map(([role, codes]: [string, readonly Sgr[]]) => {
    const open = codes.map(([code]) => `\x1b[${code}m`).join("");
    const close = codes.map(([, code]) => `\x1b[${code}m`).reverse().join("");
    return [role, (text: string) => (enabled && text !== "" ? open + text + close : text)];
  });
  return Object.fromEntries(entries) as Style;
}

export const plainStyle: Style = createStyle(false);

/** Whether a stream gets color. See docs/cli-contract.md for the rules. */
export function shouldColor({ json, env, isTTY }: { json: boolean; env: Env; isTTY: boolean }): boolean {
  if (json || env.NO_COLOR || env.TERM === "dumb") return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
  return isTTY;
}

/** Terminal commands (OSC), then styles and cursor moves (CSI), then the short forms. */
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** How many terminal columns the text takes. */
export function visibleLength(text: string): number {
  return Bun.stringWidth(stripAnsi(text));
}
