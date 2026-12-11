/**
 * Data Bundle Provider Integration for Skaitech Ghana
 * Provider: Swift Vendux Reseller API
 *
 * Catalog:  GET  https://swiftvendux.com/api/v1/developer/v1/packages/?network=mtn|telecel|at
 * Purchase: POST https://swiftvendux.com/api/v1/developer/v1/buy/
 *             - body: { package_id, phone, reference }
 *             - auth: Authorization: Bearer <SWIFTVENDUX_API_KEY>
 *
 * Both paths were probed live against the provider. The catalog path only
 * exists with its trailing slash (401 without a key; the un-slashed form is a
 * 301 redirect), and the purchase path is `/v1/buy/`. The old `/buy-data/`
 * path returns HTTP 404, which is why every Swift-fulfilled bundle failed to
 * resolve or buy.
 */

export interface SwiftPackage {
  id: string;
  package_id?: string;
  name: string;
  network: string;
  price: string | number;
  validity?: string;
  category?: string;
  raw?: Record<string, unknown>;
}

export interface SwiftBuyResult {
  success: boolean;
  /** The reference sent to Swift's status endpoint. */
  reference?: string;
  orderId?: string;
  status?: string;
  amount?: number;
  payload: Record<string, unknown>;
  failureReason?: string;
}

const SWIFT_BASE_URL = 'https://swiftvendux.com/api/v1/developer';
const SWIFT_STATUS_BASE_URL = 'https://swiftvendux.com/api/v1';
// The provider is a Django/DRF app behind nginx and only serves the versioned
// resource at its trailing slash; the un-slashed form 301-redirects. fetch
// follows that redirect, but a redirect is one more place the Authorization
// header can be dropped, so the canonical URL is used directly.
const SWIFT_CATALOG_PATH = '/v1/packages/';
const SWIFT_PURCHASE_PATH = '/v1/buy/';

function swiftApiKey() {
  const key = Deno.env.get('SWIFTVENDUX_API_KEY')?.trim().replace(/^Bearer\s+/i, '');
  if (!key) throw new Error('Swift data provider API key is not configured.');
  return key;
}

function normalizeNetwork(networkType: string): string {
  const raw = String(networkType || '').trim().toLowerCase();
  const key = raw.replace(/[\s_-]/g, '');
  // Swift has returned MTN as both `mtn` and product labels such as
  // `mtn_data`/`mtn_prepaid`. Keep those provider labels on the same internal
  // network so every MTN tier can be resolved consistently.
  if (key === 'mtn' || key.startsWith('mtn')) return 'MTN';
  if (key === 'telecel' || key === 'vodafone' || key.startsWith('telecel')) return 'TELECEL';
  if (key === 'at' || key.startsWith('at') || key.includes('airteltigo') || key.includes('airtel')) return 'AIRTELTIGO';
  return raw.toUpperCase();
}

/** Normalize Swift's size label to the MB unit used by our sale catalog. */
export function swiftPackageVolumeInMB(packageName: unknown): number | null {
  const size = String(packageName || '').match(/(\d+(?:\.\d+)?)\s*(gb|g|mb)\b/i);
  if (!size) return null;
  const amount = Number(size[1]);
  const volumeInMB = Math.round(amount * (size[2].toLowerCase() === 'mb' ? 1 : 1024));
  return Number.isFinite(volumeInMB) && volumeInMB > 0 ? volumeInMB : null;
}

export function swiftPackageVolumeForRow(row: Record<string, unknown>): number | null {
  const namedFields = ['name', 'package_name', 'package', 'bundle_name', 'title', 'display_name', 'size', 'volume'];
  for (const field of namedFields) {
    const parsed = swiftPackageVolumeInMB(row[field]);
    if (parsed !== null) return parsed;
  }

  for (const field of ['size', 'volume']) {
    const amount = Number(row[field]);
    if (Number.isFinite(amount) && amount > 0) {
      // Swift's unlabelled size/volume values are GB; tolerate providers that
      // return the equivalent MB number as well.
      return Math.round(amount >= 1024 ? amount : amount * 1024);
    }
  }
  for (const field of ['size_gb', 'volume_gb', 'data_volume_gb']) {
    const amount = Number(row[field]);
    if (Number.isFinite(amount) && amount > 0) return Math.round(amount * 1024);
  }

  // Some Swift responses expose an explicit numeric MB field instead of a
  // display name. Do not treat an unlabelled number as MB unless the field
  // says so; `size: 5` is normally a 5GB package.
  for (const field of ['volume_mb', 'data_volume_mb', 'size_mb']) {
    const amount = Number(row[field]);
    if (Number.isFinite(amount) && amount > 0) return Math.round(amount);
  }
  return null;
}

