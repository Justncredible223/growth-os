import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exactBody,
  handleHqDraftIntake,
  hqDraftIntakeSwitchedOn,
  hqIntakeSecrets,
  isHqTypedAssetType,
  type ApprovalProofCheck,
  type HqIntakeOptions,
} from "../src/hq/hqDraftIntake.js";
import approvalsHandler from "../api/approvals.js";
import { reconcileVideoRenders } from "../src/video/videoRenderReconciliation.js";

/** Throwaway values: never a real secret. */
const SECRET = "s".repeat(40);
const NEXT = "n".repeat(40);
const NOW = new Date("2026-12-06T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

/** Requests produced by HQ's own sender (fillbook handoff.mjs and growth-envelope.mjs) with the throwaway secret above at NOW. */
const HQ_VECTORS = [
  {
    payload:
      '{"hqDraftId":"hq-3","role":"social","platform":"x","contentType":"x_post","text":"Export your trades from your platform, then import them into Fillbook.","imageBrief":"the import screen with sample data","compliance":{"verdict":"PASS","revisionCount":1},"desk":{"decision":"ready","reason":"review PASS, claim filter clean"}}',
    key: "0220ac8af6c818b7c4f70c3fa91b7c3ed5059bfe5558efbd8aff3f5daa1594cc",
    signature: "32a30f555b2a99343265c25bae678aed4c5b4c4b1b06d654b729ee208a58a3af",
  },
  {
    payload:
      '{"version":1,"type":"article","hqDraftId":"hq-4","createdAt":"2026-12-06T10:00:00.000Z","body":"Weekly review: a short “checklist” for imported trades.\\n\\n1. Sort by setup.\\t2. Note the rule you broke.\\n中文 é 📈","contentSha256":"80ed323b9b2cd1fd145763053ecfe4dba229eb5f4625335a786f0385ddf65bb5"}',
    key: "ee2124904d09312b24e9781137512b31b3907c552ca07dcc119153e7fb1db30c",
    signature: "b1698ace614dec2c068f7b14bf92a14b805d8a781c5bb1e21e3dd15ffa52ff9d",
  },
];

type Row = Record<string, any>;

/** In-memory stand-in for the Supabase calls the intake makes, with the unique constraints of migration 0058. */
function memoryDb() {
  const tables: Record<string, Row[]> = {};
  const rows = (t: string) => (tables[t] ??= []);
  const fail = new Set<string>(); // "table.op"
  const touched = new Set<string>(); // "table.op" for every write
  let seq = 0;
  const value = (row: Row, column: string) => (column.startsWith("metadata->>") ? (row.metadata?.[column.slice(11)] ?? null) : row[column]);
  const client: any = {
    rpc: () => {
      throw new Error("the intake must not call a database function");
    },
    from(table: string) {
      let op = "select";
      let payload: Row = {};
      let head = false;
      let join = false;
      let max = Infinity;
      const tests: Array<(r: Row) => boolean> = [];
      const run = () => {
        if (fail.has(`${table}.${op}`)) return { data: null, count: null, error: { message: "synthetic failure", code: "XX000" } };
        if (op !== "select") touched.add(`${table}.${op}`);
        if (op === "insert") {
          if (table === "hq_intake_receipts") {
            const clash = rows(table).some(
              (r) => r.idempotency_key === payload.idempotency_key || r.content_key === payload.content_key || (r.intake_type === payload.intake_type && r.hq_draft_id === payload.hq_draft_id),
            );
            if (clash) return { data: null, error: { message: "duplicate key", code: "23505" } };
          }
          const row: Row = { id: `${table}-${++seq}`, created_at: NOW.toISOString(), ...(table === "campaigns" ? { status: "draft" } : {}), ...payload };
          rows(table).push(row);
          return { data: row, error: null };
        }
        let found = rows(table);
        if (join) found = found.map((r) => ({ ...r, campaigns: rows("campaigns").find((c) => c.id === r.campaign_id), content_versions: rows("content_versions").filter((v) => v.campaign_asset_id === r.id) }));
        const matched = found.filter((r) => tests.every((t) => t(r)));
        if (op === "update") matched.forEach((r) => Object.assign(r, payload));
        if (op === "delete") tables[table] = rows(table).filter((r) => !matched.includes(r));
        if (head) return { data: null, count: matched.length, error: null };
        return { data: matched.slice(0, max), error: null };
      };
      const q: any = {
        select(columns?: string, options?: { head?: boolean }) {
          head = Boolean(options?.head);
          join = Boolean(columns?.includes("campaigns"));
          return q;
        },
        insert(row: Row) {
          op = "insert";
          payload = row;
          return q;
        },
        update(row: Row) {
          op = "update";
          payload = row;
          return q;
        },
        delete() {
          op = "delete";
          return q;
        },
        eq(column: string, v: unknown) {
          tests.push((r) => (column === "campaigns.status" ? r.campaigns?.status : value(r, column)) === v);
          return q;
        },
        filter(column: string, operator: string, v: unknown) {
          tests.push((r) => (operator === "is" ? value(r, column) === null : value(r, column) === v));
          return q;
        },
        gt(column: string, v: string) {
          tests.push((r) => r[column] > v);
          return q;
        },
        gte(column: string, v: string) {
          tests.push((r) => r[column] >= v);
          return q;
        },
        order: () => q,
        limit(n: number) {
          max = n;
          return q;
        },
        single: () => Promise.resolve(run()),
        maybeSingle() {
          const result: any = run();
          return Promise.resolve({ ...result, data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data });
        },
        then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
          return Promise.resolve().then(run).then(resolve, reject);
        },
      };
      return q;
    },
  };
  return { client, rows, fail, touched };
}

