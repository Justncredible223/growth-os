import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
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
import { EMPHASIS, findCloseDraft, HQ_HANDOFF_MAX_PER_WINDOW, HQ_HANDOFF_MIN_TOKEN_LENGTH, HQ_HANDOFF_SOURCE, HQ_HANDOFF_WINDOW_MS, HQ_REPEAT_OVERLAP, plainText as plain, repeatOverlap, xPostTextProblem } from "./hqHandoff.js";

/**
 * The signed HQ draft intake: the receiving side of HQ's GROWTH-OS-INTAKE-CONTRACT.md (fillbook repo, scripts/command-center) plus
 * approval proof v1. Same URL as the older X handoff (POST /api/hq-handoff). DRAFTS ONLY: everything stored waits for the owner at
 * ready_for_owner; nothing here posts, schedules, sends, replies or queues a render.
 *
 *  - OFF unless HQ_DRAFT_INTAKE is exactly "on". Off, this file is never reached.
 *  - On, it REPLACES the older handoff on this URL: unsigned requests are refused. It needs HQ_EXPORT_SECRET (32+ characters, used for
 *    nothing else; HQ_EXPORT_SECRET_NEXT while rotating). HQ_HANDOFF=off switches it off too. No usable secret: 404.
 *  - A new draft needs the approval proof: three seat records (claude, openai, gemini), each APPROVE, over the SHA-256 of exactly this
 *    payload. IT IS HQ ATTESTATION: it shows what HQ recorded, signed with the shared secret HQ holds. It is NOT independent proof that
 *    any model reviewed or approved anything.
 *  - Anything that cannot be checked or stored refuses (fails closed). Requests, headers and secrets are never logged or echoed.
 */
export const HQ_INTAKE_RECEIPTS_TABLE = "hq_intake_receipts"; // migration 0058
export const HQ_INTAKE_MAX_SKEW_MS = 5 * 60 * 1000;
/** The 6000 limit both sides apply: to the whole request body, approval proof included, as HQ's sender does. */
export const HQ_INTAKE_MAX_REQUEST_CHARS = 6000;
/** A typed envelope's text, and the owner's edit of one. An X post is capped at 2000. */
export const HQ_INTAKE_MAX_TEXT = 6000;
export const HQ_APPROVAL_SEATS = ["claude", "openai", "gemini"] as const;
export const HQ_APPROVAL_MAX_LIFE_MS = 24 * 60 * 60 * 1000;
/**
 * A receipt still 'pending' after this long belongs to an attempt that died: the function serving this route is stopped after 60 seconds
 * (vercel.json), so nothing can still be writing for it.
 */
export const HQ_INTAKE_PENDING_LEASE_MS = 10 * 60 * 1000;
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
  // The older handoff's token: an older HQ release holds it, so it must not open the signed intake.
  "HQ_HANDOFF_TOKEN",
  "HQ_HANDOFF_TOKEN_NEXT",
];

/** The accepted secrets. Removing one from the environment revokes it (a Vercel environment change applies from the next deployment). */
export function hqIntakeSecrets(env: Env = process.env): string[] {
  if (env.HQ_HANDOFF === "off") return [];
  const others = new Set(OTHER_SECRET_NAMES.map((n) => env[n]).filter(Boolean));
  return [env.HQ_EXPORT_SECRET, env.HQ_EXPORT_SECRET_NEXT].filter(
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

export interface HqIntakeRequest extends HqIntakeDraft {
  /** The approval field as sent (unchecked), or undefined when there is none. */
  approval: unknown;
  /** JSON.stringify of the body without "approval", key order as sent: what the approvals must be about. */
  payload: string;
}

export type HqIntakeParse = { ok: true; draft: HqIntakeRequest } | ({ ok: false } & HqRefusal);

const HQ_ID = /^hq-\d{1,15}$/;
const ISO_ANY = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)$/;
/**
 * The link rule for an X post, on top of ours: HQ's own (handoff.mjs postOk) plus more endings and any domain.tld/path. Stricter than HQ's.
 */
const HQ_LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|io|co|net|org|app|dev|ai|me|gg|ly|xyz)\b|\b[a-z0-9-]+\.[a-z]{2,24}\/\S/i;
/** NUL and unpaired surrogates: the database cannot store them. */
const UNSTORABLE = /[\u0000\p{Surrogate}]/u;
/** Control characters other than tab, newline and return, and the blank braille pattern: they show as nothing or as a space. */
const CONTROL_OR_BLANK = /[^\P{Cc}\t\n\r]|\u2800/u;
const CONTROL_REASON = "a control character or a blank braille pattern";
/** Hooks, reply ideas and notes are HQ suggestions; their labels inside a post mean they came along. */
const SUGGESTION_LABEL = /^[\s*#_>-]*(?:hook|reply angles?|reply ideas?|image brief|notes for the owner)\b[\s*_]*:/im;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function exactKeys(v: unknown, keys: string[]): v is Record<string, unknown> {
  if (!isObject(v)) return false;
  const got = Object.keys(v);
  return got.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
}

