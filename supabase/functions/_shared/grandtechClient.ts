/**
 * Centralized GrandTech agentApi client (server-side only).
 *
 * Endpoint: POST GRANDTECH_API_URL
 *   default: https://grandcoders.net/api/apps/6a7662b431db147eef96232e/functions/agentApi
 * Auth:
 *   x-api-key: <GRANDTECH_API_KEY>
 *   Content-Type: application/json
 *
 * Never import this module from frontend code or log the API key.
 */

export const GRANDTECH_DEFAULT_API_URL =
  'https://grandcoders.net/api/apps/6a7662b431db147eef96232e/functions/agentApi';

const DEFAULT_TIMEOUT_MS = 20_000;

export type GrandTechNetwork = 'MTN' | 'Telecel' | 'AirtelTigo' | 'Other';
export type GrandTechPaymentMethod = 'momo' | 'cash' | 'wallet';

export type GrandTechAction =
  | 'placeOrder'
  | 'placeBatch'
  | 'listOrders'
  | 'getPackages'
  | 'getBalance'
  | 'getOrderStatus'
  | 'submitAfa'
  | 'listAfa';

export interface GrandTechResponse<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  payload: T;
  error?: string;
  code?: 'auth' | 'insufficient_balance' | 'suspended' | 'not_found' | 'rate_limited' | 'timeout' | 'network' | 'bad_response' | 'api_error';
  retryAfter?: number;
}

export interface GrandTechBalanceResult {
  ok: boolean;
  balance: number;
  currency: string;
  name?: string;
  status?: string;
}

export interface GrandTechPlaceOrderInput {
  requestId: string;
  recipientNumber: string;
  network: GrandTechNetwork | string;
  volumeGb: number;
  customerName?: string;
  paymentMethod?: GrandTechPaymentMethod;
}

export interface GrandTechBatchOrderItem {
  recipientNumber: string;
  network: GrandTechNetwork | string;
  volumeGb: number;
  customerName?: string;
  paymentMethod?: GrandTechPaymentMethod;
}

export interface GrandTechPlaceBatchInput {
  requestId: string;
  orders: GrandTechBatchOrderItem[];
}

export interface GrandTechSubmitAfaInput {
  name: string;
  phoneNumber: string;
  idNumber: string;
  town: string;
  occupation: string;
}

/** Reads the configured GrandTech endpoint without trailing slashes. */
export function grandtechApiUrl(): string {
  const configured = Deno.env.get('GRANDTECH_API_URL')?.trim();
  return (configured || GRANDTECH_DEFAULT_API_URL).replace(/\/+$/, '');
}

/** Reads the server-side GrandTech API key. Throws if unconfigured. */
export function grandtechApiKey(): string {
  const key = Deno.env.get('GRANDTECH_API_KEY')?.trim();
  if (!key) throw new Error('GrandTech API key is not configured (GRANDTECH_API_KEY).');
  return key;
}

function timeoutMs(): number {
  const configured = Number(Deno.env.get('GRANDTECH_TIMEOUT_MS'));
  return Number.isFinite(configured) && configured >= 1000 && configured <= 120_000
    ? configured
    : DEFAULT_TIMEOUT_MS;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Maps internal/legacy network names to GrandTech agentApi values. */
export function toGrandTechNetwork(value: string): GrandTechNetwork {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key.startsWith('mtn')) return 'MTN';
  if (key.startsWith('telecel') || key === 'vodafone') return 'Telecel';
  if (key.startsWith('airtel') || key.startsWith('at') || key.includes('ishare') || key.includes('bigtime')) {
    return 'AirtelTigo';
  }
  return 'Other';
}

const SECRET_KEY_PATTERN = /api[-_]?key|secret|password|token|authorization|identity/i;

/** Recursively strips credential-shaped fields before storing or logging responses. */
export function sanitizeGrandTechData(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeGrandTechData(item, depth + 1));
  const record = recordValue(value);
  if (!record) return value;
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (SECRET_KEY_PATTERN.test(key)) continue;
    clean[key] = sanitizeGrandTechData(entry, depth + 1);
  }
  return clean;
}

