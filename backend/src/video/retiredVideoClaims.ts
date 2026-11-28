import { heldReason } from "../shortform/heldPlans.js";
import { MOTION_SCENE_PLANS } from "../shortform/motionPlans.js";
import { computeScenePlanHash } from "../shortform/scenePlan.js";

/**
 * Marks videos made before the 2026-11-28 accuracy corrections as unsuitable for posting. Used by the posting package
 * (metricoolPackage.ts), whose failed check reads "CHECKS FAILED, do not queue". Nothing stored is changed or deleted, and a
 * file the owner downloads by hand from Video Status is not covered.
 */

/** Plans whose picture or sound was corrected: a video made from any other version of one of these still carries the old claim. */
export const CORRECTED_PLAN_IDS: readonly string[] = [
  "pilot-19-story-a",
  "pilot-20-story-a",
  "pilot-20-the-floor-doesnt-come-back-down",
  "pilot-21-story-a",
  "fresh-05-below-the-floor",
  "explain-01-copy-trading-risk",
  "explain-06-drawdown-vs-loss-limit",
  "explain-13-profit-target",
  "explain-18-near-the-target",
  "explain-19-trailing-floor",
  "explain-25-two-limits",
  "after-01-copy-trading-risk",
  "after-06-drawdown-vs-loss-limit",
  "after-19-trailing-floor",
  "after-hook-01-drawdown-vs-loss-limit",
];

/** Description sentences that were replaced. Stored captions are not rewritten, so an older one may still carry them. */
export const RETIRED_CAPTION_SENTENCES: readonly string[] = [
  "Each prop account has its own buffer, loss limit and target",
  "A prop account has two numbers before the first trade: the room above the drawdown floor",
  "A payout depends on several requirements at once, such as the profit target",
  "A trailing drawdown floor follows your best balance",
  "A trailing floor is set by the account's own peak",
  "A prop account can have two limits at once",
];

export interface StoredPlanRef {
  scenePlanId: string;
  scenePlanHash: string;
}

/** Why this video must not be posted, one reason per entry; empty when none of these rules applies. */
export function retiredVideoProblems(ref: StoredPlanRef | null, captions: readonly string[]): string[] {
  const problems: string[] = [];
  const plan = ref ? MOTION_SCENE_PLANS.find((p) => p.planId === ref.scenePlanId) : undefined;
  if (ref && plan) {
    const held = heldReason(plan);
    if (held) problems.push(`${plan.planId} is held: ${held}`);
    else if (CORRECTED_PLAN_IDS.includes(plan.planId) && computeScenePlanHash(plan) !== ref.scenePlanHash) {
      problems.push(`${plan.planId} was corrected after this video was made`);
    }
  }
  const retired = RETIRED_CAPTION_SENTENCES.filter((s) => captions.some((c) => c.includes(s)));
  for (const sentence of retired) problems.push(`a caption still says "${sentence}"`);
  return problems;
}
