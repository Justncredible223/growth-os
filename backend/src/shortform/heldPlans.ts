import { STALE_VOICE_PARTS } from "./explainers.js";
import type { ScenePlan } from "./types.js";

/**
 * Plans that must not be drafted, rendered or posted until their picture and sound say the same, accurate thing (2026-11-28).
 * A held plan stays in the catalog; it is refused when a script is drafted (campaignPipeline.ts), when a render is resolved
 * (motionCatalog.ts) and when a posting package is built (retiredVideoClaims.ts), and it is never offered.
 */

/** Plans whose recorded app footage shows a sentence the narration no longer says. */
export const HELD_FOOTAGE: Readonly<Record<string, string>> = {
  "pilot-20-the-floor-doesnt-come-back-down": 'its screen recording shows the app sentence "Most firms close an account at this point."',
};

/** Why this plan is held, or null when it may be used. A plan that needs a stale recorded part is held until the part is recorded again. */
export function heldReason(plan: ScenePlan): string | null {
  const footage = HELD_FOOTAGE[plan.planId];
  if (footage) return footage;
  const stems = plan.voiceParts ?? plan.scenes.map((_, i) => `${plan.planId}-${i + 1}`);
  const stale = stems.filter((s) => STALE_VOICE_PARTS.includes(s));
  return stale.length > 0 ? `its recorded audio no longer matches its script (${stale.join(", ")})` : null;
}
