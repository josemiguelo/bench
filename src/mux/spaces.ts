import { BenchError } from "../core/errors.ts";
import { canonicalPrefix } from "../core/files.ts";
import { checkTabDirs, type SpaceTab } from "./layout.ts";
import type { MuxConnector, MuxSpace, MuxTab } from "./types.ts";

// The safety rules for every multiplexer. The plan functions only read. Each operation starts with its plan, so both refuse the same things.

export interface SpaceRequest {
  name: string;
  /** Canonical. */
  cwd: string;
  tabs: readonly SpaceTab[];
  /** Show it. Otherwise the window stays where it is. */
  select: boolean;
}

export interface OpenedSpace {
  action: "created" | "reused";
  id: string;
  name: string;
  cwd: string;
  selected: boolean;
  tabs: MuxTab[];
  /** Set when the space is open, but not everything in it worked. */
  error?: BenchError;
}

/** Finds the space `openSpace` would reuse. Throws MUX_CONFLICT when the name stands for something else, and checks the tabs of a new one. */
export async function planSpace(mux: MuxConnector, { name, cwd, tabs }: Pick<SpaceRequest, "name" | "cwd" | "tabs">): Promise<MuxSpace | undefined> {
  const space = findByName(mux, await mux.listSpaces(), name);
  if (space !== undefined) checkCwd(space, cwd);
  else checkTabDirs(tabs);
  return space;
}

export async function openSpace(mux: MuxConnector, request: SpaceRequest): Promise<OpenedSpace> {
  const { name, cwd, select } = request;
  const existing = await planSpace(mux, request);
  if (existing !== undefined) {
    if (select) await mux.selectSpace(existing.id);
    return { action: "reused", id: existing.id, name, cwd, selected: select, tabs: existing.tabs.map(({ id, name: tab }) => ({ id, name: tab })) };
  }
  return createFullSpace(mux, request, { closeCommand: (id) => `bench session close --id ${id}` });
}

export interface CreateOptions {
  /** What closes the space again, for the hint when only part of it opens. */
  closeCommand: (id: string) => string;
  /** Called right after the space exists. When it throws, bench stops there. */
  onSpace?: (space: string) => void;
  /** Called right after each tab exists, with its place in the layout. When it throws, bench stops there. */
  onTab?: (tab: string, index: number) => void;
}

/** What the first tab is called until the real ones exist, when it can't be in the space's directory. */
const PLACEHOLDER = "opening";

/**
 * Creates a space with all its tabs. Check first that its name is free.
 *
 * A multiplexer opens a space on the directory of its first tab, and bench finds spaces by their
 * directory. So when the first tab belongs somewhere else, a plain shell holds its place until the real tabs exist.
 */
export async function createFullSpace(mux: MuxConnector, request: SpaceRequest, { closeCommand, onSpace, onTab }: CreateOptions): Promise<OpenedSpace> {
  const { name, cwd, tabs, select } = request;
  const [first, ...rest] = tabs;
  if (first === undefined) throw new Error("a layout needs at least one tab");
  // Nothing takes the focus until every tab is there.
  const elsewhere = first.cwd !== null;
  const { id: space, tab } = await mux.createSpace({ name, cwd, tab: elsewhere ? { name: PLACEHOLDER, argv: null } : { name: first.name, argv: first.argv } });
  onSpace?.(space);
  const opened: OpenedSpace = { action: "created", id: space, name, cwd, selected: false, tabs: [] };
  const add = (id: string, tabName: string): void => {
    opened.tabs.push({ id, name: tabName });
    onTab?.(id, opened.tabs.length - 1);
  };
  if (!elsewhere) add(tab.id, first.name);
  try {
    for (const { name: tabName, cwd: tabCwd, argv } of elsewhere ? tabs : rest) {
      const { id } = await mux.createTab({ space, name: tabName, cwd: tabCwd ?? cwd, argv });
      add(id, tabName);
    }
    if (elsewhere) await mux.closeTab(tab.id);
    if (select) {
      const focused = opened.tabs[Math.max(0, tabs.findIndex(({ focus }) => focus))]!;
      await show(mux, space, focused.id);
      opened.selected = true;
    }
    return opened;
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    const hint = `The space is open, but not complete. To start over, run '${closeCommand(space)}' first.`;
    return { ...opened, error: new BenchError(error.code, error.message, { hint }) };
  }
}

