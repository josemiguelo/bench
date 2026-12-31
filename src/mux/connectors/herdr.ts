import { resolve } from "node:path";
import type { Env } from "../../core/env.ts";
import { BenchError } from "../../core/errors.ts";
import type { CreatedTab, InspectedTab, MuxConnector, MuxContext, MuxSpace } from "../types.ts";

// The only file that knows Herdr: its programs, the arguments, and the answers. Herdr calls a cwd `folder`.

const TIMEOUT_MS = 30_000;

/** Lists become JSON, booleans become text. Undefined arguments are left out. */
type HerdrArgs = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

/** Connects bench to the running Herdr window, through its program `herdr-app`. What runs in a terminal comes from `hc`. */
export function createHerdrConnector({ env, cwd }: MuxContext, timeoutMs = TIMEOUT_MS): MuxConnector {
  const app = { path: findProgram(env.BENCH_HERDR_APP, "herdr-app", cwd), hint: "Install Herdr and check your PATH, or set BENCH_HERDR_APP to the path of herdr-app." };
  const run = (args: readonly string[]) => runProgram(app, args, env, timeoutMs);
  const core: Program = { path: findProgram(env.HERDR_CORE_BIN, "hc", cwd), hint: "Install herdr-core and check your PATH, or set HERDR_CORE_BIN to the path of hc." };
  const doCommand = async (name: string, args: HerdrArgs): Promise<Answer> => {
    const flags = Object.entries(args).flatMap(([key, value]) =>
      value === undefined ? [] : [`--${key}`, typeof value === "string" ? value : JSON.stringify(value)],
    );
    return parseAnswer(await run(["do", name, ...flags]), `run '${name}'`);
  };

  const readSpaces = async (): Promise<unknown[]> => {
    const answer = parseAnswer(await run(["ls"]), "list its spaces");
    if (!Array.isArray(answer.spaces)) throw unreadable("list its spaces");
    return answer.spaces;
  };
  const listSpaces = async (): Promise<MuxSpace[]> => (await readSpaces()).map(parseSpace);
  const inspectTerminal = async (id: string): Promise<Pick<InspectedTab, "cwd" | "foregroundArgv" | "problem">> => {
    // A missing program or no answer throws. Herdr not knowing one terminal doesn't.
    const result = await runProgram(core, ["get", id, "--json"], env, timeoutMs);
    try {
      return { ...parseTerminalInfo(parseAnswer(result, `describe terminal ${id}`)), problem: null };
    } catch (error) {
      if (!(error instanceof BenchError)) throw error;
      return { cwd: null, foregroundArgv: null, problem: error.message };
    }
  };

  return {
    name: "herdr",
    listSpaces,
    async findCurrentSpace({ HC_TERMINAL_ID: terminalId }) {
      if (!terminalId) return null;
      for (const { id: spaceId, tabs } of await listSpaces()) {
        const tab = tabs.find(({ terminals }) => terminals?.includes(terminalId));
        if (tab !== undefined) return { spaceId, tabId: tab.id, terminalId };
      }
      return null;
    },
    async inspectSpace(id) {
      const raw = (await readSpaces()).find((space) => isObject(space) && space.id === id);
      if (!isObject(raw)) throw new BenchError("MUX_NOT_FOUND", `herdr has no space '${id}'.`);
      const active = (raw.tabs as unknown[]).map((tab) => isObject(tab) && tab.active === true);
      return Promise.all(
        parseSpace(raw).tabs.map(async ({ id, name, terminals = [] }, index) => {
          const [terminalId = null] = terminals;
          const info = terminalId === null ? { cwd: null, foregroundArgv: null, problem: "It has no terminal." } : await inspectTerminal(terminalId);
          return { id, name, active: active[index]!, terminals: terminals.length, terminalId, ...info };
        }),
      );
    },
    async createSpace({ name, cwd, tab }) {
      const answer = await doCommand("space.new", { name, folder: cwd, tab: tab.name, argv: tab.argv ?? undefined, focus: false });
      return { id: readId(answer, "space", "space.new"), tab: readTab(answer, "space.new") };
    },
    async createTab({ space, name, cwd, argv }) {
      return readTab(await doCommand("tab.new", { space, name, folder: cwd, argv: argv ?? undefined, focus: false }), "tab.new");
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

interface Program {
  path: string;
  /** What to do when bench can't run it. */
  hint: string;
}

/** Like a shell, takes a value with a slash as a path and looks up anything else on the PATH. */
function findProgram(configured: string | undefined, name: string, cwd: string): string {
  const program = configured || name;
  return program.includes("/") ? resolve(cwd, program) : program;
}

async function runProgram({ path: program, hint }: Program, args: readonly string[], env: Env, timeoutMs: number): Promise<ProgramResult> {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(program, args, env);
  } catch (cause) {
    throw new BenchError("MUX_ERROR", `bench can't run ${program}.`, {
      hint,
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
    ...(typeof folder === "string" && { cwd: folder }),
    ...(typeof machine === "string" && { machine }),
    ...(typeof active === "boolean" && { active }),
    tabs: tabs.map((tab: unknown) => {
      if (!isObject(tab) || typeof tab.id !== "string") throw unreadable("list its spaces");
      return {
        id: tab.id,
        name: typeof tab.name === "string" ? tab.name : null,
        ...(Array.isArray(tab.terminals) && { terminals: tab.terminals.flatMap(parseTerminal) }),
      };
    }),
  };
}

/** A pane can be without a terminal for a moment, so that isn't an error. */
function parseTerminal(value: unknown): string[] {
  return isObject(value) && typeof value.terminal === "string" ? [value.terminal] : [];
}

function parseTerminalInfo({ cwd, foreground }: Answer): { cwd: string | null; foregroundArgv: string[] | null } {
  const program = isObject(foreground) ? foreground : {};
  const { argv } = program;
  const isArgv = Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string");
  return {
    cwd: [program.cwd, cwd].find((path) => typeof path === "string" && path !== "") as string | undefined ?? null,
    foregroundArgv: isArgv ? argv : null,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
