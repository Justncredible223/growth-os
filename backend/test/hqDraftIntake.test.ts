import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exactBody,
  handleHqDraftIntake,
  hqDraftIntakeSwitchedOn,
  hqIntakeSecrets,
  contentKey,
  hqEditProblem,
  isHqTypedAssetType,
  HQ_INTAKE_PENDING_LEASE_MS,
  type HqIntakeOptions,
} from "../src/hq/hqDraftIntake.js";
import { hqLegacyHandoffRefused } from "../src/hq/hqHandoff.js";
import approvalsHandler from "../api/approvals.js";
import { reconcileVideoRenders } from "../src/video/videoRenderReconciliation.js";

const route = vi.hoisted(() => ({ client: null as any }));
vi.mock("../src/lib/supabaseClient.js", () => ({ getServiceClient: () => route.client }));

/** Throwaway values: never a real secret. */
const SECRET = "s".repeat(40);
const NEXT = "n".repeat(40);
const NOW = new Date("2026-12-06T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

/** Requests produced by HQ's sender BEFORE approval proof v1 (fillbook handoff.mjs and growth-envelope.mjs), throwaway secret above, at NOW. */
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
              (r) => r.idempotency_key === payload.idempotency_key || r.nonce === payload.nonce || r.content_key === payload.content_key || (r.intake_type === payload.intake_type && r.hq_draft_id === payload.hq_draft_id),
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
        lt(column: string, v: string) {
          tests.push((r) => r[column] < v);
          return q;
        },
        gte(column: string, v: string) {
          tests.push((r) => (column.startsWith("campaigns.") ? r.campaigns?.[column.slice(10)] : r[column]) >= v);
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

let db = memoryDb();

async function call(raw: string, options: HqIntakeOptions & { headers?: Record<string, string>; method?: string; secret?: string } = {}) {
  const now = options.now ?? NOW;
  const headers = options.headers ?? sign(raw, options.secret ?? SECRET, now);
  const { res, out } = response();
  // As Vercel delivers it: parsed.
  const req: any = { method: options.method ?? "POST", headers, query: {}, body: JSON.parse(raw) };
  await handleHqDraftIntake(req, res, () => db.client, { now });
  return out;
}

let nonces = 0;

interface ProofOptions {
  when?: Date;
  secret?: string;
  nonce?: string;
  decidedAt?: string[];
  issuedAt?: string;
  expiresAt?: string;
  verdicts?: string[];
  reviewers?: string[];
  taskId?: string;
  seats?: string[];
}

/** Written from APPROVAL_PROOF_V1.md alone, not from the receiver's code. */
function proof(payload: string, o: ProofOptions = {}) {
  const when = (o.when ?? NOW).getTime();
  const iso = (ms: number) => new Date(when + ms).toISOString();
  const payloadSha256 = sha(payload);
  const nonce = o.nonce ?? (++nonces).toString(16).padStart(32, "0");
  const issuedAt = o.issuedAt ?? iso(-60_000);
  const expiresAt = o.expiresAt ?? iso(20 * 3600_000);
  const seats = (o.seats ?? ["claude", "openai", "gemini"]).map((seat, i) => {
    const verdict = o.verdicts?.[i] ?? "APPROVE";
    const reviewerId = o.reviewers?.[i] ?? `reviewer-${i}-0123456789`;
    const taskId = o.taskId ?? `task:${i}.a_b-c`;
    const decidedAt = o.decidedAt?.[i] ?? iso(-3600_000);
    const signed = `fillbook-approval-v1\n${seat}\n${verdict}\n${reviewerId}\n${taskId}\n${decidedAt}\n${payloadSha256}\n${nonce}\n${expiresAt}`;
    return { seat, verdict, reviewerId, taskId, decidedAt, signature: createHmac("sha256", o.secret ?? SECRET).update(signed).digest("hex") };
  });
  return { v: 1, attestation: "hq", payloadSha256, seats, issuedAt, expiresAt, nonce };
}

/** The wire body: the unsigned body with "approval" appended last. */
const approved = (payload: string, o: ProofOptions = {}) => JSON.stringify({ ...JSON.parse(payload), approval: proof(payload, o) });
const tamper = (raw: string, change: (body: any) => void) => {
  const body = JSON.parse(raw);
  change(body);
  return JSON.stringify(body);
};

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

const xPayload = (n: number, extra: Record<string, unknown> = {}) =>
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

const envelopePayload = (n: number, type = "video_package", body = `${TOPICS[n % TOPICS.length]} Script number ${n}.`, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, type, hqDraftId: `hq-${n}`, createdAt: NOW.toISOString(), body, contentSha256: sha(body), ...extra });

const xBody = (n: number, extra: Record<string, unknown> = {}, o: ProofOptions = {}) => approved(xPayload(n, extra), o);
const envelope = (n: number, type?: string, body?: string, extra: Record<string, unknown> = {}, o: ProofOptions = {}) => approved(envelopePayload(n, type, body, extra), o);

const assets = () => db.rows("campaign_assets");

beforeEach(() => {
  db = memoryDb();
  route.client = db.client;
  for (const name of ["HQ_HANDOFF_TOKEN", "HQ_EXPORT_SECRET_NEXT", "HQ_LEGACY_HANDOFF", "APP_API_TOKEN", "APP_API_TOKEN_PREVIOUS", "APP_API_TOKEN_AUTOMATION", "CRON_SECRET", "FILLBOOK_WEBHOOK_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "HQ_HANDOFF", "HQ_HANDOFF_TOKEN_NEXT"]) vi.stubEnv(name, "");
  vi.stubEnv("HQ_DRAFT_INTAKE", "on");
  vi.stubEnv("HQ_EXPORT_SECRET", SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("hq draft intake: the switch", () => {
  const legacyRoute = async (body: string, token = SECRET) => {
    const { res, out } = response();
    await approvalsHandler({ method: "POST", query: { resource: "hq-handoff" }, headers: { authorization: `Bearer ${token}` }, body: JSON.parse(body) } as any, res);
    return out;
  };

  it("is off unless HQ_DRAFT_INTAKE is exactly on", () => {
    for (const v of [undefined, "", "true", "1", "ON", " on"]) expect(hqDraftIntakeSwitchedOn({ HQ_DRAFT_INTAKE: v })).toBe(false);
    expect(hqDraftIntakeSwitchedOn({ HQ_DRAFT_INTAKE: "on" })).toBe(true);
  });

  it("leaves the older handoff on the route when off, which refuses a typed envelope", async () => {
    vi.stubEnv("HQ_DRAFT_INTAKE", "");
    vi.stubEnv("HQ_HANDOFF_TOKEN", SECRET);
    const out = await legacyRoute(envelopePayload(1));
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/hqDraftId|role/);
  });

  it("refuses the older unsigned request on the route when on, with either token", async () => {
    vi.stubEnv("HQ_HANDOFF_TOKEN", "o".repeat(40));
    expect(await legacyRoute(xPayload(1), "o".repeat(40))).toEqual({ status: 401, body: { error: "Unauthorized" } });
    expect(await legacyRoute(xPayload(1))).toEqual({ status: 401, body: { error: "bad signature" } });
    expect(db.touched.size).toBe(0);
  });

  it("refuses the bearer-only handoff with HQ_LEGACY_HANDOFF=refuse, while the new intake is off or on", async () => {
    for (const v of [undefined, "", "allow"]) expect(hqLegacyHandoffRefused({ HQ_LEGACY_HANDOFF: v })).toBe(false);
    for (const v of ["refuse", "Refuse", "off", "true", "allow "]) expect(hqLegacyHandoffRefused({ HQ_LEGACY_HANDOFF: v })).toBe(true);
    vi.stubEnv("HQ_HANDOFF_TOKEN", "o".repeat(40));
    vi.stubEnv("HQ_DRAFT_INTAKE", "");
    expect((await legacyRoute(xPayload(1), "o".repeat(40))).status).toBe(201); // default: unchanged
    db = memoryDb();
    route.client = db.client;
    vi.stubEnv("HQ_LEGACY_HANDOFF", "refuse");
    expect(await legacyRoute(xPayload(2), "o".repeat(40))).toEqual({ status: 404, body: { error: "Not found" } });
    expect(db.touched.size).toBe(0);
    vi.stubEnv("HQ_DRAFT_INTAKE", "on");
    expect((await call(xBody(2))).status).toBe(201);
  });

  it("answers 404 without a usable secret, when killed, or when switched off", async () => {
    for (const [name, v] of [
      ["HQ_EXPORT_SECRET", ""],
      ["HQ_EXPORT_SECRET", "k".repeat(31)],
      ["HQ_HANDOFF", "off"],
      ["HQ_DRAFT_INTAKE", ""],
      ["APP_API_TOKEN", SECRET], // the secret must belong to this channel only
      ["CRON_SECRET", SECRET],
      ["HQ_HANDOFF_TOKEN", SECRET], // an older HQ release holds that one
    ] as const) {
      for (const reset of ["HQ_HANDOFF", "APP_API_TOKEN", "CRON_SECRET", "HQ_HANDOFF_TOKEN"]) vi.stubEnv(reset, "");
      vi.stubEnv("HQ_DRAFT_INTAKE", "on");
      vi.stubEnv("HQ_EXPORT_SECRET", SECRET);
      vi.stubEnv(name, v);
      expect((await call(envelope(1))).status, name).toBe(404);
    }
    vi.stubEnv("HQ_HANDOFF_TOKEN", SECRET);
    vi.stubEnv("HQ_EXPORT_SECRET", "");
    expect((await call(envelope(1))).status).toBe(404); // the older token never opens the signed intake
    expect(assets()).toHaveLength(0);
  });
});

describe("hq draft intake: authentication, replay and revocation", () => {
  it("authenticates HQ's own bytes exactly, and refuses them without an approval", async () => {
    for (const v of HQ_VECTORS) {
      expect(exactBody(JSON.parse(v.payload))).toBe(v.payload);
      const headers = { authorization: `Bearer ${SECRET}`, "idempotency-key": v.key, "x-hq-timestamp": NOW.toISOString(), "x-hq-signature": v.signature };
      expect(await call(v.payload, { headers })).toEqual({ status: 422, body: { error: "approval proof refused: there is none" } });
    }
    expect(db.touched.size).toBe(0);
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
    // The same approval nonce under any other request is a replay conflict.
    const nonce = JSON.parse(raw).approval.nonce;
    for (const other of [envelope(2, "article", undefined, {}, { nonce }), approved(envelopePayload(1), { nonce, taskId: "again" })]) {
      expect((await call(other)).status).toBe(409);
    }
    expect(first).toEqual({ status: 201, body: { assetId: assets()[0]!.id } });
    const again = { status: 200, body: { assetId: first.body.assetId, duplicate: true } };
    expect(await call(raw)).toEqual(again); // the very same request replayed
    expect(await call(raw, { now: at(3 * DAY) })).toEqual(again); // a later, freshly signed attempt, even after the approvals expired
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
    vi.stubEnv("HQ_EXPORT_SECRET_NEXT", NEXT);
    expect(hqIntakeSecrets()).toEqual([SECRET, NEXT]);
    const first = envelope(1);
    expect((await call(first)).status).toBe(201);
    expect((await call(envelope(2, undefined, undefined, {}, { secret: NEXT }), { secret: NEXT })).status).toBe(201);
    // A proof made before HQ switched, sent after: the seats still verify with an accepted secret.
    expect((await call(envelope(5, "article"), { secret: NEXT })).status).toBe(201);
    vi.stubEnv("HQ_EXPORT_SECRET", NEXT);
    vi.stubEnv("HQ_EXPORT_SECRET_NEXT", "");
    expect((await call(envelope(3))).status).toBe(401);
    expect((await call(first)).status).toBe(401); // not even a known key
    expect((await call(envelope(4), { secret: NEXT })).status).toBe(422); // seats signed with the revoked secret
    vi.stubEnv("HQ_EXPORT_SECRET", "");
    expect((await call(envelope(3), { secret: NEXT })).status).toBe(404);
    expect(assets()).toHaveLength(3);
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

describe("hq draft intake: HQ's real approval proof v1 output", () => {
  // Written by HQ's own sender with a throwaway secret (fillbook repo, hqCommitAtGeneration inside each file). Copied unchanged.
  const vector = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/approval-vectors/${name}.json`, import.meta.url), "utf8"));

  it.each([
    ["x-post", "x_feed_post"],
    ["article", "hq_article"],
  ])("accepts %s byte for byte as a draft, once", async (name, assetType) => {
    const v = vector(name);
    const raw: string = v.request.body;
    expect([raw.length, Buffer.byteLength(raw)]).toEqual([v.expected.bodyChars, v.expected.bodyUtf8Bytes]);
    expect(exactBody(JSON.parse(raw))).toBe(raw);
    const { approval, ...unsigned } = JSON.parse(raw);
    expect(JSON.stringify(unsigned)).toBe(v.expected.payloadWithoutApproval);
    const headers = Object.fromEntries(Object.entries(v.request.headers as Record<string, string>).map(([k, value]) => [k.toLowerCase(), value]));
    vi.stubEnv("HQ_EXPORT_SECRET", v.secret);
    const now = new Date(v.verifyAt);
    const first = await call(raw, { headers, now });
    expect(first).toEqual({ status: 201, body: { assetId: assets()[0]!.id } });
    expect(assets().map((a) => [a.asset_type, a.stage])).toEqual([[assetType, "ready_for_owner"]]);
    expect(db.rows("content_versions")[0]!.body).toBe(unsigned.text ?? unsigned.body);
    expect(db.rows("hq_intake_receipts")[0]!.nonce).toBe(approval.nonce);
    expect(await call(raw, { headers, now })).toEqual({ status: 200, body: { assetId: first.body.assetId, duplicate: true } });
    expect(assets()).toHaveLength(1);
  });
});

describe("hq draft intake: approval, claims and shape", () => {
  it("stores a properly approved draft and keeps what HQ attested, without signatures", async () => {
    const raw = xBody(1);
    expect((await call(raw)).status).toBe(201);
    const sent = JSON.parse(raw).approval;
    const receipt = db.rows("hq_intake_receipts")[0]!;
    expect([receipt.nonce, receipt.payload_sha256, receipt.status]).toEqual([sent.nonce, sent.payloadSha256, "stored"]);
    expect(db.rows("content_versions")[0]!.metadata.hqAttestation.attestation).toBe("hq");
    expect(JSON.stringify([receipt, db.rows("content_versions")])).not.toContain(sent.seats[0].signature);
  });

  const base = xPayload(1);
  const hour = 3600_000;
  const t = (ms: number) => at(ms).toISOString();
  it.each([
    ["no approval", base],
    ["approval that is not an object", JSON.stringify({ ...JSON.parse(base), approval: null })],
    ["approval before another field", JSON.stringify({ approval: proof(base), ...JSON.parse(base) })],
    ["a payload changed after approval", tamper(approved(base), (b) => (b.desk.reason = "other"))],
    ["a payload re-hashed but not re-signed", tamper(approved(base), (b) => ((b.desk.reason = "other"), (b.approval.payloadSha256 = sha(xPayload(1, { desk: { decision: "ready", reason: "other" } })))))],
    ["an unknown approval field", tamper(approved(base), (b) => (b.approval.note = "x"))],
    ["an unknown seat field", tamper(approved(base), (b) => (b.approval.seats[0].note = "x"))],
    ["a wrong version", tamper(approved(base), (b) => (b.approval.v = 2))],
    ["a claim of independent proof", tamper(approved(base), (b) => (b.approval.attestation = "model"))],
    ["two seats", approved(base, { seats: ["claude", "openai"] })],
    ["a fourth seat", approved(base, { seats: ["claude", "openai", "gemini", "claude"] })],
    ["the seats out of order", approved(base, { seats: ["openai", "claude", "gemini"] })],
    ["one seat three times", approved(base, { seats: ["claude", "claude", "claude"] })],
    ["a seat that held", approved(base, { verdicts: ["APPROVE", "HOLD", "APPROVE"] })],
    ["a lowercase verdict", approved(base, { verdicts: ["approve"] })],
    ["a shared reviewer id", approved(base, { reviewers: ["reviewer-same", "reviewer-same", "reviewer-3333"] })],
    ["a short reviewer id", approved(base, { reviewers: ["short"] })],
    ["a long reviewer id", approved(base, { reviewers: ["r".repeat(65)] })],
    ["a bad task id", approved(base, { taskId: "has space" })],
    ["a bad nonce", approved(base, { nonce: "A".repeat(32) })],
    ["an expired approval", approved(base, { decidedAt: [t(-5 * hour), t(-5 * hour), t(-5 * hour)], issuedAt: t(-4 * hour), expiresAt: t(-1) })],
    ["a life over 24 hours", approved(base, { decidedAt: [t(-2 * hour), t(-hour), t(-hour)], expiresAt: t(22 * hour + 1) })],
    ["a decision in the future", approved(base, { decidedAt: [t(5 * 60_000 + 1)], issuedAt: t(6 * 60_000) })],
    ["an issue time in the future", approved(base, { issuedAt: t(5 * 60_000 + 1) })],
    ["issued before the last decision", approved(base, { decidedAt: [t(-hour), t(-hour), t(-1000)], issuedAt: t(-2000) })],
    ["an expiry not after issue", approved(base, { issuedAt: t(60_000), expiresAt: t(60_000) })],
    ["a time without Z", approved(base, { issuedAt: "2026-12-06T09:59:00+00:00" })],
    ["signatures made with another secret", approved(base, { secret: "w".repeat(40) })],
    ["an expiry extended after signing", tamper(approved(base), (b) => (b.approval.expiresAt = t(21 * hour)))],
    ["a nonce swapped after signing", tamper(approved(base), (b) => (b.approval.nonce = "f".repeat(32)))],
    ["a seat signature moved to another seat", tamper(approved(base), (b) => (b.approval.seats[2].signature = b.approval.seats[0].signature))],
  ])("refuses %s", async (_name, raw) => {
    expect((await call(raw)).status).toBe(422);
    expect(db.touched.size).toBe(0);
  });

  it("accepts the exact time limits", async () => {
    const raw = xBody(1, {}, { decidedAt: [t(-2 * hour), t(5 * 60_000), t(-hour)], issuedAt: t(5 * 60_000), expiresAt: t(22 * hour) });
    expect((await call(raw)).status).toBe(201);
    expect((await call(xBody(2, {}, { expiresAt: t(0) }))).status).toBe(201);
  });

  it("takes a request of 6000 characters, approval proof included, and no more", async () => {
    const text = (n: number) => "Review the closed trades. ".repeat(300).slice(0, n);
    const sized = (size: number) => {
      const spare = envelope(1, "article", text(3000), {}, { nonce: "e".repeat(32) }).length - 3000;
      return envelope(1, "article", text(size - spare), {}, { nonce: "e".repeat(32) });
    };
    expect(sized(6001)).toHaveLength(6001);
    expect((await call(sized(6001))).status).toBe(413);
    expect(db.touched.size).toBe(0);
    expect((await call(sized(6000))).status).toBe(201);
  });

  it.each([
    ["an unknown field", xBody(1, { replyAngles: ["a"] })],
    ["a hook field", envelope(1, "video_package", undefined, { hook: "x" })],
    ["a publish time", envelope(1, "content_calendar", undefined, { scheduledFor: NOW.toISOString() })],
    ["an unknown type", envelope(1, "newsletter")],
    ["a wrong version", envelope(1, "article", undefined, { version: 2 })],
    ["a wrong content hash", envelope(1, "article", undefined, { contentSha256: sha("other") })],
    ["a short body", envelope(1, "article", "too short")],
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

describe("review findings 95b9b2d", () => {
  const post = (text: string, n = 1) => xBody(n, { text });
  const article = (text: string, n = 1) => envelope(n, "article", text);
  const refused = async (raw: string, message?: RegExp) => {
    const out = await call(raw);
    expect(out.status, JSON.stringify(out.body)).toBe(422);
    if (message) expect(out.body.error).toMatch(message);
    expect(db.touched.size).toBe(0);
  };

  it.each([
    ["an invisible separator", "This journal is guaran⁣teed to help every futures trader."],
    ["a grapheme joiner", "This journal is guaran͏teed to help every futures trader."],
    ["a direction override", "This journal is guaran‭teed to help every futures trader."],
    ["a tag character", "This journal is guaran\u{E0061}teed to help every futures trader."],
    ["an invisible character in place of a space", "Open your journal today and act⁣now before Monday."],
    ["emphasis inside a word", "This journal is guar**ant**eed to help every futures trader."],
    ["underscores and code marks inside a word", "This journal is gu_ar_an`te`ed to help every futures trader."],
    ["underscores between claim words", "Banner idea for the week: guaranteed_ funding for everyone."],
    ["a Cyrillic lookalike", "This journal is guarаnteed to help every futures trader."],
    ["a Greek lookalike", "Review every closed trade in your jοurnal each weekend."],
  ])("1: refuses a claim hidden by %s", async (_name, text) => {
    await refused(article(text));
    await refused(post(text));
  });

  it("1: leaves a whole word in another script alone", async () => {
    expect((await call(article("Weekly notes on imported trades. Обзор недели. Εβδομάδα."))).status).toBe(201);
  });

  it.each([
    "A weekly review of imported trades.\nNote: tighten the second paragraph.",
    "Open on the dashboard, then [insert chart here] and talk through it.",
    "Review your imported trades each weekend. Word count: 8",
  ])("2: refuses a typed draft carrying a writer's note, using no weekly place: %s", async (text) => {
    await refused(envelope(1, "video_package", text), /text refused: it contains/);
  });

  it.each([
    "Read the weekly review at fillbook​hq.com before Monday.",
    "Read the weekly review at fillbookhq．com before Monday.",
    "Read the weekly review at fillbookhq。com before Monday.",
    "Read the weekly review at fillbookhq⁣.⁣com before Monday.",
    "Read the weekly review at journal.ai before Monday.",
    "Read the weekly review at about.me before Monday.",
    "Join the weekly review at t.me/fillbookchat before Monday.",
    "Join the weekly review at discord.gg before Monday.",
    "Read the weekly review at bit.ly before Monday.",
    "Read the weekly review at trades.xyz before Monday.",
    "Read the weekly review at example.shop/review before Monday.",
    "Review your trades every week ⁣--⁣ it adds up over a month.",
  ])("3: refuses an X post with a disguised or newer link: %s", async (text) => {
    await refused(post(text));
  });

  const edit = async (text: string) => {
    vi.stubEnv("APP_API_TOKEN", "app-token-for-tests");
    const { res, out } = response();
    await approvalsHandler({ method: "POST", query: {}, headers: { authorization: "Bearer app-token-for-tests" }, body: { campaignAssetId: assets()[0]!.id, action: "edit", text } } as any, res);
    return out;
  };

  it.each([
    ["x_post", () => xBody(1)],
    ["article", () => envelope(1, "article")],
  ])("4: an owner edit of a %s drops HQ's attestation, verdict and reason", async (_type, raw) => {
    expect((await call(raw())).status).toBe(201);
    for (const text of ["My own rewrite about reviewing closed trades on Sunday.", "A second rewrite about tagging setups before the open."]) {
      expect((await edit(text)).status).toBe(200);
      const latest = db.rows("content_versions").at(-1)!.metadata;
      expect(latest).toMatchObject({ source: "hq_handoff", ownerEdited: true, verdict: "not run on your edit", revisionCount: 0, deskReason: "Edited by you. HQ's record covered the first version only." });
      expect(latest.hqAttestation).toBeUndefined();
    }
    expect(db.rows("content_versions")[0]!.metadata.hqAttestation.attestation).toBe("hq"); // version 1 keeps its record
  });

  it("5: an owner edit of a signed X post passes the same checks as intake", async () => {
    expect((await call(xBody(1))).status).toBe(201);
    for (const text of [
      "Read the weekly review at journal.ai before Monday.",
      "Close the week by asking readers to sign up today.", // brand vocabulary
      "Get the 50% off offer before the weekend review ends.",
      "Review the week, then act⁣now on the tagged setups.",
      "Fillbook works with any broker you already use.",
      "Too short.",
      "Review the closed trades. ".repeat(80), // over 2000
      "A rewrite with a NUL \u0000 character inside it.",
    ]) {
      expect((await edit(text)).status, text.slice(0, 60)).toBe(422);
    }
    expect(db.rows("content_versions")).toHaveLength(1);
    db.fail.add("content_versions.select");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await edit("My own rewrite about reviewing closed trades on Sunday.")).status).toBe(500);
    expect(db.rows("content_versions")).toHaveLength(1);
  });

  it.each([
    ["NUL in a typed body", () => article("A weekly review of imported trades \u0000 with notes.")],
    ["an unpaired high surrogate", () => article("A weekly review of imported trades \uD800 with notes.")],
    ["an unpaired low surrogate in a post", () => post("A weekly review of imported trades \uDC00 with notes.")],
    ["NUL in a desk reason", () => xBody(1, { desk: { decision: "ready", reason: "ok\u0000" } })],
    ["NUL in an image brief", () => xBody(1, { imageBrief: "import screen\u0000 with sample data" })],
  ])("6: refuses %s with 422 before any storage", async (_name, raw) => {
    await refused(raw(), /NUL character or an unpaired surrogate/);
  });

  it("6: keeps a paired surrogate", async () => {
    expect((await call(article("A weekly review of imported trades \u{1F4C8} with notes."))).status).toBe(201);
  });

  it("7: the content key ignores invisible characters and keeps combining marks", () => {
    expect(contentKey("weekly rev͏iew️ of trades")).toBe(contentKey("weekly review of trades"));
    expect(contentKey("weekly rev⁣iew of trades")).toBe(contentKey("weekly review of trades"));
    expect(contentKey("किताब")).not.toBe(contentKey("कतब"));
    expect(contentKey("ガ")).toBe(contentKey("ガ")); // composed and decomposed are one
  });

  it("7: refuses a near-copy of a draft approved but not yet posted", async () => {
    expect((await call(xBody(1))).status).toBe(201);
    Object.assign(db.rows("campaigns")[0]!, { status: "approved", decided_at: at(-DAY).toISOString() });
    const near = await call(post(`${TOPICS[1]} Today.`, 2));
    expect(near).toEqual({ status: 409, body: { error: "duplicate: too close to a draft approved in the last 30 days" } });
    expect(db.rows("hq_intake_receipts")).toHaveLength(1);
    db.rows("campaigns")[0]!.decided_at = at(-31 * DAY).toISOString();
    expect((await call(post(`${TOPICS[1]} Today.`, 3))).status).toBe(201);
  });
});

describe("re-review findings e999d63", () => {
  const post = (text: string, n = 1) => xBody(n, { text });
  const article = (text: string, n = 1) => envelope(n, "article", text);
  const refused = async (raw: string, message: RegExp) => {
    const out = await call(raw);
    expect(out.status, JSON.stringify(out.body)).toBe(422);
    expect(out.body.error).toMatch(message);
    expect(db.touched.size).toBe(0);
  };

  it.each(["\u2010", "\u2011", "\u2212", "\u2012", "\u2013", "\u2014", "\u2015", "\u2043", "\uFE63", "\uFF0D"])("M1: a claim written with the hyphen look-alike %j is refused", async (dash) => {
    await refused(article(`This journal gives every futures trader a real${dash}time view.`), /real-time/);
    await refused(article(`Connecting an account here is read${dash}only for every trader.`), /read-only/);
    await refused(post(`This journal gives every futures trader a real${dash}time view.`), /dash|real-time/);
  });

  it.each(["\u0001", "\u0008", "\u000B", "\u000C", "\u001B", "\u007F", "\u0085", "\u009F", "\u2800"])("M2: refuses %j in any intake text", async (ch) => {
    const text = `A weekly review of imported${ch}trades with notes.`;
    await refused(article(text), /control character or a blank braille/);
    await refused(post(text), /control character or a blank braille/);
    await refused(xBody(1, { imageBrief: `import screen${ch}with sample data` }), /control character or a blank braille/);
  });

  it("M2: keeps tab, newline and return, and holds an owner edit to the same rule", async () => {
    expect((await call(article("A weekly review\r\n\tof imported trades with notes."))).status).toBe(201);
    expect(await hqEditProblem(db.client, false, "A rewrite with a blank\u2800pattern inside it.")).toMatch(/blank braille/);
    expect(await hqEditProblem(db.client, false, "A rewrite\r\n\twith ordinary line breaks inside it.")).toBeNull();
  });

  it.each(["\u200B", "\u200D", "\u00AD", "\u2063", "\uFE0F", "\u034F", "\u{E0061}", "\u200E"])("M3: refuses %j between Latin letters or digits", async (ch) => {
    await refused(article(`A weekly rev${ch}iew of imported trades with notes.`), /invisible character inside a word/);
    await refused(article(`A weekly review of 1${ch}0 imported trades with notes.`), /invisible character inside a word/);
    await refused(article(`A weekly rev*${ch}*iew of imported trades with notes.`), /invisible character inside a word/);
    await refused(xBody(1, { imageBrief: `import scr${ch}een with sample data` }), /imageBrief refused: it has an invisible/);
  });

  it("M3: keeps emoji joiners, variation selectors, keycaps and flags", async () => {
    const text = "Weekly review \u{1F468}\u200D\u{1F469}\u200D\u{1F467} of trades \u2764\uFE0F step 1\uFE0F\u20E32\uFE0F\u20E3 done \u{1F3F4}\u{E0067}\u{E0062}\u{E007F} ok.";
    expect((await call(article(text))).status).toBe(201);
  });

  const EXISTING = [
    ["soft hyphens", TOPICS[2]!.replace(/(\w{2})(\w{2})/g, "$1\u00AD$2")],
    ["fullwidth letters", TOPICS[2]!.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))],
    ["invisible characters as spaces", TOPICS[2]!.replace(/ /g, "\u2063")],
    ["emphasis inside words", TOPICS[2]!.replace(/(\w{2})(\w{2})/g, "$1**$2")],
  ];

  it.each(EXISTING)("M4: a recent post stored with %s still counts as the same post", async (_name, stored) => {
    db.rows("x_own_posts").push({ text: stored, created_at: at(-DAY).toISOString() });
    expect(await call(post(TOPICS[2]!))).toEqual({ status: 409, body: { error: "duplicate: too close to a post from the last 30 days" } });
  });

  it.each(["in_review", "approved"])("M4: an existing %s draft is normalised before the comparison", async (status) => {
    db.rows("campaigns").push({ id: "old", status, decided_at: status === "approved" ? at(-DAY).toISOString() : null });
    db.rows("campaign_assets").push({ id: "old-asset", campaign_id: "old", asset_type: "x_feed_post", stage: status === "approved" ? "approved" : "ready_for_owner" });
    db.rows("content_versions").push({ id: "old-version", campaign_asset_id: "old-asset", version: 1, body: EXISTING[0]![1], metadata: {} });
    expect((await call(post(TOPICS[2]!))).status).toBe(409);
  });

  it.each([
    "The 5 \u00B5s timestamp gap shows up in the fill log each week.",
    "Compare \u0394x with \u03A3pnl across the week of imported trades.",
    "Track \u03B2adj, \u03B8day, \u03C0r and \u03C3x for each tagged setup weekly.",
    "The \u03BCm, \u0394P and 2\u03C3 columns summarise each imported week.",
  ])("L5: keeps an ordinary formula: %s", async (text) => {
    expect((await call(article(text))).status).toBe(201);
  });

  it.each(["j\u03BFurnal", "rev\u03B9ew", "\u0391ccount", "\u03B5ntry", "guar\u0430ntee"])("L5: still refuses the look-alike in %s", async (word) => {
    await refused(article(`A weekly ${word} of imported trades with notes.`), /mixes Latin/);
  });

  it.each([
    ["an HTML comment", "This journal is guaran<!-- x -->teed to help every futures trader.", /HTML comment/],
    ["a lone comment opener", "A weekly review of imported trades <!-- with notes.", /HTML comment/],
    ["a named entity", "This journal is guaran&shy;teed to help every futures trader.", /HTML entity/],
    ["a decimal entity", "This journal is guaran&#8203;teed to help every futures trader.", /HTML entity/],
    ["a hex entity without a semicolon", "This journal is guaran&#x200B teed to help every futures trader.", /HTML entity/],
    ["a claim split by a backslash before a letter", "This journal is guaran\\teed to help every futures trader.", /guarantee/],
    ["an escaped markdown marker", "This journal is guar\\*\\*anteed to help every futures trader.", /backslash inside a word/],
    ["an escaped hyphen", "This journal gives a real\\-time view to every futures trader.", /backslash inside a word/],
  ])("L6: refuses %s", async (_name, text, message) => {
    await refused(article(text), message);
    await refused(post(text), /refused|dash|link/);
  });

  it.each(["\u2012", "\u2015", "\u2E3A", "\u2E3B", "\uFE31", "\uFE32", "\uFE58"])("R1: an X post refuses the long dash %j", async (dash) => {
    await refused(post(`Review your closed trades each week ${dash} it adds up over a month.`), /dash/);
    await refused(post(`Review your closed trades each week${dash}it adds up over a month.`), /dash/);
  });

  it.each(["g\u03BCaranteed", "g\u03C3aranteed", "\u03B1utomatic", "gu\u03B1ranteed", "\u03C1roven to help"])("R2: a long word with a Greek letter is refused: %s", async (word) => {
    await refused(article(`This journal is ${word} for every futures trader.`), /mixes Latin/);
  });

  it.each([
    "Name the \u0393 and \u0398 and \u039B terms, then \u03B4x, \u03B3y, \u03B6n, \u03BEk, \u03C8t and \u03C9n in each weekly note.",
    "Rows \u03B7 and \u03C1 and \u03B1 and \u03BD and \u03C4 label each column of the weekly sheet.",
    "Plot \u03A8 against \u03A9 and \u03B1\u03B2 for each imported week.",
  ])("R4: keeps wider formula letters in short words: %s", async (text) => {
    expect((await call(article(text))).status).toBe(201);
  });

  it.each([
    "Open C:\\Users\\me\\trades.csv and import the weekly file today.",
    "Match the pattern \\d+ against each imported row in the weekly sheet.",
    "Name the columns snake\\_case and keep one row per trade each week.",
  ])("R3: keeps a backslash that does not escape punctuation: %s", async (text) => {
    expect((await call(article(text))).status).toBe(201);
  });

  it.each([
    "This journal is gua\\ranteed to help every futures trader.",
    "This journal gives a real\\time view to every futures trader.",
    "This journal is guar\\_anteed to help every futures trader.",
  ])("R3: a claim split by a backslash is still caught as a claim: %s", async (text) => {
    await refused(article(text), /guarantee|real-time/);
  });

  it.each(["&shy", "&amp", "&nbsp", "&lt", "&gt", "&quot", "&copy", "&reg"])("R5: refuses the legacy entity %s without a semicolon", async (entity) => {
    await refused(article(`This journal is guaran${entity}teed to help every futures trader.`), /HTML entity/);
    await refused(article(`Weekly review of imported trades ${entity} with notes.`), /HTML entity/);
  });

  it("R5: keeps ordinary ampersands", async () => {
    expect((await call(article("Q&A, R&D, S&P500 and AT&T fills in the weekly review of trades."))).status).toBe(201);
  });

  it("L6: keeps ampersands and a backslash that is not inside a word", async () => {
    expect((await call(article("Q&A on P&L; risk & reward, AT&T fills, and a lone \\ mark."))).status).toBe(201);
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
    expect((await call(xBody(3, {}, { when: at(7 * DAY) }), { now: at(7 * DAY) })).status).toBe(201);
  });

  it("takes at most 2 video packages in any 7 days, and other types do not use those places", async () => {
    for (const raw of [envelope(1), envelope(2), envelope(3, "article")]) expect((await call(raw)).status).toBe(201);
    expect((await call(envelope(4))).status).toBe(429);
    expect((await call(envelope(4, undefined, undefined, {}, { when: at(7 * DAY) }), { now: at(7 * DAY) })).status).toBe(201);
  });

  it("never exceeds a weekly cap when requests arrive at once", async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => call(envelope(n))));
    expect(results.filter((r) => r.status === 201).length).toBeLessThanOrEqual(2);
    expect(assets().length).toBeLessThanOrEqual(2);
  });

  it("never takes two near-copy X posts that arrive at once", async () => {
    const text = TOPICS[1]!;
    const both = await Promise.all([call(xBody(1, { text })), call(xBody(2, { text: `${text} Today.` }))]);
    expect(both.filter((r) => r.status === 201).length).toBeLessThanOrEqual(1);
    expect(assets().length).toBeLessThanOrEqual(1);
    // Whatever was held back left no receipt, and a retry is refused as a copy or accepted once.
    expect(db.rows("hq_intake_receipts")).toHaveLength(assets().length);
  });

  it("holds an X post while a near-copy is still being received", async () => {
    db.rows("hq_intake_receipts").push({ idempotency_key: "other", nonce: "n", content_key: "c", intake_type: "x_post", hq_draft_id: "hq-77", status: "pending", x_text: `${TOPICS[1]} Today.`, campaign_id: "c-77", created_at: NOW.toISOString() });
    expect((await call(xBody(1))).status).toBe(503);
    expect(assets()).toHaveLength(0);
    expect(db.rows("hq_intake_receipts")).toHaveLength(1);
  });

  it("limits all types together to 10 in 10 minutes", async () => {
    for (let n = 0; n < 10; n++) expect((await call(envelope(n, "article"))).status).toBe(201);
    expect((await call(envelope(10, "article"))).status).toBe(429);
  });
});

describe("hq draft intake: fails closed", () => {
  it.each(["hq_intake_receipts.select", "hq_intake_receipts.insert", "brand_rules.select", "content_versions.select", "campaign_assets.select", "x_own_posts.select", "campaigns.insert", "campaign_assets.insert"])(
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

  const later = at(HQ_INTAKE_PENDING_LEASE_MS + 1);
  const visible = () => assets().filter((a) => db.rows("campaigns").find((c) => c.id === a.campaign_id)?.status === "in_review");

  it("settles a half-built draft that could not be retired, after the lease, with one visible draft", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.fail.add("campaigns.update");
    const raw = envelope(1);
    expect((await call(raw)).status).toBe(503);
    db.fail.clear();
    expect((await call(raw)).status).toBe(503); // within the lease: nothing is touched
    expect(assets()).toHaveLength(1);
    expect((await call(raw, { now: later })).status).toBe(201);
    expect(visible()).toHaveLength(1);
    expect(db.rows("campaigns").map((c) => c.status)).toEqual(["retired", "in_review"]);
    expect(db.rows("hq_intake_receipts").map((r) => r.status)).toEqual(["stored"]);
  });

  it("marks a finished draft stored when only the receipt write was lost, and never makes a second", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.fail.add("hq_intake_receipts.update");
    const raw = envelope(1);
    expect((await call(raw)).status).toBe(503);
    db.fail.clear();
    expect((await call(raw)).status).toBe(503);
    expect(await call(raw, { now: later })).toEqual({ status: 200, body: { assetId: assets()[0]!.id, duplicate: true } });
    expect(assets()).toHaveLength(1);
    expect(visible()).toHaveLength(1);
  });

  const stale = (campaign: Row | null) => {
    db.rows("hq_intake_receipts").push({ idempotency_key: "dead", nonce: "n", content_key: "c", intake_type: "article", hq_draft_id: "hq-1", status: "pending", campaign_id: "c-dead", campaign_asset_id: "a-dead", created_at: NOW.toISOString() });
    if (campaign) db.rows("campaigns").push({ id: "c-dead", ...campaign });
  };

  it.each([
    ["nothing was written", null],
    ["the campaign was left half built", { status: "draft" }],
    ["our own retirement was left unsettled", { status: "retired" }],
  ])("frees an HQ draft number after the lease when %s", async (_name, campaign) => {
    stale(campaign);
    expect((await call(envelope(1, "article"))).status).toBe(503);
    const raw = envelope(1, "article", undefined, {}, { when: later });
    expect((await call(raw, { now: later })).status).toBe(201);
    expect(db.rows("campaigns").find((c) => c.id === "c-dead")?.status).toBe(campaign ? "retired" : undefined);
    expect(db.rows("hq_intake_receipts")).toHaveLength(1);
  });

  it.each([
    ["is waiting in Approvals", { status: "in_review" }],
    ["was approved", { status: "approved", decided_at: NOW.toISOString() }],
    ["was rejected by the owner", { status: "retired", decided_at: NOW.toISOString() }],
  ])("keeps the receipt after the lease when the draft %s", async (_name, campaign) => {
    stale(campaign);
    expect((await call(envelope(1, "article", undefined, {}, { when: later }), { now: later })).status).toBe(409);
    expect(db.rows("hq_intake_receipts").map((r) => r.status)).toEqual(["stored"]);
    expect(db.rows("campaigns")[0]!.status).toBe(campaign.status);
  });

  it("accepts nothing when a dead attempt cannot be settled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stale({ status: "draft" });
    db.fail.add("campaigns.update");
    expect((await call(envelope(2, "article", undefined, {}, { when: later }), { now: later })).status).toBe(503);
    expect(db.rows("hq_intake_receipts")).toHaveLength(1);
    expect(assets()).toHaveLength(0);
  });
});

describe("hq draft intake: the owner's edit of an HQ draft", () => {
  const edit = async (campaignAssetId: string, text: string) => {
    vi.stubEnv("APP_API_TOKEN", "app-token-for-tests");
    const { res, out } = response();
    await approvalsHandler({ method: "POST", query: {}, headers: { authorization: "Bearer app-token-for-tests" }, body: { campaignAssetId, action: "edit", text } } as any, res);
    return out;
  };

  it("saves a long typed edit and rechecks claims and banned wording", async () => {
    await call(envelope(1, "article"));
    const id = assets()[0]!.id;
    expect((await edit(id, "This journal is guaranteed to help every futures trader improve.")).status).toBe(422);
    expect((await edit(id, "Close the video by asking viewers to sign up today.")).status).toBe(422);
    expect((await edit(id, "Review the closed trades. ".repeat(231))).status).toBe(400); // over 6000
    expect(db.rows("content_versions")).toHaveLength(1);
    expect((await edit(id, "Review the closed trades. ".repeat(200))).status).toBe(200); // over 4000
    expect(db.rows("content_versions")).toHaveLength(2);
  });

  it("keeps the 4000 limit for every other draft", async () => {
    await call(xBody(1));
    expect((await edit(assets()[0]!.id, "a ".repeat(2001))).status).toBe(400);
    expect(db.rows("content_versions")).toHaveLength(1);
  });
});
