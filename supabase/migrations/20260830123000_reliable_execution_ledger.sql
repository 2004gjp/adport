alter table public.pending_operations add column operation_id uuid;
update public.pending_operations set operation_id = gen_random_uuid() where operation_id is null;
alter table public.pending_operations alter column operation_id set not null;
alter table public.pending_operations add column approval_hash text;
alter table public.pending_operations add column guard jsonb;
update public.pending_operations
  set approval_hash=operation_hash, guard='{"forcePausedCreation":false}'::jsonb
  where approval_hash is null or guard is null;
alter table public.pending_operations alter column approval_hash set not null;
alter table public.pending_operations alter column guard set not null;
create unique index pending_operations_operation_id_idx
  on public.pending_operations (organization_id, operation_id);

alter table public.audit_events drop constraint if exists audit_events_event_check;
alter table public.audit_events add constraint audit_events_event_check check (event in (
  'validated', 'applied', 'execution_result', 'rejected', 'note', 'connected', 'revoked',
  'api_key_created', 'api_key_revoked', 'member_invited', 'member_role_updated',
  'member_removed', 'settings_updated', 'deletion_requested', 'subscription_updated',
  'account_access_updated'
));
alter table public.audit_events add column operation_id uuid;
alter table public.audit_events add column attempt_id uuid;
alter table public.audit_events add column apply_request_id text;
alter table public.audit_events add column result_status text
  check (result_status in ('succeeded', 'conflict', 'not_applied', 'unknown'));
create unique index audit_events_attempt_execution_result_idx
  on public.audit_events (organization_id, attempt_id, event)
  where attempt_id is not null and event='execution_result';

alter table public.findings drop constraint if exists findings_status_check;
alter table public.findings add constraint findings_status_check
  check (status in ('open', 'dismissed', 'applied', 'manual_review'));

create table public.operation_ledger (
  operation_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  pending_id uuid references public.pending_operations(id) on delete set null,
  provider text not null,
  tool text not null,
  account_id text not null,
  target_key text not null,
  approval_hash text not null,
  active_approval_hash text,
  operation_hash text not null,
  operation jsonb not null,
  guard jsonb not null,
  preview jsonb not null,
  status text not null check (status in ('approved', 'executing', 'succeeded', 'conflict', 'not_applied', 'unknown')),
  fencing_version bigint not null default 0,
  current_attempt_id uuid,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  unique (organization_id, pending_id),
  unique (organization_id, operation_id)
);
create index operation_ledger_target_idx on public.operation_ledger (organization_id, target_key);
create unique index operation_ledger_active_approval_idx
  on public.operation_ledger (organization_id, active_approval_hash);

create table public.operation_attempts (
  attempt_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  operation_id uuid not null,
  apply_request_id text not null,
  retry_of_attempt_id uuid,
  fencing_token bigint not null,
  phase text not null check (phase in ('claimed', 'write_intent', 'settled')),
  executor_state text not null check (executor_state in ('active', 'exited', 'isolated')),
  status text not null check (status in ('executing', 'succeeded', 'conflict', 'not_applied', 'unknown')),
  lease_expires_at timestamptz not null,
  result jsonb,
  created_at timestamptz not null,
  settled_at timestamptz,
  unique (organization_id, apply_request_id),
  unique (organization_id, attempt_id),
  foreign key (organization_id, operation_id)
    references public.operation_ledger(organization_id, operation_id) on delete cascade,
  foreign key (organization_id, retry_of_attempt_id)
    references public.operation_attempts(organization_id, attempt_id)
);
create index operation_attempts_expiry_idx
  on public.operation_attempts (organization_id, lease_expires_at)
  where status='executing' and executor_state='active';
alter table public.operation_ledger
  add constraint operation_ledger_current_attempt_fkey
  foreign key (organization_id, current_attempt_id)
  references public.operation_attempts(organization_id, attempt_id);

create table public.operation_write_permits (
  attempt_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  permit_id uuid not null unique,
  fencing_token bigint not null,
  evidence jsonb not null,
  issued_at timestamptz not null,
  foreign key (organization_id, attempt_id)
    references public.operation_attempts(organization_id, attempt_id) on delete cascade
);

create table public.operation_target_fences (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  target_key text not null,
  operation_id uuid not null,
  attempt_id uuid not null,
  reason text not null check (reason = 'unknown'),
  created_at timestamptz not null,
  primary key (organization_id, target_key),
  foreign key (organization_id, operation_id)
    references public.operation_ledger(organization_id, operation_id),
  foreign key (organization_id, attempt_id)
    references public.operation_attempts(organization_id, attempt_id)
);

create table public.operation_events (
  event_id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  operation_id uuid not null,
  attempt_id uuid,
  apply_request_id text,
  event text not null,
  payload jsonb not null,
  created_at timestamptz not null,
  foreign key (organization_id, operation_id)
    references public.operation_ledger(organization_id, operation_id) on delete cascade,
  foreign key (organization_id, attempt_id)
    references public.operation_attempts(organization_id, attempt_id)
);
create index operation_events_lookup_idx
  on public.operation_events (organization_id, operation_id, event_id);
create unique index operation_events_attempt_audit_export_idx
  on public.operation_events (organization_id, attempt_id, event)
  where attempt_id is not null and event='audit_exported';

alter table public.operation_ledger enable row level security;
alter table public.operation_attempts enable row level security;
alter table public.operation_write_permits enable row level security;
alter table public.operation_target_fences enable row level security;
alter table public.operation_events enable row level security;

create policy operation_ledger_server_only on public.operation_ledger as restrictive for all to authenticated
  using (false) with check (false);
create policy operation_attempts_server_only on public.operation_attempts as restrictive for all to authenticated
  using (false) with check (false);
create policy operation_write_permits_server_only on public.operation_write_permits as restrictive for all to authenticated
  using (false) with check (false);
create policy operation_target_fences_server_only on public.operation_target_fences as restrictive for all to authenticated
  using (false) with check (false);
create policy operation_events_server_only on public.operation_events as restrictive for all to authenticated
  using (false) with check (false);

create policy operation_ledger_backend_all on public.operation_ledger for all to adport_backend using (true) with check (true);
create policy operation_attempts_backend_all on public.operation_attempts for all to adport_backend using (true) with check (true);
create policy operation_write_permits_backend_all on public.operation_write_permits for all to adport_backend using (true) with check (true);
create policy operation_target_fences_backend_all on public.operation_target_fences for all to adport_backend using (true) with check (true);
create policy operation_events_backend_all on public.operation_events for all to adport_backend using (true) with check (true);

revoke all on public.operation_ledger, public.operation_attempts, public.operation_write_permits,
  public.operation_target_fences, public.operation_events from anon, authenticated;
grant select, insert, update, delete on public.operation_ledger, public.operation_attempts,
  public.operation_write_permits, public.operation_target_fences, public.operation_events to adport_backend;
grant usage, select on sequence public.operation_events_event_id_seq to adport_backend;
