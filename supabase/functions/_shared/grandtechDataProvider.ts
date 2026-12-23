/**
 * Data Bundle Provider Integration for Skaitech Ghana
 * Provider: GrandTech agentApi
 *
 * Uses the centralized client in ./grandtechClient.ts (POST with x-api-key):
 *   - getPackages    -> live catalog (prices in GHS; `price` is actual debit)
 *   - getBalance     -> pre-order wallet balance check (GHS)
 *   - placeOrder     -> single order with idempotent `request_id`
 *   - placeBatch     -> batch orders (up to 100 items, shared `request_id`)
 *   - getOrderStatus -> single order lookup by `code` or `orderId`
 *   - listOrders     -> recent orders (max 200) for exact-match fallback
 *
 * Orders are accepted asynchronously: keep accepted orders in `processing`
 * until a live terminal status (`completed`, `failed`, `cancelled`) confirms
 * the outcome. Never auto-retry `placeOrder` on an unknown outcome.
 */

import {
  grandtechApiUrl,
  grandtechGetBalance,
  grandtechGetOrderStatus,
  grandtechGetPackages,
  grandtechListOrders,
  grandtechPlaceBatch,
  grandtechPlaceOrder,
  sanitizeGrandTechData,
  toGrandTechNetwork,
  type GrandTechBatchOrderItem,
  type GrandTechPaymentMethod,
} from './grandtechClient.ts';

export interface GrandTechPackage {
  id: string;
  name?: string;
  sizeGb: number;
  priceGhs: number;
  basePriceGhs?: number;
  validity?: string | null;
  providerNetwork: string;
  network: string;
  /** Units already sold, or null when the provider does not track it. */
  sales: number | null;
  /** Sales cap, or null when unlimited. */
  limit: number | null;
  soldOut: boolean;
}

export interface GrandTechBuyOptions {
  requestId?: string;
  volumeGb?: number;
  customerName?: string;
  paymentMethod?: GrandTechPaymentMethod;
  expectedPriceGhs?: number;
}

export interface GrandTechBuyResult {
  success: boolean;
  orderId?: string;
  code?: string;
  totalPrice?: number;
  payload: Record<string, unknown>;
  failureReason?: string;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nestedOrderContainers(source: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [source];
  for (const key of ['order', 'payload', 'data', 'result']) {
    const nested = recordValue(source[key]);
    if (nested) containers.push(nested);
    const deeper = nested ? recordValue(nested.order) || recordValue(nested.payload) || recordValue(nested.data) : null;
    if (deeper) containers.push(deeper);
  }
  return containers;
}

function extractGrandTechOrderId(payload: Record<string, unknown> | null | undefined): string | undefined {
  const source = recordValue(payload);
  if (!source) return undefined;
  for (const container of nestedOrderContainers(source)) {
    for (const key of ['code', 'orderId', 'order_id', 'providerOrderId', 'id']) {
      const value = container[key];
      if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
    }
  }
  return undefined;
}

function extractGrandTechCode(payload: Record<string, unknown> | null | undefined): string | undefined {
  const source = recordValue(payload);
  if (!source) return undefined;
  for (const container of nestedOrderContainers(source)) {
    const value = container.code ?? container.orderCode ?? container.order_code;
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return undefined;
}

function extractArrayRows(payload: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.map(recordValue).filter((r): r is Record<string, unknown> => r !== null);
  const root = recordValue(payload);
  if (!root) return [];
  for (const key of keys) {
    if (Array.isArray(root[key])) {
      return (root[key] as unknown[]).map(recordValue).filter((r): r is Record<string, unknown> => r !== null);
    }
  }
  for (const wrapper of ['data', 'payload', 'result']) {
    const nested = recordValue(root[wrapper]);
    if (!nested) continue;
    for (const key of keys) {
      if (Array.isArray(nested[key])) {
        return (nested[key] as unknown[]).map(recordValue).filter((r): r is Record<string, unknown> => r !== null);
      }
    }
  }
  return [];
}

function rowIdentifiers(record: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const key of ['code', 'orderCode', 'order_code', 'orderId', 'order_id', 'providerOrderId', 'id', 'request_id', 'requestId']) {
    const value = record[key];
    if (value !== undefined && value !== null && String(value).trim()) {
      ids.push(String(value).trim());
    }
  }
  return ids;
}

function findGrandTechOrderById(value: unknown, providerOrderId: string): Record<string, unknown> | null {
  const wanted = String(providerOrderId || '').trim();
  if (!wanted) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findGrandTechOrderById(item, wanted);
      if (found) return found;
    }
    return null;
  }
  const record = recordValue(value);
  if (!record) return null;
  if (rowIdentifiers(record).includes(wanted)) return record;
  for (const key of ['order', 'payload', 'data', 'result', 'orders']) {
    const found = findGrandTechOrderById(record[key], wanted);
    if (found) return found;
  }
  return null;
}

