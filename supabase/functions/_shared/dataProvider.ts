/**
 * Data bundle provider facade. GrandTech fulfills MTN 1GB and Telecel 5GB;
 * Swift fulfills every other bundle. Package IDs and provider costs come from
 * the active provider-confirmed bundle catalog used by the storefront.
 */

import { buySwiftPackage, resolveSwiftPackage, fetchSwiftOrderStatus } from './swiftProvider.ts';
import {
  buyGrandTechPackage,
  fetchGrandTechOrderStatus,
  resolveGrandTechPackage,
  findGrandTechOrderId,
  type GrandTechOrderState,
} from './grandtechDataProvider.ts';
import { friendlyProviderMessage } from './providerMessages.ts';
import { bundleIdFor } from './dataCatalog.ts';
import { adminClient } from './supabase.ts';

export type DataProviderName = 'grandtech' | 'swift';

export interface ResolvedDataPackage {
  provider: DataProviderName;
  id: string;
  /** What the provider charges us, in GHS. Used for margin reporting. */
  costGhs: number;
  volumeGb?: number;
  raw: { id: string; price: string | number };
}

export interface DataBuyResult {
  success: boolean;
  /**
   * `'unknown'` when the bundle could not be resolved to any provider package,
   * so nothing was dispatched and no provider actually handled the order.
   */
  provider: DataProviderName | 'unknown';
  /** Provider-side reference used by Swift's `/api/v1/orders/{ref}/` status API. */
  providerReference?: string;
  orderId?: string;
  /** Mirrors the provider's own status wording where it gives us one. */
  status?: string;
  payload: Record<string, unknown>;
  failureReason?: string;
}

/** Safe default routing used until an admin selects a route in System Control. */
export function providerForBundle(networkType: string, volumeInMB: number): DataProviderName {
  const network = String(networkType || '').trim().toLowerCase();
  if ((network === 'mtn' && volumeInMB === 1024) ||
      (network === 'telecel' && volumeInMB === 5120)) return 'grandtech';
  return 'swift';
}

/**
 * Reads the system-wide route for this exact bundle. A missing route keeps the
 * historical default so older deployments remain safe while the migration is
 * being applied.
 */
export async function providerForBundleFromSystemControl(
  networkType: string,
  volumeInMB: number,
): Promise<DataProviderName> {
  const fallback = providerForBundle(networkType, volumeInMB);
  try {
    const bundleId = bundleIdFor(String(networkType).trim().toLowerCase() as 'mtn' | 'telecel' | 'airteltigo', Number(volumeInMB));
    const { data, error } = await adminClient()
      .from('data_bundle_provider_routes')
      .select('provider')
      .eq('bundle_id', bundleId)
      .maybeSingle();
    if (error) {
      console.warn('Data provider route lookup failed; using default route:', error.message);
      return fallback;
    }
    const provider = String(data?.provider || '').trim().toLowerCase();
    return provider === 'grandtech' || provider === 'swift' ? provider : fallback;
  } catch (error) {
    console.warn('Data provider route lookup failed; using default route:', error);
    return fallback;
  }
}

/** Provider fallback for legacy orders whose provider was not saved. */
export function activeDataProvider(networkType?: string, volumeInMB?: number): DataProviderName {
  if (networkType && Number.isFinite(volumeInMB)) {
    return providerForBundle(networkType, Number(volumeInMB));
  }
  return 'swift';
}

/**
 * Recover a provider order id from legacy GrandTech list responses that were
 * stored before the purchase response parser persisted the nested orderId.
 * Every identifying field must agree; an arbitrary list row is never accepted.
 */
