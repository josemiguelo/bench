import { HOOK_PHASES, type MemberConfig, type RepoSettings } from "./schema.ts";

/** Fields that one layer replaces as a whole. Hooks are replaced phase by phase. */
const FIELDS = ["default_branch", "protected_refs", "worktree_dir", "layout", "review_command", "depends_on"] as const;

/** The file behind each setting, keyed by field or by phase, such as `hooks.post_add`. */
export type Origins = Record<string, string>;

export interface Layer {
  settings: RepoSettings;
  /** One file for all settings, or a file for each. */
  source: string | Readonly<Record<string, string | undefined>>;
}

/** Combines layers. Each field, and each hook phase, comes whole from the last layer that sets it. */
export function mergeLayers(layers: readonly Layer[]): { settings: RepoSettings; origins: Origins } {
  const settings: RepoSettings = {};
  const origins: Origins = {};
  for (const layer of layers) {
    for (const [name, value] of listSettings(layer.settings)) {
      const phase = HOOK_PHASES.find((candidate) => name === `hooks.${candidate}`);
      if (phase === undefined) Object.assign(settings, { [name]: value });
      else settings.hooks = { ...settings.hooks, [phase]: value };
      const source = typeof layer.source === "string" ? layer.source : layer.source[name];
      if (source !== undefined) origins[name] = source;
    }
  }
  return { settings, origins };
}

export interface ProtectedRefs {
  protected_refs: string[];
  /** The files that protect each ref. Empty for a default branch no file lists. */
  protected_ref_origins: Record<string, string[]>;
}

/** Combines protected refs in order. They only ever add up: no file can drop what another protects. */
export function unionProtectedRefs(entries: readonly (readonly [ref: string, files: readonly string[]])[]): ProtectedRefs {
  const files = new Map<string, Set<string>>();
  for (const [ref, sources] of entries) files.set(ref, new Set([...(files.get(ref) ?? []), ...sources]));
  return {
    protected_refs: [...files.keys()],
    protected_ref_origins: Object.fromEntries([...files].map(([ref, sources]) => [ref, [...sources]])),
  };
}

/** The files behind a member's protected refs. */
export function memberRefs({ protected_refs = [], protected_ref_origins, source }: Omit<MemberConfig, "path">): [ref: string, files: string[]][] {
  return protected_refs.map((ref) => [ref, protected_ref_origins?.[ref] ?? [source]]);
}

/** Adds members. One with the same id replaces the earlier one, except that protected refs add up. */
export function extendMembers(members: readonly MemberConfig[], extensions: readonly MemberConfig[]): MemberConfig[] {
  const merged = new Map(members.map((member) => [member.id, member]));
  for (const extension of extensions) {
    const base = merged.get(extension.id);
    const refs = base?.protected_refs === undefined ? {} : unionProtectedRefs([...memberRefs(base), ...memberRefs(extension)]);
    merged.set(extension.id, { ...extension, ...refs });
  }
  return [...merged.values()];
}

/** The settings that are present, keyed like Origins. */
export function listSettings(settings: RepoSettings): Map<string, unknown> {
  const entries: [string, unknown][] = [
    ...FIELDS.map((field): [string, unknown] => [field, settings[field]]),
    ...HOOK_PHASES.map((phase): [string, unknown] => [`hooks.${phase}`, settings.hooks?.[phase]]),
  ];
  return new Map(entries.filter(([, value]) => value !== undefined));
}
