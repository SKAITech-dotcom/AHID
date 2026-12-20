/**
 * Data Bundle Provider Integration for Skaitech Ghana
 * Provider: GrandTechHub Reseller API
 *
 * Catalog:  GET  https://backend.grandtechub.cloud/api/packages
 *             - payload: [{ id, size, network, price, type }]
 *             - `size` is in GB, `price` is in pesewas (400 => GHS 4.00)
 *             - `network` is one of MTN, TELECEL, AIRTELTIGO_ISHARE,
 *               AIRTELTIGO_BIGTIME, or legacy AIRTELTIGO
 * Purchase: POST https://backend.grandtechub.cloud/api/orders
 *             - body: { packages: [{ network, packageId, phone }] }
 *             - auth: x-api-key: <GRANDTECH_API_KEY>
 *
 * Orders are accepted asynchronously: a 201 means the provider took the order
 * and reserved the balance, not that the bundle has already landed. The
 * provider can POST a status update to the `callback` we send with the order.
 */

import { grandtechApiKey } from './afaProvider.ts';

const GRANDTECH_DEFAULT_BASE = 'https://backend.grandtechub.cloud';

export interface GrandTechPackage {
  id: string;
  sizeGb: number;
  priceGhs: number;
  providerNetwork: string;
  network: string;
  /** Units already sold, or null when the provider does not track it. */
  sales: number | null;
  /** Sales cap, or null when unlimited. */
  limit: number | null;
  /**
   * True when the package exists but has hit its sales cap. The order endpoint
   * still accepts these, so relying on acceptance to detect them means
   * charging customers for bundles that never arrive.
   */
  soldOut: boolean;
}

export interface GrandTechBuyResult {
  success: boolean;
  orderId?: string;
  totalPrice?: number;
  payload: Record<string, unknown>;
  failureReason?: string;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** GrandTech has returned order data both at the root and inside payload/data. */
function nestedOrderContainers(source: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [source];
  for (const key of ['payload', 'data', 'result', 'order']) {
    const nested = recordValue(source[key]);
    if (nested) containers.push(nested);
    const deeper = nested ? recordValue(nested.payload) || recordValue(nested.data) : null;
    if (deeper) containers.push(deeper);
  }
  return containers;
}

function extractGrandTechOrderId(payload: Record<string, unknown> | null | undefined): string | undefined {
  const source = recordValue(payload);
  if (!source) return undefined;
  for (const container of nestedOrderContainers(source)) {
    for (const key of ['orderId', 'order_id', 'providerOrderId']) {
      const value = container[key];
      if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
    }
  }
  return undefined;
}

/** Locate one exact order even when the provider wraps the response in an array. */
function findGrandTechOrderById(value: unknown, providerOrderId: string): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findGrandTechOrderById(item, providerOrderId);
      if (found) return found;
    }
    return null;
  }
  const record = recordValue(value);
  if (!record) return null;
  // Do not use extractGrandTechOrderId here: it intentionally searches nested
  // payloads, but a response wrapper can contain the real orderId while having
  // no status/packages of its own. Returning that wrapper loses the provider's
  // actual delivery state. Match only IDs owned by this object, then recurse.
  const directId = ['orderId', 'order_id', 'providerOrderId']
    .map((key) => record[key])
    .find((candidate) => candidate !== undefined && candidate !== null && String(candidate).trim());
  const exactId = directId !== undefined
    ? String(directId).trim()
    : record.id !== undefined ? String(record.id).trim() : '';
  if (exactId === String(providerOrderId)) return record;
  for (const key of ['payload', 'data', 'result', 'order', 'orders']) {
    const found = findGrandTechOrderById(record[key], providerOrderId);
    if (found) return found;
  }
  return null;
}

/** GrandTech has used several names for the delivery state over time. */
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

/**
 * Strips everything we do not need out of a provider response before it is
 * logged or written to the database.
 *
 * The GrandTechHub order endpoint echoes the reseller account itself back in an
 * `identity` object, which includes the API key and a password hash. Persisting
 * or logging the raw response would copy those secrets into every row of
 * public_data_orders / agent_data_orders, so only known-safe fields are kept.
 */
