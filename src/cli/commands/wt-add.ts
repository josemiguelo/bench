import { BenchError } from "../../core/errors.ts";
import { type HookRun, runHooks } from "../../core/hooks.ts";
import { type AddPlan, planAdd, runCommand } from "../../git/mutate.ts";
import { inspectWorktree, listRegistered } from "../../git/worktrees.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { attempt, chooseMux, failedView, LAYOUT_FLAGS, MUX_FLAGS, openView, planView, viewOf, type ViewPlan, viewPlanFields } from "./view-shared.ts";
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
    open: { type: "boolean", summary: "Then open the worktree in your terminal multiplexer" },
    ...MUX_FLAGS,
    ...LAYOUT_FLAGS,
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
    const dependent = (["mux", "layout", "agent", "background"] as const).find((name) => flags[name]);
    if (!flags.open && dependent !== undefined) {
      throw new BenchError("USAGE_ERROR", `'--${dependent}' only works together with '--open'.`);
    }
    const target = await openTarget(input);
    const { workspace, location, repo, warnings } = target;
    const { git } = workspace;
    // Only --open needs one. Without it, stop before anything is created.
    const mux = flags.open ? chooseMux(input, workspace.config) : undefined;

    const prepare = async () => {
      const registered = await listRegistered(git, { ...repo, location });
      const request = { handle: args.name, branch: flags.branch ?? args.name, base: flags.base, existing: flags.existing };
      const plan = await planAdd(git, { ...repo, location }, registered, request);
      const hooks = planPhase(target, input, "post_add", registered, plan);
      // A layout bench can't open stops the command before it creates anything.
      const view = flags.open ? await attempt(() => viewOf(input, target, plan)) : undefined;
      const layoutBlockers = view instanceof BenchError ? [view] : [];
      return {
        plan,
        hooks,
        view: view instanceof BenchError ? undefined : view,
        blockers: [...plan.blockers, ...hooks.blockers, ...layoutBlockers],
      };
    };

    if (flags.plan) {
      const { plan, hooks, view, blockers } = await prepare();
      const viewPlan = mux && view && (await planView(mux, view));
      return {
        ...reportPlan(style, target, plan, hooks, blockers, viewPlan),
        warnings: withoutRepeats([...warnings, ...(viewPlan?.error === undefined ? [] : [viewPlan.error.message])]),
      };
    }

    const { result, view } = await lockTarget(target, input, async () => {
      const { plan, hooks, view, blockers } = await prepare();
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
      const result = {
        data: { repo: summarize(repo), created: true, worktree, hooks: run.results },
        human: formatBlock(style, formatOutcome(style, true, `Created worktree '${style.accent(plan.handle)}' in ${style.bold(repo.name)}`), [
          ["path", plan.path],
          ["branch", style.accent(plan.branch) + (plan.existing ? "" : ` ${style.dim(`(new, from ${plan.base})`)}`)],
          ...resultField(style, "post_add", run.results),
        ]),
        error: run.error,
        warnings: withoutRepeats([...warnings, ...run.warnings]),
      };
      return { result, view };
    });
    if (mux === undefined || view === undefined) return result;
    if (result.error !== undefined) return { ...result, data: { ...result.data, view: { mux: mux.name, action: "skipped" } } };

    // The repo is free again: opening terminals changes nothing in it.
    const opened = await attempt(() => openView(style, mux, view));
    const { data, human, error } = opened instanceof BenchError ? failedView(style, mux, view, opened) : opened;
    return { ...result, data: { ...result.data, view: data }, human: `${result.human}\n${human}`, error };
  },
});

function reportPlan(style: Style, { repo }: ChangeTarget, plan: AddPlan, hooks: HookPlan, blockers: BenchError[], view?: ViewPlan) {
  const { blockers: _, command, ...worktree } = plan;
  return {
    data: { repo: summarize(repo), plan: true, worktree, commands: [command], ...(view && { view: view.data }), ...describePlan([hooks], blockers) },
    human: formatBlock(style, `${style.section("Plan:")} add worktree '${style.accent(plan.handle)}' to ${style.bold(repo.name)}`, [
      ["path", plan.path],
      ["branch", `${style.accent(plan.branch)} ${style.dim(`(${plan.existing ? "existing" : "new"})`)}`],
      ...(plan.base === null ? [] : [["base", `${plan.base} ${plan.base_oid === null ? style.error("(not found)") : style.dim(`(${plan.base_oid})`)}`] as const]),
      ["commands", [formatArgv(style, command)]],
      ...(view === undefined ? [] : viewPlanFields(style, view)),
      ...planFields(style, [hooks], blockers),
    ]),
  };
}
