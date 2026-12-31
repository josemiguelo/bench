import { attempt, BenchError } from "../../core/errors.ts";
import { resolveStateDir, withSessionLock } from "../../core/lock.ts";
import { isSafeId, SAFE_ID_RULE } from "../../core/names.ts";
import { createGit } from "../../git/exec.ts";
import type { HookPlan } from "../../repos/hooks.ts";
import type { ManagedSpaces } from "../../mux/spaces.ts";
import type { MuxConnector, MuxSpace } from "../../mux/types.ts";
import {
  closeSession,
  managedSpaces,
  type OpenedSession,
  openSession,
  planCloseSession,
  planSession,
  planSessionSpace,
  readLiveSpaces,
  readReadingState,
  type ReadingState,
  type SessionPlan,
  type SessionRequest,
  type SpaceStatus,
  spaceStatus,
} from "../../sessions/lifecycle.ts";
import { readSessionId, requireSession, resolveSession, type ResolvedSession } from "../../sessions/resolve.ts";
import { clearHandoff, type HandoffInfo, handoffPath, listSessions, readHandoffInfo, requireSessions, sessionPath } from "../../sessions/store.ts";
import { applyDrop, type DropContext, type DropPlan, type DropRequest, type DropResult, type MemberDrop, planDrop } from "../../sessions/drop.ts";
import { applyFinish, type FinishedMember, type FinishPlan, type FinishRequest, type FinishResult, type MemberFinish, planFinish } from "../../sessions/finish.ts";
import type { ClosedSpace, SpaceClose } from "../../sessions/teardown.ts";
import { applyRepair, type ManualIssue, planRepair, type RepairFix } from "../../sessions/repair.ts";
import { type AddedMember, addMember, type MemberPlan, type MemberRequest, type MemberState, type MemberTarget, openMember, planMember, readMemberStates } from "../../sessions/members.ts";
import type { AgentPlan } from "../../sessions/agents.ts";
import { type AgentRun, type PublicSession, type SessionMember, type SessionRecord, toPublicSession } from "../../sessions/types.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatFields, formatNotes, formatOutcome, formatTable, plural } from "../format.ts";
import type { DocumentedFlags } from "../help.ts";
import type { Style } from "../style.ts";
import { chooseMux, configuredMux, describeLayout, permissionFields, describeSpacePlan, type LAYOUT_FLAGS, MUX_FLAGS, requestedLayout, spacePlanFields } from "./session-shared.ts";
import { CONFIG_FLAGS, homeWarnings, openGlobalConfig, openWorkspace, type REPO_FLAGS } from "./shared.ts";
import { formatStatus, summarize, withoutRepeats } from "./wt.ts";
import { commitField, describeMerge, describeMergePlan, mergeFields } from "./wt-merge.ts";
import { ADD_FLAGS, addPlanFields, CHANGE_FLAGS, checkAddFlags, describeBlockers, describePlan as describeChange, describeRemoval, formatBranchPlan, hookFields, planFields, resultField } from "./wt-shared.ts";

// The sessions of a home. bench keeps a record of these, unlike of other spaces.

export const HOME_FLAGS = {
  home: { type: "value", valueName: "home", summary: "Open a session of this home. The argument is then its topic" },
  "no-mux-space": { type: "boolean", summary: "With --home: save the session without opening a space" },
} as const satisfies DocumentedFlags;

type Surroundings = Pick<CommandInput, "env" | "cwd" | "style">;

type OpenHomeInput = Surroundings & {
  args: { name?: string };
  flags: FlagValues<typeof HOME_FLAGS & typeof LAYOUT_FLAGS & typeof REPO_FLAGS & typeof MUX_FLAGS & typeof CONFIG_FLAGS> & {
    cwd?: string;
    name?: string;
    plan: boolean;
  };
};

/** `bench session open <topic> --home <home>`. */
export async function openHome(input: OpenHomeInput, home: string): Promise<CommandResult> {
  const { flags, args, env, cwd, style } = input;
  for (const name of ["cwd", "repo"] as const) {
    if (flags[name] !== undefined) throw exclusive("--home", `'--${name}'`);
  }
  if (flags["no-mux-space"]) {
    for (const name of ["mux", "name"] as const) {
      if (flags[name] !== undefined) throw exclusive("--no-mux-space", `'--${name}'`);
    }
    if (flags["dont-focus"]) throw exclusive("--no-mux-space", "'--dont-focus'");
  }
  if (args.name === undefined) {
    throw new BenchError("USAGE_ERROR", "'--home' needs a topic.", { hint: `Run 'bench session open <topic> --home ${home}'.` });
  }

  const workspace = await openWorkspace(input);
  const stateDir = resolveStateDir(env, cwd);
  const context = { workspace, homes: workspace.homes, stateDir };
  const request: SessionRequest = { home, topic: args.name, name: flags.name, layout: requestedLayout(input), agent: flags.agent };
  const mux = flags["no-mux-space"] ? null : chooseMux(input, workspace.config);
  const select = !flags["dont-focus"];
  // Problems of this home are errors, so only the other homes are left to warn about.
  const others = homeWarnings(workspace.homes.filter(({ id }) => id !== home));

  if (flags.plan) {
    const plan = await planSession(context, request);
    const { warnings = [], ...result } = await describePlan(style, stateDir, mux, plan, select);
    return { ...result, warnings: withoutRepeats([...others, ...plan.warnings, ...warnings]) };
  }
  const opened = await openSession(context, request, mux, select);
  const { action, record, space, layout, agent, warnings, error } = opened;
  return {
    data: {
      kind: "home",
      action,
      session: toPublicSession(record),
      state_path: sessionPath(stateDir, record),
      space: space && { mux: mux!.name, ...space, layout: layout && describeLayout(layout) },
      agent,
    },
    human: describeOpened(style, stateDir, opened),
    warnings: withoutRepeats([...others, ...warnings]),
    error,
  };
}

