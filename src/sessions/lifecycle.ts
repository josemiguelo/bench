import { existsSync } from "node:fs";
import { knownAgentNames } from "../agents/registry.ts";
import type { CompiledPermissions } from "../agents/types.ts";
import { checkHomeAgents, configError } from "../config/load.ts";
import { attempt, BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import { describeGitFailure, type Git } from "../git/exec.ts";
import { atRoot, type RepoLocation } from "../git/repo.ts";
import { gitIn, inspectWorktree, listRegistered } from "../git/worktrees.ts";
import { checkTabDirs, hasAgentTab, type LayoutRequest, resolveLayout, type SpaceLayout } from "../mux/layout.ts";
import { checkOwned, createFullSpace, findOwnedSpace, type OpenedSpace, type ManagedSpace, type OwnedSpace, planOwnedSpace } from "../mux/spaces.ts";
import type { MuxConnector, MuxSpace } from "../mux/types.ts";
import { type ResolvedRepo, resolveRepo } from "../repos/resolve.ts";
import { type LoadedHome, openNamedRepo, type Workspace } from "../repos/workspace.ts";
import { type AgentPlan, planAgent, prepareLaunch, previewLaunch } from "./agents.ts";
import { planPermissions, preparePermissions } from "./permissions.ts";
import { requireSession } from "./resolve.ts";
import { clearPolicies, readSession, type SessionId, sessionId, writeSession } from "./store.ts";
import type { AgentRun, SessionRecord, SessionSpaceBinding } from "./types.ts";

// Sessions of a home read its default checkout together. Nothing here creates a branch or worktree, or fetches.

export interface SessionContext {
  workspace: Workspace;
  homes: readonly LoadedHome[];
  stateDir: string;
}

export interface SessionRequest {
  home: string;
  topic: string;
  /** From `--name`. */
  name?: string;
  /** From `--layout` or `--layout-file`. */
  layout?: LayoutRequest["layout"];
  /** From `--agent`. */
  agent?: string;
}

/** The home of a session, seen from its root. */
export interface HomeTarget {
  session: SessionId;
  location: RepoLocation;
  repo: ResolvedRepo;
}

/** What opening a session comes down to, before the multiplexer has a say. */
export interface SessionPlan {
  session: SessionId;
  existing: SessionRecord | undefined;
  /** For a new session, or as saved. Null for what a blocker says bench can't tell. */
  home_repo: { path: string; default_branch: string | null; reading_cwd: string | null; base_oid: string | null };
  /** For a new space. */
  name: string;
  /** From `--name`. */
  requested_name: string | undefined;
  /** Null when you don't trust the home. The agent's command has `<new-uuid>` for ids that don't exist yet. */
  layout: SpaceLayout | null;
  /** For a new space. Null when the layout has no tab for an agent, or when a blocker says why. */
  agent: AgentPlan | null;
  /** What the agent can do. Its warnings only matter when it launches. */
  permissions: CompiledPermissions | null;
  /** What is wrong with the checkout's status, in words that follow its path. It only matters for something new. */
  unclean: string | undefined;
  warnings: string[];
  /** Every reason not to open it that has nothing to do with the multiplexer. */
  blockers: BenchError[];
}

/**
 * Checks everything about a session without the multiplexer. Only reads. Throws when the request
 * itself makes no sense.
 */
export async function planSession(context: SessionContext, request: SessionRequest): Promise<SessionPlan> {
  return planFor(context, request, await findHome(context, request));
}

export interface SpaceCheck {
  /** The space to show. Undefined when opening creates one, when there is an error, and without a multiplexer. */
  space: MuxSpace | undefined;
  /** What the multiplexer has against it. Also in `blockers`. */
  error: BenchError | undefined;
  blockers: BenchError[];
  warnings: string[];
}

/** Finds the session's space, or checks that a new one can open. Only reads. */
export async function planSessionSpace(mux: MuxConnector | null, plan: SessionPlan, select: boolean): Promise<SpaceCheck> {
  const { existing, unclean, home_repo } = plan;
  const found = mux === null ? undefined : await attempt(() => findSessionSpace(mux, plan));
  const error = found instanceof BenchError ? found : undefined;
  const space = found instanceof BenchError ? undefined : found;
  const check: SpaceCheck = { space, error, blockers: error === undefined ? [] : [error], warnings: [] };
  if (unclean === undefined) return check;

  const problem = `${existing?.home_repo.reading_cwd ?? home_repo.reading_cwd} ${unclean}`;
  if (space !== undefined) {
    check.warnings.push(`${problem}; ${select ? "focusing the existing space anyway" : "leaving the existing space as it is"}.`);
  } else if (mux === null && existing !== undefined) {
    check.warnings.push(`${problem}.`);
  } else if (error === undefined || !existing?.space) {
    // With an error, a recorded space can still be open, and then the status doesn't matter.
    check.blockers.push(
      new BenchError("DIRTY_WORKTREE", `${problem}.`, { hint: "Every session of this home reads this checkout, so it has to be clean before a new one starts." }),
    );
  }
  return check;
}

async function findSessionSpace(mux: MuxConnector, { existing, name, requested_name, session, layout }: SessionPlan): Promise<MuxSpace | undefined> {
  const space = await planOwnedSpace(mux, existing && ownedSpace(existing), name);
  if (space !== undefined && requested_name !== undefined && requested_name !== space.name) {
    throw new BenchError("MUX_CONFLICT", `The space of '${session.id}' is already open as '${space.name}', so it can't be called '${requested_name}'.`, {
      hint: `Leave out '--name', or run 'bench session close --in ${session.id}' first.`,
    });
  }
  if (space === undefined) checkTabDirs(layout?.tabs ?? []);
  return space;
}

export interface LaunchedAgent extends Pick<AgentPlan, "name" | "mode">, Pick<AgentRun, "run_id" | "conversation_id"> {}

export interface OpenedSession {
  action: "created" | "reused";
  /** As it is saved. */
  record: SessionRecord;
  /** Null for a session opened without a space. */
  space: OpenedSpace | null;
  layout: SpaceLayout | null;
  /** What bench launched. Null when it launched no agent. */
  agent: LaunchedAgent | null;
  warnings: string[];
  /** Set when the session and its space are there, but not everything in the space worked. */
  error?: BenchError;
}

/** Opens or returns to a session. Without a multiplexer it only saves the session. */
export async function openSession(
  context: SessionContext,
  request: SessionRequest,
  mux: MuxConnector | null,
  select: boolean,
): Promise<OpenedSession> {
  const { stateDir } = context;
  const target = await findHome(context, request);
  return withSessionLock(stateDir, target.session, async () => {
    const plan = await planFor(context, request, target);
    if (plan.blockers[0] !== undefined) throw plan.blockers[0];
    const { space: open, blockers, warnings } = await planSessionSpace(mux, plan, select);
    if (blockers[0] !== undefined) throw blockers[0];

    const { existing, layout, name, agent, permissions } = plan;
    const base: Pick<OpenedSession, "action" | "layout" | "agent" | "warnings"> = {
      action: existing === undefined ? "created" : "reused",
      layout,
      agent: null,
      warnings: [...plan.warnings, ...warnings],
    };
    let record = existing ?? newRecord(plan);
    if (mux === null) {
      if (agent !== null && record.agent.active === null) record = save(stateDir, record, { agent: { ...record.agent, active: agent.name } });
      else if (existing === undefined) writeSession(stateDir, record);
      return { ...base, record, space: null };
    }

    const cwd = record.home_repo.reading_cwd;
    if (open !== undefined) {
      if (select) await mux.selectSpace(open.id);
      const tabs = open.tabs.map(({ id, name: tab }) => ({ id, name: tab }));
      return { ...base, record, space: { action: "reused", id: open.id, name: open.name ?? open.id, cwd, selected: select, tabs } };
    }

    // Saved as soon as the space exists. Before that, a multiplexer that fails would leave a session nobody opened.
    // An agent that reports back at once waits for the lock, so its run is saved by then.
    const launch = agent && prepareLaunch(agent, layout!, plan.session, stateDir, permissions!.args);
    if (agent !== null) preparePermissions(stateDir, plan.session, permissions!);
    const { tabs } = launch?.layout ?? layout!;
    let launched: LaunchedAgent | null = null;
    const opening = createFullSpace(mux, { name, cwd, tabs, select }, {
      closeCommand: () => `bench session close --in ${record.id}`,
      onSpace: (id) => {
        record = saveNewSpace(stateDir, record, { space: { mux: mux.name, space_id: id, space_name: name, agent_tab_id: null } });
      },
      onTab: (tab, index) => {
        if (agent === null || launch === null || tabs[index]!.role !== "agent") return;
        const runs = { ...record.agent.runs, [agent.name]: launch.run };
        record = saveNewSpace(stateDir, record, { space: { ...record.space!, agent_tab_id: tab }, agent: { active: agent.name, runs } });
        const { run_id, conversation_id } = launch.run;
        launched = { name: agent.name, mode: agent.mode, run_id, conversation_id };
      },
    });
    const { error, ...space } = await opening.catch((failure: unknown) => {
      if (existing === undefined && record.space === null) clearPolicies(stateDir, plan.session);
      throw failure;
    });
    if (launched !== null) base.warnings.push(...permissions!.warnings);
    return { ...base, record, space, agent: launched, error };
  });
}

function saveNewSpace(stateDir: string, record: SessionRecord, change: { space: SessionSpaceBinding } & Partial<SessionRecord>): SessionRecord {
  try {
    return save(stateDir, record, change);
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    throw new BenchError(error.code, error.message, {
      hint: `The space is open, but bench didn't save its session. Run 'bench session close --id ${change.space.space_id}' before you try again.`,
      cause: error,
    });
  }
}

export type ClosedSession = { record: SessionRecord } & (
  | { closed: true; id: string; name: string | null }
  | { closed: false; reason: "not_open" }
);

export interface CloseOptions {
  /** Accept that the session has no open space. Everything else still fails. */
  if_open: boolean;
}

/** Finds the space of a session. Undefined when it isn't open and `if_open` is set. */
export async function planCloseSession(mux: MuxConnector, record: SessionRecord, { if_open }: CloseOptions): Promise<MuxSpace | undefined> {
  const owned = ownedSpace(record);
  const space = owned && (await findOwnedSpace(mux, owned));
  if (space !== undefined || if_open) return space;
  throw new BenchError("MUX_NOT_FOUND", `The session '${record.id}' has no open space.`, { hint: "Pass '--if-open' to accept that." });
}

/** Closes the recorded space, and keeps the session. */
export async function closeSession(stateDir: string, mux: MuxConnector, session: SessionId, options: CloseOptions): Promise<ClosedSession> {
  const { before, record, space } = await withSessionLock(stateDir, session, async () => {
    const before = requireSession(stateDir, session);
    const space = await planCloseSession(mux, before, options);
    return { before, record: before.space === null ? before : save(stateDir, before, { space: null }), space };
  });
  if (space === undefined) return { record, closed: false, reason: "not_open" };
  // Saved and unlocked by now: if bench runs in this space, closing it kills bench before it can clean up.
  const failure = await attempt(() => mux.closeSpace(space.id));
  if (failure instanceof BenchError) throw await restoreSpace(stateDir, session, before, record, failure);
  return { record, closed: true, id: space.id, name: space.name };
}

/** The space may still be open, so the session has to know it again. Returns the error to report. */
async function restoreSpace(
  stateDir: string,
  session: SessionId,
  before: SessionRecord,
  cleared: SessionRecord,
  failure: BenchError,
): Promise<BenchError> {
  const problem = await attempt(() =>
    withSessionLock(stateDir, session, async () => {
      // The lock was free for a moment, so another command can have changed the session.
      if (!Bun.deepEquals(readSession(stateDir, session), cleared)) {
        throw new BenchError("STATE_ERROR", `The session '${session.id}' changed in the meantime.`);
      }
      writeSession(stateDir, before);
    }),
  );
  if (!(problem instanceof BenchError)) return failure;
  return new BenchError(failure.code, `${failure.message} The session doesn't know this space anymore: ${problem.message}`, {
    hint: `If the space is still open, run 'bench session close --id ${before.space!.space_id}'.`,
    cause: failure,
  });
}

export type SpaceStatus = { space_status: "open" | "closed" } | { space_status: "unknown"; space_status_reason: string };

/** The spaces of a multiplexer, or why bench can't list them. */
export type LiveSpaces = { mux: string; spaces: MuxSpace[] } | { mux: string; error: BenchError };

export async function readLiveSpaces(mux: MuxConnector): Promise<LiveSpaces> {
  const spaces = await attempt(() => mux.listSpaces());
  return spaces instanceof BenchError ? { mux: mux.name, error: spaces } : { mux: mux.name, spaces };
}

/** Whether a session's space is open. Closed only when the multiplexer answered and doesn't have it, or when none is recorded. */
export function spaceStatus(record: SessionRecord, live: LiveSpaces): SpaceStatus {
  const unknown = (reason: string): SpaceStatus => ({ space_status: "unknown", space_status_reason: reason });
  const owned = ownedSpace(record);
  if (owned === undefined) return { space_status: "closed" };
  if (owned.mux !== live.mux) return unknown(`its space is in ${owned.mux}, not ${live.mux}`);
  if ("error" in live) return unknown(live.error.message);
  const space = live.spaces.find(({ id }) => id === owned.id);
  if (space === undefined) return { space_status: "closed" };
  try {
    checkOwned({ name: live.mux }, space, owned);
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    return unknown(error.message);
  }
  return { space_status: "open" };
}

/** Which session each recorded space of a multiplexer belongs to, by the id of the space. */
export function managedSpaces(records: readonly SessionRecord[], mux: string): Map<string, ManagedSpace> {
  return new Map(records.flatMap(({ id, space }) => (space?.mux === mux ? [[space.space_id, { session: id, agent_tab_id: space.agent_tab_id }] as const] : [])));
}

/** The home's checkout now, compared with the commit the session started from. */
export interface ReadingState {
  path: string;
  /** Null when detached or unknown. */
  branch: string | null;
  head_oid: string | null;
  base_oid: string;
  /** Null when bench can't tell. */
  moved: boolean | null;
  reason?: string;
}

export async function readReadingState(git: Git, { home_repo }: SessionRecord): Promise<ReadingState> {
  const { reading_cwd: path, base_oid } = home_repo;
  const unknown = (reason: string): ReadingState => ({ path, branch: null, head_oid: null, base_oid, moved: null, reason });
  if (!existsSync(path)) return unknown("the directory is missing");
  const head = await gitIn(git, path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok) return unknown(describeGitFailure(head));
  const head_oid = head.stdout.trim();
  const branch = await gitIn(git, path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return { path, branch: branch.ok ? branch.stdout.trim() : null, head_oid, base_oid, moved: head_oid !== base_oid };
}

/** Finds and reads the home of a session. Throws HOME_NOT_FOUND when your config doesn't name it. */
export async function findHome({ workspace, homes }: SessionContext, { home, topic }: Pick<SessionRequest, "home" | "topic">): Promise<HomeTarget> {
  const session = sessionId(home, topic);
  const pointer = homes.find(({ id }) => id === home);
  if (pointer === undefined) {
    const known = homes.map(({ id }) => id).join(", ");
    throw new BenchError("HOME_NOT_FOUND", `Your config doesn't name a home '${home}'.`, {
      hint: known === "" ? "Add it to [homes] in your global config." : `Known homes: ${known}.`,
    });
  }
  const location = await openNamedRepo(workspace.git, home, pointer.bare_path);
  return { session, location, repo: await resolveRepo(workspace, atRoot(location), homes) };
}

/** What has to be true of a home before a session does anything with it. */
export function checkHome({ session, repo }: HomeTarget): BenchError[] {
  const blockers: BenchError[] = [];
  if (repo.home === undefined) {
    blockers.push(
      new BenchError("CONFIG_ERROR", `'${session.home}' isn't a home: ${repo.bench_file ?? `${repo.path} has no .bench.toml, so it`} has no [home].`, {
        hint: "Add a [home] table to its .bench.toml.",
      }),
    );
  }
  if (!repo.trusted) {
    blockers.push(
      new BenchError("CONFIG_ERROR", `bench can't use sessions in '${session.home}', because you don't trust ${repo.path}.`, {
        hint: "Read its .bench.toml. Then add the repo to trusted_roots in your global config.",
      }),
    );
  }
  return blockers;
}

/** The same, for a session that is saved: the home also has to be the repo the session was opened in. */
export function checkSessionHome(record: SessionRecord, home: HomeTarget): BenchError[] {
  const blockers = checkHome(home);
  if (home.repo.path === record.home_repo.path) return blockers;
  const message = `The session '${record.id}' belongs to ${record.home_repo.path}, but '${record.home}' is now ${home.repo.path}.`;
  return [new BenchError("STATE_ERROR", message, { hint: "Point the home back to the old repo, or open another session." }), ...blockers];
}

async function planFor(
  context: SessionContext,
  request: SessionRequest,
  target: HomeTarget,
): Promise<SessionPlan> {
  const { workspace, stateDir } = context;
  const { session, location, repo } = target;
  const existing = readSession(stateDir, session);
  const blockers = checkHome(target);
  if (repo.protected_refs.includes(session.topic)) {
    blockers.push(
      new BenchError("PROTECTED_REF", `'${session.topic}' is a protected branch of ${repo.path}, so it can't be a topic.`, { hint: "Choose another topic." }),
    );
  }

  const checkout = await checkCheckout(workspace.git, location, repo);
  blockers.push(...checkout.blockers);
  const recorded = existing?.home_repo;
  if (recorded !== undefined && (recorded.path !== repo.path || (checkout.path !== null && recorded.reading_cwd !== checkout.path))) {
    blockers.push(
      new BenchError("STATE_ERROR", `The session '${session.id}' was opened in ${recorded.reading_cwd}, but '${session.home}' is now ${checkout.path ?? repo.path}.`, {
        hint: "Point the home back to the old repo and checkout, or choose another topic.",
      }),
    );
  }

  // Without trust there is a blocker already, and no layout to go by.
  const reading_cwd = recorded?.reading_cwd ?? checkout.path;
  let layout = repo.trusted
    ? resolveLayout({ config: workspace.config, repo, layout: request.layout, agent: request.agent, cwd: reading_cwd, home: workspace.home })
    : null;
  let agent: AgentPlan | null = null;
  let permissions: CompiledPermissions | null = null;
  if (layout !== null && repo.home !== undefined && hasAgentTab(layout)) {
    // Everywhere else a name bench doesn't know is only a warning.
    const issues = checkHomeAgents(knownAgentNames(workspace.config), repo.home, repo.bench_file!);
    if (issues.length > 0) throw configError(issues);
    const planned = planAgent(layout, { session, home: repo.home, existing, requested: request.agent, config: workspace.config });
    agent = planned.plan;
    blockers.push(...planned.blockers);
    // Anything else in the way means nothing launches, and there may be no checkout to protect.
    if (agent !== null && reading_cwd !== null && blockers.length === 0) {
      const subject = { ...session, home_repo: { reading_cwd }, members: existing?.members ?? [] };
      const compiled = await attempt(() => planPermissions(context, subject, target, agent!.agent));
      if (compiled instanceof BenchError) blockers.push(compiled);
      else permissions = compiled;
    }
    layout = agent === null ? { ...layout, agent: null } : previewLaunch(agent, layout, session, stateDir, permissions?.args ?? []);
  }
  return {
    session,
    existing,
    home_repo: recorded ?? { path: repo.path, default_branch: repo.default_branch, reading_cwd: checkout.path, base_oid: checkout.oid },
    name: request.name ?? session.id,
    requested_name: request.name,
    layout,
    agent,
    permissions,
    unclean: checkout.unclean,
    warnings: [...repo.warnings, ...checkout.warnings],
    blockers,
  };
}

interface Checkout {
  path: string | null;
  oid: string | null;
  unclean?: string;
  warnings: string[];
  blockers: BenchError[];
}

/** Finds the worktree every session of a home reads, and looks at its status. */
async function checkCheckout(git: Git, location: RepoLocation, repo: ResolvedRepo): Promise<Checkout> {
  const { default_branch } = repo;
  const blocked = (error: BenchError): Checkout => ({ path: null, oid: null, warnings: [], blockers: [error] });
  if (default_branch === null) {
    return blocked(
      new BenchError("BRANCH_NOT_FOUND", `bench doesn't know the default branch of ${repo.path}.`, { hint: "Set default_branch in its .bench.toml or your global config." }),
    );
  }
  const inventory = { ...repo, location };
  const matches = (await listRegistered(git, inventory)).filter(({ branch }) => branch === default_branch);
  const [checkout, ...others] = matches;
  if (checkout === undefined) {
    return blocked(
      new BenchError("WORKTREE_NOT_FOUND", `No worktree of ${repo.path} has the default branch '${default_branch}' checked out.`, {
        hint: "Check it out in one. Sessions read the home from there.",
      }),
    );
  }
  if (others.length > 0) {
    return blocked(
      new BenchError("AMBIGUOUS_WORKTREE", `${matches.length} worktrees of ${repo.path} have '${default_branch}' checked out: ${matches.map(({ path }) => path).join(", ")}.`, {
        hint: "Keep one of them on the default branch.",
      }),
    );
  }
  const { path, exists, head_oid } = checkout;
  if (!exists) {
    return blocked(
      new BenchError("WORKTREE_NOT_FOUND", `The checkout of '${default_branch}' is missing: ${path}.`, { hint: "Restore it. Sessions read the home from there." }),
    );
  }
  if (head_oid === null) return blocked(new BenchError("GIT_ERROR", `'${default_branch}' in ${repo.path} has no commits yet.`));

  const inspected = await inspectWorktree(git, inventory, checkout);
  const { vs_remote_default: remote } = inspected;
  const behind = remote.status === "ok" ? remote.behind : 0;
  return {
    path,
    oid: head_oid,
    ...(inspected.status === "dirty" && { unclean: "has uncommitted changes" }),
    ...(inspected.status === "unknown" && { unclean: `can't be checked for changes: ${inspected.status_reason}` }),
    warnings: behind === 0 ? [] : [`${path} is ${behind} commit${behind === 1 ? "" : "s"} behind ${remote.ref}, as of your last fetch. bench doesn't update it.`],
    blockers: [],
  };
}

function newRecord({ session, home_repo }: SessionPlan): SessionRecord {
  const { path, default_branch, reading_cwd, base_oid } = home_repo;
  // Each of these being null is a blocker.
  if (default_branch === null || reading_cwd === null || base_oid === null) throw new Error("the plan has no checkout");
  const now = new Date().toISOString();
  const { id, home, topic } = session;
  return { version: 1, id, home, topic, home_repo: { path, default_branch, reading_cwd, base_oid }, space: null, agent: { active: null, runs: {} }, members: [], created_at: now, updated_at: now };
}

function save(stateDir: string, record: SessionRecord, change: Partial<SessionRecord>): SessionRecord {
  const saved = { ...record, ...change, updated_at: new Date().toISOString() };
  writeSession(stateDir, saved);
  return saved;
}

function ownedSpace({ space, home_repo }: SessionRecord): OwnedSpace | undefined {
  return space === null ? undefined : { mux: space.mux, id: space.space_id, name: space.space_name, cwd: home_repo.reading_cwd };
}
