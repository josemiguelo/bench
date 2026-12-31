import { BenchError } from "../../core/errors.ts";
import type { MergePlan } from "../../git/merge.ts";
import { type BranchMergeRequest, type MergeOutcome, mergeWorktree, type PreparedMerge, prepareMerge } from "../../repos/merge.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome, plural } from "../format.ts";
import type { Style } from "../style.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import {
  CHANGE_FLAGS,
  type ChangeTarget,
  describePlan,
  findTarget,
  lockTarget,
  openTarget,
  planFields,
  resultField,
} from "./wt-shared.ts";

/** How many commits the text output lists. JSON has them all. */
const MAX_COMMITS = 20;

export const wtMerge = defineCommand({
  flags: {
    into: { type: "value", valueName: "target", summary: "Branch to merge into (default: the default branch)" },
    rebase: { type: "boolean", summary: "Rebase the branch first when the target has new commits" },
    "ff-only": { type: "boolean", summary: "Refuse instead when the target has new commits (default, unless merge_strategy says otherwise)" },
    ...CHANGE_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, style } = input;
    if (flags.rebase && flags["ff-only"]) {
      throw new BenchError("USAGE_ERROR", "You can't use '--rebase' together with '--ff-only'.", { hint: "Keep one of them." });
    }
    const target = await openTarget(input, { requireHomes: true });
    const strategy = flags.rebase ? "rebase" : flags["ff-only"] ? "ff-only" : target.repo.merge_strategy;
    const request: BranchMergeRequest = { into: flags.into, strategy, skip_hooks: flags["skip-hooks"] };
    const prepare = () => prepareMerge(target, request, (registered) => findTarget(target, registered, args.name));

    if (flags.plan) {
      const prepared = await prepare();
      return {
        ...reportPlan(style, target, prepared, request.skip_hooks),
        warnings: withoutRepeats([...target.warnings, ...prepared.plan.warnings]),
      };
    }

    return lockTarget(target, input, async () => {
      const prepared = await prepare();
      if (prepared.blockers[0] !== undefined) throw prepared.blockers[0];
      const outcome = await mergeWorktree(target, prepared, request, env);
      return {
        ...reportOutcome(style, target, outcome),
        error: outcome.error,
        warnings: withoutRepeats([...target.warnings, ...outcome.warnings]),
      };
    });
  },
});

/** A planned merge, without its hooks. */
export function describeMergePlan({ strategy, source, target, already_up_to_date, needs_rebase, commits, unrelated_target_changes, rebase, advance }: MergePlan) {
  const commands = [rebase, advance].filter((command) => command !== null);
  return { source, target, strategy, already_up_to_date, needs_rebase, commits, unrelated_target_changes, commands };
}

function reportPlan(style: Style, { repo }: ChangeTarget, { plan, hooks, blockers }: PreparedMerge, skipHooks: boolean) {
  const merge = describeMergePlan(plan);
  const { strategy, source, target, needs_rebase, commands } = merge;
  return {
    data: { repo: summarize(repo), plan: true, ...merge, ...describePlan(hooks, blockers), skip_hooks: skipHooks },
    human: formatBlock(style, `${style.section("Plan:")} merge '${style.accent(source.branch)}' into '${style.accent(target.branch)}' in ${style.bold(repo.name)}`, [
      ["source", `${style.accent(source.branch)} ${style.dim(`(${source.oid})`)}`],
      ["source path", source.path],
      ["target", `${style.accent(target.branch)} ${style.dim(`(${target.oid})`)}`],
      ["target path", target.worktree ?? style.dim("none (not checked out)")],
      ["strategy", strategy],
      commitField(style, plan),
      ["rebase", needs_rebase ? style.warn(`needed, '${target.branch}' has new commits`) : style.dim("not needed")],
      ...unrelatedField(plan),
      ["commands", commands.map((argv) => formatArgv(style, argv))],
      ...planFields(style, hooks, blockers),
    ]),
  };
}

export function commitField(style: Style, { already_up_to_date, commits }: MergePlan): Field {
  if (already_up_to_date) return ["commits", style.dim("none, already up to date")];
  const lines = commits.slice(0, MAX_COMMITS).map(({ oid, subject }) => `${style.dim(oid.slice(0, 10))} ${subject}`);
  const rest = commits.length - lines.length;
  return [`commits (${commits.length})`, rest > 0 ? [...lines, style.dim(`and ${rest} more`)] : lines];
}

export function unrelatedField({ unrelated_target_changes: paths }: MergePlan): Field[] {
  return paths.length === 0 ? [] : [["unrelated changes", paths]];
}

/** What a merge did. */
export function describeMerge({ plan, merged, rebased, pre_merge, post_merge, ...oids }: MergeOutcome) {
  const { source, target, commits, unrelated_target_changes, already_up_to_date } = plan;
  const { source_old_oid, source_new_oid = source.oid, target_old_oid, target_new_oid = target.oid } = oids;
  return {
    merged,
    already_up_to_date,
    rebased,
    source: { handle: source.handle, path: source.path, branch: source.branch, old_oid: source_old_oid, new_oid: source_new_oid },
    target: { branch: target.branch, worktree: target.worktree, old_oid: target_old_oid, new_oid: target_new_oid },
    commits,
    unrelated_target_changes,
    hooks: [...pre_merge, ...post_merge],
  };
}

export function mergeFields(style: Style, outcome: MergeOutcome): Field[] {
  const { plan, merged, rebased, pre_merge, post_merge } = outcome;
  const { source, target, commits } = describeMerge(outcome);
  const moved = (before: string, after: string | null) =>
    before === after ? style.dim(`${before} (unchanged)`) : style.dim(`${before} -> ${after ?? "unknown"}`);
  return [
    ["source", `${style.accent(source.branch)} ${moved(source.old_oid, source.new_oid)}${rebased ? ` ${style.warn("(rebased)")}` : ""}`],
    ["target", `${style.accent(target.branch)} ${moved(target.old_oid, target.new_oid)}`],
    ...(merged ? [["commits", plural(commits.length, "commit")] satisfies Field] : []),
    ...unrelatedField(plan),
    ...resultField(style, "pre_merge", pre_merge),
    ...resultField(style, "post_merge", post_merge),
  ];
}

function reportOutcome(style: Style, { repo }: ChangeTarget, outcome: MergeOutcome) {
  const data = describeMerge(outcome);
  const { merged, already_up_to_date, source, target } = data;
  const [from, into] = [style.accent(source.branch), style.accent(target.branch)];
  const title = merged
    ? `Merged '${from}' into '${into}' in ${style.bold(repo.name)}`
    : already_up_to_date
      ? `'${into}' already has everything from '${from}'`
      : `Didn't merge '${from}' into '${into}'`;
  return {
    data: { repo: summarize(repo), ...data },
    human: formatBlock(style, formatOutcome(style, merged || already_up_to_date, title), mergeFields(style, outcome)),
  };
}