function swiftCatalogNetworkCandidates(networkType: string): string[] {
  const normalized = normalizeNetwork(networkType);
  if (normalized === 'AIRTELTIGO') return ['at', 'airteltigo', 'AIRTELTIGO'];
  if (normalized === 'MTN') {
    // Swift has used both the short network slug and product-specific MTN
    // slugs. Try the aliases before treating a successful empty response as
    // an unavailable MTN catalogue.
    return ['mtn', 'MTN', 'mtn_data', 'mtn_bundle', 'mtn_prepaid', 'MTN_DATA', ''];
  }
  if (normalized === 'TELECEL') return ['telecel', 'TELECEL', 'vodafone'];
  throw new Error('Unsupported Swift catalog network.');
}

function inferNetworkFromPackageLabel(value: unknown): string | null {
  const match = String(value || '').match(/\b(mtn|telecel|vodafone|airteltigo|airtel\s*tigo|at)\b/i);
  if (!match) return null;
  const network = normalizeNetwork(match[1]);
  return ['MTN', 'TELECEL', 'AIRTELTIGO'].includes(network) ? network : null;
}

function packageRows(payload: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(payload)) return payload as Record<string, unknown>[];
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as Record<string, unknown>;
  const nestedData = body.data;
  if (nestedData && typeof nestedData === 'object' && !Array.isArray(nestedData)) {
    for (const field of ['packages', 'results', 'bundles', 'items']) {
      const nestedPackages = (nestedData as Record<string, unknown>)[field];
      if (Array.isArray(nestedPackages)) return nestedPackages as Record<string, unknown>[];
    }
  }
  for (const field of ['data', 'packages', 'results', 'bundles', 'items']) {
    if (Array.isArray(body[field])) return body[field] as Record<string, unknown>[];
  }
  return null;
}

async function fetchSwiftRows(networkType: string, apiKey: string): Promise<Record<string, unknown>[]> {
  let lastError: Error | null = null;
  let successfulResponse = false;
  const collectedRows: Record<string, unknown>[] = [];

  for (const requestedNetwork of swiftCatalogNetworkCandidates(networkType)) {
    const url = new URL(`${SWIFT_BASE_URL}${SWIFT_CATALOG_PATH}`);
    if (requestedNetwork) url.searchParams.set('network', requestedNetwork);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const contentType = response.headers.get('content-type') || '';
    const raw = await response.text();
    let payload: unknown = null;
    try { payload = JSON.parse(raw); } catch { payload = raw.slice(0, 300); }

    if (!response.ok) {
      lastError = new Error(`Swift package catalog request failed for ${requestedNetwork} (HTTP ${response.status}).`);
      console.error('Swift catalog request failed:', { network: requestedNetwork, status: response.status, contentType, payload });
      // Authentication failures will not be repaired by another network alias.
      if (response.status === 401 || response.status === 403) throw lastError;
      continue;
    }

    successfulResponse = true;
    const rows = packageRows(payload);
    if (!rows) {
      lastError = new Error(`Swift returned an unsupported package catalog response for ${requestedNetwork}.`);
      const responseKeys = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? Object.keys(payload)
        : [];
      console.error('Swift catalog response format was not recognized:', { network: requestedNetwork, contentType, responseKeys });
      continue;
    }

    collectedRows.push(...rows.map((row) => ({ ...row, _requestedNetwork: networkType })));
  }

  if (!successfulResponse && lastError) throw lastError;
  return collectedRows;
}

