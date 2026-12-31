import { type ConfigIssue, formatIssue } from "../core/errors.ts";
import { type Style, visibleLength } from "./style.ts";

/** A labelled value: one line, or a list with one line per item. Values are already styled. */
export type Field = readonly [label: string, value: string | readonly string[]];

/** A title with its fields indented below it. The title is already styled. */
export function formatBlock(style: Style, title: string, fields: readonly Field[], indent = ""): string {
  return [indent + title, formatFields(style, fields, `${indent}  `)].join("\n");
}

/** One line per field, with the values lined up. List items go below their label. */
export function formatFields(style: Style, fields: readonly Field[], indent = ""): string {
  const width = Math.max(...fields.map(([label]) => visibleLength(label))) + 1;
  return fields
    .flatMap(([label, value]) => {
      const name = style.label(`${label}:`);
      if (typeof value !== "string" && value.length > 0) return [name, ...value.map((line) => `  ${line}`)];
      return [`${pad(name, width)} ${typeof value === "string" ? value : style.dim("none")}`];
    })
    .map((line) => indent + line)
    .join("\n");
}

/** Lines up columns by padding every cell but the last in its row. Cells can be styled. */
export function formatTable(rows: readonly (readonly string[])[], indent = ""): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => (widths[column] = Math.max(widths[column] ?? 0, visibleLength(cell))));
  }
  return rows
    .map((row) => {
      const cells = row.map((cell, column) => (column === row.length - 1 ? cell : pad(cell, widths[column] ?? 0)));
      return indent + cells.join("  ");
    })
    .join("\n");
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleLength(text)));
}

/** Shows argv as a list, so argument boundaries stay visible. */
export function formatArgv(style: Style, argv: readonly string[]): string {
  const args = argv.map((arg, index) => (index === 0 ? style.accent(JSON.stringify(arg)) : JSON.stringify(arg)));
  return `${style.dim("[")}${args.join(style.dim(", "))}${style.dim("]")}`;
}

/** Notes after a value, in parentheses. Each note is already styled. */
export function formatNotes(style: Style, notes: readonly string[]): string {
  return `${style.dim("(")}${notes.join(style.dim(", "))}${style.dim(")")}`;
}

/** A name with where it lives, such as `app (/srv/app)`. */
export function formatLocated(style: Style, name: string, path: string): string {
  return `${style.bold(name)} ${style.dim(`(${path})`)}`;
}

/** A value with where it comes from. */
export function withOrigin(style: Style, value: string, source: string | undefined): string {
  return source === undefined ? value : `${value} ${style.dim(`(from ${source})`)}`;
}

/** Where a default branch comes from, such as `upstream/HEAD`. */
export function branchSource({ remote, default_branch_source: source }: { remote: string; default_branch_source: string }): string {
  return source === "remote/HEAD" ? `${remote}/HEAD` : source;
}

export function formatTrust(style: Style, trusted: boolean): string {
  return trusted ? style.ok("trusted") : style.warn("not trusted");
}

export function formatFailClosed(style: Style, failClosed: boolean): string {
  return failClosed ? style.ok("fail_closed true") : style.warn("fail_closed false");
}

/** A line that says whether something worked. */
export function formatOutcome(style: Style, ok: boolean, text: string): string {
  return `${ok ? style.ok("✔") : style.error("✖")} ${text}`;
}

/** A config problem, with the file in the background. */
export function formatStyledIssue(style: Style, issue: ConfigIssue): string {
  const file = `${issue.file}:`;
  return style.dim(file) + formatIssue(issue).slice(file.length);
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
