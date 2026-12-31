import { dirname, join } from "node:path";
import type { ResolvedAgent } from "../agents/registry.ts";
import type { AgentPolicy, CompiledPermissions } from "../agents/types.ts";
import { attempt, BenchError } from "../core/errors.ts";
import { isInside } from "../core/files.ts";
import { worktreeParent } from "../git/mutate.ts";
import { atRoot, type RepoLocation } from "../git/repo.ts";
import { gitIn, listRegistered } from "../git/worktrees.ts";
import { type ResolvedRepo, resolveRepo } from "../repos/resolve.ts";
import { openNamedRepo } from "../repos/workspace.ts";
import type { HomeTarget, SessionContext } from "./lifecycle.ts";
import { createHandoffDir, handoffPath, policyPath, type SessionId, writePolicyFile } from "./store.ts";
import type { SessionMember } from "./types.ts";

// All sessions of a home read the same checkouts. Their agents can write in the worktrees of their
// own topic, and never in a checkout they share.

export const BASELINE = "built-in shared-checkout baseline";

export interface EffectivePolicy extends AgentPolicy {
  /** Where the rules come from: the baseline, and the file with [home.permissions]. */
  sources: string[];
  /** What bench had to leave out. */
  warnings: string[];
}

/** A session, or one that is about to be saved. */
export interface PolicySubject extends SessionId {
  home_repo: { reading_cwd: string };
  members: readonly SessionMember[];
}

/** What the agents of a session can do. Only reads. The home has to be trusted. */
export async function buildSessionPolicy({ workspace, homes, stateDir }: SessionContext, session: PolicySubject, { location, repo }: HomeTarget): Promise<EffectivePolicy> {
  const { git, home } = workspace;
  const handoffs = dirname(handoffPath(stateDir, session));
  const [read, write, deny_write] = [new Set<string>([repo.path]), new Set<string>(), new Set([session.home_repo.reading_cwd])];
  const warnings: string[] = [];

  const addRepo = async (name: string, at: RepoLocation, config: ResolvedRepo): Promise<void> => {
    for (const { path, exists, branch } of await listRegistered(git, { location: at })) {
      if (exists && branch !== null && config.protected_refs.includes(branch)) deny_write.add(path);
    }
    const parent = await attempt(() => worktreeParent({ ...config, location: at, home }));
    if (!(parent instanceof BenchError)) write.add(join(parent, session.topic));
    // Many homes never get a worktree of their own.
    else if (at.root !== repo.path || config.worktree_dir !== undefined) {
      warnings.push(`The permissions leave out a new worktree of '${name}': ${parent.message}`);
    }
    // In a normal clone, all of this is inside the main worktree, which agents of a session share.
    if (!at.bare) return;
    // What git changes when you commit in a worktree.
    for (const dir of ["objects", "refs", "logs", join("worktrees", session.topic)]) write.add(join(at.common_dir, dir));
    for (const { worktree_path } of session.members.filter(({ repo_path }) => repo_path === at.root)) {
      const own = await gitIn(git, worktree_path, ["rev-parse", "--absolute-git-dir"]);
      if (own.ok) write.add(own.stdout.trim());
    }
  };

  await addRepo(session.home, atRoot(location), repo);
  for (const { id, path } of homes.find((candidate) => candidate.id === session.home)?.members ?? []) {
    read.add(path);
    const problem = await attempt(async () => {
      const at = atRoot(await openNamedRepo(git, id, path));
      await addRepo(id, at, await resolveRepo(workspace, at, homes));
    });
    if (problem instanceof BenchError) warnings.push(`The permissions leave out '${id}': ${problem.message}`);
  }
  for (const { worktree_path } of session.members) write.add(worktree_path);
  read.add(handoffs);
  write.add(handoffs);

  const own = repo.home?.permissions;
  const add = (paths: Set<string>, more: readonly string[] = []): void => more.forEach((path) => paths.add(path));
  add(read, own?.read);
  add(write, own?.write);
  add(deny_write, own?.deny_write);

  // Some agents let the more exact path win, so nothing inside a denied one can stay.
  const writable = [...write].filter((path) => {
    const denied = [...deny_write].find((root) => isInside(root, path));
    if (denied !== undefined) warnings.push(`Agents can't write to ${path}, because ${denied === path ? "it" : denied} is denied.`);
    return denied === undefined;
  });
  return {
    read: [...read],
    write: writable,
    deny_write: [...deny_write],
    allow_commands: [...new Set(own?.allow_commands)],
    ask_commands: [...new Set(own?.ask_commands)],
    sources: [BASELINE, ...(own === undefined ? [] : [repo.bench_file!])],
    warnings,
  };
}

/** The policy in the words of one agent. Writes nothing. */
export function compilePolicy({ workspace, stateDir }: SessionContext, session: SessionId, { connector }: ResolvedAgent, policy: AgentPolicy): CompiledPermissions {
  const { name } = connector;
  if (connector.compilePermissions === undefined) {
    return { args: [], file: null, warnings: [`bench can't limit what '${name}' does. Nothing keeps it from changing the checkouts that all sessions of '${session.home}' share.`] };
  }
  return connector.compilePermissions(policy, { policy_path: policyPath(stateDir, session, name), home_dir: workspace.home });
}

/** Builds and compiles in one go, with the warnings of both. */
export async function planPermissions(context: SessionContext, session: PolicySubject, target: HomeTarget, agent: ResolvedAgent): Promise<CompiledPermissions> {
  const policy = await buildSessionPolicy(context, session, target);
  const compiled = compilePolicy(context, session, agent, policy);
  return { ...compiled, warnings: [...policy.warnings, ...compiled.warnings] };
}

/** Makes ready what the agent needs, right before it starts. */
export function preparePermissions(stateDir: string, session: SessionId, { file }: CompiledPermissions): void {
  createHandoffDir(stateDir, session);
  if (file !== null) writePolicyFile(file.path, file.content);
}
