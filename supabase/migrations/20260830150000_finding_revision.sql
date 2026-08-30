alter table public.findings
  add column revision bigint not null default 0;

update public.findings
set finding = finding || jsonb_build_object('revision', revision);
