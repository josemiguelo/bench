import { BUILTIN_AGENTS, resolveAgent } from "../../agents/registry.ts";
import { BenchError } from "../../core/errors.ts";
import { resolveStateDir } from "../../core/lock.ts";
import { readSessionId } from "../../sessions/resolve.ts";
import { recordRun } from "../../sessions/runs.ts";
import { sessionPath } from "../../sessions/store.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, type CommandResult, defineCommand } from "../command.ts";
import { formatBlock, formatOutcome } from "../format.ts";
import { CONFIG_FLAGS, openGlobalConfig } from "./shared.ts";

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
