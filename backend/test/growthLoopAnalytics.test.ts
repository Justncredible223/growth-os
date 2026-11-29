import { describe, it, expect } from "vitest";
import { computeGrowthLoopSummary, homeAttribution, type GrowthLoopConversionRow, type GrowthLoopInput } from "../src/attribution/growthLoopAnalytics";
import { UNKNOWN_SOURCE, normalizeChannel } from "../src/attribution/funnelContract";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString();
/** A synthetic subject hash: 64 hex characters, one per fixture person. */
const person = (n: number): string => n.toString(16).padStart(64, "0");

function row(eventType: string, n: number, ageDays: number, utmSource: string | null = null, over: Partial<GrowthLoopConversionRow> = {}): GrowthLoopConversionRow {
  return { eventType, utmSource, occurredAt: daysAgo(ageDays), subjectHash: person(n), externalEventId: `${eventType}:${person(n)}`, receivedAt: daysAgo(ageDays), ...over };
}

const base: GrowthLoopInput = { windowDays: 7, now: NOW, publications: [], linkClickCount: 0, conversions: [], contentProductionCostUsd: 0 };
const summarize = (conversions: GrowthLoopConversionRow[] | null, over: Partial<GrowthLoopInput> = {}) => computeGrowthLoopSummary({ ...base, conversions, ...over });
const counts = (s: ReturnType<typeof summarize>) => [s.signups, s.onboardingCompleted, s.activated, s.firstPaidConversions];

describe("computeGrowthLoopSummary", () => {
  it("counts only publications with a real owner-confirmed timestamp, not placeholder rows holding just a destination link", () => {
    const result = summarize([], {
      publications: [
        { channel: "x", ownerReportedPublishedAt: "2026-11-25T00:00:00Z" },
        { channel: "youtube", ownerReportedPublishedAt: null },
      ],
    });
    expect(result.publishedContentCount).toBe(1);
  });

  it("keeps accounts created, onboarding, first trade and subscriptions started apart", () => {
    const result = summarize([
      row("signup", 1, 3), row("signup", 2, 3), row("signup", 3, 3), row("signup", 4, 3),
      row("activation", 1, 2), row("activation", 2, 2), row("activation", 3, 2),
      row("first_trade", 1, 1), row("first_trade", 2, 1),
      row("first_paid", 1, 1),
    ]);
    expect(counts(result)).toEqual([4, 3, 2, 1]);
  });

  it("never counts onboarding as activated", () => {
    const result = summarize([row("signup", 1, 2), row("activation", 1, 1)]);
    expect(result.onboardingCompleted).toBe(1);
    expect(result.activated).toBe(0);
  });

  it("reports accounts created and never calls them registrations", () => {
    const result = summarize([row("signup", 1, 3), row("signup", 2, 2), row("first_trade", 1, 1)]);
    expect(result.accountsCreated).toBe(2);
    expect(result.primaryAcquisitionMetric).toBe("registrations");
    expect(result.registrations).toEqual({ status: "unavailable", reason: expect.stringMatching(/confirmed/) });
    expect(homeAttribution(result)).toMatchObject({ signupsLast7Days: 2, accountsCreatedLast7Days: 2, registrations: { status: "unavailable" } });
  });

  it("gives no registration, trial, paid or registration-rate figure in any state, not even 0", () => {
    for (const conversions of [null, [], [row("signup", 1, 30)], [row("signup", 1, 1), row("first_paid", 1, 1)]]) {
      const result = summarize(conversions);
      for (const metric of [result.registrations, result.trialing, result.paidSubscriptions, result.firstTradeCohort]) {
        expect(Object.keys(metric).sort()).toEqual(["reason", "status"]);
        expect(metric.status).toBe("unavailable");
      }
    }
  });

  it("gives accounts created only when connected: unknown is not 0, a quiet connected window is", () => {
    expect(summarize(null).accountsCreated).toBeNull();
    expect(summarize([]).accountsCreated).toBeNull();
    expect(summarize([row("signup", 1, 30)]).accountsCreated).toBe(0);
    expect(homeAttribution(summarize(null)).accountsCreatedLast7Days).toBeNull();
  });

  it("tells older app builds what their Signups and paid labels count", () => {
    const note = summarize([]).attributionNote;
    expect(note).toMatch(/"Signups" means accounts created/);
    expect(note).toMatch(/subscriptions started, not verified payments/);
  });

  it("never calls a subscription started trialing or paid", () => {
    const result = summarize([row("first_paid", 1, 1)]);
    expect(result.firstPaidConversions).toBe(1);
    expect(result.trialing.status).toBe("unavailable");
    expect(result.paidSubscriptions.status).toBe("unavailable");
    expect(result.activeSubscriptions.status).toBe("unavailable");
    expect(result.activeSubscriptions.reason).toContain("isolated");
    expect(result.subscriptionsStartedNote).toMatch(/not reconciled/);
    expect(result.subscriptionsStartedNote).toMatch(/trial/);
  });

  it("labels link clicks explicitly, never as 'visitors'", () => {
    const result = summarize([], { linkClickCount: 42 });
    expect(result.trackedLinkClicks).toBe(42);
    expect(result.attributionNote.toLowerCase()).toContain("attributable visits only");
  });

  it("passes through windowDays, rounds the cost and never turns it into a cost per signup", () => {
    const result = summarize([row("signup", 1, 1)], { windowDays: 30, contentProductionCostUsd: 1.23456789 });
    expect(result.windowDays).toBe(30);
    expect(result.contentProductionCostUsd).toBe(1.234568);
    expect(result.costPerSignup).toBeNull();
  });

  it("keeps every key older app builds require", () => {
    const result = summarize([]);
    for (const key of ["windowDays", "publishedContentCount", "trackedLinkClicks", "funnelConnectionStatus", "signups", "activated", "firstPaidConversions", "contentProductionCostUsd", "costPerSignup", "activeSubscriptions", "byChannel", "attributionNote"]) {
      expect(result, key).toHaveProperty(key);
    }
  });

  it("never exposes a subject hash or an event id", () => {
    const result = summarize([row("signup", 1, 10, "x"), row("first_trade", 1, 9)]);
    expect(JSON.stringify(result)).not.toContain(person(1));
    expect(JSON.stringify(homeAttribution(result))).not.toContain(person(1));
  });
});

