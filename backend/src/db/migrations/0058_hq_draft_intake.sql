-- Signed HQ draft intake (backend/src/hq/hqDraftIntake.ts): one receipt per accepted request. NOT APPLIED. Growth OS migrations have no
-- runner: the owner applies this by hand in the Supabase SQL editor (project fillbook-growth-os), before ever setting HQ_DRAFT_INTAKE=on.
-- Without it the intake answers 503 and accepts nothing. Additive and idempotent; touches no existing table.
--
-- Reverse (only with HQ_DRAFT_INTAKE off and redeployed; stored drafts stay, replay and duplicate memory is lost):
--   drop table if exists hq_intake_receipts;
--
-- idempotency_key is the SHA-256 of the exact request body, nonce the approval proof's nonce (replay protection). The unique content_key and
-- (intake_type, hq_draft_id) stop the same content, or the same HQ draft number for a type, from being stored twice. attestation is what HQ
-- recorded about the three approvals, without signatures: HQ attestation, not independent proof. campaign_id and campaign_asset_id are
-- chosen before the draft is written. A row left 'pending' (an attempt died) is settled by the intake itself on the first authenticated
-- request 10 minutes or more later: marked 'stored' if the draft reached Approvals, otherwise the half-built campaign is retired and the
-- row removed.
create table if not exists hq_intake_receipts (
  idempotency_key text primary key check (idempotency_key ~ '^[0-9a-f]{64}$'),
  intake_type text not null check (intake_type in ('x_post', 'video_package', 'content_calendar', 'article')),
  hq_draft_id text not null,
  content_key text not null unique,
  nonce text not null unique check (nonce ~ '^[0-9a-f]{32}$'),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  attestation jsonb not null,
  x_text text,                           -- an X post's text, for the near-copy check between requests that arrive together
  status text not null default 'pending' check (status in ('pending', 'stored')),
  campaign_id uuid not null,             -- no foreign keys: the receipt is written first and must outlive the draft
  campaign_asset_id uuid not null,
  created_at timestamptz not null default now(),
  unique (intake_type, hq_draft_id),
  check ((intake_type = 'x_post') = (x_text is not null))
);
create index if not exists hq_intake_receipts_created_idx on hq_intake_receipts (created_at);
alter table hq_intake_receipts enable row level security;
