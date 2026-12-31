import { BUILTIN_AGENTS, resolveAgent } from "../../agents/registry.ts";
import { BenchError } from "../../core/errors.ts";
import { resolveStateDir } from "../../core/lock.ts";
import { isSafeId, SAFE_ID_RULE } from "../../core/names.ts";
import { readSessionId, resolveSession } from "../../sessions/resolve.ts";
import { recordRun } from "../../sessions/runs.ts";
import { sessionPath } from "../../sessions/store.ts";
import { checkSessionHome, findHome } from "../../sessions/lifecycle.ts";
import { buildSessionPolicy, compilePolicy } from "../../sessions/permissions.ts";
import { planSwap, runSwap, type SwapPlan, type SwapRequest } from "../../sessions/swap.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatNotes, formatOutcome, plural } from "../format.ts";
import type { Style } from "../style.ts";
import { configuredMux, MUX_FLAGS, permissionFields } from "./session-shared.ts";
import { CONFIG_FLAGS, homeWarnings, openGlobalConfig, openWorkspace } from "./shared.ts";
import { withoutRepeats } from "./wt.ts";
import { describeBlockers, planFields } from "./wt-shared.ts";

export const agentSwap = defineCommand({
  flags: {
    in: { type: "value", valueName: "home/topic", summary: "Session to switch (default: BENCH_SESSION_ID, then the one of this terminal)" },
    fresh: { type: "boolean", summary: "Start a new conversation, even if the session has one for this agent" },
    "no-handoff": { type: "boolean", summary: "Don't tell the agent to read the session's handoff" },
    plan: { type: "boolean", summary: "Show what would run, and change nothing" },
    ...MUX_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "agent", required: true }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, cwd, json, style, warn } = input;
    if (json && !flags.plan) throw new BenchError("USAGE_ERROR", "'bench agent swap' is interactive; pass '--plan' to inspect it as JSON.");
    if (!isSafeId(args.agent)) throw new BenchError("USAGE_ERROR", `'${args.agent}' ${SAFE_ID_RULE}.`);
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({ stateDir, env, explicit: flags.in, connect: () => configuredMux(input) });
    const workspace = await openWorkspace(input);
    const context = { workspace, homes: workspace.homes, stateDir };
    const request: SwapRequest = { agent: args.agent, fresh: flags.fresh, no_handoff: flags["no-handoff"] };
    // Problems of this home are errors, so only the other homes are left to warn about.
    const others = homeWarnings(workspace.homes.filter(({ id }) => id !== record.home));
    if (flags.plan) {
      const plan = await planSwap(context, record, request);
      return { ...describeSwap(style, stateDir, request, plan), warnings: withoutRepeats([...others, ...plan.warnings]) };
    }
    for (const warning of others) warn(warning);
    return { data: null, human: "", exitCode: await runSwap(context, record, request, { env, warn }) };
  },
});

function describeSwap(style: Style, stateDir: string, request: SwapRequest, plan: SwapPlan): CommandResult {
  const { record, cwd, agent, handoff, prompt, command, permissions, blockers } = plan;
  const { id, home, topic } = record;
  const { active } = record.agent;
  const { mode = null, conversation_id = null } = agent ?? {};
  const state_path = sessionPath(stateDir, record);
  return {
    data: {
      plan: true,
      session: { id, home, topic },
      state_path,
      cwd,
      active,
      agent: request.agent,
      mode,
      conversation_id,
      handoff,
      prompt,
      policy_file: permissions?.file?.path ?? null,
      permission_args: permissions?.args ?? null,
      env: command?.env ?? null,
      argv: command?.argv ?? null,
      ...describeBlockers(blockers),
    },
    human: formatBlock(style, `${style.section("Plan:")} switch session '${style.accent(id)}' to '${style.accent(request.agent)}'`, [
      ["now", active === null ? style.dim("no agent") : style.accent(active)],
      ["conversation", mode === null ? style.warn("unknown") : mode === "fresh" ? "new" : `resumes ${conversation_id}`],
      ["handoff", formatHandoff(style, request, plan)],
      ...permissionFields(style, permissions),
      ["cwd", cwd],
      ["state file", state_path],
      ...(command === null
        ? []
        : ([
            ["env", Object.entries(command.env).map(([name, value]) => `${name}=${value}`)],
            ["command", formatArgv(style, command.argv)],
          ] satisfies Field[])),
      ...planFields(style, [], blockers),
    ]),
  };
}

function formatHandoff(style: Style, { no_handoff }: SwapRequest, { handoff, uses_handoff, prompt }: SwapPlan): string {
  if (handoff === null) return style.warn("unknown");
  if (!handoff.nonempty) return style.dim(handoff.exists ? "empty" : "none");
  const use = no_handoff ? "skipped, --no-handoff" : uses_handoff && prompt === null ? style.warn("not passed on, the agent takes no prompt") : "the agent reads it first";
  return `${handoff.path} ${formatNotes(style, [plural(handoff.bytes, "byte"), use])}`;
}

