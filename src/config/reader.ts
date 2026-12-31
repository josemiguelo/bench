import { isAbsolute, resolve } from "node:path";
import { expandTilde } from "../core/files.ts";
import { isSafeId, SAFE_ID_RULE } from "../core/names.ts";

export type Table = Record<string, unknown>;
export type Report = (field: string, message: string) => void;

/**
 * Reads typed fields from a TOML table. Each getter returns undefined for a missing field, and
 * reports an invalid one before returning undefined. Reading a field marks its key as known, so
 * read every field before calling `rejectUnknown`.
 */
export class TableReader {
  readonly #table: Table;
  readonly #report: Report;
  readonly #known = new Set<string>();
  readonly path: string;

  constructor(table: Table, path: string, report: Report) {
    this.#table = table;
    this.path = path;
    this.#report = report;
  }

  has(key: string): boolean {
    return Object.hasOwn(this.#table, key);
  }

  /** Names of the entries, for tables whose keys are names rather than fields. Marks them all as known. */
  names(): string[] {
    const names = Object.keys(this.#table);
    for (const name of names) this.#known.add(name);
    return names;
  }

  /** Path of a field, or of one item in a list field. */
  field(key: string, index?: number): string {
    const path = this.path === "" ? fieldPath(key) : `${this.path}.${fieldPath(key)}`;
    return index === undefined ? path : `${path}[${index}]`;
  }

  report(key: string, message: string, index?: number): void {
    this.#report(this.field(key, index), message);
  }

  /** Checks a table key that is a name. */
  checkName(name: string): boolean {
    if (isSafeId(name)) return true;
    this.report(name, SAFE_ID_RULE);
    return false;
  }

  require(...keys: string[]): void {
    for (const key of keys) if (!this.has(key)) this.report(key, "is required");
  }

  rejectUnknown(): void {
    for (const key of Object.keys(this.#table)) {
      if (!this.#known.has(key)) this.report(key, "isn't a field bench knows");
    }
  }

  /** A string with at least one non-space character. */
  string(key: string): string | undefined {
    return this.#read(key, isNonEmptyString, "must be a non-empty string");
  }

  id(key: string): string | undefined {
    const id = this.string(key);
    if (id === undefined || isSafeId(id)) return id;
    this.report(key, SAFE_ID_RULE);
    return undefined;
  }

  /** A list of names, each at most once. */
  ids(key: string): string[] | undefined {
    const ids = this.strings(key);
    const valid = ids?.filter((id, index) => {
      if (!isSafeId(id)) this.report(key, SAFE_ID_RULE, index);
      else if (ids.indexOf(id) !== index) this.report(key, `repeats '${id}'`, index);
      else return true;
      return false;
    });
    return valid?.length === ids?.length ? ids : undefined;
  }

  /** An absolute path, with `~` expanded. */
  absolutePath(key: string, home: string | undefined): string | undefined {
    const path = this.string(key);
    return path === undefined ? undefined : this.#expand(path, key, home);
  }

  absolutePaths(key: string, home: string | undefined): string[] | undefined {
    const paths = this.strings(key)?.map((path, index) => this.#expand(path, key, home, index));
    return paths?.filter((path) => path !== undefined);
  }

  /** One of a fixed set of words. */
  choice<T extends string>(key: string, choices: readonly T[]): T | undefined {
    const value = this.string(key);
    const choice = choices.find((known) => known === value);
    if (value !== undefined && choice === undefined) this.report(key, `must be ${choices.map((known) => `'${known}'`).join(" or ")}`);
    return choice;
  }

  boolean(key: string): boolean | undefined {
    return this.#read(key, (value) => typeof value === "boolean", "must be true or false");
  }

  positiveInteger(key: string): number | undefined {
    const isPositiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
    return this.#read(key, isPositiveInteger, "must be a whole number above 0");
  }

  /** A list of non-empty strings. The list itself may be empty. */
  strings(key: string): string[] | undefined {
    return this.#list(key, isNonEmptyString, "must be a non-empty string");
  }

  /** A program and its arguments. Arguments may be empty strings; the program may not. */
  argv(key: string): string[] | undefined {
    const argv = this.#list(key, (value) => typeof value === "string", "must be a string");
    if (argv === undefined || isNonEmptyString(argv[0])) return argv;
    this.report(key, "must start with the program to run");
    return undefined;
  }

  table(key: string, message = "must be a table"): TableReader | undefined {
    const table = this.#read(key, isTable, message);
    return table && new TableReader(table, this.field(key), this.#report);
  }

  tables(key: string): TableReader[] | undefined {
    const tables = this.#list(key, isTable, "must be a table");
    return tables?.map((table, index) => new TableReader(table, this.field(key, index), this.#report));
  }

  /** Whether a field holds a string, for fields that accept more than one type. */
  isString(key: string): boolean {
    return typeof this.#table[key] === "string";
  }

  #expand(raw: string, key: string, home: string | undefined, index?: number): string | undefined {
    const path = expandTilde(raw, home);
    if (path === undefined) {
      this.report(key, "uses '~', but HOME isn't set to an absolute path", index);
    } else if (!isAbsolute(path)) {
      this.report(key, "must be an absolute path or start with '~/'", index);
    } else {
      return resolve(path);
    }
    return undefined;
  }

  #read<T>(key: string, accepts: (value: unknown) => value is T, message: string): T | undefined {
    this.#known.add(key);
    if (!this.has(key)) return undefined;
    const value = this.#table[key];
    if (accepts(value)) return value;
    this.report(key, message);
    return undefined;
  }

  #list<T>(key: string, accepts: (value: unknown) => value is T, message: string): T[] | undefined {
    const list = this.#read(key, (value): value is unknown[] => Array.isArray(value), "must be a list");
    if (list === undefined) return undefined;
    let valid = true;
    list.forEach((item, index) => {
      if (accepts(item)) return;
      valid = false;
      this.report(key, message, index);
    });
    return valid ? (list as T[]) : undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Dates are objects too, so check the prototype. */
function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Joins keys the way TOML writes them, with quotes where a key needs them. */
export function fieldPath(...keys: string[]): string {
  return keys.map((key) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key))).join(".");
}
