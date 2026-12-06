import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { SupabaseCampaignRepository } from "../content/supabaseCampaignRepository.js";
import { X_FEED_POST_ASSET_TYPE } from "../content/dailyXFeedPost.js";
import {
  containsBannedGenericPhrase,
  containsFalseGiveawayClaim,
  containsLink,
  containsOwnPostImpersonationClaim,
  containsUnverifiedClaim,
  dashProblem,
} from "../content/xReplyGuardrails.js";
import { findDraftingNote } from "../content/draftingNotes.js";
import { BrandConstitution } from "../knowledge/brandConstitution.js";
import { SupabaseBrandConstitutionRepository } from "../knowledge/supabaseRepositories.js";
import { findCloseDraft, HQ_HANDOFF_MAX_PER_WINDOW, HQ_HANDOFF_MIN_TOKEN_LENGTH, HQ_HANDOFF_SOURCE, HQ_HANDOFF_WINDOW_MS, xPostTextProblem } from "./hqHandoff.js";

/**
 * The typed HQ draft intake: the receiving side of HQ's GROWTH-OS-INTAKE-CONTRACT.md (fillbook repo, scripts/command-center). Same URL as
 * the older X handoff (POST /api/hq-handoff). DRAFTS ONLY: everything stored waits for the owner at ready_for_owner; nothing here posts,
 * schedules, sends, replies or queues a render.
 *
 *  - OFF unless HQ_DRAFT_INTAKE is exactly "on". Off, this file is never reached and the older handoff behaves as before.
 *  - On, it REPLACES the older handoff on this URL: unsigned requests are refused. It needs a secret of 32+ characters used for nothing else
 *    (HQ_HANDOFF_TOKEN, and HQ_HANDOFF_TOKEN_NEXT while rotating). HQ_HANDOFF=off switches it off too. No secret: 404.
 *  - NOTHING NEW IS ACCEPTED YET. A new draft needs proof that Claude, ChatGPT and Gemini each approved exactly the bytes received. The
 *    contract has HQ check that before sending but defines nothing the receiver can verify, so noApprovalProof refuses every new draft.
 *    Accepting drafts needs a reviewed change that supplies a real verifier.
 *  - Anything that cannot be checked or stored refuses (fails closed). Requests, headers and secrets are never logged or echoed.
 */
export const HQ_INTAKE_RECEIPTS_TABLE = "hq_intake_receipts"; // migration 0058
export const HQ_INTAKE_MAX_SKEW_MS = 5 * 60 * 1000;
export const HQ_INTAKE_MAX_BODY_CHARS = 100_000;
export const HQ_INTAKE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const HQ_INTAKE_WEEKLY_CAPS: Partial<Record<HqIntakeType, number>> = { x_post: 3, video_package: 2 };

export const HQ_TYPED_TYPES = ["video_package", "content_calendar", "article"] as const;
export type HqTypedType = (typeof HQ_TYPED_TYPES)[number];
export type HqIntakeType = "x_post" | HqTypedType;

/**
 * Where each type is stored. The typed ones get their OWN asset types on purpose: "video_script" would queue a render on approval.
 */
export const HQ_TYPED_ASSETS: Record<HqTypedType, { assetType: string; platform: string; label: string }> = {
  video_package: { assetType: "hq_video_package", platform: "video", label: "video package" },
  content_calendar: { assetType: "hq_content_calendar", platform: "planning", label: "content calendar" },
  article: { assetType: "hq_article", platform: "blog", label: "article" },
};

export function isHqTypedAssetType(assetType: unknown): boolean {
  return Object.values(HQ_TYPED_ASSETS).some((a) => a.assetType === assetType);
}

type Env = Record<string, string | undefined>;

export function hqDraftIntakeSwitchedOn(env: Env = process.env): boolean {
  return env.HQ_DRAFT_INTAKE === "on";
}

/** Other credentials this server holds. The intake secret must differ from every one of them. */
const OTHER_SECRET_NAMES = [
  "APP_API_TOKEN",
  "APP_API_TOKEN_PREVIOUS",
  "APP_API_TOKEN_AUTOMATION",
  "CRON_SECRET",
  "FILLBOOK_WEBHOOK_SECRET",
  "SUPABASE_SERVICE_ROLE_KEY",
];

