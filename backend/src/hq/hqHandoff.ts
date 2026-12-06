import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { SupabaseCampaignRepository } from "../content/supabaseCampaignRepository.js";
import { X_FEED_POST_ASSET_TYPE } from "../content/dailyXFeedPost.js";
import { containsFalseGiveawayClaim, containsLink, containsUnverifiedClaim, dashProblem } from "../content/xReplyGuardrails.js";
import { errorMessage } from "../lib/errorMessage.js";
import { findDraftingNote } from "../content/draftingNotes.js";
import { REPEAT_OVERLAP, wordOverlap } from "../content/xPostReceipt.js";

/**
 * POST /api/hq-handoff (served from api/approvals.ts through a vercel.json rewrite, because the Hobby plan is capped at 12
 * functions). The HQ social agent writes at most one X draft a day and sends it here so it appears in the app's Approvals
 * list, where the owner posts it by hand exactly like Today's X Post. Rules, all enforced here and tested:
 *  - OFF unless HQ_HANDOFF_TOKEN is set (and at least 32 characters) and HQ_HANDOFF is not "off". When off the route answers 404,
 *    which HQ's client treats as "stop and retry later".
 *  - HQ_LEGACY_HANDOFF=refuse switches off THIS bearer-only handoff alone (404), leaving the signed intake (hqDraftIntake.ts) as it is,
 *    so an older HQ release cannot push drafts that carry no approval proof.
 *  - The token is compared in constant time. Nothing is ever posted, followed, liked or sent: the draft only lands in Approvals.
 *  - HQ's own verdict and desk decision are stored as information for the owner, never as authorization.
 *  - Text with a link, an unverified claim, a false giveaway claim or an em dash is refused (the same guards our own drafts use).
 *  - A repeat of the same hqDraftId with the same text is a no-op (200, same assetId); the same id with different text is a 409.
 *  - At most HQ_HANDOFF_MAX_PER_WINDOW drafts are accepted per 10 minutes (429 beyond that).
 */
export const HQ_HANDOFF_MIN_TOKEN_LENGTH = 32;
export const HQ_HANDOFF_MIN_TEXT = 20;
export const HQ_HANDOFF_MAX_TEXT = 2000;
export const HQ_HANDOFF_MAX_PER_WINDOW = 10;
export const HQ_HANDOFF_WINDOW_MS = 10 * 60 * 1000;
export const HQ_HANDOFF_SOURCE = "hq_handoff";

export interface HqHandoffDraft {
  hqDraftId: string;
  text: string;
  verdict: string;
  revisionCount: number;
  deskReason: string;
  imageBrief: string | null;
}

export type HqHandoffValidation = { ok: true; draft: HqHandoffDraft } | { ok: false; status: number; error: string };

/** Unset, empty or "allow" keeps the bearer-only handoff. Any other value refuses it, so a mistyped "refuse" fails closed. */
export function hqLegacyHandoffRefused(env: Record<string, string | undefined> = process.env): boolean {
  return !["", "allow"].includes(env.HQ_LEGACY_HANDOFF ?? "");
}

export function hqHandoffEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const token = env.HQ_HANDOFF_TOKEN ?? "";
  return token.length >= HQ_HANDOFF_MIN_TOKEN_LENGTH && env.HQ_HANDOFF !== "off" && !hqLegacyHandoffRefused(env);
}

