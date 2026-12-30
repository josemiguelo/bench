import { BenchError } from "../../core/errors.ts";
import { listRegistered } from "../../git/worktrees.ts";
import { type CommandResult, defineCommand } from "../command.ts";
import { CONFIG_FLAGS, REPO_FLAGS } from "./shared.ts";
import { reportViewPlan } from "./view.ts";
import { chooseMux, LAYOUT_FLAGS, MUX_FLAGS, openView, planView, viewOf } from "./view-shared.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import { findTarget, openTarget } from "./wt-shared.ts";

export const wtOpen = defineCommand({
  flags: {
    ...MUX_FLAGS,
    ...LAYOUT_FLAGS,
    plan: { type: "boolean", summary: "Show what would happen, and change nothing" },
    ...REPO_FLAGS,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args } = input;
    const target = await openTarget(input);
    const { workspace, location, repo } = target;
    const warnings = withoutRepeats(target.warnings);
    const registered = await listRegistered(workspace.git, { ...repo, location });
    const worktree = findTarget(target, registered, args.name);
    if (!worktree.exists) {
      throw new BenchError("WORKTREE_NOT_FOUND", `The directory of worktree '${worktree.handle}' is missing: ${worktree.path}.`, {
        hint: "Restore it, or remove the worktree with 'bench wt remove'.",
      });
    }
    const mux = chooseMux(input, workspace.config);
    const view = viewOf(input, target, worktree);
    const extra = { repo: summarize(repo), worktree };
    if (flags.plan) return { ...reportViewPlan(input.style, await planView(mux, view), extra), warnings };
    const { data, human, error } = await openView(input.style, mux, view);
    return { data: { ...extra, view: data }, human, error, warnings };
  },
});