async function describePlan(style: Style, stateDir: string, mux: MuxConnector | null, plan: SessionPlan, select: boolean): Promise<CommandResult> {
  const { session, existing, home_repo, layout } = plan;
  const check = await planSessionSpace(mux, plan, select);
  const blockers = [...plan.blockers, ...check.blockers];
  const name = check.space?.name ?? plan.name;
  const space = mux && describeSpacePlan(mux, { name, cwd: home_repo.reading_cwd, select, layout }, check.error ?? check.space);
  const action = existing === undefined ? "create" : "reuse";
  const state_path = sessionPath(stateDir, session);
  // An open space stays as it is, so nothing launches.
  const agent = check.space === undefined ? plan.agent : null;
  return {
    data: { kind: "home", plan: true, action, session: { ...session, home_repo }, state_path, space: space?.data ?? null, agent: agent && describeAgentPlan(plan, agent), ...describeBlockers(blockers) },
    human: formatBlock(style, `${style.section("Plan:")} open session '${style.accent(session.id)}'`, [
      ["session", action === "create" ? "new" : "already saved"],
      ["reads", home_repo.reading_cwd ?? style.warn("unknown")],
      ["state file", state_path],
      ...(space === null ? ([["space", style.dim("none, --no-mux-space")]] satisfies Field[]) : spacePlanFields(style, space)),
      ...(agent === null ? [] : ([["agent", formatAgentPlan(style, agent, mux !== null)], ...(mux === null ? [] : permissionFields(style, plan.permissions))] satisfies Field[])),
      ...planFields(style, [], blockers),
    ]),
    warnings: [...check.warnings, ...(agent === null || mux === null ? [] : (plan.permissions?.warnings ?? []))],
  };
}

function describeAgentPlan({ layout, permissions }: SessionPlan, { name, mode, conversation_id }: AgentPlan) {
  return { name, mode, conversation_id, argv: layout?.tabs.find(({ role }) => role === "agent")?.argv ?? null, policy_file: permissions?.file?.path ?? null, permission_args: permissions?.args ?? null };
}

function formatAgentPlan(style: Style, { name, mode, conversation_id }: AgentPlan, launches: boolean): string {
  const label = style.accent(name);
  if (!launches) return `${label} ${style.dim("(saved, starts with the space)")}`;
  return mode === "fresh" ? `${label} ${style.dim("(new conversation)")}` : `${label} (resumes ${conversation_id})`;
}

function describeOpened(style: Style, stateDir: string, { action, record, space, agent, error }: OpenedSession): string {
  const label = `session '${style.accent(record.id)}'`;
  const title =
    space === null
      ? `${action === "created" ? "Saved" : "Found"} ${label}`
      : space.action === "created"
        ? `Opened ${label}`
        : `Found ${label} already open`;
  return formatBlock(style, formatOutcome(style, error === undefined, title), [
    ["reads", record.home_repo.reading_cwd],
    ["state file", sessionPath(stateDir, record)],
    ...(space === null
      ? ([["space", style.dim("none")]] satisfies Field[])
      : ([
          ["mux", record.space!.mux],
          ["space", `${style.accent(space.name)} ${style.dim(`(${space.id})`)}`],
          ["tabs", space.tabs.map((tab) => tab.name ?? style.dim(tab.id)).join(", ")],
          ...(agent === null ? [] : [["agent", `${style.accent(agent.name)} ${style.dim(agent.mode === "fresh" ? "(new conversation)" : `(resumed ${agent.conversation_id})`)}`] satisfies Field]),
          ["shown", space.selected ? "yes" : style.dim("no")],
        ] satisfies Field[])),
  ]);
}

type CloseManagedInput = Surroundings & {
  args: { name?: string };
  flags: FlagValues<typeof REPO_FLAGS & typeof MUX_FLAGS & typeof CONFIG_FLAGS> & {
    id?: string;
    name?: string;
    "expect-cwd"?: string;
    "if-open": boolean;
    plan: boolean;
  };
};

/** `bench session close --in <home>/<topic>`. */
export async function closeManaged(input: CloseManagedInput, ref: string): Promise<CommandResult> {
  const { flags, args, env, cwd, style } = input;
  if (args.name !== undefined) throw exclusive("--in", `the worktree '${args.name}'`);
  for (const name of ["repo", "id", "name", "expect-cwd"] as const) {
    if (flags[name] !== undefined) throw exclusive("--in", `'--${name}'`);
  }
  const session = readSessionId(ref);
  const stateDir = resolveStateDir(env, cwd);
  const mux = chooseMux(input, openGlobalConfig(input));
  const options = { if_open: flags["if-open"] };

  if (flags.plan) {
    const record = requireSession(stateDir, session);
    return describeClosePlan(style, mux, record, await attempt(() => planCloseSession(mux, record, options)));
  }
  const { record, ...result } = await closeSession(stateDir, mux, session, options);
  const label = style.accent(session.id);
  const outcome = result.closed ? `Closed the space of session '${label}' in ${mux.name}` : `Session '${label}' had no open space in ${mux.name}`;
  return {
    data: { mux: mux.name, ...result, session: toPublicSession(record) },
    human: formatOutcome(style, true, `${outcome}. The session is still saved`),
  };
}

