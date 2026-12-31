import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import type { MuxConnector, MuxLocation, MuxSpace } from "../mux/types.ts";

/** A connector that keeps its spaces in memory, to test what holds for every multiplexer. */
export class MockMux implements MuxConnector {
  readonly name = "mock";
  spaces: MuxSpace[] = [];
  /** Every step that changed something, in order. */
  readonly changes: unknown[][] = [];
  /** Methods that throw. */
  failing: (keyof MuxConnector)[] = [];
  private count = 0;

  async listSpaces(): Promise<MuxSpace[]> {
    if (this.failing.includes("listSpaces")) throw new BenchError("MUX_ERROR", "listSpaces failed.");
    return structuredClone(this.spaces);
  }

  /** The calling terminal is the one in MOCK_TERMINAL. */
  async findCurrentSpace({ MOCK_TERMINAL: terminalId }: Env): Promise<MuxLocation | null> {
    if (terminalId === undefined) return null;
    for (const { id: spaceId, tabs } of await this.listSpaces()) {
      const tab = tabs.find(({ terminals }) => terminals?.includes(terminalId));
      if (tab !== undefined) return { spaceId, tabId: tab.id, terminalId };
    }
    return null;
  }

  createSpace: MuxConnector["createSpace"] = async (input) => {
    this.record("createSpace", input);
    const tab = this.newTab();
    const space = { id: `space${this.spaces.length + 1}`, name: input.name, cwd: input.cwd, tabs: [{ id: tab.id, name: input.tab.name, terminals: [tab.terminal] }] };
    this.spaces.push(space);
    return { id: space.id, tab };
  };

  createTab: MuxConnector["createTab"] = async (input) => {
    this.record("createTab", input);
    const tab = this.newTab();
    this.spaces.find(({ id }) => id === input.space)!.tabs.push({ id: tab.id, name: input.name, terminals: [tab.terminal] });
    return tab;
  };

  selectSpace: MuxConnector["selectSpace"] = async (space) => this.record("selectSpace", space);
  selectTab: MuxConnector["selectTab"] = async (space, tab) => this.record("selectTab", space, tab);

  closeSpace: MuxConnector["closeSpace"] = async (space) => {
    this.record("closeSpace", space);
    this.spaces = this.spaces.filter(({ id }) => id !== space);
  };

  closeTab: MuxConnector["closeTab"] = async (tab) => {
    this.record("closeTab", tab);
    for (const space of this.spaces) space.tabs = space.tabs.filter(({ id }) => id !== tab);
  };

  private newTab() {
    this.count++;
    return { id: `tab${this.count}`, terminal: `terminal${this.count}` };
  }

  private record(method: keyof MuxConnector, ...args: unknown[]): void {
    if (this.failing.includes(method)) throw new BenchError("MUX_ERROR", `${method} failed.`);
    this.changes.push([method, ...args]);
  }
}