function errorCodeForStatus(status: number): NonNullable<GrandTechResponse['code']> {
  if (status === 401) return 'auth';
  if (status === 402) return 'insufficient_balance';
  if (status === 403) return 'suspended';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return 'api_error';
}

function defaultMessageForStatus(status: number, retryAfter?: number): string {
  if (status === 401) return 'GrandTech authentication failed. Check GRANDTECH_API_KEY.';
  if (status === 402) return 'Insufficient GrandTech wallet balance.';
  if (status === 403) return 'GrandTech agent account is suspended or forbidden.';
  if (status === 404) return 'Requested GrandTech package or order was not found.';
  if (status === 429) {
    return retryAfter
      ? `GrandTech API rate limit reached. Retry after ${retryAfter}s.`
      : 'GrandTech API rate limit reached. Please try again shortly.';
  }
  return `GrandTech API request failed (HTTP ${status}).`;
}

function parseRetryAfter(response: Response, payload: Record<string, unknown>): number | undefined {
  const fromBody = Number(payload.retry_after ?? payload.retryAfter);
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody;
  const fromHeader = Number(response.headers.get('retry-after'));
  if (Number.isFinite(fromHeader) && fromHeader > 0) return fromHeader;
  return undefined;
}

/**
 * Low-level POST caller for all GrandTech agentApi actions.
 * Never throws on provider/network errors so callers can safely decide whether
 * to refund or keep an order in processing. Never auto-retries mutations.
 */
