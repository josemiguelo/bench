import type { Env } from "../core/env.ts";

// The words bench uses for any terminal multiplexer. A space is what one project gets, such as a
// session, and holds tabs. A tab is one terminal, such as a window.

export interface MuxTab {
  id: string;
  /** Null for a tab without a name of its own. */
  name: string | null;
}

export interface MuxSpace {
  id: string;
  name: string | null;
  /** The folder it was opened on. Leave it out when unknown: bench then never reuses or closes the space by folder. */
  folder?: string;
  /** Set when the folder is on another machine. */
  machine?: string;
  active?: boolean;
  tabs: MuxTab[];
}

export interface CreateTabInput {
  /** Id of the space. */
  space: string;
  name: string;
  folder: string;
  /** Run directly, never through a shell. Null for the user's plain shell. */
  argv: readonly string[] | null;
}

export interface CreateSpaceInput {
  name: string;
  folder: string;
  /** Its first tab, in the same folder. */
  tab: Pick<CreateTabInput, "name" | "argv">;
}

export interface CreatedTab {
  id: string;
  /** What the multiplexer calls the terminal in it, or null when it doesn't say. */
  terminal: string | null;
}

/**
 * What bench needs from a multiplexer: single steps, without any policy. views.ts decides what is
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
  createSpace(input: CreateSpaceInput): Promise<{ id: string; tab: CreatedTab }>;
  createTab(input: CreateTabInput): Promise<CreatedTab>;
  selectSpace(space: string): Promise<void>;
  selectTab(space: string, tab: string): Promise<void>;
  /** Ends everything in the space, without asking. */
  closeSpace(space: string): Promise<void>;
  /** Ends everything in the tab, without asking. */
  closeTab(tab: string): Promise<void>;
  /** Marks a tab as a worktree. Left out when the multiplexer has no such thing. */
  markWorktreeTab?(tab: CreatedTab, folder: string): Promise<void>;
}

export interface MuxContext {
  env: Env;
  /** For relative paths in the environment. It may no longer exist. */
  cwd: string;
}

export type MuxConnectorFactory = (context: MuxContext) => MuxConnector;