/** The space a saved session opened, as recorded back then. */
export interface OwnedSpace {
  mux: string;
  id: string;
  name: string;
  /** Canonical. */
  cwd: string;
}

/**
 * Finds the space a session owns, or checks that `name` is free for a new one. A space that only
 * has the name was made by someone else, so it is never reused.
 */
export async function planOwnedSpace(mux: MuxConnector, owned: OwnedSpace | undefined, name: string): Promise<MuxSpace | undefined> {
  if (owned !== undefined) checkMux(mux, owned);
  const spaces = await mux.listSpaces();
  const space = owned && spaces.find(({ id }) => id === owned.id);
  if (owned !== undefined && space !== undefined) {
    checkOwned(mux, space, owned);
    return space;
  }
  const other = spaces.find((candidate) => candidate.name === name);
  if (other === undefined) return undefined;
  throw new BenchError("MUX_CONFLICT", `${mux.name} already has a space '${name}' (${other.id}), and this session didn't open it.`, {
    hint: "Rename or close that space, or pass '--name' with another name.",
  });
}

/** Finds the space a session owns. Undefined when it is closed. */
export async function findOwnedSpace(mux: MuxConnector, owned: OwnedSpace): Promise<MuxSpace | undefined> {
  checkMux(mux, owned);
  const space = (await mux.listSpaces()).find(({ id }) => id === owned.id);
  if (space !== undefined) checkOwned(mux, space, owned);
  return space;
}

/** Whether the space is on this directory, on this machine. An unknown directory is another one. */
export function isOn({ cwd, machine }: MuxSpace, expected: string): boolean {
  // The same path on another machine is another directory.
  return machine === undefined && cwd !== undefined && canonicalPrefix(cwd) === canonicalPrefix(expected);
}

/** Throws MUX_CONFLICT unless this is still the space the session opened: the same name and directory, on this machine. */
export function checkOwned(mux: Pick<MuxConnector, "name">, space: MuxSpace, { name, cwd }: OwnedSpace): void {
  checkCwd(space, cwd);
  if (space.name === name) return;
  throw new BenchError("MUX_CONFLICT", `The space ${space.id} is now called '${space.name ?? ""}', not '${name}', so it may not be the session's anymore.`, {
    hint: `In ${mux.name}, rename it back to '${name}', or close it.`,
  });
}

function checkMux({ name }: MuxConnector, owned: OwnedSpace): void {
  if (owned.mux === name) return;
  throw new BenchError("MUX_CONFLICT", `The session's space '${owned.name}' is in ${owned.mux}, not ${name}.`, { hint: `Pass '--mux ${owned.mux}'.` });
}

/** What a saved session has in its space. */
export interface ManagedSpace {
  session: string;
  agent_tab_id: string | null;
}

/** The spaces of saved sessions, by their id. Throws when bench can't read them all, since it then can't tell. */
export type ManagedSpaces = () => ReadonlyMap<string, ManagedSpace>;

function checkNotManaged({ id, name }: MuxSpace, managed: ManagedSpace | undefined, what: string): void {
  if (managed === undefined) return;
  const { session } = managed;
  throw new BenchError("MANAGED_SESSION", `${what} '${name ?? id}' belongs to the session '${session}'.`, {
    hint: `Run 'bench session close --in ${session}'.`,
  });
}

export interface TabRequest {
  /** Id or name of the space. */
  space: string;
  name: string;
  /** Canonical. */
  cwd: string;
  /** Null for a plain shell. */
  argv: string[] | null;
  select: boolean;
  /** Use a tab that already has this name. */
  ensure: boolean;
}

export interface OpenedTab {
  action: "created" | "reused";
  space: { id: string; name: string | null };
  id: string;
  name: string;
  terminal: string | null;
  selected: boolean;
  /** Set when the tab is open, but not everything about it worked. */
  error?: BenchError;
}

