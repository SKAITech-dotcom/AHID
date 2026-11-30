-- Security hardening: keep identity and financial records server-controlled.
-- Edge Functions use service_role and remain unaffected. This migration does
-- not alter payment gateways, provider routing, wallet RPCs, or callbacks.

-- An authenticated user must never be able to create an agents row and grant
-- themselves an active agent account. Agent provisioning is done by trusted
-- server triggers/Edge Functions.
drop policy if exists "Agents can insert their own agent row" on public.agents;
revoke insert on public.agents from anon, authenticated;

-- Profile editing still uses the existing self-update policy, but protected
-- authorization fields cannot be changed by a browser session.
create or replace function public.prevent_agent_security_field_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') = 'service_role' or public.is_super_admin() then
    return new;
  end if;

  if new.status is distinct from old.status
     or new.is_active is distinct from old.is_active then
    raise exception using
      errcode = '42501',
      message = 'Agent security fields can only be changed by an administrator.';
  end if;

  return new;
end;
$$;

drop trigger if exists agents_security_fields_immutable on public.agents;
create trigger agents_security_fields_immutable
before update of status, is_active on public.agents
for each row execute function public.prevent_agent_security_field_change();

-- Orders, transactions, and payout requests are created by their protected
-- Edge Functions. Direct browser inserts would allow fabricated sales,
-- transaction history, or payout reservations and are therefore removed.
drop policy if exists "Agents can insert own orders" on public.orders;
drop policy if exists "Agents can insert own transactions" on public.transactions;
drop policy if exists "Agents can request their own payouts" on public.agent_payouts;
revoke insert on public.orders, public.transactions, public.agent_payouts from anon, authenticated;

comment on function public.prevent_agent_security_field_change() is
  'Prevents browser sessions from changing agent activation/security fields.';
