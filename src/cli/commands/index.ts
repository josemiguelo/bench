import type { Command } from "../command.ts";
import { configShow, configValidate } from "./config.ts";
import { viewClose, viewCloseTab, viewOpen, viewOpenTab } from "./view.ts";
import { wtList, wtShow } from "./wt.ts";
import { wtAdd } from "./wt-add.ts";
import { wtMerge } from "./wt-merge.ts";
import { wtOpen } from "./wt-open.ts";
import { wtRemove } from "./wt-remove.ts";

/** Implemented commands, keyed by path. Paths in COMMAND_GROUPS without an entry are NOT_IMPLEMENTED. */
export const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["config show", configShow],
  ["config validate", configValidate],
  ["wt list", wtList],
  ["wt show", wtShow],
  ["wt add", wtAdd],
  ["wt open", wtOpen],
  ["wt merge", wtMerge],
  ["wt remove", wtRemove],
  ["view open", viewOpen],
  ["view close", viewClose],
  ["view open-tab", viewOpenTab],
  ["view close-tab", viewCloseTab],
]);
