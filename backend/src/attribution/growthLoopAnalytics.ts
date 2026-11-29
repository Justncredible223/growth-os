import { UNKNOWN_SOURCE, isSubjectHash, isV2Row, normalizeChannel } from "./funnelContract.js";

/**
 * "Published content -> customer outcomes" growth loop (2026-09-18),
 * Analytics item 4: pure aggregation over already-fetched rows, kept
 * separate from summary.ts's Supabase queries the same way
 * dailyXFeedPost.ts's computeTodayXPostView is -- easy to unit test
 * without a database, and the honesty rules below (what counts as
 * "unavailable" vs "zero") live in exactly one place.
 *
 * What this can and cannot honestly claim, given what Growth OS actually
 * has access to (see docs/ARCHITECTURE.md's isolation goal -- no DB
 * access into Fillbook):
 *  - "Published content" = content_publications rows with a real
 *    owner-confirmed publication (ownerReportedPublishedAt set) --
 *    see migration 0035's own comment on why row-existence alone isn't
 *    enough (a placeholder row can exist purely to hold a destination
 *    link before anything is published).
 *  - "Attributable visits" = link_clicks, NOT total site traffic --
 *    Growth OS has no visibility into visits that never went through one
 *    of its own tracked links. Labeled explicitly, never called
 *    "visitors."
 *  - The funnel = conversion_events delivered by Fillbook's own sync, v2
 *    rows only (funnelContract.ts), each person counted once per stage at
 *    the earliest time it happened, in the window that time falls in, so a
 *    late or repeated delivery never counts as new.
 *  - Metric definitions (ruling APP-FUNNEL3-1128-REPLY):
 *      Accounts created      every new auth account, confirmed or not:
 *                            "accountsCreated", and the older key "signups".
 *      Registrations         confirmed, non-internal accounts. The primary
 *                            acquisition metric. No payload says whether an
 *                            account is confirmed, so it is unavailable:
 *                            never taken from sign-up rows, never 0.
 *      Activated             first successfully recorded trade: "activated".
 *      Onboarding completed  the checklist, never a trade:
 *                            "onboardingCompleted".
 *      Trialing              trial entitlement active: unavailable.
 *      Paid                  verified paid subscription, no trials or comps:
 *                            unavailable.
 *    "firstPaidConversions" is subscriptions STARTED at checkout: not
 *    reconciled, maybe a trial, never "paid". The keys "signups" and
 *    "firstPaidConversions" stay because installed app builds require them
 *    and label them "Signups" and "First paid"; the attribution note those
 *    builds show says what each one counts. A rate over registrations is
 *    unavailable too: accounts created is not put in its place.
 *    Legacy rows stay stored and are not counted. Their one use: a v2
 *    occurrence is not new when an earlier legacy row has the same subject
 *    hash and stage, so it is left out of the window and the cohort.
 *  - A person's channel is the source on their account-created row. No source is
 *    shown as "Unknown source", never dropped, never added to a channel.
 *  - Unknown is not zero. "not_yet_connected" (no v2 row ever) and
 *    "unknown" (the rows could not be read) carry zeros only because older
 *    app builds require numbers; a connected zero is read next to
 *    lastReceivedAt, because a quiet funnel and a stopped sync look alike.
 *  - "Current active subscriptions", running trials and paid subscriptions
 *    are NOT computed here at all -- billing state lives in Fillbook's own
 *    database and is structurally unavailable to this isolated project.
 *    Never approximated from subscriptions-started counts, which only ever
 *    grow and say nothing about churn.
 *  - "Cost" here is content-production cost (cost_events -- LLM/API
 *    spend), never "ad spend" (this project runs organic-only, no paid
 *    placement exists to spend on). It is not divided by accounts: all
 *    production cost over all accounts is not a marketing figure.
 */

export interface GrowthLoopPublicationRow {
  channel: string;
  /** Null means this row only ever held a destination link, never a real owner-confirmed publication -- see migration 0035's comment. */
  ownerReportedPublishedAt: string | null;
}

export interface GrowthLoopConversionRow {
  eventType: string;
  utmSource: string | null;
  occurredAt: string;
  subjectHash: string | null;
  externalEventId: string | null;
  receivedAt: string | null;
}

export interface GrowthLoopInput {
  windowDays: number;
  /** The end of the window. */
  now: Date;
  publications: GrowthLoopPublicationRow[];
  linkClickCount: number;
  /** Every stored funnel row of any age, or null when the rows could not be read (which is "unknown", not zero). */
  conversions: GrowthLoopConversionRow[] | null;
  contentProductionCostUsd: number;
}

export interface GrowthLoopStageCounts {
  signups: number;
  onboardingCompleted: number;
  activated: number;
  firstPaidConversions: number;
}

export interface GrowthLoopChannelBreakdown extends GrowthLoopStageCounts {
  channel: string;
  publishedContentCount: number;
}

export interface GrowthLoopUnavailable {
  status: "unavailable";
  reason: string;
}

