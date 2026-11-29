import { recordStepFailures } from "../src/jobs/stepFailures.js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { errorMessage } from "../src/lib/errorMessage.js";
import { getServiceClient } from "../src/lib/supabaseClient.js";
import { constantTimeEquals } from "../src/lib/requireAppAuth.js";
import { SignalGraph } from "../src/signals/signalGraph.js";
import { SupabaseSignalRepository } from "../src/signals/supabaseSignalRepository.js";
import { createXSignalAdapter } from "../src/signals/adapters/xAdapter.js";
import { retiredStepSkip } from "../src/retiredSteps.js";
import { RunScopedXReads } from "../src/signals/adapters/runScopedXReads.js";
import { SupabaseIngestionCursorStore } from "../src/signals/adapters/ingestionCursorStore.js";
import { ingestXMentions, X_MENTION_CURSOR_SOURCE } from "../src/signals/adapters/xIngestion.js";
import { ingestInboundMentions, INBOUND_CURSOR_SOURCE } from "../src/inbound/inboundIngestion.js";
import { ingestInboundYoutubeComments } from "../src/inbound/inboundYoutubeIngestion.js";
import { SupabaseInboundRepository } from "../src/inbound/supabaseInboundRepository.js";
import { findCreatorIdByHandle } from "../src/creators/supabaseCreatorRepository.js";
import { recordSyncAttempt, recordSyncSuccess, recordSyncFailure } from "../src/lib/integrationHealth.js";
import { runProspectingSearch } from "../src/prospecting/prospectingSearch.js";
import { SupabaseProspectingRepository } from "../src/prospecting/supabaseProspectingRepository.js";
import { prospectingRunExtras } from "../src/prospecting/prospectingRunDeps.js";
import { runPartnershipDiscoveryStep } from "../src/partnerships/discovery.js";
import { reconcileVideoRenders, sweepStuckVideoRenderDispatches } from "../src/video/videoRenderReconciliation.js";
import { runDailyChartCardRequests } from "../src/video/dailyChartCardRequests.js";
import { expireStuckCampaignRuns } from "../src/video/campaignRunSweep.js";
import { motionRequestedToday } from "../src/video/dailyLimit.js";
import { loadReviewHolds } from "../src/video/reviewHeldConcepts.js";
import { withRefillLock } from "../src/video/refillLock.js";
import { linkRefillAttempt, reserveRefillAttempt } from "../src/video/refillAttempts.js";
import { enqueueMotionConceptRequest } from "../src/opportunities/requestMotionConcept.js";
import { listMotionConcepts } from "../scripts/video-factory/motionCatalog.js";
import { motionConceptStates } from "./run-campaign.js";
import { createYoutubeCommentAdapter } from "../src/signals/adapters/youtubeAdapter.js";
import { extractYoutubeVideoId } from "../src/video/youtubeUrl.js";
import { isMissingPostingTables, saveOwnTweets, syncYoutubeStats } from "../src/posting/postingRepository.js";
import { recordXOwnedReadCostEvent } from "../src/cost/costTracking.js";
import { loadOwnPostsSyncState, runOwnPostsStep } from "../src/posting/ownPostsRefresh.js";
import { reconcilePostedDrafts, supabaseReconcileDeps } from "../src/content/xFeedPostReconcile.js";
import { SupabaseXFeedPostRunRepository } from "../src/content/xFeedPostRunRepository.js";
import { runFollowerSnapshotStep } from "../src/posting/followerSnapshots.js";
import { runWeeklyDigestStep } from "../src/posting/weeklyDigest.js";
import { runEngagementAutoFill } from "../src/engagement/engagementAutoFill.js";
import { AUTOFILL_HEALTH_KEY } from "../src/engagement/engagementHandlers.js";

interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

async function runStep(step: string, fn: () => Promise<string>): Promise<StepResult> {
  try {
    return { step, ok: true, detail: await fn() };
  } catch (err) {
    return { step, ok: false, detail: errorMessage(err) };
  }
}

export interface StepGroups {
  x: boolean;
  partnerships: boolean;
  videoReconciliation: boolean;
  youtubeComments: boolean;
  /** Results tracking (2026-09-25): YouTube stats for posted videos, and the account's own X replies with their views. */
  results: boolean;
}

