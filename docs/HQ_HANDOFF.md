# Fillbook HQ handoff (POST /api/hq-handoff)

HQ's social agent sends at most one X draft a day; it lands in Approvals and the owner posts it by hand. Nothing here posts, follows, likes or DMs.

- **Default off.** Answers 404 until `HQ_HANDOFF_TOKEN` (32+ characters) is set on the growth-os Vercel project. Kill switch: set `HQ_HANDOFF=off`.
- **Served from `api/approvals.ts`** via a `vercel.json` rewrite (`/api/hq-handoff` to `/api/approvals?resource=hq-handoff`), because the Hobby plan caps functions at 12.
- **Request:** `Authorization: Bearer <token>`, JSON `{hqDraftId, role:"social", platform:"x", contentType:"x_post", text, compliance:{verdict, revisionCount}, desk:{decision:"ready", reason}, imageBrief: string<=240 | null}`.
- **Responses:** 201 stored (`assetId`), 200 repeat of the same draft (`duplicate`), 400 bad body, 401 bad token, 404 off, 409 same id with different text, 422 text refused (link, unverified claim, false giveaway claim, em dash), 429 more than 10 in 10 minutes.
- **Storage:** an `x_feed_post` asset at `ready_for_owner` (campaign `in_review`), version 1 body = text, `content_versions.metadata` = `{source:"hq_handoff", hqDraftId, verdict, revisionCount, deskReason, imageBrief}`. No migration.
- **Approvals** shows HQ's verdict, desk reason and picture idea as information (never authorization) and the same picture card as Today's X Post. Copy & Share hands the text to X; the owner attaches the picture by hand.

## Typed draft intake (off by default)

Receiving side of HQ's `GROWTH-OS-INTAKE-CONTRACT.md`; code in `backend/src/hq/hqDraftIntake.ts`. Drafts only.

- **Switch:** `HQ_DRAFT_INTAKE` must be exactly `on`. Anything else leaves the handoff above unchanged. On, it replaces that handoff on the same URL: unsigned requests are refused.
- **Secret:** `HQ_HANDOFF_TOKEN` (32+ characters, used for nothing else), generated and installed by the owner at both ends. Rotate: set `HQ_HANDOFF_TOKEN_NEXT`, move HQ over, then put it in `HQ_HANDOFF_TOKEN` and remove `_NEXT`. Revoke: remove it, or set `HQ_HANDOFF=off`. Vercel applies environment changes from the next deployment.
- **Database:** migration `0058_hq_draft_intake.sql`, applied by hand. Without it: 503, nothing accepted.
- **Accepts nothing new yet:** the contract gives the receiver no proof of the three approvals (Claude, ChatGPT, Gemini) to verify, so every new draft is refused (422) until a reviewed change supplies that check (`noApprovalProof`).
- **Types:** `x_post` (stored as `x_feed_post`; 3 in any 7 days), `video_package` (`hq_video_package`, never queues a render; 2 in any 7 days), `content_calendar` and `article`. All together at most 10 in 10 minutes.
- **Responses:** 201 `{assetId}`, 200 known key (same `assetId`), 400 bad body or key, 401 secret, signature or timestamp, 404 off, 405 not POST, 409 duplicate or unfinished attempt, 413 too large, 422 refused content or missing proof, 429 cap, 503 unavailable.
