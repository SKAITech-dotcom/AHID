/**
 * AFA (MTN AFA) Provider Integration for Skaitech Ghana
 * Provider: GrandTech agentApi
 *
 * Uses the centralized client in ./grandtechClient.ts:
 *   - submitAfa -> { action: "submitAfa", name, phone_number, id_number, town, occupation }
 *   - listAfa   -> { action: "listAfa", limit }
 *
 * Note: The GrandTech agentApi normalizes Ghana Card numbers to `GHA-` followed
 * by the digits and does not require a `priceId` or DOB field.
 */

import {
  grandtechApiKey as readGrandtechApiKey,
  grandtechApiUrl,
  grandtechGetBalance,
  grandtechListAfa,
  grandtechSubmitAfa,
  sanitizeGrandTechData,
} from './grandtechClient.ts';

export interface AfaSubmission {
  fullName: string;
  phoneNumber: string;
  town: string;
  occupation: string;
  priceId?: string;
  idNumber: string;
  idType: string;
  reference: string;
}

export interface AfaSubmitResult {
  success: boolean;
  providerReference?: string;
  providerResponse?: Record<string, unknown>;
  failureReason?: string;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function providerContainers(source: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [source];
  for (const key of ['afa', 'registration', 'payload', 'data', 'result']) {
    const nested = recordValue(source[key]);
    if (nested) containers.push(nested);
    const deeper = nested ? recordValue(nested.payload) || recordValue(nested.data) : null;
    if (deeper) containers.push(deeper);
  }
  return containers;
}

function extractAfaId(payload: Record<string, unknown>): string | undefined {
  for (const container of providerContainers(payload)) {
    for (const key of ['code', 'afaId', 'afa_id', 'providerReference', 'provider_reference', 'transactionId', 'id']) {
      const value = container[key];
      if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
    }
  }
  return undefined;
}

/** Returns the configured GrandTech agentApi URL. */
export function grandtechAfaUrl(): string {
  return grandtechApiUrl();
}

/** Re-exported for backwards compatibility with existing callers. */
export function grandtechApiKey(): string {
  return readGrandtechApiKey();
}

/**
 * Legacy callback URL helper retained for compatibility. GrandTech webhooks
 * should only be configured once a secure backend webhook URL is established.
 */
export function afaCallbackUrl(): string {
  const explicit = Deno.env.get('GRANDTECH_AFA_CALLBACK');
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
  const base = explicit || (supabaseUrl ? `${supabaseUrl}/functions/v1/afa-webhook` : '');
  const secret = Deno.env.get('AFA_WEBHOOK_SECRET')?.trim();
  if (!base || !secret) return base;
  try {
    const callback = new URL(base);
    callback.searchParams.set('secret', secret);
    return callback.toString();
  } catch {
    return `${base}${base.includes('?') ? '&' : '?'}secret=${encodeURIComponent(secret)}`;
  }
}

/**
 * Submits an MTN AFA registration to GrandTech (`action: "submitAfa"`).
 * Checks reseller balance/account status first and never throws on provider
 * rejection so the caller can refund the agent's wallet cleanly.
 */
export async function submitAfaRegistration(data: AfaSubmission): Promise<AfaSubmitResult> {
  try {
    // Check balance & account status before submitting (per GrandTech spec).
    const balanceRes = await grandtechGetBalance();
    if (!balanceRes.ok) {
      return {
        success: false,
        failureReason: balanceRes.error || 'Unable to verify GrandTech wallet balance.',
        providerResponse: { error: balanceRes.error, code: balanceRes.code },
      };
    }
    if (balanceRes.payload?.status && String(balanceRes.payload.status).toLowerCase() !== 'active') {
      return {
        success: false,
        failureReason: 'GrandTech agent account is not active.',
        providerResponse: { status: balanceRes.payload.status },
      };
    }

    const res = await grandtechSubmitAfa({
      name: data.fullName,
      phoneNumber: data.phoneNumber,
      idNumber: data.idNumber,
      town: data.town,
      occupation: data.occupation,
    });

    const cleanResponse = sanitizeGrandTechData(res.payload) as Record<string, unknown>;
    if (!res.ok) {
      return {
        success: false,
        failureReason: res.error || 'The AFA provider declined the registration.',
        providerResponse: cleanResponse,
      };
    }

    return {
      success: true,
      providerReference: extractAfaId(cleanResponse),
      providerResponse: cleanResponse,
    };
  } catch (err) {
    console.error('GrandTech AFA dispatch error:', err);
    return {
      success: false,
      failureReason: err instanceof Error ? err.message : 'Network error connecting to the AFA provider.',
      providerResponse: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/** Lists recent AFA registrations from GrandTech (`action: "listAfa"`). */
export async function listGrandTechAfaRegistrations(limit = 50) {
  return await grandtechListAfa(limit);
}
