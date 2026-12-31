import { applyAdd } from "../../git/mutate.ts";
import { inspectWorktree } from "../../git/worktrees.ts";
import { type PreparedAdd, prepareAdd, runAddHooks } from "../../repos/add.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import {
  ADD_FLAGS,
  addPlanFields,
  CHANGE_FLAGS,
  type ChangeTarget,
  checkAddFlags,
  describePlan,
  lockTarget,
  openTarget,
  planFields,
  resultField,
} from "./wt-shared.ts";

export const wtAdd = defineCommand({
  flags: { ...ADD_FLAGS, ...CHANGE_FLAGS },
  args: [{ name: "name", required: true }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, style } = input;
    checkAddFlags(flags);
    const target = await openTarget(input);
    const { workspace, location, repo, warnings } = target;
    const { git } = workspace;
    const { branch = args.name, base, existing, track } = flags;
    const prepare = () => prepareAdd(target, { handle: args.name, branch, base, existing, track }, flags["skip-hooks"]);

    if (flags.plan) return { ...reportPlan(style, target, await prepare()), warnings: withoutRepeats(warnings) };

    return lockTarget(target, input, async () => {
      const prepared = await prepare();
      const { plan, blockers } = prepared;
      if (blockers[0] !== undefined) throw blockers[0];

      const added = await applyAdd(git, { location }, plan);
      const run = await runAddHooks(prepared, added, env);
      const worktree = await inspectWorktree(git, { ...repo, location }, added.created);
      return {
        data: { repo: summarize(repo), created: true, worktree, hooks: run.results },
        human: formatBlock(style, formatOutcome(style, true, `Created worktree '${style.accent(plan.handle)}' in ${style.bold(repo.name)}`), [
          ["path", plan.path],
          ["branch", style.accent(plan.branch) + (plan.existing ? "" : ` ${style.dim(`(new, from ${plan.base})`)}`)],
          ...resultField(style, "post_add", run.results),
        ]),
        error: run.error,
        warnings: withoutRepeats([...warnings, ...run.warnings]),
      };
    });
  },
});

function reportPlan(style: Style, { repo }: ChangeTarget, { plan, hooks, blockers }: PreparedAdd) {
  const { blockers: _, command, ...worktree } = plan;
  return {
    data: { repo: summarize(repo), plan: true, worktree, commands: [command], ...describePlan([hooks], blockers) },
    human: formatBlock(style, `${style.section("Plan:")} add worktree '${style.accent(plan.handle)}' to ${style.bold(repo.name)}`, [
      ...addPlanFields(style, plan),
      ...planFields(style, [hooks], blockers),
    ]),
  };
}