export function sanitizeGrandTechPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const source = payload && typeof payload === 'object' ? payload : {};
  const safe: Record<string, unknown> = {};

  const orderId = extractGrandTechOrderId(source);
  if (orderId) safe.orderId = orderId;

  for (const key of ['orderId', 'totalPrice', 'status', 'createdAt', 'message', 'error']) {
    const value = source[key];
    if (value !== undefined && value !== null) safe[key] = value;
  }

  if (Array.isArray(source.packages)) {
    safe.packages = (source.packages as Record<string, unknown>[]).map((pkg) => {
      const entry: Record<string, unknown> = {};
      for (const key of ['network', 'packageId', 'size', 'price', 'status']) {
        const value = pkg?.[key];
        if (value !== undefined && value !== null) entry[key] = value;
      }
      return entry;
    });
  }

  return safe;
}

export function grandtechDataBaseUrl(): string {
  const explicit = Deno.env.get('GRANDTECH_DATA_URL');
  if (explicit) return explicit.replace(/\/+$/, '');
  return GRANDTECH_DEFAULT_BASE;
}

/**
 * GrandTechHub uses its own network codes. Note AIRTELTIGO_ISHARE (daily
 * bundle) and AIRTELTIGO_BIGTIME (monthly "BigTime") are separate products,
 * so a bare AIRTELTIGO is treated as the legacy code and is not auto-matched.
 */
const NETWORK_MAP: Record<string, string> = {
  mtn: 'MTN',
  mtn_data: 'MTN',
  mtn_prepaid: 'MTN',
  mtn_bundle: 'MTN',
  telecel: 'TELECEL',
  vodafone: 'TELECEL',
  airteltigo: 'AIRTELTIGO_ISHARE',
  airteltigo_ishare: 'AIRTELTIGO_ISHARE',
  at: 'AIRTELTIGO_ISHARE',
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
  if (key.startsWith('airtel') || key.startsWith('at')) return 'AIRTELTIGO_ISHARE';
  return key.toUpperCase();
}

export function catalogNetworkForProvider(networkType: string): 'mtn' | 'telecel' | 'airteltigo' | null {
  const providerNetwork = normalizeDataNetwork(networkType);
  if (providerNetwork === 'MTN') return 'mtn';
  if (providerNetwork === 'TELECEL') return 'telecel';
  if (providerNetwork === 'AIRTELTIGO_ISHARE' || providerNetwork === 'AIRTELTIGO_BIGTIME' || providerNetwork === 'AIRTELTIGO') return 'airteltigo';
  return null;
}

