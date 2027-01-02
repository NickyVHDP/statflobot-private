-- Keep sanitized structural evidence outside user-readable bot_runs columns.
-- One immutable attachment per run. Existing run retention and account
-- deletion remove this data via the parent, without a second cleanup task.
begin;

create table public.run_selector_evidence (
  run_id uuid primary key references public.bot_runs (id) on delete cascade,
  bundle jsonb not null,
  constraint run_selector_evidence_valid check (
    jsonb_typeof(bundle) = 'object'
    and (bundle ->> 'schema') is not distinct from 'statflobot.selector.v1'
    and (bundle ->> 'runId') is not distinct from run_id::text
    and jsonb_typeof(bundle -> 'events') is not distinct from 'array'
    and octet_length(bundle::text) <= 262144
  )
);

alter table public.run_selector_evidence enable row level security;
revoke all on table public.run_selector_evidence from public, anon, authenticated, service_role;
grant select, insert on table public.run_selector_evidence to service_role;

notify pgrst, 'reload schema';
commit;
