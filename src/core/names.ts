const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Reads on from the name: "'a b' isn't a valid name: ...". */
export const SAFE_ID_RULE =
  "isn't a valid name: names start with a letter or digit and use only letters, digits, '.', '_', and '-'";

/** Whether an agent's id for a conversation is safe to pass back to it as an argument. */
export function isConversationId(id: unknown): id is string {
  return typeof id === "string" && /^[^\s\p{C}-][^\s\p{C}]*$/u.test(id);
}

/** Whether a name is safe to use as a config key, a directory name, and a command argument. */
export function isSafeId(id: string): boolean {
  return SAFE_ID.test(id);
}
