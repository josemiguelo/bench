import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("wt commands are pure git: none imports a multiplexer or a session", () => {
  const files = readdirSync(import.meta.dir).filter((file) => /^wt.*\.ts$/.test(file) && !file.endsWith(".test.ts"));
  expect(files).toContain("wt-add.ts");
  const imports = (file: string) =>
    [...readFileSync(join(import.meta.dir, file), "utf8").matchAll(/(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)].map(([, path]) => path!);
  for (const file of files) {
    expect(imports(file)).not.toBeEmpty();
    expect([file, imports(file).filter((path) => /\/mux\/|\/session/.test(path))]).toEqual([file, []]);
  }
});
