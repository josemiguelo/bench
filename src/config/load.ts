import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BenchError, type ConfigIssue } from "../core/errors.ts";
import { describeReadError, listDropIns, readDirectory } from "./paths.ts";
import {
  type HomeConfig,
  type LayoutConfig,
  type Parsed,
  type ParseInput,
  parseHome,
  parseLayout,
  parseRepo,
  type RepoConfig,
  type Table,
} from "./schema.ts";

export interface BenchConfig {
  /** Absolute path of the config directory. */
  config_dir: string;
  exists: boolean;
  repos: RepoConfig[];
  homes: HomeConfig[];
  layouts: LayoutConfig[];
}

interface LoadedFile<T> extends Parsed<T> {
  source: string;
}

interface LoadedKind<T> {
  files: LoadedFile<T>[];
  /** Declared id to the first file that declares it. */
  declared: Map<string, string>;
}

/**
 * Loads and checks every drop-in file. Throws one CONFIG_ERROR that lists all issues. A missing
 * config directory is an empty config.
 */
export function loadConfig(configDir: string, home: string | undefined): BenchConfig {
  const issues: ConfigIssue[] = [];

  let exists = false;
  try {
    exists = readDirectory(configDir) !== undefined;
  } catch (error) {
    issues.push({ file: configDir, message: describeReadError(error) });
  }

  const load = <T>(dir: string, idField: string, parse: (input: ParseInput) => Parsed<T>): LoadedKind<T> =>
    exists ? loadKind(join(configDir, dir), idField, parse, home, issues) : { files: [], declared: new Map() };
  const repos = load("repos.d", "id", parseRepo);
  const homes = load("homes.d", "id", parseHome);
  const layouts = load("layouts", "name", parseLayout);

  for (const { source, references } of [...repos.files, ...homes.files]) {
    for (const { kind, id, field } of references) {
      const [declared, noun, dir] =
        kind === "layout" ? [layouts.declared, "layout", "layouts"] : [repos.declared, "repo", "repos.d"];
      if (!declared.has(id)) {
        issues.push({ file: source, field, message: `names the ${noun} '${id}', which no file in ${dir} declares` });
      }
    }
  }
  issues.push(...findCycles(repos));

  if (issues.length > 0) {
    // Keep each file's issues together. The sort is stable, so they stay in reading order.
    issues.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const count = issues.length === 1 ? "a problem" : `${issues.length} problems`;
    throw new BenchError("CONFIG_ERROR", `Your config has ${count}.`, {
      hint: "Fix the files above, then run 'bench config validate'.",
      details: { issues },
    });
  }

  return {
    config_dir: configDir,
    exists,
    repos: valuesOf(repos),
    homes: valuesOf(homes),
    layouts: valuesOf(layouts),
  };
}

function valuesOf<T>(kind: LoadedKind<T>): T[] {
  return kind.files.flatMap(({ value }) => (value === undefined ? [] : [value]));
}

function loadKind<T>(
  dir: string,
  idField: string,
  parse: (input: ParseInput) => Parsed<T>,
  home: string | undefined,
  issues: ConfigIssue[],
): LoadedKind<T> {
  const files: LoadedFile<T>[] = [];
  const declared = new Map<string, string>();
  const unreadable: { stem: string; source: string }[] = [];

  let sources: string[] = [];
  try {
    sources = listDropIns(dir);
  } catch (error) {
    issues.push({ file: dir, message: describeReadError(error) });
  }

  for (const source of sources) {
    const stem = basename(source, ".toml");
    const table = readToml(source, issues);
    if (table === undefined) {
      unreadable.push({ stem, source });
      continue;
    }
    const report = (field: string, message: string): void => void issues.push({ file: source, field, message });
    const parsed = parse({ source, stem, table, home, report });
    files.push({ ...parsed, source });

    if (parsed.id === undefined) continue;
    const first = declared.get(parsed.id);
    if (first === undefined) declared.set(parsed.id, source);
    else report(idField, `is '${parsed.id}', which ${first} already uses`);
  }

  // Assume a broken file declares its default id, so its problem doesn't surface again as
  // dangling references in other files.
  for (const { stem, source } of unreadable) if (!declared.has(stem)) declared.set(stem, source);

  return { files, declared };
}

function readToml(source: string, issues: ConfigIssue[]): Table | undefined {
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch (error) {
    issues.push({ file: source, message: describeReadError(error) });
    return undefined;
  }
  try {
    return Bun.TOML.parse(text) as Table;
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).replace(/^TOML Parse error: /, "");
    issues.push({ file: source, message: `isn't valid TOML: ${detail}` });
    return undefined;
  }
}

/** Reports self-dependencies, and each cycle once, at the reference that closes it. */
function findCycles({ files, declared }: LoadedKind<RepoConfig>): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const byId = new Map<string, LoadedFile<RepoConfig>>();
  for (const file of files) {
    if (file.id !== undefined && declared.get(file.id) === file.source) byId.set(file.id, file);
  }
  const done = new Set<string>();
  const trail: string[] = [];

  const visit = (id: string): void => {
    const file = byId.get(id);
    if (file === undefined || done.has(id)) return;
    trail.push(id);
    const seen = new Set<string>();
    for (const reference of file.references) {
      if (reference.kind !== "dependency" || seen.has(reference.id)) continue;
      seen.add(reference.id);
      const start = trail.indexOf(reference.id);
      if (start === -1) {
        visit(reference.id);
        continue;
      }
      const message =
        reference.id === id
          ? "can't name the repo itself"
          : `creates a dependency cycle: ${[...trail.slice(start), reference.id].join(" -> ")}`;
      issues.push({ file: file.source, field: reference.field, message });
    }
    trail.pop();
    done.add(id);
  };

  for (const id of byId.keys()) visit(id);
  return issues;
}