function sign(raw: string, secret = SECRET, when = NOW): Record<string, string> {
  const time = when.toISOString();
  return {
    authorization: `Bearer ${secret}`,
    "content-type": "application/json",
    "idempotency-key": sha(raw),
    "x-hq-timestamp": time,
    "x-hq-signature": createHmac("sha256", secret).update(`${time}\n${raw}`).digest("hex"),
  };
}

function response() {
  const out: { status: number; body: any } = { status: 0, body: undefined };
  const res: any = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
  };
  return { res, out };
}

/** Stands in for a real proof check: approves exactly the listed payloads. Production has none (noApprovalProof). */
const approvesAll: ApprovalProofCheck = () => null;
const approvesOnly = (...payloads: string[]): ApprovalProofCheck => (raw) => (payloads.includes(raw) ? null : "not approved");

let db = memoryDb();

async function call(raw: string, options: HqIntakeOptions & { headers?: Record<string, string>; method?: string; secret?: string; production?: boolean } = {}) {
  const now = options.now ?? NOW;
  const headers = options.headers ?? sign(raw, options.secret ?? SECRET, now);
  const { res, out } = response();
  // As Vercel delivers it: parsed.
  const req: any = { method: options.method ?? "POST", headers, query: {}, body: JSON.parse(raw) };
  await handleHqDraftIntake(req, res, () => db.client, options.production ? { now } : { now, approvalProblem: options.approvalProblem ?? approvesAll });
  return out;
}

const TOPICS = [
  "Export your trades from your platform, then import them into Fillbook.",
  "A rule line is easier to respect when you can see it before the open.",
  "Tag each setup during the weekend so Monday starts with a short list.",
  "Screenshots beat memory when reviewing why an entry came late.",
  "Daily loss buffers matter most on mornings with two quick stops.",
  "Write one sentence about every skipped setup, including boring ones.",
  "Commissions quietly change which contracts deserve your attention.",
  "Compare Tuesday sessions against Friday sessions using closed positions.",
  "Journals help spot oversizing that feels reasonable while it happens.",
  "Consistency math looks different after one unusually large green day.",
  "Notes taken before lunch tend to be calmer than evening summaries.",
  "Pick a single mistake to watch next week and ignore the others.",
];

const xBody = (n: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    hqDraftId: `hq-${n}`,
    role: "social",
    platform: "x",
    contentType: "x_post",
    text: TOPICS[n % TOPICS.length],
    imageBrief: null,
    compliance: { verdict: "PASS", revisionCount: 0 },
    desk: { decision: "ready", reason: "review PASS" },
    ...extra,
  });