export async function fetchSwiftPackages(networkType?: string): Promise<SwiftPackage[]> {
  const networks = networkType
    ? [networkType]
    : ['mtn', 'telecel', 'at'];
  const apiKey = swiftApiKey();

  const results = await Promise.all(networks.map((network) => fetchSwiftRows(network, apiKey)));

  const packages = results.flat().map((row) => {
    const name = String(row.name ?? row.package_name ?? row.package ?? row.bundle_name ?? row.title ?? row.display_name ?? row.size ?? row.volume ?? '');
    const explicitNetwork = normalizeNetwork(String(row.network ?? row.network_name ?? row.network_type ?? row.operator ?? row.telco ?? ''));
    const network = ['MTN', 'TELECEL', 'AIRTELTIGO'].includes(explicitNetwork)
      ? explicitNetwork
      : inferNetworkFromPackageLabel(name) || normalizeNetwork(String(row._requestedNetwork ?? ''));
    return {
      ...row,
      id: String(row.package_id ?? row.packageId ?? row.id ?? row.uuid ?? row.package_uuid ?? ''),
      name,
      network,
      price: row.price ?? row.amount ?? row.cost ?? row.provider_cost ?? '',
      raw: row,
    } as SwiftPackage;
  }).filter((pkg) => {
    const row = pkg as unknown as Record<string, unknown>;
    const category = String(row.category ?? row.type ?? '').trim();
    const explicitlyNonData = /airtime|voice|sms|bill|utility|afa/i.test(category);
    return Boolean(pkg.id && pkg.name && pkg.network && Number.isFinite(Number(pkg.price)) && Number(pkg.price) > 0 &&
      !explicitlyNonData);
  });

  const unique = new Map<string, SwiftPackage>();
  for (const pkg of packages) {
    if (!unique.has(`${pkg.network}:${pkg.id}`)) unique.set(`${pkg.network}:${pkg.id}`, pkg);
  }
  return [...unique.values()];
}

/**
 * Resolve the cheapest Swift package whose name matches the requested
 * network + volume. Package names look like "1GB MTN", "5GB AT", etc.
 */
export async function resolveSwiftPackage(networkType: string, volumeInMB: number): Promise<SwiftPackage | null> {
  const packages = await fetchSwiftPackages(networkType);
  const network = normalizeNetwork(networkType);

  const matches = packages
    .filter((pkg) => {
      const packageNetwork = normalizeNetwork(pkg.network);
      return packageNetwork === network && swiftPackageVolumeForRow(pkg.raw || pkg) === volumeInMB;
    })
    .sort((a, b) => Number(a.price) - Number(b.price));

  if (!matches.length) {
    console.warn('No Swift package matched the requested network and volume:', {
      network: normalizeNetwork(networkType),
      volumeInMB,
      packageCount: packages.length,
      sample: packages.slice(0, 12).map(({ name, network, price }) => ({ name, network, price })),
    });
  }
  return matches[0] ?? null;
}