/** The accepted secrets. Removing one from the environment revokes it (a Vercel environment change applies from the next deployment). */
export function hqIntakeSecrets(env: Env = process.env): string[] {
  if (env.HQ_HANDOFF === "off") return [];
  const others = new Set(OTHER_SECRET_NAMES.map((n) => env[n]).filter(Boolean));
  return [env.HQ_HANDOFF_TOKEN, env.HQ_HANDOFF_TOKEN_NEXT].filter(
    (s): s is string => typeof s === "string" && s.length >= HQ_HANDOFF_MIN_TOKEN_LENGTH && !others.has(s),
  );
}

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Constant-time string equality; hashing first means unequal lengths take the same path. */
function same(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export function matchBearer(header: unknown, secrets: string[]): string | null {
  let found: string | null = null;
  for (const secret of secrets) if (same(String(header ?? ""), `Bearer ${secret}`)) found = secret;
  return found;
}

export type HqRefusal = { status: number; error: string };
type Headers = Record<string, string | string[] | undefined>;

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;

/** Contract receiver rules 1 to 3, for a request whose bearer secret already matched. Null when authentic and fresh. */
export function checkSignedRequest(headers: Headers, rawBody: string, secret: string, now: Date): HqRefusal | null {
  const at = String(headers["x-hq-timestamp"] ?? "");
  const expected = createHmac("sha256", secret).update(`${at}\n${rawBody}`).digest("hex");
  if (!same(String(headers["x-hq-signature"] ?? ""), expected)) return { status: 401, error: "bad signature" };
  if (!ISO_UTC.test(at) || !(Math.abs(now.getTime() - Date.parse(at)) <= HQ_INTAKE_MAX_SKEW_MS)) return { status: 401, error: "stale or future timestamp" };
  if (String(headers["idempotency-key"] ?? "") !== sha256(rawBody)) return { status: 400, error: "the idempotency key does not match the body" };
  return null;
}

/**
 * The exact body. Vercel hands a JSON request over already parsed, so it is written out again the way HQ writes it (JSON.stringify). The
 * signature and the idempotency key are then checked against that text: they only match when it is byte for byte what HQ signed. A body
 * serialized any other way is refused.
 */
export function exactBody(body: unknown): string | null {
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body && typeof body === "object") return JSON.stringify(body);
  return null;
}

export interface HqIntakeDraft {
  type: HqIntakeType;
  hqDraftId: string;
  text: string;
  /** x_post only. */
  imageBrief: string | null;
  verdict: string;
  revisionCount: number;
  deskReason: string;
  /** Typed envelopes only. */
  createdAt: string | null;
}

export type HqIntakeParse = { ok: true; draft: HqIntakeDraft } | ({ ok: false } & HqRefusal);

const HQ_ID = /^hq-\d{1,15}$/;
const ISO_ANY = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)$/;
/** The link and dash rules HQ's own sender applies to an X post (handoff.mjs postOk), on top of ours. */
const HQ_LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|io|co|net|org|app|dev)\b/i;
/** Hooks, reply ideas and notes are HQ suggestions; their labels inside a post mean they came along. */
const SUGGESTION_LABEL = /^[\s*#_>-]*(?:hook|reply angles?|reply ideas?|image brief|notes for the owner)\b[\s*_]*:/im;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function exactKeys(v: unknown, keys: string[]): v is Record<string, unknown> {
  if (!isObject(v)) return false;
  const got = Object.keys(v);
  return got.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
}

