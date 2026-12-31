import type { Command } from "../command.ts";
import { agentPermissions, agentRecordRun, agentSwap } from "./agent.ts";
import { configShow, configValidate } from "./config.ts";
import { sessionClose, sessionCloseTab, sessionOpen, sessionOpenTab, sessionSaveLayout } from "./session.ts";
import { sessionAddRepo, sessionDrop, sessionFinish, sessionHandoff, sessionInspect, sessionList, sessionRepair } from "./session-managed.ts";
import { wtList, wtShow } from "./wt.ts";
import { wtAdd } from "./wt-add.ts";
import { wtMerge } from "./wt-merge.ts";
import { wtRemove } from "./wt-remove.ts";

/** Every command in COMMAND_GROUPS, keyed by path. */
export const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["config show", configShow],
  ["config validate", configValidate],
  ["wt list", wtList],
  ["wt show", wtShow],
  ["wt add", wtAdd],
  ["wt merge", wtMerge],
  ["wt remove", wtRemove],
  ["session list", sessionList],
  ["session inspect", sessionInspect],
  ["session open", sessionOpen],
  ["session add-repo", sessionAddRepo],
  ["session repair", sessionRepair],
  ["session handoff", sessionHandoff],
  ["session close", sessionClose],
  ["session finish", sessionFinish],
  ["session drop", sessionDrop],
  ["session open-tab", sessionOpenTab],
  ["session close-tab", sessionCloseTab],
  ["session save-layout", sessionSaveLayout],
  ["agent swap", agentSwap],
  ["agent permissions", agentPermissions],
  ["agent record-run", agentRecordRun],
]);