/** Finds the space, and the tab `openTab` would reuse. */
export async function planTab(
  mux: MuxConnector,
  { space: ref, name, ensure }: Pick<TabRequest, "space" | "name" | "ensure">,
): Promise<{ space: MuxSpace; existing: MuxTab | undefined }> {
  const spaces = await mux.listSpaces();
  const space = findSpace(mux, spaces, ref);
  if (space === undefined) throw notFound(mux, ref);
  checkLocal(space);
  const matches = space.tabs.filter((tab) => tab.name === name);
  if (matches.length > 1) {
    throw duplicateTabs(space, name, matches, `Close or rename one of them in ${mux.name}, or choose another name.`);
  }
  const [existing] = matches;
  if (existing !== undefined && !ensure) {
    throw new BenchError("MUX_EXISTS", `The space '${space.name ?? space.id}' already has a tab '${name}'.`, {
      hint: "Pass '--ensure' to use it, or choose another name.",
    });
  }
  return { space, existing };
}

export async function openTab(mux: MuxConnector, request: TabRequest): Promise<OpenedTab> {
  const { name, cwd, argv, select } = request;
  const { space, existing } = await planTab(mux, request);
  const base = { space: { id: space.id, name: space.name }, name, selected: select };
  if (existing !== undefined) {
    if (select) await show(mux, space.id, existing.id);
    return { ...base, action: "reused", id: existing.id, terminal: null };
  }

  const tab = await mux.createTab({ space: space.id, name, cwd, argv });
  const opened: OpenedTab = { ...base, action: "created", id: tab.id, terminal: tab.terminal, selected: false };
  try {
    if (select) {
      await show(mux, space.id, opened.id);
      opened.selected = true;
    }
    return opened;
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    return { ...opened, error: new BenchError(error.code, error.message, { hint: `The tab is open. To close it, run 'bench session close-tab --id ${opened.id}'.` }) };
  }
}

export interface CloseRequest {
  id?: string;
  name?: string;
  /** Only close the space if it is open on this directory. */
  expectCwd?: string;
  /** Accept that there is no such space. Everything else still fails. */
  if_open: boolean;
  /** Refuse these spaces. */
  managed?: ManagedSpaces;
}

export type ClosedSpace =
  | { closed: true; id: string; name: string | null }
  | { closed: false; reason: "not_open" };

/** Finds the space `closeSpace` would close. Undefined when it isn't open and `if_open` is set. */
export async function planClose(mux: MuxConnector, { id, name, expectCwd, if_open, managed }: CloseRequest): Promise<MuxSpace | undefined> {
  if ((id === undefined) === (name === undefined)) {
    throw new BenchError("USAGE_ERROR", "bench needs either '--id' or '--name' to know which space to close.");
  }
  const spaces = await mux.listSpaces();
  const space = id !== undefined ? spaces.find((candidate) => candidate.id === id) : findByName(mux, spaces, name!);
  if (space === undefined) {
    if (if_open) return undefined;
    throw notFound(mux, id ?? name!);
  }
  checkLocal(space);
  checkNotManaged(space, managed?.().get(space.id), "The space");
  if (expectCwd !== undefined) checkCwd(space, expectCwd);
  return space;
}

export async function closeSpace(mux: MuxConnector, request: CloseRequest): Promise<ClosedSpace> {
  const space = await planClose(mux, request);
  if (space === undefined) return { closed: false, reason: "not_open" };
  await mux.closeSpace(space.id);
  return { closed: true, id: space.id, name: space.name };
}

export interface CloseTabRequest {
  /** Id of the tab. Otherwise both `space` and `name` are needed. */
  id?: string;
  /** Id or name of the space. */
  space?: string;
  name?: string;
  /** Accept that there is no such tab or space. Everything else still fails. */
  if_open: boolean;
  /** Refuse the agent's tab of these spaces, and the last one, since the space ends with it. */
  managed?: ManagedSpaces;
}

export type ClosedTab =
  | { closed: true; id: string; name: string | null; space: { id: string; name: string | null } }
  | { closed: false; reason: "not_open" };

