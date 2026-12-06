-- Typed HQ draft intake (backend/src/hq/hqDraftIntake.ts): one receipt per accepted request. NOT APPLIED. Growth OS migrations have no
-- runner: the owner applies this by hand in the Supabase SQL editor (project fillbook-growth-os), before ever setting HQ_DRAFT_INTAKE=on.
-- Without it the intake answers 503 and accepts nothing. Additive and idempotent; touches no existing table.
-- idempotency_key is the SHA-256 of the exact request body (replay protection); the two unique constraints below stop the same content, or
-- the same HQ draft number for the same type, from being stored twice. A row left at 'pending' means an attempt did not finish: it blocks
-- that content and counts toward the caps until the owner has checked Approvals and deleted it.
create table if not exists hq_intake_receipts (
  idempotency_key text primary key check (idempotency_key ~ '^[0-9a-f]{64}$'),
  intake_type text not null check (intake_type in ('x_post', 'video_package', 'content_calendar', 'article')),
  hq_draft_id text not null,
  content_key text not null unique,
  status text not null default 'pending' check (status in ('pending', 'stored')),
  campaign_asset_id uuid,                -- no foreign key: the receipt must outlive the draft, so a replay stays refused
  created_at timestamptz not null default now(),
  unique (intake_type, hq_draft_id),
  check (status = 'pending' or campaign_asset_id is not null)
);
create index if not exists hq_intake_receipts_created_idx on hq_intake_receipts (created_at);
alter table hq_intake_receipts enable row level security;