function extractGrandTechStatus(source: Record<string, unknown>): string {
  for (const key of [
    'status',
    'orderStatus',
    'order_status',
    'deliveryStatus',
    'delivery_status',
    'fulfilmentStatus',
    'fulfillmentStatus',
    'state',
  ]) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** Strips credential-shaped keys before persisting or logging provider responses. */
export function sanitizeGrandTechPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const source = recordValue(payload) || {};
  const clean = sanitizeGrandTechData(source) as Record<string, unknown>;
  const safe: Record<string, unknown> = {};

  const orderId = extractGrandTechOrderId(clean);
  if (orderId) safe.orderId = orderId;
  const code = extractGrandTechCode(clean);
  if (code) safe.code = code;

  for (const key of ['ok', 'code', 'orderId', 'order_id', 'batch_id', 'request_id', 'price', 'totalPrice', 'total_price', 'status', 'createdAt', 'created_at', 'message', 'error', 'retry_after']) {
    const value = clean[key];
    if (value !== undefined && value !== null) safe[key] = value;
  }
  const nestedOrder = recordValue(clean.order);
  if (nestedOrder) {
    safe.order = sanitizeGrandTechData(nestedOrder);
  }
  if (Array.isArray(clean.packages)) {
    safe.packages = (clean.packages as Record<string, unknown>[]).map((pkg) => {
      const entry: Record<string, unknown> = {};
      for (const key of ['id', 'network', 'packageId', 'volume_gb', 'size', 'price', 'base_price', 'status']) {
        const value = pkg?.[key];
        if (value !== undefined && value !== null) entry[key] = value;
      }
      return entry;
    });
  }
  return safe;
}

export function grandtechDataBaseUrl(): string {
  return grandtechApiUrl();
}

const NETWORK_MAP: Record<string, string> = {
  mtn: 'MTN',
  mtn_data: 'MTN',
  mtn_prepaid: 'MTN',
  mtn_bundle: 'MTN',
  telecel: 'TELECEL',
  vodafone: 'TELECEL',
  airteltigo: 'AIRTELTIGO',
  airteltigo_ishare: 'AIRTELTIGO',
  at: 'AIRTELTIGO',
  airteltigo_bigtime: 'AIRTELTIGO_BIGTIME',
  bigtime: 'AIRTELTIGO_BIGTIME',
};

export function normalizeDataNetwork(networkType: string): string {
  const raw = String(networkType || '').trim().toLowerCase();
  const key = raw.replace(/[\s-]+/g, '_').replace(/_+/g, '_');
  if (NETWORK_MAP[key]) return NETWORK_MAP[key];
  if (key.startsWith('mtn')) return 'MTN';
  if (key.startsWith('telecel') || key === 'vodafone') return 'TELECEL';
  if (key.includes('bigtime')) return 'AIRTELTIGO_BIGTIME';
  if (key.startsWith('airtel') || key.startsWith('at')) return 'AIRTELTIGO';
  return toGrandTechNetwork(networkType).toUpperCase();
}

export function catalogNetworkForProvider(networkType: string): 'mtn' | 'telecel' | 'airteltigo' | null {
  const providerNetwork = normalizeDataNetwork(networkType);
  if (providerNetwork === 'MTN') return 'mtn';
  if (providerNetwork === 'TELECEL') return 'telecel';
  if (providerNetwork === 'AIRTELTIGO' || providerNetwork === 'AIRTELTIGO_ISHARE' || providerNetwork === 'AIRTELTIGO_BIGTIME') {
    return 'airteltigo';
  }
  return null;
}