/** Finds the tab `closeTab` would close. Undefined when it isn't open and `if_open` is set. */
export async function planCloseTab(
  mux: MuxConnector,
  { id, space: ref, name, if_open, managed }: CloseTabRequest,
): Promise<{ space: MuxSpace; tab: MuxTab } | undefined> {
  const byId = id !== undefined && ref === undefined && name === undefined;
  const byName = id === undefined && ref !== undefined && name !== undefined;
  if (!byId && !byName) {
    throw new BenchError("USAGE_ERROR", "bench needs either '--id', or both '--space' and '--name', to know which tab to close.");
  }
  const spaces = await mux.listSpaces();
  const space = byId ? spaces.find(({ tabs }) => tabs.some((tab) => tab.id === id)) : findSpace(mux, spaces, ref!);
  if (space !== undefined) checkLocal(space);
  const matches = space?.tabs.filter((tab) => (byId ? tab.id === id : tab.name === name)) ?? [];
  if (matches.length > 1) throw duplicateTabs(space!, name!, matches, "Pass '--id' to say which one.");
  const [tab] = matches;
  if (space !== undefined && tab !== undefined) {
    const owner = managed?.().get(space.id);
    if (space.tabs.length <= 1) checkNotManaged(space, owner, "This is the last tab, and the space");
    if (owner?.agent_tab_id === tab.id) checkNotManaged(space, owner, "The agent runs in this tab, and the space");
    return { space, tab };
  }
  if (if_open) return undefined;
  if (byId) throw new BenchError("MUX_NOT_FOUND", `${mux.name} has no tab '${id}'.`);
  if (space === undefined) throw notFound(mux, ref!);
  throw new BenchError("MUX_NOT_FOUND", `The space '${space.name ?? space.id}' has no tab '${name}'.`);
}

export async function closeTab(mux: MuxConnector, request: CloseTabRequest): Promise<ClosedTab> {
  const found = await planCloseTab(mux, request);
  if (found === undefined) return { closed: false, reason: "not_open" };
  const { space, tab } = found;
  await mux.closeTab(tab.id);
  return { closed: true, id: tab.id, name: tab.name, space: { id: space.id, name: space.name } };
}

async function show(mux: MuxConnector, space: string, tab: string): Promise<void> {
  await mux.selectSpace(space);
  await mux.selectTab(space, tab);
}

/** Finds a space on this computer by its id or name. */
export async function findLocalSpace(mux: MuxConnector, ref: string): Promise<MuxSpace> {
  const space = findSpace(mux, await mux.listSpaces(), ref);
  if (space === undefined) throw notFound(mux, ref);
  checkLocal(space);
  return space;
}

/** An id wins over a name. */
function findSpace(mux: MuxConnector, spaces: readonly MuxSpace[], ref: string): MuxSpace | undefined {
  return spaces.find(({ id }) => id === ref) ?? findByName(mux, spaces, ref);
}

function findByName(mux: MuxConnector, spaces: readonly MuxSpace[], name: string): MuxSpace | undefined {
  const [match, ...others] = spaces.filter((space) => space.name === name);
  if (others.length === 0) return match;
  const ids = [match!, ...others].map(({ id }) => id).join(", ");
  throw new BenchError("MUX_CONFLICT", `${mux.name} has ${others.length + 1} spaces named '${name}': ${ids}.`, {
    hint: `Rename or close one of them in ${mux.name}.`,
  });
}

function duplicateTabs(space: MuxSpace, name: string, tabs: readonly MuxTab[], hint: string): BenchError {
  const ids = tabs.map(({ id }) => id).join(", ");
  return new BenchError("MUX_CONFLICT", `The space '${space.name ?? space.id}' has ${tabs.length} tabs named '${name}': ${ids}.`, { hint });
}

/** Paths and commands are for this computer, so bench leaves the spaces of other machines alone. */
function checkLocal({ id, name, machine }: MuxSpace): void {
  if (machine === undefined) return;
  throw new BenchError("MUX_CONFLICT", `The space '${name ?? id}' is on another machine, ${machine}.`, {
    hint: "bench only works with spaces and tabs on this computer.",
  });
}

function checkCwd(space: MuxSpace, expected: string): void {
  if (isOn(space, expected)) return;
  const { id, name, cwd, machine } = space;
  const wanted = canonicalPrefix(expected);
  const actual = cwd === undefined ? "no cwd" : machine === undefined ? `cwd ${cwd}` : `cwd ${cwd} on ${machine}`;
  throw new BenchError("MUX_CONFLICT", `The space '${name ?? id}' has ${actual}, not ${wanted}.`, {
    hint: "Close or rename that space, or use another name.",
  });
}

function notFound({ name }: MuxConnector, ref: string): BenchError {
  return new BenchError("MUX_NOT_FOUND", `${name} has no space '${ref}'.`, { hint: `Check the names of your spaces in ${name}.` });
}