function describeClosePlan(style: Style, mux: MuxConnector, record: SessionRecord, found: MuxSpace | BenchError | undefined): CommandResult {
  const blockers = found instanceof BenchError ? [found] : [];
  const space = found instanceof BenchError ? undefined : found;
  const action = blockers.length > 0 ? "unknown" : space === undefined ? "not_open" : "close";
  return {
    data: {
      plan: true,
      mux: mux.name,
      action,
      session: toPublicSession(record),
      space: space === undefined ? null : { id: space.id, name: space.name, cwd: space.cwd ?? null },
      ...describeBlockers(blockers),
    },
    human: formatBlock(style, `${style.section("Plan:")} close the space of session '${style.accent(record.id)}'`, [
      ["mux", mux.name],
      ...(space === undefined
        ? []
        : ([["id", style.dim(space.id)], ["tabs", space.tabs.map((tab) => tab.name ?? tab.id).join(", ")]] satisfies Field[])),
      ["space", { close: style.warn("close, and end its terminals"), not_open: style.dim("not open"), unknown: style.warn("can't close it") }[action]],
      ["session", "keep"],
      ...planFields(style, [], blockers),
    ]),
  };
}

/** The spaces only `--in` may close. Reads the sessions when asked, and throws STATE_ERROR when it can't read one. */
export function managedBy({ env, cwd }: Pick<CommandInput, "env" | "cwd">, mux: MuxConnector): ManagedSpaces {
  return () => managedSpaces(requireSessions(resolveStateDir(env, cwd)), mux.name);
}

const LIVE_FLAG = { type: "boolean", summary: "Also ask the terminal multiplexer what is open" } as const;

export const sessionList = defineCommand({
  flags: {
    home: { type: "value", valueName: "home", summary: "Only list the sessions of this home" },
    live: LIVE_FLAG,
    ...MUX_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, env, cwd, style } = input;
    if (flags.mux !== undefined && !flags.live) throw new BenchError("USAGE_ERROR", "'--mux' only works together with '--live'.");
    if (flags.home !== undefined && !isSafeId(flags.home)) throw new BenchError("USAGE_ERROR", `'${flags.home}' ${SAFE_ID_RULE}.`);
    const stateDir = resolveStateDir(env, cwd);
    const mux = flags.live ? chooseMux(input, openGlobalConfig(input)) : undefined;
    const { sessions: all, unreadable } = listSessions(stateDir);
    const live = mux && (await readLiveSpaces(mux));

    const sessions = all
      .filter(({ home }) => flags.home === undefined || home === flags.home)
      .map((record) => ({ ...toPublicSession(record), state_path: sessionPath(stateDir, record), ...(live && spaceStatus(record, live)) }));
    // A space could belong to a session bench can't read, so then it can't tell which ones are untracked.
    const untracked = live === undefined || "error" in live || unreadable.length > 0 ? null : untrackedSpaces(all, live);
    return {
      data: {
        sessions,
        unreadable: unreadable.map(({ path, error: { code, message } }) => ({ path, error: { code, message } })),
        ...(live && {
          mux: live.mux,
          untracked_spaces: untracked?.map(({ id, name, cwd: at, machine }) => ({ id, name, cwd: at ?? null, ...(machine !== undefined && { machine }) })) ?? null,
        }),
      },
      human: [
        sessions.length === 0 ? style.dim("No sessions.") : formatSessions(style, sessions),
        ...(live === undefined ? [] : ["", style.section(`Other spaces in ${live.mux}:`), ...formatUntracked(style, untracked)]),
      ].join("\n"),
      warnings: live !== undefined && "error" in live ? [unknownSpaces(live.error)] : [],
      error: unreadable[0]?.error,
    };
  },
});

/** Open spaces that no session recorded. */
function untrackedSpaces(records: readonly SessionRecord[], { mux, spaces }: { mux: string; spaces: readonly MuxSpace[] }): MuxSpace[] {
  const managed = managedSpaces(records, mux);
  return spaces.filter(({ id }) => !managed.has(id));
}

function unknownSpaces({ message }: BenchError): string {
  return `bench can't tell which spaces are open: ${message}`;
}

function formatSessions(style: Style, sessions: readonly (PublicSession & Partial<SpaceStatus>)[]): string {
  return formatTable([
    ["SESSION", "UPDATED", "REPOS", "SPACE"].map((title) => style.section(title)),
    ...sessions.map((session) => [style.accent(session.id), style.dim(session.updated_at), formatRepos(style, session), formatSpace(style, session.space, session)]),
  ]);
}

function formatRepos(style: Style, { members }: Pick<PublicSession, "members">): string {
  return members.length === 0 ? style.dim("-") : members.map(({ id }) => id).join(", ");
}

function formatUntracked(style: Style, spaces: readonly MuxSpace[] | null): string[] {
  if (spaces === null) return [`  ${style.warn("unknown")}`];
  if (spaces.length === 0) return [`  ${style.dim("none")}`];
  return [formatTable(spaces.map(({ id, name, cwd }) => [name ?? style.dim("no name"), style.dim(id), cwd ?? style.dim("no cwd")]), "  ")];
}