/** Contract bodies A and B: exactly their fields, nothing unknown, nothing trimmed or coerced. */
export function parseHqIntakeBody(rawBody: string): HqIntakeParse {
  const bad = (error: string, status = 400): HqIntakeParse => ({ ok: false, status, error });
  let b: unknown;
  try {
    b = JSON.parse(rawBody);
  } catch {
    return bad("the body is not JSON");
  }
  if (!isObject(b)) return bad("the body must be a JSON object");

  if ("type" in b || "version" in b) {
    if (!exactKeys(b, ["version", "type", "hqDraftId", "createdAt", "body", "contentSha256"])) return bad("the envelope must have exactly version, type, hqDraftId, createdAt, body and contentSha256");
    if (b.version !== 1) return bad("version must be 1");
    const type = HQ_TYPED_TYPES.find((t) => t === b.type);
    if (!type) return bad("type must be video_package, content_calendar or article");
    if (typeof b.hqDraftId !== "string" || !HQ_ID.test(b.hqDraftId)) return bad("hqDraftId must be hq-<number>");
    if (typeof b.createdAt !== "string" || !ISO_ANY.test(b.createdAt) || !Number.isFinite(Date.parse(b.createdAt))) return bad("createdAt must be an ISO time");
    if (typeof b.body !== "string" || b.body.length < 20 || b.body.length > 20000) return bad("body must be 20-20000 characters");
    if (b.contentSha256 !== sha256(b.body)) return bad("contentSha256 does not match the body");
    return { ok: true, draft: { type, hqDraftId: b.hqDraftId, text: b.body, imageBrief: null, verdict: "not stated", revisionCount: 0, deskReason: "", createdAt: b.createdAt } };
  }

  if (!exactKeys(b, ["hqDraftId", "role", "platform", "contentType", "text", "imageBrief", "compliance", "desk"])) return bad("the X post body must have exactly the contract's fields");
  if (typeof b.hqDraftId !== "string" || !HQ_ID.test(b.hqDraftId)) return bad("hqDraftId must be hq-<number>");
  if (b.role !== "social" || b.platform !== "x" || b.contentType !== "x_post") return bad("role, platform and contentType must be social, x and x_post");
  if (typeof b.text !== "string" || b.text.length < 20 || b.text.length > 2000 || b.text !== b.text.trim()) return bad("text must be 20-2000 characters with no surrounding space");
  if (b.imageBrief !== null && (typeof b.imageBrief !== "string" || b.imageBrief.length < 8 || b.imageBrief.length > 240)) return bad("imageBrief must be null or 8-240 characters");
  const compliance = b.compliance;
  if (!exactKeys(compliance, ["verdict", "revisionCount"])) return bad("compliance must have exactly verdict and revisionCount");
  const revisionCount = compliance.revisionCount;
  if (typeof revisionCount !== "number" || !Number.isInteger(revisionCount) || revisionCount < 0 || revisionCount > 50) return bad("compliance.revisionCount must be a whole number 0-50");
  if (compliance.verdict !== "PASS") return bad("unreviewed: compliance.verdict must be PASS", 422);
  const desk = b.desk;
  if (!exactKeys(desk, ["decision", "reason"])) return bad("desk must have exactly decision and reason");
  if (desk.decision !== "ready" || typeof desk.reason !== "string" || desk.reason.length > 300) return bad("desk.decision must be ready with a reason of at most 300 characters");
  return { ok: true, draft: { type: "x_post", hqDraftId: b.hqDraftId, text: b.text, imageBrief: b.imageBrief, verdict: "PASS", revisionCount, deskReason: desk.reason, createdAt: null } };
}

/** HQ's claimscheck.mjs rules that our shared guards do not already cover. No negation excuses here: unsure means refused. */
const EXTRA_CLAIM_RULES: Array<[RegExp, string]> = [
  [/\bread[- ]only\b/i, 'says "read-only"'],
  [/\b\d{1,3}\s?%\s*off\b|\bdiscount(s|ed)?\b|\bcoupon\b|\bpromo(tion)? code\b|\bfree for life\b|\blifetime (deal|access)\b/i, "mentions a discount or lifetime offer"],
  [/\b\d[\d,]*\+?\s+(active\s+)?(traders|users|customers|members)\b|#1\b|\bbest[- ]rated\b|\baward[- ]winning\b/i, "states a user count, ranking or award without evidence"],
  [/\blimited[- ]time\b|\bonly \d+ (spots?|left)\b|\bact now\b|\bends (today|tonight|soon)\b|\blast chance\b/i, "uses urgency or scarcity"],
  [/\byou should (buy|sell|take|enter|short|long)\b|\bprice target\b|\bwill (go|move) (up|down)\b/i, "gives trading advice or a prediction"],
];

/** Lookalikes, invisible characters and curly quotes must not hide a phrase. */
const normalise = (t: string) =>
  t.normalize("NFKC").replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/g, "").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');

