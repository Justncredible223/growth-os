/**
 * The daily posting plan and the X reply-visibility check (owner request 2026-09-25). Pure functions: no I/O, so the
 * slot assignment and the alert threshold are fully testable. Data loading lives in postingRepository.ts.
 *
 * The owner posts one rendered video a day (2026-10-04, matching the one-new-video-a-day limit in dailyLimit.ts) to TikTok,
 * YouTube Shorts and Instagram Reels, at one fixed Arizona time. It was 3 a day at 6:30am, 12pm and 5:30pm until then.
 */

export const POSTING_PLATFORMS = ["tiktok", "youtube_shorts", "instagram"] as const;
export type PostingPlatform = (typeof POSTING_PLATFORMS)[number];

/** Slot times, America/Phoenix (no daylight saving, so a fixed UTC-7 offset is exact all year). */
export const POSTING_SLOT_TIMES = ["12:00"] as const;
const PHOENIX_OFFSET_MS = -7 * 60 * 60 * 1000;

export interface PlanPost {
  platform: PostingPlatform;
  url: string;
  postedAt: string;
}

export interface PlanVideo {
  campaignAssetId: string;
  videoRenderId: string | null;
  title: string;
  readyAt: string;
  posts: PlanPost[];
  /** Made before an accuracy correction (retiredVideoClaims.ts): never offered as something to post. */
  retired?: boolean;
}

/** "waiting" (P0 2026-11-15): everything allowed is posted, but a platform is still blocked (YouTube's 48-hour rule). Never "done". */
export type SlotStatus = "done" | "waiting" | "due" | "upcoming" | "empty";

export interface PlanSlot {
  time: (typeof POSTING_SLOT_TIMES)[number];
  startsAt: string;
  status: SlotStatus;
  video: PlanVideo | null;
  /** Platforms still to post for this slot's video. */
  remaining: PostingPlatform[];
  /** Platforms not posted yet that may not be posted now (YouTube while the 48-hour rule blocks it). */
  blocked: PostingPlatform[];
}

/** A video first posted on an earlier day and not posted everywhere yet (P0 2026-11-15). It stays actionable until it is. */
export interface CarryOverVideo {
  video: PlanVideo;
  remaining: PostingPlatform[];
  blocked: PostingPlatform[];
}

export interface PostingPlan {
  /** Today's date in Arizona, YYYY-MM-DD. */
  date: string;
  slots: PlanSlot[];
  /** Ready videos not posted anywhere yet, beyond today's slots. */
  backlog: number;
  /** Partly posted videos from earlier days that are not in today's slot, oldest first post first. */
  carryOver: CarryOverVideo[];
  /** When YouTube may be posted to again (ISO), or null when it may be posted now. See YOUTUBE_MIN_HOURS_BETWEEN_POSTS. */
  youtubeNextAt: string | null;
}

/**
 * One YouTube Short per 48 hours (owner rule, 2026-10-17): 31 near-identical Shorts in four weeks were getting 0-2 views. While a
 * YouTube post is younger than this, YouTube is left out of the plan's remaining platforms and a new YouTube link is refused.
 * TikTok and Instagram are not limited.
 */
export const YOUTUBE_MIN_HOURS_BETWEEN_POSTS = 48;

