import { corsPreflight, json, requireAdmin } from '../_shared/supabase.ts';
import type { adminClient } from '../_shared/supabase.ts';
import { dispatchAirtimeTopup } from '../_shared/airtimeProvider.ts';
import { callUtilityProvider } from '../_shared/utilityProvider.ts';
import { hubtelRequest } from '../_shared/hubtelClient.ts';
import {
  activeDataProvider,
  fetchDataOrderStatus,
  providerForBundle,
  recoverGrandTechOrderIdFromProvider,
  recoverGrandTechOrderIdFromStored,
  resolveDataPackage,
} from '../_shared/dataProvider.ts';
import { requestProviderCancellation } from '../_shared/providerCancellation.ts';
import { recordProviderRefund, refundWallet } from '../_shared/wallet.ts';
import { requireSystemServiceAvailable, SYSTEM_SERVICE_LABELS, type SystemServiceKey } from '../_shared/systemControls.ts';

// Commission Services path segment: the DISBURSEMENT (prepaid deposit) account.
// Distinct from the merchant/collection account used to receive money.
const DISBURSEMENT_ACCOUNT = Deno.env.get('HUBTEL_DISBURSEMENT_ACCOUNT')?.trim() || '';
const ECG_SERVICE_ID = 'e6d6bac062b5499cb1ece1ac3d742a84';

type LiveOrderStatus = {
  state: 'successful' | 'failed' | 'cancelled' | 'processing';
  status: string;
  providerOrderId?: string;
  payload?: Record<string, unknown>;
};

type Admin = ReturnType<typeof adminClient>;

function normalizeCheckerExamType(value: unknown): 'BECE' | 'WASSCE' | null {
  const normalized = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (normalized === 'BECE') return 'BECE';
  if (normalized === 'WASSCE' || normalized === 'NOV/DEC' || normalized === 'NOVDEC' || normalized === 'NOV-DEC') return 'WASSCE';
  return null;
}

async function fetchLiveOrderStatus(
  provider: string,
  providerOrderId: string,
  reference: string,
): Promise<LiveOrderStatus | null> {
  const normalized = provider.trim().toLowerCase();
  if (normalized !== 'swift' && normalized !== 'grandtech') return null;
  return await fetchDataOrderStatus(normalized as 'swift' | 'grandtech', providerOrderId, reference);
}

type CancellationGate = {
  provider?: string;
  providerReference?: string;
  providerResponse?: unknown;
};

function isTerminalSuccess(status: unknown): boolean {
  return ['successful', 'completed', 'delivered', 'approved'].includes(String(status || '').trim().toLowerCase());
}

function isTerminalFailure(status: unknown): boolean {
  return ['failed', 'cancelled', 'canceled'].includes(String(status || '').trim().toLowerCase());
}

const UNKNOWN_PROVIDER_STATUS = new Set(['', 'unknown', 'n/a', 'na', 'null', 'undefined', 'not available', 'not_available']);

function statusLabelFromState(value: unknown): string {
  const state = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (['successful', 'success', 'completed', 'delivered', 'approved'].includes(state)) return 'DELIVERED';
  if (['failed', 'failure', 'rejected', 'error'].includes(state)) return 'FAILED';
  if (['cancelled', 'canceled'].includes(state)) return 'CANCELLED';
  if (state === 'pending_payment') return 'AWAITING PAYMENT';
  if (['pending', 'processing', 'queued', 'submitted', 'accepted', 'initiated'].includes(state)) return 'PROCESSING';
  return '';
}

function resolvedProviderStatus(
  providerStatus: unknown,
  providerState: unknown,
  providerResponse: unknown,
  internalStatus: unknown,
): string {
  const response = providerResponse && typeof providerResponse === 'object'
    ? providerResponse as Record<string, unknown>
    : {};
  const hasLiveAnswer = [
    response.lastProviderStatus,
    response.lastProviderState,
    response.lastStatusCheckedAt,
    response.syncedAt,
    response.livePayload,
  ].some((value) => value !== null && value !== undefined && String(value).trim() !== '');
  const candidates = [
    response.lastProviderStatus,
    response.lastProviderState,
    providerStatus,
    providerState,
    response.providerStatus,
    response.status,
  ];
  for (const candidate of candidates) {
    const text = String(candidate ?? '').trim();
    const normalized = text.toLowerCase().replace(/[-\s]+/g, '_');
    if (!UNKNOWN_PROVIDER_STATUS.has(normalized)
      && (hasLiveAnswer || !['pending', 'processing', 'queued', 'submitted', 'accepted', 'initiated'].includes(normalized))) {
      return text;
    }
  }
  return hasLiveAnswer ? (statusLabelFromState(providerState) || 'PROVIDER STATUS UNAVAILABLE') : 'PROVIDER STATUS UNAVAILABLE';
}

function actualPaymentAmount(order: Record<string, unknown>): number {
  const gross = Number(order.payment_gross_amount);
  if (Number.isFinite(gross) && gross > 0) return gross;
  const paystackGross = Number(order.paystack_gross_amount);
  if (Number.isFinite(paystackGross) && paystackGross > 0) return paystackGross;
  const sale = Number(order.sale_amount);
  const fee = Number(order.payment_fee_amount ?? order.payment_fee ?? 0);
  if (Number.isFinite(sale) && sale > 0) return sale + (Number.isFinite(fee) ? fee : 0);
  return Number(order.amount || 0);
}

async function requireProviderCancellation(
  admin: Admin,
  provider: string,
  providerReference: string,
  currentStatus: string,
  reason: string,
): Promise<CancellationGate> {
  if (isTerminalSuccess(currentStatus)) {
    throw new Error('This order has already been delivered and cannot be cancelled.');
  }
  if (isTerminalFailure(currentStatus)) {
    return { provider, providerReference, providerResponse: { status: currentStatus, alreadyFailed: true } };
  }

  const live = await fetchLiveOrderStatus(provider, providerReference, providerReference);
  if (live) {
    if (live.state === 'successful') {
      throw new Error(`The provider reports this order as ${live.status}; it cannot be cancelled.`);
    }
    if (live.state === 'failed' || live.state === 'cancelled') {
      return { provider, providerReference, providerResponse: live.payload || { status: live.status } };
    }
  }

  const cancellation = await requestProviderCancellation(provider, providerReference, reason);
  if (!cancellation.confirmed) {
    throw new Error(cancellation.error || `The ${provider} provider did not confirm cancellation. No refund was issued.`);
  }
  return {
    provider,
    providerReference,
    providerResponse: { cancellationStatus: cancellation.status, cancellationResponse: cancellation.payload },
  };
}

async function gateAdminOrderCancellation(
  admin: Admin,
  orderType: string,
  orderId: string,
  reason: string,
): Promise<CancellationGate> {
  const type = orderType.toLowerCase();
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (type === 'data' || type === 'agent_data_orders') {
    const select = 'id, provider_name, provider_order_id, provider_reference, network_type, volume_mb, status, provider_response';
    let query = admin.from('agent_data_orders').select(select);
    const candidates = uuidPattern.test(orderId)
      ? [query.eq('id', orderId), admin.from('agent_data_orders').select(select).eq('provider_reference', orderId), admin.from('agent_data_orders').select(select).eq('short_code', orderId)]
      : [query.eq('provider_reference', orderId), admin.from('agent_data_orders').select(select).eq('short_code', orderId)];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) {
        const stored = data.provider_response && typeof data.provider_response === 'object'
          ? data.provider_response as Record<string, unknown> : {};
        const provider = String(data.provider_name || activeDataProvider(String(data.network_type || ''), Number(data.volume_mb)));
        const reference = String(data.provider_order_id || stored.providerOrderId || stored.providerReference || data.provider_reference || '');
        return requireProviderCancellation(admin, provider, reference, String(data.status || ''), reason);
      }
    }
    throw new Error(`Data order not found: ${orderId}`);
  }

  if (type === 'public_data' || type === 'public_data_orders') {
    const select = 'id, provider_name, provider_reference, network_type, volume_mb, status, provider_response';
    const candidates = [
      ...(uuidPattern.test(orderId) ? [admin.from('public_data_orders').select(select).eq('id', orderId)] : []),
      admin.from('public_data_orders').select(select).eq('payment_reference', orderId),
      admin.from('public_data_orders').select(select).eq('short_code', orderId),
    ];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) {
        const stored = data.provider_response && typeof data.provider_response === 'object'
          ? data.provider_response as Record<string, unknown> : {};
        const provider = String(data.provider_name || stored.provider || activeDataProvider(String(data.network_type || ''), Number(data.volume_mb)));
        const reference = String(data.provider_reference || stored.providerOrderId || stored.orderId || '');
        return requireProviderCancellation(admin, provider, reference, String(data.status || ''), reason);
      }
    }
    throw new Error(`Public data order not found: ${orderId}`);
  }

  if (type === 'store_order' || type === 'store_orders') {
    const candidates = [
      ...(uuidPattern.test(orderId) ? [admin.from('store_orders').select('id, provider, provider_reference, fulfilment_status').eq('id', orderId)] : []),
      admin.from('store_orders').select('id, provider, provider_reference, fulfilment_status').eq('reference', orderId),
      admin.from('store_orders').select('id, provider, provider_reference, fulfilment_status').eq('short_code', orderId),
    ];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) return requireProviderCancellation(admin, String(data.provider || ''), String(data.provider_reference || ''), String(data.fulfilment_status || ''), reason);
    }
    throw new Error(`Store order not found: ${orderId}`);
  }

  if (type === 'airtime' || type === 'airtime_orders') {
    const candidates = [
      ...(uuidPattern.test(orderId) ? [admin.from('airtime_orders').select('id, provider_reference, airtime_status').eq('id', orderId)] : []),
      admin.from('airtime_orders').select('id, provider_reference, airtime_status').eq('payment_reference', orderId),
      admin.from('airtime_orders').select('id, provider_reference, airtime_status').eq('short_code', orderId),
    ];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) return requireProviderCancellation(admin, 'hubtel', String(data.provider_reference || orderId), String(data.airtime_status || ''), reason);
    }
    throw new Error(`Airtime order not found: ${orderId}`);
  }

  if (type === 'utility' || type === 'utility_orders') {
    const candidates = [
      ...(uuidPattern.test(orderId) ? [admin.from('utility_orders').select('id, provider_reference, status').eq('id', orderId)] : []),
      admin.from('utility_orders').select('id, provider_reference, status').eq('payment_reference', orderId),
      admin.from('utility_orders').select('id, provider_reference, status').eq('short_code', orderId),
    ];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) return requireProviderCancellation(admin, 'hubtel', String(data.provider_reference || orderId), String(data.status || ''), reason);
    }
    throw new Error(`Utility order not found: ${orderId}`);
  }

  if (type === 'afa' || type === 'afa_registrations') {
    const candidates = [
      ...(uuidPattern.test(orderId) ? [admin.from('afa_registrations').select('id, provider_reference, reference, status').eq('id', orderId)] : []),
      admin.from('afa_registrations').select('id, provider_reference, reference, status').eq('reference', orderId),
    ];
    for (const candidate of candidates) {
      const { data, error } = await candidate.maybeSingle();
      if (error) throw error;
      if (data) return requireProviderCancellation(admin, 'grandtech', String(data.provider_reference || data.reference || orderId), String(data.status || ''), reason);
    }
    throw new Error(`AFA registration not found: ${orderId}`);
  }

  // Results checkers have no external fulfilment cancellation. Their database
  // function refuses cancellation after a PIN is issued.
  if (type === 'results' || type === 'results_orders') return {};
  throw new Error(`Unsupported order type: ${orderType}`);
}

async function recordProviderStatus(
  admin: Admin,
  event: {
    orderType: string;
    orderId: string;
    agentId?: string | null;
    provider: string;
    providerStatus: string;
    internalStatus: string;
    payload?: Record<string, unknown>;
  },
) {
  const { error } = await admin.rpc('record_provider_order_status', {
    p_order_type: event.orderType,
    p_order_id: event.orderId,
    p_agent_id: event.agentId || null,
    p_provider: event.provider,
    p_provider_status: event.providerStatus || 'UNKNOWN',
    p_internal_status: event.internalStatus,
    p_source: 'admin_provider_sync',
    p_payload: event.payload || {},
  });
  if (error) throw error;
}

async function fetchAllRows<T>(
  queryFactory: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await queryFactory(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return rows;
  }
}

type WalletActivity = {
  kind: string;
  reference: string;
  title: string;
  amount: number;
  status: string;
  balanceBefore?: number | null;
  balanceAfter?: number | null;
  details?: string;
  createdAt: string | null;
};