/** The recorded space, with its status when bench asked for it. */
function formatSpace(style: Style, space: SessionRecord["space"], status: Partial<SpaceStatus> = {}): string {
  if (space === null) return style.dim("none");
  const notes = [style.dim(space.mux)];
  if (status.space_status === "open") notes.push(style.ok("open"));
  if (status.space_status === "closed") notes.push(style.dim("closed"));
  if (status.space_status === "unknown") notes.push(style.warn(`unknown: ${status.space_status_reason}`));
  return `${space.space_name} ${formatNotes(style, notes)}`;
}

export const sessionInspect = defineCommand({
  flags: { live: LIVE_FLAG, ...MUX_FLAGS, ...CONFIG_FLAGS },
  args: [{ name: "home/topic", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, style } = input;
    const stateDir = resolveStateDir(env, cwd);
    const mux = flags.live ? chooseMux(input, openGlobalConfig(input)) : undefined;
    const resolved = await resolveSession({ stateDir, env, explicit: args["home/topic"], connect: () => mux ?? configuredMux(input) });
    const { record, source } = resolved;
    const git = createGit(env);
    const [reading, member_states] = await Promise.all([readReadingState(git, record), readMemberStates(git, record)]);
    const live = mux && (await readLiveSpaces(mux));
    const status = live && spaceStatus(record, live);
    const state_path = sessionPath(stateDir, record);
    const handoff = await attempt(() => readHandoffInfo(stateDir, record));
    const unreadable = handoff instanceof BenchError ? [handoff.message] : [];
    return {
      data: { session: toPublicSession(record), source, state_path, handoff: handoff instanceof BenchError ? null : handoff, reading, member_states, ...(live && { mux: live.mux, ...status }) },
      human: formatSession(style, resolved, reading, member_states, state_path, handoff, status),
      warnings: [...unreadable, ...(live !== undefined && "error" in live ? [unknownSpaces(live.error)] : [])],
    };
  },
});

function formatSession(
  style: Style,
  { record, source }: ResolvedSession,
  { branch, head_oid, moved, reason }: ReadingState,
  members: readonly MemberState[],
  state_path: string,
  handoff: HandoffInfo | BenchError,
  status: SpaceStatus | undefined,
): string {
  const { home_repo } = record;
  const found = { argument: undefined, BENCH_SESSION_ID: "BENCH_SESSION_ID", terminal: "this terminal" }[source];
  const at = branch === null ? "detached" : `on ${branch}`;
  const now =
    moved === null
      ? style.warn(`unknown: ${reason}`)
      : `${head_oid} ${formatNotes(style, [at, moved ? style.warn("moved since the session was created") : style.ok("same as base")])}`;
  return formatBlock(style, `Session ${style.header(record.id)}${found === undefined ? "" : ` ${style.dim(`(from ${found})`)}`}`, [
    ["home repo", home_repo.path],
    ["reads", home_repo.reading_cwd],
    ["base", home_repo.base_oid],
    ["now", now],
    ["members", record.members.map((member, index) => formatMember(style, member, members[index]!))],
    ["space", formatSpace(style, record.space, status)],
    ["agent", record.agent.active === null ? style.dim("none") : style.accent(record.agent.active)],
    ["runs", Object.entries(record.agent.runs).map(([name, run]) => formatRun(style, name, run))],
    ["handoff", handoff instanceof BenchError ? style.warn("unknown") : handoff.nonempty ? `${handoff.path} (${plural(handoff.bytes, "byte")})` : style.dim(handoff.exists ? "empty" : "none")],
    ["state file", state_path],
    ["created", record.created_at],
    ["updated", record.updated_at],
  ]);
}

export const sessionHandoff = defineCommand({
  flags: {
    path: { type: "boolean", summary: "Print only the path of the file" },
    clear: { type: "boolean", summary: "Delete the file" },
    ...MUX_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "home/topic", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, json, style } = input;
    if (flags.path && flags.clear) throw exclusive("--path", "'--clear'");
    if (flags.path && json) throw exclusive("--path", "'--json'");
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({ stateDir, env, explicit: args["home/topic"], connect: () => configuredMux(input) });
    const { id, home, topic } = record;
    const session = { id, home, topic };
    const path = handoffPath(stateDir, record);
    if (flags.path) return { data: { session, path }, human: path };
    if (flags.clear) {
      const cleared = await withSessionLock(stateDir, record, async () => {
        requireSession(stateDir, record);
        return clearHandoff(stateDir, record);
      });
      const label = `session '${style.accent(id)}'`;
      return { data: { session, path, cleared }, human: formatOutcome(style, true, cleared ? `Deleted the handoff of ${label}` : `There was no handoff of ${label}`) };
    }
    const handoff = readHandoffInfo(stateDir, record);
    const status = handoff.nonempty ? `${style.ok("present")} ${formatNotes(style, [plural(handoff.bytes, "byte")])}` : style.dim(handoff.exists ? "empty" : "not written");
    return {
      data: { session, ...handoff },
      human: formatBlock(style, `Handoff of session ${style.header(id)}`, [
        ["path", path],
        ["status", status],
      ]),
    };
  },
});

