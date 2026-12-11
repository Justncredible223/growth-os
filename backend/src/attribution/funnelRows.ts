import type { SupabaseClient } from "@supabase/supabase-js";
import type { GrowthLoopConversionRow } from "./growthLoopAnalytics.js";

const PAGE = 1000;

/**
 * Every Fillbook funnel row, read past the database's per-request row limit. All ages are needed: a later stage takes its
 * channel from the person's sign-up row, which may be older than the report window. Returns null when any read fails, so the
 * report can say "unknown" instead of showing zeros. The subject hash is used for counting only and is never sent to a client.
 */
export async function loadFunnelRows(client: SupabaseClient): Promise<GrowthLoopConversionRow[] | null> {
  const rows: GrowthLoopConversionRow[] = [];
  try {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client
        .from("conversion_events")
        .select("event_type, utm_source, occurred_at, subject_hash, external_event_id, received_at")
        .eq("source", "fillbook_signup")
        .order("id")
        .range(from, from + PAGE - 1);
      if (error) {
        console.warn("[growth-loop] funnel rows could not be read:", error.message);
        return null;
      }
      const batch = (data ?? []) as Array<{ event_type: string; utm_source: string | null; occurred_at: string; subject_hash: string | null; external_event_id: string | null; received_at: string | null }>;
      for (const r of batch) {
        rows.push({
          eventType: r.event_type,
          utmSource: r.utm_source,
          occurredAt: r.occurred_at,
          subjectHash: r.subject_hash,
          externalEventId: r.external_event_id,
          receivedAt: r.received_at,
        });
      }
      if (batch.length < PAGE) return rows;
    }
  } catch (err) {
    console.warn("[growth-loop] funnel rows could not be read:", err instanceof Error ? err.message : String(err));
    return null;
  }
}