function parsePackageSizeGb(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/,/g, '');
  const match = normalized.match(/^(\d+(?:\.\d+)?)\s*(gb|g|mb)?$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] || 'gb').toLowerCase();
  return unit === 'mb' ? amount / 1024 : amount;
}

function packageSizeGb(pkg: Record<string, unknown>): number | null {
  for (const field of ['volume_gb', 'volumeGb', 'size', 'size_gb', 'bundle_size', 'volume']) {
    const parsed = parsePackageSizeGb(pkg[field]);
    if (parsed !== null) return parsed;
  }
  for (const field of ['volume_mb', 'data_volume_mb', 'size_mb']) {
    const amount = Number(pkg[field]);
    if (Number.isFinite(amount) && amount > 0) return amount / 1024;
  }
  return null;
}

/**
 * Lists available GrandTech packages via `action: "getPackages"`.
 * Uses `price` directly in GHS (the actual wallet debit amount per spec).
 */
export async function fetchGrandTechPackages(): Promise<GrandTechPackage[]> {
  const res = await grandtechGetPackages();
  if (!res.ok) {
    console.error('GrandTech getPackages failed:', { status: res.status, code: res.code, error: res.error });
    throw new Error(res.error || 'Unable to fetch the GrandTech data bundle catalog.');
  }

  const rows = extractArrayRows(res.payload, ['packages', 'payload', 'data', 'items']);
  return rows
    .map((pkg) => {
      const providerNetwork = normalizeDataNetwork(String(pkg.network ?? pkg.network_name ?? pkg.operator ?? ''));
      const priceGhs = Number(pkg.price);
      const basePrice = Number(pkg.base_price);
      const sizeGb = packageSizeGb(pkg);
      const id = pkg.id !== undefined && pkg.id !== null ? String(pkg.id).trim() : '';
      if (!id || !providerNetwork || !Number.isFinite(priceGhs) || priceGhs < 0 || sizeGb === null) {
        return null;
      }
      const sales = pkg.sales === null || pkg.sales === undefined
        ? null
        : (Number.isFinite(Number(pkg.sales)) ? Number(pkg.sales) : null);
      const limit = pkg.limit === null || pkg.limit === undefined
        ? null
        : (Number.isFinite(Number(pkg.limit)) ? Number(pkg.limit) : null);
      const explicitlyUnavailable = pkg.active === false || pkg.is_active === false || pkg.available === false || pkg.in_stock === false;
      const cappedOut = limit !== null && sales !== null && limit > 0 && sales >= limit;
      return {
        id,
        name: pkg.name ? String(pkg.name) : undefined,
        sizeGb,
        priceGhs: Math.round(priceGhs * 100) / 100,
        basePriceGhs: Number.isFinite(basePrice) && basePrice >= 0 ? Math.round(basePrice * 100) / 100 : undefined,
        validity: pkg.validity ? String(pkg.validity) : null,
        providerNetwork,
        network: catalogNetworkForProvider(providerNetwork) || providerNetwork.toLowerCase(),
        sales,
        limit,
        soldOut: explicitlyUnavailable || cappedOut,
      } satisfies GrandTechPackage;
    })
    .filter((pkg): pkg is GrandTechPackage => pkg !== null);
}

/**
 * Finds the lowest-cost available GrandTech package for a network + volume,
 * or null when the provider cannot deliver it.
 */
export async function resolveGrandTechPackage(
  networkType: string,
  volumeInMB: number,
): Promise<GrandTechPackage | null> {
  const packages = await fetchGrandTechPackages();
  const wantedCatalogNetwork = catalogNetworkForProvider(networkType);
  const wantedNormalized = normalizeDataNetwork(networkType);
  const sizeGb = volumeInMB / 1024;

  const matches = packages
    .filter((pkg) => {
      if (pkg.soldOut) return false;
      if (Math.abs(pkg.sizeGb - sizeGb) >= 0.000001) return false;
      if (pkg.providerNetwork === wantedNormalized) return true;
      return wantedCatalogNetwork !== null && pkg.network === wantedCatalogNetwork;
    })
    .sort((a, b) => a.priceGhs - b.priceGhs);

  return matches[0] ?? null;
}

