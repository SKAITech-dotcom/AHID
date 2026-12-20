-- Treat an administrator's Failed override on an Agent Dashboard order as a
-- real failed settlement. The wallet refund is tied to the original debit and
-- is idempotent, so provider reconciliation and an admin action cannot double
-- credit the agent.

create or replace function public.admin_override_agent_data_order_status(
  p_order_id uuid,
  p_note text default null,
  p_admin_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.agent_data_orders%rowtype;
  v_response jsonb;
  v_reason text;
  v_provider_order_id text;
  v_wallet_balance numeric;
  v_was_failed boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.is_admin() then
    raise exception 'Unauthorized. Only an administrator can fail an agent data order.';
  end if;

  select * into v_order
    from public.agent_data_orders
   where id = p_order_id
   for update;
  if not found then
    raise exception 'Agent data order not found.';
  end if;

  v_was_failed := v_order.status = 'failed' and v_order.admin_status = 'failed';
  v_reason := coalesce(nullif(trim(coalesce(p_note, '')), ''), 'Order marked failed by admin');
  v_provider_order_id := coalesce(
    nullif(v_order.provider_order_id, ''),
    nullif(v_order.provider_response->>'providerOrderId', ''),
    nullif(v_order.provider_response->>'orderId', ''),
    nullif(v_order.provider_response->>'providerReference', '')
  );

  -- refund_agent_wallet locks the original debit, checks that the requested
  -- amount matches it exactly, and returns the current wallet balance when the
  -- same debit was already refunded by provider reconciliation.
  v_wallet_balance := public.refund_agent_wallet(
    v_order.agent_id,
    v_order.provider_reference,
    round(v_order.amount, 2),
    v_reason || ' (' || v_order.provider_reference || ')'
  );

  v_response := coalesce(v_order.provider_response, '{}'::jsonb) || jsonb_build_object(
    'adminOverride', true,
    'adminOverrideStatus', 'failed',
    'adminOverrideNote', p_note,
    'adminOverrideAt', now()
  );

  perform public.record_agent_provider_refund(
    'agent_data_orders',
    v_order.id,
    v_order.agent_id,
    round(v_order.amount, 2),
    v_order.provider_reference,
    v_order.provider_name,
    v_provider_order_id,
    v_order.provider_reference,
    v_reason,
    jsonb_build_object('source', 'admin_override', 'admin_id', p_admin_id)
  );

  update public.agent_data_orders
     set status = 'failed',
         admin_status = 'failed',
         admin_status_note = p_note,
         admin_status_updated_at = now(),
         admin_status_updated_by = p_admin_id,
         failure_reason = v_reason,
         provider_response = v_response,
         completed_at = now()
   where id = v_order.id;

  return jsonb_build_object(
    'status', 'failed',
    'refundAmount', round(v_order.amount, 2),
    'walletBalance', v_wallet_balance,
    'refunded', true,
    'alreadyProcessed', v_was_failed
  );
end;
$$;

revoke all on function public.admin_override_agent_data_order_status(uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_override_agent_data_order_status(uuid, text, uuid)
  to service_role;
