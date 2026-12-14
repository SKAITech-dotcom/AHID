-- Audited super-admin adjustments for an agent's store commission wallet.
-- The commission balance is separate from the spendable main wallet balance.
create or replace function public.admin_adjust_commission_wallet(
  p_user_id uuid,
  p_amount numeric,
  p_type text,
  p_reason text,
  p_admin_id uuid default auth.uid()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_before numeric;
  v_after numeric;
  v_delta numeric;
  v_ref text;
  v_agent_code text;
begin
  if not public.is_admin() then raise exception 'Unauthorized. Administrator privilege required.'; end if;
  if p_user_id is null then raise exception 'User ID is required.'; end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Adjustment amount must be a positive amount with at most two decimals.';
  end if;
  if lower(trim(coalesce(p_type, ''))) not in ('credit', 'debit') then raise exception 'Invalid adjustment type.'; end if;
  if nullif(trim(coalesce(p_reason, '')), '') is null then raise exception 'An adjustment reason is required.'; end if;

  select * into v_wallet from public.wallets where id = p_user_id for update;
  if not found then raise exception 'Wallet not found for user %', p_user_id; end if;
  v_before := coalesce(v_wallet.commission_balance, 0);
  v_delta := case when lower(trim(p_type)) = 'credit' then round(p_amount, 2) else -round(p_amount, 2) end;
  v_after := v_before + v_delta;
  if v_after < 0 then raise exception 'Cannot debit beyond available commission balance. Current balance is GHS %', v_before; end if;

  update public.wallets
     set commission_balance = v_after,
         total_commission_earned = case when v_delta > 0 then coalesce(total_commission_earned, 0) + v_delta else coalesce(total_commission_earned, 0) end,
         updated_at = now()
   where id = p_user_id
   returning * into v_wallet;

  select agent_code into v_agent_code from public.agents where id = p_user_id;
  v_ref := 'ADM-COM-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));

  insert into public.transactions
    (agent_id, agent_code, reference, type, amount, balance_before, balance_after, description, status, metadata)
  values
    (p_user_id, v_agent_code, v_ref,
     case when v_delta > 0 then 'Admin Commission Credit' else 'Admin Commission Debit' end,
     abs(v_delta), coalesce(v_wallet.balance, 0), coalesce(v_wallet.balance, 0), trim(p_reason), 'completed',
     jsonb_build_object('admin_id', p_admin_id, 'wallet', 'commission_balance', 'commission_before', v_before, 'commission_after', v_after, 'signed_delta', v_delta, 'manual_adjustment', true));

  insert into public.wallet_transactions
    (agent_id, reference, type, description, amount, balance_after, status, meta)
  values
    (p_user_id, v_ref, case when v_delta > 0 then 'credit' else 'debit' end, trim(p_reason), abs(v_delta), coalesce(v_wallet.balance, 0), 'settled',
     jsonb_build_object('admin_id', p_admin_id, 'wallet', 'commission_balance', 'commission_before', v_before, 'commission_after', v_after, 'signed_delta', v_delta, 'manual_adjustment', true));

  perform public.log_activity(
    'Admin commission ' || case when v_delta > 0 then 'credit' else 'debit' end || ' of GHS ' || abs(v_delta) || ' for user ' || coalesce(v_agent_code, p_user_id::text),
    jsonb_build_object('user_id', p_user_id, 'wallet', 'commission_balance', 'amount', abs(v_delta), 'type', lower(trim(p_type)), 'old_commission_balance', v_before, 'new_commission_balance', v_after, 'reason', trim(p_reason), 'reference', v_ref), p_admin_id);

  return jsonb_build_object('success', true, 'userId', p_user_id, 'oldCommissionBalance', v_before, 'newCommissionBalance', v_after, 'reference', v_ref);
end;
$$;

revoke all on function public.admin_adjust_commission_wallet(uuid, numeric, text, text, uuid) from public, anon, authenticated;
grant execute on function public.admin_adjust_commission_wallet(uuid, numeric, text, text, uuid) to service_role;
