import { BenchError, type ErrorCode, type ErrorDetails, formatIssue } from "../../core/errors.ts";
import type { RepoLocation } from "../../git/repo.ts";
import { type Comparison, listWorktrees, showWorktree, type Worktree } from "../../git/worktrees.ts";
import { type ResolvedRepo, resolveRepo } from "../../repos/resolve.ts";
import { type KnownRepo, listKnownRepos, locateTarget } from "../../repos/target.ts";
import { openNamedRepo } from "../../repos/workspace.ts";
import { defineCommand } from "../command.ts";
import { formatBlock, formatTable, plural } from "../format.ts";
import { CONFIG_FLAGS, homeWarnings, type OpenedWorkspace, openWorkspace, REPO_FLAGS } from "./shared.ts";

/** What `wt` commands report about a repo. */
export type RepoSummary = Pick<
  ResolvedRepo,
  "name" | "path" | "bare" | "trusted" | "bench_file" | "default_branch" | "default_branch_source"
>;

type ListedRepo = RepoSummary & { worktrees: Worktree[] };

/** A repo `--all` can't read. */
type FailedRepo = KnownRepo & { error: { code: ErrorCode; message: string; details?: ErrorDetails } };

export const wtList = defineCommand({
  flags: {
    ...REPO_FLAGS,
    all: { type: "boolean", summary: "List every repo your config names" },
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input) {
    if (input.flags.all && input.flags.repo !== undefined) {
      throw new BenchError("USAGE_ERROR", "You can't use '--all' and '--repo' together.", { hint: "Keep one of them." });
    }
    const workspace = await openWorkspace(input);
    if (input.flags.all) return listAll(workspace);

    const { homes } = workspace;
    const { repo, warnings } = await listRepo(workspace, await locateTarget(workspace, homes, input.flags.repo));
    return { data: { repos: [repo] }, human: formatRepo(repo), warnings: withoutRepeats([...homeWarnings(homes), ...warnings]) };
  },
});

export const wtShow = defineCommand({
  flags: { ...REPO_FLAGS, ...CONFIG_FLAGS },
  args: [{ name: "name", required: true }],
  async run(input) {
    const workspace = await openWorkspace(input);
    const { git, homes } = workspace;
    const location = await locateTarget(workspace, homes, input.flags.repo);
    const repo = await resolveRepo(workspace, location, homes);
    const worktree = await showWorktree(git, { ...repo, location }, input.args.name);
    return {
      data: { repo: summarize(repo), worktree },
      human: formatWorktree(repo, worktree),
      warnings: withoutRepeats([...homeWarnings(homes), ...repo.warnings]),
    };
  },
});

async function listRepo(
  workspace: OpenedWorkspace,
  location: RepoLocation,
): Promise<{ repo: ListedRepo; warnings: string[] }> {
  const repo = await resolveRepo(workspace, location, workspace.homes);
  const worktrees = await listWorktrees(workspace.git, { ...repo, location });
  return { repo: { ...summarize(repo), worktrees }, warnings: repo.warnings };
}

async function listAll(workspace: OpenedWorkspace) {
  const { git, homes, config } = workspace;
  const known = listKnownRepos(workspace, homes);
  if (known.length === 0) {
    return { data: { repos: [] }, human: `Your config in ${config.config_dir} doesn't name any repos.` };
  }

  // Two paths can lead to one repo, for example its root and its git directory.
  const seen = new Set<string>();
  const located = await Promise.all(
    known.map((repo) => capture(repo, async () => ({ location: await openNamedRepo(git, repo.name, repo.path) }))),
  );
  const unique = located.filter((entry) => {
    if ("error" in entry) return true;
    const isNew = !seen.has(entry.location.common_dir);
    seen.add(entry.location.common_dir);
    return isNew;
  });
  const results = await Promise.all(
    unique.map((entry) => ("error" in entry ? entry : capture(entry, () => listRepo(workspace, entry.location)))),
  );

  const repos = results.map((result) => ("error" in result ? result : result.repo));
  const failed = repos.filter((repo) => "error" in repo);
  const error =
    failed[0] &&
    new BenchError(
      failed[0].error.code,
      `bench can't read ${failed.length} of ${plural(repos.length, "repo")}: ${failed.map(({ name }) => name).join(", ")}.`,
    );
  // A home that failed already shows its error in the list.
  const failedPaths = new Set(failed.map(({ path }) => path));
  const warnings = withoutRepeats([
    ...homeWarnings(homes.filter(({ bare_path }) => !failedPaths.has(bare_path))),
    ...results.flatMap((result) => ("error" in result ? [] : result.warnings)),
  ]);
  return { data: { repos }, human: repos.map(formatRepo).join("\n\n"), error, warnings };
}