/** Constant-time check of the `Authorization: Bearer <token>` header against HQ_HANDOFF_TOKEN. */
export function hqHandoffTokenMatches(header: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
  const expected = env.HQ_HANDOFF_TOKEN ?? "";
  if (!header || !header.startsWith("Bearer ") || expected.length < HQ_HANDOFF_MIN_TOKEN_LENGTH) return false;
  const given = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(expected);
  if (given.length !== want.length) {
    // Still do one comparison so the time taken does not reveal the length match.
    timingSafeEqual(want, want);
    return false;
  }
  return timingSafeEqual(given, want);
}

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;
/** Markdown bold markers, or a line that starts with a draft label ("Draft 1", "Option 2", "Version A"). */
const MARKDOWN_LABEL = /\*\*|^\s*(?:draft|option|version|variant)\s*(?:#?\d+|[a-c])\s*(?:[:.)\]-]|\(|$)/im;

/**
 * The deterministic checks an X post body must pass, shared by HQ intake and the owner's edit in Approvals (ChatGPT 2026-11-15: an edit
 * passes the same checks as a new draft). Null when the text is fine, otherwise the reason.
 */
export function xPostTextProblem(text: string): string | null {
  if (MARKDOWN_LABEL.test(text)) return "remove markdown labels such as **Draft 1 (X)** and keep a single post";
  if (containsLink(text)) return "it contains a link";
  const violation = containsUnverifiedClaim(text) ?? containsFalseGiveawayClaim(text) ?? dashProblem(text);
  if (violation) return violation.reason;
  const note = findDraftingNote(text);
  if (note) return `it contains ${note}`;
  return null;
}

export function validateHqHandoffBody(body: unknown): HqHandoffValidation {
  const bad = (error: string): HqHandoffValidation => ({ ok: false, status: 400, error });
  if (!body || typeof body !== "object") return bad("Body must be a JSON object");
  const b = body as Record<string, any>;
  // HQ numbers its drafts (#44, #46): a whole number is accepted and stored as its text.
  const hqDraftId = typeof b.hqDraftId === "number" && Number.isSafeInteger(b.hqDraftId) && b.hqDraftId >= 0 ? String(b.hqDraftId) : b.hqDraftId;
  if (typeof hqDraftId !== "string" || !ID_PATTERN.test(hqDraftId)) return bad("hqDraftId must be 1-80 letters, digits or _ . : - (a whole number is also accepted)");
  if (b.role !== "social") return bad('role must be "social"');
  if (b.platform !== "x") return bad('platform must be "x"');
  if (b.contentType !== "x_post") return bad('contentType must be "x_post"');
  if (typeof b.text !== "string") return bad("text must be a string");
  const text = b.text.trim();
  if (text.length < HQ_HANDOFF_MIN_TEXT || text.length > HQ_HANDOFF_MAX_TEXT) {
    return bad(`text must be ${HQ_HANDOFF_MIN_TEXT}-${HQ_HANDOFF_MAX_TEXT} characters`);
  }
  const compliance = b.compliance;
  if (!compliance || typeof compliance.verdict !== "string" || compliance.verdict.length === 0 || compliance.verdict.length > 40) {
    return bad("compliance.verdict must be a short string");
  }
  const revisionCount = compliance.revisionCount;
  if (!Number.isInteger(revisionCount) || revisionCount < 0 || revisionCount > 50) return bad("compliance.revisionCount must be a whole number 0-50");
  const desk = b.desk;
  if (!desk || desk.decision !== "ready") return bad('desk.decision must be "ready"');
  if (typeof desk.reason !== "string" || desk.reason.length > 300) return bad("desk.reason must be a string of at most 300 characters");
  const imageBrief = b.imageBrief ?? null;
  if (imageBrief !== null && (typeof imageBrief !== "string" || imageBrief.length > 240)) return bad("imageBrief must be null or a string of at most 240 characters");

  // The owner copies this text straight into X, so it must be ONE clean post: no markdown labels such as "**Draft 1 (X)**" and no
  // multi-part drafts (HQ's Social agent writes those; HQ now sends only the chosen post body).
  if (MARKDOWN_LABEL.test(text)) return { ok: false, status: 422, error: "text must be one clean post body: remove markdown labels such as **Draft 1 (X)** and send a single post" };
  if (containsLink(text)) return { ok: false, status: 422, error: "text must not contain a link" };
  // P0 2026-11-15 (ChatGPT): a writer's note left in the text is refused at intake so HQ sends a clean post; nothing is silently trimmed.
  const note = findDraftingNote(text);
  if (note) return { ok: false, status: 422, error: `text refused: it contains ${note}; send only the post itself` };
  const violation = containsUnverifiedClaim(text) ?? containsFalseGiveawayClaim(text) ?? dashProblem(text);
  if (violation) return { ok: false, status: 422, error: `text refused: ${violation.reason}` };

  return {
    ok: true,
    draft: {
      hqDraftId,
      text,
      verdict: compliance.verdict,
      revisionCount,
      deskReason: desk.reason,
      imageBrief: imageBrief === null ? null : imageBrief.trim() || null,
    },
  };
}

export type HqHandoffResult = { status: number; body: Record<string, unknown> };

/** Stores a validated draft as an x_feed_post asset at ready_for_owner. Dedupes on the HQ draft id and rate-limits. */
export async function storeHqDraft(client: SupabaseClient, draft: HqHandoffDraft, now: Date = new Date()): Promise<HqHandoffResult> {
  const { data: existing, error: existingError } = await client
    .from("content_versions")
    .select("campaign_asset_id, body")
    .filter("metadata->>hqDraftId", "eq", draft.hqDraftId)
    .limit(1)
    .maybeSingle();
  if (existingError) throw new Error(`dedupe lookup failed: ${existingError.message}`);
  if (existing) {
    const row = existing as { campaign_asset_id: string; body: string };
    if (row.body.trim() !== draft.text) return { status: 409, body: { error: "hqDraftId already stored with different text", assetId: row.campaign_asset_id } };
    // P0 2026-11-15: a handoff that failed half way retired its campaign without an owner decision (decided_at empty). HQ's retry used to
    // hit this dedupe and get "duplicate", so the draft never reached Approvals. Finish that handoff instead.
    let assetRow: unknown = null;
    try {
      assetRow = (await client.from("campaign_assets").select("id, stage, campaign_id, campaigns(status, decided_at)").eq("id", row.campaign_asset_id).maybeSingle()).data;
    } catch {
      assetRow = null; // a failed lookup answers as before: duplicate
    }
    const a = assetRow as { stage: string; campaign_id: string; campaigns: { status: string; decided_at: string | null } | { status: string; decided_at: string | null }[] | null } | null;
    const campaign = Array.isArray(a?.campaigns) ? a?.campaigns[0] : a?.campaigns;
    if (a && campaign && campaign.status === "retired" && !campaign.decided_at) {
      const repo = new SupabaseCampaignRepository(client);
      await repo.updateAssetStage(row.campaign_asset_id, "ready_for_owner");
      const { error: reviveError } = await client.from("campaigns").update({ status: "in_review", updated_at: now.toISOString() }).eq("id", a.campaign_id);
      if (reviveError) throw new Error(`campaign status update failed: ${reviveError.message}`);
      return { status: 201, body: { assetId: row.campaign_asset_id, id: row.campaign_asset_id, recovered: true } };
    }
    return { status: 200, body: { assetId: row.campaign_asset_id, id: row.campaign_asset_id, duplicate: true } };
  }

  // P0 2026-11-15 (ChatGPT): a draft too close to one already waiting in Approvals or to a recent post is refused, so the owner is not
  // handed near-copies (three almost identical HQ drafts were waiting at once).
  const closeTo = await findCloseDraft(client, draft.text, now);
  if (closeTo) return { status: 422, body: { error: `text refused: too close to ${closeTo}; write a different post` } };

  const since = new Date(now.getTime() - HQ_HANDOFF_WINDOW_MS).toISOString();
  const { count, error: countError } = await client
    .from("content_versions")
    .select("id", { count: "exact", head: true })
    .filter("metadata->>source", "eq", HQ_HANDOFF_SOURCE)
    .gte("created_at", since);
  if (countError) throw new Error(`rate-limit lookup failed: ${countError.message}`);
  if ((count ?? 0) >= HQ_HANDOFF_MAX_PER_WINDOW) {
    return { status: 429, body: { error: "too many handoffs in the last 10 minutes; retry later" } };
  }

  const repo = new SupabaseCampaignRepository(client);
  const { data: opp, error: oppError } = await client
    .from("opportunities")
    .insert({
      title: `HQ draft: ${draft.hqDraftId}`,
      score: 0,
      urgency: "normal",
      confidence: 1,
      rationale: "Draft written by the HQ social agent and handed over for the owner to review and post by hand.",
      recommended_channels: ["x"],
      recommended_campaign_type: "x_feed_post",
      approval_class: "EXTERNAL_DRAFT",
      signal_ids: [],
    })
    .select("id")
    .single();
  if (oppError) throw new Error(`opportunity insert failed: ${oppError.message}`);
  const opportunityId = (opp as { id: string }).id;
  await client.from("opportunities").update({ status: "actioned", updated_at: now.toISOString() }).eq("id", opportunityId);

  const campaignId = await repo.createCampaign(opportunityId, `HQ X draft ${draft.hqDraftId}`);
  try {
    const assetId = await repo.createCampaignAsset(campaignId, "x", X_FEED_POST_ASSET_TYPE);
    await repo.insertContentVersion(assetId, 1, draft.text, {
      source: HQ_HANDOFF_SOURCE,
      hqDraftId: draft.hqDraftId,
      verdict: draft.verdict,
      revisionCount: draft.revisionCount,
      deskReason: draft.deskReason,
      imageBrief: draft.imageBrief,
    });
    await repo.updateAssetStage(assetId, "ready_for_owner");
    // Approvals lists only campaigns that are in_review. AI review is not human approval: nothing is approved here.
    const { error: statusError } = await client.from("campaigns").update({ status: "in_review", updated_at: now.toISOString() }).eq("id", campaignId);
    if (statusError) throw new Error(`campaign status update failed: ${statusError.message}`);
    return { status: 201, body: { assetId, id: assetId } };
  } catch (err) {
    // Do not leave a half-built draft in front of the owner.
    await client.from("campaigns").update({ status: "retired" }).eq("id", campaignId);
    throw err;
  }
}

/** Word overlap at or above this with a waiting draft or a recent post means "the same post again". Same bar as Today's X Post receipt. */
export const HQ_REPEAT_OVERLAP = REPEAT_OVERLAP;

/** Characters that show as nothing: format characters (zero-width, direction marks, tags) and the other default-ignorables. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Every dash and hyphen, the minus sign and the hyphen look-alikes outside the dash category. */
const DASH_LIKE = /[\p{Pd}\u2212\u2043\u02D7]/gu;

/** NFKC, invisible characters replaced by [gap], every dash a plain hyphen, curly quotes made plain. */
export function plainText(text: string, gap = ""): string {
  return text.normalize("NFKC").replace(INVISIBLE, gap).normalize("NFKC").replace(DASH_LIKE, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

/** Markdown emphasis and code markers, which can sit inside a word without breaking how it reads. */
export const EMPHASIS = /[*_~`]/g;

/** Word overlap of two texts as they read: both normalised, with invisible characters once removed and once read as spaces. */
export function repeatOverlap(a: string, b: string): number {
  return Math.max(...["", " "].map((gap) => wordOverlap(plainText(a, gap).replace(EMPHASIS, ""), plainText(b, gap).replace(EMPHASIS, ""))));
}

/**
 * "a draft waiting in Approvals" / "a post from the last 30 days", or null when the text is new enough. Best effort: a failed read admits,
 * unless failClosed (the typed intake, hqDraftIntake.ts), where it throws.
 */
export async function findCloseDraft(client: SupabaseClient, text: string, now: Date, options: { failClosed?: boolean; includeApproved?: boolean } = {}): Promise<string | null> {
  try {
    const { data: waiting, error: waitingError } = await client
      .from("campaign_assets")
      .select("id, campaigns!inner(status), content_versions(body, version)")
      .eq("stage", "ready_for_owner")
      .eq("campaigns.status", "in_review")
      .eq("asset_type", X_FEED_POST_ASSET_TYPE)
      .limit(50);
    for (const asset of (waiting ?? []) as Array<{ content_versions: Array<{ body: string; version: number }> | null }>) {
      const latest = [...(asset.content_versions ?? [])].sort((x, y) => y.version - x.version)[0];
      if (latest && repeatOverlap(text, latest.body) >= HQ_REPEAT_OVERLAP) return "a draft already waiting in Approvals";
    }
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: posts, error: postsError } = await client.from("x_own_posts").select("text").gte("created_at", since).limit(300);
    if (options.failClosed && (waitingError || postsError)) throw new Error("duplicate lookup failed");
    for (const p of (posts ?? []) as Array<{ text: string }>) {
      if (repeatOverlap(text, p.text) >= HQ_REPEAT_OVERLAP) return "a post from the last 30 days";
    }
    if (options.includeApproved) {
      // Approved in the last 30 days: waiting for the owner to post it (or posted and not yet read back from X). Read after the waiting
      // list, so a draft approved between the two reads is still seen.
      const { data: approved, error: approvedError } = await client
        .from("campaign_assets")
        .select("id, campaigns!inner(status, decided_at), content_versions(body, version)")
        .eq("asset_type", X_FEED_POST_ASSET_TYPE)
        .eq("campaigns.status", "approved")
        .gte("campaigns.decided_at", since)
        .limit(200);
      if (options.failClosed && approvedError) throw new Error("duplicate lookup failed");
      for (const asset of (approved ?? []) as Array<{ content_versions: Array<{ body: string; version: number }> | null }>) {
        const latest = [...(asset.content_versions ?? [])].sort((x, y) => y.version - x.version)[0];
        if (latest && repeatOverlap(text, latest.body) >= HQ_REPEAT_OVERLAP) return "a draft approved in the last 30 days";
      }
    }
  } catch (err) {
    if (options.failClosed) throw err;
    return null;
  }
  return null;
}

/** The route handler. Runs BEFORE the app-token check, with its own token. */
export async function handleHqHandoff(req: VercelRequest, res: VercelResponse, getClient: () => SupabaseClient): Promise<void> {
  if (!hqHandoffEnabled()) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  if (!hqHandoffTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const validation = validateHqHandoffBody(req.body);
  if (!validation.ok) {
    res.status(validation.status).json({ error: validation.error });
    return;
  }
  try {
    const result = await storeHqDraft(getClient(), validation.draft);
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
}