/**
 * Catalog responses have appeared with both numeric sizes and display strings
 * such as "1GB" / "1 GB". Normalize those representations without guessing a
 * different unit: bundles expressed in MB must be explicitly marked as MB.
 */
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
  for (const field of ['size', 'size_gb', 'bundle_size', 'volume_gb', 'volume']) {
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
 * Optional endpoint the provider POSTs order status updates to.
 *
 * Left unset by default: the provider's order-status callback payload is not
 * documented, so sending a URL we cannot yet handle would just produce 404s.
 * Set GRANDTECH_DATA_CALLBACK once the data-order-webhook function exists.
 */
export function grandtechOrderCallbackUrl(): string | null {
  const explicit = Deno.env.get('GRANDTECH_DATA_CALLBACK');
  return explicit ? explicit : null;
}

/**
 * Lists the packages the GrandTechHub account is allowed to sell. These IDs are
 * what the order endpoint validates against, so the catalog here is also the
 * guard against offering a size the provider cannot actually deliver.
 */
export async function fetchGrandTechPackages(): Promise<GrandTechPackage[]> {
  const response = await fetch(`${grandtechDataBaseUrl()}/api/packages`, {
    headers: {
      'x-api-key': grandtechApiKey(),
      Accept: 'application/json',
    },
  });

  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || !Array.isArray(payload?.payload)) {
    console.error('GrandTechHub catalog fetch failed:', payload);
    throw new Error('Unable to fetch the data bundle catalog.');
  }

  return (payload.payload as Record<string, unknown>[])
    .map((pkg) => {
      const providerNetwork = normalizeDataNetwork(String(pkg.network ?? pkg.network_name ?? pkg.network_type ?? pkg.operator ?? ''));
      const priceGhs = Number(pkg.price ?? pkg.amount ?? pkg.cost) / 100;
      const sizeGb = packageSizeGb(pkg);
      if (!pkg.id || !providerNetwork || !Number.isFinite(priceGhs) || sizeGb === null) {
        return null;
      }
      // Number(null) is 0, so null has to be ruled out before coercing or every
      // uncapped package would look like it had hit a limit of zero.
      const sales = pkg.sales === null || pkg.sales === undefined
        ? null
        : (Number.isFinite(Number(pkg.sales)) ? Number(pkg.sales) : null);
      const limit = pkg.limit === null || pkg.limit === undefined
        ? null
        : (Number.isFinite(Number(pkg.limit)) ? Number(pkg.limit) : null);
      const limitNum = limit === null ? null : Number(limit);
      const salesNum = sales === null ? null : Number(sales);
      const soldOut = limitNum !== null && salesNum !== null && limitNum > 0 && salesNum >= limitNum;
      return {
        id: String(pkg.id),
        sizeGb,
        priceGhs: Math.round(priceGhs * 100) / 100,
        providerNetwork,
        network: catalogNetworkForProvider(providerNetwork) || providerNetwork.toLowerCase(),
        sales,
        limit,
        soldOut,
      } satisfies GrandTechPackage;
    })
    .filter((pkg): pkg is GrandTechPackage => pkg !== null);
}

/**
 * Finds the provider package for a network + volume, or null when the provider
 * cannot actually deliver it - either because the size does not exist or
 * because it has hit its sales cap. A null result must abort the order and
 * refund the wallet.
 */
export async function resolveGrandTechPackage(
  networkType: string,
  volumeInMB: number,
): Promise<GrandTechPackage | null> {
  const packages = await fetchGrandTechPackages();
  const providerNetwork = normalizeDataNetwork(networkType);
  const sizeGb = volumeInMB / 1024;

  const matches = packages
    .filter((pkg) => pkg.providerNetwork === providerNetwork && Math.abs(pkg.sizeGb - sizeGb) < 0.000001 && !pkg.soldOut)
    .sort((a, b) => a.priceGhs - b.priceGhs);

  return matches[0] ?? null;
}

/** Provider order status vocabulary, mapped onto our own states. */
export type GrandTechOrderState = 'successful' | 'failed' | 'cancelled' | 'processing';

const SUCCESSFUL_STATES = new Set(['SUCCESSFUL', 'SUCCESS', 'COMPLETED', 'DELIVERED', 'FULFILLED', 'DONE', 'PASSED', 'PROCESSED', 'APPROVED', 'SENT']);
const FAILED_STATES = new Set(['FAILED', 'FAILURE', 'REJECTED', 'EXPIRED', 'DECLINED', 'ERROR', 'UNFULFILLED']);
const CANCELLED_STATES = new Set(['CANCELLED', 'CANCELED']);

export function mapGrandTechOrderState(status: string): GrandTechOrderState {
  const normalized = String(status || '').trim().toUpperCase();
  if (SUCCESSFUL_STATES.has(normalized)) return 'successful';
  if (CANCELLED_STATES.has(normalized)) return 'cancelled';
  if (FAILED_STATES.has(normalized)) return 'failed';
  // GrandTech can return descriptive status text instead of one enum value.
  // Only classify explicit terminal words; unknown/provider-unavailable text
  // remains processing so a temporary API response cannot trigger a refund.
  if (/\b(FAILED|FAILURE|REJECTED|DECLINED|EXPIRED|UNFULFILLED|ERROR)\b/.test(normalized)) return 'failed';
  if (/\b(CANCELLED|CANCELED)\b/.test(normalized)) return 'cancelled';
  if (/\b(SUCCESSFUL|COMPLETED|DELIVERED|FULFILLED|DONE|APPROVED|PROCESSED|SENT)\b/.test(normalized)) return 'successful';
  return 'processing';
}

