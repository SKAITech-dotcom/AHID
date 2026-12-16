-- Make an explicit admin completion override settle a paid storefront order.
-- The commission RPC is idempotent, so retries cannot double-credit the agent.

create or replace function public.admin_override_store_order_status(
  p_order_id uuid,
  p_status text,
  p_note text default null,
  p_admin_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.store_orders%rowtype;
  v_status text := lower(trim(coalesce(p_status, '')));
  v_credit jsonb := null;
begin
  if v_status not in ('pending', 'processing', 'successful', 'completed', 'delivered', 'failed', 'cancelled') then
    raise exception 'Invalid store order override status';
  end if;

  select * into v_order
    from public.store_orders
   where id = p_order_id
   for update;

  if not found then
    raise exception 'Store order not found';
  end if;

  if v_status in ('successful', 'completed', 'delivered') then
    if v_order.payment_status <> 'paid' then
      raise exception 'A store order must have confirmed payment before completion';
    end if;

    update public.store_orders
       set fulfilment_status = 'successful',
           completed_at = coalesce(completed_at, now()),
           admin_status = 'completed',
           admin_status_note = nullif(left(coalesce(p_note, ''), 500), ''),
           admin_status_updated_at = now(),
           admin_status_updated_by = p_admin_id,
           updated_at = now()
     where id = p_order_id;

    v_credit := public.credit_store_order_profit(p_order_id);
  else
    update public.store_orders
       set admin_status = v_status,
           admin_status_note = nullif(left(coalesce(p_note, ''), 500), ''),
           admin_status_updated_at = now(),
           admin_status_updated_by = p_admin_id,
           updated_at = now()
     where id = p_order_id;
  end if;

  return jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'status', case when v_status in ('successful', 'completed', 'delivered') then 'completed' else v_status end,
    'commission', v_credit
  );
end;
$$;

revoke all on function public.admin_override_store_order_status(uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.admin_override_store_order_status(uuid, text, text, uuid) to service_role;
