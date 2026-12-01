-- Agent order issue reports. One open report is allowed per agent/order.
create table if not exists public.order_reports (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id) on delete cascade,
  order_type text not null check (order_type in ('agent_data_orders','public_data_orders','orders','airtime_orders','utility_orders','store_orders')),
  order_id uuid not null,
  reason text not null check (char_length(trim(reason)) between 3 and 500),
  details text,
  status text not null default 'open' check (status in ('open','reviewing','resolved','dismissed')),
  admin_note text,
  reported_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id)
);

create unique index if not exists order_reports_one_open_per_order
  on public.order_reports(agent_id, order_type, order_id)
  where status in ('open','reviewing');

create index if not exists order_reports_status_reported_at_idx
  on public.order_reports(status, reported_at desc);

alter table public.order_reports enable row level security;

drop policy if exists order_reports_agent_read on public.order_reports;
create policy order_reports_agent_read on public.order_reports
  for select to authenticated using (agent_id = auth.uid() or public.is_admin());

drop policy if exists order_reports_admin_update on public.order_reports;
create policy order_reports_admin_update on public.order_reports
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.order_reports from anon;
revoke insert, delete on public.order_reports from authenticated;
grant select on public.order_reports to authenticated;
grant update on public.order_reports to authenticated;
