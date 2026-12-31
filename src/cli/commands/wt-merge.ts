import { BenchError } from "../../core/errors.ts";
import { type HookResult, runHooks } from "../../core/hooks.ts";
import { advanceTarget, type MergePlan, planMerge, rebaseSource } from "../../git/merge.ts";
import { listRegistered } from "../../git/worktrees.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome, plural } from "../format.ts";
import type { Style } from "../style.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import {
  CHANGE_FLAGS,
  type ChangeTarget,
  describePlan,
  findPath,
  findTarget,
  type HookPlan,
  lockTarget,
  openTarget,
  planFields,
  planPhase,
  resultField,
} from "./wt-shared.ts";

/** How many commits the text output lists. JSON has them all. */
const MAX_COMMITS = 20;

export const wtMerge = defineCommand({
  flags: {
    into: { type: "value", valueName: "target", summary: "Branch to merge into (default: the default branch)" },
    "ff-only": { type: "boolean", summary: "Refuse instead of rebasing when the target has new commits" },
    ...CHANGE_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, style } = input;
    const target = await openTarget(input, { requireHomes: true });
    const { workspace, location, repo } = target;
    const { git } = workspace;

    const prepare = async (path?: string) => {
      const registered = await listRegistered(git, { ...repo, location });
      const from = path === undefined ? findTarget(target, registered, args.name) : findPath(registered, path);
      const plan = await planMerge(git, { ...repo, location }, registered, from, { into: flags.into, ff_only: flags["ff-only"] });
      const phase = (name: "pre_merge" | "post_merge") => planPhase(target, input, name, registered, from, plan.target.branch);
      // Without commits to land, no hook runs, so none can block.
      const [pre, post] = [phase("pre_merge"), phase("post_merge")];
      const hooks = plan.already_up_to_date ? [] : [pre, post];
      return { plan, pre, post, hooks, blockers: [...plan.blockers, ...hooks.flatMap(({ blockers }) => blockers)] };
    };

    if (flags.plan) {
      const { plan, hooks, blockers } = await prepare();
      return {
        ...reportPlan(style, target, plan, hooks, flags["skip-hooks"], blockers),
        warnings: withoutRepeats([...target.warnings, ...plan.warnings]),
      };
    }

    return lockTarget(target, input, async () => {
      const first = await prepare();
      if (first.blockers[0] !== undefined) throw first.blockers[0];
      let { plan } = first;
      const warnings = [...target.warnings, ...plan.warnings];
      const outcome: Outcome = {
        merged: false,
        rebased: false,
        source_old_oid: plan.source.oid,
        pre_merge: [],
        post_merge: [],
      };
      const finish = (error?: BenchError): CommandResult => ({
        ...reportOutcome(style, target, plan, outcome),
        error,
        warnings: withoutRepeats(warnings),
      });
      /** Checks everything again. Returns the first problem. */
      const recheck = async (): Promise<BenchError | undefined> => {
        try {
          const next = await prepare(plan.source.path);
          plan = next.plan;
          return next.blockers[0];
        } catch (error) {
          if (error instanceof BenchError) return error;
          throw error;
        }
      };

      if (plan.already_up_to_date) return finish();

      if (plan.needs_rebase) {
        const failure = await rebaseSource(git, plan);
        if (failure !== undefined) throw failure;
        outcome.rebased = true;
        const problem = await recheck();
        if (problem !== undefined) return finish(problem);
        // The target can already have the same changes in other commits. Then none are left.
        if (plan.already_up_to_date) return finish();
        if (plan.needs_rebase) return finish(movedError(plan));
      }

      if (!first.pre.skipped && first.pre.hooks.length > 0) {
        const checked = plan;
        const run = await runHooks(first.pre.hooks, plan.source.path, env);
        outcome.pre_merge = run.results;
        warnings.push(...run.warnings);
        if (run.error !== undefined) return finish(run.error);
        // Hooks can change the repo, and other tools don't see bench's lock.
        const problem = await recheck();
        if (problem !== undefined) return finish(problem);
        if (plan.source.oid !== checked.source.oid) {
          return finish(
            new BenchError("HOOK_FAILED", `'${plan.source.branch}' changed while the pre_merge hooks ran, so they didn't check its latest commits.`, {
              hint: "Look at the new commits, then merge again.",
            }),
          );
        }
        if (plan.target.oid !== checked.target.oid) return finish(movedError(plan));
      }

      const { landed, oid, error } = await advanceTarget(git, location, plan);
      outcome.merged = landed;
      outcome.target_new_oid = oid;
      if (!landed || error !== undefined) return finish(error);

      if (!first.post.skipped) {
        const run = await runHooks(first.post.hooks, plan.source.path, env);
        outcome.post_merge = run.results;
        warnings.push(...run.warnings);
        if (run.error !== undefined) return finish(run.error);
      }
      return finish();
    });
  },
});