function resolveGrandTechMatchState(match: Record<string, unknown>): { state: GrandTechOrderState; status: string; createdAt: string | null } {
  const packages = Array.isArray(match.packages) ? match.packages as Record<string, unknown>[] : [];
  const packageStatuses = packages.map((p) => extractGrandTechStatus(p));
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

  // A wrapper/order-level status can remain PROCESSING while its package has
  // already reached a terminal state. Never let that stale parent label hide
  // the package result that determines settlement.
  const statusLabel = state === 'failed'
    ? 'FAILED'
    : state === 'cancelled'
      ? 'CANCELLED'
      : state === 'successful' && (!orderRawStatus || mapGrandTechOrderState(orderRawStatus) === 'processing')
        ? 'DELIVERED'
        : orderRawStatus || packageStatuses.join(',') || 'UNKNOWN';
  return {
    state,
    status: statusLabel,
    createdAt: match.createdAt ? String(match.createdAt) : null,
  };
}

/**
 * Reads the live status of a provider order. Checks direct order endpoint,
 * search parameter, and paginated order history against GrandTech.
 */
export async function fetchGrandTechOrderStatus(
  providerOrderId: string,
): Promise<{ state: GrandTechOrderState; status: string; createdAt: string | null; payload?: Record<string, unknown> } | null> {
  if (!providerOrderId) return null;

  const baseUrl = grandtechDataBaseUrl();
  const apiKey = grandtechApiKey();
  const headers = { 'x-api-key': apiKey, Accept: 'application/json' };

  // 1. Direct order lookup
  try {
    const singleRes = await fetch(`${baseUrl}/api/orders/${encodeURIComponent(providerOrderId)}`, { headers });
    if (singleRes.ok) {
      const singleJson = await singleRes.json().catch(() => ({}));
      const candidate = findGrandTechOrderById(singleJson, providerOrderId);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return { ...resolveGrandTechMatchState(candidate as Record<string, unknown>), payload: singleJson as Record<string, unknown> };
      }
    }
  } catch (_e) {
    // Continue to search endpoint
  }

  // 2. Filtered search lookup
  try {
    const searchRes = await fetch(`${baseUrl}/api/orders?search=${encodeURIComponent(providerOrderId)}`, { headers });
    if (searchRes.ok) {
      const searchJson = await searchRes.json().catch(() => ({}));
      const rows = Array.isArray(searchJson?.payload) ? searchJson.payload : Array.isArray(searchJson?.data) ? searchJson.data : null;
      if (rows && rows.length) {
        // A search response is a list. Never use rows[0] when the provider did
        // not return our exact order; that can report another customer's status.
        const found = rows.find((o: Record<string, unknown>) =>
          String(extractGrandTechOrderId(o) ?? o.id ?? '') === String(providerOrderId),
        );
        if (found) return { ...resolveGrandTechMatchState(found as Record<string, unknown>), payload: searchJson as Record<string, unknown> };
      }
    }
  } catch (_e) {
    // Continue to pagination
  }

  // 3. Walk recent order pages (up to 10 pages)
  let url = `${baseUrl}/api/orders`;
  for (let page = 1; page <= 10; page += 1) {
    try {
      const response = await fetch(`${url}?page=${page}&limit=100`, { headers });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok || !Array.isArray(payload?.payload)) break;

      const orders = payload.payload as Record<string, unknown>[];
      const match = orders.find((o) => String(extractGrandTechOrderId(o) ?? o.id ?? '') === String(providerOrderId));
      if (match) {
        return { ...resolveGrandTechMatchState(match), payload };
      }

      const totalPages = Number(payload.totalPages ?? 1);
      if (!Number.isFinite(totalPages) || page >= totalPages) break;
    } catch (_e) {
      break;
    }
  }

  return null;
}

