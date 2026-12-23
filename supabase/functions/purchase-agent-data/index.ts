import { adminClient, corsPreflight, json, requireAgent } from '../_shared/supabase.ts';
import { buyDataPackage, resolveDataPackage } from '../_shared/dataProvider.ts';
import { DATA_NETWORKS, bundleIdFor, type DataNetwork } from '../_shared/dataCatalog.ts';
import { networkPhoneError } from '../_shared/phoneValidation.ts';

const NETWORKS = new Set<string>(DATA_NETWORKS);

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return corsPreflight();
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let orderId: string | null = null;
  let providerAccepted = false;
  try {
    const { admin, user } = await requireAgent(request);

    const body = await request.json();
    const phone = String(body.phone ?? '').trim();
    const networkType = String(body.networkType ?? '').trim().toLowerCase();
    const volumeInMB = Number(body.volumeInMB);

    if (!/^0\d{9}$/.test(phone)) return json({ error: 'Enter a valid 10-digit Ghanaian phone number.' }, 400);
    if (!NETWORKS.has(networkType)) return json({ error: 'Unsupported network.' }, 400);
    const networkError = networkPhoneError(networkType, phone);
    if (networkError) return json({ error: networkError }, 400);
    if (!Number.isInteger(volumeInMB) || volumeInMB < 1024 || volumeInMB > 204800) return json({ error: 'Invalid bundle volume.' }, 400);
    // Resolve the current Standard Data selling price from the same catalog the
    // storefront reads. Never trust a client-supplied amount or a stale static
    // price table, otherwise an admin price edit could be displayed but not
    // charged (or the reverse).
    const bundleId = bundleIdFor(networkType as DataNetwork, volumeInMB);
    const { data: catalogRow, error: catalogError } = await admin
      .from('bundle_catalog')
      .select('bundle_id, price, active, inactive_reason')
      .eq('bundle_id', bundleId)
      .maybeSingle();
    if (catalogError) throw catalogError;
    if (!catalogRow) {
      return json({ error: 'This bundle is not configured in Admin System Control. Please ask an admin to restore the bundle catalog.' }, 409);
    }
    // The admin-controlled catalog is authoritative for both availability and
    // price. An inactive row can never be bypassed with a static price.
    const listPrice = Number(catalogRow.active ? catalogRow.price : Number.NaN);
    if (catalogRow && catalogRow.active !== true) {
      return json({
        error: `This ${networkType.toUpperCase()} ${volumeInMB / 1024}GB bundle is marked out of stock in Admin System Control.${catalogRow.inactive_reason ? ` Reason: ${catalogRow.inactive_reason}` : ''}`,
        outOfStock: true,
        bundleId,
      }, 409);
    }
    if (!Number.isFinite(listPrice) || listPrice <= 0) {
      return json({ error: 'This bundle is not available at the current agent price.' }, 400);
    }
    // Standard Data uses the shared admin-controlled catalog price for every
    // agent. Store-specific pricing remains isolated to storefront orders.
    const saleAmount = listPrice;

    let providerCost: number;
    let dataPackage;
    try {
      dataPackage = await resolveDataPackage(networkType, volumeInMB);
    } catch (error) {
      return json({ error: errorMessage(error, 'No active provider package is available for this bundle. Please ask an admin to sync the data catalog.') }, 502);
    }
    if (!dataPackage) return json({ error: 'No active provider package is available for this bundle. Please ask an admin to sync the data catalog.' }, 502);
    providerCost = dataPackage.costGhs;
    if (!Number.isFinite(providerCost) || providerCost <= 0) {
      return json({ error: 'No active provider package is available for this bundle. Please ask an admin to sync the data catalog.' }, 502);
    }

    const reference = `DATA-${crypto.randomUUID()}`;
    const { data: reservedOrder, error: reserveError } = await admin.rpc('reserve_agent_data_order', {
      p_agent_id: user.id,
      p_reference: reference,
      p_network_type: networkType,
      p_phone: phone,
      p_volume_mb: volumeInMB,
      p_amount: saleAmount,
    });
    if (reserveError) {
      if (reserveError.message.toLowerCase().includes('insufficient')) return json({ error: 'Insufficient wallet balance.' }, 400);
      throw reserveError;
    }
    orderId = reservedOrder;

    const dispatch = await buyDataPackage(dataPackage, networkType, phone, { requestId: reference });
    const success = dispatch.success;
    providerAccepted = success;

    if (!success) {
      // Provider rejected it outright: settle as failed, which refunds.
      const { error: completeError } = await admin.rpc('complete_agent_data_order', {
        p_order_id: orderId,
        p_success: false,
        p_provider_response: dispatch.payload,
      });
      if (completeError) throw completeError;
      const { data: balanceRefunded } = await admin.from('wallets').select('balance').eq('id', user.id).maybeSingle();
      return json({ error: dispatch.failureReason || 'The bundle provider did not accept the order.', orderReference: reference, refunded: true, walletBalance: Number(balanceRefunded?.balance ?? 0) }, 502);
    }

    // Provider accepted the order. Record dispatch details.
    const dispatchPayload = {
      ...dispatch.payload,
      ...(dispatch.providerReference ? { providerReference: dispatch.providerReference } : {}),
    };
    const { error: dispatchError } = await admin.rpc('record_agent_data_dispatch', {
      p_order_id: orderId,
      p_provider: dispatch.provider,
      p_provider_order_id: dispatch.orderId ?? null,
      p_provider_response: dispatchPayload,
    });
    if (dispatchError) throw dispatchError;
    await admin.from('agent_data_orders').update({
      provider_status: 'PROCESSING',
      provider_state: 'processing',
      // The purchase response only confirms provider acceptance. This is not
      // a live status check, so leave the checked-at field empty until the
      // provider's order-status endpoint is queried.
      last_status_checked_at: null,
    }).eq('id', orderId);

    // A successful purchase response only means the provider accepted the
    // request. It is not proof that the bundle reached the recipient. The
    // status sync function must query the provider's order-status endpoint and
    // settle this row only after a live terminal status is returned.
    const finalStatus = 'processing';

    // The 5-character code is what the agent reads out to the customer.
    const { data: dispatched } = await admin
      .from('agent_data_orders')
      .select('short_code')
      .eq('id', orderId)
      .maybeSingle();

    const { data: wallet } = await admin.from('wallets').select('balance').eq('id', user.id).maybeSingle();
    return json({
      success: true,
      orderReference: reference,
      shortCode: dispatched?.short_code ?? null,
      providerReference: dispatch.orderId ?? null,
      status: finalStatus,
      providerStatus: 'PROCESSING',
      pending: true,
      amount: saleAmount,
      walletBalance: Number(wallet?.balance ?? 0),
    });
  } catch (error) {
    if (orderId && !providerAccepted) {
      try {
        await adminClient().rpc('complete_agent_data_order', {
          p_order_id: orderId,
          p_success: false,
          p_provider_response: { error: errorMessage(error, 'Unexpected error') },
        });
      } catch (refundError) {
        console.error('Failed to refund reserved order:', refundError);
      }
    }
    console.error(error);
    const msg = errorMessage(error, 'Unable to complete data purchase.');
    // An absent, expired or malformed session all have to surface as 401, or
    // the client shows a generic failure instead of sending the agent to log in.
    const status = /authentication is required|session is invalid|sign in/i.test(msg)
      ? 401
      : /agent account required|verified/i.test(msg)
        ? 403
        : 500;
    return json({ error: msg }, status);
  }
});