function formatRun(style: Style, name: string, { conversation_id, confirmed_at, started_at }: AgentRun): string {
  const receipt = confirmed_at === null ? style.warn("not confirmed by the agent yet") : style.ok("confirmed");
  return `${style.accent(name)}: ${conversation_id ?? "conversation unknown"} ${formatNotes(style, [receipt, `started ${started_at}`])}`;
}

function formatMember(style: Style, { id, self, worktree_path }: SessionMember, state: MemberState): string {
  const branch = state.branch ?? (state.head_oid === null ? "branch unknown" : "detached");
  const status = {
    clean: () => style.ok("clean"),
    dirty: () => style.warn("dirty"),
    unknown: () => style.warn(state.exists ? `unknown: ${state.status === "unknown" ? state.status_reason : ""}` : "missing"),
  }[state.status]();
  return `${style.accent(id)}${self ? ` ${style.dim("(self)")}` : ""}: ${branch} ${formatNotes(style, [status])} ${worktree_path}`;
}

export const sessionAddRepo = defineCommand({
  flags: {
    in: { type: "value", valueName: "home/topic", summary: "Session to add to (default: BENCH_SESSION_ID, then the one this terminal is in)" },
    self: { type: "boolean", summary: "Add a worktree of the home repo itself" },
    ...ADD_FLAGS,
    branch: { ...ADD_FLAGS.branch, summary: "Branch to create or check out (default: the topic)" },
    base: { ...ADD_FLAGS.base, summary: "Start the new branch here (default: the member's base_branch, then the default branch)" },
    adopt: { type: "boolean", summary: "Attach an existing worktree of this repo instead of creating a new one" },
    "skip-hooks": CHANGE_FLAGS["skip-hooks"],
    plan: CHANGE_FLAGS.plan,
    ...MUX_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "member", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, style } = input;
    if (flags.self && args.member !== undefined) throw exclusive("--self", `the member '${args.member}'`);
    if (!flags.self && args.member === undefined) {
      throw new BenchError("USAGE_ERROR", "bench needs a member to add.", { hint: "Name a member of the home, or pass '--self' for the home repo itself." });
    }
    if (flags.adopt) {
      for (const name of ["base", "existing", "track", "skip-hooks"] as const) {
        if (flags[name] !== undefined && flags[name] !== false) throw exclusive("--adopt", `'--${name}'`);
      }
    }
    checkAddFlags(flags);
    const workspace = await openWorkspace(input);
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({ stateDir, env, explicit: flags.in, connect: () => configuredMux(input) });
    const { branch, base, existing, track, adopt } = flags;
    const request: MemberRequest = { member: args.member, branch, base, existing, track, skip_hooks: flags["skip-hooks"], adopt };
    const target = await openMember({ workspace, homes: workspace.homes, stateDir }, record, request);
    const warnings = [...homeWarnings(workspace.homes), ...target.repo.warnings];

    if (flags.plan) return { ...describeMemberPlan(style, target, await planMember(stateDir, record, target, request)), warnings: withoutRepeats(warnings) };
    const added = await addMember(stateDir, target, request, env);
    return {
      data: {
        session: toPublicSession(added.record),
        state_path: sessionPath(stateDir, record),
        repo: summarize(target.repo),
        member: added.member,
        worktree: added.worktree,
        hooks: added.hooks,
      },
      human: describeAdded(style, added),
      error: added.error,
      warnings: withoutRepeats([...warnings, ...added.warnings]),
    };
  },
});

function describeMemberPlan(style: Style, { session, repo, id, self }: MemberTarget, plan: MemberPlan): CommandResult {
  const { blockers } = plan;
  const shared = { plan: true, session, repo: summarize(repo), member: { id, self }, adopt: plan.adopt };
  const title = (verb: string) => `${style.section("Plan:")} ${verb} '${style.accent(id)}' to session '${style.accent(session.id)}'`;
  if (plan.adopt) {
    const { handle, path, branch } = plan.found;
    const hooks: HookPlan = { phase: "post_add", skipped: false, hooks: [], blockers: [] };
    const worktree = { handle, path, branch, existing: true, base: null, base_oid: null };
    return {
      data: { ...shared, worktree, commands: [], ...describeChange([hooks], blockers) },
      human: formatBlock(style, title("adopt a worktree and add"), [
        ["repo", repo.path],
        ["path", path],
        ["branch", branch === null ? style.warn("none, detached") : style.accent(branch)],
        ["commands", style.dim("none, the worktree stays as it is")],
        ...planFields(style, [hooks], blockers),
      ]),
    };
  }
  const { hooks } = plan.prepared;
  const { blockers: _, command, ...worktree } = plan.prepared.plan;
  return {
    data: { ...shared, worktree, commands: [command], ...describeChange([hooks], blockers) },
    human: formatBlock(style, title("add"), [["repo", repo.path], ...addPlanFields(style, plan.prepared.plan), ...planFields(style, [hooks], blockers)]),
  };
}

function describeAdded(style: Style, { record, member, hooks }: AddedMember): string {
  const { id, worktree_path, branch, base, created } = member;
  const what = created ? `Added '${style.accent(id)}'` : `Adopted a worktree of '${style.accent(id)}'`;
  return formatBlock(style, formatOutcome(style, true, `${what} ${created ? "to" : "for"} session '${style.accent(record.id)}'`), [
    ["path", worktree_path],
    ["branch", style.accent(branch) + (base === null ? "" : ` ${style.dim(`(new, from ${base})`)}`)],
    ...resultField(style, "post_add", hooks),
  ]);
}