/** Claim and banned-wording checks on every field the owner could publish from. Null when clean. Throws if the brand rules cannot be read. */
export async function contentProblem(draft: HqIntakeDraft, brand: BrandConstitution): Promise<string | null> {
  const fields: Array<[string, string]> = [["text", draft.text]];
  if (draft.imageBrief) fields.push(["imageBrief", draft.imageBrief]);
  if (draft.type === "x_post") {
    if (/[\u2013\u2014]/.test(draft.text) || HQ_LINK.test(draft.text) || containsLink(draft.text)) return "text must not contain a link or a dash";
    if (SUGGESTION_LABEL.test(draft.text)) return "text carries a hook, reply idea or note section; only the post itself is accepted";
    const problem = xPostTextProblem(draft.text) ?? findDraftingNote(draft.text);
    if (problem) return `text refused: ${problem}`;
  }
  for (const [name, value] of fields) {
    const t = normalise(value);
    const shared = containsUnverifiedClaim(t) ?? containsFalseGiveawayClaim(t) ?? containsOwnPostImpersonationClaim(t) ?? containsBannedGenericPhrase(t) ?? (draft.type === "x_post" && name === "text" ? dashProblem(t) : null);
    const reason = shared?.reason ?? EXTRA_CLAIM_RULES.find(([re]) => re.test(t))?.[1];
    if (reason) return `${name} refused: it ${reason}`;
    const vocabulary = await brand.checkVocabulary(t);
    if (vocabulary.length > 0) return `${name} refused: banned wording "${vocabulary[0]!.matchedPhrase}"`;
  }
  return null;
}

/** Null only when there is proof that all three reviewers approved exactly rawBody; otherwise why not. */
export type ApprovalProofCheck = (rawBody: string, headers: Headers) => string | null;

/** The contract defines no approval proof the receiver can verify, so there is none to accept. */
export const noApprovalProof: ApprovalProofCheck = () =>
  "no verifiable proof that Claude, ChatGPT and Gemini approved exactly this payload: the intake contract defines none yet";

/** Case, spacing and punctuation differences are the same content (HQ's postKey). */
export function contentKey(text: string): string {
  return sha256(text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());
}

export type HqIntakeResult = { status: number; body: Record<string, unknown> };

const refuse = (status: number, error: string): HqIntakeResult => ({ status, body: { error } });

interface Receipt {
  status: string;
  campaign_asset_id: string | null;
}

async function findReceipt(client: SupabaseClient, key: string): Promise<Receipt | null> {
  const { data, error } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).select("status, campaign_asset_id").eq("idempotency_key", key).maybeSingle();
  if (error) throw new Error("receipt lookup failed");
  return (data as Receipt | null) ?? null;
}

function knownKey(receipt: Receipt): HqIntakeResult {
  if (receipt.status === "stored" && receipt.campaign_asset_id) return { status: 200, body: { assetId: receipt.campaign_asset_id, duplicate: true } };
  return refuse(409, "an earlier attempt with this key has not finished; nothing new was created");
}

/** Drafts the older handoff stored (no receipt): they still count for duplicates and the weekly X cap. */
async function olderHandoffRows(client: SupabaseClient): Promise<Array<{ body: string; created_at: string; metadata: Record<string, unknown> | null }>> {
  const { data, error } = await client
    .from("content_versions")
    .select("body, created_at, metadata")
    .filter("metadata->>source", "eq", HQ_HANDOFF_SOURCE)
    .filter("metadata->>hqIntake", "is", null)
    .eq("version", 1)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error("earlier handoff lookup failed");
  return (data ?? []) as Array<{ body: string; created_at: string; metadata: Record<string, unknown> | null }>;
}

async function countReceipts(client: SupabaseClient, since: Date, type?: HqIntakeType): Promise<number> {
  let query = client.from(HQ_INTAKE_RECEIPTS_TABLE).select("idempotency_key", { count: "exact", head: true }).gt("created_at", since.toISOString());
  if (type) query = query.eq("intake_type", type);
  const { count, error } = await query;
  if (error || typeof count !== "number") throw new Error("receipt count failed");
  return count;
}

