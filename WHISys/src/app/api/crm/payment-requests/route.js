import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { createPaymentRequest, listPaymentRequestsForCustomer } from '@/lib/crmPayments';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: "Terjadi kesalahan di server WHISys." }, 500);
};

// POST -> ajukan setoran (idempotent lewat requestId). GET ?crmCustomerId= -> status pengajuan satu pelanggan.
export async function POST(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    let body; try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    logCrm('payment-requests POST', {});
    const res = await createPaymentRequest(getAdminDb(), body || {});
    return crmJson(res, res.existing ? 200 : 201);
  } catch (err) { return fail(err, 'payment-requests'); }
}
export async function GET(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    logCrm('payment-requests GET', {});
    return crmJson({ requests: await listPaymentRequestsForCustomer(getAdminDb(), new URL(req.url).searchParams.get('crmCustomerId') || '') });
  } catch (err) { return fail(err, 'payment-requests'); }
}