export const sessionRepair = defineCommand({
  flags: {
    "no-mux": { type: "boolean", summary: "Leave the saved space alone, and don't ask the multiplexer" },
    ...MUX_FLAGS,
    plan: CHANGE_FLAGS.plan,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "home/topic", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, style } = input;
    if (flags["no-mux"] && flags.mux !== undefined) throw exclusive("--no-mux", "'--mux'");
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({
      stateDir,
      env,
      explicit: args["home/topic"],
      connect: () => (flags["no-mux"] ? undefined : configuredMux(input)),
    });
    const context = { stateDir, git: createGit(env), connect: flags["no-mux"] ? null : () => chooseMux(input, openGlobalConfig(input)) };
    const { id, home, topic } = record;
    const state_path = sessionPath(stateDir, record);
    const label = `session '${style.accent(id)}'`;

    if (flags.plan) {
      const { fixes, manual_issues, blockers } = await planRepair(context, record);
      return {
        data: { plan: true, session: { id, home, topic }, state_path, fixes, manual_issues, ...describeBlockers(blockers) },
        human: formatBlock(style, `${style.section("Plan:")} repair ${label}`, [
          ["fixes", fixes.map((fix) => formatFix(style, fix))],
          ...issueFields(style, manual_issues),
          ...planFields(style, [], blockers),
        ]),
      };
    }
    const { record: saved, ...result } = await applyRepair(context, { id, home, topic });
    const { changed, applied, manual_issues } = result;
    const title = changed ? `Repaired ${label}` : manual_issues.length === 0 ? `Nothing to repair in ${label}` : `bench can't repair ${label} by itself`;
    const outcome = formatOutcome(style, changed || manual_issues.length === 0, title);
    const fields: Field[] = [...(changed ? ([["fixed", applied.map((fix) => formatFix(style, fix))]] satisfies Field[]) : []), ...issueFields(style, manual_issues)];
    return {
      data: { ...result, session: toPublicSession(saved), state_path },
      human: fields.length === 0 ? outcome : formatBlock(style, outcome, fields),
    };
  },
});

function formatFix(style: Style, fix: RepairFix): string {
  const change = {
    clear_space: "forget the space",
    update_space_name: "save the new name",
    remove_member: "forget the repo",
    update_member_branch: "save the new branch",
  }[fix.kind];
  return `${fix.message} ${style.dim(`(${change})`)}`;
}

function issueFields(style: Style, issues: readonly ManualIssue[]): Field[] {
  if (issues.length === 0) return [];
  return [["for you to fix", issues.flatMap(({ message, hint }) => [style.warn(message), `  ${style.dim(hint)}`])]];
}

type TeardownInput = Surroundings & { flags: FlagValues<typeof MUX_FLAGS & typeof CONFIG_FLAGS> & { "no-mux": boolean } };

/** The config and the multiplexer are only read when the session has something that needs them. */
function teardownContext(input: TeardownInput, stateDir: string): DropContext {
  return {
    stateDir,
    env: input.env,
    open: async () => {
      const workspace = await openWorkspace(input);
      return { workspace, homes: workspace.homes };
    },
    connect: input.flags["no-mux"] ? null : () => chooseMux(input, openGlobalConfig(input)),
  };
}

export const sessionFinish = defineCommand({
  flags: {
    rebase: { type: "boolean", summary: "Rebase each branch first when its target has new commits" },
    "ff-only": { type: "boolean", summary: "Refuse instead when a target has new commits (default, unless merge_strategy says otherwise)" },
    "keep-branches": { type: "boolean", summary: "Keep the merged branches" },
    "keep-worktrees": { type: "boolean", summary: "Keep the worktrees and branches after the merge" },
    "skip-hooks": CHANGE_FLAGS["skip-hooks"],
    "no-mux": { type: "boolean", summary: "Leave the session's space alone, and don't ask the multiplexer" },
    ...MUX_FLAGS,
    plan: CHANGE_FLAGS.plan,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "home/topic", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, style } = input;
    if (flags.rebase && flags["ff-only"]) throw exclusive("--rebase", "'--ff-only'");
    if (flags["keep-branches"] && flags["keep-worktrees"]) throw exclusive("--keep-branches", "'--keep-worktrees'");
    if (flags["no-mux"] && flags.mux !== undefined) throw exclusive("--no-mux", "'--mux'");
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({
      stateDir,
      env,
      explicit: args["home/topic"],
      connect: () => (flags["no-mux"] ? undefined : configuredMux(input)),
    });
    const request: FinishRequest = {
      strategy: flags.rebase ? "rebase" : flags["ff-only"] ? "ff-only" : undefined,
      keep_branches: flags["keep-branches"],
      keep_worktrees: flags["keep-worktrees"],
      skip_hooks: flags["skip-hooks"],
    };
    const context = teardownContext(input, stateDir);
    const { id, home, topic } = record;
    const { keep_branches, keep_worktrees, skip_hooks } = request;
    const shared = { session: { id, home, topic }, state_path: sessionPath(stateDir, record), keep_branches, keep_worktrees };

    if (flags.plan) {
      const plan = await planFinish(context, record, request);
      const { members, space, blockers, warnings } = plan;
      return {
        data: { plan: true, ...shared, members: members.map(describeMemberFinish), space, skip_hooks, ...describeBlockers(blockers) },
        human: formatFinishPlan(style, shared, plan),
        warnings: withoutRepeats(warnings),
      };
    }
    const result = await applyFinish(context, { id, home, topic }, request);
    const { finished, members, space, warnings, error } = result;
    return {
      data: {
        ...shared,
        finished,
        members: members.map(({ member, merge, removal }) => ({ ...describeMember(member), merge: merge && describeMerge(merge), removal })),
        space,
      },
      human: formatFinished(style, id, result),
      warnings: withoutRepeats(warnings),
      error,
    };
  },
});

