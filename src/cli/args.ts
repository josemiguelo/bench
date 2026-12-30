import { BenchError } from "../core/errors.ts";

export interface FlagSpec {
  readonly type: "boolean" | "value";
  /** Single-letter alias, without the dash. */
  readonly short?: string;
}

/** Flag specs keyed by long name, without the dashes. */
export type FlagSpecs = Readonly<Record<string, FlagSpec>>;

type FlagValue<T extends FlagSpec["type"]> = T extends "boolean" ? boolean : string | undefined;

export type FlagValues<S extends FlagSpecs> = {
  readonly [K in keyof S]: FlagValue<S[K]["type"]>;
};

export interface ParsedArgs<S extends FlagSpecs> {
  readonly flags: FlagValues<S>;
  readonly positionals: string[];
  /** Everything after the first `--`, verbatim. */
  readonly passthrough: string[];
}

/** Splits argv at the first `--`. The separator itself is dropped. */
export function splitPassthrough(argv: readonly string[]): { own: string[]; passthrough: string[] } {
  const boundary = argv.indexOf("--");
  if (boundary === -1) return { own: [...argv], passthrough: [] };
  return { own: argv.slice(0, boundary), passthrough: argv.slice(boundary + 1) };
}

/** True for `-x` and `--x`. A lone `-` is a positional or a value. */
function isFlagToken(token: string): boolean {
  return token.length > 1 && token.startsWith("-");
}

/**
 * Returns the positionals that come before the first flag not in `booleanSpecs`. Finds the
 * command name while the command's own flags, and so their values, are still unknown.
 */
export function leadingPositionals(argv: readonly string[], booleanSpecs: FlagSpecs): string[] {
  const positionals: string[] = [];
  for (const token of splitPassthrough(argv).own) {
    if (!isFlagToken(token)) positionals.push(token);
    else if (findFlagName(token.split("=", 1)[0]!, booleanSpecs) === undefined) break;
  }
  return positionals;
}

/**
 * Parses argv strictly against the given specs. Throws a BenchError on anything it doesn't
 * recognize; it never guesses. See docs/cli-contract.md for the rules.
 */
export function parseArgs<const S extends FlagSpecs>(argv: readonly string[], specs: S): ParsedArgs<S> {
  const { own, passthrough } = splitPassthrough(argv);
  const positionals: string[] = [];
  const values = new Map<string, string | true>();

  for (let i = 0; i < own.length; i++) {
    const token = own[i]!;
    if (!isFlagToken(token)) {
      positionals.push(token);
      continue;
    }

    const equals = token.indexOf("=");
    const flag = equals === -1 ? token : token.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    const name = findFlagName(flag, specs);
    const spec = name === undefined ? undefined : specs[name];
    if (name === undefined || spec === undefined) {
      throw new BenchError("UNKNOWN_FLAG", `Unknown flag '${flag}'.`);
    }

    if (spec.type === "boolean") {
      if (inlineValue !== undefined) {
        throw new BenchError("UNEXPECTED_FLAG_VALUE", `'${flag}' doesn't take a value.`, {
          hint: `Use '${flag}' on its own.`,
        });
      }
      values.set(name, true);
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = own[i + 1];
      if (next !== undefined && !isFlagToken(next)) {
        value = next;
        i++;
      }
    }
    if (value === undefined || value === "") {
      throw new BenchError("MISSING_FLAG_VALUE", `'${flag}' needs a value.`, {
        hint: `Use '${flag} <value>', or '${flag}=<value>' if the value starts with a dash.`,
      });
    }
    if (values.has(name)) {
      throw new BenchError("USAGE_ERROR", `You passed '--${name}' more than once.`, {
        hint: `Keep one '--${name}'.`,
      });
    }
    values.set(name, value);
  }

  const flags = Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => [
      name,
      spec.type === "boolean" ? values.has(name) : values.get(name),
    ]),
  ) as FlagValues<S>;

  return { flags, positionals, passthrough };
}

function findFlagName(flag: string, specs: FlagSpecs): string | undefined {
  if (flag.startsWith("--")) {
    const name = flag.slice(2);
    return Object.hasOwn(specs, name) ? name : undefined;
  }
  const short = flag.slice(1);
  return Object.keys(specs).find((name) => specs[name]?.short === short);
}
