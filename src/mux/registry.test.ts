import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { availableMuxNames, createMux, resolveMuxName } from "./registry.ts";

const caught = (choice: Parameters<typeof resolveMuxName>[0]) => {
  try {
    return resolveMuxName(choice);
  } catch (error) {
    return error;
  }
};

describe("resolveMuxName", () => {
  test("takes the flag, then BENCH_MUX, then the config", () => {
    // The losers are unknown names, so using one of them would fail.
    expect(resolveMuxName({ flag: "herdr", env: { BENCH_MUX: "x" }, config: { mux: "y" } })).toBe("herdr");
    expect(resolveMuxName({ flag: undefined, env: { BENCH_MUX: "herdr" }, config: { mux: "y" } })).toBe("herdr");
    expect(resolveMuxName({ flag: undefined, env: {}, config: { mux: "herdr" } })).toBe("herdr");
    expect(resolveMuxName({ flag: undefined, env: { BENCH_MUX: "" }, config: { mux: "herdr" } })).toBe("herdr");
  });

  test("never guesses, not even inside a multiplexer", () => {
    const env = { TMUX: "/tmp/tmux-1/default,1,0", HC_TERMINAL_ID: "t1", BENCH_HERDR_APP: "/bin/herdr-app" };
    const error = caught({ flag: undefined, env, config: {} });
    expect(error).toMatchObject({ code: "MUX_NOT_CONFIGURED", exitCode: 1 });
    for (const text of ["--mux", "BENCH_MUX", "config.toml", ...availableMuxNames()]) expect((error as { hint: string }).hint).toContain(text);
  });

  test.each([
    [{ flag: "tmx", env: { BENCH_MUX: "herdr" }, config: {} }, "--mux"],
    [{ flag: undefined, env: { BENCH_MUX: "tmx" }, config: { mux: "herdr" } }, "BENCH_MUX"],
    [{ flag: "constructor", env: {}, config: {} }, "constructor"],
  ])("an unknown name is an error, never skipped: %j", (choice, mention) => {
    expect(caught(choice)).toMatchObject({
      code: "UNKNOWN_MUX",
      exitCode: 1,
      message: expect.stringContaining(mention),
      hint: `Available: ${availableMuxNames().join(", ")}.`,
    });
  });

  test("every connector has the name it is registered under", () => {
    for (const name of availableMuxNames()) {
      expect(createMux({ flag: name, env: {}, config: {} }, { env: {}, cwd: "/" }).name).toBe(name);
    }
  });
});

describe("isolation", () => {
  const src = join(import.meta.dir, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("testing/"),
  );
  const mentioning = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(join(src, file), "utf8"))).sort();

  test("only the Herdr connector knows Herdr's program", () => {
    expect(mentioning(/herdr-app|BENCH_HERDR_APP/)).toEqual(["mux/connectors/herdr.ts"]);
    expect(mentioning(/\bhc\b|HERDR_CORE_BIN|HC_TERMINAL_ID/)).toEqual(["mux/connectors/herdr.ts"]);
    expect(mentioning(/herdr-open/)).toEqual([]);
    // Everywhere else it is just a name in the registry.
    expect(mentioning(/herdr/i)).toEqual(["mux/connectors/herdr.ts", "mux/registry.ts"]);
  });

  test("only the commands import sessions", () => {
    const outside = mentioning(/from "[^"]*sessions\//).filter((file) => !file.startsWith("sessions/"));
    expect(outside).toEqual(["cli/commands/agent.ts", "cli/commands/session-managed.ts"]);
    expect(mentioning(/from "[^"]*cli\//).filter((file) => file.startsWith("sessions/"))).toEqual([]);
  });

  test("only the registry imports connectors", () => {
    expect(mentioning(/from "[^"]*connectors\/herdr/)).toEqual(["mux/registry.ts"]);
  });
});
