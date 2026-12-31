import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BenchError } from "../core/errors.ts";
import { describeReadError, readOptionalFile } from "../core/files.ts";
import { hashSession, type SessionKey } from "../core/lock.ts";
import { isConversationId, isSafeId, SAFE_ID_RULE } from "../core/names.ts";
import type { SessionRecord } from "./types.ts";

// One JSON file per session. Reading never creates anything. Callers that write hold the session's lock.

export interface SessionId extends SessionKey {
  /** `<home>/<topic>`. */
  id: string;
}

/** Undefined when the text isn't exactly `<home>/<topic>` with two safe names. */
export function parseSessionId(text: string): SessionId | undefined {
  const [home, topic, ...rest] = text.split("/");
  if (home === undefined || topic === undefined || rest.length > 0 || !isSafeId(home) || !isSafeId(topic)) return undefined;
  return { id: text, home, topic };
}

/** Throws USAGE_ERROR when a part isn't a safe name. */
export function sessionId(home: string, topic: string): SessionId {
  for (const name of [home, topic]) {
    if (!isSafeId(name)) throw new BenchError("USAGE_ERROR", `'${name}' ${SAFE_ID_RULE}.`);
  }
  return { id: `${home}/${topic}`, home, topic };
}

/** The names are for people. The hash keeps names apart that differ only in case. */
export function sessionPath(stateDir: string, session: SessionKey): string {
  return join(stateDir, "sessions", session.home, `${fileName(session)}.json`);
}

/** Where agents leave notes for the next one. bench only reads and deletes it. */
export function handoffPath(stateDir: string, session: SessionKey): string {
  return join(stateDir, "handoffs", session.home, `${fileName(session)}.md`);
}

/** The rules bench writes for one agent of a session, for agents that read them from a file. */
export function policyPath(stateDir: string, session: SessionKey, agent: string): string {
  return join(stateDir, "policies", session.home, `${fileName(session)}.${agent}.json`);
}

function fileName(session: SessionKey): string {
  return `${session.topic}.${hashSession(session).slice(0, 8)}`;
}

/** Undefined when there is no such session. Throws STATE_ERROR when its file can't be used. */
export function readSession(stateDir: string, session: SessionId): SessionRecord | undefined {
  const path = sessionPath(stateDir, session);
  const record = readRecord(path);
  if (record !== undefined && record.id !== session.id) throw corrupt(path, `it describes the session '${record.id}'`);
  return record;
}

export interface UnreadableSession {
  /** A session file, or a directory of them. */
  path: string;
  error: BenchError;
}

export interface SessionList {
  /** Sorted by id. */
  sessions: SessionRecord[];
  unreadable: UnreadableSession[];
}

/** Reads every session. A file that can't be used is reported, never skipped. */
export function listSessions(stateDir: string): SessionList {
  const root = join(stateDir, "sessions");
  const list: SessionList = { sessions: [], unreadable: [] };
  const report = (path: string, work: () => void): void => {
    try {
      work();
    } catch (error) {
      if (!(error instanceof BenchError)) throw error;
      list.unreadable.push({ path, error });
    }
  };
  report(root, () => {
    for (const home of listDirectory(root)) {
      const dir = join(root, home);
      report(dir, () => {
        // Such as the files macOS leaves in directories.
        if (statSync(dir, { throwIfNoEntry: false })?.isFile()) return;
        for (const file of listDirectory(dir).filter((name) => name.endsWith(".json"))) {
          const path = join(dir, file);
          report(path, () => {
            const record = readRecord(path);
            // It can be gone by now.
            if (record === undefined) return;
            if (!isSameFile(path, sessionPath(stateDir, record))) throw corrupt(path, `it describes the session '${record.id}'`);
            list.sessions.push(record);
          });
        }
      });
    }
  });
  list.sessions.sort((a, b) => (a.id < b.id ? -1 : 1));
  return list;
}

/** Every session, for decisions that need to know them all. Throws STATE_ERROR when one can't be read. */
export function requireSessions(stateDir: string): SessionRecord[] {
  const { sessions, unreadable } = listSessions(stateDir);
  if (unreadable[0] !== undefined) throw unreadable[0].error;
  return sessions;
}

/** Replaces the session's file in one step, so nobody ever reads half of it. */
export function writeSession(stateDir: string, record: SessionRecord): void {
  writePrivate(sessionPath(stateDir, record), `${JSON.stringify(record, null, 2)}\n`, `the session '${record.id}'`);
}

/** Replaces a policy file in one step. An agent that runs already keeps the rules it read. */
export function writePolicyFile(path: string, content: string): void {
  writePrivate(path, content, "the permissions of the agent");
}