/** Provider order status vocabulary, mapped onto our internal states. */
export type GrandTechOrderState = 'successful' | 'failed' | 'cancelled' | 'processing';

const SUCCESSFUL_STATES = new Set(['SUCCESSFUL', 'SUCCESS', 'COMPLETED', 'DELIVERED', 'FULFILLED', 'DONE', 'PASSED', 'PROCESSED', 'APPROVED', 'SENT']);
const FAILED_STATES = new Set(['FAILED', 'FAILURE', 'REJECTED', 'EXPIRED', 'DECLINED', 'ERROR', 'UNFULFILLED']);
const CANCELLED_STATES = new Set(['CANCELLED', 'CANCELED']);

export function mapGrandTechOrderState(status: string): GrandTechOrderState {
  const normalized = String(status || '').trim().toUpperCase();
  if (SUCCESSFUL_STATES.has(normalized)) return 'successful';
  if (CANCELLED_STATES.has(normalized)) return 'cancelled';
  if (FAILED_STATES.has(normalized)) return 'failed';
  if (/\b(FAILED|FAILURE|REJECTED|DECLINED|EXPIRED|UNFULFILLED|ERROR)\b/.test(normalized)) return 'failed';
  if (/\b(CANCELLED|CANCELED)\b/.test(normalized)) return 'cancelled';
  if (/\b(SUCCESSFUL|COMPLETED|DELIVERED|FULFILLED|DONE|APPROVED|PROCESSED|SENT)\b/.test(normalized)) return 'successful';
  return 'processing';
}

function resolveGrandTechMatchState(match: Record<string, unknown>): { state: GrandTechOrderState; status: string; createdAt: string | null } {
  const packages = Array.isArray(match.packages) ? match.packages as Record<string, unknown>[] : [];
  const packageStatuses = packages.map((p) => extractGrandTechStatus(p)).filter(Boolean);
  const orderRawStatus = extractGrandTechStatus(match);
  const orderState = orderRawStatus ? mapGrandTechOrderState(orderRawStatus) : null;

  let state: GrandTechOrderState = 'processing';
  if (orderState === 'successful') {
    state = 'successful';
  } else if (orderState === 'failed') {
    state = 'failed';
  } else if (orderState === 'cancelled') {
    state = 'cancelled';
  } else if (packageStatuses.length && packageStatuses.every((s) => mapGrandTechOrderState(s) === 'successful')) {
    state = 'successful';
  } else if (packageStatuses.length && packageStatuses.every((s) => mapGrandTechOrderState(s) === 'failed')) {
    state = 'failed';
  } else if (packageStatuses.length && packageStatuses.some((s) => mapGrandTechOrderState(s) === 'successful') && !packageStatuses.some((s) => mapGrandTechOrderState(s) === 'failed')) {
    state = 'successful';
  }

  const statusLabel = state === 'failed'
    ? 'FAILED'
    : state === 'cancelled'
      ? 'CANCELLED'
      : state === 'successful' && (!orderRawStatus || mapGrandTechOrderState(orderRawStatus) === 'processing')
        ? 'COMPLETED'
        : orderRawStatus || packageStatuses.join(',') || 'UNKNOWN';
  return {
    state,
    status: statusLabel,
    createdAt: (match.createdAt ?? match.created_at) ? String(match.createdAt ?? match.created_at) : null,
  };
}

/**
 * Checks live status of a GrandTech order via `getOrderStatus` (by `code` then
 * `orderId`), falling back to an exact-match scan of `listOrders` (max 200).
 */
