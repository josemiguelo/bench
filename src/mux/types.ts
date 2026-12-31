import type { Env } from "../core/env.ts";

// The words bench uses for any terminal multiplexer. A space is what one project gets, such as a
// session, and holds tabs. A tab is one terminal, such as a window.

export interface MuxTab {
  id: string;
  /** Null for a tab without a name of its own. */
  name: string | null;
  /** What the multiplexer calls the terminals in it. Absent when it doesn't say. */
  terminals?: string[];
}

/** Where a terminal is. */
export interface MuxLocation {
  spaceId: string;
  tabId?: string;
  terminalId?: string;
}

export interface MuxSpace {
  /** Belongs to this space until it closes, also when it is renamed. Saved sessions find their space by it. */
  id: string;
  name: string | null;
  /** The directory it was opened on. Leave it out when unknown: bench then never reuses or closes the space by cwd. */
  cwd?: string;
  /** Set when the directory is on another machine. */
  machine?: string;
  active?: boolean;
  tabs: MuxTab[];
}

/** What is in a tab right now. */
export interface InspectedTab {
  id: string;
  name: string | null;
  /** The one its space shows. */
  active: boolean;
  /** How many terminals it has. The rest is about the first one. */
  terminals: number;
  /** Where the program in the foreground is, or else where the terminal started. */
  cwd: string | null;
  /** The program in the foreground, with its arguments. */
  foregroundArgv: string[] | null;
  terminalId: string | null;
  /** Why the directory and program are unknown, as a sentence. Null when they aren't. */
  problem: string | null;
}

export interface CreateTabInput {
  /** Id of the space. */
  space: string;
  name: string;
  cwd: string;
  /** Run directly, never through a shell. Null for the user's plain shell. */
  argv: readonly string[] | null;
}

export interface CreateSpaceInput {
  name: string;
  cwd: string;
  /** Its first tab, in the same directory. */
  tab: Pick<CreateTabInput, "name" | "argv">;
}

export interface CreatedTab {
  id: string;
  /** What the multiplexer calls the terminal in it, or null when it doesn't say. */
  terminal: string | null;
}

/**
 * What bench needs from a multiplexer: single steps, without any policy. spaces.ts decides what is
 * safe to reuse or close, so that is the same for all of them.
 *
 * Every method throws MUX_ERROR on failure, also when the multiplexer isn't running, and never
 * returns an empty result instead. Creating something doesn't move the user's focus.
 */
export interface MuxConnector {
  /** As in `--mux`. */
  readonly name: string;
  /** Only reads. `--plan` calls nothing else. */
  listSpaces(): Promise<MuxSpace[]>;
  /**
   * Finds the space of the terminal bench runs in, from the variables the multiplexer sets there.
   * Null when bench runs somewhere else. Only reads.
   */
  findCurrentSpace?(env: Env): Promise<MuxLocation | null>;
  /** The tabs of a space in their order, with what runs in them. Only reads. Leave it out when the multiplexer can't tell. */
  inspectSpace?(space: string): Promise<InspectedTab[]>;
  createSpace(input: CreateSpaceInput): Promise<{ id: string; tab: CreatedTab }>;
  createTab(input: CreateTabInput): Promise<CreatedTab>;
  selectSpace(space: string): Promise<void>;
  selectTab(space: string, tab: string): Promise<void>;
  /** Ends everything in the space, without asking. */
  closeSpace(space: string): Promise<void>;
  /** Ends everything in the tab, without asking. */
  closeTab(tab: string): Promise<void>;
}

export interface MuxContext {
  env: Env;
  /** For relative paths in the environment. It may no longer exist. */
  cwd: string;
}

export type MuxConnectorFactory = (context: MuxContext) => MuxConnector;
