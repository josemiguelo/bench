import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { GlobalConfig } from "../config/load.ts";
import { expandTilde } from "../config/paths.ts";
import { BenchError } from "../core/errors.ts";
import { findRepo, type RepoLocation } from "../git/repo.ts";
import { type LoadedHome, openNamedRepo, type Workspace } from "./workspace.ts";

const HINT = "Run inside a git repo, or pass --repo <path|name> or --all.";

/** A repo the config names, by its first name. */
export interface KnownRepo {
  name: string;
  path: string;
}

/** Finds the repo a command works on: the `--repo` target, or the repo around `cwd`. */
export async function locateTarget(
  { git, cwd, home, config }: Workspace,
  homes: readonly LoadedHome[],
  target: string | undefined,
): Promise<RepoLocation> {
  if (target === undefined) return findOrHint(() => findRepo(git, cwd));

  if (!isPath(target)) {
    const path = findNamedPath(config, homes, target);
    return openNamedRepo(git, target, path);
  }
  const expanded = expandTilde(target, home);
  if (expanded === undefined) {
    throw new BenchError("REPO_NOT_FOUND", `bench can't expand '${target}'.`, {
      hint: "Set HOME to an absolute path, or pass an absolute path.",
    });
  }
  const path = resolve(cwd, expanded);
  if (!existsSync(path)) throw new BenchError("REPO_NOT_FOUND", `${path} doesn't exist.`);
  return findOrHint(() => findRepo(git, path));
}

/** Every repo the config names: homes, [repos], then members. Each path appears once. */
export function listKnownRepos({ config }: Workspace, homes: readonly LoadedHome[]): KnownRepo[] {
  const known = new Map<string, KnownRepo>();
  const add = (name: string, path: string): void => {
    if (!known.has(path)) known.set(path, { name, path });
  };
  for (const home of homes) add(home.id, home.bare_path);
  for (const { name, path } of config.repos) add(name, path);
  for (const { id, path } of homes.flatMap(({ members }) => members)) add(id, path);
  return [...known.values()];
}

/** `.`, `..`, and anything that starts with `/`, `./`, `../`, or `~`. Everything else is a name. */
function isPath(target: string): boolean {
  return target === "." || target === ".." || /^(\/|\.\/|\.\.\/|~)/.test(target);
}

function findNamedPath(config: GlobalConfig, homes: readonly LoadedHome[], name: string): string {
  const matches = new Map<string, string>();
  for (const repo of config.repos) {
    if (repo.name === name) matches.set(repo.path, `${repo.path} (in [repos])`);
  }
  for (const home of homes) {
    if (home.id === name) matches.set(home.bare_path, `${home.bare_path} (home)`);
    for (const { id, path } of home.members) {
      if (id === name && !matches.has(path)) matches.set(path, `${path} (member of ${home.id})`);
    }
  }
  const [path, ...others] = matches.keys();
  if (path === undefined) {
    const names = [...new Set([
      ...homes.map(({ id }) => id),
      ...config.repos.map((repo) => repo.name),
      ...homes.flatMap(({ members }) => members.map(({ id }) => id)),
    ])];
    throw new BenchError("REPO_NOT_FOUND", `Your config doesn't name a repo '${name}'.`, {
      hint: [
        names.length > 0 && `Known names: ${names.join(", ")}.`,
        homes.some(({ issues }) => issues.length > 0) && "Some homes have problems; run 'bench config validate'.",
        "For a path, start with './', '/', or '~/'.",
      ]
        .filter((part) => part !== false)
        .join(" "),
    });
  }
  if (others.length > 0) {
    throw new BenchError("AMBIGUOUS_REPO", `'${name}' names ${matches.size} repos: ${[...matches.values()].join(", ")}.`, {
      hint: "Pass the path instead.",
    });
  }
  return path;
}

async function findOrHint(find: () => Promise<RepoLocation>): Promise<RepoLocation> {
  try {
    return await find();
  } catch (error) {
    if (!(error instanceof BenchError) || error.code !== "NOT_IN_GIT_REPO") throw error;
    throw new BenchError("NOT_IN_GIT_REPO", error.message, { hint: HINT });
  }
}