export async function buySwiftPackage(packageId: string, phone: string): Promise<SwiftBuyResult> {
  try {
    const reference = `SWIFT-${crypto.randomUUID()}`;
    const response = await fetch(`${SWIFT_BASE_URL}${SWIFT_PURCHASE_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${swiftApiKey()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ package_id: packageId, phone, reference }),
    });
    const payload = await response.json().catch(() => ({ raw: 'Invalid provider response' })) as Record<string, unknown>;
    const success = response.ok && payload.success === true;
    const orderId = payload.order_id ?? payload.orderId ?? payload.id;
    return {
      success,
      reference,
      orderId: orderId !== undefined && orderId !== null ? String(orderId) : undefined,
      status: payload.status ? String(payload.status) : undefined,
      amount: Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : undefined,
      payload,
      failureReason: success ? undefined : String(payload.message || payload.error || 'Swift declined the data order.'),
    };
  } catch (err) {
    return {
      success: false,
      payload: { error: String(err) },
      failureReason: err instanceof Error ? err.message : 'Network error connecting to the Swift provider.',
    };
  }
}

/** Provider status states for Swift */
export type SwiftOrderState = 'successful' | 'failed' | 'cancelled' | 'processing';

export function mapSwiftOrderState(rawStatus: string): { state: SwiftOrderState; status: string } {
  const norm = String(rawStatus || '').trim().toUpperCase();
  if (['DELIVERED', 'SUCCESSFUL', 'SUCCESS', 'COMPLETED', 'DONE', 'PASSED', 'PROCESSED', 'APPROVED', 'SENT'].includes(norm)) {
    return { state: 'successful', status: norm || 'DELIVERED' };
  }
  if (['FAILED', 'FAILURE', 'DECLINED', 'REJECTED', 'ERROR', 'UNFULFILLED'].includes(norm)) {
    return { state: 'failed', status: norm || 'FAILED' };
  }
  if (['CANCELLED', 'CANCELED'].includes(norm)) {
    return { state: 'cancelled', status: norm || 'CANCELLED' };
  }
  if (/\b(FAILED|FAILURE|DECLINED|REJECTED|ERROR|UNFULFILLED|EXPIRED)\b/.test(norm)) {
    return { state: 'failed', status: norm || 'FAILED' };
  }
  if (/\b(CANCELLED|CANCELED)\b/.test(norm)) {
    return { state: 'cancelled', status: norm || 'CANCELLED' };
  }
  if (/\b(DELIVERED|SUCCESSFUL|SUCCESS|COMPLETED|DONE|PASSED|PROCESSED|APPROVED|SENT)\b/.test(norm)) {
    return { state: 'successful', status: norm || 'SUCCESSFUL' };
  }
  return { state: 'processing', status: norm || 'PROCESSING' };
}

/**
 * Queries Swift Vendux API for the real live status of an order.
 */
export async function fetchSwiftOrderStatus(
  orderIdOrReference: string,
): Promise<{ state: SwiftOrderState; status: string; payload?: Record<string, unknown> } | null> {
  if (!orderIdOrReference) return null;
  const apiKey = swiftApiKey();

  const encoded = encodeURIComponent(orderIdOrReference);
  // This is Swift Vendux's documented status endpoint. Keep the older developer
  // paths as a compatibility fallback for orders created before the endpoint was
  // standardised.
  const candidateUrls = [
    `${SWIFT_STATUS_BASE_URL}/orders/${encoded}/`,
    `${SWIFT_STATUS_BASE_URL}/orders/${encoded}`,
    `${SWIFT_BASE_URL}/v1/status/?reference=${encoded}`,
    `${SWIFT_BASE_URL}/v1/status/?order_id=${encoded}`,
    `${SWIFT_BASE_URL}/v1/orders/?reference=${encoded}`,
    `${SWIFT_BASE_URL}/v1/orders/?search=${encoded}`,
    `${SWIFT_BASE_URL}/v1/orders/${encoded}/`,
    `${SWIFT_BASE_URL}/v1/status/${encoded}/`,
    `${SWIFT_BASE_URL}/v1/check-status/?reference=${encoded}`,
    `${SWIFT_BASE_URL}/v1/check-status/?order_id=${encoded}`,
  ];

  for (const urlStr of candidateUrls) {
    try {
      const response = await fetch(urlStr, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      });
      if (!response.ok) continue;

      const responseBody = await response.json().catch(() => ({})) as unknown;
      const payload = responseBody && typeof responseBody === 'object' && !Array.isArray(responseBody)
        ? responseBody as Record<string, unknown>
        : { data: responseBody };
      // Inspect nested order data before the wrapper. A root `success: true`
      // normally means the lookup request succeeded, not that delivery did.
      const candidates = [payload.order, payload.data, payload.result, payload.payload, payload]
        .filter((value): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value)));

      for (const candidate of candidates) {
        const rawStatus = candidate.status ?? candidate.order_status ?? candidate.delivery_status ?? candidate.state;
        if (typeof rawStatus === 'boolean') continue;
        if (rawStatus !== undefined && rawStatus !== null && String(rawStatus).trim() !== '') {
          const mapped = mapSwiftOrderState(String(rawStatus));
          return { ...mapped, payload };
        }
      }

      const rows = Array.isArray(responseBody)
        ? responseBody
        : Array.isArray(payload.data) ? payload.data
          : Array.isArray(payload.results) ? payload.results
            : [];
      const match = rows.find((row) => {
        if (!row || typeof row !== 'object') return false;
        const item = row as Record<string, unknown>;
        return String(item.order_id || item.reference || item.id || '') === orderIdOrReference;
      });
      // A list endpoint without an exact match is not a status for this order.
      if (match && typeof match === 'object') {
        const item = match as Record<string, unknown>;
        const rawStatus = item.status ?? item.order_status ?? item.delivery_status ?? item.state;
        if (rawStatus !== undefined && rawStatus !== null && String(rawStatus).trim() !== '') {
          const mapped = mapSwiftOrderState(String(rawStatus));
          return { ...mapped, payload: item };
        }
      }
    } catch (_err) {
      // Continue to next URL candidate
    }
  }

  return null;
}
