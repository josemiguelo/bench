import { resolve } from "node:path";
import type { Env } from "../../core/env.ts";
import { BenchError } from "../../core/errors.ts";
import type { CreatedTab, MuxConnector, MuxContext, MuxSpace } from "../types.ts";

// The only file that knows Herdr: its programs, their arguments, and their answers.

/** Marks a terminal as a worktree of its space. Herdr layouts look for it. */
export const WORKTREE_LABEL = "herdr-open.worktree";

const TIMEOUT_MS = 30_000;

/** Lists become JSON, booleans become text. Undefined arguments are left out. */
type HerdrArgs = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

/** Connects bench to the running Herdr window, through its programs `herdr-app` and `hc`. */
export function createHerdrConnector({ env, cwd }: MuxContext, timeoutMs = TIMEOUT_MS): MuxConnector {
  const app = findProgram(env.BENCH_HERDR_APP, "herdr-app", cwd);
  const hc = findProgram(env.BENCH_HC, "hc", cwd);
  const run = (program: string, args: readonly string[]) => runProgram(program, args, env, timeoutMs);
  const doCommand = async (name: string, args: HerdrArgs): Promise<Answer> => {
    const flags = Object.entries(args).flatMap(([key, value]) =>
      value === undefined ? [] : [`--${key}`, typeof value === "string" ? value : JSON.stringify(value)],
    );
    return parseAnswer(await run(app, ["do", name, ...flags]), `run '${name}'`);
  };

  return {
    name: "herdr",
    async listSpaces() {
      const answer = parseAnswer(await run(app, ["ls"]), "list its spaces");
      if (!Array.isArray(answer.spaces)) throw unreadable("list its spaces");
      return answer.spaces.map(parseSpace);
    },
    async createSpace({ name, folder, tab }) {
      const answer = await doCommand("space.new", { name, folder, tab: tab.name, argv: tab.argv ?? undefined, focus: false });
      return { id: readId(answer, "space", "space.new"), tab: readTab(answer, "space.new") };
    },
    async createTab({ space, name, folder, argv }) {
      return readTab(await doCommand("tab.new", { space, name, folder, argv: argv ?? undefined, focus: false }), "tab.new");
    },
    async selectSpace(id) {
      await doCommand("space.select", { id });
    },
    async selectTab(_space, id) {
      await doCommand("tab.select", { id });
    },
    async closeSpace(id) {
      await doCommand("space.close", { id, confirmed: true });
    },
    async closeTab(id) {
      await doCommand("tab.close", { id, confirmed: true });
    },
    async markWorktreeTab({ terminal }, folder) {
      if (terminal === null) throw new BenchError("MUX_ERROR", "Herdr didn't say which terminal to label.");
      const result = await run(hc, ["label", terminal, `${WORKTREE_LABEL}=${folder}`]);
      if (result.exitCode !== 0) throw failed(`label the terminal ${terminal}`, describeFailure(result));
    },
  };
}

type Answer = Record<string, unknown>;

function readTab(answer: Answer, command: string): CreatedTab {
  return { id: readId(answer, "tab", command), terminal: typeof answer.terminal === "string" ? answer.terminal : null };
}

function readId(answer: Answer, key: string, command: string): string {
  const id = answer[key];
  if (typeof id === "string" && id !== "") return id;
  throw new BenchError("MUX_ERROR", `Herdr ran '${command}', but its answer has no '${key}'.`, {
    hint: "Check the Herdr window for what it made.",
  });
}

interface ProgramResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Like a shell, takes a value with a slash as a path and looks up anything else on the PATH. */
function findProgram(configured: string | undefined, name: string, cwd: string): string {
  const program = configured || name;
  return program.includes("/") ? resolve(cwd, program) : program;
}

async function runProgram(program: string, args: readonly string[], env: Env, timeoutMs: number): Promise<ProgramResult> {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(program, args, env);
  } catch (cause) {
    throw new BenchError("MUX_ERROR", `bench can't run ${program}.`, {
      hint: "Install Herdr and check your PATH, or set BENCH_HERDR_APP and BENCH_HC to its programs.",
      cause,
    });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (timedOut) {
      throw new BenchError("MUX_ERROR", `Herdr didn't answer within ${timeoutMs / 1000} seconds.`, {
        hint: "Check the Herdr window. It may still finish what bench asked for.",
      });
    }
    return { exitCode: child.exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function spawn(program: string, args: readonly string[], env: Env) {
  // From the root, so it also works after bench removes the directory it was started in.
  return Bun.spawn([program, ...args], { cwd: "/", env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

function parseAnswer(result: ProgramResult, action: string): Answer {
  const answer = parseObject(result.stdout);
  if (result.exitCode !== 0 || answer?.error) throw failed(action, describeFailure(result));
  if (answer === undefined) throw unreadable(action);
  return answer;
}

/** The JSON object in the output, or an empty one for no output. Undefined for anything else. */
function parseObject(text: string): Record<string, unknown> | undefined {
  if (text.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : value === null ? {} : undefined;
  } catch {
    return undefined;
  }
}

function describeFailure({ exitCode, stdout, stderr }: ProgramResult): string {
  for (const text of [stdout, stderr]) {
    const error = parseObject(text)?.error;
    if (typeof error === "string") return error;
    if (isObject(error) && typeof error.message === "string") return error.message;
  }
  return stderr.trim().split("\n")[0] || `it exited with code ${exitCode}`;
}

function failed(action: string, reason: string): BenchError {
  return new BenchError("MUX_ERROR", `Herdr couldn't ${action}: ${reason.replace(/\.$/, "")}.`, {
    hint: "Check that the Herdr window is open.",
  });
}

function unreadable(action: string): BenchError {
  return new BenchError("MUX_ERROR", `bench asked Herdr to ${action}, but can't read its answer.`, {
    hint: "Check that Herdr and bench are up to date.",
  });
}

function parseSpace(value: unknown): MuxSpace {
  if (!isObject(value) || typeof value.id !== "string" || !Array.isArray(value.tabs)) throw unreadable("list its spaces");
  const { id, name, folder, machine, active, tabs } = value;
  return {
    id,
    name: typeof name === "string" ? name : null,
    ...(typeof folder === "string" && { folder }),
    ...(typeof machine === "string" && { machine }),
    ...(typeof active === "boolean" && { active }),
    tabs: tabs.map((tab: unknown) => {
      if (!isObject(tab) || typeof tab.id !== "string") throw unreadable("list its spaces");
      return { id: tab.id, name: typeof tab.name === "string" ? tab.name : null };
    }),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