function writePrivate(path: string, content: string, what: string): void {
  const dir = dirname(path);
  const temporary = join(dir, `.${randomUUID()}.tmp`);
  const save = (): void => {
    makePrivate(dir);
    try {
      const file = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(file, content);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  };
  try {
    try {
      save();
    } catch (error) {
      // Dropping the home's last session can remove the directory in between.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      save();
    }
  } catch (error) {
    throw new BenchError("STATE_ERROR", `bench can't save ${what} in ${dir}: ${(error as Error).message}`, {
      hint: "Make that directory writable, or set BENCH_STATE_DIR to another one.",
      cause: error,
    });
  }
}

export interface HandoffInfo {
  path: string;
  exists: boolean;
  /** False when it has only whitespace. */
  nonempty: boolean;
  bytes: number;
}

/** Throws STATE_ERROR when something else is in its place, or bench can't read it. */
export function readHandoffInfo(stateDir: string, session: SessionKey): HandoffInfo {
  const path = handoffPath(stateDir, session);
  try {
    if (!lstatSync(path).isFile()) {
      throw new BenchError("STATE_ERROR", `The handoff ${path} isn't a regular file.`, { hint: "Look at what is there, then move it away." });
    }
    const content = readFileSync(path);
    return { path, exists: true, nonempty: content.toString("utf8").trim() !== "", bytes: content.length };
  } catch (error) {
    if (error instanceof BenchError) throw error;
    if (isMissing(error)) return { path, exists: false, nonempty: false, bytes: 0 };
    throw new BenchError("STATE_ERROR", `The handoff ${path} ${describeReadError(error)}.`, { cause: error });
  }
}

/** Deletes the handoff, and the directory of its home when that was the last one. Returns whether there was one. */
export function clearHandoff(stateDir: string, session: SessionKey): boolean {
  const path = handoffPath(stateDir, session);
  let removed = true;
  try {
    // Never a directory: bench doesn't know what is in it.
    unlinkSync(path);
  } catch (error) {
    if (!isMissing(error)) {
      throw new BenchError("STATE_ERROR", `bench can't delete the handoff ${path}: ${(error as Error).message}`, {
        hint: "Look at what is there, then move it away and try again.",
        cause: error,
      });
    }
    removed = false;
  }
  try {
    rmdirSync(dirname(path));
  } catch {
    // It has others, or is gone.
  }
  return removed;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Creates a directory of a home, and the one it is in, for the user only. */
function makePrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const own of [dirname(dir), dir]) chmodSync(own, 0o700);
}

/** Creates the directory of the handoff. A sandboxed agent can write in it, but can't create it. */
export function createHandoffDir(stateDir: string, session: SessionKey): void {
  const dir = dirname(handoffPath(stateDir, session));
  try {
    makePrivate(dir);
  } catch (error) {
    throw new BenchError("STATE_ERROR", `bench can't create ${dir} for handoffs: ${(error as Error).message}`, {
      hint: "Make its parent writable, or set BENCH_STATE_DIR to another directory.",
      cause: error,
    });
  }
}

/** Deletes the policy files of all agents of a session, and the directory of its home when those were the last ones. */
export function clearPolicies(stateDir: string, session: SessionKey): void {
  const dir = dirname(policyPath(stateDir, session, ""));
  try {
    for (const file of readdirSync(dir)) {
      if (file.startsWith(`${fileName(session)}.`) && file.endsWith(".json")) rmSync(join(dir, file), { force: true });
    }
  } catch (error) {
    if (isMissing(error)) return;
    throw new BenchError("STATE_ERROR", `bench can't delete the permissions of '${session.home}/${session.topic}' in ${dir}: ${(error as Error).message}`, {
      hint: "Make that directory writable, then try again.",
      cause: error,
    });
  }
  try {
    rmdirSync(dir);
  } catch {
    // It has others, or is gone.
  }
}

/** Deletes the session's file, handoff, and policies, and the directory of its home when that was the last one. */
export function deleteSession(stateDir: string, session: SessionId): void {
  // First, so a handoff that stays never ends up in a later session with the same name.
  clearHandoff(stateDir, session);
  clearPolicies(stateDir, session);
  const path = sessionPath(stateDir, session);
  try {
    rmSync(path, { force: true });
  } catch (error) {
    throw new BenchError("STATE_ERROR", `bench can't delete the session '${session.id}' in ${path}: ${(error as Error).message}`, {
      hint: "Make its directory writable, then try again.",
      cause: error,
    });
  }
  try {
    rmdirSync(dirname(path));
  } catch {
    // It has other sessions, or is gone. The session is deleted either way, and an empty directory does no harm.
  }
}

/** Empty when it doesn't exist. */
function listDirectory(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw new BenchError("STATE_ERROR", `bench can't list the sessions in ${dir}: ${(error as Error).message}`, { cause: error });
  }
}

