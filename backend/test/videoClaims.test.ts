import { describe, it, expect } from "vitest";
import { MOTION_SCENE_PLANS, OFFERED_DAILY_CONCEPT_IDS } from "../src/shortform/motionPlans";
import { SEARCH_TOPICS } from "../src/shortform/youtubeSearchTitles";
import { STRATEGY_HOOKS } from "../src/shortform/afterTheTrade";
import { STALE_VOICE_PARTS } from "../src/shortform/explainers";
import { HELD_FOOTAGE, heldReason } from "../src/shortform/heldPlans";
import { computeScenePlanHash } from "../src/shortform/scenePlan";
import { buildVideoScriptFromScenePlan } from "../src/content/videoScriptWriter";
import { CORRECTED_PLAN_IDS, RETIRED_CAPTION_SENTENCES, retiredVideoProblems } from "../src/video/retiredVideoClaims";
import { resolveMotionScenePlan } from "../scripts/video-factory/motionCatalog";
import { findSuppliedVoice } from "../scripts/video-factory/suppliedVoice";
import { buildMetricoolPackage } from "../src/video/metricoolPackage";

const planOf = (id: string) => MOTION_SCENE_PLANS.find((p) => p.planId === id)!;

/** The claim families removed on 2026-11-28, as they were worded. */
const RETIRED_CLAIMS: RegExp[] = [
  /most(?: prop)? firms/i,
  /(?:funded|prop) account has (?:two|2) limits/i,
  /two limits, not one/i,
  /each account has its own (?:daily )?loss limit/i,
  /profit target is (?:what|the amount)/i,
  /before a payout or a pass/i,
  /never (?:comes?|moves?|goes) (?:back )?down/i,
  /(?:never|doesn't) (?:comes?|moves?|goes) back down/i,
  /never back down/i,
  /floor follows your (?:peak|best balance)/i,
  /floor is set by (?:the|a|an) (?:account's )?(?:own )?peak/i,
];

describe("retired claims (2026-11-28)", () => {
  it("are gone from every plan's words, titles and topics, the hooks and the search descriptions", () => {
    // Evidence claim texts are left out: they quote a recorded app screen and are never drawn or spoken.
    const shown = [
      ...MOTION_SCENE_PLANS.map((p) => `${p.planId}: ${JSON.stringify([p.title, p.topic, p.hook, p.scenes.map((s) => [s.narration, s.headline, s.captionText, s.takeaway, s.cta, s.chart, s.teach])])}`),
      ...MOTION_SCENE_PLANS.map((p) => `${p.planId} captions: ${JSON.stringify({ ...buildVideoScriptFromScenePlan(p), motionScenePlan: null })}`),
      ...STRATEGY_HOOKS.map((h) => JSON.stringify(h)),
      ...SEARCH_TOPICS.map((t) => t.explainer),
    ];
    for (const claim of RETIRED_CLAIMS) expect(shown.filter((t) => claim.test(t)).map((t) => t.slice(0, 80)), String(claim)).toEqual([]);
  });
});

describe("held videos", () => {
  const held = MOTION_SCENE_PLANS.filter((p) => heldReason(p)).map((p) => p.planId);

  it("are exactly the ones whose audio or footage disagrees with the script, and none is offered", () => {
    expect([...held].sort()).toEqual([
      "after-06-drawdown-vs-loss-limit",
      "after-hook-01-drawdown-vs-loss-limit",
      "daily-02-orb-setup",
      "explain-01-copy-trading-risk",
      "explain-06-drawdown-vs-loss-limit",
      "explain-08-edge-score",
      "explain-13-profit-target",
      "explain-18-near-the-target",
      "explain-19-trailing-floor",
      "pilot-20-the-floor-doesnt-come-back-down",
    ]);
    expect(OFFERED_DAILY_CONCEPT_IDS.filter((id) => held.includes(id))).toEqual([]);
    for (const id of Object.keys(HELD_FOOTAGE)) expect(planOf(id), id).toBeDefined();
  });

  it("are refused at render time even with a current script", () => {
    for (const id of held) {
      expect(() => resolveMotionScenePlan(buildVideoScriptFromScenePlan(planOf(id))), id).toThrow(/is held and must not be rendered/);
    }
  });

  it("leave every offered video playing only current recorded parts", () => {
    for (const id of OFFERED_DAILY_CONCEPT_IDS) {
      const p = planOf(id);
      expect(findSuppliedVoice(p.planId, p.scenes.length, undefined, p.voiceParts)?.kind, id).toBe("parts");
      expect(p.voiceParts!.filter((s) => STALE_VOICE_PARTS.includes(s)), id).toEqual([]);
    }
  });
});

describe("videos made before the correction", () => {
  const OLD = "0".repeat(64);

  it("lists only real plans", () => {
    for (const id of CORRECTED_PLAN_IDS) expect(planOf(id), id).toBeDefined();
  });

  it("are flagged by an old plan version, a held plan or a replaced caption sentence", () => {
    expect(retiredVideoProblems({ scenePlanId: "after-19-trailing-floor", scenePlanHash: OLD }, [])).toHaveLength(1);
    const heldPlan = planOf("explain-19-trailing-floor");
    expect(retiredVideoProblems({ scenePlanId: heldPlan.planId, scenePlanHash: computeScenePlanHash(heldPlan) }, [])[0]).toMatch(/is held/);
    expect(retiredVideoProblems(null, [`Intro. ${RETIRED_CAPTION_SENTENCES[0]}, and more.`])).toHaveLength(1);
  });

  it("do not flag a current video, an untouched plan or a video with no plan", () => {
    for (const id of OFFERED_DAILY_CONCEPT_IDS) {
      const v = buildVideoScriptFromScenePlan(planOf(id));
      expect(retiredVideoProblems(v.motionScenePlan!, [v.youtubeDescription, v.tiktokCaption]), id).toEqual([]);
    }
    expect(retiredVideoProblems({ scenePlanId: "after-08-edge-score", scenePlanHash: OLD }, [])).toEqual([]);
    expect(retiredVideoProblems(null, ["Demo data."])).toEqual([]);
  });

  it("fail the posting package, so it reads CHECKS FAILED", () => {
    const pkg = buildMetricoolPackage({
      videoRenderId: "r-1",
      sha256: "a".repeat(64),
      durationSeconds: 20,
      metadata: { youtubeTitle: "T", youtubeDescription: "Demo data.", tiktokCaption: "Demo data.", instagramCaption: null, hashtags: [], disclosureCta: null, youtubeThumbnailConcept: null, pinnedComment: "x" },
      mediaUrl: "https://example.test/v.mp4",
      mediaUrlExpiresAt: "2026-11-29T00:00:00.000Z",
      motionScenePlan: { scenePlanId: "after-19-trailing-floor", scenePlanHash: OLD },
    });
    expect(pkg.checks.filter((c) => !c.ok).map((c) => c.check).join(" ")).toMatch(/accuracy correction, do not post/);
  });
});