/** The repo can itself be a home, and then both report the same problem. */
export function withoutRepeats(warnings: readonly string[]): string[] {
  return [...new Set(warnings)];
}

/** Turns a BenchError into an entry for the list, so one bad repo doesn't hide the others. */
async function capture<T extends object>({ name, path }: KnownRepo, read: () => Promise<T>): Promise<(KnownRepo & T) | FailedRepo> {
  try {
    return { name, path, ...(await read()) };
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    const { code, message, details } = error;
    return { name, path, error: { code, message, ...(details && { details }) } };
  }
}

export function summarize(repo: ResolvedRepo): RepoSummary {
  const { name, path, bare, trusted, bench_file, default_branch, default_branch_source } = repo;
  return { name, path, bare, trusted, bench_file, default_branch, default_branch_source };
}

function formatRepo(repo: ListedRepo | FailedRepo): string {
  const title = `${repo.name} (${repo.path})`;
  if ("error" in repo) {
    const issues = repo.error.details?.issues ?? [];
    return [title, `  error: ${repo.error.message}`, ...issues.map((issue) => `    ${formatIssue(issue)}`)].join("\n");
  }
  const intro = `${title}\n  default branch: ${formatDefaultBranch(repo)}`;
  if (repo.worktrees.length === 0) return `${intro}\n  No worktrees.`;
  const rows = repo.worktrees.map((worktree) => [
    worktree.handle,
    worktree.branch ?? "-",
    worktree.status,
    formatComparison(worktree.vs_origin_default),
    formatFlags(worktree),
    worktree.path,
  ]);
  const versus = repo.default_branch === null ? "VS origin default" : `VS origin/${repo.default_branch}`;
  return `${intro}\n${formatTable([["NAME", "BRANCH", "STATUS", versus, "FLAGS", "PATH"], ...rows], "  ")}`;
}

export function formatDefaultBranch(repo: RepoSummary): string {
  if (repo.default_branch === null) return "unknown";
  const source = { config: "global config", repo: repo.bench_file, unknown: "unknown" } as Record<string, string | null>;
  return `${repo.default_branch} (from ${source[repo.default_branch_source] ?? repo.default_branch_source})`;
}

function formatFlags(worktree: Worktree): string {
  const flags = [
    worktree.is_main && "main-worktree",
    worktree.is_default && "default",
    worktree.is_protected && "protected",
    worktree.detached && "detached",
    worktree.locked && "locked",
    worktree.prunable && "prunable",
    !worktree.exists && "missing",
  ].filter((flag) => flag !== false);
  return flags.join(",") || "-";
}

function formatComparison(comparison: Comparison): string {
  if (comparison.status === "unknown") return "unknown";
  const { ahead, behind } = comparison;
  const parts = [ahead > 0 && `${ahead} ahead`, behind > 0 && `${behind} behind`].filter((part) => part !== false);
  return parts.join(", ") || "even";
}

function formatWorktree(repo: RepoSummary, worktree: Worktree): string {
  const compared = (comparison: Comparison): string =>
    formatComparison(comparison) + (comparison.status === "unknown" ? ` (${comparison.reason})` : "");
  return formatBlock(worktree.handle, [
    ["repo", `${repo.name} (${repo.path})`],
    ["default branch", formatDefaultBranch(repo)],
    ["path", worktree.path],
    ["exists", yesNo(worktree.exists)],
    ["branch", worktree.branch ?? "none"],
    ["ref", worktree.ref ?? "none"],
    ["head_oid", worktree.head_oid ?? "none"],
    ["status", worktree.status === "unknown" ? `unknown (${worktree.status_reason})` : worktree.status],
    [`vs ${worktree.vs_origin_default.ref ?? "origin default"}`, compared(worktree.vs_origin_default)],
    [`vs ${worktree.vs_local_default.ref ?? "local default"}`, compared(worktree.vs_local_default)],
    ["main worktree", yesNo(worktree.is_main)],
    ["default", yesNo(worktree.is_default)],
    ["protected", yesNo(worktree.is_protected)],
    ["detached", yesNo(worktree.detached)],
    ["locked", yesNo(worktree.locked, worktree.lock_reason)],
    ["prunable", yesNo(worktree.prunable, worktree.prunable_reason)],
  ]);
}

function yesNo(value: boolean, reason?: string): string {
  if (!value) return "no";
  return reason === undefined ? "yes" : `yes (${reason})`;
}