/** Contract bodies A and B, plus "approval" as the LAST field: exactly their fields, nothing unknown, nothing trimmed or coerced. */
export function parseHqIntakeBody(rawBody: string): HqIntakeParse {
  const bad = (error: string, status = 400): HqIntakeParse => ({ ok: false, status, error });
  let b: unknown;
  let unstorable = false;
  let control = false;
  try {
    b = JSON.parse(rawBody, (name, value) => {
      if (UNSTORABLE.test(name) || (typeof value === "string" && UNSTORABLE.test(value))) unstorable = true;
      if (CONTROL_OR_BLANK.test(name) || (typeof value === "string" && CONTROL_OR_BLANK.test(value))) control = true;
      return value;
    });
  } catch {
    return bad("the body is not JSON");
  }
  if (unstorable) return bad("the body contains a NUL character or an unpaired surrogate", 422);
  if (control) return bad(`the body contains ${CONTROL_REASON}`, 422);
  if (!isObject(b)) return bad("the body must be a JSON object");
  const hasApproval = Object.prototype.hasOwnProperty.call(b, "approval");
  if (hasApproval && Object.keys(b).at(-1) !== "approval") return bad("approval must be the last field", 422);
  const { approval, ...unsigned } = b;
  const request = { approval: hasApproval ? approval : undefined, payload: JSON.stringify(unsigned) };
  b = unsigned;
  if (!isObject(b)) return bad("the body must be a JSON object");

  if ("type" in b || "version" in b) {
    if (!exactKeys(b, ["version", "type", "hqDraftId", "createdAt", "body", "contentSha256"])) return bad("the envelope must have exactly version, type, hqDraftId, createdAt, body and contentSha256");
    if (b.version !== 1) return bad("version must be 1");
    const type = HQ_TYPED_TYPES.find((t) => t === b.type);
    if (!type) return bad("type must be video_package, content_calendar or article");
    if (typeof b.hqDraftId !== "string" || !HQ_ID.test(b.hqDraftId)) return bad("hqDraftId must be hq-<number>");
    if (typeof b.createdAt !== "string" || !ISO_ANY.test(b.createdAt) || !Number.isFinite(Date.parse(b.createdAt))) return bad("createdAt must be an ISO time");
    if (typeof b.body !== "string" || b.body.length < 20 || b.body.length > HQ_INTAKE_MAX_TEXT) return bad(`body must be 20-${HQ_INTAKE_MAX_TEXT} characters`);
    if (b.contentSha256 !== sha256(b.body)) return bad("contentSha256 does not match the body");
    return { ok: true, draft: { ...request, type, hqDraftId: b.hqDraftId, text: b.body, imageBrief: null, verdict: "HQ attested", revisionCount: 0, deskReason: HQ_ATTESTATION_NOTE, createdAt: b.createdAt } };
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
  return { ok: true, draft: { ...request, type: "x_post", hqDraftId: b.hqDraftId, text: b.text, imageBrief: b.imageBrief, verdict: "PASS", revisionCount, deskReason: desk.reason, createdAt: null } };
}

/** HQ's claimscheck.mjs rules that our shared guards do not already cover. No negation excuses here: unsure means refused. */
const EXTRA_CLAIM_RULES: Array<[RegExp, string]> = [
  [/\bread[- ]only\b/i, 'says "read-only"'],
  [/\b\d{1,3}\s?%\s*off\b|\bdiscount(s|ed)?\b|\bcoupon\b|\bpromo(tion)? code\b|\bfree for life\b|\blifetime (deal|access)\b/i, "mentions a discount or lifetime offer"],
  [/\b\d[\d,]*\+?\s+(active\s+)?(traders|users|customers|members)\b|#1\b|\bbest[- ]rated\b|\baward[- ]winning\b/i, "states a user count, ranking or award without evidence"],
  [/\blimited[- ]time\b|\bonly \d+ (spots?|left)\b|\bact now\b|\bends (today|tonight|soon)\b|\blast chance\b/i, "uses urgency or scarcity"],
  [/\byou should (buy|sell|take|enter|short|long)\b|\bprice target\b|\bwill (go|move) (up|down)\b/i, "gives trading advice or a prediction"],
];

/**
 * The readings of a text the checks must all pass, so nothing hides a phrase: invisible characters removed, the same without emphasis
 * markers, and invisible characters read as spaces. A hit in any one refuses.
 */
function readings(text: string): { unmarked: string; all: string[] } {
  const joined = plain(text);
  const unmarked = joined.replace(EMPHASIS, "");
  // A backslash can hide a letter from a phrase ("gua\\ranteed"), so each reading is also taken without them.
  const bare = (t: string) => t.replace(/\\/g, "");
  return { unmarked, all: [...new Set([joined, unmarked, plain(text, " "), bare(joined), bare(unmarked)])] };
}

/**
 * Greek letters used in formulas (NFKC has already turned the micro sign into mu): all but the ones that are Latin letters in another
 * font (Alpha, Beta, Epsilon, Eta, Iota, Kappa, Mu, Nu, Omicron, Rho, Tau, Upsilon, Chi and lowercase epsilon, iota, kappa, omicron,
 * upsilon, chi). Only let through inside a short word (a symbol, a unit), never a long one.
 */
const FORMULA_GREEK = /[\u0393\u0394\u0398\u039B\u039E\u03A0\u03A3\u03A6\u03A8\u03A9\u03B1\u03B2\u03B3\u03B4\u03B6\u03B7\u03B8\u03BB\u03BC\u03BD\u03BE\u03C0\u03C1\u03C2\u03C3\u03C4\u03C6\u03C8\u03C9]/gu;
const FORMULA_WORD_MAX = 5;

/** A Cyrillic or Greek lookalike inside a Latin word. Whole words in one script, and formula letters, are left alone. */
function mixesScripts(text: string): boolean {
  return (text.match(/[\p{L}\p{M}]+/gu) ?? []).some((w) => /\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w.length <= FORMULA_WORD_MAX ? w.replace(FORMULA_GREEK, "") : w));
}

/**
 * An invisible character between two Latin letters or digits. Emoji joiners and variation selectors sit next to emoji, not there.
 */
const HIDDEN_IN_WORD = /[\p{Script=Latin}\p{Nd}]\p{M}*[\p{Cf}\p{Default_Ignorable_Code_Point}]+[\p{Script=Latin}\p{Nd}]/u;
const HTML_COMMENT = /<!--/;
/** Numeric and named entities, and the ones a browser also reads without the semicolon (the Latin-1 set, amp, lt, gt, quot). */
const HTML_ENTITY = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]{1,31};|(?:nbsp|iexcl|cent|pound|curren|yen|brvbar|sect|uml|copy|ordf|laquo|not|shy|reg|macr|deg|plusmn|sup[123]|acute|micro|para|middot|cedil|ordm|raquo|frac1[24]|frac34|iquest|amp|lt|gt|quot))/i;
/** A backslash that escapes punctuation other than an underscore, between two parts of a word. Paths and "\\d" are fine. */
const BACKSLASH_IN_WORD = /[\p{L}\p{N}]\p{M}*\\+(?!_)[\p{P}\p{S}]+[\p{L}\p{N}]/u;