describe("what a legacy row already recorded is not new", () => {
  const legacy = (eventType: string, n: number, ageDays: number) => row(eventType, n, ageDays, "x", { externalEventId: `legacy-${eventType}-${n}-${ageDays}` });

  it("leaves a v2 occurrence out when an earlier legacy row has the same person and stage", () => {
    const result = summarize([legacy("signup", 1, 40), row("signup", 1, 2, "x"), row("signup", 2, 2, "x")]);
    expect(result.signups).toBe(1);
    expect(result.byChannel).toMatchObject([{ channel: "x", signups: 1 }]);
    expect(homeAttribution(result).signupsLast7Days).toBe(1);
  });

  it("counts it when the legacy row is for another stage or person, is later, or has the same time", () => {
    const result = summarize([
      legacy("signup", 1, 40), row("first_trade", 1, 2),
      legacy("signup", 9, 40), row("signup", 2, 2),
      row("signup", 3, 3), legacy("signup", 3, 1),
      row("signup", 4, 2), legacy("signup", 4, 2),
    ]);
    expect(counts(result)).toEqual([3, 0, 1, 0]);
  });

  it("never adds a legacy row to a total", () => {
    const result = summarize([legacy("signup", 1, 40), row("signup", 1, 20), legacy("first_trade", 5, 2)]);
    expect(counts(result)).toEqual([0, 0, 0, 0]);
    expect(result.funnelConnectionStatus).toBe("connected");
  });
});

describe("unknown is not zero", () => {
  it("is not connected until a v2 row exists, even with legacy rows stored", () => {
    const legacy = [
      row("signup", 1, 1, "x", { externalEventId: "8d0f6f0e-0000-4000-8000-000000000001" }),
      row("signup", 2, 1, "x", { externalEventId: null, subjectHash: null }),
    ];
    const result = summarize(legacy);
    expect(result.funnelConnectionStatus).toBe("not_yet_connected");
    expect(result.signups).toBe(0);
    expect(result.lastReceivedAt).toBeNull();
    expect(result.reportingSince).toBeNull();
  });

  it("is connected with a zero window, and says when something last arrived and since when it counts", () => {
    const result = summarize([row("signup", 1, 40), row("signup", 2, 20, null, { receivedAt: daysAgo(19) })]);
    expect(result.funnelConnectionStatus).toBe("connected");
    expect(result.signups).toBe(0);
    expect(result.lastReceivedAt).toBe(daysAgo(19));
    expect(result.reportingSince).toBe(daysAgo(40));
  });

  it("says unknown when the rows could not be read", () => {
    const result = summarize(null);
    expect(result.funnelConnectionStatus).toBe("unknown");
    expect(result.lastReceivedAt).toBeNull();
    expect(homeAttribution(result)).toMatchObject({ funnelConnectionStatus: "unknown", topSource: null });
  });
});