export function recoverGrandTechOrderIdFromStored(
  stored: Record<string, unknown>,
  input: { phone: string; network: string; volumeMb: number; createdAt?: string },
): string | null {
  const livePayload = stored.livePayload && typeof stored.livePayload === 'object'
    ? stored.livePayload as Record<string, unknown>
    : null;
  const rows = livePayload
    ? (Array.isArray(livePayload.payload) ? livePayload.payload : Array.isArray(livePayload.data) ? livePayload.data : [])
    : [];
  const wantedPhone = String(input.phone || '').replace(/\D/g, '');
  const wantedNetwork = String(input.network || '').trim().toUpperCase();
  const wantedVolume = Number(input.volumeMb) / 1024;
  const wantedTime = input.createdAt ? Date.parse(input.createdAt) : NaN;

  for (const rowValue of rows) {
    if (!rowValue || typeof rowValue !== 'object' || Array.isArray(rowValue)) continue;
    const row = rowValue as Record<string, unknown>;
    const packageRow = Array.isArray(row.packages) && row.packages[0] && typeof row.packages[0] === 'object'
      ? row.packages[0] as Record<string, unknown>
      : {};
    const rowPhone = String(packageRow.phone ?? row.phone ?? row.recipientPhone ?? '').replace(/\D/g, '');
    const rowNetwork = String(packageRow.network ?? row.network ?? '').trim().toUpperCase();
    const rowSize = Number(packageRow.size ?? row.size);
    const rowTime = Date.parse(String(packageRow.createdAt ?? row.createdAt ?? ''));
    const timeMatches = !Number.isFinite(wantedTime) || !Number.isFinite(rowTime) || Math.abs(wantedTime - rowTime) <= 15 * 60_000;
    if (rowPhone && wantedPhone && rowPhone === wantedPhone &&
        rowNetwork === wantedNetwork && Number.isFinite(rowSize) && Math.abs(rowSize - wantedVolume) < 0.000001 &&
        timeMatches) {
      const id = row.orderId ?? row.order_id ?? row.id;
      if (id !== undefined && id !== null && String(id).trim()) return String(id).trim();
    }
  }
  return null;
}

export async function recoverGrandTechOrderIdFromProvider(input: {
  phone: string;
  network: string;
  volumeMb: number;
  createdAt: string;
}): Promise<string | null> {
  try {
    return await findGrandTechOrderId(input.network, input.volumeMb, input.phone, input.createdAt);
  } catch (error) {
    console.warn('GrandTech legacy order recovery failed:', error);
    return null;
  }
}

/**
 * Resolves the provider package from the provider's live catalog. The provider
 * route is selected per bundle in System Control and is shared by agent,
 * guest, and agent-store checkout. A package must resolve from that provider
 * before any wallet or payment debit occurs.
 */
export async function resolveDataPackage(
  networkType: string,
  volumeInMB: number,
): Promise<ResolvedDataPackage | null> {
  const network = String(networkType || '').trim().toLowerCase();
  const provider = await providerForBundleFromSystemControl(network, volumeInMB);
  if (provider === 'grandtech') {
    const pkg = await resolveGrandTechPackage(network, volumeInMB);
    if (!pkg) {
      console.warn('No active GrandTech package matched the requested bundle:', { network, volumeInMB });
      return null;
    }
    return { provider, id: pkg.id, costGhs: pkg.priceGhs, volumeGb: pkg.sizeGb, raw: { id: pkg.id, price: pkg.priceGhs } };
  }

  if (provider === 'swift') {
    const pkg = await resolveSwiftPackage(network, volumeInMB);
    if (!pkg) {
      console.warn('No active Swift package matched the requested bundle:', { network, volumeInMB });
      return null;
    }
    return { provider: 'swift', id: pkg.id, costGhs: Number(pkg.price), raw: { id: pkg.id, price: pkg.price } };
  }
  return null;
}
export interface DataBuyOptions {
  requestId?: string;
  customerName?: string;
  paymentMethod?: 'momo' | 'cash' | 'wallet';
}

export async function buyDataPackage(
  resolved: ResolvedDataPackage,
  networkType: string,
  phone: string,
  options: DataBuyOptions = {},
): Promise<DataBuyResult> {
  if (resolved.provider === 'grandtech') {
    const result = await buyGrandTechPackage(resolved.id, phone, networkType, {
      requestId: options.requestId,
      volumeGb: resolved.volumeGb,
      customerName: options.customerName,
      paymentMethod: options.paymentMethod,
      expectedPriceGhs: resolved.costGhs,
    });
    return {
      success: result.success,
      provider: 'grandtech',
      orderId: result.orderId,
      // GrandTech accepts orders asynchronously. Keep the order in 'processing'
      // until a live status poll (or webhook) confirms the terminal outcome.
      status: result.success ? 'processing' : 'failed',
      payload: result.payload,
      failureReason: result.failureReason && !result.success
        ? friendlyProviderMessage(result.failureReason, networkType)
        : result.failureReason,
    };
  }

  const result = await buySwiftPackage(resolved.id, phone);
  return {
    success: result.success,
    provider: 'swift',
    providerReference: result.reference,
    orderId: result.orderId,
    status: result.status,
    payload: result.payload,
    failureReason: result.failureReason && !result.success
      ? friendlyProviderMessage(result.failureReason, networkType)
      : result.failureReason,
  };
}