/** Markup and hidden characters that change how a text reads once it is pasted or rendered. */
function disguiseProblem(text: string): string | null {
  const normal = text.normalize("NFKC");
  if ([text, normal, normal.replace(EMPHASIS, "")].some((t) => HIDDEN_IN_WORD.test(t))) return "it has an invisible character inside a word or number";
  const { unmarked, all } = readings(text);
  if (all.some((t) => HTML_COMMENT.test(t))) return "it contains an HTML comment";
  if (all.some((t) => HTML_ENTITY.test(t))) return "it contains an HTML entity";
  if (all.some((t) => BACKSLASH_IN_WORD.test(t))) return "it has a backslash inside a word";
  return null;
}

/** Claim and banned-wording checks on one piece of text. Null when clean. Throws if the brand rules cannot be read. */
export async function wordingProblem(text: string, brand: BrandConstitution): Promise<string | null> {
  const disguise = disguiseProblem(text);
  if (disguise) return disguise;
  const { unmarked, all } = readings(text);
  if (mixesScripts(unmarked)) return "it mixes Latin with Cyrillic or Greek letters inside a word";
  for (const t of all) {
    const shared = containsUnverifiedClaim(t) ?? containsFalseGiveawayClaim(t) ?? containsOwnPostImpersonationClaim(t) ?? containsBannedGenericPhrase(t);
    const reason = shared?.reason ?? EXTRA_CLAIM_RULES.find(([re]) => re.test(t))?.[1];
    if (reason) return `it ${reason}`;
    const vocabulary = await brand.checkVocabulary(t);
    if (vocabulary.length > 0) return `banned wording "${vocabulary[0]!.matchedPhrase}"`;
  }
  return null;
}

