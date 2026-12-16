-- Reconcile historical admin-completed storefront orders created before the
-- completion override became a real settlement. Paid-only and idempotent.

update public.store_orders
   set fulfilment_status = 'successful',
       completed_at = coalesce(completed_at, now()),
       updated_at = now()
 where product_type = 'data_bundle'
   and payment_status = 'paid'
   and commission_credited = false
   and lower(coalesce(admin_status, '')) in ('successful', 'completed', 'delivered');

do $$
declare
  v_order record;
begin
  for v_order in
    select id
      from public.store_orders
     where product_type = 'data_bundle'
       and payment_status = 'paid'
       and fulfilment_status = 'successful'
       and commission_credited = false
       and lower(coalesce(admin_status, '')) in ('successful', 'completed', 'delivered')
  loop
    perform public.credit_store_order_profit(v_order.id);
  end loop;
end;
$$;