export async function fetchGrandTechOrderStatus(
  providerOrderId: string,
): Promise<{ state: GrandTechOrderState; status: string; createdAt: string | null; payload?: Record<string, unknown> } | null> {
  const lookup = String(providerOrderId || '').trim();
  if (!lookup) return null;

  // 1. Direct lookup by code
  const byCode = await grandtechGetOrderStatus({ code: lookup });
  if (byCode.ok) {
    const match = findGrandTechOrderById(byCode.payload, lookup)
      || recordValue(byCode.payload.order)
      || (extractGrandTechStatus(byCode.payload) ? byCode.payload : null);
    if (match) {
      return { ...resolveGrandTechMatchState(match), payload: sanitizeGrandTechPayload(byCode.payload) };
    }
  }

  // 2. Direct lookup by orderId (skip only if auth/suspended/rate-limited)
  if (byCode.code !== 'auth' && byCode.code !== 'suspended' && byCode.code !== 'rate_limited') {
    const byId = await grandtechGetOrderStatus({ orderId: lookup });
    if (byId.ok) {
      const match = findGrandTechOrderById(byId.payload, lookup)
        || recordValue(byId.payload.order)
        || (extractGrandTechStatus(byId.payload) ? byId.payload : null);
      if (match) {
        return { ...resolveGrandTechMatchState(match), payload: sanitizeGrandTechPayload(byId.payload) };
      }
    }
  }

  // 3. Exact-match scan of recent orders (limit max 200 per spec)
  const listRes = await grandtechListOrders(200);
  if (listRes.ok) {
    const rows = extractArrayRows(listRes.payload, ['orders', 'payload', 'data', 'items']);
    const match = rows.find((row) => rowIdentifiers(row).includes(lookup));
    if (match) {
      return { ...resolveGrandTechMatchState(match), payload: sanitizeGrandTechPayload(match) };
    }
  }

  return null;
}

/**
 * Recovers a legacy GrandTech order ID when our row predates provider_order_id.
 * Only matches strictly on recipient phone, network, volume (GB), and time window.
 */
export async function findGrandTechOrderId(
  networkType: string,
  volumeInMB: number,
  phone: string,
  createdAt: string,
): Promise<string | null> {
  const wantedPhone = String(phone || '').replace(/\D/g, '');
  const wantedNetwork = toGrandTechNetwork(networkType).toUpperCase();
  const wantedSize = Number(volumeInMB) / 1024;
  const wantedTime = Date.parse(createdAt);
  if (!wantedPhone || !wantedNetwork || !Number.isFinite(wantedSize)) return null;

  const listRes = await grandtechListOrders(200);
  if (!listRes.ok) return null;

  const rows = extractArrayRows(listRes.payload, ['orders', 'payload', 'data', 'items']);
  let best: { id: string; distance: number } | null = null;
  for (const row of rows) {
    const rowPhone = String(row.recipientNumber ?? row.recipient_number ?? row.phone ?? '').replace(/\D/g, '');
    const rowNetwork = toGrandTechNetwork(String(row.network ?? '')).toUpperCase();
    const rowSize = packageSizeGb(row);
    const rowTime = Date.parse(String(row.createdAt ?? row.created_at ?? ''));
    const distance = Number.isFinite(wantedTime) && Number.isFinite(rowTime)
      ? Math.abs(wantedTime - rowTime)
      : Number.POSITIVE_INFINITY;
    if (
      rowPhone !== wantedPhone ||
      rowNetwork !== wantedNetwork ||
      rowSize === null ||
      Math.abs(rowSize - wantedSize) >= 0.000001 ||
      distance > 15 * 60_000
    ) continue;
    const id = extractGrandTechCode(row) || extractGrandTechOrderId(row);
    if (id && (!best || distance < best.distance)) best = { id, distance };
  }
  return best?.id ?? null;
}

/**
 * Checks the GrandTech reseller wallet balance before submitting an order.
 */
export async function checkGrandTechBalance() {
  return await grandtechGetBalance();
}

/**
 * Places a single GrandTech order (`action: "placeOrder"`).
 * Per spec: checks `getBalance` first and passes a stable `request_id`.
 * Never throws on provider rejection and never auto-retries on unknown outcome.
 */
