import { corsPreflight, json, requireAgent } from '../_shared/supabase.ts';

const allowedTypes = new Set(['agent_data_orders', 'public_data_orders', 'orders', 'airtime_orders', 'utility_orders', 'store_orders']);

function clean(value: unknown, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return corsPreflight();
  try {
    const { admin, user } = await requireAgent(request);
    const body = await request.json().catch(() => ({}));
    const orderType = clean(body.orderType, 40);
    const orderId = clean(body.orderId, 80);
    const reason = clean(body.reason);
    const details = clean(body.details, 2000) || null;
    if (!allowedTypes.has(orderType) || !/^[0-9a-f-]{36}$/i.test(orderId)) {
      return json({ error: 'A valid order is required.' }, 400);
    }
    if (reason.length < 3) return json({ error: 'Please describe the order issue.' }, 400);

    const ownerColumn = orderType === 'store_orders' ? 'agent_id' : 'agent_id';
    const { data: order, error: orderError } = await admin
      .from(orderType)
      .select(`id, ${ownerColumn}`)
      .eq('id', orderId)
      .eq(ownerColumn, user.id)
      .maybeSingle();
    if (orderError) return json({ error: orderError.message }, 400);
    if (!order) return json({ error: 'You can only report an order belonging to your account.' }, 403);

    const { data: existing } = await admin
      .from('order_reports')
      .select('id, status')
      .eq('agent_id', user.id)
      .eq('order_type', orderType)
      .eq('order_id', orderId)
      .in('status', ['open', 'reviewing'])
      .maybeSingle();
    if (existing) return json({ success: true, report: existing, alreadyReported: true });

    const { data: report, error } = await admin.from('order_reports').insert({
      agent_id: user.id,
      order_type: orderType,
      order_id: orderId,
      reason,
      details,
    }).select('id, status, reported_at').single();
    if (error) return json({ error: error.message }, 400);
    return json({ success: true, report });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Unable to report this order.' }, 401);
  }
});
