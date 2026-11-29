import { readFileSync } from "node:fs";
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
import { buildMetricoolPackage, metricoolPackageText } from "../src/video/metricoolPackage";
import { buildPostingPlan, type PlanVideo } from "../src/posting/postingPlan";
import { loadPostingPlan } from "../src/posting/postingRepository";
import { describeTodaysVideo } from "../src/video/todaysVideo";
import { listVideoRenderStatuses } from "../src/video/videoStatusHandlers";
import { FakeSupabaseClient, asSupabase } from "./helpers/fakeSupabase";

const planOf = (id: string) => MOTION_SCENE_PLANS.find((p) => p.planId === id)!;

/** The claim families removed on 2026-11-28, as they were worded. */
const RETIRED_CLAIMS: RegExp[] = [
  /most(?: [\w-]+)? firms/i,
  /majority of(?: [\w-]+)? firms/i,
  /(?:funded|prop) account has (?:two|2) limits/i,
  /two limits, not one/i,
  /(?:two|2) limits at once/i,
  /own buffer, loss limit and target/i,
  /each account has its own (?:daily )?loss limit/i,
  /profit target is (?:what|the amount)/i,
  /before a payout or a pass/i,
  /never (?:comes?|moves?|goes) (?:back )?down/i,
  /(?:never|doesn't) (?:comes?|moves?|goes) back down/i,
  /never back down/i,
  /(?:can't|cannot|won't|will not|does not|never) (?:come|move|go|drop|fall)s? (?:back )?down/i,
  /(?:only|always) (?:moves?|goes) up\b/i,
  /floor follows your (?:peak|best balance)/i,
  /floor is set by (?:the|a|an) (?:account's )?(?:own )?peak/i,
  /(?:many|some)(?: [\w-]+)? firms cap/i,
  /consistency (?:rule|cap) (?:caps|limits) (?:how much|one day)/i,
  /rule caps how much of the total profit/i,
  /every firm writes/i,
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
      "explain-02-consistency-rule",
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

describe("a retired video is never offered as next to post", () => {
  const NOW = new Date("2026-11-29T20:00:00Z"); // 13:00 Arizona
  const video = (id: string, readyAt: string, extra: Partial<PlanVideo> = {}): PlanVideo => ({ campaignAssetId: id, videoRenderId: `r-${id}`, title: id, readyAt, posts: [], ...extra });
  const tiktok = (postedAt: string): PlanVideo["posts"] => [{ platform: "tiktok", url: "https://tiktok.com/x", postedAt }];

  it("is left out of the slot, the backlog and carry-over", () => {
    const plan = buildPostingPlan(
      [
        video("old", "2026-11-20T00:00:00Z", { retired: true }),
        video("partly", "2026-11-21T00:00:00Z", { retired: true, posts: tiktok("2026-11-27T20:00:00Z") }),
        video("fresh", "2026-11-28T00:00:00Z"),
        video("old-2", "2026-11-28T01:00:00Z", { retired: true }),
      ],
      NOW,
    );
    expect(plan.slots[0]!.video?.campaignAssetId).toBe("fresh");
    expect(plan.backlog).toBe(0);
    expect(plan.carryOver).toEqual([]);
  });

  it("leaves today's slot empty when it already went out today and is not posted everywhere", () => {
    const plan = buildPostingPlan([video("today", "2026-11-28T00:00:00Z", { retired: true, posts: tiktok("2026-11-29T19:00:00Z") }), video("fresh", "2026-11-28T00:00:00Z")], NOW);
    expect(plan.slots[0]).toMatchObject({ status: "empty", video: null, remaining: [] });
    expect(plan.backlog).toBe(1);
  });

  it("is recognised from the stored script when the plan is loaded, using the newest version", async () => {
    const script = (id: string) => buildVideoScriptFromScenePlan(planOf(id));
    const current = script("after-19-trailing-floor");
    const old = { ...current, motionScenePlan: { scenePlanId: "after-19-trailing-floor", scenePlanHash: "0".repeat(64) } };
    const render = (n: number) => ({ id: `r-${n}`, campaign_asset_id: `a-${n}`, status: "ready", created_at: `2026-11-2${n}T00:00:00Z`, updated_at: `2026-11-2${n}T00:00:00Z` });
    const fake = new FakeSupabaseClient({
      video_renders: [render(1), render(2)],
      campaign_assets: [],
      video_posts: [],
      content_versions: [
        { campaign_asset_id: "a-1", version: 1, metadata: { videoScript: old } },
        { campaign_asset_id: "a-2", version: 1, metadata: { videoScript: old } },
        { campaign_asset_id: "a-2", version: 2, metadata: { videoScript: current } },
      ],
    });
    const plan = await loadPostingPlan(asSupabase(fake), NOW);
    expect(plan.slots[0]!.video?.campaignAssetId).toBe("a-2");
    expect(plan.backlog).toBe(0);
  });

  it("makes Home's card say not to post it", () => {
    const card = describeTodaysVideo({
      pendingTitles: [],
      latest: { thesis: "x", status: "approved", createdAt: "2026-11-27T00:00:00Z" },
      render: { status: "ready", error: null },
      platformsPosted: [],
      retired: true,
      startOfToday: "2026-11-29T07:00:00Z",
    });
    expect(card).toMatchObject({ state: "none", headline: "Do not post this video" });
  });
});

describe("the consistency sentence", () => {
  const APPROVED = "Some prop firm accounts have consistency rules that limit how much of your total profit can come from a single trading day.";

  it("replaces the old family in the explainer's narration and topic and in the search description", () => {
    const explainer = planOf("explain-02-consistency-rule");
    expect(explainer.scenes[3]!.narration).toBe(APPROVED);
    expect(explainer.topic).toBe(APPROVED);
    expect(SEARCH_TOPICS.find((t) => t.id === "consistency")!.explainer).toBe(APPROVED);
    expect(planOf("pilot-4-best-day-blocks-payout").scenes[2]!.narration).toContain(APPROVED);
    expect(planOf("pilot-4-best-day-blocks-payout--b").scenes[2]!.narration).toContain(APPROVED);
  });

  it("holds the explainer for its old recording but keeps the cut that never plays it", () => {
    expect(heldReason(planOf("explain-02-consistency-rule"))).toMatch(/explain-02-consistency-rule-4/);
    expect(heldReason(planOf("after-hook-04-consistency-rule"))).toBeNull();
    expect(OFFERED_DAILY_CONCEPT_IDS).toContain("after-hook-04-consistency-rule");
  });

  it("flags older videos by plan version and by either old description sentence", () => {
    for (const id of ["explain-02-consistency-rule", "after-hook-04-consistency-rule", "pilot-4-best-day-blocks-payout", "pilot-4-best-day-blocks-payout--b"]) {
      expect(retiredVideoProblems({ scenePlanId: id, scenePlanHash: "0".repeat(64) }, []).length, id).toBeGreaterThan(0);
    }
    for (const old of ["Many prop firms cap how much of your total profit a single day can make. More.", "Some firms cap how much profit one day can hold. Check yours."]) {
      expect(retiredVideoProblems(null, [old]), old).toHaveLength(1);
    }
  });
});

describe("Video Status, where a video can be downloaded by hand", () => {
  const NOTICE = "Retired — contains outdated claims. Do not publish.";
  const current = buildVideoScriptFromScenePlan(planOf("after-19-trailing-floor"));
  const old = { ...current, motionScenePlan: { scenePlanId: "after-19-trailing-floor", scenePlanHash: "0".repeat(64) } };
  const render = (n: number, status = "ready") => ({ id: `r-${n}`, campaign_asset_id: `a-${n}`, status, storage_path: `p-${n}.mp4`, thumbnail_path: null, error: "left over", created_at: `2026-11-2${n}T00:00:00Z`, updated_at: `2026-11-2${n}T00:00:00Z` });
  const withStorage = (fake: FakeSupabaseClient) =>
    Object.assign(asSupabase(fake), { storage: { from: () => ({ createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://example.test/${path}` }, error: null }) }) } });

  it("carries the exact notice on a retired ready video, also where the installed app reads it, and keeps the link", async () => {
    const fake = new FakeSupabaseClient({
      video_renders: [render(1), render(2), render(3, "failed")],
      content_versions: [
        { campaign_asset_id: "a-1", version: 1, metadata: { videoScript: old } },
        { campaign_asset_id: "a-2", version: 1, metadata: { videoScript: old } },
        { campaign_asset_id: "a-2", version: 2, metadata: { videoScript: current } },
        { campaign_asset_id: "a-3", version: 1, metadata: { videoScript: old } },
      ],
      campaign_assets: [],
      video_posts: [],
    });
    const byId = new Map((await listVideoRenderStatuses(withStorage(fake))).map((i) => [i.id, i]));
    expect(byId.get("r-1")).toMatchObject({ retiredNotice: NOTICE, error: NOTICE, downloadUrl: "https://example.test/p-1.mp4" });
    expect(byId.get("r-2")).toMatchObject({ retiredNotice: null, error: null, downloadUrl: "https://example.test/p-2.mp4" });
    expect(byId.get("r-3")).toMatchObject({ retiredNotice: null, error: "left over" });
  });

  it("gives no download link when the scripts cannot be read, rather than one with no notice", async () => {
    const fake = new FakeSupabaseClient({ video_renders: [render(1)], campaign_assets: [], video_posts: [] });
    const client = withStorage(fake);
    const from = client.from.bind(client);
    const failing = { select: () => failing, in: () => failing, order: async () => ({ data: null, error: { message: "boom" } }) };
    Object.assign(client, { from: (table: string) => (table === "content_versions" ? failing : from(table as never)) });
    const [item] = await listVideoRenderStatuses(client);
    expect(item).toMatchObject({ downloadUrl: null, retiredNotice: null });
  });

  it("puts the notice in the copied Metricool package, which carries a media link", () => {
    const pkg = buildMetricoolPackage({
      videoRenderId: "r-1",
      sha256: "a".repeat(64),
      durationSeconds: 20,
      metadata: { youtubeTitle: "T", youtubeDescription: "Demo data.", tiktokCaption: "Demo data.", instagramCaption: null, hashtags: [], disclosureCta: null, youtubeThumbnailConcept: null, pinnedComment: "x" },
      mediaUrl: "https://example.test/v.mp4",
      mediaUrlExpiresAt: "2026-11-29T00:00:00.000Z",
      motionScenePlan: old.motionScenePlan,
    });
    expect(metricoolPackageText(pkg)).toContain(`CHECKS FAILED, do not queue: ${NOTICE}`);
  });
});

describe("the after-19 title", () => {
  it("does not promise the beats its cut leaves out", () => {
    expect(planOf("after-19-trailing-floor").title).toBe("After the trade: trailing drawdown and your distance to the floor");
  });
});

describe("payout and profitability claims (ruling 1128-C D1)", () => {
  const unqualified = /block(?:s|ed)?(?: [\w-]+){0,3} payouts?\b|payout blocker|payout still at risk|hold up a payout|before (?:you request )?a payout\b[^"]*cap|blocks profitable/i;

  it("appear in no catalog plan or search description", () => {
    const texts = [
      ...MOTION_SCENE_PLANS.map((p) => `${p.planId}: ${JSON.stringify([p.title, p.topic, p.hook, p.scenes.map((s) => [s.narration, s.headline, s.captionText, s.takeaway, s.cta, s.teach])])}`),
      JSON.stringify(SEARCH_TOPICS),
    ];
    expect(texts.filter((t) => unqualified.test(t))).toEqual([]);
  });

  it("matches the wording that was removed", () => {
    for (const old of ["Your best day can block your payout.", "The payout blocker", "Health score 80. Payout still at risk.", "The rule that blocks profitable traders from payouts."]) {
      expect(old).toMatch(unqualified);
    }
  });
});

describe("payout claims in the source text (ruling 1128-C D1)", () => {
  const files = [
    "src/shortform/pilots.ts", "src/shortform/explainers.ts", "src/shortform/afterTheTrade.ts", "src/shortform/storyPilotsMore.ts",
    "src/shortform/youtubeSearchTitles.ts", "src/inbound/inboundResponseWriter.ts", "src/content/fillbookShowcase.ts",
  ];
  const removed = /block(?:s|ed)?(?: [\w-]+){0,3} payouts?\b|holds? the payout|get that payout|payout math flipped|know exactly how far your payout|payout still at risk|payout blocker|blocks profitable|how to pass a prop firm/i;

  it("matches the removed wording", () => {
    for (const old of ["Your best day can block your payout.", "A rule that blocks payouts.", "The rule that blocks your payout", "One unmet check holds the payout."]) {
      expect(old).toMatch(removed);
    }
  });

  it("are gone from catalog text, descriptions and writer prompts", () => {
    expect(files.filter((f) => removed.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  it("keeps the softened consistency videos in the consistency search topic", () => {
    const consistency = SEARCH_TOPICS.find((s) => s.id === "consistency")!;
    for (const id of ["pilot-4-best-day-blocks-payout", "pilot-4-best-day-blocks-payout--b", "pilot-4-best-day-blocks-payout--c"]) {
      const p = planOf(id);
      expect(`${p.title} ${p.topic} ${p.hook}`.toLowerCase(), id).toMatch(consistency.match);
    }
  });

  it("marks an old description of a softened video as retired", () => {
    expect(retiredVideoProblems(null, ["Your best day can block your payout. #PropFirm"])).toHaveLength(1);
  });
});
