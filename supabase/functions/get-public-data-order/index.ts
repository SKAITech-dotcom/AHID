import { adminClient, corsPreflight, json } from '../_shared/supabase.ts';
import { activeDataProvider, dataOrderStuckMinutes, fetchDataOrderStatus, recoverGrandTechOrderIdFromProvider, recoverGrandTechOrderIdFromStored } from '../_shared/dataProvider.ts';
import { recordProviderRefund, refundWallet } from '../_shared/wallet.ts';

/**
 * Order status for the storefront, and the point where delivery is actually
 * confirmed.
 *
 * The provider accepts an order long before the bundle lands and can leave it
 * PENDING/PROCESSING indefinitely, so the customer polling their reference is
 * what drives reconciliation: we ask the provider, then either confirm
 * delivery or refund the agent.
 */
Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return corsPreflight();
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const body = await request.json().catch(() => ({}));
    const reference = String(body.reference || '').trim();
    const orderCode = String(body.orderCode || '').trim().toUpperCase();
    const email = String(body.email || '').trim();
    const phone = String(body.phone || '').trim();
    const accessToken = String(body.accessToken || '').trim();
    if ((!reference && !orderCode) || (!email && !phone && !accessToken)) {
      return json({ error: 'Order ID and customer verification are required.' }, 400);
    }

    const supabase = adminClient();
    // 'agent_id' is the column that exists (added by the wallet-first migration).
    // This used to ask for 'buyer_agent_id', which is not a column on this table,
    // so PostgREST rejected the whole select and every lookup 404'd - taking
    // delivery confirmation and the auto-refund with it.
    let query = supabase
      .from('public_data_orders')
      .select('id, payment_reference, public_access_token, short_code, agent_id, customer_phone, network_type, volume_mb, sale_amount, status, admin_status, admin_status_note, admin_status_updated_at, created_at, provider_response, provider_name, provider_reference, payment_provider, paystack_refund_status')
      .limit(1);
    query = reference
      ? query.eq('payment_reference', reference)
      : query.eq('short_code', orderCode);
    if (accessToken) query = query.eq('public_access_token', String(accessToken));
    else if (phone) query = query.eq('customer_phone', String(phone).trim());
    else query = query.eq('customer_email', String(email).trim().toLowerCase());
    const { data, error } = await query.single();
    if (error || !data) return json({ error: 'Order not found.' }, 404);

    let status = data.status as string;
    const manualStatus = String(data.admin_status || '').trim();
    let note: string | null = null;

    const stored = (data.provider_response || {}) as Record<string, unknown>;
    const lastProviderStatus = String(stored.lastProviderStatus || stored.providerStatus || '').trim().toUpperCase();
    const staleSuccessful = status === 'successful' && (
      ['PENDING', 'PROCESSING', 'QUEUED', 'SUBMITTED', 'RECEIVED', 'ACCEPTED', 'INITIATED'].includes(lastProviderStatus) ||
      String(stored.lastProviderState || '').toLowerCase() === 'processing'
    );

    if (status === 'processing' || staleSuccessful || manualStatus) {
      const provider = String(stored.provider || activeDataProvider(data.network_type, Number(data.volume_mb)));
      let providerOrderId = String(
        stored.providerOrderId
          ?? stored.orderId
          ?? data.provider_reference
          ?? stored.providerReference
          ?? '',
      );
      if (!providerOrderId && provider.toLowerCase().includes('grandtech')) {
        providerOrderId = recoverGrandTechOrderIdFromStored(stored, {
          phone: String(data.customer_phone || ''),
          network: String(data.network_type || ''),
          volumeMb: Number(data.volume_mb || 0),
          createdAt: String(data.created_at || ''),
        }) || '';
        if (!providerOrderId) {
          providerOrderId = await recoverGrandTechOrderIdFromProvider({
            phone: String(data.customer_phone || ''),
            network: String(data.network_type || ''),
            volumeMb: Number(data.volume_mb || 0),
            createdAt: String(data.created_at || ''),
          }) || '';
        }
      }

      const live = providerOrderId
        ? await fetchDataOrderStatus(provider as 'grandtech' | 'swift', providerOrderId, String(data.payment_reference))
        : null;

      // Public checkout orders use the company provider wallet. Keep that
      // internal reservation tied to the same provider result as the public
      // order, so a provider failure also reverses the company-side debit.
      if (live && data.provider_reference) {
        const { data: providerOrder } = await supabase
          .from('agent_data_orders')
          .select('id, agent_id, provider_reference, provider_name, provider_order_id, status, amount, provider_response')
          .eq('provider_reference', String(data.provider_reference))
          .maybeSingle();
        if (providerOrder && ['pending', 'processing'].includes(String(providerOrder.status))) {
          const providerResponse = providerOrder.provider_response && typeof providerOrder.provider_response === 'object'
            ? providerOrder.provider_response as Record<string, unknown>
            : {};
          await supabase.from('agent_data_orders').update({
            provider_order_id: providerOrder.provider_order_id || live.providerOrderId || providerOrderId || null,
            provider_status: live.status,
            provider_state: live.state,
            last_status_checked_at: new Date().toISOString(),
            provider_response: {
              ...providerResponse,
              provider,
              providerOrderId: live.providerOrderId || providerOrderId || null,
              lastProviderStatus: live.status,
              lastProviderState: live.state,
              lastStatusCheckedAt: new Date().toISOString(),
            },
          }).eq('id', providerOrder.id);
          if (['successful', 'failed', 'cancelled'].includes(live.state)) {
            await supabase.rpc('settle_agent_data_order', {
              p_order_id: providerOrder.id,
              p_status: live.state,
              p_provider_response: {
                ...providerResponse,
                provider,
                providerOrderId: live.providerOrderId || providerOrderId || null,
                lastProviderStatus: live.status,
                lastProviderState: live.state,
                lastStatusCheckedAt: new Date().toISOString(),
              },
            });
          }
        }
      }

      if (live?.state === 'processing' && staleSuccessful) {
        status = 'processing';
        await supabase.from('public_data_orders').update({
          status: 'processing',
          completed_at: null,
          provider_status: live.status,
          provider_state: live.state,
          last_status_checked_at: new Date().toISOString(),
          provider_response: { ...stored, lastProviderStatus: live.status, lastProviderState: live.state, lastStatusCheckedAt: new Date().toISOString() },
        }).eq('id', data.id).eq('status', 'successful');
      } else if (live?.state === 'successful') {
        status = 'successful';
        await supabase.rpc('mark_public_data_order', {
          p_order_id: data.id,
          p_status: 'successful',
          p_provider_amount: null,
          p_provider_reference: data.provider_reference || live.providerOrderId || null,
          p_provider_response: { ...stored, lastProviderStatus: live.status, lastProviderState: live.state, lastStatusCheckedAt: new Date().toISOString() },
        });
      } else if (live?.state === 'failed' || live?.state === 'cancelled') {
        status = 'failed';
        if (staleSuccessful) {
          await supabase.from('public_data_orders').update({ status: 'processing', completed_at: null }).eq('id', data.id).eq('status', 'successful');
        }
        await supabase.rpc('mark_public_data_order', {
          p_order_id: data.id,
          p_status: 'failed',
          p_provider_amount: null,
          p_provider_reference: data.provider_reference || live.providerOrderId || null,
          p_provider_response: { ...stored, lastProviderStatus: live.status, lastProviderState: live.state, lastStatusCheckedAt: new Date().toISOString() },
        });
      } else {
        if (live?.status) {
          await supabase.from('public_data_orders').update({
            provider_reference: data.provider_reference || live.providerOrderId || null,
            provider_status: live.status,
            provider_state: live.state,
            last_status_checked_at: new Date().toISOString(),
            provider_response: { ...stored, lastProviderStatus: live.status, lastProviderState: live.state, lastStatusCheckedAt: new Date().toISOString() },
          }).eq('id', data.id);
        }
        // Still in flight. If the provider has had long enough, treat the order
        // as dropped rather than leaving the customer paid and waiting.
        const ageMinutes = (Date.now() - new Date(data.created_at).getTime()) / 60000;
        // Hubtel guest payments are collected outside our database and there is
        // no configured Hubtel refund API in this flow. Never label one as
        // refunded or mark it failed just because delivery is slow; doing so
        // would tell the customer their money was returned when it was not.
        if (ageMinutes > dataOrderStuckMinutes() && data.payment_provider !== 'hubtel') {
          status = 'failed';
          note = 'The provider did not deliver this bundle in time and the order was refunded.';
          await supabase.rpc('mark_public_data_order', {
            p_order_id: data.id,
            p_status: 'failed',
            p_provider_amount: null,
            p_provider_reference: data.provider_reference || live?.providerOrderId || null,
            p_provider_response: { ...stored, lastProviderStatus: live?.status ?? 'TIMED_OUT', lastProviderState: live?.state || 'processing' },
          });
        }
      }

      if (status === 'failed' && data.agent_id) {
        await refundWallet(
          data.agent_id,
          String(data.payment_reference),
          Number(data.sale_amount),
          'Standard data bundle not delivered',
        ).then(() => recordProviderRefund({
          orderType: 'public_data_orders',
          orderId: String(data.id),
          agentId: String(data.agent_id),
          amount: Number(data.sale_amount),
          internalReference: String(data.payment_reference),
          provider,
          providerOrderId: live?.providerOrderId || providerOrderId || null,
          providerReference: String(data.provider_reference || live?.providerOrderId || ''),
          reason: 'Standard data bundle not delivered',
          metadata: { providerStatus: live?.status || null, providerState: live?.state || 'failed' },
        })).catch((err) => console.error('Data delivery refund/audit failed:', err));
      }
      if (status === 'failed' && !data.agent_id && data.payment_provider === 'paystack' && data.paystack_refund_status === 'not_started') {
        const secret = Deno.env.get('PAYSTACK_SECRET_KEY')?.trim();
        const { data: claimed, error: claimError } = await supabase.rpc('claim_public_data_paystack_refund', { p_order_id: data.id });
        if (claimError) console.error('Paystack refund claim failed:', claimError);
        if (secret && claimed === true) {
          const refund = await fetch('https://api.paystack.co/refund', {
            method: 'POST',
            headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ transaction: data.payment_reference }),
          });
          await supabase.from('public_data_orders').update({
            paystack_refund_status: refund.ok ? 'initiated' : 'failed',
          }).eq('id', data.id);
        }
      }
    }

    const { data: fresh } = await supabase
      .from('public_data_orders')
      .select('payment_reference, short_code, network_type, volume_mb, sale_amount, status, admin_status, admin_status_note, admin_status_updated_at, payment_provider, provider_name, provider_reference, provider_status, provider_state, last_status_checked_at, provider_response, created_at')
      .eq('id', data.id)
      .single();

    const order = fresh ?? { ...data, status };
    const displayedManualStatus = String(order.admin_status || manualStatus || '').trim();
    const systemStatus = String(order.status || status);
    return json({
      order: {
        ...order,
        status: displayedManualStatus || systemStatus,
        systemStatus,
        manualStatus: displayedManualStatus || null,
        manualStatusNote: order.admin_status_note || null,
        providerStatus: order.provider_status || order.provider_response?.lastProviderStatus || 'UNKNOWN',
        providerState: order.provider_state || order.provider_response?.lastProviderState || systemStatus,
      },
      note,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Unable to retrieve order.' }, 500);
  }
});
