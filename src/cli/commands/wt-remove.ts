import { BenchError } from "../../core/errors.ts";
import { type PreparedRemove, prepareRemove, type RemovalRequest, type RemoveOutcome, removeWorktree } from "../../repos/remove.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { formatStatus, summarize, withoutRepeats } from "./wt.ts";
import {
  CHANGE_FLAGS,
  type ChangeTarget,
  describePlan,
  describeRemoval,
  findTarget,
  formatBranchPlan,
  lockTarget,
  openTarget,
  planFields,
  resultField,
} from "./wt-shared.ts";

export const wtRemove = defineCommand({
  flags: {
    force: { type: "boolean", summary: "Remove it even with changes that aren't committed, and lose them" },
    "delete-branch": { type: "boolean", summary: "Also delete its branch, if it is merged" },
    "force-branch": { type: "boolean", summary: "With --delete-branch: delete the branch even if it isn't merged" },
    ...CHANGE_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, style } = input;
    if (flags["force-branch"] && !flags["delete-branch"]) {
      throw new BenchError("USAGE_ERROR", "'--force-branch' only works together with '--delete-branch'.");
    }
    const target = await openTarget(input, { requireHomes: true });
    const request: RemovalRequest = {
      force: flags.force,
      delete_branch: flags["delete-branch"],
      force_branch: flags["force-branch"],
      skip_hooks: flags["skip-hooks"],
    };
    const prepare = () => prepareRemove(target, request, (registered) => findTarget(target, registered, args.name));

    if (flags.plan) {
      const prepared = await prepare();
      return {
        ...reportPlan(style, target, prepared),
        warnings: withoutRepeats([...target.warnings, ...prepared.plan.warnings]),
      };
    }

    return lockTarget(target, input, async () => {
      const prepared = await prepare();
      if (prepared.blockers[0] !== undefined) throw prepared.blockers[0];
      const outcome = await removeWorktree(target, prepared, request, env);
      return {
        ...reportOutcome(style, target, outcome),
        error: outcome.error,
        warnings: withoutRepeats([...target.warnings, ...outcome.warnings]),
      };
    });
  },
});

function reportPlan(style: Style, { repo }: ChangeTarget, { plan, hooks, blockers }: PreparedRemove) {
  const removal = describeRemoval(plan);
  const { worktree, commands } = removal;
  return {
    data: {
      repo: summarize(repo),
      plan: true,
      ...removal,
      ...describePlan([hooks], blockers),
    },
    human: formatBlock(style, `${style.section("Plan:")} remove worktree '${style.accent(worktree.handle)}' from ${style.bold(repo.name)}`, [
      ["path", worktree.path],
      ["status", formatStatus(style, worktree)],
      ["branch", formatBranchPlan(style, plan)],
      ["commands", commands.map((argv) => formatArgv(style, argv))],
      ...planFields(style, [hooks], blockers),
    ]),
  };
}

function reportOutcome(style: Style, { repo }: ChangeTarget, { plan, removed, branch_deleted, hooks }: RemoveOutcome) {
  const { worktree, branch } = plan;
  const handle = style.accent(worktree.handle);
  const title = removed ? `Removed worktree '${handle}' from ${style.bold(repo.name)}` : `Kept worktree '${handle}'`;
  const fate = branch_deleted ? "deleted" : "kept";
  return {
    data: { repo: summarize(repo), worktree, removed, branch: { name: branch.name, deleted: branch_deleted }, hooks },
    human: formatBlock(style, formatOutcome(style, removed, title), [
      ["path", worktree.path],
      ["branch", branch.name === null ? style.dim("none (detached)") : `${style.accent(branch.name)} ${style.dim(`(${fate})`)}`],
      ...resultField(style, "pre_remove", hooks),
    ]),
  };
}
