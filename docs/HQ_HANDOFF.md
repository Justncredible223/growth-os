# Fillbook HQ handoff (POST /api/hq-handoff)

HQ's social agent sends at most one X draft a day; it lands in Approvals and the owner posts it by hand. Nothing here posts, follows, likes or DMs.

- **Default off.** Answers 404 until `HQ_HANDOFF_TOKEN` (32+ characters) is set on the growth-os Vercel project. Kill switch: set `HQ_HANDOFF=off` (also stops the signed intake below). To refuse only this bearer-only handoff: `HQ_LEGACY_HANDOFF=refuse`.
- **Served from `api/approvals.ts`** via a `vercel.json` rewrite (`/api/hq-handoff` to `/api/approvals?resource=hq-handoff`), because the Hobby plan caps functions at 12.
- **Request:** `Authorization: Bearer <token>`, JSON `{hqDraftId, role:"social", platform:"x", contentType:"x_post", text, compliance:{verdict, revisionCount}, desk:{decision:"ready", reason}, imageBrief: string<=240 | null}`.
- **Responses:** 201 stored (`assetId`), 200 repeat of the same draft (`duplicate`), 400 bad body, 401 bad token, 404 off, 409 same id with different text, 422 text refused (link, unverified claim, false giveaway claim, em dash), 429 more than 10 in 10 minutes.
- **Storage:** an `x_feed_post` asset at `ready_for_owner` (campaign `in_review`), version 1 body = text, `content_versions.metadata` = `{source:"hq_handoff", hqDraftId, verdict, revisionCount, deskReason, imageBrief}`. No migration.
- **Approvals** shows HQ's verdict, desk reason and picture idea as information (never authorization) and the same picture card as Today's X Post. Copy & Share hands the text to X; the owner attaches the picture by hand.

## Signed draft intake (off by default)

Receiving side of HQ's `GROWTH-OS-INTAKE-CONTRACT.md` plus approval proof v1; code in `backend/src/hq/hqDraftIntake.ts`. Drafts only.

**What the approval proof is.** It is HQ attestation. It shows that HQ recorded an APPROVE from three seats (claude, openai, gemini) about exactly these bytes, signed with the shared secret HQ holds. It is not independent proof from any model: whoever holds the secret can produce it.

- **Switch:** `HQ_DRAFT_INTAKE` must be exactly `on`. On, it replaces the handoff above on the same URL: unsigned requests and `HQ_HANDOFF_TOKEN` are refused.
- **Secret:** `HQ_EXPORT_SECRET` (32+ characters, owner-installed at both ends, different from every other secret here including `HQ_HANDOFF_TOKEN`, otherwise 404). Rotate: set `HQ_EXPORT_SECRET_NEXT`, move HQ over, then put it in `HQ_EXPORT_SECRET` and remove `_NEXT`. Revoke: remove it. Vercel applies environment changes from the next deployment.
- **Transport:** bearer secret, `X-HQ-Timestamp` (5 minutes), `X-HQ-Signature`, `Idempotency-Key` = SHA-256 of the body.
- **Approval:** the body's last field, `approval`: `payloadSha256` of the body without it, three seats in order each `APPROVE` with three different reviewer ids and a signature, `issuedAt`, `expiresAt` (at most 24 hours after the earliest decision), `nonce`.
- **Replay:** the identical request answers with the same `assetId` and creates nothing. The same nonce in any other request: 409.
- **Stricter than HQ (422):** checks also read the text with invisible characters and emphasis markers removed; a word mixing Latin with Cyrillic or Greek letters is refused (Greek letters that do not look like Latin ones, such as Δ Σ π σ μ, are allowed only inside words of 5 letters or fewer, so "µs" and "Δx" pass but "gμaranteed" does not); every dash, hyphen look-alike and minus sign is read as a hyphen; an invisible character between two Latin letters or digits, control characters other than tab, newline and return, the blank braille pattern, HTML comments, HTML entities (also the legacy ones without a semicolon, such as &amp or &nbsp) and a backslash that escapes punctuation inside a word are refused; an X post may not contain figure dashes, horizontal bars or two- and three-em dashes either; look-alikes written wholly in one script are not detected; a typed draft carrying a writer's note (a "Note:" line, "[insert ...]", "[image ...]", "[link ...]", a word count) is refused; an X post may not contain .ai, .me, .gg, .ly or .xyz names or any domain.tld/path; NUL characters and unpaired surrogates are refused. A near-copy of an X draft approved in the last 30 days is a 409.
- **Checks:** claim and banned-wording checks, duplicates (same content, same HQ draft number, near-copy X posts), also between requests arriving together. The whole request body, proof included, is at most 6000 characters (413), as at HQ. X posts are 20-2000 characters.
- **Types:** `x_post` (stored as `x_feed_post`; 3 in any 7 days), `video_package` (`hq_video_package`, never queues a render; 2 in any 7 days), `content_calendar` and `article`. All together at most 10 in 10 minutes. Every waiting one counts toward the daily auto-draft's backlog cap of 3.
- **Owner edits:** a typed draft may be edited up to 6000 characters. An edit of a typed draft or a signed X post reruns the intake's text checks, and the new version no longer carries HQ's attestation, verdict or reason (they covered version 1). Approving never posts, schedules or renders. The app shows readable names for the typed drafts from the next APK build; an older APK shows "Hq video package" and so on.
- **Responses:** 201 `{assetId}`, 200 known key, 400 bad body or key, 401 secret, signature or timestamp, 404 off, 405 not POST, 409 duplicate or replay conflict, 413 too large, 422 refused content or proof, 429 cap, 503 unavailable or an earlier attempt unfinished (retry later).
- **Unfinished attempts:** a receipt left `pending` is settled by the intake itself on the first authenticated request 10 minutes or more later (the function is stopped after 60 seconds): kept as `stored` if the draft reached Approvals, otherwise the half-built campaign is retired and the receipt removed. Nothing runs on a schedule. To look: `select * from hq_intake_receipts where status = 'pending';`.

### Owner steps

1. **Refuse the old ungated handoff (can be done first, on its own):** on the growth-os Vercel project, Production environment, add `HQ_LEGACY_HANDOFF` = `refuse`, then redeploy. This needs this code to be deployed. Until then, or as well, removing `HQ_HANDOFF_TOKEN` also answers 404. Undo: remove `HQ_LEGACY_HANDOFF` and redeploy.
2. **Database:** open the Supabase SQL editor of project fillbook-growth-os and run the whole of `backend/src/db/migrations/0058_hq_draft_intake.sql`. Check: `select count(*) from hq_intake_receipts;` answers 0.
3. **Secret:** generate a new one (32+ characters) and install it yourself as `HQ_EXPORT_SECRET` on Vercel and at HQ (HQ: `tools/set-export-secret.mjs` in the fillbook repo). Remove `HQ_HANDOFF_TOKEN` at both ends and never restore it at HQ.
4. **Switch on:** add `HQ_DRAFT_INTAKE` = `on` and redeploy.

**Turn off:** remove `HQ_DRAFT_INTAKE` and redeploy (keep `HQ_LEGACY_HANDOFF=refuse`, or the old handoff answers again if its token is still set). **Reverse the migration** only after that: `drop table if exists hq_intake_receipts;`. Stored drafts stay; the replay and duplicate memory is lost.