function describeMemberFinish({ member, ready }: MemberFinish) {
  if (ready === null) return { ...describeMember(member), merge: null, removal: null };
  const { merge, removal } = ready;
  return {
    ...describeMember(member),
    merge: { ...describeMergePlan(merge.plan), hooks: merge.hooks.flatMap(({ hooks }) => hooks) },
    removal: removal && { ...describeRemoval(removal.plan), hooks: removal.hooks.hooks },
  };
}

function formatFinishPlan(style: Style, { session, state_path }: { session: { id: string }; state_path: string }, { members, space, blockers }: FinishPlan): string {
  return [
    `${style.section("Plan:")} finish session '${style.accent(session.id)}'`,
    ...members.map(({ member, ready }) => {
      const label = formatDropMember(style, member);
      const path: Field = ["path", member.worktree_path];
      if (ready === null) return formatBlock(style, `${label}: ${style.warn("can't finish it")}`, [path], "  ");
      const { plan, hooks } = ready.merge;
      const { source, target, strategy, needs_rebase } = plan;
      const { removal } = ready;
      const commands = [...describeMergePlan(plan).commands, ...(removal === null ? [] : describeRemoval(removal.plan).commands)];
      const branch = removal?.plan.branch.action === "delete" ? style.warn("(delete once it is merged)") : style.dim("(keep)");
      return formatBlock(
        style,
        `${label}: merge '${style.accent(source.branch)}' into '${style.accent(target.branch)}'`,
        [
          path,
          ["strategy", strategy],
          commitField(style, plan),
          ["rebase", needs_rebase ? style.warn(`needed, '${target.branch}' has new commits`) : style.dim("not needed")],
          ["worktree", removal === null ? "keep" : style.warn("remove")],
          ["branch", `${style.accent(source.branch)} ${branch}`],
          ["commands", commands.map((argv) => formatArgv(style, argv))],
          ...hookFields(style, [...hooks, ...(removal === null ? [] : [removal.hooks])]),
        ],
        "  ",
      );
    }),
    formatFields(style, [["session", `delete ${state_path}`], ["space", formatSpaceClose(style, space)], ...planFields(style, [], blockers)], "  "),
  ].join("\n");
}

function formatFinished(style: Style, id: string, { finished, members, space }: FinishResult): string {
  return [
    formatOutcome(style, finished, `${finished ? "Finished" : "Kept"} session '${style.accent(id)}'`),
    ...members.map((result) => formatFinishedMember(style, result)),
    formatFields(style, [["space", formatClosedSpace(style, space, finished)]], "  "),
  ].join("\n");
}

function formatFinishedMember(style: Style, { member, merge, removal }: FinishedMember): string {
  const done = merge === null ? style.warn("not merged") : merge.merged ? "merged" : merge.plan.already_up_to_date ? "nothing to merge" : style.warn("not merged");
  const removed = removal?.removed === true;
  const name = `${style.accent(member.branch)} ${style.dim(removal?.branch.deleted ? "(deleted)" : "(kept)")}`;
  return formatBlock(
    style,
    `${formatDropMember(style, member)}: ${done}`,
    [
      ...(merge === null ? [] : mergeFields(style, merge)),
      ["worktree", `${member.worktree_path} ${style.dim(removed ? "(removed)" : "(kept)")}`],
      ["branch", name],
      ...(removal === null ? [] : resultField(style, "pre_remove", removal.hooks)),
    ],
    "  ",
  );
}

export const sessionDrop = defineCommand({
  flags: {
    "keep-worktrees": { type: "boolean", summary: "Only forget the session, and keep its worktrees and branches" },
    force: { type: "boolean", summary: "Remove worktrees even with changes that aren't committed, and lose them" },
    "delete-branches": { type: "boolean", summary: "Also delete the branch of each worktree, if it is merged" },
    "force-branches": { type: "boolean", summary: "With --delete-branches: delete the branches even if they aren't merged" },
    "skip-hooks": CHANGE_FLAGS["skip-hooks"],
    "no-mux": { type: "boolean", summary: "Leave the session's space alone, and don't ask the multiplexer" },
    ...MUX_FLAGS,
    plan: CHANGE_FLAGS.plan,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "home/topic", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, style } = input;
    if (flags["keep-worktrees"]) {
      for (const name of ["force", "delete-branches", "force-branches", "skip-hooks"] as const) {
        if (flags[name]) throw exclusive("--keep-worktrees", `'--${name}'`);
      }
    }
    if (flags["force-branches"] && !flags["delete-branches"]) {
      throw new BenchError("USAGE_ERROR", "'--force-branches' only works together with '--delete-branches'.");
    }
    if (flags["no-mux"] && flags.mux !== undefined) throw exclusive("--no-mux", "'--mux'");
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({
      stateDir,
      env,
      explicit: args["home/topic"],
      connect: () => (flags["no-mux"] ? undefined : configuredMux(input)),
    });
    const request: DropRequest = {
      keep_worktrees: flags["keep-worktrees"],
      force: flags.force,
      delete_branch: flags["delete-branches"],
      force_branch: flags["force-branches"],
      skip_hooks: flags["skip-hooks"],
    };
    const context = teardownContext(input, stateDir);
    const { id, home, topic } = record;
    const shared = { session: { id, home, topic }, state_path: sessionPath(stateDir, record), keep_worktrees: request.keep_worktrees };

    if (flags.plan) {
      const plan = await planDrop(context, record, request);
      const { members, space, blockers, warnings } = plan;
      return {
        data: { plan: true, ...shared, members: members.map(describeMemberDrop), space, skip_hooks: request.skip_hooks, ...describeBlockers(blockers) },
        human: formatDropPlan(style, shared, plan),
        warnings: withoutRepeats(warnings),
      };
    }
    const result = await applyDrop(context, { id, home, topic }, request);
    const { dropped, members, space, warnings, error } = result;
    return {
      data: { ...shared, dropped, members: members.map(({ member, ...outcome }) => ({ ...describeMember(member), ...outcome })), space },
      human: formatDropped(style, id, result),
      warnings: withoutRepeats(warnings),
      error,
    };
  },
});