/** The link, dash, label and note rules of an X post, on the text as sent and on every reading of it. */
function xShapeProblem(text: string): string | null {
  // Every long dash the hyphen mapping would hide: figure, horizontal bar, two- and three-em, and the presentation forms.
  if ([text, text.normalize("NFKC")].some((t) => /[\u2012-\u2015\u2E3A\u2E3B\uFE31\uFE32\uFE58]/.test(t))) return "text must not contain a link or a dash";
  for (const reading of [text, ...readings(text).all]) {
    // Ideographic full stops read as dots in a web address.
    if (/[–—]/.test(reading) || [reading, reading.replace(/[。｡]/g, ".")].some((t) => HQ_LINK.test(t) || containsLink(t))) return "text must not contain a link or a dash";
    if (SUGGESTION_LABEL.test(reading)) return "text carries a hook, reply idea or note section; only the post itself is accepted";
    const problem = xPostTextProblem(reading) ?? findDraftingNote(reading) ?? dashProblem(reading)?.reason;
    if (problem) return `text refused: ${problem}`;
  }
  return null;
}

/** Claim and banned-wording checks on every field the owner could publish from. Null when clean. Throws if the brand rules cannot be read. */
export async function contentProblem(draft: Pick<HqIntakeDraft, "type" | "text" | "imageBrief">, brand: BrandConstitution): Promise<string | null> {
  const fields: Array<[string, string]> = [["text", draft.text]];
  if (draft.imageBrief) fields.push(["imageBrief", draft.imageBrief]);
  if (draft.type === "x_post") {
    const problem = xShapeProblem(draft.text);
    if (problem) return problem;
  } else {
    // The app holds Approve and Share on a writer's note in any draft, so one is refused here, before it takes a weekly place.
    for (const reading of [draft.text, ...readings(draft.text).all]) {
      const note = findDraftingNote(reading);
      if (note) return `text refused: it contains ${note}`;
    }
  }
  for (const [name, value] of fields) {
    const problem = await wordingProblem(value, brand);
    if (problem) return `${name} refused: ${problem}`;
  }
  return null;
}

/** The owner's edit of a signed-intake draft reruns the intake's own text checks (api/approvals.ts). Null when it may be saved. */
export async function hqEditProblem(client: SupabaseClient, isXPost: boolean, text: string): Promise<string | null> {
  if (UNSTORABLE.test(text)) return "it contains a character that cannot be stored";
  if (CONTROL_OR_BLANK.test(text)) return `it contains ${CONTROL_REASON}`;
  if (isXPost && (text.length < 20 || text.length > 2000)) return "an HQ X post must be 20-2000 characters";
  const brand = new BrandConstitution(new SupabaseBrandConstitutionRepository(client));
  return contentProblem({ type: isXPost ? "x_post" : "article", text, imageBrief: null }, brand);
}

/**
 * What an owner-edited version keeps of a signed-intake draft's metadata. HQ's approval, verdict and reason covered version 1 only, so
 * they are not carried onto text HQ never saw. The app shows the two replacement lines in its HQ note.
 */
export function hqMetadataAfterOwnerEdit(metadata: Record<string, unknown>): Record<string, unknown> {
  if (!metadata.hqIntake) return metadata;
  const { hqAttestation: _attestation, verdict: _verdict, deskReason: _reason, revisionCount: _count, ...rest } = metadata;
  return { ...rest, verdict: "not run on your edit", revisionCount: 0, deskReason: "Edited by you. HQ's record covered the first version only." };
}

export const HQ_ATTESTATION_NOTE = "HQ records an approval from Claude, ChatGPT and Gemini (HQ attestation, not independent proof).";

export interface HqAttestation {
  v: 1;
  attestation: "hq";
  payloadSha256: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  seats: Array<{ seat: string; reviewerId: string; taskId: string; decidedAt: string }>;
}

