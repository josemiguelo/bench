import { existsSync } from "node:fs";
import { BenchError } from "../../core/errors.ts";
import { type HookResult, runHooks } from "../../core/hooks.ts";
import { planRemove, type RemovePlan, runCommand } from "../../git/mutate.ts";
import { listRegistered, type Worktree } from "../../git/worktrees.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { HookPlan } from "../../repos/hooks.ts";
import type { Style } from "../style.ts";
import { formatStatus, summarize, withoutRepeats } from "./wt.ts";
import {
  CHANGE_FLAGS,
  type ChangeTarget,
  describePlan,
  findPath,
  findTarget,
  lockTarget,
  openTarget,
  planFields,
  planPhase,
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
    const { workspace, location, repo } = target;
    const { git } = workspace;
    const request = {
      force: flags.force,
      delete_branch: flags["delete-branch"],
      force_branch: flags["force-branch"],
    };

    const prepare = async (path?: string) => {
      const registered = await listRegistered(git, { ...repo, location });
      const match = path === undefined ? findTarget(target, registered, args.name) : findPath(registered, path);
      const plan = await planRemove(git, { ...repo, location }, match, request);
      const hooks = planPhase(target, input, "pre_remove", registered, plan.worktree);
      return { plan, hooks, blockers: [...plan.blockers, ...hooks.blockers] };
    };

    if (flags.plan) {
      const { plan, hooks, blockers } = await prepare();
      return {
        ...reportPlan(style, target, plan, hooks, blockers),
        warnings: withoutRepeats([...target.warnings, ...plan.warnings]),
      };
    }

    return lockTarget(target, input, async () => {
      const first = await prepare();
      if (first.blockers[0] !== undefined) throw first.blockers[0];
      let { plan } = first;
      const { path } = plan.worktree;
      const warnings = [...target.warnings, ...plan.warnings];
      const outcome: Outcome = { removed: false, branch_deleted: false, hooks: [] };
      const finish = (error?: BenchError): CommandResult => ({
        ...reportOutcome(style, target, plan, outcome),
        error,
        warnings: withoutRepeats(warnings),
      });

      if (!first.hooks.skipped && first.hooks.hooks.length > 0) {
        const run = await runHooks(first.hooks.hooks, existsSync(path) ? path : location.common_dir, env);
        outcome.hooks = run.results;
        warnings.push(...run.warnings);
        if (run.error !== undefined) return finish(run.error);
        // Hooks can change the worktree, so check everything again right before removing it.
        const second = await prepare(path).catch((error: unknown) => {
          if (error instanceof BenchError) return error;
          throw error;
        });
        if (second instanceof BenchError) return finish(second.code === "WORKTREE_NOT_FOUND" ? changedError(path, "is no longer a worktree") : second);
        const change = describeChange(plan.worktree, second.plan.worktree);
        if (change !== undefined) return finish(changedError(path, change));
        plan = second.plan;
        warnings.push(...plan.warnings);
        if (second.blockers[0] !== undefined) return finish(second.blockers[0]);
      }

      const removeFailure = await runCommand(git, plan.command, "remove the worktree");
      if (removeFailure !== undefined) return finish(removeFailure);
      outcome.removed = true;

      if (plan.branch.command === null) return finish();
      const branchFailure = await runCommand(git, plan.branch.command, `delete the branch '${plan.branch.name}'`);
      outcome.branch_deleted = branchFailure === undefined;
      return finish(branchFailure);
    });
  },
});

/** What the hooks checked is only good for the same branch and commit. */
function describeChange(before: Worktree, after: Worktree): string | undefined {
  if (before.exists && !after.exists) return "is missing now";
  if (after.branch !== before.branch) {
    const name = (branch: string | null) => (branch === null ? "no branch" : `'${branch}'`);
    return `has ${name(after.branch)} checked out now, not ${name(before.branch)}`;
  }
  return after.head_oid === before.head_oid ? undefined : `is at ${after.head_oid} now, not ${before.head_oid}`;
}

function changedError(path: string, change: string): BenchError {
  return new BenchError("GIT_ERROR", `${path} changed while the pre_remove hooks ran: it ${change}.`, {
    hint: "Look at it, then remove it again.",
  });
}

interface Outcome {
  removed: boolean;
  branch_deleted: boolean;
  hooks: HookResult[];
}

function reportPlan(style: Style, { repo }: ChangeTarget, plan: RemovePlan, hooks: HookPlan, blockers: BenchError[]) {
  const { worktree, command, branch } = plan;
  const { command: branchCommand, ...branchPlan } = branch;
  const commands = [command, ...(branchCommand === null ? [] : [branchCommand])];
  return {
    data: {
      repo: summarize(repo),
      plan: true,
      worktree,
      branch: branchPlan,
      commands,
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

function formatBranchPlan(style: Style, { branch }: RemovePlan): string {
  if (branch.name === null) return style.dim("none (detached)");
  if (branch.action === "keep") return `${style.accent(branch.name)} ${style.dim("(keep)")}`;
  const merged = branch.merged === null ? "can't tell if it is merged" : branch.merged ? "merged" : "not merged";
  return `${style.accent(branch.name)} ${style.warn(`(delete, ${merged})`)}`;
}

function reportOutcome(style: Style, { repo }: ChangeTarget, { worktree, branch }: RemovePlan, outcome: Outcome) {
  const { removed, branch_deleted, hooks } = outcome;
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