/**
 * Live delivery status for an order we already placed. Returns null when the
 * provider cannot be consulted, which callers must treat as "still unknown"
 * rather than as a failure.
 */
export async function fetchDataOrderStatus(
  provider: DataProviderName,
  providerOrderId: string,
  reference?: string,
): Promise<{ state: GrandTechOrderState; status: string; providerOrderId?: string; payload?: Record<string, unknown> } | null> {
  const candidates = [providerOrderId, reference]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  for (const candidate of [...new Set(candidates)]) {
    const result = await checkOrderStatus(provider, candidate);
    if (!result.error) {
      const rawStatus = String(result.status || '').trim();
      const status = rawStatus && rawStatus.toUpperCase() !== 'UNKNOWN'
        ? rawStatus
        : result.state === 'successful'
          ? 'DELIVERED'
          : result.state === 'failed'
            ? 'FAILED'
            : result.state === 'cancelled'
              ? 'CANCELLED'
              : 'PROCESSING';
      return { state: result.state, status, payload: result.payload, providerOrderId: candidate };
    }
  }
  return null;
}

export interface UnifiedOrderStatus {
  provider: 'swiftvendux' | 'grandtech';
  orderId: string;
  state: GrandTechOrderState;
  status: string;
  success: boolean;
  pending: boolean;
  payload: Record<string, unknown>;
  error?: string;
}

function statusProvider(value: string): 'swiftvendux' | 'grandtech' | null {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (normalized === 'grandtech' || normalized === 'grandtechhub') return 'grandtech';
  if (normalized === 'swift' || normalized === 'swiftvendux') return 'swiftvendux';
  return null;
}

/**
 * Single status adapter for the two Standard Data providers. Provider errors
 * are returned as an unavailable/processing result so a status poll never
 * turns a temporary API outage into a false refund or a false success.
 */
export async function checkOrderStatus(provider: string, orderId: string): Promise<UnifiedOrderStatus> {
  const normalizedProvider = statusProvider(provider);
  const normalizedOrderId = String(orderId || '').trim();

  if (!normalizedProvider) {
    return {
      provider: 'swiftvendux',
      orderId: normalizedOrderId,
      state: 'processing',
      status: 'UNKNOWN',
      success: false,
      pending: true,
      payload: {},
      error: `Unsupported data provider: ${provider}`,
    };
  }

  if (!normalizedOrderId) {
    return {
      provider: normalizedProvider,
      orderId: normalizedOrderId,
      state: 'processing',
      status: 'UNKNOWN',
      success: false,
      pending: true,
      payload: {},
      error: 'A provider order reference is required to check status.',
    };
  }

  try {
    const result = normalizedProvider === 'grandtech'
      ? await fetchGrandTechOrderStatus(normalizedOrderId)
      : await fetchSwiftOrderStatus(normalizedOrderId);

    if (!result) {
      return {
        provider: normalizedProvider,
        orderId: normalizedOrderId,
        state: 'processing',
        status: 'UNKNOWN',
        success: false,
        pending: true,
        payload: {},
        error: 'The provider did not return an order status.',
      };
    }

    return {
      provider: normalizedProvider,
      orderId: normalizedOrderId,
      state: result.state,
      status: result.status || 'UNKNOWN',
      success: result.state === 'successful',
      pending: result.state === 'processing',
      payload: result.payload || {},
    };
  } catch (error) {
    return {
      provider: normalizedProvider,
      orderId: normalizedOrderId,
      state: 'processing',
      status: 'UNKNOWN',
      success: false,
      pending: true,
      payload: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * How long an accepted order may sit undelivered before we assume the provider
 * dropped it and refund the customer. Generous, because a late delivery we then
 * refund is a loss, but bounded so nobody is left having paid for nothing.
 */
export function dataOrderStuckMinutes(): number {
  const configured = Number(Deno.env.get('DATA_ORDER_STUCK_MINUTES'));
  return Number.isFinite(configured) && configured > 0 ? configured : 45;
}