/** The exact text one seat's signature covers (approval proof v1). */
export function approvalMessage(seat: string, verdict: string, reviewerId: string, taskId: string, decidedAt: string, payloadSha256: string, nonce: string, expiresAt: string): string {
  return ["fillbook-approval-v1", seat, verdict, reviewerId, taskId, decidedAt, payloadSha256, nonce, expiresAt].join("\n");
}

const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const REVIEWER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const TASK_ID = /^[A-Za-z0-9_:.-]{1,128}$/;
const isoUtc = (v: unknown): v is string => typeof v === "string" && ISO_UTC.test(v) && Number.isFinite(Date.parse(v));
const matches = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);

export type HqProofCheck = { ok: true; attestation: HqAttestation } | { ok: false; error: string };

/**
 * Approval proof v1: three seats, in order, each APPROVE, three different reviewer ids, each signed with one accepted secret over this
 * payload's hash, the nonce and the expiry. HQ ATTESTATION, not independent proof from any model.
 */
export function verifyApprovalProof(approval: unknown, payload: string, secrets: string[], now: Date): HqProofCheck {
  const bad = (why: string): HqProofCheck => ({ ok: false, error: `approval proof refused: ${why}` });
  if (approval === undefined) return bad("there is none");
  if (!exactKeys(approval, ["v", "attestation", "payloadSha256", "seats", "issuedAt", "expiresAt", "nonce"])) return bad("it must have exactly v, attestation, payloadSha256, seats, issuedAt, expiresAt and nonce");
  const { v, attestation, payloadSha256, seats, issuedAt, expiresAt, nonce } = approval;
  if (v !== 1 || attestation !== "hq") return bad("v must be 1 and attestation hq");
  if (!matches(payloadSha256, HEX64) || payloadSha256 !== sha256(payload)) return bad("payloadSha256 is not the hash of this payload");
  if (!matches(nonce, NONCE)) return bad("nonce must be 32 lowercase hex characters");
  if (!isoUtc(issuedAt) || !isoUtc(expiresAt)) return bad("issuedAt and expiresAt must be ISO UTC times");
  if (!Array.isArray(seats) || seats.length !== HQ_APPROVAL_SEATS.length) return bad("exactly three seats are required");

  const checked: Array<HqAttestation["seats"][number] & { signature: string }> = [];
  for (const [i, name] of HQ_APPROVAL_SEATS.entries()) {
    const entry: unknown = seats[i];
    if (!exactKeys(entry, ["seat", "verdict", "reviewerId", "taskId", "decidedAt", "signature"])) return bad(`the ${name} seat must have exactly seat, verdict, reviewerId, taskId, decidedAt and signature`);
    const { seat, verdict, reviewerId, taskId, decidedAt, signature } = entry;
    if (seat !== name) return bad("the seats must be claude, openai and gemini, in that order");
    if (verdict !== "APPROVE") return bad(`the ${name} seat did not APPROVE`);
    if (!matches(reviewerId, REVIEWER_ID) || !matches(taskId, TASK_ID) || !isoUtc(decidedAt) || !matches(signature, HEX64)) return bad(`the ${name} seat has a malformed field`);
    checked.push({ seat: name, reviewerId, taskId, decidedAt, signature });
  }
  if (new Set(checked.map((c) => c.reviewerId)).size !== checked.length) return bad("the three reviewer ids must be different");

  const decided = checked.map((c) => Date.parse(c.decidedAt));
  const issued = Date.parse(issuedAt);
  const expires = Date.parse(expiresAt);
  const latest = now.getTime() + HQ_INTAKE_MAX_SKEW_MS;
  if (issued > latest || decided.some((d) => d > latest)) return bad("a time is in the future");
  if (issued < Math.max(...decided)) return bad("issuedAt is before a decision");
  if (expires > Math.min(...decided) + HQ_APPROVAL_MAX_LIFE_MS) return bad("expiresAt is more than 24 hours after a decision");
  if (expires <= issued) return bad("expiresAt is not after issuedAt");
  if (now.getTime() > expires) return bad("it has expired");

  const signedBy = (secret: string) =>
    checked.every((c) => same(c.signature, createHmac("sha256", secret).update(approvalMessage(c.seat, "APPROVE", c.reviewerId, c.taskId, c.decidedAt, payloadSha256, nonce, expiresAt)).digest("hex")));
  if (!secrets.some(signedBy)) return bad("a seat signature does not verify");

  return { ok: true, attestation: { v: 1, attestation: "hq", payloadSha256, nonce, issuedAt, expiresAt, seats: checked.map(({ signature: _signature, ...rest }) => rest) } };
}