/**
 * Pure query-string -> step-group decision, pulled out of the handler so
 * it's directly unit-testable (see test/growthPulseStepGroups.test.ts)
 * without needing a real VercelRequest/VercelResponse. See this file's
 * main doc comment for why this is flag-driven rather than wall-clock
 * inference: the caller (.github/workflows/growth-pulse.yml) already knows
 * exactly which scheduled slot it is, so it passes that directly instead
 * of this endpoint re-deriving the same fact from `now`. No flags present
 * at all -- e.g. a bare manual POST while debugging -- runs every group.
 */
export function resolveStepGroups(query: Record<string, unknown>): StepGroups {
  const isTrue = (v: unknown) => v === "1" || v === "true";
  const anyFlagPresent = ["x", "partnerships", "videoReconciliation", "youtubeComments", "results"].some((k) => k in query);
  return {
    x: !anyFlagPresent || isTrue(query.x),
    // discovery.ts's own SCHEDULED_CADENCE_DAYS=7 gate means most of these
    // daily calls are a cheap no-op anyway (see discovery.ts's doc
    // comment), so it's fine to fire on the same 3x/day slots as X rather
    // than needing a schedule slot of its own.
    partnerships: !anyFlagPresent || isTrue(query.partnerships),
    // Own flag, own step, own try/catch -- shares this endpoint's 3x/day
    // schedule with X purely for cron-slot economy (see the implementation
    // plan's isolation section); a bug here can never throw into
    // x_mentions/x_inbound/x_prospecting or vice versa.
    videoReconciliation: !anyFlagPresent || isTrue(query.videoReconciliation),
    // Same own-flag/own-try-catch isolation as videoReconciliation above.
    // Riding the same 3x/day slots as X is fine here too -- each video's
    // own per-video cursor (see inboundYoutubeIngestion.ts) means a run
    // only ever fetches genuinely new comments, so there's no reason to
    // poll more or less often than the rest of this endpoint already does.
    youtubeComments: !anyFlagPresent || isTrue(query.youtubeComments),
    // Own flag and own try/catch like the rest; cheap (one X read of ~60 own tweets, one YouTube videos.list call).
    results: !anyFlagPresent || isTrue(query.results),
  };
}

