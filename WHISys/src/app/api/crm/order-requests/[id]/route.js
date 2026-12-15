import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { cancelRequestByCrm, getRequestForEdit, updateOrderRequest, CrmError } from '@/lib/crmOrders';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: 'Terjadi kesalahan di server WHISys.' }, 500);
};

// GET /api/crm/order-requests/<id>?crmCustomerId=...  -> isi order untuk form Edit (hanya PENDING & belum dibuka staf; tanpa NIK/paspor/tgl lahir)
export async function GET(req, { params }) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    const sp = new URL(req.url).searchParams;
    logCrm('order-requests GET one', {});
    return crmJson({ request: await getRequestForEdit(getAdminDb(), String(params.id || '').slice(0, 80), { crmCustomerId: sp.get('crmCustomerId') || '' }) });
  } catch (err) { return fail(err, 'edit-view'); }
}

// PUT /api/crm/order-requests/<id>  body = isi order lengkap + crmCustomerId, crmUserName, baseUpdatedAt -> ubah order PENDING
export async function PUT(req, { params }) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    let body;
    try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    logCrm('order-requests PUT', { pax: Array.isArray(body?.participants) ? body.participants.length : 0 });
    return crmJson({ request: await updateOrderRequest(getAdminDb(), String(params.id || '').slice(0, 80), body || {}) });
  } catch (err) { return fail(err, 'edit'); }
}

// DELETE /api/crm/order-requests/<id>  body {crmCustomerId, crmUserName} -> batalkan (hanya PENDING)
export async function DELETE(req, { params }) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    let body = {};
    try { body = await req.json(); } catch { /* kosong */ }
    logCrm('order-requests DELETE', {});
    const request = await cancelRequestByCrm(getAdminDb(), String(params.id || '').slice(0, 80), body || {});
    return crmJson({ request });
  } catch (err) {
    if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
    console.error('[crm] cancel gagal:', err);
    return crmJson({ error: 'Terjadi kesalahan di server WHISys.' }, 500);
  }
}
