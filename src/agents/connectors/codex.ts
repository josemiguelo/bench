import { type AgentConnector, readText } from "../types.ts";

export const codex: AgentConnector = {
  name: "codex",
  resume_mode: "hook",
  supports_prompt: true,
  supports_permissions: true,
  // With its daemon, commands would run outside the tab.
  buildArgv: ({ command = ["codex", "--no-daemon"], session, resume_id, prompt, permission_args = [] }) => [
    ...command,
    ...permission_args,
    ...(session === null || resume_id === null ? [] : ["resume", resume_id]),
    ...(prompt ? [prompt] : []),
  ],
  compilePermissions({ read, write, deny_write, allow_commands, ask_commands }) {
    const filesystem = new Map<string, "read" | "write">();
    const set = (paths: readonly string[], access: "read" | "write"): void => {
      for (const path of paths) {
        // A path can be in the table only once, and the last one counts.
        filesystem.delete(path);
        filesystem.set(path, access);
      }
    };
    set(read, "read");
    set(write, "write");
    // ':workspace' lets it write where it starts, also when a rule for that very path says 'read'.
    set([":workspace_roots", ...deny_write], "read");
    const entries = [...filesystem].map(([path, access]) => `${JSON.stringify(path)} = "${access}"`);
    const commands = [...allow_commands, ...ask_commands];
    return {
      args: ["-c", "default_permissions=bench", "-c", `permissions.bench={ extends = ":workspace", filesystem = { ${entries.join(", ")} } }`],
      file: null,
      warnings: commands.length === 0 ? [] : [`bench can't pass rules for commands to codex, so it decides by itself about: ${commands.join(", ")}.`],
    };
  },
  parseHookPayload: (payload) => readText(payload, "session_id"),
};