/** "Sat, Oct 19, 12:05 PM" in Arizona time, for messages the owner reads. */
export function phoenixLabel(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/Phoenix", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** The instant YouTube may be posted to again after a post at `lastYoutubePostAt`, or null when that is already past (or there was none). */
export function youtubeNextAllowedAt(lastYoutubePostAt: string | null, now: Date): string | null {
  if (!lastYoutubePostAt) return null;
  const next = Date.parse(lastYoutubePostAt) + YOUTUBE_MIN_HOURS_BETWEEN_POSTS * 3_600_000;
  return Number.isFinite(next) && next > now.getTime() ? new Date(next).toISOString() : null;
}

/** YYYY-MM-DD for an instant, in Arizona. */
export function phoenixDate(at: Date): string {
  return new Date(at.getTime() + PHOENIX_OFFSET_MS).toISOString().slice(0, 10);
}

/** The UTC instant of an Arizona wall-clock time on an Arizona date. */
export function phoenixInstant(date: string, time: string): Date {
  return new Date(new Date(`${date}T${time}:00Z`).getTime() - PHOENIX_OFFSET_MS);
}

function remainingPlatforms(video: PlanVideo, youtubeBlocked: boolean): PostingPlatform[] {
  const done = new Set(video.posts.map((p) => p.platform));
  return POSTING_PLATFORMS.filter((p) => !done.has(p) && !(youtubeBlocked && p === "youtube_shorts"));
}

function blockedPlatforms(video: PlanVideo, youtubeBlocked: boolean): PostingPlatform[] {
  return youtubeBlocked && !video.posts.some((p) => p.platform === "youtube_shorts") ? ["youtube_shorts"] : [];
}

const postedEverywhere = (v: PlanVideo): boolean => POSTING_PLATFORMS.every((pl) => v.posts.some((p) => p.platform === pl));

/** A partly posted video keeps coming back for this many days after its first post, then it is left alone (old history). */
export const CARRY_OVER_DAYS = 7;

/**
 * Fills today's slot(s) (one a day now). Videos first posted today keep the slots, in the order they went out. Then (P0 2026-11-15,
 * ChatGPT) a video first posted on an earlier day that still has a platform it may be posted to now, oldest first post first; then
 * ready videos not posted anywhere yet, oldest first. Partly posted videos from earlier days that don't get the slot are listed in
 * carryOver so their remaining platforms stay one tap away, until every platform is posted or CARRY_OVER_DAYS have passed.
 * A retired video is left out of the queue, the backlog and carryOver. One first posted today and not posted everywhere leaves
 * today's slot empty rather than putting a second video in it.
 */
export function buildPostingPlan(videos: PlanVideo[], now: Date = new Date(), lastYoutubePostAt: string | null = null): PostingPlan {
  const date = phoenixDate(now);
  const youtubeNextAt = youtubeNextAllowedAt(lastYoutubePostAt, now);
  const firstPostDate = (v: PlanVideo) => (v.posts.length ? phoenixDate(new Date(v.posts.map((p) => p.postedAt).sort()[0]!)) : null);

  const firstPostAt = (v: PlanVideo) => v.posts.map((p) => p.postedAt).sort()[0]!;
  const youtubeBlocked = youtubeNextAt !== null;
  const carryCutoff = new Date(now.getTime() - CARRY_OVER_DAYS * 24 * 3_600_000).toISOString();

  const startedToday = videos.filter((v) => firstPostDate(v) === date).sort((a, b) => firstPostAt(a).localeCompare(firstPostAt(b)));
  const unfinishedEarlier = videos
    .filter((v) => !v.retired && v.posts.length > 0 && firstPostDate(v)! < date && !postedEverywhere(v) && firstPostAt(v) >= carryCutoff)
    .sort((a, b) => firstPostAt(a).localeCompare(firstPostAt(b)));
  const actionableEarlier = unfinishedEarlier.filter((v) => remainingPlatforms(v, youtubeBlocked).length > 0);
  const waiting = videos.filter((v) => !v.retired && v.posts.length === 0).sort((a, b) => a.readyAt.localeCompare(b.readyAt));
  // A retired video that went out today still used today: it is shown only when there is nothing left to post for it.
  const shownToday = startedToday.filter((v) => !v.retired || postedEverywhere(v));
  const todayUsedByRetired = startedToday.length > 0 && shownToday.length === 0;
  const queue = todayUsedByRetired ? [] : [...shownToday, ...actionableEarlier, ...waiting];

  const slots: PlanSlot[] = POSTING_SLOT_TIMES.map((time, i) => {
    const startsAt = phoenixInstant(date, time);
    const video = queue[i] ?? null;
    const remaining = video ? remainingPlatforms(video, youtubeBlocked) : [];
    const blocked = video ? blockedPlatforms(video, youtubeBlocked) : [];
    const status: SlotStatus = !video ? "empty" : remaining.length === 0 ? (blocked.length > 0 ? "waiting" : "done") : now >= startsAt ? "due" : "upcoming";
    return { time, startsAt: startsAt.toISOString(), status, video, remaining, blocked };
  });

  const inSlots = new Set(slots.map((s) => s.video?.campaignAssetId).filter(Boolean));
  const carryOver: CarryOverVideo[] = unfinishedEarlier
    .filter((v) => !inSlots.has(v.campaignAssetId))
    .map((v) => ({ video: v, remaining: remainingPlatforms(v, youtubeBlocked), blocked: blockedPlatforms(v, youtubeBlocked) }));
  const waitingInSlots = waiting.filter((v) => inSlots.has(v.campaignAssetId)).length;

  return { date, slots, backlog: waiting.length - waitingInSlots, carryOver, youtubeNextAt };
}

export interface ReplyViewSample {
  createdAt: Date;
  impressions: number | null;
}

export interface ReplyVisibility {
  status: "ok" | "dropped" | "not_enough_data";
  /** Median views of replies 12h-3d old: long enough to have settled, recent enough to show a change. */
  recentMedian: number | null;
  recentCount: number;
  /** Median views of replies 3-21 days old, the account's own normal. */
  baselineMedian: number | null;
  baselineCount: number;
}

const HOUR_MS = 60 * 60 * 1000;
/** Recent replies at or below this share of the normal median count as a drop. */
export const VISIBILITY_DROP_RATIO = 0.4;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Flags a reply-visibility drop: X hiding the account's replies shows up as views collapsing against the account's
 * own normal (2026-09-24: replies went from 3-23 views to 1-4). Needs 3 recent and 5 baseline replies to judge.
 */
export function assessReplyVisibility(replies: ReplyViewSample[], now: Date = new Date()): ReplyVisibility {
  const ageHours = (r: ReplyViewSample) => (now.getTime() - r.createdAt.getTime()) / HOUR_MS;
  const withViews = replies.filter((r) => r.impressions !== null);
  const recent = withViews.filter((r) => ageHours(r) >= 12 && ageHours(r) < 72).map((r) => r.impressions!);
  const baseline = withViews.filter((r) => ageHours(r) >= 72 && ageHours(r) < 21 * 24).map((r) => r.impressions!);
  const recentMedian = median(recent);
  const baselineMedian = median(baseline);
  const enough = recent.length >= 3 && baseline.length >= 5 && baselineMedian !== null && baselineMedian > 0;
  return {
    status: !enough ? "not_enough_data" : recentMedian! <= baselineMedian! * VISIBILITY_DROP_RATIO ? "dropped" : "ok",
    recentMedian,
    recentCount: recent.length,
    baselineMedian,
    baselineCount: baseline.length,
  };
}