/** Case, spacing and punctuation differences are the same content (HQ's postKey). */
export function contentKey(text: string): string {
  return sha256(plain(text).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim());
}

export type HqIntakeResult = { status: number; body: Record<string, unknown> };

const refuse = (status: number, error: string): HqIntakeResult => ({ status, body: { error } });

/** 503 so HQ backs off without spending a try: the receipt is settled after the lease. */
const unfinished = () => refuse(503, "an earlier attempt for this draft has not finished; nothing new was created; retry later");

interface Receipt {
  status: string;
  campaign_asset_id: string;
}

async function findReceipt(client: SupabaseClient, column: "idempotency_key" | "nonce", value: string): Promise<Receipt | null> {
  const { data, error } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).select("status, campaign_asset_id").eq(column, value).maybeSingle();
  if (error) throw new Error("receipt lookup failed");
  return (data as Receipt | null) ?? null;
}

function knownKey(receipt: Receipt): HqIntakeResult {
  return receipt.status === "stored" ? { status: 200, body: { assetId: receipt.campaign_asset_id, duplicate: true } } : unfinished();
}

type CampaignState = { status: string; decided_at?: string | null } | null;

async function campaignState(client: SupabaseClient, id: string): Promise<CampaignState> {
  const { data, error } = await client.from("campaigns").select("status, decided_at").eq("id", id).maybeSingle();
  if (error) throw new Error("campaign lookup failed");
  return (data as CampaignState) ?? null;
}

/**
 * Settles receipts left 'pending' by an attempt that died. The campaign id was reserved in the receipt before anything was written, so what
 * the attempt left behind is known exactly. A draft that reached the owner (or was decided) keeps its receipt, now 'stored'. Anything less
 * is retired FIRST and only then is the receipt removed, so there is never a second visible draft.
 */
export async function recoverStalePending(client: SupabaseClient, now: Date): Promise<void> {
  const { data, error } = await client
    .from(HQ_INTAKE_RECEIPTS_TABLE)
    .select("idempotency_key, campaign_id")
    .eq("status", "pending")
    .lt("created_at", new Date(now.getTime() - HQ_INTAKE_PENDING_LEASE_MS).toISOString())
    .limit(20);
  if (error) throw new Error("pending receipt lookup failed");
  for (const row of (data ?? []) as Array<{ idempotency_key: string; campaign_id: string }>) {
    let campaign = await campaignState(client, row.campaign_id);
    if (campaign?.status === "draft") {
      const { error: retireError } = await client.from("campaigns").update({ status: "retired" }).eq("id", row.campaign_id).eq("status", "draft");
      if (retireError) throw new Error("half-built draft could not be retired");
      campaign = await campaignState(client, row.campaign_id);
      if (campaign?.status === "draft") throw new Error("half-built draft could not be retired");
    }
    // Reached the owner: in Approvals, approved, or rejected by a decision (decided_at). Retired without one is our own half-built retirement.
    const reached = campaign !== null && (campaign.status === "in_review" || campaign.status === "approved" || Boolean(campaign.decided_at));
    const receipts = client.from(HQ_INTAKE_RECEIPTS_TABLE);
    const change = reached ? receipts.update({ status: "stored" }) : receipts.delete();
    const { error: settleError } = await change.eq("idempotency_key", row.idempotency_key).eq("campaign_id", row.campaign_id).eq("status", "pending");
    if (settleError) throw new Error("pending receipt could not be settled");
  }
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

/**
 * Near-copy check for an X post, run AFTER its receipt is written. Another request carrying a near-copy either still has a pending receipt
 * (read here first) or had already put its draft in Approvals (found by findCloseDraft, read second), so two near-copies never both pass.
 */
async function nearCopy(client: SupabaseClient, text: string, key: string, now: Date): Promise<HqIntakeResult | null> {
  const { data, error } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).select("idempotency_key, x_text").eq("intake_type", "x_post").eq("status", "pending").limit(100);
  if (error) throw new Error("pending receipt lookup failed");
  const rival = ((data ?? []) as Array<{ idempotency_key: string; x_text: string }>).some((r) => r.idempotency_key !== key && repeatOverlap(text, r.x_text) >= HQ_REPEAT_OVERLAP);
  if (rival) return refuse(503, "a very similar post is being received; retry later");
  const closeTo = await findCloseDraft(client, text, now, { failClosed: true, includeApproved: true });
  return closeTo ? refuse(409, `duplicate: too close to ${closeTo}`) : null;
}

