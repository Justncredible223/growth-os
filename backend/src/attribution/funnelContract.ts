import { CONVERSION_EVENT_TYPES, type ConversionEventType, type NewConversionEvent } from "./conversionEvents.js";

/**
 * The Growth OS side of the Fillbook funnel event contract, v2 (2026-11-28). What each wire event type means:
 *
 *   signup       an auth account was created, confirmed or not (reported as "Accounts created", never as "Registrations")
 *   activation   the onboarding checklist was completed -- NOT a first trade
 *   first_trade  the account's first persisted trade (reported as "Activated (first trade)")
 *   first_paid   a first subscription started at checkout; it may still be a trial and is NOT proof of money received
 *
 * Account confirmation, a running trial and a verified payment have no event of their own, so registrations (confirmed,
 * non-internal accounts), trialing and paid are reported as unavailable. A type not listed here is refused with 400.
 *
 * Growth OS never reads Fillbook's auth records or database: everything arrives through the webhook, carrying only a
 * pseudonymous subject hash (HMAC-SHA256 of the user id, keyed by a secret only Fillbook holds), UTM values and times.
 */

/** A v2 row's dedup id: the same for one person and stage across retries, reruns, browsers and both repositories. */
export function v2EventId(eventType: ConversionEventType, subjectHash: string): string {
  return `${eventType}:${subjectHash}`;
}

const SUBJECT_HASH = /^[0-9a-f]{64}$/;
/** An id that claims to be v2: it starts with a stage name and a colon. */
const CLAIMS_V2 = /^(signup|activation|first_trade|first_paid):/;
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/;

/**
 * True for a readable ISO 8601 time that exists on the calendar. Date.parse alone is not enough: it reads 30 February as
 * 2 March, which would file the event under a day it did not happen.
 */
function isRealTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parts = TIMESTAMP.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1).map((p) => Number(p ?? 0)) as [number, number, number, number, number, number];
  // Day 0 of the next month is the last day of this one. setUTCFullYear keeps years below 100 as written.
  const monthEnd = new Date(0);
  monthEnd.setUTCFullYear(year, month, 0);
  return month >= 1 && month <= 12 && day >= 1 && day <= monthEnd.getUTCDate() && hour <= 23 && minute <= 59 && second <= 59;
}

export function isSubjectHash(value: unknown): value is string {
  return typeof value === "string" && SUBJECT_HASH.test(value);
}

function isEventType(value: unknown): value is ConversionEventType {
  return typeof value === "string" && (CONVERSION_EVENT_TYPES as string[]).includes(value);
}

/** True for a stored row in the v2 form: a known stage, a 64-hex subject hash, and the id built from exactly those two. */
export function isV2Row(row: { eventType: string; externalEventId: string | null; subjectHash: string | null }): boolean {
  return isEventType(row.eventType) && isSubjectHash(row.subjectHash) && row.externalEventId === v2EventId(row.eventType, row.subjectHash);
}

export type ParsedFillbookEvent = { ok: true; event: NewConversionEvent } | { ok: false; error: string };

/**
 * Reads one webhook body. Legacy payloads (a bare events.id or no id, a nullable subject hash, even no event_type) are still
 * accepted. Rejected, with a message that never echoes the received values: a body that is not an object, an event type that is
 * present and unknown (it must never become a signup), an unreadable or impossible time, and a v2 id that disagrees with its
 * own fields.
 * A subject hash that is not 64 lower-case hex is not stored, so a raw user id or an email can never land in that column.
 */
export function parseFillbookEvent(body: unknown, now: Date = new Date()): ParsedFillbookEvent {
  const raw = body ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "Body must be a JSON object" };
  const b = raw as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

  if (b.event_type !== undefined && !isEventType(b.event_type)) {
    return { ok: false, error: `Unknown event_type; expected one of: ${CONVERSION_EVENT_TYPES.join(", ")}` };
  }
  const eventType: ConversionEventType = isEventType(b.event_type) ? b.event_type : "signup";

  const hasTime = b.occurred_at !== undefined && b.occurred_at !== null && b.occurred_at !== "";
  if (hasTime && !isRealTimestamp(b.occurred_at)) {
    return { ok: false, error: "occurred_at must be an ISO 8601 timestamp" };
  }

  const externalEventId = str(b.external_event_id);
  const subjectHash = isSubjectHash(b.subject_hash) ? b.subject_hash : null;
  if (externalEventId && CLAIMS_V2.test(externalEventId)) {
    if (!subjectHash || externalEventId !== v2EventId(eventType, subjectHash)) {
      return { ok: false, error: "external_event_id must be <event_type>:<subject_hash>, matching both fields" };
    }
    // Without its own time an old event would be filed under today.
    if (!hasTime) return { ok: false, error: "occurred_at is required" };
  }

  return {
    ok: true,
    event: {
      source: "fillbook_signup",
      eventType,
      externalEventId,
      subjectHash,
      utmSource: str(b.utm_source),
      utmMedium: str(b.utm_medium),
      utmCampaign: str(b.utm_campaign),
      utmContent: str(b.utm_content),
      eventTouchUtmSource: str(b.event_touch_utm_source),
      eventTouchUtmMedium: str(b.event_touch_utm_medium),
      eventTouchUtmCampaign: str(b.event_touch_utm_campaign),
      eventTouchUtmContent: str(b.event_touch_utm_content),
      referralCode: str(b.referral_code),
      occurredAt: str(b.occurred_at) ?? now.toISOString(),
    },
  };
}

/** The row for people whose source is not known. Never merged into a channel. */
export const UNKNOWN_SOURCE = "Unknown source";

/** Fillbook's short link channel codes (its analytics.ts GO_SOURCE_ALIASES), so one channel is one row. */
const SOURCE_ALIASES: Readonly<Record<string, string>> = { yt: "youtube", tt: "tiktok", li: "linkedin", ig: "instagram", dc: "discord", em: "email", rd: "reddit" };

/** A source as a channel name (lower case, aliases merged), or null when it is unknown. */
export function normalizeChannel(source: string | null): string | null {
  const s = source?.trim().toLowerCase() ?? "";
  // "direct" and "unknown" are stand-ins, not sources (contract section 3).
  if (s === "" || s === "direct" || s === "unknown") return null;
  return Object.prototype.hasOwnProperty.call(SOURCE_ALIASES, s) ? SOURCE_ALIASES[s]! : s;
}