/**
 * The higher-than-1x/day companion to daily-pipeline.ts, covering X's
 * more-frequent workflows. Deliberately ONE file/serverless function (not
 * split further) -- this project was found to already be sitting exactly
 * AT Vercel Hobby's 12-function cap with the existing 12 files (one slot
 * freed by folding the former api/cost-summary.ts into
 * api/summary.ts?view=cost -- see that file's doc comment). Adding a
 * separate function per workflow would have silently re-broken the cap
 * the same way docs/PROGRESS_LEDGER.md's Phase 15 already documents once
 * (a build that succeeds but then fails at "Deploying outputs..." with no
 * further log line).
 *
 * Which step-groups run is controlled by explicit query-string flags
 * (`?x=1`, `?partnerships=1`) set by the CALLER
 * (.github/workflows/growth-pulse.yml), not inferred from wall-clock time
 * inside this handler. That's a deliberate choice over "guess which
 * schedule window `now` is nearest to": GitHub Actions cron triggers are
 * already explicit UTC times -- the workflow file is the one place that
 * already has to know exactly which invocation is which, so passing that
 * as an explicit flag avoids a second, fuzzier inference of the same fact
 * (and the DST/off-by-an-hour edge cases that inference would otherwise
 * need re-solving here). If NO flag is present at all, every step group
 * runs -- this is the manual "run now" behavior (e.g. calling this
 * endpoint by hand while debugging), matching how daily-pipeline.ts's own
 * steps always all run.
 *
 * Every step is independently try/caught, same pattern as
 * daily-pipeline.ts: one source failing (an expired token, a rate limit)
 * never blocks the others.
 *
 * Reddit inbound/prospecting used to run from this same endpoint but were
 * removed (2026-09-06): Reddit closed self-service app registration and
 * no credentials were ever obtained -- see docs/CODE_REVIEW_HANDOFF.md's
 * history for the prior "code-complete, credentials pending" state this
 * replaced.
 *
 * Called 3x/day by Vercel Cron (backend/vercel.json; moved from .github/workflows/growth-pulse.yml 2026-10-12,
 * which is now the manual "Run workflow" trigger). Same auth contract
 * as daily-pipeline.ts: GET or POST with `Authorization: Bearer
 * <CRON_SECRET>`.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    res.status(500).json({ error: "CRON_SECRET is not configured on the server" });
    return;
  }
  if (!req.headers.authorization || !constantTimeEquals(req.headers.authorization, `Bearer ${cronSecret}`)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const {
    x: runX,
    partnerships: runPartnerships,
    videoReconciliation: runVideoReconciliation,
    youtubeComments: runYoutubeComments,
    results: runResults,
  } = resolveStepGroups(req.query as Record<string, unknown>);

  const client = getServiceClient();
  const now = new Date();
  const signalGraph = new SignalGraph(new SupabaseSignalRepository(client));
  const cursorStore = new SupabaseIngestionCursorStore(client);
  const results: StepResult[] = [];

  // One X adapter and one set of paid reads for the whole run (see RunScopedXReads): the account's user id is looked
  // up once and the mentions are fetched once for both x_mentions and x_inbound, each keeping its own cursor.
  // Built lazily inside the step that needs it so a missing X credential is still reported by that step.
  let xReads: RunScopedXReads | null = null;
  const getXReads = (): RunScopedXReads => {
    // Only the live consumers' cursors are listed: the shared request is bounded by the OLDEST of them, so a retired
    // x_mentions step whose cursor no longer advances must not be in this list (it would pin every run's request to
    // its stale cursor and re-read the same mentions each time).
    const mentionCursorSources = [INBOUND_CURSOR_SOURCE, ...(retiredStepSkip("x_mentions") ? [] : [X_MENTION_CURSOR_SOURCE])];
    xReads ??= new RunScopedXReads(createXSignalAdapter(client), cursorStore, mentionCursorSources);
    return xReads;
  };

  // Connection warm-up (2026-09-13): three separate scheduled runs in a row
  // (2026-09-12T22:00, plus the 2026-09-13T01:00 slot GitHub's own
  // scheduler silently skipped, then the manual catch-up run at 05:50) all
  // saw x_mentions/x_inbound -- always the FIRST real DB queries this
  // handler makes -- fail with a Supabase "Gateway Timeout", while every
  // later step in the exact same request (prospecting, partnerships, video
  // reconciliation) succeeded on the same client. That's the signature of
  // a cold connection/pooler warm-up cost landing on whichever query
  // happens to go first, not a real data problem -- a throwaway query here
  // absorbs that cost before the steps that actually matter run. Swallowed
  // on failure: if even this one times out, x_mentions/x_inbound below
  // will surface their own real errors exactly as before, unblocked.
  try {
    await client.from("system_settings").select("paused").eq("id", true).maybeSingle();
  } catch {
    // Best-effort only -- see comment above.
  }

  if (runX) {
    results.push(
      await runStep("x_mentions", async () => {
        // Retired (see src/retiredSteps.ts): checked before the X adapter is even built, so no paid read is made.
        const retired = retiredStepSkip("x_mentions");
        if (retired) return retired;
        const reads = getXReads();
        const userId = await reads.resolveOwnUserId();
        const signals = await ingestXMentions(reads, signalGraph, cursorStore, userId);
        return `${signals.length} ingested`;
      }),
    );
    results.push(
      await runStep("x_inbound", async () => {
        await recordSyncAttempt(client, "x_inbound");
        try {
          const reads = getXReads();
          const userId = await reads.resolveOwnUserId();
          const repo = new SupabaseInboundRepository(client);
          const prospectingRepo = new SupabaseProspectingRepository(client);
          const result = await ingestInboundMentions(
            {
              adapter: reads,
              repo,
              findCreatorIdByHandle: (handle) => findCreatorIdByHandle(client, handle),
              hasProspectingOutreach: (authorExternalId) => prospectingRepo.hasPriorOutreach("x", authorExternalId),
            },
            cursorStore,
            userId,
          );
          if (result.truncated) {
            // P0 2026-11-15: never lose mentions silently; a sync that hit its page cap shows as a failure in Health.
            await recordSyncFailure(client, "x_inbound", `more than 250 mentions arrived since the last sync; ${result.inserted} new were stored but the oldest were not read`);
          } else {
            await recordSyncSuccess(client, "x_inbound", `${result.inserted} new, ${result.skippedExisting} already tracked`);
          }
          return `${result.inserted} new inbound (${result.fetched} fetched, ${result.skippedExisting} already tracked)`;
        } catch (err) {
          await recordSyncFailure(client, "x_inbound", errorMessage(err));
          throw err;
        }
      }),
    );
    results.push(
      await runStep("x_prospecting", async () => {
        await recordSyncAttempt(client, "prospecting");
        try {
          const adapter = getXReads().adapter;
          const repo = new SupabaseProspectingRepository(client);
          const result = await runProspectingSearch({
            adapter,
            repo,
            client,
            ...prospectingRunExtras(client),
            now,
          });
          if (result.skipped) {
            // A deliberate skip (budget/queue-capacity gate) is not a
            // failure -- still counts as a successful sync attempt so
            // Health doesn't flag it as broken.
            await recordSyncSuccess(client, "prospecting", `skipped -- ${result.skipReason}`);
            // A skipped run reads nothing and screens nothing.
            return `skipped -- ${result.skipReason}; X reads: 0 posts $0.000; LLM: 0 calls`;
          }
          if ("stoppedReason" in result && result.stoppedReason === "cost_not_recorded") {
            // P0 (ChatGPT 2026-11-15): a search that could not save its cost stopped itself; record it as a failure so Health shows it.
            await recordSyncFailure(client, "prospecting", "search stopped: an X search cost could not be recorded, so the daily budget could not be checked");
          } else {
            await recordSyncSuccess(client, "prospecting", `${result.newCandidates} new, ${result.postsRead} read`);
          }
          return `${result.newCandidates} new (${result.excludedAsSpam} excluded as spam, ${result.excludedAsIrrelevant} as off-topic, ${result.selectableBefore ?? "?"} already selectable); X reads: ${result.postsRead} posts $${result.costUsd.toFixed(3)}; LLM: ${"screenChecks" in result ? result.screenChecks : 0} screening calls (cost in prospecting_llm_call events); topics: ${result.topicsSearched.join(", ")}`;
        } catch (err) {
          await recordSyncFailure(client, "prospecting", errorMessage(err));
          throw err;
        }
      }),
    );
  }

  if (runPartnerships) {
    results.push(
      await runStep("partnerships_discovery", async () => {
        const retired = retiredStepSkip("partnerships_discovery");
        if (retired) return retired;
        let adapter = null;
        try {
          adapter = getXReads().adapter;
        } catch {
          // X credentials not configured -- discovery still runs against
          // existing-records sources (creators/prospecting/inbound) only.
        }
        const result = await runPartnershipDiscoveryStep({
          client,
          adapter,
          triggeredBy: "scheduled",
          now,
          isPaused: async () => {
            const { data } = await client.from("system_settings").select("paused").eq("id", true).single();
            return data?.paused ?? false;
          },
        });
        return `${result.status}: ${result.newCandidates} new (sources: ${result.sourcesSearched.join(", ") || "none"}, $${result.costUsd.toFixed(4)})${result.skipReason ? ` -- ${result.skipReason}` : ""}`;
      }),
    );
  }

  if (runVideoReconciliation) {
    results.push(await runStep("video_render_reconciliation", () => reconcileVideoRenders(client)));
    // Own step, own try/catch -- see sweepStuckVideoRenderDispatches's own
    // doc comment for what this recovers from. process.env access here
    // (rather than threading a key through) mirrors getServiceClient()'s
    // own pattern just above; that call already having succeeded means
    // this env var is set.
    results.push(
      await runStep("video_render_dispatch_sweep", () => sweepStuckVideoRenderDispatches(process.env.SUPABASE_SERVICE_ROLE_KEY as string)),
    );
    // A draft run that never finished (a dead dispatch, a killed job) would hold its concept and the day's one request forever;
    // after 25 minutes with no update it is marked failed so the refill below can try again. See campaignRunSweep.ts.
    results.push(await runStep("campaign_run_sweep", () => expireStuckCampaignRuns(client)));
    // PAUSED 2026-11-28 (owner): the automatic request below is retired in src/retiredSteps.ts. When it is on, it:
    // Keeps a few chart cards waiting in Approvals (owner request 2026-10-01). It only queues drafts; approving, and so
    // rendering, stays the owner's action. Bounded: Tuesdays and Fridays only (two a week), one request a day, at most 1 waiting at once, each concept requested once, a blocked script not requested again, at most three automatic attempts a day.
    results.push(
      await runStep("chart_card_requests", async () => {
        const retired = retiredStepSkip("chart_card_requests");
        if (retired) return retired;
        return runDailyChartCardRequests({
          isPaused: async () => {
            const { data } = await client.from("system_settings").select("paused").eq("id", true).maybeSingle();
            return Boolean((data as { paused?: boolean } | null)?.paused);
          },
          now: () => now,
          states: () => motionConceptStates(client),
          requestedToday: () => motionRequestedToday(client),
          reviewHolds: () => loadReviewHolds(client, now),
          withLock: (work) => withRefillLock(client, work),
          reserveAttempt: (conceptId) => reserveRefillAttempt(client, conceptId, now),
          request: async (conceptId, attemptId) => {
            const concept = listMotionConcepts().find((c) => c.id === conceptId);
            if (!concept) throw new Error(`unknown concept ${conceptId}`);
            const queued = await enqueueMotionConceptRequest(client, concept, (opportunityId) => linkRefillAttempt(client, attemptId, { opportunityId }));
            // Best-effort: the run is already queued, and the opportunity link above still marks it as automatic.
            await linkRefillAttempt(client, attemptId, { opportunityId: queued.opportunityId, campaignRunRequestId: queued.campaignRunRequestId }).catch(() => {});
            return queued;
          },
        });
      }),
    );
  }

  if (runYoutubeComments) {
    // Engage tab "ready to go" fill (docs/ENGAGEMENT_ASSISTANT.md): discovers YouTube videos, pre-drafts comment
    // options for the owner's review queue, and purges the 30-day YouTube cache. Discover and draft ONLY: it never
    // posts, likes or follows anything. Never throws (runEngagementAutoFill turns every failure into a summary line),
    // so it cannot fail the pulse or the comment-monitoring step below.
    results.push(
      await runStep("engagement_autofill", async () => {
        const retired = retiredStepSkip("engagement_autofill");
        if (retired) return retired;
        const fill = await runEngagementAutoFill(client, {
          now: () => now,
          isPaused: async () => {
            const { data } = await client.from("system_settings").select("paused").eq("id", true).maybeSingle();
            return Boolean((data as { paused?: boolean } | null)?.paused);
          },
        });
        try {
          await recordSyncAttempt(client, AUTOFILL_HEALTH_KEY);
          if (fill.summary.startsWith("failed")) await recordSyncFailure(client, AUTOFILL_HEALTH_KEY, fill.summary);
          else await recordSyncSuccess(client, AUTOFILL_HEALTH_KEY, fill.summary);
        } catch {
          // Health bookkeeping is best-effort.
        }
        return fill.summary;
      }),
    );
    results.push(
      await runStep("youtube_comments", async () => {
        // Not configured is a real, expected state (the owner hasn't
        // created a Google Cloud API key yet) -- reported as a clear
        // skip, not a step failure that'd show up as red in Health.
        let adapter;
        try {
          adapter = createYoutubeCommentAdapter();
        } catch {
          return "skipped -- YOUTUBE_API_KEY not configured";
        }

        const { data: rows, error } = await client
          .from("video_renders")
          .select("published_url")
          .eq("status", "ready")
          .not("published_url", "is", null);
        if (error) throw error;

        // Links saved through the posting plan (video_posts) outlive the render row, so poll those too.
        const { data: postRows, error: postError } = await client.from("video_posts").select("external_id").eq("platform", "youtube_shorts").not("external_id", "is", null);
        if (postError) throw postError;
        const videoIds = [
          ...new Set([
            ...((rows ?? []) as Array<{ published_url: string | null }>)
              .map((r) => (r.published_url ? extractYoutubeVideoId(r.published_url) : null))
              .filter((id): id is string => id !== null),
            ...((postRows ?? []) as Array<{ external_id: string }>).map((r) => r.external_id),
          ]),
        ];
        if (videoIds.length === 0) return "0 videos with a recorded YouTube URL to poll";

        // P2 2026-11-15: YouTube gets its own Health row, so a broken sync no longer looks like an empty queue.
        await recordSyncAttempt(client, "youtube_comments");
        const repo = new SupabaseInboundRepository(client);
        let totalFetched = 0;
        let totalInserted = 0;
        const truncatedVideos: string[] = [];
        try {
          for (const videoId of videoIds) {
            const result = await ingestInboundYoutubeComments({ adapter, repo }, cursorStore, videoId, now);
            totalFetched += result.fetched;
            totalInserted += result.inserted;
            if (result.truncated) truncatedVideos.push(videoId);
          }
        } catch (err) {
          await recordSyncFailure(client, "youtube_comments", errorMessage(err));
          throw err;
        }
        const summary = `${totalInserted} new inbound across ${videoIds.length} video(s) (${totalFetched} fetched)`;
        // A video that got more than 250 comments since the last run: stored what was read, and the step fails so it shows in the log.
        if (truncatedVideos.length > 0) {
          const message = `${summary}; stopped at the page cap with older comments unread on: ${truncatedVideos.join(", ")}`;
          await recordSyncFailure(client, "youtube_comments", message);
          throw new Error(message);
        }
        await recordSyncSuccess(client, "youtube_comments", summary);
        return summary;
      }),
    );
  }

  if (runResults) {
    results.push(
      await runStep("youtube_stats", async () => {
        const apiKey = process.env.YOUTUBE_API_KEY;
        if (!apiKey) return "skipped -- YOUTUBE_API_KEY not configured";
        try {
          return await syncYoutubeStats(client, apiKey, fetch, now);
        } catch (err) {
          if (isMissingPostingTables(err)) return "skipped -- migration 0043 not applied yet";
          throw err;
        }
      }),
    );
    results.push(
      await runStep("x_own_posts", async () => {
        // Checked first so a missing table never spends an X read.
        const { error: tableError } = await client.from("x_own_posts").select("tweet_id").limit(1);
        if (tableError && isMissingPostingTables(new Error(`x_own_posts: ${tableError.message} ${tableError.code ?? ""}`))) return "skipped -- migration 0043 not applied yet";
        // Every pulse slot (3 a day) at the full read since 2026-10-16 (src/posting/ownPostsRefresh.ts: the cadence and
        // size are settings there). A manual run can pass ?forceOwnPosts=1 to read regardless of the cadence.
        const force = req.query.forceOwnPosts === "1" || req.query.forceOwnPosts === "true";
        const state = await loadOwnPostsSyncState(client, now);
        return runOwnPostsStep({
          state,
          now,
          force,
          // Resolved lazily: a skipped run makes no X call at all, not even the user-id lookup.
          fetchOwnTweets: async (maxResults) => {
            const reads = getXReads();
            return reads.adapter.fetchOwnTweets(await reads.resolveOwnUserId(now), maxResults, now);
          },
          recordCost: (n) => recordXOwnedReadCostEvent(client, n, { endpoint: "users/tweets", purpose: "results_tracking" }),
          save: (tweets) => saveOwnTweets(client, tweets, now),
        });
      }),
    );
    results.push(
      await runStep("x_post_reconcile", async () => {
        // Which of the last few days' drafts actually went out: matched against the own tweets the step above just saved (no X call, no cost).
        // The owner's Mark posted stays as a correction; this only ever adds a posted mark on a clear text match.
        const { error: tableError } = await client.from("x_own_posts").select("tweet_id").limit(1);
        if (tableError) return "skipped -- x_own_posts not available";
        const out = await reconcilePostedDrafts(supabaseReconcileDeps(client, new SupabaseXFeedPostRunRepository(client)), now);
        return `checked ${out.checked} unposted draft(s), marked ${out.matched} as posted${out.markedDates.length ? ` (${out.markedDates.join(", ")})` : ""}`;
      }),
    );
    results.push(
      await runStep("x_followers", async () =>
        // Daily follower count (migration 0053). The numbers ride on the /users/me call other steps already make, and a
        // day that already has a row makes no X call at all.
        runFollowerSnapshotStep({
          client,
          now,
          fetchProfile: async () => {
            const reads = getXReads();
            const p = await reads.resolveOwnProfile(now);
            return { followers: p.followers, following: p.following, tweetCount: p.tweetCount };
          },
        }),
      ),
    );
    results.push(
      // Mondays only: lines the daily follower counts up against what was posted and writes ONE plain-language note to
      // Notifications (src/posting/weeklyDigest.ts). Reads only tables this run already filled; makes no X call.
      await runStep("x_weekly_review", async () => runWeeklyDigestStep(client, now)),
    );
  }

  await recordStepFailures(client, "growth-pulse", results);
  const allOk = results.every((r) => r.ok);
  res.status(allOk ? 200 : 207).json({
    results,
    ranGroups: { x: runX, partnerships: runPartnerships, videoReconciliation: runVideoReconciliation, youtubeComments: runYoutubeComments, results: runResults },
  });
}