describe("what is counted", () => {
  it("ignores unknown event types and inconsistent rows, which never become registrations", () => {
    const result = summarize([
      row("trial_started", 1, 1),
      row("paid", 2, 1),
      // The id names another stage than the row.
      row("signup", 3, 1, null, { externalEventId: `first_trade:${person(3)}` }),
      // The id belongs to another person.
      row("signup", 4, 1, null, { externalEventId: `signup:${person(5)}` }),
      // A raw id where the hash should be.
      row("signup", 6, 1, null, { subjectHash: "user-123", externalEventId: "signup:user-123" }),
      row("signup", 7, 1, null, { occurredAt: "not a date" }),
    ]);
    expect(counts(result)).toEqual([0, 0, 0, 0]);
    expect(result.byChannel).toEqual([]);
  });

  it("counts a repeated person and stage once", () => {
    const once = row("signup", 1, 3, "x");
    const result = summarize([once, once, row("signup", 1, 1, "x"), row("first_paid", 1, 2), row("first_paid", 1, 1)]);
    expect(result.signups).toBe(1);
    expect(result.firstPaidConversions).toBe(1);
  });

  it("files an event under the time it happened, so a late delivery or a repeat does not raise this period", () => {
    const result = summarize([
      row("signup", 1, 30, "x", { receivedAt: daysAgo(0) }),
      // A re-subscribe delivered again with a new time: the first one is what counts.
      row("first_paid", 1, 20),
      row("first_paid", 1, 1),
      // Beyond the end of the window.
      row("signup", 2, -3),
    ]);
    expect(counts(result)).toEqual([0, 0, 0, 0]);
  });
});

describe("channels", () => {
  it("takes the channel from the person's sign-up row, however old, not from later rows", () => {
    const result = summarize([row("signup", 1, 30, "youtube"), row("first_trade", 1, 1, "x"), row("signup", 2, 2, "x")]);
    expect(result.byChannel.find((c) => c.channel === "youtube")).toMatchObject({ signups: 0, activated: 1 });
    expect(result.byChannel.find((c) => c.channel === "x")).toMatchObject({ signups: 1, activated: 0 });
  });

  it("shows people with no source, or no sign-up row, in their own row, so the rows add up to the totals", () => {
    const result = summarize([row("signup", 1, 2, "x"), row("signup", 2, 2, null), row("signup", 3, 2, "direct"), row("first_trade", 4, 1, "x")]);
    const unknown = result.byChannel.at(-1)!;
    expect(unknown).toMatchObject({ channel: UNKNOWN_SOURCE, signups: 2, activated: 1 });
    expect(result.unknownSource).toEqual({ signups: 2, onboardingCompleted: 0, activated: 1, firstPaidConversions: 0 });
    expect(result.byChannel.reduce((n, c) => n + c.signups, 0)).toBe(result.signups);
    expect(result.byChannel.find((c) => c.channel === "x")).toMatchObject({ signups: 1, activated: 0 });
  });

  it("merges publications and sources by lower case and short code", () => {
    const result = summarize([row("signup", 1, 2, "yt"), row("signup", 2, 2, "YouTube")], { publications: [{ channel: "youtube", ownerReportedPublishedAt: "t" }] });
    expect(result.byChannel).toEqual([{ channel: "youtube", publishedContentCount: 1, signups: 2, onboardingCompleted: 0, activated: 0, firstPaidConversions: 0 }]);
    expect(["yt", "tt", "li", "ig", "dc", "em", "rd"].map(normalizeChannel)).toEqual(["youtube", "tiktok", "linkedin", "instagram", "discord", "email", "reddit"]);
    expect([null, "", "  ", "direct", "Unknown"].map(normalizeChannel)).toEqual([null, null, null, null, null]);
    expect(normalizeChannel("constructor")).toBe("constructor");
  });

  it("ranks Home's top source from the same people, never the unknown row", () => {
    const result = summarize([row("signup", 1, 2), row("signup", 2, 2), row("signup", 3, 2, "google"), row("signup", 3, 1, "google"), row("signup", 4, 30, "x")]);
    expect(homeAttribution(result)).toMatchObject({ signupsLast7Days: 3, topSource: "google", funnelConnectionStatus: "connected" });
  });
});
