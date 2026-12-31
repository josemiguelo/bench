import { BenchError, type ErrorCode, type ErrorDetails } from "../../core/errors.ts";
import type { RepoLocation } from "../../git/repo.ts";
import { type Comparison, listWorktrees, showWorktree, type Worktree, type WorktreeStatus } from "../../git/worktrees.ts";
import { type ResolvedRepo, resolveRepo } from "../../repos/resolve.ts";
import { type KnownRepo, listKnownRepos, locateTarget } from "../../repos/target.ts";
import { openNamedRepo } from "../../repos/workspace.ts";
import { defineCommand } from "../command.ts";
import { branchSource, formatBlock, formatLocated, formatStyledIssue, formatTable, plural, withOrigin } from "../format.ts";
import type { Style } from "../style.ts";
import { CONFIG_FLAGS, homeWarnings, type OpenedWorkspace, openWorkspace, REPO_FLAGS } from "./shared.ts";

/** What `wt` commands report about a repo. */
export type RepoSummary = Pick<
  ResolvedRepo,
  "name" | "path" | "bare" | "trusted" | "bench_file" | "default_branch" | "default_branch_source" | "remote"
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
    if (input.flags.all) return listAll(workspace, input.style);

    const { homes } = workspace;
    const { repo, warnings } = await listRepo(workspace, await locateTarget(workspace, homes, input.flags.repo));
    return { data: { repos: [repo] }, human: formatRepo(input.style, repo), warnings: withoutRepeats([...homeWarnings(homes), ...warnings]) };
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
      human: formatWorktree(input.style, repo, worktree),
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

async function listAll(workspace: OpenedWorkspace, style: Style) {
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
  return { data: { repos }, human: repos.map((repo) => formatRepo(style, repo)).join("\n\n"), error, warnings };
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
  const { name, path, bare, trusted, bench_file, default_branch, default_branch_source, remote } = repo;
  return { name, path, bare, trusted, bench_file, default_branch, default_branch_source, remote };
}

function formatRepo(style: Style, repo: ListedRepo | FailedRepo): string {
  const title = formatLocated(style, repo.name, repo.path);
  if ("error" in repo) {
    const issues = repo.error.details?.issues ?? [];
    return [
      title,
      `  ${style.errorBold("error:")} ${repo.error.message}`,
      ...issues.map((issue) => `    ${formatStyledIssue(style, issue)}`),
    ].join("\n");
  }
  const intro = `${title}\n  ${style.label("default branch:")} ${formatDefaultBranch(style, repo)}`;
  if (repo.worktrees.length === 0) return `${intro}\n  ${style.dim("No worktrees.")}`;
  const versus = repo.default_branch === null ? `VS ${repo.remote} default` : `VS ${repo.remote}/${repo.default_branch}`;
  const headers = ["NAME", "BRANCH", "STATUS", versus, "FLAGS", "PATH"].map(style.section);
  const rows = repo.worktrees.map((worktree) => [
    worktree.handle,
    worktree.branch ?? style.dim("-"),
    STATUS_ROLES[worktree.status](style),
    formatComparison(style, worktree.vs_remote_default),
    formatFlags(style, worktree),
    style.dim(worktree.path),
  ]);
  return `${intro}\n${formatTable([headers, ...rows], "  ")}`;
}

function formatDefaultBranch(style: Style, repo: RepoSummary): string {
  if (repo.default_branch === null) return style.warn("unknown");
  const source = { config: "global config", repo: repo.bench_file, unknown: "unknown" } as Record<string, string | null>;
  return withOrigin(style, style.accent(repo.default_branch), source[repo.default_branch_source] ?? branchSource(repo));
}

function formatFlags(style: Style, worktree: Worktree): string {
  const flags = [
    worktree.is_main && "main-worktree",
    worktree.is_default && style.accent("default"),
    worktree.is_protected && style.badge("protected"),
    worktree.detached && style.warn("detached"),
    worktree.locked && style.error("locked"),
    worktree.prunable && style.error("prunable"),
    !worktree.exists && style.error("missing"),
  ].filter((flag) => flag !== false);
  return flags.join(style.dim(",")) || style.dim("-");
}

function formatComparison(style: Style, comparison: Comparison): string {
  if (comparison.status === "unknown") return style.warn("unknown");
  const { ahead, behind } = comparison;
  const parts = [ahead > 0 && style.ok(`${ahead} ahead`), behind > 0 && style.warn(`${behind} behind`)];
  return parts.filter((part) => part !== false).join(", ") || style.dim("even");
}

/** The status, with the reason when bench can't tell. */
export function formatStatus(style: Style, worktree: WorktreeStatus): string {
  const status = STATUS_ROLES[worktree.status](style);
  return worktree.status === "unknown" ? withReason(style, status, worktree.status_reason) : status;
}

const STATUS_ROLES: Record<WorktreeStatus["status"], (style: Style) => string> = {
  clean: (style) => style.ok("clean"),
  dirty: (style) => style.warn("dirty"),
  unknown: (style) => style.error("unknown"),
};

function formatWorktree(style: Style, repo: RepoSummary, worktree: Worktree): string {
  const none = style.dim("none");
  const compared = (comparison: Comparison): string =>
    withReason(style, formatComparison(style, comparison), comparison.status === "unknown" ? comparison.reason : undefined);
  const yesNo = (value: boolean, yes: (text: string) => string, reason?: string): string =>
    value ? withReason(style, yes("yes"), reason) : style.dim("no");
  return formatBlock(style, style.header(worktree.handle), [
    ["repo", formatLocated(style, repo.name, repo.path)],
    ["default branch", formatDefaultBranch(style, repo)],
    ["path", worktree.path],
    ["exists", worktree.exists ? style.ok("yes") : style.error("no")],
    ["branch", worktree.branch === null ? none : style.accent(worktree.branch)],
    ["ref", worktree.ref ?? none],
    ["head_oid", worktree.head_oid ?? none],
    ["status", formatStatus(style, worktree)],
    [`vs ${worktree.vs_remote_default.ref ?? `${repo.remote} default`}`, compared(worktree.vs_remote_default)],
    [`vs ${worktree.vs_local_default.ref ?? "local default"}`, compared(worktree.vs_local_default)],
    ["main worktree", yesNo(worktree.is_main, style.bold)],
    ["default", yesNo(worktree.is_default, style.accent)],
    ["protected", yesNo(worktree.is_protected, style.badge)],
    ["detached", yesNo(worktree.detached, style.warn)],
    ["locked", yesNo(worktree.locked, style.error, worktree.lock_reason)],
    ["prunable", yesNo(worktree.prunable, style.error, worktree.prunable_reason)],
  ]);
}

function withReason(style: Style, value: string, reason: string | undefined): string {
  return reason === undefined ? value : `${value} ${style.dim(`(${reason})`)}`;
}