export const agentPermissions = defineCommand({
  flags: {
    in: { type: "value", valueName: "home/topic", summary: "Session to look at (default: BENCH_SESSION_ID, then the one of this terminal)" },
    agent: { type: "value", valueName: "name", summary: "Agent to show the rules of (default: the one of the session)" },
    ...MUX_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, env, cwd, style } = input;
    if (flags.agent !== undefined && !isSafeId(flags.agent)) throw new BenchError("USAGE_ERROR", `'${flags.agent}' ${SAFE_ID_RULE}.`);
    const stateDir = resolveStateDir(env, cwd);
    const { record } = await resolveSession({ stateDir, env, explicit: flags.in, connect: () => configuredMux(input) });
    const workspace = await openWorkspace(input);
    const context = { workspace, homes: workspace.homes, stateDir };
    const target = await findHome(context, record);
    const [blocker] = checkSessionHome(record, target);
    if (blocker !== undefined) throw blocker;

    const name = flags.agent ?? record.agent.active ?? target.repo.home?.default_agent ?? workspace.config.default_agent ?? null;
    const agent = name === null ? null : resolveAgent(name, workspace.config);
    const { warnings, ...policy } = await buildSessionPolicy(context, record, target);
    const compiled = agent && compilePolicy(context, record, agent, policy);
    const { id, home, topic } = record;
    const others = homeWarnings(workspace.homes.filter((candidate) => candidate.id !== home));
    return {
      data: {
        session: { id, home, topic },
        ...policy,
        agent: name,
        compiled: compiled && { supports_permissions: agent!.connector.supports_permissions, policy_file: compiled.file?.path ?? null, args: compiled.args },
      },
      human: formatBlock(style, `Permissions of session ${style.header(id)}`, [
        ["sources", policy.sources],
        ["deny_write", policy.deny_write],
        ["write", policy.write],
        ["read", policy.read],
        ["allow_commands", policy.allow_commands.length === 0 ? style.dim("none") : policy.allow_commands],
        ["ask_commands", policy.ask_commands.length === 0 ? style.dim("none") : policy.ask_commands],
        ["agent", name === null ? style.dim("none") : style.accent(name)],
        ...(compiled === null
          ? []
          : ([
              ["takes rules", agent!.connector.supports_permissions ? "yes" : style.warn("no")],
              ["policy file", compiled.file?.path ?? style.dim("none")],
              ["arguments", compiled.args.length === 0 ? style.dim("none") : formatArgv(style, compiled.args)],
            ] satisfies Field[])),
      ]),
      warnings: withoutRepeats([...others, ...warnings, ...(compiled?.warnings ?? [])]),
    };
  },
});

/** For the hooks of an agent. bench sets the variables when it launches one in a home session. */
export const agentRecordRun = defineCommand({
  flags: {
    session: { type: "value", valueName: "home/topic", summary: "Session the agent runs for (default: BENCH_SESSION_ID)" },
    agent: { type: "value", valueName: "name", summary: "Agent that runs (default: BENCH_AGENT)" },
    "run-id": { type: "value", valueName: "uuid", summary: "Run bench started (default: BENCH_RUN_ID)" },
    "conversation-id": { type: "value", valueName: "id", summary: "Conversation of the agent (default: from the hook's JSON on stdin)" },
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, env, cwd, style } = input;
    const session = readSessionId(required("session", flags.session, "BENCH_SESSION_ID", env.BENCH_SESSION_ID));
    const agent = required("agent", flags.agent, "BENCH_AGENT", env.BENCH_AGENT);
    const run_id = required("run-id", flags["run-id"], "BENCH_RUN_ID", env.BENCH_RUN_ID);
    const conversation_id = flags["conversation-id"] ?? (await readConversation(input, agent));
    const stateDir = resolveStateDir(env, cwd);
    const { run, already_confirmed } = await recordRun(stateDir, session, { agent, run_id, conversation_id });
    const verb = already_confirmed ? "Already recorded" : "Recorded";
    return {
      data: { session, agent, ...run, already_confirmed, state_path: sessionPath(stateDir, session) },
      human: formatBlock(style, formatOutcome(style, true, `${verb} the conversation of '${style.accent(agent)}' in session '${style.accent(session.id)}'`), [
        ["conversation", conversation_id],
        ["run", run_id],
      ]),
    };
  },
});

function required(flag: string, value: string | undefined, variable: string, fallback: string | undefined): string {
  // An empty variable counts as unset.
  const found = value ?? (fallback || undefined);
  if (found !== undefined) return found;
  throw new BenchError("USAGE_ERROR", `bench needs '--${flag}' or ${variable}.`, { hint: "bench sets the variables for an agent that it launches in a home session." });
}

async function readConversation(input: Pick<CommandInput, "env" | "cwd" | "readStdin"> & { flags: FlagValues<typeof CONFIG_FLAGS> }, agent: string): Promise<string> {
  // A built-in agent needs nothing from the config, so a mistake in it doesn't cost you the conversation.
  const { connector } = resolveAgent(agent, BUILTIN_AGENTS.includes(agent) ? { agents: [] } : openGlobalConfig(input));
  const hint = "Pass '--conversation-id <id>'.";
  if (connector.parseHookPayload === undefined) throw new BenchError("USAGE_ERROR", `bench can't read the hooks of '${agent}'.`, { hint });
  const text = await input.readStdin();
  if (text.trim() === "") throw new BenchError("USAGE_ERROR", "bench needs a conversation, and got nothing on stdin.", { hint: `Pipe in the JSON the agent gives its hook. Or: ${hint}` });
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (cause) {
    throw new BenchError("USAGE_ERROR", "What bench got on stdin isn't valid JSON.", { hint, cause });
  }
  const id = connector.parseHookPayload(payload);
  if (id !== null) return id;
  throw new BenchError("STATE_ERROR", `The hook of '${agent}' names no conversation to go back to.`, { hint: "It may come from a subagent. bench only records the main conversation." });
}
