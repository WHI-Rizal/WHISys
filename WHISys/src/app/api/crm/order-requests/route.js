import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { createOrderRequest, listRequestsForCustomer, CrmError } from '@/lib/crmOrders';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const fail = (err) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error('[crm] order-requests gagal:', err);
  return crmJson({ error: 'Terjadi kesalahan di server WHISys.' }, 500);
};

// POST /api/crm/order-requests  -> kirim permintaan order (idempotent lewat requestId)
export async function POST(req) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    let body;
    try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    logCrm('order-requests POST', { pax: Array.isArray(body?.participants) ? body.participants.length : 0 });
    const res = await createOrderRequest(getAdminDb(), body || {});
    return crmJson(res, res.existing ? 200 : 201);
  } catch (err) { return fail(err); }
}

// GET /api/crm/order-requests?crmCustomerId=...  -> status order milik satu pelanggan CRM
export async function GET(req) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    const id = new URL(req.url).searchParams.get('crmCustomerId') || '';
    logCrm('order-requests GET', {});
    return crmJson({ requests: await listRequestsForCustomer(getAdminDb(), id) });
  } catch (err) { return fail(err); }
}