async function loadAdminWalletHistory(admin: Admin, userId: string) {
  const [walletTransactions, transactions, topups, refunds, dataOrders, airtimeOrders, utilityOrders, resultsOrders, afaOrders, storeOrders, legacyOrders, publicDataOrders] = await Promise.all([
    fetchAllRows((from, to) => admin.from('wallet_transactions')
      .select('id, reference, type, description, amount, balance_after, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('transactions')
      .select('id, reference, type, description, amount, balance_before, balance_after, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('wallet_topups')
      .select('id, amount, payment_reference, status, provider, created_at, paid_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('agent_wallet_refunds')
      .select('id, amount, reference, reason, admin_id, source, order_type, order_id, internal_reference, provider, provider_order_id, provider_reference, metadata, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('agent_data_orders')
      .select('id, short_code, provider_reference, network_type, phone, volume_mb, amount, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('airtime_orders')
      .select('id, short_code, payment_reference, network, recipient_phone, amount, airtime_status, payment_status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('utility_orders')
      .select('id, short_code, payment_reference, bill_type, account_number, amount, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('results_orders')
      .select('id, short_code, payment_reference, exam_type, quantity, amount, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('afa_registrations')
      .select('id, reference, full_name, phone, amount, status, created_at')
      .eq('created_by', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('store_orders')
      .select('id, short_code, reference, product_label, network, recipient, platform_price, payment_status, fulfilment_status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('orders')
      .select('id, short_code, reference, network, bundle_size, recipient_phone, amount, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
    fetchAllRows((from, to) => admin.from('public_data_orders')
      .select('id, short_code, payment_reference, network_type, customer_phone, volume_mb, sale_amount, status, created_at')
      .eq('agent_id', userId).order('created_at', { ascending: false }).range(from, to)),
  ]);

  const activities: WalletActivity[] = [];
  const add = (activity: WalletActivity) => activities.push(activity);
  const num = (value: unknown) => Number(value || 0);
  const textValue = (value: unknown, fallback = '') => String(value ?? fallback);

  for (const row of walletTransactions as Record<string, unknown>[]) {
    add({ kind: 'wallet', reference: textValue(row.reference), title: textValue(row.description, 'Wallet movement'), amount: num(row.amount), status: textValue(row.status, 'settled'), balanceAfter: num(row.balance_after), createdAt: textValue(row.created_at) });
  }
  for (const row of transactions as Record<string, unknown>[]) {
    add({ kind: 'accounting', reference: textValue(row.reference), title: textValue(row.type, 'Transaction'), amount: num(row.amount), status: textValue(row.status, 'completed'), balanceBefore: num(row.balance_before), balanceAfter: num(row.balance_after), details: textValue(row.description), createdAt: textValue(row.created_at) });
  }
  for (const row of topups as Record<string, unknown>[]) {
    add({ kind: 'topup', reference: textValue(row.payment_reference), title: `Wallet top-up via ${textValue(row.provider, 'gateway')}`, amount: num(row.amount), status: textValue(row.status), details: row.paid_at ? `Settled ${row.paid_at}` : 'Awaiting settlement', createdAt: textValue(row.created_at) });
  }
  for (const row of refunds as Record<string, unknown>[]) {
    add({ kind: 'refund', reference: textValue(row.reference), title: 'Admin wallet refund', amount: num(row.amount), status: 'refunded', details: textValue(row.reason), createdAt: textValue(row.created_at) });
  }
  for (const row of dataOrders as Record<string, unknown>[]) {
    add({ kind: 'data', reference: textValue(row.short_code || row.provider_reference || row.id), title: `${textValue(row.network_type, 'Data')} ${num(row.volume_mb)}MB`, amount: num(row.amount), status: textValue(row.status), details: `Recipient ${textValue(row.phone, '—')}`, createdAt: textValue(row.created_at) });
  }
  for (const row of airtimeOrders as Record<string, unknown>[]) {
    add({ kind: 'airtime', reference: textValue(row.short_code || row.payment_reference || row.id), title: `${textValue(row.network, 'Airtime')} airtime`, amount: num(row.amount), status: textValue(row.airtime_status || row.payment_status), details: `Recipient ${textValue(row.recipient_phone, '—')}`, createdAt: textValue(row.created_at) });
  }
  for (const row of utilityOrders as Record<string, unknown>[]) {
    add({ kind: 'utility', reference: textValue(row.short_code || row.payment_reference || row.id), title: `Utility: ${textValue(row.bill_type, 'bill')}`, amount: num(row.amount), status: textValue(row.status), details: `Account ${textValue(row.account_number, '—')}`, createdAt: textValue(row.created_at) });
  }
  for (const row of resultsOrders as Record<string, unknown>[]) {
    add({ kind: 'results', reference: textValue(row.short_code || row.payment_reference || row.id), title: `${textValue(row.exam_type, 'Results')} checker`, amount: num(row.amount), status: textValue(row.status), details: `Quantity ${textValue(row.quantity, '1')}`, createdAt: textValue(row.created_at) });
  }
  for (const row of afaOrders as Record<string, unknown>[]) {
    add({ kind: 'afa', reference: textValue(row.reference || row.id), title: 'AFA registration', amount: num(row.amount), status: textValue(row.status), details: `${textValue(row.full_name)} • ${textValue(row.phone)}`, createdAt: textValue(row.created_at) });
  }
  for (const row of storeOrders as Record<string, unknown>[]) {
    add({ kind: 'store', reference: textValue(row.short_code || row.reference || row.id), title: textValue(row.product_label, 'Store order'), amount: num(row.platform_price), status: textValue(row.fulfilment_status || row.payment_status), details: `${textValue(row.network)} • ${textValue(row.recipient)}`, createdAt: textValue(row.created_at) });
  }
  for (const row of legacyOrders as Record<string, unknown>[]) {
    add({ kind: 'data', reference: textValue(row.short_code || row.reference || row.id), title: `${textValue(row.network, 'Data')} ${textValue(row.bundle_size)}`, amount: num(row.amount), status: textValue(row.status), details: `Recipient ${textValue(row.recipient_phone, '—')}`, createdAt: textValue(row.created_at) });
  }
  for (const row of publicDataOrders as Record<string, unknown>[]) {
    add({ kind: 'data', reference: textValue(row.short_code || row.payment_reference || row.id), title: `${textValue(row.network_type, 'Data')} ${num(row.volume_mb)}MB`, amount: num(row.sale_amount), status: textValue(row.status), details: `Recipient ${textValue(row.customer_phone, '—')}`, createdAt: textValue(row.created_at) });
  }

  activities.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return { activities, walletTransactions, transactions, topups, refunds };
}

// Helper to query Hubtel live balance for disbursement account 2027124
async function fetchHubtelDisbursementBalance(): Promise<{ balance: number; currency: string; status: string }> {
  try {
    const clientId = Deno.env.get('HUBTEL_CLIENT_ID')?.trim();
    const clientSecret = Deno.env.get('HUBTEL_CLIENT_SECRET')?.trim();
    if (!clientId || !clientSecret) {
      return { balance: 0, currency: 'GHS', status: 'unconfigured' };
    }

    const endpoint = `https://cs.hubtel.com/commissionservices/${encodeURIComponent(DISBURSEMENT_ACCOUNT)}/balance`;
    const res = await hubtelRequest(endpoint, {
      method: 'GET',
    });

    if (res.ok && res.payload && typeof res.payload === 'object') {
      const data = res.payload as Record<string, unknown>;
      const rawBal = data.Balance ?? data.balance ?? (data.Data as Record<string, unknown>)?.Balance ?? 0;
      return {
        balance: Number(rawBal) || 0,
        currency: 'GHS',
        status: 'live',
      };
    }

    return { balance: 0, currency: 'GHS', status: 'unavailable' };
  } catch (_e) {
    return { balance: 0, currency: 'GHS', status: 'error' };
  }
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return corsPreflight();

  try {
    const { admin, user: caller } = await requireAdmin(request);
    const url = new URL(request.url);

    let body: Record<string, unknown> = {};
    if (request.method === 'POST') {
      body = await request.json().catch(() => ({})) as Record<string, unknown>;
    }

    const action = String(body.action || url.searchParams.get('action') || '').trim();
    const section = String(body.section || url.searchParams.get('section') || (action ? '' : 'overview')).trim();

    // -------------------------------------------------------------------------
    // SECTION DATA QUERIES (Handled for both GET and POST with section)
    // -------------------------------------------------------------------------
    if (section && !action) {
      // 1. OVERVIEW & ANALYTICS DASHBOARD
      if (section === 'overview') {
        const [rpcMetrics, balanceData, activityRes] = await Promise.all([
          admin.rpc('get_admin_dashboard_metrics'),
          fetchHubtelDisbursementBalance(),
          admin
            .from('activity_log')
            .select('id, summary, metadata, created_at, actor_user_id')
            .order('created_at', { ascending: false })
            .limit(12),
        ]);

        const metrics = rpcMetrics.data || {
          total_revenue: 0,
          agent_store_sales: 0,
          disbursement_account_id: DISBURSEMENT_ACCOUNT,
          pending_transactions: 0,
          successful_transactions: 0,
          breakdown: {
            data_bundles: 0,
            airtime: 0,
            utility_bills: 0,
            agent_store: 0,
          },
        };

        return json({
          success: true,
          metrics,
          disbursement: {
            account: DISBURSEMENT_ACCOUNT,
            balance: balanceData.balance,
            status: balanceData.status,
            currency: balanceData.currency,
          },
          recentActivity: activityRes.data || [],
        });
      }

      // 1b. GUEST / NON-AGENT DATA PRICE CONTROLS
      if (section === 'non-agent-prices') {
        const [catalogRes, controlsRes] = await Promise.all([
          admin.from('bundle_catalog')
            .select('bundle_id, network, title, volume_mb, price, active')
            .order('network').order('volume_mb'),
          admin.from('non_agent_data_prices')
            .select('bundle_id, price_override, active, updated_at, updated_by'),
        ]);
        if (catalogRes.error) throw catalogRes.error;
        if (controlsRes.error) throw controlsRes.error;
        const controls = new Map((controlsRes.data || []).map((row) => [String(row.bundle_id), row]));
        const bundles = (catalogRes.data || []).map((row) => {
          const control = controls.get(String(row.bundle_id));
          return {
            bundleId: row.bundle_id,
            network: row.network,
            title: row.title,
            volumeMb: Number(row.volume_mb),
            agentPrice: Number(row.price),
            priceOverride: control?.price_override == null ? null : Number(control.price_override),
            active: row.active === true && control?.active !== false,
            updatedAt: control?.updated_at || null,
          };
        });
        return json({ success: true, bundles });
      }

      // 1c. SYSTEM CONTROL: service availability and provider routing
      if (section === 'system-control') {
        const [servicesRes, bundlesRes, routesRes, paymentRoutesRes] = await Promise.all([
          admin.from('system_service_controls')
            .select('service_key, label, available, unavailable_reason, updated_at')
            .order('service_key'),
          admin.from('bundle_catalog')
            .select('bundle_id, network, title, volume_mb, price, active, inactive_reason, updated_at')
            .order('network').order('volume_mb'),
          admin.from('data_bundle_provider_routes').select('bundle_id, provider, updated_at'),
          admin.from('customer_payment_routes').select('bundle_id, provider, updated_at'),
        ]);
        if (servicesRes.error) throw servicesRes.error;
        if (bundlesRes.error) throw bundlesRes.error;
        if (routesRes.error) throw routesRes.error;
        const paymentRouteTableMissing = Boolean(paymentRoutesRes.error)
          && /customer_payment_routes|schema cache/i.test(String(paymentRoutesRes.error?.message || ''));
        if (paymentRoutesRes.error && !paymentRouteTableMissing) throw paymentRoutesRes.error;
        if (paymentRouteTableMissing) console.warn('customer_payment_routes is not available yet; using the default customer payment split.');

        const bundleById = new Map((bundlesRes.data || []).map((bundle) => [String(bundle.bundle_id), bundle]));
        const routes = new Map((routesRes.data || []).map((row) => {
          const bundle = bundleById.get(String(row.bundle_id));
          return [
            String(row.bundle_id),
            String(row.provider || providerForBundle(String(bundle?.network || ''), Number(bundle?.volume_mb || 0))),
          ] as const;
        }));
        const paymentRoutes = new Map((paymentRouteTableMissing ? [] : paymentRoutesRes.data || []).map((row) => [
          String(row.bundle_id),
          String(row.provider || '').toLowerCase() === 'paystack' ? 'paystack' : 'skaipay',
        ]));
        return json({
          success: true,
          services: (servicesRes.data || []).map((row) => ({
            serviceKey: row.service_key,
            label: row.label || SYSTEM_SERVICE_LABELS[row.service_key as SystemServiceKey] || row.service_key,
            available: row.available !== false,
            unavailableReason: row.unavailable_reason || null,
            updatedAt: row.updated_at || null,
          })),
          bundles: (bundlesRes.data || []).map((row) => ({
            bundleId: row.bundle_id,
            network: row.network,
            title: row.title,
            volumeMb: Number(row.volume_mb),
            price: Number(row.price),
            active: row.active === true,
            inactiveReason: row.inactive_reason || null,
            provider: routes.get(String(row.bundle_id)) || providerForBundle(String(row.network), Number(row.volume_mb)),
            paymentProvider: paymentRoutes.get(String(row.bundle_id)) || (Number(row.price) >= 10 && Number(row.price) <= 50 ? 'paystack' : 'skaipay'),
            updatedAt: row.updated_at || null,
          })),
        });
      }

      // 2. STANDARD DATA BUNDLES
      if (section === 'data-management') {
        const [agentOrders, publicOrders, legacyOrders, storeOrders, catalogRes] = await Promise.all([
          fetchAllRows((from, to) => admin
            .from('agent_data_orders')
            .select('id, provider_reference, short_code, provider_name, provider_order_id, provider_status, provider_state, provider_response, phone, network_type, volume_mb, amount, status, admin_status, admin_status_note, admin_status_updated_at, created_at')
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('public_data_orders')
            .select('id, payment_reference, short_code, provider_name, provider_reference, provider_status, provider_state, provider_response, customer_phone, customer_name, network_type, volume_mb, sale_amount, payment_fee_amount, payment_gross_amount, paystack_fee_amount, paystack_gross_amount, status, admin_status, admin_status_note, admin_status_updated_at, manual_review_required, manual_review_reason, created_at')
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('orders')
            .select('id, reference, short_code, network, bundle_size, recipient_phone, amount, status, admin_status, admin_status_note, admin_status_updated_at, created_at')
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('store_orders')
            .select('id, agent_id, reference, short_code, product_type, product_label, network, recipient, platform_price, sale_amount, payment_fee, payment_fee_amount, payment_gross_amount, agent_earning, commission_credited, fulfilment_status, payment_status, provider, provider_reference, provider_status, provider_state, provider_response, admin_status, admin_status_note, admin_status_updated_at, manual_review_required, manual_review_reason, created_at')
            .eq('product_type', 'data_bundle')
            .order('created_at', { ascending: false })
            .range(from, to)),
          admin
            .from('bundle_catalog')
            .select('bundle_id, network, title, volume_mb, price, provider_cost, active, inactive_reason, updated_at')
            .order('network')
            .order('volume_mb'),
        ]);

        const agentOrderRows = agentOrders.map((o) => ({
          id: o.id,
          kind: 'data',
          reference: o.provider_reference,
          shortCode: o.short_code || '',
          phone: o.phone,
          network: o.network_type,
          amount: Number(o.amount || 0),
          systemStatus: o.status || 'processing',
          manualStatus: o.admin_status || null,
          manualStatusNote: o.admin_status_note || null,
          manualStatusUpdatedAt: o.admin_status_updated_at || null,
          status: o.admin_status || o.status || 'processing',
          provider: o.provider_name || 'Swift',
          providerStatus: resolvedProviderStatus(o.provider_status, o.provider_state, o.provider_response, o.status || 'processing'),
          providerReference: o.provider_order_id || o.provider_reference || '',
          failureReason: '',
          createdAt: o.created_at,
          type: 'Data Bundle (Agent Dashboard)',
          details: `${o.volume_mb}MB`,
        }));

        const publicOrderRows = publicOrders.map((o) => ({
          id: o.id,
          kind: 'public_data',
          reference: o.payment_reference,
          shortCode: o.short_code || '',
          phone: o.customer_phone,
          network: o.network_type,
          amount: actualPaymentAmount(o),
          systemStatus: o.status || 'pending_payment',
          manualStatus: o.admin_status || null,
          manualStatusNote: o.admin_status_note || null,
          manualStatusUpdatedAt: o.admin_status_updated_at || null,
          status: o.admin_status || o.status || 'pending_payment',
          provider: o.provider_name || 'Swift',
          providerStatus: resolvedProviderStatus(o.provider_status, o.provider_state, o.provider_response, o.status || 'pending_payment'),
          providerReference: o.provider_reference || '',
          failureReason: '',
          createdAt: o.created_at,
          type: 'Data Bundle (Agent Dashboard, Public)',
          details: `${o.volume_mb}MB (${o.customer_name || 'Customer'})`,
        }));

        const legacyOrderRows = legacyOrders.map((o) => ({
          id: o.id,
          kind: 'legacy',
          reference: o.reference || o.id,
          shortCode: o.short_code || '',
          phone: o.recipient_phone,
          network: o.network,
          amount: Number(o.amount || 0),
          // Legacy rows have no provider identity. Never present them as
          // delivered; they require a provider-backed reconciliation or review.
          systemStatus: o.status || 'processing',
          manualStatus: o.admin_status || null,
          manualStatusNote: o.admin_status_note || null,
          manualStatusUpdatedAt: o.admin_status_updated_at || null,
          status: o.admin_status || o.status || 'processing',
          provider: 'Swift',
          providerStatus: o.status || 'UNKNOWN',
          failureReason: '',
          createdAt: o.created_at,
          type: 'Data Bundle (Wallet)',
          details: o.bundle_size || 'Data bundle',
        }));

        const storeOrderRows = storeOrders.map((o) => ({
          id: o.id,
          reference: o.reference,
          shortCode: o.short_code || '',
          phone: o.recipient,
          network: o.network,
          amount: actualPaymentAmount(o),
          agentId: o.agent_id || null,
          agentEarning: Number(o.agent_earning || 0),
          commissionCredited: o.commission_credited === true,
          systemStatus: o.fulfilment_status || (o.payment_status === 'paid' ? 'processing' : o.payment_status),
          manualStatus: o.admin_status || null,
          manualStatusNote: o.admin_status_note || null,
          manualStatusUpdatedAt: o.admin_status_updated_at || null,
          status: o.admin_status || o.fulfilment_status || (o.payment_status === 'paid' ? 'processing' : o.payment_status),
          provider: o.provider || 'Swift',
          providerStatus: resolvedProviderStatus(o.provider_status, o.provider_state, o.provider_response, o.fulfilment_status || o.payment_status),
          providerReference: o.provider_reference || '',
          failureReason: '',
          createdAt: o.created_at,
          // Store orders are reconciled by the agent order page and remain
          // visible here as durable wallet fulfilment records.
          kind: 'store_orders',
          type: 'Data Bundle (Agent Wallet)',
          details: o.product_label || 'Data bundle',
        }));

        const orders = [...agentOrderRows, ...publicOrderRows, ...legacyOrderRows, ...storeOrderRows].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );

        return json({
          success: true,
          orders,
          bundleCatalog: catalogRes.data || [],
        });
      }

      // 3. AIRTIME DISPATCH MODULE
      if (section === 'airtime-management') {
        const { data: airtimeOrders, error: airtimeErr } = await admin
          .from('airtime_orders')
          .select('id, payment_reference, recipient_phone, network, amount, fee_amount, gross_amount, payment_method, payment_status, airtime_status, provider_reference, failure_reason, customer_name, customer_email, created_at')
          .order('created_at', { ascending: false })
          .limit(200);

        if (airtimeErr) throw airtimeErr;

        return json({
          success: true,
          commissionAccount: DISBURSEMENT_ACCOUNT,
          serviceIds: {
            mtn: 'fdd76c884e614b1c8f669a3207b09a98',
            telecel: 'f4be83ad74c742e185224fdae1304800',
            at: 'dae2142eb5a14c298eace60240c09e4b',
          },
          orders: airtimeOrders || [],
        });
      }

      // 4. UTILITY BILLS MODULE (ECG Prepaid, ECG Postpaid, Ghana Water, DStv, GOtv, StarTimes)
      if (section === 'utility-management') {
        const { data: utilityOrders, error: utilityErr } = await admin
          .from('utility_orders')
          .select('id, payment_reference, bill_type, bill_category, account_number, meter_type, package_name, customer_name, customer_phone, amount, fee_amount, gross_amount, status, token_code, provider_reference, created_at')
          .order('created_at', { ascending: false })
          .limit(200);

        if (utilityErr) throw utilityErr;

        return json({
          success: true,
          serviceId: ECG_SERVICE_ID,
          merchantAccount: DISBURSEMENT_ACCOUNT,
          orders: utilityOrders || [],
        });
      }

      // 5. AGENT STORE MANAGEMENT MODULE
      if (section === 'agent-store-management') {
        const [storesRes, ordersRes, ratesRes, pricingRes] = await Promise.all([
          admin
            .from('agent_stores')
            .select('id, agent_id, slug, display_name, is_active, suspended_reason, created_at, agents(full_name, phone, agent_code)')
            .order('created_at', { ascending: false }),
          admin
            .from('store_orders')
            .select('id, store_id, agent_id, reference, short_code, product_type, product_label, sale_amount, agent_earning, platform_revenue, commission_credited, payment_status, fulfilment_status, customer_name, customer_phone, created_at')
            .order('created_at', { ascending: false })
            .limit(100),
          admin
            .from('service_commission_rates')
            .select('*'),
          admin
            .from('agent_pricing')
            .select('*')
            .limit(100),
        ]);

        return json({
          success: true,
          stores: storesRes.data || [],
          orders: ordersRes.data || [],
          commissionRates: ratesRes.data || [],
          pricing: pricingRes.data || [],
        });
      }

      // 6. USER & AGENT WALLETS MODULE
      if (section === 'wallets') {
        const query = (String(body.q || url.searchParams.get('q') || '')).trim().toLowerCase();
        const { data: lifetimeTotals, error: lifetimeTotalsError } = await admin.rpc('get_admin_wallet_lifetime_totals');
        if (lifetimeTotalsError) throw lifetimeTotalsError;

        const [walletsRes, agentsRes, profilesRes] = await Promise.all([
          admin.from('wallets').select('id, balance, sales, deposits, commission_balance, total_commission_earned, updated_at'),
          admin.from('agents').select('id, full_name, phone, agent_code, role, created_at'),
          admin.from('profiles').select('id, full_name, phone, agent_code'),
        ]);

        const agentMap = new Map();
        for (const a of agentsRes.data || []) agentMap.set(a.id, a);

        const profileMap = new Map();
        for (const p of profilesRes.data || []) profileMap.set(p.id, p);

        let list = (walletsRes.data || []).map((w) => {
          const a = agentMap.get(w.id);
          const p = profileMap.get(w.id);
          return {
            id: w.id,
            fullName: a?.full_name || p?.full_name || 'Agent/User',
            phone: a?.phone || p?.phone || '',
            agentCode: a?.agent_code || p?.agent_code || '',
            role: a?.role || 'agent',
            balance: Number(w.balance || 0),
            sales: Number(w.sales || 0),
            deposits: Number(w.deposits || 0),
            commissionBalance: Number(w.commission_balance || 0),
            totalCommissionEarned: Number(w.total_commission_earned || 0),
            updatedAt: w.updated_at,
          };
        });

        if (query) {
          list = list.filter(
            (u) =>
              String(u.fullName || '').toLowerCase().includes(query) ||
              String(u.phone || '').toLowerCase().includes(query) ||
              String(u.agentCode || '').toLowerCase().includes(query) ||
              String(u.id || '').toLowerCase().includes(query)
          );
        }

        return json({ success: true, wallets: list, totals: lifetimeTotals || {} });
      }

      // 7. WALLET HISTORY FOR SPECIFIC USER
      if (section === 'wallet-history') {
        const userId = String(body.userId || url.searchParams.get('userId') || '');
        if (!userId) return json({ error: 'userId is required' }, 400);

        const [topups, cashouts, transactions, refunds] = await Promise.all([
          fetchAllRows((from, to) => admin
            .from('wallet_topups')
            .select('id, amount, payment_reference, status, provider, created_at, paid_at')
            .eq('agent_id', userId)
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('cashout_deposit_requests')
            .select('id, amount, status, admin_notes, created_at, processed_at')
            .eq('agent_id', userId)
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('transactions')
            .select('id, type, amount, balance_before, balance_after, description, status, created_at, metadata')
            .eq('agent_id', userId)
            .order('created_at', { ascending: false })
            .range(from, to)),
          fetchAllRows((from, to) => admin
            .from('agent_wallet_refunds')
        .select('id, amount, reference, reason, admin_id, source, order_type, order_id, internal_reference, provider, provider_order_id, provider_reference, metadata, created_at')
            .eq('agent_id', userId)
            .order('created_at', { ascending: false })
            .range(from, to)),
        ]);

        return json({
          success: true,
          topups,
          cashouts,
          transactions,
          refunds,
        });
      }

      // 8. AGENT NOTIFICATIONS
      if (section === 'notifications') {
        const [agentsRes, noticesRes] = await Promise.all([
          admin
            .from('agents')
            .select('id, full_name, agent_code, phone, role, status, is_active, created_at')
            .order('full_name', { ascending: true }),
          admin
            .from('notifications')
            .select('id, user_id, title, body, kind, read_at, created_at, order_id')
            .eq('order_table', 'admin_broadcast')
            .order('created_at', { ascending: false })
            .limit(2000),
        ]);

        if (agentsRes.error) throw agentsRes.error;
        if (noticesRes.error) throw noticesRes.error;

        const agents = (agentsRes.data || []).filter((agent) => {
          const roleName = String(agent.role || 'agent').toLowerCase();
          const status = String(agent.status || 'active').toLowerCase();
          return !['admin', 'super_admin'].includes(roleName)
            && !['cancelled', 'suspended'].includes(status)
            && agent.is_active !== false;
        });

        const agentMap = new Map((agentsRes.data || []).map((agent) => [String(agent.id), agent]));
        const campaigns = new Map<string, Record<string, unknown>>();
        for (const notice of noticesRes.data || []) {
          const campaignId = String(notice.order_id || notice.id);
          const existing = campaigns.get(campaignId);
          const recipient = agentMap.get(String(notice.user_id));
          if (existing) {
            existing.recipientCount = Number(existing.recipientCount || 0) + 1;
            if (!notice.read_at) existing.unreadCount = Number(existing.unreadCount || 0) + 1;
            continue;
          }
          campaigns.set(campaignId, {
            id: campaignId,
            title: notice.title,
            body: notice.body,
            kind: notice.kind,
            createdAt: notice.created_at,
            recipientCount: 1,
            unreadCount: notice.read_at ? 0 : 1,
            sampleRecipient: recipient?.full_name || recipient?.agent_code || 'Agent',
          });
        }

        return json({
          success: true,
          agents: agents.map((agent) => ({
            id: agent.id,
            fullName: agent.full_name || 'Agent',
            agentCode: agent.agent_code || '',
            phone: agent.phone || '',
          })),
          campaigns: Array.from(campaigns.values()),
        });
      }
    }

    // -------------------------------------------------------------------------
    // ACTION HANDLERS (POST)
    // -------------------------------------------------------------------------

    // ACTION: TOGGLE DATA BUNDLE STOCK / AVAILABILITY
    if (action === 'toggle-data-stock') {
      const bundleId = String(body.bundleId || '').trim();
      const isAvailable = Boolean(body.isAvailable);
      const catalogType = String(body.catalogType || 'bundles').trim();

      if (!bundleId) return json({ error: 'bundleId is required.' }, 400);

      if (catalogType !== 'bundle_catalog') return json({ error: 'Only Standard Data bundles can be managed here.' }, 400);
      if (isAvailable) {
        const { data: bundle, error: bundleError } = await admin
          .from('bundle_catalog')
          .select('bundle_id, network, volume_mb')
          .eq('bundle_id', bundleId)
          .maybeSingle();
        if (bundleError) throw bundleError;
        if (!bundle) return json({ error: 'The selected data bundle no longer exists.' }, 404);

        try {
          const resolved = await resolveDataPackage(String(bundle.network), Number(bundle.volume_mb));
          if (!resolved) {
            return json({
              error: 'This bundle cannot be marked in stock because the selected provider has no live sellable package for it. Restore the package at the provider, then run Sync Data Catalog.',
              code: 'provider_package_unavailable',
            }, 409);
          }
        } catch (providerError) {
          console.error('Could not verify provider package before enabling bundle:', providerError);
          return json({
            error: 'This bundle cannot be marked in stock because its provider catalog could not be verified. Run Sync Data Catalog after the provider is available.',
            code: 'provider_catalog_unverified',
          }, 503);
        }
      }
      const { error } = await admin
        .from('bundle_catalog')
        .update({ active: isAvailable, inactive_reason: isAvailable ? null : 'Toggled by admin' })
        .eq('bundle_id', bundleId);
      if (error) throw error;

      return json({ success: true, bundleId, isAvailable });
    }

    // ACTION: SET SERVICE AVAILABILITY FROM SYSTEM CONTROL
    if (action === 'update-system-service-control') {
      const serviceKey = String(body.serviceKey || '').trim() as SystemServiceKey;
      const available = body.available !== false;
      const reason = String(body.reason || '').trim().slice(0, 240) || null;
      if (!Object.hasOwn(SYSTEM_SERVICE_LABELS, serviceKey)) {
        return json({ error: 'Unsupported system service.' }, 400);
      }
      const { data, error } = await admin.from('system_service_controls').upsert({
        service_key: serviceKey,
        label: SYSTEM_SERVICE_LABELS[serviceKey],
        available,
        unavailable_reason: available ? null : (reason || `${SYSTEM_SERVICE_LABELS[serviceKey]} is currently out of stock.`),
        updated_by: caller.id,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'service_key' })
        .select('service_key, label, available, unavailable_reason, updated_at')
        .single();
      if (error) throw error;
      return json({ success: true, service: data });
    }

    // ACTION: SELECT THE PROVIDER API FOR ONE STANDARD DATA BUNDLE
    if (action === 'update-data-provider-route') {
      const bundleId = String(body.bundleId || '').trim();
      const provider = String(body.provider || '').trim().toLowerCase();
      if (!bundleId || !['swift', 'grandtech'].includes(provider)) {
        return json({ error: 'Choose a valid bundle and provider API (Swift or GrandTech).' }, 400);
      }
      const { data: bundle, error: bundleError } = await admin.from('bundle_catalog')
        .select('bundle_id').eq('bundle_id', bundleId).maybeSingle();
      if (bundleError) throw bundleError;
      if (!bundle) return json({ error: 'The selected data bundle no longer exists.' }, 404);
      const { data, error } = await admin.from('data_bundle_provider_routes').upsert({
        bundle_id: bundleId,
        provider,
        updated_by: caller.id,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'bundle_id' })
        .select('bundle_id, provider, updated_at')
        .single();
      if (error) throw error;
      return json({ success: true, route: data });
    }

    // ACTION: SELECT CUSTOMER PAYMENT GATEWAY FOR ONE STANDARD DATA BUNDLE
    if (action === 'update-customer-payment-route') {
      const bundleId = String(body.bundleId || '').trim();
      const provider = String(body.provider || '').trim().toLowerCase();
      if (!bundleId || !['skaipay', 'paystack'].includes(provider)) {
        return json({ error: 'Choose a valid bundle and payment API (Skaipay or Paystack).' }, 400);
      }
      const { data: bundle, error: bundleError } = await admin.from('bundle_catalog')
        .select('bundle_id').eq('bundle_id', bundleId).maybeSingle();
      if (bundleError) throw bundleError;
      if (!bundle) return json({ error: 'The selected data bundle no longer exists.' }, 404);
      const { data, error } = await admin.from('customer_payment_routes').upsert({
        bundle_id: bundleId,
        provider,
        updated_by: caller.id,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'bundle_id' })
        .select('bundle_id, provider, updated_at')
        .single();
      if (error) throw error;
      return json({ success: true, route: data });
    }

    // ACTION: UPDATE DATA BUNDLE PRICE
    if (action === 'update-bundle-price') {
      const bundleId = String(body.bundleId || '').trim();
      const newPrice = Number(body.newPrice);
      const catalogType = String(body.catalogType || 'bundle_catalog').trim();

      if (!bundleId) return json({ error: 'bundleId is required.' }, 400);
      if (!Number.isFinite(newPrice) || newPrice <= 0) {
        return json({ error: 'A valid positive price is required.' }, 400);
      }

      const formattedPrice = Math.round(newPrice * 100) / 100;

      if (catalogType !== 'bundle_catalog') return json({ error: 'Only Standard Data bundles can be managed here.' }, 400);
      const { data: updatedBundle, error } = await admin
        .from('bundle_catalog')
        .update({ price: formattedPrice, updated_at: new Date().toISOString() })
        .eq('bundle_id', bundleId)
        .select('bundle_id, price, updated_at')
        .maybeSingle();
      if (error) throw error;
      if (!updatedBundle) return json({ error: 'The selected data bundle no longer exists.' }, 404);

      return json({
        success: true,
        bundleId: updatedBundle.bundle_id,
        newPrice: Number(updatedBundle.price),
        updatedAt: updatedBundle.updated_at,
        catalogType,
      });
    }

    // ACTION: UPDATE GUEST / NON-AGENT DATA PRICE
    if (action === 'update-non-agent-price') {
      const bundleId = String(body.bundleId || '').trim();
      const active = body.active !== false;
      const rawOverride = body.priceOverride;
      const priceOverride = rawOverride === null || rawOverride === undefined || String(rawOverride).trim() === ''
        ? null
        : Number(rawOverride);
      if (!bundleId) return json({ error: 'bundleId is required.' }, 400);
      if (priceOverride !== null && (!Number.isFinite(priceOverride) || priceOverride <= 0)) {
        return json({ error: 'The non-agent price must be positive or blank to follow the agent price.' }, 400);
      }
      const { data: bundle, error: bundleError } = await admin.from('bundle_catalog')
        .select('bundle_id').eq('bundle_id', bundleId).maybeSingle();
      if (bundleError) throw bundleError;
      if (!bundle) return json({ error: 'The selected data bundle no longer exists.' }, 404);

      const { data: saved, error } = await admin.from('non_agent_data_prices').upsert({
        bundle_id: bundleId,
        price_override: priceOverride === null ? null : Math.round(priceOverride * 100) / 100,
        active,
        updated_by: caller.id,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'bundle_id' }).select('bundle_id, price_override, active, updated_at').single();
      if (error) throw error;
      return json({ success: true, bundle: saved });
    }

    // ACTION: SEND AN AGENT NOTIFICATION
    if (action === 'send-agent-notification') {
      const recipientId = String(body.recipientId || 'all').trim();
      const title = String(body.title || '').trim().slice(0, 120);
      const message = String(body.message || '').trim().slice(0, 2000);
      const kind = String(body.kind || 'info').trim().toLowerCase();

      if (!title) return json({ error: 'A notification title is required.' }, 400);
      if (!message) return json({ error: 'A notification message is required.' }, 400);
      if (!['info', 'success', 'warning', 'error'].includes(kind)) {
        return json({ error: 'Notification type must be info, success, warning, or error.' }, 400);
      }

      const { data: agentRows, error: agentsError } = await admin
        .from('agents')
        .select('id, role, status, is_active')
        .order('created_at', { ascending: true });
      if (agentsError) throw agentsError;

      const eligibleAgents = (agentRows || []).filter((agent) => {
        const roleName = String(agent.role || 'agent').toLowerCase();
        const status = String(agent.status || 'active').toLowerCase();
        return !['admin', 'super_admin'].includes(roleName)
          && !['cancelled', 'suspended'].includes(status)
          && agent.is_active !== false;
      });
      const recipients = recipientId === 'all'
        ? eligibleAgents
        : eligibleAgents.filter((agent) => String(agent.id) === recipientId);

      if (!recipients.length) return json({ error: 'No eligible agent matched the selected recipient.' }, 404);

      const campaignId = crypto.randomUUID();
      const rows = recipients.map((agent) => ({
        user_id: agent.id,
        title,
        body: message,
        kind,
        order_table: 'admin_broadcast',
        order_id: campaignId,
      }));
      const { error: insertError } = await admin.from('notifications').insert(rows);
      if (insertError) throw insertError;

      return json({ success: true, campaignId, recipientCount: rows.length });
    }

    // ACTION: DISPATCH AIRTIME (MTN, Telecel, AirtelTigo via Hubtel Commission Services)
    if (action === 'dispatch-airtime') {
      await requireSystemServiceAvailable('airtime_top_up', admin);
      const phone = String(body.phone || '').trim();
      const network = String(body.network || '').trim().toLowerCase() as 'mtn' | 'telecel' | 'at';
      const amount = Number(body.amount);

      if (!phone || !['mtn', 'telecel', 'at'].includes(network) || !amount || amount <= 0) {
        return json({ error: 'Valid phone, network (mtn, telecel, at), and positive amount are required.' }, 400);
      }

      const clientRef = `ADM-AIR-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

      // Create pending order row
      const { data: orderRow, error: insertErr } = await admin
        .from('airtime_orders')
        .insert({
          user_id: caller.id,
          agent_id: caller.id,
          payment_reference: clientRef,
          recipient_phone: phone,
          network,
          amount,
          fee_amount: 0,
          gross_amount: amount,
          payment_method: 'wallet',
          payment_status: 'paid',
          airtime_status: 'processing',
          customer_name: 'Admin Manual Dispatch',
        })
        .select('id')
        .single();

      if (insertErr || !orderRow) {
        return json({ error: insertErr?.message || 'Failed to record airtime order.' }, 400);
      }

      // Call Hubtel Commission Services endpoint
      const dispatchResult = await dispatchAirtimeTopup({
        phone,
        network,
        amount,
        reference: clientRef,
      });

      // Update airtime_orders row with result
      await admin
        .from('airtime_orders')
        .update({
          airtime_status: dispatchResult.status,
          provider_reference: dispatchResult.providerReference || null,
          provider_response: dispatchResult.providerResponse || null,
          failure_reason: dispatchResult.failureReason || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', orderRow.id);

      return json({
        success: dispatchResult.success,
        status: dispatchResult.status,
        reference: clientRef,
        providerReference: dispatchResult.providerReference,
        failureReason: dispatchResult.failureReason,
      });
    }

    // ACTION: RETRY AIRTIME ORDER
    if (action === 'retry-airtime-order') {
      const orderId = String(body.orderId || '').trim();
      if (!orderId) return json({ error: 'orderId is required' }, 400);

      const { data: order, error: fetchErr } = await admin
        .from('airtime_orders')
        .select('*')
        .eq('id', orderId)
        .single();

      if (fetchErr || !order) return json({ error: 'Airtime order not found.' }, 404);

      const dispatchResult = await dispatchAirtimeTopup({
        phone: order.recipient_phone,
        network: order.network as 'mtn' | 'telecel' | 'at',
        amount: Number(order.amount),
        reference: order.payment_reference,
      });

      await admin
        .from('airtime_orders')
        .update({
          airtime_status: dispatchResult.status,
          provider_reference: dispatchResult.providerReference || order.provider_reference,
          provider_response: dispatchResult.providerResponse || order.provider_response,
          failure_reason: dispatchResult.failureReason || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', orderId);

      return json({
        success: dispatchResult.success,
        status: dispatchResult.status,
        providerReference: dispatchResult.providerReference,
      });
    }

    // ACTION: VERIFY UTILITY / METER / ACCOUNT (ECG, Water, TV)
    if (action === 'verify-utility-meter' || action === 'verify-utility-account') {
      await requireSystemServiceAvailable('utility_bills', admin);
      let accountNumber = String(body.accountNumber || body.meterNumber || '').trim();
      if (/^\+?233([A-Za-z].*)$/.test(accountNumber)) {
        accountNumber = accountNumber.replace(/^\+?233/, '');
      } else if (/^\+?233(\d{8,16})$/.test(accountNumber)) {
        accountNumber = accountNumber.replace(/^\+?233/, '');
      }
      const rawService = String(body.service || 'ecg_prepaid').trim().toLowerCase();
      const service = rawService.startsWith('ecg') ? 'ecg' : rawService;

      if (!accountNumber) return json({ error: 'Account/meter number is required.' }, 400);

      const phone = String(body.phone || body.customerPhone || '').trim();
      if ((service === 'ecg' || service === 'ecg_postpaid' || service === 'ghana_water') && !/^0\d{9}$/.test(phone)) {
        return json({ success: false, message: 'A valid Ghana phone number linked to the account is required.' }, 400);
      }

      try {
        const verifyResult = await callUtilityProvider('verify', {
          service,
          accountNumber,
          customerPhone: phone,
          reference: `VRF-${Date.now()}`,
        });

        return json({
          success: verifyResult.success,
          verified: verifyResult.verified,
          customerName: verifyResult.customerName || 'Verified Customer',
          message: verifyResult.message,
        });
      } catch (e: unknown) {
        const err = e as Error;
        return json({ success: false, message: err.message || 'Verification failed.' }, 400);
      }
    }

    // ACTION: DISPATCH UTILITY (ECG Prepaid, ECG Postpaid, Ghana Water, DStv, GOtv, StarTimes)
    if (action === 'dispatch-utility') {
      await requireSystemServiceAvailable('utility_bills', admin);
      const rawService = String(body.service || 'ecg_prepaid').trim().toLowerCase();
      let accountNumber = String(body.accountNumber || body.meterNumber || '').trim();
      if (/^\+?233([A-Za-z].*)$/.test(accountNumber)) {
        accountNumber = accountNumber.replace(/^\+?233/, '');
      } else if (/^\+?233(\d{8,16})$/.test(accountNumber)) {
        accountNumber = accountNumber.replace(/^\+?233/, '');
      }
      const amount = Number(body.amount);
      const customerName = String(body.customerName || 'Customer').trim();
      const packageName = String(body.packageName || '').trim();
      const requestedPhone = String(body.phone || '').trim();
      let phone = requestedPhone || '0500000000';

      // Resolve category & bill_type
      let billType = 'ecg';
      let billCategory = 'electricity';
      let meterType: string | null = null;

      if (rawService === 'ecg_prepaid') {
        billType = 'ecg';
        billCategory = 'electricity';
        meterType = String(body.meterType || 'prepaid').trim();
      } else if (rawService === 'ecg_postpaid') {
        billType = 'ecg';
        billCategory = 'electricity';
        meterType = 'postpaid';
      } else if (rawService === 'ghana_water' || rawService === 'water') {
        billType = 'ghana_water';
        billCategory = 'water';
      } else if (['dstv', 'gotv', 'startimes'].includes(rawService)) {
        billType = rawService;
        billCategory = 'tv';
      }

      if ((billType === 'ecg' || billType === 'ghana_water') && !/^0\d{9}$/.test(requestedPhone)) {
        return json({ error: 'A valid Ghana phone number linked to the account is required.' }, 400);
      }
      if (billType === 'ecg' || billType === 'ghana_water') phone = requestedPhone;

      if (!accountNumber || !amount || amount <= 0) {
        return json({ error: 'Valid account/meter number and positive amount are required.' }, 400);
      }

      const clientRef = `ADM-UTL-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

      // Insert pending utility order
      const { data: orderRow, error: insertErr } = await admin
        .from('utility_orders')
        .insert({
          bill_type: billType,
          bill_category: billCategory,
          account_number: accountNumber,
          meter_type: meterType,
          package_name: packageName || null,
          customer_name: customerName,
          customer_phone: phone,
          customer_email: 'admin@skaitech.com',
          amount,
          fee_amount: 0,
          gross_amount: amount,
          payment_reference: clientRef,
          status: 'processing',
          agent_id: caller.id,
        })
        .select('id')
        .single();

      if (insertErr || !orderRow) {
        return json({ error: insertErr?.message || 'Failed to create utility order.' }, 400);
      }

      try {
        // ECG keys meters by phone and Ghana Water needs the session id minted
        // by its meter query, so the account is queried before the top-up.
        const accountCheck = await callUtilityProvider('verify', {
          service: billType,
          accountNumber,
          meterType,
          customerPhone: phone,
        });
        if (!accountCheck.success || !accountCheck.verified) {
          throw new Error(accountCheck.message || 'The utility provider could not verify this account.');
        }

        const payResult = await callUtilityProvider('purchase', {
          service: billType,
          accountNumber,
          meterType,
          amount,
          reference: clientRef,
          customerPhone: phone,
          customerEmail: 'admin@skaitech.com',
          sessionId: accountCheck.sessionId,
        });

        await admin
          .from('utility_orders')
          .update({
            status: payResult.status,
            token_code: payResult.token || null,
            provider_reference: payResult.providerReference || null,
            provider_response: (payResult.raw as Record<string, unknown>) || null,
            completed_at: payResult.status === 'completed' ? new Date().toISOString() : null,
          })
          .eq('id', orderRow.id);

        return json({
          success: payResult.success,
          pending: payResult.pending,
          status: payResult.status,
          token: payResult.token,
          providerReference: payResult.providerReference,
          message: payResult.message,
        });
      } catch (e: unknown) {
        const err = e as Error;
        await admin
          .from('utility_orders')
          .update({ status: 'failed', provider_response: { error: err.message } })
          .eq('id', orderRow.id);

        return json({ success: false, status: 'failed', message: err.message });
      }
    }

    // ACTION: RETRY UTILITY ORDER
    if (action === 'retry-utility-order') {
      const orderId = String(body.orderId || '').trim();
      if (!orderId) return json({ error: 'orderId is required' }, 400);

      const { data: order, error: fetchErr } = await admin
        .from('utility_orders')
        .select('*')
        .eq('id', orderId)
        .single();

      if (fetchErr || !order) return json({ error: 'Utility order not found.' }, 404);

      const service = String(order.bill_type || 'ecg').trim().toLowerCase();
      const accountCheck = await callUtilityProvider('verify', {
        service,
        accountNumber: order.account_number,
        meterType: order.meter_type,
        customerPhone: order.customer_phone,
        customerEmail: order.customer_email,
        reference: `VRF-${Date.now()}`,
      });
      if (!accountCheck.success || !accountCheck.verified) {
        return json({ success: false, status: 'failed', message: accountCheck.message || 'The utility provider could not verify this account.' }, 422);
      }

      const payResult = await callUtilityProvider('purchase', {
        service,
        accountNumber: order.account_number,
        meterType: order.meter_type,
        amount: Number(order.amount),
        reference: order.payment_reference,
        customerPhone: order.customer_phone,
        customerEmail: order.customer_email,
        sessionId: accountCheck.sessionId,
      });

      await admin
        .from('utility_orders')
        .update({
          status: payResult.status,
          token_code: payResult.token || order.token_code,
          provider_reference: payResult.providerReference || order.provider_reference,
          provider_response: (payResult.raw as Record<string, unknown>) || order.provider_response,
          completed_at: payResult.status === 'completed' ? new Date().toISOString() : order.completed_at,
        })
        .eq('id', orderId);

      return json({
        success: payResult.success,
        pending: payResult.pending,
        status: payResult.status,
        token: payResult.token,
        message: payResult.message,
      });
    }

    // ACTION: SET DISPLAY-ONLY ADMIN STATUS
    // This is intentionally separate from the real order status. Provider
    // polling and payment/wallet settlement must continue to use the system
    // status and the provider fields, even when an operator adds a recovery
    // note after a provider resend.
    if (action === 'set-admin-order-status') {
      const orderType = String(body.orderType || '').trim().toLowerCase();
      const orderId = String(body.orderId || '').trim();
      const requestedStatus = String(body.status || '').trim().toLowerCase();
      const note = String(body.note || '').trim().slice(0, 500) || null;
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const tableByType: Record<string, string> = {
        data: 'agent_data_orders',
        agent_data_orders: 'agent_data_orders',
        public_data: 'public_data_orders',
        public_data_orders: 'public_data_orders',
        store_order: 'store_orders',
        store_orders: 'store_orders',
        legacy: 'orders',
        orders: 'orders',
      };
      const table = tableByType[orderType];
      const allowedStatuses = new Set([
        'pending', 'pending_payment', 'processing', 'successful', 'completed',
        'delivered', 'failed', 'cancelled',
      ]);

      if (!table) return json({ error: 'Unsupported data order type.' }, 400);
      if (!uuidPattern.test(orderId)) return json({ error: 'A valid order ID is required.' }, 400);
      if (requestedStatus !== 'live' && requestedStatus !== 'clear' && requestedStatus !== '' && !allowedStatuses.has(requestedStatus)) {
        return json({ error: 'Invalid admin status.' }, 400);
      }

      const { data: existing, error: existingError } = await admin
        .from(table)
        .select('id')
        .eq('id', orderId)
        .maybeSingle();
      if (existingError) throw existingError;
      if (!existing) return json({ error: 'Order not found.' }, 404);

      // A failed Agent Dashboard override is a real failure, not only a label.
      // The database RPC locks the order, refunds the exact original wallet
      // debit, and remains idempotent if a provider poll already refunded it.
      if (table === 'agent_data_orders' && requestedStatus === 'failed') {
        const { data: failedOrder, error: failedOrderError } = await admin.rpc('admin_override_agent_data_order_status', {
          p_order_id: orderId,
          p_note: note,
          p_admin_id: caller.id,
        });
        if (failedOrderError) return json({ success: false, error: failedOrderError.message }, 400);
        return json({
          success: true,
          orderType,
          orderId,
          manualStatus: 'failed',
          manualStatusNote: note,
          settlement: failedOrder,
        });
      }

      // A manual completion of a paid storefront order is a real settlement,
      // not only a label change. The database RPC locks the order and credits
      // the agent commission idempotently. Other admin statuses remain
      // display-only and do not trigger payment, dispatch, or refunds.
      if (table === 'store_orders' && ['successful', 'completed', 'delivered'].includes(requestedStatus)) {
        const { data: completed, error: completionError } = await admin.rpc('admin_override_store_order_status', {
          p_order_id: orderId,
          p_status: requestedStatus,
          p_note: note,
          p_admin_id: caller.id,
        });
        if (completionError) return json({ success: false, error: completionError.message }, 400);
        return json({
          success: true,
          orderType,
          orderId,
          manualStatus: 'completed',
          manualStatusNote: note,
          settlement: completed,
        });
      }

      const clear = requestedStatus === 'live' || requestedStatus === 'clear' || requestedStatus === '';
      const update = clear
        ? {
            admin_status: null,
            admin_status_note: null,
            admin_status_updated_at: null,
            admin_status_updated_by: null,
          }
        : {
            admin_status: requestedStatus,
            admin_status_note: note,
            admin_status_updated_at: new Date().toISOString(),
            admin_status_updated_by: caller.id,
          };
      const { data: updated, error: updateError } = await admin
        .from(table)
        .update(update)
        .eq('id', orderId)
        .select('id, admin_status, admin_status_note, admin_status_updated_at')
        .single();
      if (updateError) throw updateError;

      return json({
        success: true,
        orderType,
        orderId,
        manualStatus: updated?.admin_status || null,
        manualStatusNote: updated?.admin_status_note || null,
        manualStatusUpdatedAt: updated?.admin_status_updated_at || null,
      });
    }

    // ACTION: RETRY DATA ORDER
    if (action === 'retry-data-order') {
      const orderId = String(body.orderId || '').trim();
      const orderType = String(body.orderType || '').trim();

      if (!orderId) return json({ error: 'orderId is required' }, 400);

      if (orderType.includes('Public')) {
        await admin
          .from('public_data_orders')
          .update({ status: 'processing' })
          .eq('id', orderId);
      } else if (orderType.includes('Agent')) {
        await admin
          .from('agent_data_orders')
          .update({ status: 'processing' })
          .eq('id', orderId);
      } else {
        return json({ error: 'Only Standard Data orders can be retried.' }, 400);
      }

      return json({ success: true, message: 'Order marked for reprocessing.' });
    }

    // ACTION: TOGGLE AGENT STORE STATUS (OPEN / PAUSE)
    if (action === 'toggle-store-status') {
      const storeId = String(body.storeId || '').trim();
      const isActive = Boolean(body.isActive);
      const reason = String(body.reason || (isActive ? '' : 'Paused by Admin')).trim();

      if (!storeId) return json({ error: 'storeId is required' }, 400);

      const { error } = await admin
        .from('agent_stores')
        .update({
          is_active: isActive,
          suspended_reason: isActive ? null : reason,
          updated_at: new Date().toISOString(),
        })
        .eq('id', storeId);

      if (error) throw error;
      return json({ success: true, storeId, isActive });
    }

    // ACTION: SET AGENT COMMISSION RATES
    if (action === 'update-commission-rates') {
      const serviceName = String(body.serviceName || '').trim();
      const commissionPercent = Number(body.commissionPercent);
      const requestedAgentShare = body.agentSharePercent ?? body.merchantShare;
      const merchantShare = Number(requestedAgentShare ?? 0);
      const requestedPlatformShare = body.platformSharePercent ?? body.hubtelShare;
      const hubtelShare = Number(requestedPlatformShare ?? (100 - merchantShare));

      if (!serviceName) return json({ error: 'serviceName is required' }, 400);
      if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100) {
        return json({ error: 'Commission rate must be between 0 and 100 percent.' }, 400);
      }
      if (!Number.isFinite(merchantShare) || merchantShare < 0 || merchantShare > 100) {
        return json({ error: 'Agent share must be between 0 and 100 percent.' }, 400);
      }
      if (!Number.isFinite(hubtelShare) || hubtelShare < 0 || hubtelShare > 100) {
        return json({ error: 'Platform share must be between 0 and 100 percent.' }, 400);
      }

      const { data: updatedRate, error } = await admin
        .from('service_commission_rates')
        .upsert({
          service: serviceName,
          label: serviceName,
          commission_percent: commissionPercent,
          agent_share_percent: merchantShare,
          merchant_share_percent: merchantShare,
          hubtel_share_percent: hubtelShare,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'service' })
        .select('service, commission_percent, agent_share_percent, merchant_share_percent, hubtel_share_percent, updated_at')
        .single();

      if (error) throw error;
      return json({
        success: true,
        serviceName: updatedRate.service,
        commissionPercent: Number(updatedRate.commission_percent),
        agentSharePercent: Number(updatedRate.agent_share_percent ?? updatedRate.merchant_share_percent ?? merchantShare),
        platformSharePercent: Number(updatedRate.hubtel_share_percent ?? hubtelShare),
        updatedAt: updatedRate.updated_at,
      });
    }

    // ACTION: COMPLETE AGENT WALLET HISTORY (ledger + deposits + refunds + orders)
    if (action === 'wallet-history') {
      const userId = String(body.userId || '').trim();
      if (!userId) return json({ success: false, error: 'userId is required.' });
      try {
        return json({ success: true, userId, ...(await loadAdminWalletHistory(admin, userId)) });
      } catch (historyError) {
        const message = historyError instanceof Error ? historyError.message : String(historyError);
        console.error('wallet-history error:', message);
        return json({ success: false, error: `Unable to load wallet history: ${message}` });
      }
    }

    // ACTION: ADJUST WALLET (CREDIT / DEBIT)
    if (action === 'adjust-wallet') {
      const userId = String(body.userId || '').trim();
      const amount = Number(body.amount);
      const type = String(body.type || '').trim().toLowerCase();
      const reason = String(body.reason || 'Admin manual balance adjustment').trim();

      if (!userId || !amount || amount <= 0 || !['credit', 'debit'].includes(type)) {
        return json({ error: 'Valid userId, positive amount, and type (credit/debit) are required.' }, 400);
      }

      const { data, error } = await admin.rpc('admin_adjust_wallet', {
        p_user_id: userId,
        p_amount: amount,
        p_type: type,
        p_reason: reason,
        p_admin_id: caller.id,
      });

      // Keep an RPC failure in the JSON envelope so the admin UI can display
      // the real database message instead of the generic Supabase non-2xx text.
      if (error) return json({ success: false, error: error.message });
      return json({ success: true, data });
    }

    // ACTION: ADJUST STORE COMMISSION WALLET (CREDIT / DEBIT)
    if (action === 'adjust-commission-wallet') {
      const userId = String(body.userId || '').trim();
      const amount = Number(body.amount);
      const type = String(body.type || '').trim().toLowerCase();
      const reason = String(body.reason || 'Admin manual commission adjustment').trim();

      if (!userId || !amount || amount <= 0 || !['credit', 'debit'].includes(type)) {
        return json({ error: 'Valid userId, positive amount, and type (credit/debit) are required.' }, 400);
      }

      const { data, error } = await admin.rpc('admin_adjust_commission_wallet', {
        p_user_id: userId,
        p_amount: amount,
        p_type: type,
        p_reason: reason,
        p_admin_id: caller.id,
      });
      if (error) return json({ success: false, error: error.message });
      return json({ success: true, data });
    }

    // ACTION: REFUND AGENT WALLET (explicit, auditable credit)
    if (action === 'refund-agent') {
      const agentId = String(body.agentId || body.userId || '').trim();
      const amount = Number(body.amount);
      const reason = String(body.reason || '').trim();

      if (!agentId || !Number.isFinite(amount) || amount <= 0 || !reason) {
        return json({ error: 'Valid agentId, positive amount, and refund reason are required.' }, 400);
      }

      const { data, error } = await admin.rpc('admin_refund_agent_wallet', {
        p_agent_id: agentId,
        p_amount: Math.round(amount * 100) / 100,
        p_reason: reason,
        p_admin_id: caller.id,
      });
      if (error) return json({ error: error.message }, 400);
      return json({ success: true, data });
    }

    // ACTION: SYNC ORDER STATUS WITH PROVIDER (SWIFT / GRANDTECH)
    if (action === 'sync-order-status') {
      // Wrap the entire sync action in its own try/catch so that any provider
      // error (missing API key, network timeout, unexpected payload) is caught
      // here and returned as HTTP 200 with success:false rather than bubbling
      // up to the outer catch which would emit an HTTP 500 and cause the
      // Supabase client to surface "Edge Function returned a non-2xx status code".
      try {
        const orderType = String(body.orderType || 'data').trim().toLowerCase();
        const orderId = String(body.orderId || '').trim();
        if (!orderId) return json({ error: 'Order ID is required', success: false }, 400);

        if (orderType === 'data' || orderType === 'agent_data_orders') {
          // Use individual eq filters instead of .or() to avoid PostgREST
          // injection issues when orderId contains special characters.
          let order: Record<string, unknown> | null = null;
          let fetchErr: unknown = null;

          // Try by UUID id first, then by provider_reference, then by short_code
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          if (uuidPattern.test(orderId)) {
            const res = await admin
              .from('agent_data_orders')
              .select('id, agent_id, provider_name, provider_order_id, provider_reference, provider_status, provider_state, network_type, volume_mb, phone, created_at, status, amount, admin_status, provider_response')
              .eq('id', orderId)
              .maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = res.error;
          }
          if (!order && !fetchErr) {
            const res = await admin
              .from('agent_data_orders')
              .select('id, agent_id, provider_name, provider_order_id, provider_reference, provider_status, provider_state, network_type, volume_mb, phone, created_at, status, amount, admin_status, provider_response')
              .eq('provider_reference', orderId)
              .maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = fetchErr || res.error;
          }
          if (!order && !fetchErr) {
            const res = await admin
              .from('agent_data_orders')
              .select('id, agent_id, provider_name, provider_order_id, provider_reference, provider_status, provider_state, network_type, volume_mb, phone, created_at, status, amount, admin_status, provider_response')
              .eq('short_code', orderId)
              .maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = fetchErr || res.error;
          }

          if (fetchErr) {
            const msg = fetchErr instanceof Error ? fetchErr.message : String((fetchErr as { message?: string }).message || fetchErr);
            return json({ success: false, error: `Database lookup failed: ${msg}` });
          }
          if (!order) return json({ success: false, error: 'Data order not found' }, 404);

          const providerName = String(order.provider_name || activeDataProvider(
            order.network_type as string,
            Number(order.volume_mb),
          ));
          const storedProviderResponse = (order.provider_response && typeof order.provider_response === 'object')
            ? order.provider_response as Record<string, unknown>
            : {};
          let providerOrderId = String(
            order.provider_order_id || storedProviderResponse.providerOrderId ||
            storedProviderResponse.orderId || storedProviderResponse.providerReference || '',
          );
          if (!providerOrderId && providerName.toLowerCase().includes('grandtech')) {
            const recoveryInput = {
              phone: String(order.phone || ''),
              network: String(order.network_type || ''),
              volumeMb: Number(order.volume_mb || 0),
              createdAt: String(order.created_at || ''),
            };
            providerOrderId = recoverGrandTechOrderIdFromStored(storedProviderResponse, recoveryInput) || '';
            if (!providerOrderId) providerOrderId = await recoverGrandTechOrderIdFromProvider(recoveryInput) || '';
          }
          const ref = String(order.provider_reference || '');
          const storedProviderState = String(order.provider_state || storedProviderResponse.lastProviderState || '').trim().toLowerCase();
          const storedProviderStatus = String(order.provider_status || storedProviderResponse.lastProviderStatus || '').trim();
          const adminFailedOverride = String(order.admin_status || '').toLowerCase() === 'failed';

          // A previous status check may have saved a terminal provider failure
          // before its settlement call completed. Repair that durable mismatch
          // before making another provider request; this is idempotent and
          // prevents a failed order from remaining wallet-debited forever.
          if (!adminFailedOverride && ['failed', 'cancelled'].includes(storedProviderState)
            && ['pending', 'processing', 'successful'].includes(String(order.status || '').toLowerCase())) {
            if (String(order.status || '').toLowerCase() === 'successful') {
              const { error: reopenError } = await admin.from('agent_data_orders').update({
                status: 'processing',
                completed_at: null,
              }).eq('id', order.id).eq('status', 'successful');
              if (reopenError) throw reopenError;
            }
            const { data: repairedState, error: repairError } = await admin.rpc('settle_agent_data_order', {
              p_order_id: order.id,
              p_status: storedProviderState,
              p_provider_response: {
                ...storedProviderResponse,
                lastProviderStatus: storedProviderStatus || (storedProviderState === 'failed' ? 'FAILED' : 'CANCELLED'),
                lastProviderState: storedProviderState,
              },
            });
            if (repairError) throw repairError;
            return json({
              success: true,
              provider: providerName,
              providerStatus: storedProviderStatus || storedProviderState.toUpperCase(),
              orderState: repairedState || storedProviderState,
              message: `Reconciled stored ${storedProviderState} status from ${providerName}.`,
            });
          }

          // Fetch live status – catch any error (missing API key, network
          // failure) and return a graceful 200 rather than propagating a 500.
          let live: { state: string; status: string; payload?: Record<string, unknown> } | null = null;
          let providerError: string | null = null;
          try {
            live = await fetchLiveOrderStatus(providerName, providerOrderId, ref);
          } catch (provErr) {
            providerError = provErr instanceof Error ? provErr.message : String(provErr);
            console.error('Provider status fetch error:', providerError);
          }

          if (!live) {
            return json({
              success: false,
              message: providerError
                ? `Provider (${providerName}) API error: ${providerError}`
                : `Provider (${providerName}) did not return a definitive status. Order remains in current state.`,
              status: order.status,
              provider: providerName,
              providerError,
            });
          }

          const stored = (order.provider_response && typeof order.provider_response === 'object')
            ? order.provider_response as Record<string, unknown>
            : {};
          const updatedResponse = {
            ...stored,
            lastProviderStatus: live.status,
            lastProviderState: live.state,
            livePayload: live.payload || null,
            syncedAt: new Date().toISOString(),
          };

          // Map provider states to our internal status values
          // DELIVERED/SUCCESSFUL/SUCCESS → successful
          // PENDING/PROCESSING → processing (no change)
          // FAILED → failed
          const terminalState = live.state === 'successful' || live.state === 'failed' || live.state === 'cancelled';
          if (live.state === 'processing' && String(order.status) === 'successful') {
            const { error: reopenError } = await admin.from('agent_data_orders').update({
              status: 'processing',
              completed_at: null,
              provider_order_id: order.provider_order_id || live.providerOrderId || null,
              provider_response: updatedResponse,
            }).eq('id', order.id).eq('status', 'successful');
            if (reopenError) throw reopenError;
          }
          if (live.state !== 'processing' && String(order.status) === 'successful' && live.state !== 'successful') {
            await admin.from('agent_data_orders').update({ status: 'processing', completed_at: null }).eq('id', order.id).eq('status', 'successful');
          }
          if (terminalState && !adminFailedOverride) {
            const { error: providerUpdateError } = await admin.from('agent_data_orders').update({
              provider_order_id: order.provider_order_id || live.providerOrderId || null,
              provider_status: live.status,
              provider_state: live.state,
              last_status_checked_at: new Date().toISOString(),
              provider_response: updatedResponse,
            }).eq('id', order.id);
            if (providerUpdateError) throw providerUpdateError;
            const { data: settledState, error: settleError } = await admin.rpc('settle_agent_data_order', {
              p_order_id: order.id,
              p_status: live.state,
              p_provider_response: updatedResponse,
            });
            if (settleError) throw settleError;
            await recordProviderStatus(admin, {
              orderType: 'agent_data_orders',
              orderId: String(order.id),
              agentId: String(order.agent_id || ''),
              provider: providerName,
              providerStatus: live.status,
              internalStatus: String(settledState || live.state),
              payload: live.payload,
            });
          } else {
            // Still processing – update the response timestamp so we know the check ran
            const { error: updateError } = await admin.from('agent_data_orders').update({
              provider_order_id: order.provider_order_id || live.providerOrderId || null,
              provider_status: live.status,
              provider_state: live.state,
              last_status_checked_at: new Date().toISOString(),
              provider_response: updatedResponse,
            }).eq('id', order.id);
            if (updateError) throw updateError;
            await recordProviderStatus(admin, {
              orderType: 'agent_data_orders',
              orderId: String(order.id),
              agentId: String(order.agent_id || ''),
              provider: providerName,
              providerStatus: live.status,
              internalStatus: adminFailedOverride ? 'failed' : String(order.status || 'processing'),
              payload: live.payload,
            });
          }

          return json({
            success: true,
            provider: providerName,
            providerStatus: live.status,
            orderState: adminFailedOverride ? 'failed' : live.state,
            message: `Synchronized with ${providerName}: Status is ${live.status} (${live.state})`,
          });
        }

        if (orderType === 'public_data' || orderType === 'public_data_orders') {
          let order: Record<string, unknown> | null = null;
          let fetchErr: unknown = null;
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const select = 'id, agent_id, payment_reference, provider_name, provider_reference, network_type, volume_mb, sale_amount, status, provider_response';

          if (uuidPattern.test(orderId)) {
            const res = await admin.from('public_data_orders').select(select).eq('id', orderId).maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = res.error;
          }
          if (!order && !fetchErr) {
            const res = await admin.from('public_data_orders').select(select).eq('payment_reference', orderId).maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = res.error;
          }
          if (!order && !fetchErr) {
            const res = await admin.from('public_data_orders').select(select).eq('short_code', orderId).maybeSingle();
            order = res.data as Record<string, unknown> | null;
            fetchErr = res.error;
          }

          if (fetchErr) throw fetchErr;
          if (!order) return json({ success: false, error: 'Public data order not found' }, 404);

          const stored = (order.provider_response && typeof order.provider_response === 'object')
            ? order.provider_response as Record<string, unknown>
            : {};
          const provider = String(order.provider_name || stored.provider || activeDataProvider(
            order.network_type as string,
            Number(order.volume_mb),
          ));
          const providerOrderId = String(stored.providerOrderId || stored.orderId || stored.provider_order_id || order.provider_reference || '');
          const ref = String(order.payment_reference || '');
          const live = await fetchLiveOrderStatus(provider, providerOrderId, ref);
          if (!live) {
            return json({
              success: false,
              message: `Provider (${provider}) did not return a definitive status. Order remains in current state.`,
              status: order.status,
              provider,
            });
          }

          const updatedResponse = {
            ...stored,
            lastProviderStatus: live.status,
            lastProviderState: live.state,
            livePayload: live.payload || null,
            syncedAt: new Date().toISOString(),
          };
          // Preserve the provider's latest answer even if this row is already
          // terminal locally and only has an admin display override.
          const providerCheckedAt = new Date().toISOString();
          const { error: providerLiveUpdateError } = await admin.from('public_data_orders').update({
            provider_reference: order.provider_reference || live.providerOrderId || null,
            provider_status: live.status,
            provider_state: live.state,
            last_status_checked_at: providerCheckedAt,
            provider_response: updatedResponse,
          }).eq('id', order.id);
          if (providerLiveUpdateError) throw providerLiveUpdateError;
          const nextStatus = live.state === 'successful'
            ? 'successful'
            : live.state === 'failed' || live.state === 'cancelled'
              ? 'failed'
              : String(order.status) === 'successful' ? 'processing' : String(order.status || 'processing');
          const isOpen = ['pending_payment', 'processing'].includes(String(order.status))
            || (String(order.status) === 'successful' && live.state !== 'successful');
          if (live.state === 'processing' && String(order.status) === 'successful') {
            await admin.from('public_data_orders').update({
              status: 'processing',
              completed_at: null,
              provider_reference: order.provider_reference || live.providerOrderId || null,
              provider_response: updatedResponse,
            }).eq('id', order.id).eq('status', 'successful');
          } else if (live.state !== 'successful' && String(order.status) === 'successful') {
            await admin.from('public_data_orders').update({ status: 'processing', completed_at: null }).eq('id', order.id).eq('status', 'successful');
          }

          if (nextStatus === 'failed' && isOpen && order.agent_id) {
            const { error: refundError } = await admin.rpc('refund_agent_wallet', {
              p_agent_id: order.agent_id,
              p_debit_reference: ref,
              p_amount: order.sale_amount,
              p_reason: `Refund: Public data order failed with provider (${live.status})`,
            });
            if (refundError) throw refundError;
            await recordProviderRefund({
              orderType: 'public_data_orders',
              orderId: String(order.id),
              agentId: String(order.agent_id),
              amount: Number(order.sale_amount),
              internalReference: ref,
              provider,
              providerOrderId: live.providerOrderId || providerOrderId || null,
              providerReference: String(order.provider_reference || live.providerOrderId || ''),
              reason: `Refund: Public data order failed with provider (${live.status})`,
              metadata: { providerStatus: live.status, providerState: live.state },
            });
          }

          const { error: updateError } = await admin.from('public_data_orders').update({
            status: nextStatus,
            provider_reference: order.provider_reference || live.providerOrderId || null,
            provider_status: live.status,
            provider_state: live.state,
            last_status_checked_at: new Date().toISOString(),
            provider_response: updatedResponse,
            completed_at: nextStatus === 'successful' || nextStatus === 'failed' ? new Date().toISOString() : null,
          }).eq('id', order.id).in('status', ['pending_payment', 'processing']);
          if (updateError) throw updateError;

          await recordProviderStatus(admin, {
            orderType: 'public_data_orders',
            orderId: String(order.id),
            agentId: String(order.agent_id || ''),
            provider,
            providerStatus: live.status,
            internalStatus: nextStatus,
            payload: live.payload,
          });

          return json({
            success: true,
            provider,
            providerStatus: live.status,
            orderState: nextStatus,
            message: `Public data synchronized with ${provider}: ${live.status}`,
          });
        }

        if (orderType === 'store_order' || orderType === 'store_orders') {
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const select = 'id, agent_id, reference, short_code, provider, provider_reference, provider_response, fulfilment_status, payment_status, platform_price, refund_amount, wallet_debited, admin_status';
          let order: Record<string, unknown> | null = null;
          let fetchErr: unknown = null;
          const candidates = uuidPattern.test(orderId)
            ? [
                admin.from('store_orders').select(select).eq('id', orderId),
                admin.from('store_orders').select(select).eq('reference', orderId),
                admin.from('store_orders').select(select).eq('short_code', orderId),
              ]
            : [
                admin.from('store_orders').select(select).eq('reference', orderId),
                admin.from('store_orders').select(select).eq('short_code', orderId),
              ];

          for (const candidate of candidates) {
            const result = await candidate.maybeSingle();
            if (result.error) {
              fetchErr = fetchErr || result.error;
              continue;
            }
            if (result.data) {
              order = result.data as Record<string, unknown>;
              break;
            }
          }
          if (fetchErr && !order) throw fetchErr;
          if (!order) return json({ success: false, error: 'Store order not found' }, 404);

          const stored = (order.provider_response && typeof order.provider_response === 'object')
            ? order.provider_response as Record<string, unknown>
            : {};
          const provider = String(order.provider || stored.provider || 'swift').trim().toLowerCase();
          const providerOrderId = String(
            order.provider_reference || stored.providerOrderId || stored.orderId || stored.providerReference || '',
          );
          const reference = String(order.reference || '');
          const live = await fetchLiveOrderStatus(provider, providerOrderId, reference);
          if (!live) {
            return json({
              success: false,
              message: `Provider (${provider}) did not return a definitive status. Order remains in its current state.`,
              status: order.fulfilment_status,
              provider,
            });
          }

          const updatedResponse = {
            ...stored,
            lastProviderStatus: live.status,
            lastProviderState: live.state,
            livePayload: live.payload || null,
            syncedAt: new Date().toISOString(),
          };
          // Admin display overrides never stop live provider status updates.
          const providerCheckedAt = new Date().toISOString();
          const { error: providerLiveUpdateError } = await admin.from('store_orders').update({
            provider_reference: order.provider_reference || live.providerOrderId || null,
            provider_status: live.status,
            provider_state: live.state,
            last_status_checked_at: providerCheckedAt,
            provider_response: updatedResponse,
            updated_at: providerCheckedAt,
          }).eq('id', order.id);
          if (providerLiveUpdateError) throw providerLiveUpdateError;
          const currentStatus = String(order.fulfilment_status || 'processing');
          const manualCompletedOverride = ['successful', 'completed', 'delivered']
            .includes(String(order.admin_status || '').toLowerCase());
          if (currentStatus === 'successful' && live.state !== 'successful' && !manualCompletedOverride) {
            await admin.from('store_orders').update({
              fulfilment_status: 'processing',
              completed_at: null,
              provider_response: updatedResponse,
            }).eq('id', order.id).eq('fulfilment_status', 'successful');
          }
          const isOpen = !manualCompletedOverride && (
            ['pending', 'processing'].includes(currentStatus) ||
            (currentStatus === 'successful' && live.state !== 'successful')
          );
          const providerReference = providerOrderId || live.providerOrderId || null;

          if (live.state === 'processing') {
            if (isOpen) {
              const { error: updateError } = await admin.from('store_orders').update({
                provider_reference: providerReference,
                provider_status: live.status,
                provider_state: live.state,
                last_status_checked_at: new Date().toISOString(),
                provider_response: updatedResponse,
                updated_at: new Date().toISOString(),
              }).eq('id', order.id).in('fulfilment_status', ['pending', 'processing']);
              if (updateError) throw updateError;
            }
            await recordProviderStatus(admin, {
              orderType: 'store_orders',
              orderId: String(order.id),
              agentId: String(order.agent_id || ''),
              provider,
              providerStatus: live.status,
              internalStatus: isOpen && currentStatus === 'successful' ? 'processing' : currentStatus,
              payload: live.payload,
            });
            return json({ success: true, provider, providerStatus: live.status, orderState: currentStatus });
          }

          if (!isOpen) {
            return json({ success: true, provider, providerStatus: live.status, orderState: currentStatus });
          }

          const checkedAt = new Date().toISOString();
          if (live.state === 'successful') {
            const { error: updateError } = await admin.from('store_orders').update({
              fulfilment_status: 'successful',
              provider_reference: providerReference,
              provider_status: live.status,
              provider_state: live.state,
              last_status_checked_at: checkedAt,
              provider_response: updatedResponse,
              failure_reason: null,
              completed_at: checkedAt,
              updated_at: checkedAt,
            }).eq('id', order.id).in('fulfilment_status', ['pending', 'processing']);
            if (updateError) throw updateError;
            const { error: profitError } = await admin.rpc('credit_store_order_profit', { p_order_id: order.id });
            if (profitError) throw profitError;
          } else {
            const debitAmount = Number(order.platform_price || 0);
            let paymentStatus = String(order.payment_status || 'paid');
            let refundAmount = Number(order.refund_amount || 0);
            let failureReason = `Provider ${live.state}: ${live.status}`;
            if (order.wallet_debited && paymentStatus !== 'refunded' && refundAmount <= 0 && debitAmount > 0) {
              try {
                await refundWallet(String(order.agent_id), reference, debitAmount, `Refund for failed store order ${reference}`);
                paymentStatus = 'refunded';
                refundAmount = debitAmount;
                await recordProviderRefund({
                  orderType: 'store_orders',
                  orderId: String(order.id),
                  agentId: String(order.agent_id),
                  amount: debitAmount,
                  internalReference: reference,
                  provider,
                  providerOrderId: live.providerOrderId || providerOrderId || null,
                  providerReference: reference,
                  reason: `Refund for failed store order ${reference}`,
                  metadata: { providerStatus: live.status, providerState: live.state },
                });
              } catch (refundError) {
                failureReason = `${failureReason}. Refund pending: ${refundError instanceof Error ? refundError.message : String(refundError)}`;
              }
            }
            const { error: updateError } = await admin.from('store_orders').update({
              payment_status: paymentStatus,
              fulfilment_status: 'failed',
              refund_amount: refundAmount,
              provider_reference: providerReference,
              provider_status: live.status,
              provider_state: live.state,
              last_status_checked_at: checkedAt,
              provider_response: updatedResponse,
              failure_reason: failureReason,
              completed_at: checkedAt,
              updated_at: checkedAt,
            }).eq('id', order.id).in('fulfilment_status', ['pending', 'processing']);
            if (updateError) throw updateError;
          }

          const nextState = live.state === 'successful' ? 'successful' : 'failed';
          await recordProviderStatus(admin, {
            orderType: 'store_orders',
            orderId: String(order.id),
            agentId: String(order.agent_id || ''),
            provider,
            providerStatus: live.status,
            internalStatus: nextState,
            payload: live.payload,
          });
          return json({ success: true, provider, providerStatus: live.status, orderState: nextState });
        }

        return json({ success: false, error: `Unsupported sync order type: ${orderType}` }, 400);
      } catch (syncErr: unknown) {
        // Catch any unexpected error from within the sync block and return
        // HTTP 200 with success:false so the Supabase client does not surface
        // "Edge Function returned a non-2xx status code" to the frontend.
        const errMsg = syncErr instanceof Error ? syncErr.message : String(syncErr);
        console.error('sync-order-status unexpected error:', errMsg);
        return json({
          success: false,
          error: errMsg,
          message: `Provider sync failed: ${errMsg}`,
        });
      }
    }

    // ACTION: CANCEL ORDER (Pending/Processing across services)
    if (action === 'cancel-order') {
      const orderType = String(body.orderType || '').trim();
      const orderId = String(body.orderId || '').trim();
      const reason = String(body.reason || 'Cancelled by Admin').trim();

      if (!orderType || !orderId) {
        return json({ error: 'orderType and orderId are required.' }, 400);
      }

      let gate: CancellationGate;
      try {
        gate = await gateAdminOrderCancellation(admin, orderType, orderId, reason);
      } catch (gateError) {
        const message = gateError instanceof Error ? gateError.message : String(gateError);
        console.warn('Order cancellation was not confirmed by provider:', message);
        return json({ success: false, error: message, refunded: false }, 409);
      }

      const { data, error } = await admin.rpc('admin_finalize_order_cancellation', {
        p_order_type: orderType,
        p_order_id: orderId,
        p_reason: reason,
        p_admin_id: caller.id,
        p_provider: gate.provider || null,
        p_provider_reference: gate.providerReference || null,
        p_provider_response: gate.providerResponse || null,
      });

      if (error) return json({ error: error.message }, 400);
      return json({ success: true, ...data });
    }

    // ACTION: MANAGE AGENT (Cancel, Suspend, Reactivate)
    if (action === 'manage-agent') {
      const agentId = String(body.agentId || '').trim();
      const status = String(body.status || 'active').trim().toLowerCase();
      const reason = String(body.reason || '').trim();

      if (!agentId || !['active', 'suspended', 'cancelled'].includes(status)) {
        return json({ error: 'Valid agentId and status (active, suspended, cancelled) are required.' }, 400);
      }

      const { data, error } = await admin.rpc('admin_manage_agent', {
        p_agent_id: agentId,
        p_status: status,
        p_reason: reason,
      });

      if (error) return json({ error: error.message }, 400);
      // The database status is the authorization source used by every
      // protected function. Also ban/unban the Supabase auth identity so a
      // suspended agent cannot establish a new session in the first place.
      const { error: authError } = await admin.auth.admin.updateUserById(agentId, {
        ban_duration: status === 'active' ? 'none' : '876000h',
      });
      if (authError) {
        console.warn('Agent auth ban/unban could not be applied; database access guard remains authoritative:', authError.message);
      }
      return json({ success: true, ...data });
    }

    // ACTION: DECIDE COMMISSION PAYOUT (Approve & Mark Paid / Reject & Refund / Mark Processing)
    if (action === 'decide-payout') {
      const payoutId = String(body.payoutId || '').trim();
      const decision = String(body.decision || '').trim().toLowerCase();
      const note = String(body.note || '').trim();

      if (!payoutId || !['paid', 'processing', 'rejected'].includes(decision)) {
        return json({ error: 'Valid payoutId and decision (paid, processing, rejected) are required.' }, 400);
      }

      const { data, error } = await admin.rpc('admin_decide_payout', {
        p_payout_id: payoutId,
        p_decision: decision,
        p_note: note,
      });

      if (error) return json({ error: error.message }, 400);
      return json({ success: true, ...data });
    }

    // ACTION: LOAD RESULT CHECKER STOCK AND ORDERS
    if (action === 'load-result-checkers') {
      const [pinsRes, ordersRes, pricesRes] = await Promise.all([
        admin
          .from('result_checker_pins')
          .select('id, exam_type, pin, serial, status, result_order_id, created_at, sold_at')
          .order('created_at', { ascending: false })
          .limit(500),
        admin
          .from('results_orders')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200),
        admin
          .from('service_pricing')
          .select('service, price, label, updated_at')
          .in('service', ['result_checker_bece', 'result_checker_wassce']),
      ]);

      if (pinsRes.error) throw pinsRes.error;
      if (ordersRes.error) throw ordersRes.error;
      if (pricesRes.error) throw pricesRes.error;
      const checkerPrices = Object.fromEntries((pricesRes.data || []).map((row) => [
        row.service === 'result_checker_bece' ? 'BECE' : 'WASSCE',
        { price: Number(row.price), label: row.label, updated_at: row.updated_at },
      ]));
      return json({ success: true, pins: pinsRes.data || [], orders: ordersRes.data || [], checkerPrices });
    }

    // ACTION: UPDATE RESULT CHECKER PRICES
    if (action === 'update-result-checker-prices') {
      const prices = body.prices as Record<string, unknown> | undefined;
      const bece = Number(prices?.BECE);
      const wassce = Number(prices?.WASSCE);
      if (!Number.isFinite(bece) || bece <= 0 || !Number.isFinite(wassce) || wassce <= 0) {
        return json({ error: 'Positive BECE and WASSCE prices are required.' }, 400);
      }

      const { data, error } = await admin
        .from('service_pricing')
        .upsert([
          { service: 'result_checker_bece', price: Math.round(bece * 100) / 100, label: 'BECE Result Checker PIN' },
          { service: 'result_checker_wassce', price: Math.round(wassce * 100) / 100, label: 'WASSCE / NOV/DEC Result Checker PIN' },
        ], { onConflict: 'service' })
        .select('service, price, label, updated_at');

      if (error) throw error;
      return json({ success: true, prices: data || [] });
    }

    // ACTION: DELETE AN AVAILABLE RESULT CHECKER PIN
    if (action === 'delete-result-checker-pin') {
      const pinId = String(body.pinId || '').trim();
      if (!pinId) return json({ error: 'pinId is required.' }, 400);

      const { data, error } = await admin
        .from('result_checker_pins')
        .delete()
        .eq('id', pinId)
        .eq('status', 'available')
        .select('id')
        .maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: 'Only an available PIN can be removed.' }, 404);
      return json({ success: true, pinId });
    }

    // ACTION: UPLOAD RESULT CHECKER PINS
    if (action === 'upload-result-checkers') {
      const examType = normalizeCheckerExamType(body.examType);
      const rawPins = body.pins;

      if (!examType || !Array.isArray(rawPins) || !rawPins.length) {
        return json({ error: 'A valid exam type (BECE or WASSCE / NOV/DEC) and array of PINs are required.' }, 400);
      }

      const rows = (rawPins as Array<unknown>).slice(0, 5000).map((item) => {
        if (typeof item === 'string') {
          const parts = item.split(/[,;\t]/).map(s => s.trim());
          return { exam_type: examType, pin: parts[0] || '', serial: parts[1] || null };
        }
        const obj = item as { pin?: string; serial?: string };
        return {
          exam_type: examType,
          pin: String(obj.pin || '').trim(),
          serial: String(obj.serial || '').trim() || null,
        };
      }).filter((item) => item.pin.length > 0);

      if (!rows.length) return json({ error: 'No valid PINs provided.' }, 400);

      const { data, error } = await admin
        .from('result_checker_pins')
        .upsert(rows, { onConflict: 'exam_type,pin', ignoreDuplicates: true })
        .select('id');

      if (error) throw error;
      const added = data?.length || 0;
      const skipped = rows.length - added;

      return json({ success: true, examType, added, skipped, totalProcessed: rows.length });
    }

    // ACTION: LOAD AFA REGISTRATIONS AND LIVE FEE
    if (action === 'load-afa-registrations') {
      const [registrationsRes, pricingRes] = await Promise.all([
        admin
          .from('afa_registrations')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(500),
        admin
          .from('service_pricing')
          .select('price')
          .eq('service', 'afa')
          .maybeSingle(),
      ]);

      if (registrationsRes.error) throw registrationsRes.error;
      if (pricingRes.error) throw pricingRes.error;
      return json({
        success: true,
        registrations: registrationsRes.data || [],
        fee: Number(pricingRes.data?.price ?? 15),
      });
    }

    // ACTION: ADMIN-ASSIGN AFA STATUS (REFLECTED IN THE AGENT PORTAL)
    if (action === 'update-afa-status') {
      const registrationId = String(body.registrationId || '').trim();
      const reference = String(body.reference || '').trim();
      const status = String(body.status || '').trim();
      const allowedStatuses = new Set(['Processing', 'Completed', 'Cancelled']);
      if ((!registrationId && !reference) || !allowedStatuses.has(status)) {
        return json({ error: 'Choose Processing, Successful, or Failed.' }, 400);
      }

      let updateQuery = admin
        .from('afa_registrations')
        .update({ status, updated_at: new Date().toISOString() });
      updateQuery = registrationId ? updateQuery.eq('id', registrationId) : updateQuery.eq('reference', reference);
      const { data, error } = await updateQuery.select('id, reference, status, provider_response, updated_at').single();
      if (error) throw error;
      return json({ success: true, registration: data });
    }

    // ACTION: UPDATE AFA REGISTRATION FEE
    if (action === 'update-afa-fee') {
      const fee = Number(body.fee);
      if (!Number.isFinite(fee) || fee <= 0) {
        return json({ error: 'A positive fee amount is required.' }, 400);
      }

      const { data, error } = await admin
        .from('service_pricing')
        .upsert({ service: 'afa', price: fee, label: 'AFA Registration Fee' }, { onConflict: 'service' })
        .select('service, price, label, updated_at')
        .single();

      if (error) throw error;
      return json({ success: true, fee: Number(data.price), pricing: data });
    }

    return json({ error: `Unknown action or section` }, 400);
  } catch (err: unknown) {
    const error = err as Error;
    const message = error.message || 'Server error occurred in admin-portal-api.';
    const status = (error as { code?: string }).code === 'service_out_of_stock'
      ? 409
      : /authentication is required|session is invalid/i.test(message)
      ? 401
      : /administrator access|super admin access/i.test(message)
        ? 403
        : 500;
    return json({ error: message }, status);
  }
});
