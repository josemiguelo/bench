/** A labelled value: one line, or a list with one line per item. */
export type Field = readonly [label: string, value: string | readonly string[]];

/** A name with its fields indented below it. */
export function formatBlock(name: string, fields: readonly Field[], indent = ""): string {
  const lines = fields.flatMap(([label, value]) => {
    if (typeof value === "string") return [`  ${label}: ${value}`];
    if (value.length === 0) return [`  ${label}: none`];
    return [`  ${label}:`, ...value.map((line) => `    ${line}`)];
  });
  return [name, ...lines].map((line) => indent + line).join("\n");
}

/** Lines up columns by padding every cell but the last in its row. */
export function formatTable(rows: readonly (readonly string[])[], indent = ""): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => (widths[column] = Math.max(widths[column] ?? 0, cell.length)));
  }
  return rows
    .map((row) => {
      const cells = row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)));
      return indent + cells.join("  ");
    })
    .join("\n");
}

/** Shows argv as a list, so argument boundaries stay visible. */
export function formatArgv(argv: readonly string[]): string {
  return `[${argv.map((arg) => JSON.stringify(arg)).join(", ")}]`;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