/** On a disk that ignores case, homes that differ only in case share a directory. */
function isSameFile(path: string, other: string): boolean {
  if (path === other) return true;
  const [a, b] = [path, other].map((file) => statSync(file, { throwIfNoEntry: false }));
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function readRecord(path: string): SessionRecord | undefined {
  let text: string | undefined;
  try {
    text = readOptionalFile(path);
  } catch (error) {
    throw new BenchError("STATE_ERROR", `${path} ${describeReadError(error)}.`, { cause: error });
  }
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw corrupt(path, "it isn't valid JSON", cause);
  }
  const problem = findProblem(value);
  if (problem !== undefined) throw corrupt(path, problem);
  return value as SessionRecord;
}

function corrupt(path: string, problem: string, cause?: unknown): BenchError {
  return new BenchError("STATE_ERROR", `bench can't use the session file ${path}: ${problem}.`, {
    hint: "Fix the file, or move it away. bench never changes a session file it can't read.",
    cause,
  });
}

type Check = (value: unknown) => boolean;
type Checks = Record<string, Check>;

const isText: Check = (value) => typeof value === "string" && value !== "";
const isPath: Check = (value) => typeof value === "string" && isAbsolute(value);
const isTime: Check = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isBoolean: Check = (value) => typeof value === "boolean";
const isTextOrNull: Check = (value) => value === null || isText(value);
const isAgentName: Check = (value) => typeof value === "string" && isSafeId(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const HOME_REPO: Checks = { path: isPath, default_branch: isText, reading_cwd: isPath, base_oid: isText };
const SPACE: Checks = { mux: isText, space_id: isText, space_name: isText, agent_tab_id: isTextOrNull };
const AGENT: Checks = { active: (value) => value === null || isAgentName(value), runs: isObject };
const RUN: Checks = {
  run_id: isText,
  conversation_id: (value) => value === null || isConversationId(value),
  started_at: isTime,
  confirmed_at: (value) => value === null || isTime(value),
};
const RECORD: Checks = {
  version: (value) => value === 1,
  id: isText,
  home: isText,
  topic: isText,
  home_repo: isObject,
  space: (value) => value === null || isObject(value),
  agent: isObject,
  members: Array.isArray,
  created_at: isTime,
  updated_at: isTime,
};
const MEMBER: Checks = {
  id: isText,
  self: isBoolean,
  repo_path: isPath,
  handle: isText,
  worktree_path: isPath,
  branch: isText,
  base: isTextOrNull,
  base_oid: isTextOrNull,
  created: isBoolean,
  added_at: isTime,
};

/** The first thing wrong with a record, in words that follow the path. */
function findProblem(value: unknown): string | undefined {
  if (!isObject(value)) return "it isn't a JSON object";
  if (value.version !== 1) return `its version is ${JSON.stringify(value.version) ?? "missing"}, and bench reads version 1`;
  const problem =
    checkFields(value, RECORD) ??
    checkFields(value.home_repo as Record<string, unknown>, HOME_REPO, "home_repo.") ??
    (value.space === null ? undefined : checkFields(value.space as Record<string, unknown>, SPACE, "space.")) ??
    checkAgents(value.agent as Record<string, unknown>) ??
    checkMembers(value.members as unknown[]);
  if (problem !== undefined) return problem;
  const id = parseSessionId(value.id as string);
  return id !== undefined && id.home === value.home && id.topic === value.topic ? undefined : "'id' doesn't match 'home' and 'topic'";
}

function checkAgents(agent: Record<string, unknown>): string | undefined {
  const problem = checkFields(agent, AGENT, "agent.");
  if (problem !== undefined) return problem;
  for (const [name, run] of Object.entries(agent.runs as Record<string, unknown>)) {
    const path = `agent.runs.${name}`;
    if (!isAgentName(name)) return `'${path}' isn't the name of an agent`;
    if (!isObject(run)) return `'${path}' isn't a JSON object`;
    const wrong = checkFields(run, RUN, `${path}.`);
    if (wrong !== undefined) return wrong;
    if (run.confirmed_at !== null && run.conversation_id === null) return `'${path}' is confirmed without a conversation`;
  }
  return undefined;
}

function checkMembers(members: readonly unknown[]): string | undefined {
  const seen = { id: new Set<unknown>(), repo_path: new Set<unknown>() };
  for (const [index, member] of members.entries()) {
    const name = `members[${index}]`;
    if (!isObject(member)) return `'${name}' isn't a JSON object`;
    const problem = checkFields(member, MEMBER, `${name}.`);
    if (problem !== undefined) return problem;
    for (const field of ["id", "repo_path"] as const) {
      if (seen[field].has(member[field])) return `'${name}.${field}' is there twice`;
      seen[field].add(member[field]);
    }
  }
  return undefined;
}

function checkFields(value: Record<string, unknown>, checks: Checks, prefix = ""): string | undefined {
  const wrong = Object.keys(checks).find((name) => !checks[name]!(value[name]));
  if (wrong !== undefined) return `'${prefix}${wrong}' is missing or wrong`;
  const unknown = Object.keys(value).find((name) => !Object.hasOwn(checks, name));
  return unknown === undefined ? undefined : `'${prefix}${unknown}' isn't a field bench knows`;
}