/** Creates the draft for a reserved receipt. Returns the asset id; on failure the half-built campaign is retired and the error rethrown. */
async function createDraft(client: SupabaseClient, draft: HqIntakeDraft, key: string, now: Date): Promise<string> {
  const typed = draft.type === "x_post" ? null : HQ_TYPED_ASSETS[draft.type];
  const label = typed?.label ?? "X draft";
  const platform = typed?.platform ?? "x";
  const assetType = typed?.assetType ?? X_FEED_POST_ASSET_TYPE;
  const repo = new SupabaseCampaignRepository(client);

  const { data: opp, error: oppError } = await client
    .from("opportunities")
    .insert({
      title: `HQ ${label}: ${draft.hqDraftId}`,
      score: 0,
      urgency: "normal",
      confidence: 1,
      rationale: "Draft handed over by HQ for the owner to review. Nothing is posted or scheduled from it.",
      recommended_channels: [platform],
      recommended_campaign_type: assetType,
      approval_class: "EXTERNAL_DRAFT",
      signal_ids: [],
      status: "actioned",
    })
    .select("id")
    .single();
  if (oppError) throw new Error("opportunity insert failed");

  const campaignId = await repo.createCampaign((opp as { id: string }).id, `HQ ${label} ${draft.hqDraftId}`);
  try {
    const assetId = await repo.createCampaignAsset(campaignId, platform, assetType);
    await repo.insertContentVersion(assetId, 1, draft.text, {
      source: HQ_HANDOFF_SOURCE,
      hqIntake: draft.type,
      // Only an X post carries hqDraftId, which the older handoff dedupes on; one HQ draft number may also have typed envelopes.
      ...(typed ? { hqSourceDraftId: draft.hqDraftId, hqCreatedAt: draft.createdAt } : { hqDraftId: draft.hqDraftId }),
      hqIdempotencyKey: key,
      verdict: draft.verdict,
      revisionCount: draft.revisionCount,
      deskReason: draft.deskReason,
      imageBrief: draft.imageBrief,
    });
    await repo.updateAssetStage(assetId, "ready_for_owner");
    const { error: statusError } = await client.from("campaigns").update({ status: "in_review", updated_at: now.toISOString() }).eq("id", campaignId);
    if (statusError) throw new Error("campaign status update failed");
    const { error: receiptError } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).update({ status: "stored", campaign_asset_id: assetId }).eq("idempotency_key", key);
    if (receiptError) throw new Error("receipt update failed");
    return assetId;
  } catch (err) {
    const { error: retireError } = await client.from("campaigns").update({ status: "retired" }).eq("id", campaignId);
    // A half-built draft that could not be retired keeps its receipt, so a retry cannot create a second one.
    if (retireError) throw new KeepReceipt();
    throw err;
  }
}

class KeepReceipt extends Error {}

async function release(client: SupabaseClient, key: string): Promise<void> {
  const { error } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).delete().eq("idempotency_key", key).eq("status", "pending");
  if (error) console.warn("[hq-intake] a pending receipt could not be released");
}

export interface HqIntakeOptions {
  now?: Date;
  approvalProblem?: ApprovalProofCheck;
}