const envelope = (n: number, type = "video_package", body = `${TOPICS[n % TOPICS.length]} Script number ${n}.`, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, type, hqDraftId: `hq-${n}`, createdAt: NOW.toISOString(), body, contentSha256: sha(body), ...extra });

const assets = () => db.rows("campaign_assets");

beforeEach(() => {
  db = memoryDb();
  for (const name of ["APP_API_TOKEN", "APP_API_TOKEN_PREVIOUS", "APP_API_TOKEN_AUTOMATION", "CRON_SECRET", "FILLBOOK_WEBHOOK_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "HQ_HANDOFF", "HQ_HANDOFF_TOKEN_NEXT"]) vi.stubEnv(name, "");
  vi.stubEnv("HQ_DRAFT_INTAKE", "on");
  vi.stubEnv("HQ_HANDOFF_TOKEN", SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("hq draft intake: the switch", () => {
  it("is off unless HQ_DRAFT_INTAKE is exactly on", () => {
    for (const v of [undefined, "", "true", "1", "ON", " on"]) expect(hqDraftIntakeSwitchedOn({ HQ_DRAFT_INTAKE: v })).toBe(false);
    expect(hqDraftIntakeSwitchedOn({ HQ_DRAFT_INTAKE: "on" })).toBe(true);
  });

  it("leaves the older handoff on the route when off, which refuses a typed envelope", async () => {
    vi.stubEnv("HQ_DRAFT_INTAKE", "");
    const { res, out } = response();
    await approvalsHandler({ method: "POST", query: { resource: "hq-handoff" }, headers: { authorization: `Bearer ${SECRET}` }, body: JSON.parse(envelope(1)) } as any, res);
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/hqDraftId|role/);
  });

  it("refuses the older unsigned request on the route when on", async () => {
    const { res, out } = response();
    await approvalsHandler({ method: "POST", query: { resource: "hq-handoff" }, headers: { authorization: `Bearer ${SECRET}` }, body: JSON.parse(xBody(1)) } as any, res);
    expect(out).toEqual({ status: 401, body: { error: "bad signature" } });
  });

  it("answers 404 without a usable secret, when killed, or when switched off", async () => {
    for (const [name, v] of [
      ["HQ_HANDOFF_TOKEN", ""],
      ["HQ_HANDOFF_TOKEN", "k".repeat(31)],
      ["HQ_HANDOFF", "off"],
      ["HQ_DRAFT_INTAKE", ""],
      ["APP_API_TOKEN", SECRET], // the secret must belong to this channel only
      ["CRON_SECRET", SECRET],
    ] as const) {
      vi.stubEnv("HQ_DRAFT_INTAKE", "on");
      vi.stubEnv("HQ_HANDOFF_TOKEN", SECRET);
      vi.stubEnv("HQ_HANDOFF", "");
      vi.stubEnv("APP_API_TOKEN", "");
      vi.stubEnv("CRON_SECRET", "");
      vi.stubEnv(name, v);
      expect((await call(envelope(1))).status, name).toBe(404);
    }
    expect(assets()).toHaveLength(0);
  });
});

describe("hq draft intake: authentication, replay and revocation", () => {
  it("accepts HQ's own bytes and signature exactly", async () => {
    for (const v of HQ_VECTORS) {
      expect(exactBody(JSON.parse(v.payload))).toBe(v.payload);
      const headers = { authorization: `Bearer ${SECRET}`, "idempotency-key": v.key, "x-hq-timestamp": NOW.toISOString(), "x-hq-signature": v.signature };
      expect((await call(v.payload, { headers, approvalProblem: approvesOnly(v.payload) })).status).toBe(201);
    }
    expect(assets().map((a) => a.asset_type)).toEqual(["x_feed_post", "hq_article"]);
  });

  it("refuses a wrong or missing secret, a bad signature, a bad time and a wrong key, storing nothing", async () => {
    const raw = envelope(1);
    const good = sign(raw);
    const cases: Array<[Record<string, string>, number]> = [
      [{ ...good, authorization: "" }, 401],
      [{ ...good, authorization: `Bearer ${"o".repeat(40)}` }, 401],
      [{ ...good, authorization: SECRET }, 401],
      [{ ...good, "x-hq-signature": "0".repeat(64) }, 401],
      [{ ...good, "x-hq-timestamp": at(1000).toISOString() }, 401], // signature covers the time
      [sign(raw, SECRET, at(-5 * 60000 - 1)), 401],
      [sign(raw, SECRET, at(5 * 60000 + 1)), 401],
      [{ ...good, "idempotency-key": sha(`${raw} `) }, 400],
      [sign(`${raw} `), 401], // other bytes than the ones received
    ];
    for (const [headers, status] of cases) expect((await call(raw, { headers })).status).toBe(status);
    expect((await call(raw, { method: "GET" })).status).toBe(405);
    expect(db.touched.size).toBe(0);
    expect((await call(raw, { headers: sign(raw, SECRET, at(-5 * 60000)) })).status).toBe(201);
  });

  it("refuses a time that is not ISO UTC even when signed", async () => {
    const raw = envelope(1);
    const time = "Sun, 06 Dec 2026 10:00:00 GMT";
    const headers = { ...sign(raw), "x-hq-timestamp": time, "x-hq-signature": createHmac("sha256", SECRET).update(`${time}\n${raw}`).digest("hex") };
    expect((await call(raw, { headers })).status).toBe(401);
  });

  it("answers a known key with the same asset and creates nothing", async () => {
    const raw = envelope(1);
    const first = await call(raw);
    expect(first).toEqual({ status: 201, body: { assetId: assets()[0]!.id } });
    const again = { status: 200, body: { assetId: first.body.assetId, duplicate: true } };
    expect(await call(raw)).toEqual(again); // the very same request replayed
    expect(await call(raw, { now: at(DAY) })).toEqual(again); // a later, freshly signed attempt
    expect((await call(raw, { headers: sign(raw), now: at(6 * 60000) })).status).toBe(401); // the old request replayed late
    expect(assets()).toHaveLength(1);
    expect(db.rows("hq_intake_receipts")).toHaveLength(1);
  });

  it("creates one asset when the same request arrives twice at once", async () => {
    const raw = envelope(1);
    const both = await Promise.all([call(raw), call(raw)]);
    expect(both.filter((r) => r.status === 201)).toHaveLength(1);
    expect(assets()).toHaveLength(1);
  });

  it("revokes by removing the secret, and rotates by accepting the new one first", async () => {
    vi.stubEnv("HQ_HANDOFF_TOKEN_NEXT", NEXT);
    expect(hqIntakeSecrets()).toEqual([SECRET, NEXT]);
    expect((await call(envelope(1))).status).toBe(201);
    expect((await call(envelope(2), { secret: NEXT })).status).toBe(201);
    vi.stubEnv("HQ_HANDOFF_TOKEN", NEXT);
    vi.stubEnv("HQ_HANDOFF_TOKEN_NEXT", "");
    expect((await call(envelope(3))).status).toBe(401);
    expect((await call(envelope(1))).status).toBe(401); // not even a known key
    vi.stubEnv("HQ_HANDOFF_TOKEN", "");
    expect((await call(envelope(3), { secret: NEXT })).status).toBe(404);
    expect(assets()).toHaveLength(2);
  });

  it("never echoes or logs the secret, and refuses a body that carries it", async () => {
    const logs: unknown[] = [];
    for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logs.push(a));
    const leaked = await call(envelope(1, "article", `A long enough article that quotes ${SECRET} by mistake.`));
    expect(leaked.status).toBe(422);
    expect(db.touched.size).toBe(0);
    db.fail.add("hq_intake_receipts.select");
    const down = await call(envelope(2));
    expect(down.status).toBe(503);
    expect(JSON.stringify([logs, leaked, down])).not.toContain(SECRET);
  });
});

describe("hq draft intake: approval, claims and shape", () => {
  it("accepts nothing in production, because the contract carries no proof of the three approvals", async () => {
    for (const raw of [xBody(1), envelope(2), envelope(3, "article"), envelope(4, "content_calendar")]) {
      const out = await call(raw, { production: true });
      expect(out.status).toBe(422);
      expect(out.body.error).toMatch(/Claude, ChatGPT and Gemini/);
    }
    expect(db.touched.size).toBe(0);
  });

  it("holds a payload that differs by anything from the approved one", async () => {
    const approvalProblem = approvesOnly(xBody(1));
    expect((await call(xBody(1, { desk: { decision: "ready", reason: "other" } }), { approvalProblem })).status).toBe(422);
    expect((await call(xBody(1), { approvalProblem })).status).toBe(201);
  });

  it.each([
    ["an unknown field", xBody(1, { replyAngles: ["a"] })],
    ["a hook field", envelope(1, "video_package", undefined, { hook: "x" })],
    ["a publish time", envelope(1, "content_calendar", undefined, { scheduledFor: NOW.toISOString() })],
    ["an unknown type", envelope(1, "newsletter")],
    ["a wrong version", envelope(1, "article", undefined, { version: 2 })],
    ["a wrong content hash", envelope(1, "article", undefined, { contentSha256: sha("other") })],
    ["a short body", envelope(1, "article", "too short")],
    ["a long body", envelope(1, "article", "a".repeat(20001))],
    ["a free draft id", envelope(1, "article", undefined, { hqDraftId: "draft-1" })],
    ["a missing image brief", xBody(1, { imageBrief: undefined })],
    ["an extra compliance field", xBody(1, { compliance: { verdict: "PASS", revisionCount: 0, by: "x" } })],
    ["untrimmed text", xBody(1, { text: ` ${TOPICS[1]}` })],
  ])("refuses %s", async (_name, raw) => {
    expect((await call(raw)).status).toBe(400);
    expect(db.touched.size).toBe(0);
  });

  it.each([
    ["a review that is not a pass", xBody(1, { compliance: { verdict: "NEEDS_HUMAN_REVIEW", revisionCount: 0 } })],
    ["a link", xBody(1, { text: "Read the full write up at fillbookhq.com before Monday." })],
    ["a dash", xBody(1, { text: "Review your trades every week — it adds up over a month." })],
    ["a hook section", xBody(1, { text: "Review your trades every week.\nHOOK: the one thing nobody checks" })],
    ["a drafting note", xBody(1, { text: "Review your trades every week.\n(Character count: about 40)" })],
    ["a guarantee", envelope(1, "article", "This journal is guaranteed to help every futures trader improve.")],
    ["a real-time claim", envelope(1, "video_package", "Fillbook shows every fill in real time while you trade.")],
    ["a payout promise", envelope(1, "article", "Fillbook helps you pass your evaluation on the first try.")],
    ["a discount", envelope(1, "content_calendar", "Monday: post the 50% off offer for the weekend.")],
    ["a user count", envelope(1, "article", "Join 5000 traders who review their week in a journal.")],
    ["banned wording", envelope(1, "video_package", "Close the video by asking viewers to sign up today.")],
    ["a brand rule", envelope(1, "article", "Fillbook works with any broker you already use for futures.")],
    ["a hidden claim", envelope(1, "article", "This journal is guaran​teed to help every futures trader.")],
    ["a claim in the image brief", xBody(1, { imageBrief: "banner reading guaranteed funding for all" })],
  ])("refuses %s", async (_name, raw) => {
    expect((await call(raw)).status).toBe(422);
    expect(db.touched.size).toBe(0);
  });
});

describe("hq draft intake: drafts only", () => {
  it("stores every type as a draft waiting for the owner and writes nothing that could publish", async () => {
    for (const raw of [xBody(1), envelope(2), envelope(3, "content_calendar"), envelope(4, "article")]) expect((await call(raw)).status).toBe(201);
    expect(assets().map((a) => [a.asset_type, a.stage])).toEqual([
      ["x_feed_post", "ready_for_owner"],
      ["hq_video_package", "ready_for_owner"],
      ["hq_content_calendar", "ready_for_owner"],
      ["hq_article", "ready_for_owner"],
    ]);
    expect(db.rows("campaigns").every((c) => c.status === "in_review" && !c.decided_at)).toBe(true);
    expect(assets().filter((a) => isHqTypedAssetType(a.asset_type))).toHaveLength(3);
    expect([...db.touched].map((t) => t.split(".")[0]).filter((t) => !["hq_intake_receipts", "opportunities", "campaigns", "campaign_assets", "content_versions"].includes(t!))).toEqual([]);
    expect(db.rows("content_versions")[1]!.body).toBe(JSON.parse(envelope(2)).body);
  });

  it("never queues a render for a video package, even once the owner approves it", async () => {
    await call(envelope(2));
    db.rows("campaigns")[0]!.status = "approved";
    expect(await reconcileVideoRenders(db.client)).toBe("0 approved video_script assets found"); // rpc would throw
  });
});

describe("hq draft intake: duplicates and caps", () => {
  it("refuses the same content under another draft, type, case or punctuation, and a reused draft id", async () => {
    expect((await call(envelope(1, "article", "A weekly review checklist for imported trades."))).status).toBe(201);
    expect((await call(envelope(2, "video_package", "a WEEKLY review, checklist for imported trades!"))).status).toBe(409);
    expect((await call(envelope(1, "article", "An entirely different piece about commissions."))).status).toBe(409);
    expect(assets()).toHaveLength(1);
  });

  it("refuses an X post the older handoff, the Approvals queue or a recent post already has", async () => {
    db.rows("content_versions").push({ campaign_asset_id: "old", version: 1, body: TOPICS[1], created_at: at(-30 * DAY).toISOString(), metadata: { source: "hq_handoff", hqDraftId: "hq-900" } });
    expect((await call(xBody(1))).status).toBe(409);
    db.rows("x_own_posts").push({ text: TOPICS[2], created_at: at(-DAY).toISOString() });
    expect((await call(xBody(2))).body.error).toMatch(/last 30 days/);
    expect(assets()).toHaveLength(0);
  });

  it("takes at most 3 X posts in any 7 days, counting the older handoff's", async () => {
    db.rows("content_versions").push({ campaign_asset_id: "old", version: 1, body: "An older handoff about something else entirely.", created_at: at(-DAY).toISOString(), metadata: { source: "hq_handoff", hqDraftId: "hq-900" } });
    expect((await call(xBody(1))).status).toBe(201);
    expect((await call(xBody(2))).status).toBe(201);
    expect((await call(xBody(3))).status).toBe(429);
    expect(db.rows("hq_intake_receipts")).toHaveLength(2); // a refused request keeps no receipt
    expect((await call(xBody(3), { now: at(7 * DAY) })).status).toBe(201);
  });

  it("takes at most 2 video packages in any 7 days, and other types do not use those places", async () => {
    for (const raw of [envelope(1), envelope(2), envelope(3, "article")]) expect((await call(raw)).status).toBe(201);
    expect((await call(envelope(4))).status).toBe(429);
    expect((await call(envelope(4), { now: at(7 * DAY) })).status).toBe(201);
  });

  it("never exceeds a weekly cap when requests arrive at once", async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => call(envelope(n))));
    expect(results.filter((r) => r.status === 201).length).toBeLessThanOrEqual(2);
    expect(assets().length).toBeLessThanOrEqual(2);
  });

  it("limits all types together to 10 in 10 minutes", async () => {
    for (let n = 0; n < 10; n++) expect((await call(envelope(n, "article"))).status).toBe(201);
    expect((await call(envelope(10, "article"))).status).toBe(429);
  });
});

describe("hq draft intake: fails closed", () => {
  it.each(["hq_intake_receipts.select", "hq_intake_receipts.insert", "brand_rules.select", "content_versions.select", "campaign_assets.select", "x_own_posts.select"])(
    "creates nothing when %s fails",
    async (broken) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      db.fail.add(broken);
      expect((await call(xBody(1))).status).toBe(503);
      expect(assets()).toHaveLength(0);
    },
  );

  it("retires a half-built draft and lets a retry succeed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.fail.add("content_versions.insert");
    expect((await call(envelope(1))).status).toBe(503);
    expect(db.rows("campaigns").map((c) => c.status)).toEqual(["retired"]);
    expect(db.rows("hq_intake_receipts")).toHaveLength(0);
    db.fail.clear();
    expect((await call(envelope(1))).status).toBe(201);
  });

  it("keeps the receipt when a half-built draft cannot be retired, so a retry creates nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.fail.add("campaigns.update");
    expect((await call(envelope(1))).status).toBe(503);
    db.fail.clear();
    expect((await call(envelope(1))).status).toBe(409);
    expect(assets()).toHaveLength(1);
  });
});
