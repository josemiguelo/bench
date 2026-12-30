import type { Command } from "../command.ts";
import { configShow, configValidate } from "./config.ts";

/** Implemented commands, keyed by path. Paths in COMMAND_GROUPS without an entry are NOT_IMPLEMENTED. */
export const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["config show", configShow],
  ["config validate", configValidate],
]);