function describeMember({ id, self, created, repo_path, worktree_path }: SessionMember) {
  return { id, self, adopted: !created, repo_path, worktree_path };
}

function describeMemberDrop(drop: MemberDrop) {
  const { member, action } = drop;
  if (drop.action !== "remove") return { ...describeMember(member), action, worktree: null, branch: null, commands: [], hooks: [] };
  const { plan, hooks } = drop.prepared;
  return { ...describeMember(member), action, ...describeRemoval(plan), hooks: hooks.hooks };
}

function formatDropMember(style: Style, { id, self, created }: SessionMember): string {
  const notes = [...(self ? ["(self)"] : []), ...(created ? [] : ["(adopted)"])];
  return [style.accent(id), ...notes.map((note) => style.dim(note))].join(" ");
}

function formatDropPlan(style: Style, { session, state_path }: { session: { id: string }; state_path: string }, { members, space, blockers }: DropPlan): string {
  return [
    `${style.section("Plan:")} drop session '${style.accent(session.id)}'`,
    ...members.map((drop) => {
      const label = formatDropMember(style, drop.member);
      const { worktree_path: path, branch } = drop.member;
      if (drop.action !== "remove") {
        const what = { keep: "keep the worktree", already_gone: style.dim("the worktree is gone already"), unknown: style.warn("can't remove the worktree") }[drop.action];
        return formatBlock(style, `${label}: ${what}`, [["path", path], ["branch", `${style.accent(branch)} ${style.dim("(keep)")}`]], "  ");
      }
      const { plan, hooks } = drop.prepared;
      return formatBlock(
        style,
        `${label}: ${style.warn("remove the worktree")}`,
        [
          ["path", path],
          ["status", formatStatus(style, plan.worktree)],
          ["branch", formatBranchPlan(style, plan)],
          ["commands", describeRemoval(plan).commands.map((argv) => formatArgv(style, argv))],
          ...hookFields(style, [hooks]),
        ],
        "  ",
      );
    }),
    formatFields(style, [["session", `delete ${state_path}`], ["space", formatSpaceClose(style, space)], ...planFields(style, [], blockers)], "  "),
  ].join("\n");
}

function formatSpaceClose(style: Style, space: SpaceClose | null): string {
  if (space === null) return style.dim("none");
  const what = {
    close: style.warn("close, and end its terminals"),
    already_closed: style.dim("closed already"),
    skipped: style.dim("left alone, --no-mux"),
    unknown: style.warn("can't close it"),
  }[space.action];
  return `${space.name} ${formatNotes(style, [style.dim(space.mux), what])}`;
}

/** `gone` says whether the session is deleted, which comes before its space closes. */
function formatClosedSpace(style: Style, space: ClosedSpace | null, gone: boolean): string {
  if (space === null || space.action !== "close") return formatSpaceClose(style, space);
  const now = space.closed ? "closed" : gone ? style.warn("not closed") : "kept";
  return `${space.name} ${formatNotes(style, [style.dim(space.mux), now])}`;
}

function formatDropped(style: Style, id: string, { dropped, members, space }: DropResult): string {
  const label = `session '${style.accent(id)}'`;
  const outcome = formatOutcome(style, dropped, `${dropped ? "Dropped" : "Kept"} ${label}`);
  return [
    outcome,
    ...members.map(({ member, action, removed, branch, hooks }) => {
      const what = removed ? "removed" : action === "already_gone" ? "gone already" : "kept";
      const name = branch.name === null ? style.dim("none (detached)") : `${style.accent(branch.name)} ${style.dim(`(${branch.deleted ? "deleted" : "kept"})`)}`;
      return formatBlock(style, `${formatDropMember(style, member)}: ${what}`, [["path", member.worktree_path], ["branch", name], ...resultField(style, "pre_remove", hooks)], "  ");
    }),
    formatFields(style, [["space", formatClosedSpace(style, space, dropped)]], "  "),
  ].join("\n");
}

/** `other` is a quoted flag, or something else in words. */
function exclusive(flag: string, other: string): BenchError {
  return new BenchError("USAGE_ERROR", `You can't use '${flag}' together with ${other}.`, { hint: "Keep one of them." });
}