export interface GrowthLoopSummary extends GrowthLoopStageCounts {
  windowDays: number;
  publishedContentCount: number;
  /** Explicitly NOT "visitors" -- see this file's own header comment. */
  trackedLinkClicks: number;
  funnelConnectionStatus: "not_yet_connected" | "connected" | "unknown";
  /** When the newest v2 row arrived; null when not connected or unknown. */
  lastReceivedAt: string | null;
  /** The earliest time any v2 row happened. Anything before it is unknown. */
  reportingSince: string | null;
  /** The counts above that belong to people with no known source. */
  unknownSource: GrowthLoopStageCounts;
  /** Accounts created in the window, confirmed or not ("signups" repeats it for older apps). Null unless connected: unknown, not 0. */
  accountsCreated: number | null;
  primaryAcquisitionMetric: "registrations";
  /** Confirmed, non-internal accounts. */
  registrations: GrowthLoopUnavailable;
  /** First trade within a set time of registering; its base is registrations. */
  firstTradeCohort: GrowthLoopUnavailable;
  contentProductionCostUsd: number;
  /** Always null; the key stays because installed app builds read it. */
  costPerSignup: number | null;
  activeSubscriptions: GrowthLoopUnavailable;
  trialing: GrowthLoopUnavailable;
  paidSubscriptions: GrowthLoopUnavailable;
  subscriptionsStartedNote: string;
  byChannel: GrowthLoopChannelBreakdown[];
  attributionNote: string;
}

/** Installed app builds show this note under their own fixed labels, so it also says what those labels count. */
const ATTRIBUTION_NOTE =
  "Tracked-link clicks measure attributable visits only -- they cannot identify everyone who saw published content or who later visited fillbookhq.com without clicking a tracked link. " +
  'In older app versions, "Signups" means accounts created (confirmed or not, not registrations), and "First paid" or "paid" means subscriptions started, not verified payments.';

const REGISTRATIONS_UNAVAILABLE_REASON =
  "Registrations are confirmed, non-internal accounts. Fillbook does not yet send whether an account is confirmed, so accounts created are not counted as registrations.";
const COHORT_UNAVAILABLE_REASON = "The first-trade rate is measured over confirmed registrations, which are not available yet.";

const BILLING_ISOLATED =
  "Billing/subscription state lives in Fillbook's own database, kept isolated from Growth OS by design (see docs/ARCHITECTURE.md).";
const SUBSCRIPTION_UNAVAILABLE_REASON = `${BILLING_ISOLATED} Not computable here from subscriptions-started counts, which only ever grow and say nothing about later cancellations.`;
const TRIALING_UNAVAILABLE_REASON = `${BILLING_ISOLATED} Fillbook sends no trial entitlement, so running trials are not counted.`;
const PAID_UNAVAILABLE_REASON = `${BILLING_ISOLATED} Fillbook sends no verified payment, so paid subscriptions are not counted.`;
const SUBSCRIPTIONS_STARTED_NOTE = "Subscriptions started at checkout, not reconciled with billing. Some may still be in a trial; none is proof of a payment.";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Allows for a small difference between Fillbook's clock and this one. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const STAGE_KEYS: Readonly<Record<string, keyof GrowthLoopStageCounts>> = {
  signup: "signups",
  activation: "onboardingCompleted",
  first_trade: "activated",
  first_paid: "firstPaidConversions",
};

const noCounts = (): GrowthLoopStageCounts => ({ signups: 0, onboardingCompleted: 0, activated: 0, firstPaidConversions: 0 });

interface Occurrence {
  eventType: string;
  subjectHash: string;
  at: number;
  utmSource: string | null;
}

/** One entry per person and stage, at the earliest time it happened, from v2 rows with a readable time. */
function firstOccurrences(rows: readonly GrowthLoopConversionRow[]): Map<string, Occurrence> {
  const first = new Map<string, Occurrence>();
  for (const row of rows) {
    const at = Date.parse(row.occurredAt);
    if (!isV2Row(row) || !Number.isFinite(at)) continue;
    const key = `${row.eventType}:${row.subjectHash}`;
    const seen = first.get(key);
    if (!seen || at < seen.at) first.set(key, { eventType: row.eventType, subjectHash: row.subjectHash!, at, utmSource: row.utmSource });
  }
  return first;
}

/** The earliest legacy time per person and stage, for the legacy rows that carry a subject hash and a readable time. */
function legacyFirstTimes(rows: readonly GrowthLoopConversionRow[]): Map<string, number> {
  const first = new Map<string, number>();
  for (const row of rows) {
    const at = Date.parse(row.occurredAt);
    if (isV2Row(row) || !isSubjectHash(row.subjectHash) || !Number.isFinite(at)) continue;
    const key = `${row.eventType}:${row.subjectHash}`;
    const seen = first.get(key);
    if (seen === undefined || at < seen) first.set(key, at);
  }
  return first;
}

