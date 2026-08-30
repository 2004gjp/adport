alter table public.operation_ledger add column target_keys text[];

-- Old UNKNOWN fences encoded tool/payload sets, so cross-tool writes or a
-- singleton extracted from an old batch could otherwise bypass them. Preserve
-- safety with a provider/account-scoped quarantine only for pre-upgrade fences.
insert into public.operation_target_fences
  (organization_id, target_key, operation_id, attempt_id, reason, created_at)
select fence.organization_id,
  '__legacy_account__:' || operation.provider || ':' ||
    case
      when operation.provider='google' then replace(regexp_replace(operation.account_id, '^customers/', '', 'i'), '-', '')
      when operation.provider='meta' then regexp_replace(operation.account_id, '^act_', '', 'i')
      else btrim(operation.account_id)
    end,
  fence.operation_id, fence.attempt_id, fence.reason, fence.created_at
from public.operation_target_fences fence
join public.operation_ledger operation
  on operation.organization_id=fence.organization_id and operation.operation_id=fence.operation_id
on conflict (organization_id, target_key) do nothing;

update public.operation_ledger
set target_keys = array[target_key]
where target_keys is null or cardinality(target_keys) = 0;

alter table public.operation_ledger alter column target_keys set not null;

create index operation_ledger_targets_gin_idx
  on public.operation_ledger using gin (target_keys);