/** The ids chosen when the receipt was reserved, so whatever a dead attempt leaves behind can be found again. */
interface Reserved {
  key: string;
  campaignId: string;
  assetId: string;
}

class KeepReceipt extends Error {}

/** Creates the draft for a reserved receipt. On failure the half-built campaign is retired and the error rethrown. */
async function createDraft(client: SupabaseClient, draft: HqIntakeDraft, attestation: HqAttestation, ids: Reserved, now: Date): Promise<void> {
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

  const retire = async () => {
    const { error } = await client.from("campaigns").update({ status: "retired" }).eq("id", ids.campaignId);
    // A half-built draft that could not be retired keeps its receipt; recoverStalePending settles it after the lease.
    if (error) throw new KeepReceipt();
  };

  const { error: campaignError } = await client.from("campaigns").insert({ id: ids.campaignId, opportunity_id: (opp as { id: string }).id, thesis: `HQ ${label} ${draft.hqDraftId}` });
  if (campaignError) throw new Error("campaign insert failed");
  try {
    const { error: assetError } = await client.from("campaign_assets").insert({ id: ids.assetId, campaign_id: ids.campaignId, platform, asset_type: assetType, stage: "draft" });
    if (assetError) throw new Error("asset insert failed");
    await repo.insertContentVersion(ids.assetId, 1, draft.text, {
      source: HQ_HANDOFF_SOURCE,
      hqIntake: draft.type,
      // Only an X post carries hqDraftId, which the older handoff dedupes on; one HQ draft number may also have typed envelopes.
      ...(typed ? { hqSourceDraftId: draft.hqDraftId, hqCreatedAt: draft.createdAt } : { hqDraftId: draft.hqDraftId }),
      hqIdempotencyKey: ids.key,
      verdict: draft.verdict,
      revisionCount: draft.revisionCount,
      deskReason: draft.deskReason,
      imageBrief: draft.imageBrief,
      hqAttestation: attestation,
    });
    await repo.updateAssetStage(ids.assetId, "ready_for_owner");
    const { error: statusError } = await client.from("campaigns").update({ status: "in_review", updated_at: now.toISOString() }).eq("id", ids.campaignId);
    if (statusError) throw new Error("campaign status update failed");
  } catch (err) {
    await retire();
    throw err;
  }
  // The draft is now in Approvals. If this write fails the receipt stays pending and is marked stored after the lease; nothing is redone.
  const { data: marked, error: receiptError } = await client
    .from(HQ_INTAKE_RECEIPTS_TABLE)
    .update({ status: "stored" })
    .eq("idempotency_key", ids.key)
    .eq("campaign_id", ids.campaignId)
    .select("idempotency_key");
  if (receiptError) throw new KeepReceipt();
  // The reservation is gone (it was settled as dead): withdraw this draft rather than risk a second one.
  if (((marked ?? []) as unknown[]).length === 0) {
    await retire();
    throw new Error("the reservation was lost");
  }
}

/** Removes this attempt's own reservation, never another's. */
async function release(client: SupabaseClient, ids: Reserved): Promise<void> {
  const { error } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).delete().eq("idempotency_key", ids.key).eq("campaign_id", ids.campaignId).eq("status", "pending");
  if (error) console.warn("[hq-intake] a pending receipt could not be released");
}

export interface HqIntakeOptions {
  now?: Date;
}

