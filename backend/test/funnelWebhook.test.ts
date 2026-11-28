/**
 * The Fillbook funnel webhook against synthetic payloads (contract v2, 2026-11-28): the real handler, parser, recorder and
 * report, over an in-memory table that enforces migration 0035's unique (source, external_event_id) index. No real data.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

type Row = Record<string, any>;

const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, any>>, insertFailures: 0, readFails: false, pagesRead: 0 }));

function fakeClient() {
  return {
    from(table: string) {
      if (table !== "conversion_events") throw new Error(`unexpected table ${table}`);
      const filters: Array<[string, unknown]> = [];
      const query = {
        insert: async (row: Row) => {
          if (db.insertFailures > 0) {
            db.insertFailures--;
            return { error: { code: "08006", message: "connection reset" } };
          }
          if (row.external_event_id && db.rows.some((r) => r.source === row.source && r.external_event_id === row.external_event_id)) {
            return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
          }
          db.rows.push({ id: String(db.rows.length).padStart(8, "0"), received_at: new Date().toISOString(), ...row });
          return { error: null };
        },
        select: () => query,
        eq: (column: string, value: unknown) => (filters.push([column, value]), query),
        order: () => query,
        range: async (from: number, to: number) => {
          db.pagesRead++;
          if (db.readFails) return { data: null, error: { message: "timeout" } };
          return { data: db.rows.filter((r) => filters.every(([c, v]) => r[c] === v)).slice(from, to + 1), error: null };
        },
      };
      return query;
    },
  };
}

vi.mock("../src/lib/supabaseClient.js", () => ({ getServiceClient: () => fakeClient() }));

const handler = (await import("../api/ingest")).default;
const { loadFunnelRows } = await import("../src/attribution/funnelRows");
const { computeGrowthLoopSummary } = await import("../src/attribution/growthLoopAnalytics");
const { v2EventId } = await import("../src/attribution/funnelContract");

const NOW = new Date();
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString();
/** Fillbook's own subject hash (its growthOsSync.ts computeSubjectHash), over synthetic values only. */
const subjectHash = (userId: string): string => createHmac("sha256", "synthetic-fixture-secret").update(userId).digest("hex");
const ADA = subjectHash("synthetic-user-ada");

const v2 = (eventType: "signup" | "activation" | "first_trade" | "first_paid", hash = ADA, over: Row = {}): Row => ({
  event_type: eventType,
  external_event_id: `${eventType}:${hash}`,
  subject_hash: hash,
  utm_source: eventType === "signup" ? "x" : null,
  utm_medium: null,
  utm_campaign: null,
  utm_content: null,
  event_touch_utm_source: null,
  event_touch_utm_medium: null,
  event_touch_utm_campaign: null,
  event_touch_utm_content: null,
  referral_code: null,
  occurred_at: daysAgo(1),
  ...over,
});

async function post(body: unknown): Promise<{ status: number; body: any }> {
  const out = { status: 0, body: undefined as any };
  const res: any = { status: (s: number) => ((out.status = s), res), json: (b: unknown) => ((out.body = b), res) };
  await handler({ method: "POST", headers: { authorization: "Bearer synthetic-webhook-secret" }, query: { source: "fillbook_signup" }, body } as any, res);
  return out;
}

async function report() {
  return computeGrowthLoopSummary({ windowDays: 7, now: new Date(), publications: [], linkClickCount: 0, contentProductionCostUsd: 0, conversions: await loadFunnelRows(fakeClient() as never) });
}

