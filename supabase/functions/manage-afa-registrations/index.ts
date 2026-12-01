import { adminClient, corsPreflight, json, requireAgent } from '../_shared/supabase.ts';
import { resolveServicePrice } from '../_shared/pricing.ts';
import { chargeWallet, refundWallet } from '../_shared/wallet.ts';
import { submitAfaRegistration } from '../_shared/afaProvider.ts';
import { requireSystemServiceAvailable } from '../_shared/systemControls.ts';

const AFA_SELECT = 'id, reference, full_name, phone, town, id_type, id_number, occupation, price_id, amount, status, source, created_at, updated_at, provider_reference, provider_response, failure_reason';

function providerStatusFromResponse(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const containers: Record<string, unknown>[] = [value as Record<string, unknown>];
  for (const key of ['data', 'result', 'payload', 'registration']) {
    const nested = (value as Record<string, unknown>)[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) containers.push(nested as Record<string, unknown>);
  }
  for (const container of containers) {
    for (const key of ['lastProviderStatus', 'status', 'Status', 'state', 'State']) {
      const status = container[key];
      if (status !== undefined && status !== null && String(status).trim()) return String(status).trim();
    }
  }
  return null;
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return corsPreflight();

  try {
    const { admin, user } = await requireAgent(request);

    if (request.method === 'GET') {
      const url = new URL(request.url);
      const query = (url.searchParams.get('query') || '').trim().toLowerCase();

      let supabaseQuery = admin
        .from('afa_registrations')
        .select(AFA_SELECT)
        .eq('created_by', user.id)
        .order('created_at', { ascending: false })
        .limit(200);

      if (query) {
        supabaseQuery = supabaseQuery.or(`phone.ilike.${query},id_number.ilike.${query},full_name.ilike.${query},reference.ilike.${query},town.ilike.${query}`);
      }

      const { data, error } = await supabaseQuery;
      if (error) throw error;
      return json({ registrations: (data || []).map((row) => ({
        ...row,
        // The status column is the administrator-controlled customer-facing
        // state. Provider payloads are retained for audit but must not override
        // a later admin decision shown in the agent portal.
        provider_status: row.status || providerStatusFromResponse(row.provider_response) || null,
      })) });
    }

    if (request.method === 'POST') {
      const body = await request.json();
      const action = body.action;

      if (action === 'create') {
        await requireSystemServiceAvailable('afa_registration', admin);
        const fullName = String(body.fullName || '').trim();
        const phone = String(body.phone || '').trim();
        const town = String(body.town || '').trim();
        const idNumber = String(body.idNumber || '').trim();
        const occupation = String(body.occupation || '').trim();
        const priceId = String(body.priceId || '').trim();
        const providerPriceId = priceId || Deno.env.get('GRANDTECH_AFA_PRICE_ID')?.trim() || '';
        // Price is server-side only; a client-supplied `amount` is ignored.
        const feeAmount = await resolveServicePrice('afa', {
          supabase: admin,
          envVar: 'AFA_FEE_AMOUNT',
          fallback: 15,
        });

        if (!fullName || !phone || !town || !idNumber || !occupation) {
          return json({ error: 'All registration fields are required.' }, 400);
        }
        if (!providerPriceId) {
          return json({ error: 'AFA provider price tier is not configured. Please contact support.' }, 503);
        }

        const reference = `AFA-${crypto.randomUUID()}`;
        const walletBalance = await chargeWallet(user.id, reference, feeAmount, 'AFA Registration Fee', {
          service: 'afa_registration', id_number: idNumber,
        });

        const { data: registration, error } = await admin
          .from('afa_registrations')
          .insert({
            reference,
            full_name: fullName,
            phone,
            town,
            id_type: 'NATIONAL_ID',
            id_number: idNumber,
            occupation,
            price_id: providerPriceId,
            amount: feeAmount,
            status: 'Processing',
            source: 'agent',
            created_by: user.id,
          })
          .select(AFA_SELECT)
          .single();
        if (error) throw error;

        const submitResult = await submitAfaRegistration({
          fullName,
          phoneNumber: phone,
          town,
          occupation,
          priceId: providerPriceId,
          idNumber,
          idType: 'NATIONAL_ID',
          reference,
        });

        if (!submitResult.success) {
          await admin
            .from('afa_registrations')
            .update({
              status: 'Cancelled',
              failure_reason: submitResult.failureReason,
              provider_response: submitResult.providerResponse ?? null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', registration.id);
          const refundedBalance = await refundWallet(user.id, reference, feeAmount, 'AFA registration rejected by provider');
          return json({
            success: false,
            refunded: true,
            walletBalance: refundedBalance,
            registration: { ...registration, status: 'Cancelled' },
            message: `AFA registration was not accepted: ${submitResult.failureReason || 'Provider declined.'} Your wallet has been refunded.`,
          }, 502);
        }

        const { data: updated } = await admin
          .from('afa_registrations')
          .update({
            status: 'Processing',
            provider_reference: submitResult.providerReference ?? null,
            provider_response: submitResult.providerResponse ?? null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', registration.id)
          .select(AFA_SELECT)
          .single();

        return json({
          success: true,
          walletBalance,
          registration: updated ?? registration,
        }, 201);
      }

      return json({ error: 'Unknown action.' }, 400);
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (error) {
    console.error('manage-afa-registrations error:', error);
    const message = error instanceof Error ? error.message : 'Unable to process AFA request.';
    // An absent, expired or malformed session must surface as 401, or the
    // client shows a generic failure instead of sending the agent to log in.
    const status = /authentication is required|session is invalid|sign in/i.test(message)
      ? 401
      : /agent account required|verified/i.test(message)
        ? 403
        : message.toLowerCase().includes('insufficient')
          ? 400
          : 500;
    return json({ error: message }, status);
  }
});