/** Everything after transport authentication: replay, approval proof, content checks, duplicates, caps and storage. */
export async function receiveHqDraft(client: SupabaseClient, draft: HqIntakeRequest, rawBody: string, secrets: string[], now: Date): Promise<HqIntakeResult> {
  const key = sha256(rawBody);
  await recoverStalePending(client, now);

  // The identical request answers with the original result, even after its approvals have expired.
  const known = await findReceipt(client, "idempotency_key", key);
  if (known) return knownKey(known);

  const proof = verifyApprovalProof(draft.approval, draft.payload, secrets, now);
  if (!proof.ok) return refuse(422, proof.error);
  const { attestation } = proof;
  const usedNonce = () => refuse(409, "replay conflict: this approval nonce was already used by another request");
  if (await findReceipt(client, "nonce", attestation.nonce)) return usedNonce();

  const problem = await contentProblem(draft, new BrandConstitution(new SupabaseBrandConstitutionRepository(client)));
  if (problem) return refuse(422, problem);

  const sameId = await client.from(HQ_INTAKE_RECEIPTS_TABLE).select("status").eq("intake_type", draft.type).eq("hq_draft_id", draft.hqDraftId).maybeSingle();
  if (sameId.error) throw new Error("receipt lookup failed");
  if (sameId.data) return (sameId.data as { status: string }).status === "pending" ? unfinished() : refuse(409, "hqDraftId already received with different content");

  const fingerprint = contentKey(draft.text);
  const older = await olderHandoffRows(client);
  if (draft.type === "x_post" && older.some((r) => r.metadata?.hqDraftId === draft.hqDraftId)) return refuse(409, "hqDraftId already stored by the earlier handoff");
  if (older.some((r) => contentKey(r.body) === fingerprint)) return refuse(409, "duplicate: the same content was already handed over");

  // Reserve first: the table's unique constraints are the replay and exact-duplicate protection, also between concurrent requests.
  const ids: Reserved = { key, campaignId: randomUUID(), assetId: randomUUID() };
  const { error: reserveError } = await client.from(HQ_INTAKE_RECEIPTS_TABLE).insert({
    idempotency_key: key,
    intake_type: draft.type,
    hq_draft_id: draft.hqDraftId,
    content_key: fingerprint,
    nonce: attestation.nonce,
    payload_sha256: attestation.payloadSha256,
    attestation,
    x_text: draft.type === "x_post" ? draft.text : null,
    status: "pending",
    campaign_id: ids.campaignId,
    campaign_asset_id: ids.assetId,
    created_at: now.toISOString(),
  });
  if (reserveError) {
    if (reserveError.code !== "23505") throw new Error("receipt insert failed");
    const raced = await findReceipt(client, "idempotency_key", key);
    if (raced) return knownKey(raced);
    return (await findReceipt(client, "nonce", attestation.nonce)) ? usedNonce() : refuse(409, "duplicate: the same content or hqDraftId was already received");
  }

  const giveBack = async (result: HqIntakeResult) => {
    await release(client, ids);
    return result;
  };
  try {
    if (draft.type === "x_post") {
      const copy = await nearCopy(client, draft.text, key, now);
      if (copy) return await giveBack(copy);
    }
    // Counted AFTER the reservation is written, own row included: two requests at once can never both slip under a cap.
    const cap = HQ_INTAKE_WEEKLY_CAPS[draft.type];
    if (cap !== undefined) {
      const since = new Date(now.getTime() - HQ_INTAKE_WEEK_MS);
      const earlier = draft.type === "x_post" ? older.filter((r) => Date.parse(r.created_at) > since.getTime()).length : 0;
      if ((await countReceipts(client, since, draft.type)) + earlier > cap) {
        return await giveBack(refuse(429, `weekly cap: at most ${cap} ${draft.type === "x_post" ? "X posts" : "video packages"} in any 7 days`));
      }
    }
    if ((await countReceipts(client, new Date(now.getTime() - HQ_HANDOFF_WINDOW_MS))) > HQ_HANDOFF_MAX_PER_WINDOW) {
      return await giveBack(refuse(429, "too many handoffs in the last 10 minutes; retry later"));
    }
    await createDraft(client, draft, attestation, ids, now);
    return { status: 201, body: { assetId: ids.assetId } };
  } catch (err) {
    if (!(err instanceof KeepReceipt)) await release(client, ids);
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
  if (rawBody.length > HQ_INTAKE_MAX_REQUEST_CHARS) return send(refuse(413, "the body is too large"));

  const now = options.now ?? new Date();
  const unauthentic = checkSignedRequest(req.headers, rawBody, secret, now);
  if (unauthentic) return send(refuse(unauthentic.status, unauthentic.error));
  if (secrets.some((s) => rawBody.includes(s))) return send(refuse(422, "the body contains a secret"));
  const parsed = parseHqIntakeBody(rawBody);
  if (!parsed.ok) return send(refuse(parsed.status, parsed.error));

  try {
    send(await receiveHqDraft(getClient(), parsed.draft, rawBody, secrets, now));
  } catch {
    // No detail: a storage error message could quote the request. A missing migration 0058 lands here.
    console.warn("[hq-intake] storage or rule check unavailable; the draft was not accepted");
    send(refuse(503, "intake unavailable; the draft was not accepted"));
  }
}