export async function grandtechPost<T = Record<string, unknown>>(
  action: GrandTechAction,
  params: Record<string, unknown> = {},
): Promise<GrandTechResponse<T>> {
  let apiKey: string;
  try {
    apiKey = grandtechApiKey();
  } catch (err) {
    return {
      ok: false,
      status: 0,
      payload: {} as T,
      error: err instanceof Error ? err.message : 'GrandTech API key is not configured.',
      code: 'auth',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());

  try {
    const response = await fetch(grandtechApiUrl(), {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ action, ...params }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: Record<string, unknown> = {};
    if (rawText) {
      try {
        const json = JSON.parse(rawText);
        parsed = recordValue(json) || { data: json };
      } catch {
        return {
          ok: false,
          status: response.status,
          payload: {} as T,
          error: `GrandTech API returned invalid JSON (HTTP ${response.status}).`,
          code: 'bad_response',
        };
      }
    }

    const sanitized = sanitizeGrandTechData(parsed) as Record<string, unknown>;
    const retryAfter = parseRetryAfter(response, sanitized);
    const providerOk = sanitized.ok !== false && sanitized.success !== false;

    if (!response.ok || !providerOk) {
      const code = !response.ok ? errorCodeForStatus(response.status) : 'api_error';
      const apiMessage = String(sanitized.error || sanitized.message || '').trim();
      return {
        ok: false,
        status: response.status,
        payload: sanitized as T,
        error: apiMessage || defaultMessageForStatus(response.status, retryAfter),
        code,
        ...(retryAfter ? { retryAfter } : {}),
      };
    }

    return {
      ok: true,
      status: response.status,
      payload: sanitized as T,
    };
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === 'AbortError'
      || (err instanceof Error && /abort/i.test(err.name));
    console.error('GrandTech API request error:', { action, error: aborted ? 'timeout' : String(err) });
    return {
      ok: false,
      status: 0,
      payload: {} as T,
      error: aborted
        ? 'GrandTech API request timed out.'
        : 'Network error connecting to the GrandTech API.',
      code: aborted ? 'timeout' : 'network',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function grandtechGetPackages(): Promise<GrandTechResponse> {
  return await grandtechPost('getPackages');
}

export async function grandtechGetBalance(): Promise<GrandTechResponse<GrandTechBalanceResult>> {
  return await grandtechPost<GrandTechBalanceResult>('getBalance');
}

export async function grandtechPlaceOrder(input: GrandTechPlaceOrderInput): Promise<GrandTechResponse> {
  const requestId = String(input.requestId || '').trim();
  const recipientNumber = String(input.recipientNumber || '').trim();
  const network = toGrandTechNetwork(String(input.network || ''));
  const volumeGb = Number(input.volumeGb);

  if (!requestId) {
    return { ok: false, status: 0, payload: {}, error: 'A unique request_id is required.', code: 'api_error' };
  }
  if (!/^0\d{9}$/.test(recipientNumber)) {
    return { ok: false, status: 0, payload: {}, error: 'Enter a valid 10-digit Ghanaian recipient number.', code: 'api_error' };
  }
  if (!Number.isFinite(volumeGb) || volumeGb <= 0) {
    return { ok: false, status: 0, payload: {}, error: 'A valid positive volumeGb is required.', code: 'api_error' };
  }

  return await grandtechPost('placeOrder', {
    request_id: requestId,
    recipientNumber,
    network,
    volumeGb,
    ...(input.customerName?.trim() ? { customerName: input.customerName.trim() } : {}),
    ...(input.paymentMethod ? { paymentMethod: input.paymentMethod } : {}),
  });
}

export async function grandtechPlaceBatch(input: GrandTechPlaceBatchInput): Promise<GrandTechResponse> {
  const requestId = String(input.requestId || '').trim();
  if (!requestId) {
    return { ok: false, status: 0, payload: {}, error: 'A unique request_id is required for batch orders.', code: 'api_error' };
  }
  if (!Array.isArray(input.orders) || input.orders.length === 0) {
    return { ok: false, status: 0, payload: {}, error: 'At least one order is required.', code: 'api_error' };
  }
  if (input.orders.length > 100) {
    return { ok: false, status: 0, payload: {}, error: 'Batch orders are limited to 100 items per request.', code: 'api_error' };
  }

  const normalized = input.orders.map((order) => ({
    recipientNumber: String(order.recipientNumber || '').trim(),
    network: toGrandTechNetwork(String(order.network || '')),
    volumeGb: Number(order.volumeGb),
    ...(order.customerName?.trim() ? { customerName: order.customerName.trim() } : {}),
    ...(order.paymentMethod ? { paymentMethod: order.paymentMethod } : {}),
  }));

  for (const item of normalized) {
    if (!/^0\d{9}$/.test(item.recipientNumber) || !Number.isFinite(item.volumeGb) || item.volumeGb <= 0) {
      return {
        ok: false,
        status: 0,
        payload: {},
        error: 'Each batch order must have a valid 10-digit recipientNumber and positive volumeGb.',
        code: 'api_error',
      };
    }
  }

  return await grandtechPost('placeBatch', {
    request_id: requestId,
    orders: normalized,
  });
}

export async function grandtechListOrders(limit = 50): Promise<GrandTechResponse> {
  const clamped = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  return await grandtechPost('listOrders', { limit: clamped });
}

export async function grandtechGetOrderStatus(lookup: { code?: string; orderId?: string }): Promise<GrandTechResponse> {
  const code = String(lookup.code || '').trim();
  const orderId = String(lookup.orderId || '').trim();
  if (!code && !orderId) {
    return { ok: false, status: 0, payload: {}, error: 'An order code or orderId is required.', code: 'api_error' };
  }
  return await grandtechPost('getOrderStatus', code ? { code } : { orderId });
}

export async function grandtechSubmitAfa(input: GrandTechSubmitAfaInput): Promise<GrandTechResponse> {
  const name = String(input.name || '').trim();
  const phoneNumber = String(input.phoneNumber || '').trim();
  const idNumber = String(input.idNumber || '').trim();
  const town = String(input.town || '').trim();
  const occupation = String(input.occupation || '').trim();

  if (!name || !phoneNumber || !idNumber || !town || !occupation) {
    return {
      ok: false,
      status: 0,
      payload: {},
      error: 'All AFA registration fields (name, phone_number, id_number, town, occupation) are required.',
      code: 'api_error',
    };
  }

  return await grandtechPost('submitAfa', {
    name,
    phone_number: phoneNumber,
    id_number: idNumber,
    town,
    occupation,
  });
}

export async function grandtechListAfa(limit = 50): Promise<GrandTechResponse> {
  const clamped = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  return await grandtechPost('listAfa', { limit: clamped });
}
