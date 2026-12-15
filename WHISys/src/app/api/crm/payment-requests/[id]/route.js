import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { cancelPaymentByCrm } from '@/lib/crmPayments';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: "Terjadi kesalahan di server WHISys." }, 500);
};

// DELETE body {crmCustomerId, crmUserName} -> batalkan (hanya PENDING)
export async function DELETE(req, { params }) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    let body = {}; try { body = await req.json(); } catch { /* kosong */ }
    logCrm('payment-requests DELETE', {});
    return crmJson({ request: await cancelPaymentByCrm(getAdminDb(), String(params.id || '').slice(0, 80), body || {}) });
  } catch (err) { return fail(err, 'payment-requests'); }
}