describe("Fillbook funnel webhook, synthetic payloads", () => {
  const originalSecret = process.env.FILLBOOK_WEBHOOK_SECRET;
  beforeEach(() => {
    process.env.FILLBOOK_WEBHOOK_SECRET = "synthetic-webhook-secret";
    db.rows.length = 0;
    db.insertFailures = 0;
    db.readFails = false;
    db.pagesRead = 0;
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.FILLBOOK_WEBHOOK_SECRET = originalSecret;
    vi.restoreAllMocks();
  });

  it("builds the same dedup id from the same person and stage, the vector both repositories share", () => {
    expect(ADA).toBe("2589cbd18d7cb5794eef8ddf2cdfc4cec42ff734a1e84bd4668b6b5960173843");
    expect(v2EventId("signup", ADA)).toBe(`signup:${ADA}`);
    expect(subjectHash("synthetic-user-ada")).toBe(ADA);
    expect(ADA).not.toContain("synthetic-user-ada");
  });

  it("records the four stages once each and reports them apart", async () => {
    for (const stage of ["signup", "activation", "first_trade", "first_paid"] as const) {
      expect((await post(v2(stage))).body).toEqual({ recorded: true, inserted: true });
    }
    const s = await report();
    expect([s.signups, s.onboardingCompleted, s.activated, s.firstPaidConversions]).toEqual([1, 1, 1, 1]);
    expect(s.byChannel).toEqual([{ channel: "x", publishedContentCount: 0, signups: 1, onboardingCompleted: 1, activated: 1, firstPaidConversions: 1 }]);
  });

  it("treats a retry, a rerun, a second browser and a re-subscribe as duplicates", async () => {
    await post(v2("signup"));
    for (const again of [v2("signup"), v2("signup", ADA, { utm_source: "google" }), v2("signup", ADA, { occurred_at: daysAgo(0) })]) {
      expect(await post(again)).toEqual({ status: 200, body: { recorded: true, inserted: false } });
    }
    await post(v2("first_paid"));
    expect((await post(v2("first_paid", ADA, { occurred_at: daysAgo(0) }))).body.inserted).toBe(false);
    expect(db.rows).toHaveLength(2);
    expect((await report()).signups).toBe(1);
  });

  it("refuses an unknown event type, and never turns it into a registration", async () => {
    for (const eventType of ["trial_started", "paid", "SIGNUP", "signup ", "", null, 4, ["signup"], { type: "signup" }]) {
      const out = await post({ ...v2("signup"), event_type: eventType, external_event_id: null });
      expect(out.status, JSON.stringify(eventType)).toBe(400);
      expect(out.body.error).toMatch(/Unknown event_type/);
    }
    expect(db.rows).toEqual([]);
  });

  it("takes no confirmation yet: the future event is refused and an extra flag changes nothing", async () => {
    const confirmation = { ...v2("signup"), event_type: "registration_confirmed", external_event_id: `registration_confirmed:${ADA}` };
    expect((await post(confirmation)).status).toBe(400);
    expect(db.rows).toEqual([]);
    expect((await post({ ...v2("signup"), email_confirmed: true, confirmed_at: daysAgo(1) })).status).toBe(200);
    expect(Object.keys(db.rows[0]!).filter((k) => /confirm/i.test(k))).toEqual([]);
    const s = await report();
    expect(s.accountsCreated).toBe(1);
    expect(s.registrations.status).toBe("unavailable");
  });

  it.each([
    ["a body that is a string", "event_type=signup"],
    ["a body that is a list", [v2("signup")]],
    ["an unreadable time", v2("signup", ADA, { occurred_at: "yesterday" })],
    ["an impossible time", v2("signup", ADA, { occurred_at: "2026-13-45T99:00:00Z" })],
    ["a numeric time", v2("signup", ADA, { occurred_at: 1764300000 })],
    ["30 February", v2("signup", ADA, { occurred_at: "2026-02-30T00:00:00Z" })],
    ["29 February outside a leap year", v2("signup", ADA, { occurred_at: "2026-02-29T00:00:00+00:00" })],
    ["31 April", v2("signup", ADA, { occurred_at: "2026-04-31T12:00:00.123456+00:00" })],
    ["day zero", v2("signup", ADA, { occurred_at: "2026-04-00T12:00:00Z" })],
    ["hour 24", v2("signup", ADA, { occurred_at: "2026-04-30T24:00:00Z" })],
    ["an impossible time on a legacy payload", { ...v2("signup"), external_event_id: null, occurred_at: "2026-02-30T00:00:00Z" }],
    ["a v2 id with no time", v2("signup", ADA, { occurred_at: null })],
    ["a v2 id with no subject hash", v2("signup", ADA, { subject_hash: null })],
    ["a v2 id for another stage", v2("signup", ADA, { external_event_id: `first_trade:${ADA}` })],
    ["a v2 id for another person", v2("signup", ADA, { external_event_id: `signup:${subjectHash("synthetic-user-bo")}` })],
    ["a v2 id holding a raw id", v2("signup", ADA, { subject_hash: "synthetic-user-ada", external_event_id: "signup:synthetic-user-ada" })],
    ["a v2 id in upper case", v2("signup", ADA, { subject_hash: ADA.toUpperCase(), external_event_id: `signup:${ADA.toUpperCase()}` })],
    ["a v2 id with the event type left out", { ...v2("first_trade"), event_type: undefined }],
  ])("refuses %s with 400, stores nothing and does not echo it", async (_name, body) => {
    const out = await post(body);
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).not.toContain("synthetic-user");
    expect(db.rows).toEqual([]);
  });

  it("never stores a raw id or email in the subject hash column, or any extra field", async () => {
    for (const raw of ["synthetic-user-ada", "ada@example.test", "3f2b8c1e-9d4a-4c1b-8f6e-2a7d5e9b0c11"]) {
      expect((await post({ event_type: "signup", external_event_id: null, subject_hash: raw, email: "ada@example.test", user_id: "synthetic-user-ada" })).status).toBe(200);
    }
    expect(db.rows).toHaveLength(3);
    expect(db.rows.map((r) => r.subject_hash)).toEqual([null, null, null]);
    expect(JSON.stringify(db.rows)).not.toMatch(/synthetic-user|example\.test|3f2b8c1e/);
  });

  it("still accepts today's payloads, and keeps them out of the v2 counts", async () => {
    const todays = { ...v2("signup"), external_event_id: "3f2b8c1e-9d4a-4c1b-8f6e-2a7d5e9b0c11", occurred_at: "2026-11-27T10:15:30.123456+00:00" };
    const noUser = { ...v2("first_trade"), external_event_id: "7a1c0d52-0000-4000-8000-000000000002", subject_hash: null };
    const original = { utm_source: "x", utm_medium: "social", utm_campaign: "c", utm_content: "a", referral_code: "AB12CD", occurred_at: daysAgo(1) };
    for (const body of [todays, noUser, original]) expect((await post(body)).body).toEqual({ recorded: true, inserted: true });
    expect((await post(todays)).body.inserted).toBe(false);
    expect(db.rows.map((r) => r.event_type)).toEqual(["signup", "first_trade", "signup"]);
    const s = await report();
    expect(s.funnelConnectionStatus).toBe("not_yet_connected");
    expect(s.signups).toBe(0);
  });

  it("accepts real calendar times in the forms Fillbook sends", async () => {
    const times = ["2026-11-27T10:15:30.123456+00:00", "2028-02-29T23:59:59.999999+00:00", "2026-11-30T00:00:00Z", "2026-12-31 23:59:59+00", "2026-11-27T10:15-07:00"];
    for (const [i, occurred_at] of times.entries()) {
      expect((await post(v2("signup", subjectHash(`synthetic-user-${i}`), { occurred_at }))).status, occurred_at).toBe(200);
    }
    expect(db.rows.map((r) => r.occurred_at)).toEqual(times);
  });

  it("recovers from a failed write: the retry is stored once and later runs are duplicates", async () => {
    db.insertFailures = 2;
    expect((await post(v2("signup"))).status).toBe(500);
    expect((await post(v2("signup"))).status).toBe(500);
    expect(db.rows).toEqual([]);
    expect((await post(v2("signup"))).body.inserted).toBe(true);
    expect((await post(v2("signup"))).body.inserted).toBe(false);
    expect((await report()).signups).toBe(1);
  });

  it("a refused event does not block the ones after it", async () => {
    expect((await post(v2("signup", ADA, { occurred_at: "bad" }))).status).toBe(400);
    expect((await post(v2("signup", subjectHash("synthetic-user-bo")))).status).toBe(200);
    expect((await report()).signups).toBe(1);
  });

  it("files a backlog delivered after an outage under the times it happened", async () => {
    await post(v2("signup", ADA, { occurred_at: daysAgo(25) }));
    await post(v2("first_trade", ADA, { occurred_at: daysAgo(24) }));
    await post(v2("signup", subjectHash("synthetic-user-bo"), { occurred_at: daysAgo(2) }));
    const s = await report();
    expect([s.signups, s.activated]).toEqual([1, 0]);
    expect(s.accountsCreated).toBe(1);
  });

  it("reads past 1000 rows, and a read error is unknown, then recovers", async () => {
    for (let i = 0; i < 1005; i++) {
      const hash = subjectHash(`synthetic-user-${i}`);
      db.rows.push({ id: String(i).padStart(8, "0"), source: "fillbook_signup", event_type: "signup", external_event_id: `signup:${hash}`, subject_hash: hash, utm_source: null, occurred_at: daysAgo(1), received_at: daysAgo(1) });
    }
    expect((await report()).signups).toBe(1005);
    expect(db.pagesRead).toBe(2);
    db.readFails = true;
    expect((await report()).funnelConnectionStatus).toBe("unknown");
    db.readFails = false;
    expect((await report()).signups).toBe(1005);
  });
});

describe("Growth OS never reads Fillbook's auth records", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });

  it("has no auth admin call and no Fillbook database setting anywhere in the server or its scripts", () => {
    const hits = ["api", "src", "scripts"].flatMap((d) => files(join(root, d))).filter((path) => /auth\.admin|getUserById|listUsers|from\(["']auth\.|FILLBOOK_SUPABASE|FILLBOOK_SERVICE_ROLE/.test(readFileSync(path, "utf8")));
    expect(hits).toEqual([]);
  });
});