interface Outcome {
  merged: boolean;
  rebased: boolean;
  source_old_oid: string;
  /** Absent until bench tries to move the target. Null when it can't read the result. */
  target_new_oid?: string | null;
  pre_merge: HookResult[];
  post_merge: HookResult[];
}

function movedError({ target }: MergePlan): BenchError {
  return new BenchError("NOT_FAST_FORWARD", `'${target.branch}' moved while bench was working.`, { hint: "Run the merge again." });
}

function reportPlan(
  style: Style,
  { repo }: ChangeTarget,
  plan: MergePlan,
  hooks: HookPlan[],
  skipHooks: boolean,
  blockers: BenchError[],
) {
  const { source, target, already_up_to_date, needs_rebase, commits, unrelated_target_changes, rebase, advance } = plan;
  const commands = [rebase, advance].filter((command) => command !== null);
  return {
    data: {
      repo: summarize(repo),
      plan: true,
      source,
      target,
      already_up_to_date,
      needs_rebase,
      commits,
      unrelated_target_changes,
      commands,
      ...describePlan(hooks, blockers),
      skip_hooks: skipHooks,
    },
    human: formatBlock(style, `${style.section("Plan:")} merge '${style.accent(source.branch)}' into '${style.accent(target.branch)}' in ${style.bold(repo.name)}`, [
      ["source", `${style.accent(source.branch)} ${style.dim(`(${source.oid})`)}`],
      ["source path", source.path],
      ["target", `${style.accent(target.branch)} ${style.dim(`(${target.oid})`)}`],
      ["target path", target.worktree ?? style.dim("none (not checked out)")],
      commitField(style, plan),
      ["rebase", needs_rebase ? style.warn(`needed, '${target.branch}' has new commits`) : style.dim("not needed")],
      ...unrelatedField(plan),
      ["commands", commands.map((argv) => formatArgv(style, argv))],
      ...planFields(style, hooks, blockers),
    ]),
  };
}

function commitField(style: Style, { already_up_to_date, commits }: MergePlan): Field {
  if (already_up_to_date) return ["commits", style.dim("none, already up to date")];
  const lines = commits.slice(0, MAX_COMMITS).map(({ oid, subject }) => `${style.dim(oid.slice(0, 10))} ${subject}`);
  const rest = commits.length - lines.length;
  return [`commits (${commits.length})`, rest > 0 ? [...lines, style.dim(`and ${rest} more`)] : lines];
}

function unrelatedField({ unrelated_target_changes: paths }: MergePlan): Field[] {
  return paths.length === 0 ? [] : [["unrelated changes", paths]];
}

function reportOutcome(style: Style, { repo }: ChangeTarget, plan: MergePlan, outcome: Outcome) {
  const { source, target, commits, unrelated_target_changes, already_up_to_date } = plan;
  const { merged, rebased, source_old_oid, target_new_oid = target.oid, pre_merge, post_merge } = outcome;
  const [from, into] = [style.accent(source.branch), style.accent(target.branch)];
  const title = merged
    ? `Merged '${from}' into '${into}' in ${style.bold(repo.name)}`
    : already_up_to_date
      ? `'${into}' already has everything from '${from}'`
      : `Didn't merge '${from}' into '${into}'`;
  const moved = (before: string, after: string | null) =>
    before === after ? style.dim(`${before} (unchanged)`) : style.dim(`${before} -> ${after ?? "unknown"}`);
  return {
    data: {
      repo: summarize(repo),
      merged,
      already_up_to_date,
      rebased,
      source: { handle: source.handle, path: source.path, branch: source.branch, old_oid: source_old_oid, new_oid: source.oid },
      target: { branch: target.branch, worktree: target.worktree, old_oid: target.oid, new_oid: target_new_oid },
      commits,
      unrelated_target_changes,
      hooks: [...pre_merge, ...post_merge],
    },
    human: formatBlock(style, formatOutcome(style, merged || already_up_to_date, title), [
      ["source", `${from} ${moved(source_old_oid, source.oid)}${rebased ? ` ${style.warn("(rebased)")}` : ""}`],
      ["target", `${into} ${moved(target.oid, target_new_oid)}`],
      ...(merged ? [["commits", plural(commits.length, "commit")] satisfies Field] : []),
      ...unrelatedField(plan),
      ...resultField(style, "pre_merge", pre_merge),
      ...resultField(style, "post_merge", post_merge),
    ]),
  };
}
