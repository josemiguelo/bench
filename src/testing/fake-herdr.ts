import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeSpace {
  id: string;
  name: string | null;
  folder?: string | null;
  machine?: string | null;
  tabs: { id: string; name: string | null; terminals?: { terminal: string | null }[] }[];
}

/** Keeps its spaces in state.json, logs each call to calls.jsonl, and fails the calls named in fail.json. */
const PROGRAM = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const dir = dirname(process.argv[1]);
const read = (file, otherwise) => existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), "utf8")) : otherwise;
const argv = process.argv.slice(2);
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(["herdr-app", ...argv]) + "\\n");
const command = argv[0] === "do" ? argv[1] : argv[0];
const failure = read("fail.json", {})[command];
if (failure !== undefined) {
  if (failure.sleep) Bun.sleepSync(failure.sleep);
  if (failure.killCaller) process.kill(process.ppid, "SIGKILL");
  if (failure.stdout !== undefined) process.stdout.write(failure.stdout);
  if (failure.stderr !== undefined) process.stderr.write(failure.stderr);
  process.exit(failure.exit ?? 1);
}
const spaces = read("state.json", []);
const save = () => writeFileSync(join(dir, "state.json"), JSON.stringify(spaces));
const args = {};
for (let i = 2; i < argv.length; i += 2) args[argv[i].slice(2)] = argv[i + 1];
const count = spaces.flatMap(({ tabs }) => tabs).length + 1;
let answer = {};
if (command === "ls") answer = { spaces };
if (command === "space.new") {
  spaces.push({ id: "sp" + (spaces.length + 1), name: args.name, folder: args.folder, machine: null, tabs: [{ id: "tb" + count, name: args.tab, terminals: [{ terminal: "t" + count }] }] });
  answer = { space: spaces.at(-1).id, tab: "tb" + count, terminal: "t" + count };
}
if (command === "tab.new") {
  spaces.find(({ id }) => id === args.space).tabs.push({ id: "tb" + count, name: args.name, terminals: [{ terminal: "t" + count }] });
  answer = { tab: "tb" + count, terminal: "t" + count };
}
if (command === "space.close") spaces.splice(spaces.findIndex(({ id }) => id === args.id), 1);
if (command === "tab.close") for (const space of spaces) space.tabs = space.tabs.filter(({ id }) => id !== args.id);
if (command !== "ls") save();
process.stdout.write(JSON.stringify(answer));
`;

/** Stands in for the `herdr-app` program. */
export class FakeHerdr {
  readonly env: { BENCH_HERDR_APP: string };

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "herdr-app");
    this.env = { BENCH_HERDR_APP: path };
    writeFileSync(path, `#!${process.execPath}\n${PROGRAM}`);
    chmodSync(path, 0o755);
  }

  get spaces(): FakeSpace[] {
    return existsSync(join(this.dir, "state.json")) ? JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8")) : [];
  }

  set spaces(spaces: FakeSpace[]) {
    writeFileSync(join(this.dir, "state.json"), JSON.stringify(spaces));
  }

  /** Makes a command fail, such as `ls` or `tab.new`. `killCaller` ends bench, as closing its own space does. Only for a bench in its own process. */
  fail(failures: Record<string, { stdout?: string; stderr?: string; exit?: number; sleep?: number; killCaller?: boolean }>): void {
    writeFileSync(join(this.dir, "fail.json"), JSON.stringify(failures));
  }

  /** Every call so far, without the ones that only read. */
  get changes(): string[][] {
    if (!existsSync(join(this.dir, "calls.jsonl"))) return [];
    const lines = readFileSync(join(this.dir, "calls.jsonl"), "utf8").trim().split("\n");
    return lines.map((line): string[] => JSON.parse(line)).filter(([, command]) => command !== "ls");
  }
}
