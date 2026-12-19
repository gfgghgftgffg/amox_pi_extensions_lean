import assert from "node:assert/strict";
import goal from "pi-goal-x/extensions/goal.ts";
import { buildGoalAuditorPrompt } from "pi-goal-x/extensions/goal-auditor-prompt.ts";
import * as engine from "pi-goal-x/extensions/goal-engine.ts";
import { createGoalFacade } from "../../index.ts";

// Pi loads the fixture through its real loader. Upstream’s eager test hook
// supplies the engine and lets the facade attach before installation completes.
// No provider, model registry, environment mutation or network is involved.
let attempts = 0;
export default createGoalFacade(pi => goal(pi, {
  async runCompletionAuditor(input) {
    if (!input.goal.objective.includes("Auditor seam fixture") || input.signal.aborted) {
      throw new Error("Unexpected auditor input");
    }
    const prompt = buildGoalAuditorPrompt(input);
    assert.match(prompt, /independent completion auditor/);
    if (input.goal.objective === "Auditor seam fixture visible facade") {
      assert.match(prompt, /Fixture reviewer instruction/);
      assert.doesNotMatch(prompt, /Fixture (executor|drafting) instruction/);
    } else {
      assert.doesNotMatch(prompt, /Additional instructions from the user:/);
    }
    attempts += 1;
    if (attempts === 1) return { approved: false, disapproved: true, output: "Fixture rejection: verification is missing.\n<disapproved/>" };
    if (attempts !== 2 || !input.warmContext?.includes("Fixture rejection: verification is missing.")) {
      throw new Error("The retry did not preserve prior independent audit feedback");
    }
    return { approved: true, disapproved: false, output: "Fixture approval: verification inspected.\n<approved/>" };
  },
}, engine));