/** Everything after authentication: contract rules 4, 5 and 7 plus the content checks, caps and duplicate detection. */
export async function receiveHqDraft(
  client: SupabaseClient,
  draft: HqIntakeDraft,
  rawBody: string,
  headers: Headers,
  options: HqIntakeOptions = {},
): Promise<HqIntakeResult> {
  const now = options.now ?? new Date();
  const key = sha256(rawBody);

  const known = await findReceipt(client, key);
  if (known) return knownKey(known);

  const problem = await contentProblem(draft, new BrandConstitution(new SupabaseBrandConstitutionRepository(client)));
  if (problem) return refuse(422, problem);
  const unapproved = (options.approvalProblem ?? noApprovalProof)(rawBody, headers);
  if (unapproved) return refuse(422, unapproved);

  const sameId = await client.from(HQ_INTAKE_RECEIPTS_TABLE).select("idempotency_key").eq("intake_type", draft.type).eq("hq_draft_id", draft.hqDraftId).maybeSingle();
  if (sameId.error) throw new Error("receipt lookup failed");
  if (sameId.data) return refuse(409, "hqDraftId already received with different content");

  const fingerprint = contentKey(draft.text);
  const older = await olderHandoffRows(client);
  if (draft.type === "x_post" && older.some((r) => r.metadata?.hqDraftId === draft.hqDraftId)) return refuse(409, "hqDraftId already stored by the earlier handoff");
  if (older.some((r) => contentKey(r.body) === fingerprint)) return refuse(409, "duplicate: the same content was already handed over");
  if (draft.type === "x_post") {
    const closeTo = await findCloseDraft(client, draft.text, now, { failClosed: true });
    if (closeTo) return refuse(409, `duplicate: too close to ${closeTo}`);
  }

  // Reserve the key first: the table's unique constraints are the replay and exact-duplicate protection, also between concurrent requests.
  const { error: reserveError } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).insert({
    idempotency_key: key,
    intake_type: draft.type,
    hq_draft_id: draft.hqDraftId,
    content_key: fingerprint,
    status: "pending",
    created_at: now.toISOString(),
  });
  if (reserveError) {
    if (reserveError.code !== "23505") throw new Error("receipt insert failed");
    const raced = await findReceipt(client, key);
    return raced ? knownKey(raced) : refuse(409, "duplicate: the same content or hqDraftId was already received");
  }

  try {
    // Counted AFTER the reservation is written, own row included: two requests at once can never both slip under a cap.
    const cap = HQ_INTAKE_WEEKLY_CAPS[draft.type];
    if (cap !== undefined) {
      const since = new Date(now.getTime() - HQ_INTAKE_WEEK_MS);
      const earlier = draft.type === "x_post" ? older.filter((r) => Date.parse(r.created_at) > since.getTime()).length : 0;
      if ((await countReceipts(client, since, draft.type)) + earlier > cap) {
        await release(client, key);
        return refuse(429, `weekly cap: at most ${cap} ${draft.type === "x_post" ? "X posts" : "video packages"} in any 7 days`);
      }
    }
    if ((await countReceipts(client, new Date(now.getTime() - HQ_HANDOFF_WINDOW_MS))) > HQ_HANDOFF_MAX_PER_WINDOW) {
      await release(client, key);
      return refuse(429, "too many handoffs in the last 10 minutes; retry later");
    }
    return { status: 201, body: { assetId: await createDraft(client, draft, key, now) } };
  } catch (err) {
    if (!(err instanceof KeepReceipt)) await release(client, key);
    throw err;
  }
}

/** The route handler while HQ_DRAFT_INTAKE is "on". Runs before the app-token check, with its own secret. */
export async function handleHqDraftIntake(
  req: VercelRequest,
  res: VercelResponse,
  getClient: () => SupabaseClient,
  options: HqIntakeOptions = {},
): Promise<void> {
  const send = (result: HqIntakeResult) => {
    res.status(result.status).json(result.body);
  };
  const secrets = hqDraftIntakeSwitchedOn() ? hqIntakeSecrets() : [];
  if (secrets.length === 0) return send(refuse(404, "Not found"));
  if (req.method !== "POST") return send(refuse(405, "Method not allowed"));
  const secret = matchBearer(req.headers.authorization, secrets);
  if (!secret) return send(refuse(401, "Unauthorized"));

  let rawBody: string | null;
  try {
    rawBody = exactBody(req.body); // reading req.body parses it, and throws on invalid JSON
  } catch {
    rawBody = null;
  }
  if (rawBody === null) return send(refuse(400, "the body is not JSON"));
  if (rawBody.length > HQ_INTAKE_MAX_BODY_CHARS) return send(refuse(413, "the body is too large"));

  const now = options.now ?? new Date();
  const unauthentic = checkSignedRequest(req.headers, rawBody, secret, now);
  if (unauthentic) return send(refuse(unauthentic.status, unauthentic.error));
  if (secrets.some((s) => rawBody.includes(s))) return send(refuse(422, "the body contains a secret"));
  const parsed = parseHqIntakeBody(rawBody);
  if (!parsed.ok) return send(refuse(parsed.status, parsed.error));

  try {
    send(await receiveHqDraft(getClient(), parsed.draft, rawBody, req.headers, { ...options, now }));
  } catch {
    // No detail: a storage error message could quote the request. A missing migration 0058 lands here.
    console.warn("[hq-intake] storage or rule check unavailable; the draft was not accepted");
    send(refuse(503, "intake unavailable; the draft was not accepted"));
  }
}