export async function buyGrandTechPackage(
  packageId: string,
  phone: string,
  networkType: string,
  options: GrandTechBuyOptions = {},
): Promise<GrandTechBuyResult> {
  try {
    let volumeGb = Number(options.volumeGb);
    let expectedPriceGhs = Number(options.expectedPriceGhs);

    // Resolve live volume/price from getPackages if caller didn't supply them.
    if (!Number.isFinite(volumeGb) || volumeGb <= 0 || !Number.isFinite(expectedPriceGhs) || expectedPriceGhs <= 0) {
      const packages = await fetchGrandTechPackages();
      const matched = packages.find((pkg) => pkg.id === packageId);
      if (!matched || matched.soldOut) {
        return {
          success: false,
          payload: { error: 'Requested GrandTech package is no longer available.' },
          failureReason: 'Requested GrandTech package is no longer available.',
        };
      }
      if (!Number.isFinite(volumeGb) || volumeGb <= 0) volumeGb = matched.sizeGb;
      if (!Number.isFinite(expectedPriceGhs) || expectedPriceGhs <= 0) expectedPriceGhs = matched.priceGhs;
    }

    // Spec requirement: use getBalance before submitting orders.
    const balanceRes = await grandtechGetBalance();
    if (!balanceRes.ok) {
      return {
        success: false,
        payload: { error: balanceRes.error, code: balanceRes.code },
        failureReason: balanceRes.error || 'Unable to verify GrandTech wallet balance before placing order.',
      };
    }
    const availableBalance = Number(balanceRes.payload?.balance);
    if (balanceRes.payload?.status && String(balanceRes.payload.status).toLowerCase() !== 'active') {
      return {
        success: false,
        payload: { status: balanceRes.payload.status },
        failureReason: 'GrandTech agent account is not active.',
      };
    }
    if (!Number.isFinite(availableBalance) || availableBalance < expectedPriceGhs) {
      return {
        success: false,
        payload: { code: 'insufficient_balance', balance: availableBalance, required: expectedPriceGhs },
        failureReason: 'Insufficient GrandTech wallet balance to fulfil this order.',
      };
    }

    const requestId = String(options.requestId || '').trim() || `DATA-${crypto.randomUUID()}`;
    const orderRes = await grandtechPlaceOrder({
      requestId,
      recipientNumber: phone,
      network: toGrandTechNetwork(networkType),
      volumeGb,
      customerName: options.customerName,
      paymentMethod: options.paymentMethod,
    });

    const cleanPayload = sanitizeGrandTechPayload(orderRes.payload);
    if (!orderRes.ok) {
      return {
        success: false,
        payload: { ...cleanPayload, request_id: requestId, code_type: orderRes.code },
        failureReason: orderRes.error || 'The data provider declined the order.',
      };
    }

    const code = extractGrandTechCode(orderRes.payload);
    const orderId = code || extractGrandTechOrderId(orderRes.payload);
    const rawPrice = Number(orderRes.payload.price ?? orderRes.payload.totalPrice ?? orderRes.payload.total_price ?? expectedPriceGhs);
    return {
      success: true,
      orderId,
      code,
      totalPrice: Number.isFinite(rawPrice) ? rawPrice : undefined,
      payload: { ...cleanPayload, request_id: requestId },
    };
  } catch (err) {
    return {
      success: false,
      payload: { error: err instanceof Error ? err.message : String(err) },
      failureReason: err instanceof Error ? err.message : 'Network error connecting to the data provider.',
    };
  }
}

/**
 * Places up to 100 GrandTech orders in a single batch (`action: "placeBatch"`).
 * Uses one shared `request_id` and checks balance/account status first.
 */
export async function buyGrandTechBatch(
  requestId: string,
  orders: GrandTechBatchOrderItem[],
): Promise<{ success: boolean; batchId?: string; payload: Record<string, unknown>; failureReason?: string }> {
  const balanceRes = await grandtechGetBalance();
  if (!balanceRes.ok) {
    return {
      success: false,
      payload: { error: balanceRes.error, code: balanceRes.code },
      failureReason: balanceRes.error || 'Unable to verify GrandTech wallet balance before submitting batch.',
    };
  }
  if (balanceRes.payload?.status && String(balanceRes.payload.status).toLowerCase() !== 'active') {
    return {
      success: false,
      payload: { status: balanceRes.payload.status },
      failureReason: 'GrandTech agent account is not active.',
    };
  }

  const res = await grandtechPlaceBatch({ requestId, orders });
  const cleanPayload = sanitizeGrandTechPayload(res.payload);
  if (!res.ok) {
    return {
      success: false,
      payload: { ...cleanPayload, request_id: requestId, code_type: res.code },
      failureReason: res.error || 'Batch order request was declined by GrandTech.',
    };
  }
  const batchId = cleanPayload.batch_id ? String(cleanPayload.batch_id) : undefined;
  return {
    success: true,
    batchId,
    payload: { ...cleanPayload, request_id: requestId },
  };
}
