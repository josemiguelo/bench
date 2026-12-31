import { BenchError } from "../../core/errors.ts";
import { type HookRun, runHooks } from "../../core/hooks.ts";
import { type AddPlan, planAdd, runCommand } from "../../git/mutate.ts";
import { inspectWorktree, listRegistered } from "../../git/worktrees.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import {
  CHANGE_FLAGS,
  type ChangeTarget,
  describePlan,
  type HookPlan,
  lockTarget,
  openTarget,
  planFields,
  planPhase,
  resultField,
} from "./wt-shared.ts";

export const wtAdd = defineCommand({
  flags: {
    branch: { type: "value", valueName: "branch", summary: "Branch to create or check out (default: <name>)" },
    base: { type: "value", valueName: "ref", summary: "Start the new branch here (default: the default branch)" },
    existing: { type: "boolean", summary: "Check out a branch that already exists" },
    track: { type: "boolean", summary: "Set upstream tracking on the new branch when basing on a remote ref" },
    ...CHANGE_FLAGS,
  },
  args: [{ name: "name", required: true }],
  async run(input): Promise<CommandResult> {
    const { flags, args, env, style } = input;
    if (flags.existing && flags.base !== undefined) {
      throw new BenchError("USAGE_ERROR", "You can't use '--base' with '--existing'.", {
        hint: "An existing branch already has its commits. Leave out one of them.",
      });
    }
    if (flags.existing && flags.track) {
      throw new BenchError("USAGE_ERROR", "You can't use '--track' with '--existing'.", {
        hint: "'--track' is only for a new branch. Leave out one of them.",
      });
    }
    const target = await openTarget(input);
    const { workspace, location, repo, warnings } = target;
    const { git } = workspace;

    const prepare = async () => {
      const registered = await listRegistered(git, { ...repo, location });
      const request = { handle: args.name, branch: flags.branch ?? args.name, base: flags.base, existing: flags.existing, track: flags.track };
      const plan = await planAdd(git, { ...repo, location, home: workspace.home }, registered, request);
      const hooks = planPhase(target, input, "post_add", registered, plan);
      return { plan, hooks, blockers: [...plan.blockers, ...hooks.blockers] };
    };

    if (flags.plan) {
      const { plan, hooks, blockers } = await prepare();
      return { ...reportPlan(style, target, plan, hooks, blockers), warnings: withoutRepeats(warnings) };
    }

    return lockTarget(target, input, async () => {
      const { plan, hooks, blockers } = await prepare();
      if (blockers[0] !== undefined) throw blockers[0];

      const failure = await runCommand(git, plan.command, "create the worktree");
      const created = (await listRegistered(git, { ...repo, location })).find(({ path }) => path === plan.path);
      if (created === undefined) throw failure ?? new BenchError("GIT_ERROR", `git didn't register ${plan.path}.`);

      // Git can also fail after creating the worktree, for example in its own post-checkout hook.
      const run: HookRun =
        failure !== undefined || hooks.skipped
          ? { results: [], warnings: [], error: failure }
          : await runHooks(hooks.hooks, plan.path, env);
      const worktree = await inspectWorktree(git, { ...repo, location }, created);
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

function reportPlan(style: Style, { repo }: ChangeTarget, plan: AddPlan, hooks: HookPlan, blockers: BenchError[]) {
  const { blockers: _, command, ...worktree } = plan;
  return {
    data: { repo: summarize(repo), plan: true, worktree, commands: [command], ...describePlan([hooks], blockers) },
    human: formatBlock(style, `${style.section("Plan:")} add worktree '${style.accent(plan.handle)}' to ${style.bold(repo.name)}`, [
      ["path", plan.path],
      ["branch", `${style.accent(plan.branch)} ${style.dim(`(${plan.existing ? "existing" : "new"})`)}`],
      ...(plan.base === null ? [] : [["base", `${plan.base} ${plan.base_oid === null ? style.error("(not found)") : style.dim(`(${plan.base_oid})`)}`] as const]),
      ["commands", [formatArgv(style, command)]],
      ...planFields(style, [hooks], blockers),
    ]),
  };
}
