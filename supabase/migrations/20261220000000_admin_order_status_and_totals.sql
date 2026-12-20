-- Admin order-status and wallet-summary repair.
-- The portal must show the last known internal/provider state even when an old
-- row has a blank provider_status, and the summary must include customer-paid
-- store and public orders.

alter table public.agent_data_orders
  add column if not exists provider_status text,
  add column if not exists provider_state text,
  add column if not exists last_status_checked_at timestamptz,
  add column if not exists admin_status text,
  add column if not exists admin_status_note text,
  add column if not exists admin_status_updated_at timestamptz,
  add column if not exists admin_status_updated_by uuid references auth.users(id) on delete set null;

alter table public.public_data_orders
  add column if not exists provider_status text,
  add column if not exists provider_state text,
  add column if not exists last_status_checked_at timestamptz,
  add column if not exists payment_fee_amount numeric(12,2) not null default 0,
  add column if not exists payment_gross_amount numeric(12,2),
  add column if not exists paystack_fee_amount numeric(12,2) not null default 0,
  add column if not exists paystack_gross_amount numeric(12,2),
  add column if not exists admin_status text,
  add column if not exists admin_status_note text,
  add column if not exists admin_status_updated_at timestamptz,
  add column if not exists admin_status_updated_by uuid references auth.users(id) on delete set null;

alter table public.store_orders
  add column if not exists provider_status text,
  add column if not exists provider_state text,
  add column if not exists last_status_checked_at timestamptz,
  add column if not exists payment_fee_amount numeric(12,2) not null default 0,
  add column if not exists payment_gross_amount numeric(12,2),
  add column if not exists admin_status text,
  add column if not exists admin_status_note text,
  add column if not exists admin_status_updated_at timestamptz,
  add column if not exists admin_status_updated_by uuid references auth.users(id) on delete set null;

alter table public.orders
  add column if not exists admin_status text,
  add column if not exists admin_status_note text,
  add column if not exists admin_status_updated_at timestamptz,
  add column if not exists admin_status_updated_by uuid references auth.users(id) on delete set null;

alter table public.wallets
  add column if not exists sales numeric(12,2) not null default 0,
  add column if not exists deposits numeric(12,2) not null default 0,
  add column if not exists commission_balance numeric(12,2) not null default 0,
  add column if not exists total_commission_earned numeric(12,2) not null default 0;

-- Never leave an order-status cell blank. These are conservative internal
-- states only; they do not claim that a provider delivered an order.
update public.agent_data_orders
   set status = 'processing'
 where nullif(trim(coalesce(status, '')), '') is null;

update public.public_data_orders
   set status = 'pending_payment'
 where nullif(trim(coalesce(status, '')), '') is null;

update public.store_orders
   set fulfilment_status = case when payment_status = 'paid' then 'processing' else 'pending' end
 where nullif(trim(coalesce(fulfilment_status, '')), '') is null;

update public.orders
   set status = 'processing'
 where nullif(trim(coalesce(status, '')), '') is null;

create or replace function public.get_admin_wallet_lifetime_totals()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store_order_amount numeric := 0;
  v_public_order_amount numeric := 0;
  v_store_order_count bigint := 0;
  v_public_order_count bigint := 0;
  v_totals jsonb;
begin
  if not public.is_admin() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Admin access required.';
  end if;

  -- Keep legacy wallet counters useful while recovering paid top-ups and
  -- wallet-funded sales written by newer ledgers.
  update public.wallets w
     set deposits = greatest(
           coalesce(w.deposits, 0),
           coalesce((
             select sum(t.amount)
             from public.wallet_topups t
             where t.agent_id = w.id and t.status = 'paid'
           ), 0)
         ),
         sales = greatest(
           coalesce(w.sales, 0),
           coalesce((
             select sum(tx.amount)
             from public.wallet_transactions tx
             where tx.agent_id = w.id
               and tx.type = 'debit'
               and tx.status = 'settled'
               and coalesce(tx.meta->>'manual_adjustment', 'false') <> 'true'
           ), 0),
           coalesce((
             select sum(o.amount)
             from public.orders o
             where o.agent_id = w.id
               and o.status in ('completed', 'success', 'paid')
           ), 0)
         ),
         updated_at = now()
   where exists (
     select 1 from public.agents a
      where a.id = w.id and lower(coalesce(a.role, 'agent')) = 'agent'
   );

  -- These are customer payments, so use gateway gross amounts rather than the
  -- product sale/platform amount. Legacy rows fall back to sale plus fee.
  select
    round(coalesce(sum(coalesce(
      nullif(s.payment_gross_amount, 0),
      nullif(s.sale_amount + coalesce(s.payment_fee_amount, s.payment_fee, 0), 0),
      s.sale_amount
    )), 0), 2),
    count(*)
    into v_store_order_amount, v_store_order_count
    from public.store_orders s
   where s.payment_status = 'paid';

  select
    round(coalesce(sum(coalesce(
      nullif(p.payment_gross_amount, 0),
      nullif(p.paystack_gross_amount, 0),
      nullif(p.sale_amount + coalesce(p.payment_fee_amount, p.paystack_fee_amount, 0), 0),
      p.sale_amount
    )), 0), 2),
    count(*)
    into v_public_order_amount, v_public_order_count
    from public.public_data_orders p
   where p.status in ('processing', 'successful');

  select jsonb_build_object(
    'balance', round(coalesce(sum(w.balance), 0), 2),
    'commissionBalance', round(coalesce(sum(w.commission_balance), 0), 2),
    'deposits', round(coalesce(sum(w.deposits), 0), 2),
    'sales', round(coalesce(sum(w.sales), 0), 2),
    'storeOrderAmount', round(v_store_order_amount, 2),
    'publicOrderAmount', round(v_public_order_amount, 2),
    'orderAmount', round(v_store_order_amount + v_public_order_amount, 2),
    'storeOrderCount', v_store_order_count,
    'publicOrderCount', v_public_order_count,
    'orderCount', v_store_order_count + v_public_order_count,
    'agentCount', count(*)
  )
    into v_totals
    from public.wallets w
    join public.agents a on a.id = w.id
   where lower(coalesce(a.role, 'agent')) = 'agent';

  return coalesce(v_totals, jsonb_build_object(
    'balance', 0, 'commissionBalance', 0, 'deposits', 0, 'sales', 0,
    'storeOrderAmount', 0, 'publicOrderAmount', 0, 'orderAmount', 0,
    'storeOrderCount', 0, 'publicOrderCount', 0, 'orderCount', 0,
    'agentCount', 0
  ));
end;
$$;

revoke all on function public.get_admin_wallet_lifetime_totals() from public, anon;
grant execute on function public.get_admin_wallet_lifetime_totals() to authenticated, service_role;
