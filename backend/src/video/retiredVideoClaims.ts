import type { SupabaseClient } from "@supabase/supabase-js";
import { heldReason } from "../shortform/heldPlans.js";
import { MOTION_SCENE_PLANS } from "../shortform/motionPlans.js";
import { computeScenePlanHash } from "../shortform/scenePlan.js";

/**
 * Marks videos made before the 2026-11-28 accuracy corrections as unsuitable for posting. Used by:
 *   the posting package (metricoolPackage.ts), whose failed check reads "CHECKS FAILED, do not queue";
 *   the posting plan (postingRepository.ts) and Home's video card (todaysVideo.ts), which never offer such a video as next to post;
 *   the YouTube and TikTok draft jobs (youtubePublishJob.ts, tiktokPublishJob.ts), which fail before any upload;
 *   Video Status (videoStatusHandlers.ts and the Android screen), where a download by hand stays possible and carries
 *   RETIRED_VIDEO_NOTICE.
 * Nothing stored is changed or deleted.
 */

/** Shown wherever a retired video can still be downloaded by hand. The wording is fixed (ruling APP-FUNNEL3-1128-REPLY). */
export const RETIRED_VIDEO_NOTICE = "Retired — contains outdated claims. Do not publish.";

/** Plans whose picture or sound was corrected: a video made from any other version of one of these still carries the old claim. */
export const CORRECTED_PLAN_IDS: readonly string[] = [
  "pilot-4-best-day-blocks-payout",
  "pilot-4-best-day-blocks-payout--b",
  "pilot-4-best-day-blocks-payout--c",
  "pilot-9-payout-countdown",
  "explain-16-payout-pace",
  "pilot-19-story-a",
  "pilot-20-story-a",
  "pilot-20-the-floor-doesnt-come-back-down",
  "pilot-21-story-a",
  "fresh-05-below-the-floor",
  "explain-01-copy-trading-risk",
  "explain-02-consistency-rule",
  "explain-06-drawdown-vs-loss-limit",
  "explain-13-profit-target",
  "explain-18-near-the-target",
  "explain-19-trailing-floor",
  "explain-25-two-limits",
  "after-01-copy-trading-risk",
  "after-06-drawdown-vs-loss-limit",
  "after-19-trailing-floor",
  "after-hook-01-drawdown-vs-loss-limit",
  "after-hook-04-consistency-rule",
];

/** Description sentences that were replaced. Stored captions are not rewritten, so an older one may still carry them. */
export const RETIRED_CAPTION_SENTENCES: readonly string[] = [
  "Each prop account has its own buffer, loss limit and target",
  "A prop account has two numbers before the first trade: the room above the drawdown floor",
  "A payout depends on several requirements at once, such as the profit target",
  "A trailing drawdown floor follows your best balance",
  "A trailing floor is set by the account's own peak",
  "A prop account can have two limits at once",
  "Many prop firms cap how much of your total profit a single day can make",
  "Some firms cap how much profit one day can hold",
  "One profitable day can put an account over a consistency cap",
  "A consistency cap can hold up a payout even when the account is profitable",
  "An account can look healthy and still be over a consistency cap",
  "Your Best Day Can Block Your Payout",
  "The Consistency Rule That Blocks Profitable Traders",
  "Healthy Account, Payout Still at Risk",
  "Your best day can block your payout",
  "Healthy account. Payout still at risk",
  "Health score 80. Payout still at risk",
  "The rule that blocks profitable traders",
  "one unmet check holds the payout",
  "One unmet check holds the payout",
  "Payout at risk from 1 day",
  "1 big profit day. Payout at risk",
  "the day payout math flipped",
  "129 trading days to payout.",
  "still short of the payout",
  "How to pass a prop firm evaluation",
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

/** The plan reference stored with a video's script (content_versions.metadata), or null when there is none. */
export function storedPlanRef(rawMetadata: unknown): StoredPlanRef | null {
  const ref = (rawMetadata as { videoScript?: { motionScenePlan?: Partial<StoredPlanRef> | null } } | null)?.videoScript?.motionScenePlan;
  return ref && typeof ref.scenePlanId === "string" && typeof ref.scenePlanHash === "string" ? { scenePlanId: ref.scenePlanId, scenePlanHash: ref.scenePlanHash } : null;
}

/** retiredVideoProblems for a stored script: its plan reference and whichever captions it has. */
export function storedVideoProblems(rawMetadata: unknown): string[] {
  const script = (rawMetadata as { videoScript?: Record<string, unknown> | null } | null)?.videoScript;
  const captions = [script?.tiktokCaption, script?.youtubeTitle, script?.youtubeDescription, script?.instagramCaption].filter((c): c is string => typeof c === "string");
  return retiredVideoProblems(storedPlanRef(rawMetadata), captions);
}

/** The asset ids among `assetIds` whose latest stored script must not be posted. Throws when the scripts cannot be read. */
export async function loadRetiredAssetIds(client: SupabaseClient, assetIds: string[]): Promise<Set<string>> {
  const retired = new Set<string>();
  if (assetIds.length === 0) return retired;
  const { data, error } = await client.from("content_versions").select("campaign_asset_id, metadata, version").in("campaign_asset_id", assetIds).order("version", { ascending: false });
  if (error) throw new Error(`Accuracy check: script lookup failed: ${error.message}`);
  const seen = new Set<string>();
  for (const row of (data ?? []) as Array<{ campaign_asset_id: string; metadata: unknown }>) {
    // Newest version first: only the first row per asset counts.
    if (seen.has(row.campaign_asset_id)) continue;
    seen.add(row.campaign_asset_id);
    if (storedVideoProblems(row.metadata).length > 0) retired.add(row.campaign_asset_id);
  }
  return retired;
}