function latestReceived(rows: readonly GrowthLoopConversionRow[]): string | null {
  let latest: number | null = null;
  for (const row of rows) {
    const t = row.receivedAt && isV2Row(row) ? Date.parse(row.receivedAt) : NaN;
    if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

export function computeGrowthLoopSummary(input: GrowthLoopInput): GrowthLoopSummary {
  const published = input.publications.map((p) => ({ ...p, channel: normalizeChannel(p.channel) ?? UNKNOWN_SOURCE }));
  const publishedContentCount = published.filter((p) => p.ownerReportedPublishedAt !== null).length;

  const rows = input.conversions ?? [];
  const people = firstOccurrences(rows);
  const occurrences = [...people.values()];
  const connected = occurrences.length > 0;

  // Something a legacy row already recorded earlier is not new. It still counts as the sync delivering (connected, since).
  const legacy = legacyFirstTimes(rows);
  const newOccurrences = occurrences.filter((o) => !((legacy.get(`${o.eventType}:${o.subjectHash}`) ?? Infinity) < o.at));

  const now = input.now.getTime();
  const windowStart = now - input.windowDays * DAY_MS;
  const inWindow = newOccurrences.filter((o) => o.at >= windowStart && o.at <= now + CLOCK_SKEW_MS);

  const totals = noCounts();
  const unknownSource = noCounts();
  const channelCounts = new Map<string, GrowthLoopStageCounts>();
  for (const o of inWindow) {
    const stage = STAGE_KEYS[o.eventType]!;
    // The channel comes from the person's account-created row, however old; copies on later rows are not used.
    const channel = normalizeChannel(people.get(`signup:${o.subjectHash}`)?.utmSource ?? null);
    totals[stage]++;
    if (channel === null) unknownSource[stage]++;
    const name = channel ?? UNKNOWN_SOURCE;
    const counts = channelCounts.get(name) ?? noCounts();
    counts[stage]++;
    channelCounts.set(name, counts);
  }

  const channels = new Set<string>([...published.map((p) => p.channel), ...channelCounts.keys()]);
  const byChannel: GrowthLoopChannelBreakdown[] = [...channels]
    // Named channels in order, the unknown row last.
    .sort((a, b) => Number(a === UNKNOWN_SOURCE) - Number(b === UNKNOWN_SOURCE) || a.localeCompare(b))
    .map((channel) => ({
      channel,
      publishedContentCount: published.filter((p) => p.channel === channel && p.ownerReportedPublishedAt !== null).length,
      ...(channelCounts.get(channel) ?? noCounts()),
    }));

  return {
    windowDays: input.windowDays,
    publishedContentCount,
    trackedLinkClicks: input.linkClickCount,
    funnelConnectionStatus: input.conversions === null ? "unknown" : connected ? "connected" : "not_yet_connected",
    lastReceivedAt: latestReceived(rows),
    reportingSince: connected ? new Date(occurrences.reduce((min, o) => Math.min(min, o.at), Infinity)).toISOString() : null,
    ...totals,
    unknownSource,
    accountsCreated: connected && input.conversions !== null ? totals.signups : null,
    primaryAcquisitionMetric: "registrations",
    registrations: { status: "unavailable", reason: REGISTRATIONS_UNAVAILABLE_REASON },
    firstTradeCohort: { status: "unavailable", reason: COHORT_UNAVAILABLE_REASON },
    contentProductionCostUsd: Number(input.contentProductionCostUsd.toFixed(6)),
    costPerSignup: null,
    activeSubscriptions: { status: "unavailable", reason: SUBSCRIPTION_UNAVAILABLE_REASON },
    trialing: { status: "unavailable", reason: TRIALING_UNAVAILABLE_REASON },
    paidSubscriptions: { status: "unavailable", reason: PAID_UNAVAILABLE_REASON },
    subscriptionsStartedNote: SUBSCRIPTIONS_STARTED_NOTE,
    byChannel,
    attributionNote: ATTRIBUTION_NOTE,
  };
}

/**
 * Home's card: the same distinct v2 people as the report, ranked by known source only. "signupsLast7Days" is accounts created
 * (the key installed apps read); registrations are unavailable here as in the report.
 */
export function homeAttribution(summary: GrowthLoopSummary): {
  signupsLast7Days: number;
  accountsCreatedLast7Days: number | null;
  registrations: GrowthLoopUnavailable;
  topSource: string | null;
  funnelConnectionStatus: GrowthLoopSummary["funnelConnectionStatus"];
  lastReceivedAt: string | null;
} {
  const top = summary.byChannel
    .filter((c) => c.channel !== UNKNOWN_SOURCE && c.signups > 0)
    .sort((a, b) => b.signups - a.signups || a.channel.localeCompare(b.channel))[0];
  return {
    signupsLast7Days: summary.signups,
    accountsCreatedLast7Days: summary.accountsCreated,
    registrations: summary.registrations,
    topSource: top?.channel ?? null,
    funnelConnectionStatus: summary.funnelConnectionStatus,
    lastReceivedAt: summary.lastReceivedAt,
  };
}