/**
 * Finds a legacy GrandTech order when our database predates provider_order_id.
 * Matching is deliberately strict so a history scan can never attach another
 * customer's order merely because it was the first row returned.
 */
export async function findGrandTechOrderId(
  networkType: string,
  volumeInMB: number,
  phone: string,
  createdAt: string,
): Promise<string | null> {
  const wantedPhone = String(phone || '').replace(/\D/g, '');
  const wantedNetwork = normalizeDataNetwork(networkType);
  const wantedSize = Number(volumeInMB) / 1024;
  const wantedTime = Date.parse(createdAt);
  if (!wantedPhone || !wantedNetwork || !Number.isFinite(wantedSize)) return null;

  const headers = { 'x-api-key': grandtechApiKey(), Accept: 'application/json' };
  const baseUrl = grandtechDataBaseUrl();
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`${baseUrl}/api/orders?page=${page}&limit=100`, { headers });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || !Array.isArray(payload.payload)) break;

    let best: { id: string; distance: number } | null = null;
    for (const rowValue of payload.payload as unknown[]) {
      const row = recordValue(rowValue);
      if (!row) continue;
      const pkg = Array.isArray(row.packages) && recordValue(row.packages[0]) ? recordValue(row.packages[0])! : {};
      const rowPhone = String(pkg.phone ?? row.phone ?? row.recipientPhone ?? '').replace(/\D/g, '');
      const rowNetwork = normalizeDataNetwork(String(pkg.network ?? row.network ?? ''));
      const rowSize = Number(pkg.size ?? row.size);
      const rowTime = Date.parse(String(pkg.createdAt ?? row.createdAt ?? ''));
      const distance = Number.isFinite(wantedTime) && Number.isFinite(rowTime)
        ? Math.abs(wantedTime - rowTime)
        : Number.POSITIVE_INFINITY;
      if (rowPhone !== wantedPhone || rowNetwork !== wantedNetwork || !Number.isFinite(rowSize) || Math.abs(rowSize - wantedSize) >= 0.000001 || distance > 15 * 60_000) continue;
      const id = extractGrandTechOrderId(row);
      if (id && (!best || distance < best.distance)) best = { id, distance };
    }
    if (best) return best.id;

    const totalPages = Number(payload.totalPages ?? 1);
    if (!Number.isFinite(totalPages) || page >= totalPages) break;
  }
  return null;
}

/**
 * Places the order. Never throws on a provider rejection: the caller refunds the
 * wallet when this reports failure.
 */
export async function buyGrandTechPackage(
  packageId: string,
  phone: string,
  networkType: string,
): Promise<GrandTechBuyResult> {
  try {
    const callback = grandtechOrderCallbackUrl();
    const response = await fetch(`${grandtechDataBaseUrl()}/api/orders`, {
      method: 'POST',
      headers: {
        'x-api-key': grandtechApiKey(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        packages: [{
          // The provider resolves the packageId within this network, so it has
          // to be the network the package actually belongs to.
          network: normalizeDataNetwork(networkType),
          packageId,
          phone,
          ...(callback ? { callback } : {}),
          clientReference: `DATA-${Date.now()}`,
        }],
      }),
    });

    const payload = await response.json().catch(() => ({
      raw: 'Invalid provider response',
    })) as Record<string, unknown>;

    const success = response.ok;
    const orderId = extractGrandTechOrderId(payload);
    return {
      success,
      orderId,
      totalPrice: Number.isFinite(Number(payload.totalPrice))
        ? Number(payload.totalPrice)
        : undefined,
      payload: sanitizeGrandTechPayload(payload),
      failureReason: success
        ? undefined
        : String(payload.message || payload.error || 'The data provider declined the order.'),
    };
  } catch (err) {
    return {
      success: false,
      payload: { error: String(err) },
      failureReason: err instanceof Error ? err.message : 'Network error connecting to the data provider.',
    };
  }
}
