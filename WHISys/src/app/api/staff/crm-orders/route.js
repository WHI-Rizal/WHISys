import { getAdminDb } from '@/lib/firebaseAdmin';
import { authStaff, staffJson as json } from '@/lib/crmStaffAuth';
import { listPendingForStaff, markProcessed, markRejected, claimRequest, releaseClaim, CrmError } from '@/lib/crmOrders';
import { listPaymentsForStaff, markPaymentProcessed, markPaymentRejected } from '@/lib/crmPayments';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Antrean "Order dari CRM" untuk STAF di dashboard WHISys (lihat lib/crmStaffAuth.js untuk login & peran).
// Lewat Admin SDK, jadi TIDAK butuh perubahan Firestore Security Rules.

const fail = (err) => {
  if (err instanceof CrmError) return json({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error('[staff/crm-orders] gagal:', err);
  return json({ error: 'Terjadi kesalahan di server.' }, 500);
};

export async function GET(req) {
  const a = await authStaff(req); if (a.error) return a.error;
  try { const db = getAdminDb(); const [orders, payments] = await Promise.all([listPendingForStaff(db), listPaymentsForStaff(db)]); return json({ ...orders, payments }); } catch (err) { return fail(err); }
}

// POST {id, action:'processed'|'rejected', bookingCodes?, reason?, kind?:'payment'}  (kind 'payment' = pengajuan setoran)
export async function POST(req) {
  const a = await authStaff(req); if (a.error) return a.error;
  try {
    let body; try { body = await req.json(); } catch { return json({ error: 'Isi permintaan bukan JSON.' }, 400); }
    const id = String(body?.id || '').slice(0, 80);
    if (!id) return json({ error: 'id wajib diisi.' }, 400);
    const db = getAdminDb();
    if (body.kind === 'payment') {
      if (body.action === 'processed') return json({ request: await markPaymentProcessed(db, id, { staffName: a.name }) });
      if (body.action === 'rejected') return json({ request: await markPaymentRejected(db, id, { reason: body.reason, staffName: a.name }) });
      return json({ error: 'action harus processed atau rejected.' }, 400);
    }
    if (body.action === 'claim') return json({ request: await claimRequest(db, id, { staffName: a.name, force: !!body.force }) });
    if (body.action === 'release') return json(await releaseClaim(db, id, { staffName: a.name }));
    if (body.action === 'processed') return json({ request: await markProcessed(db, id, { bookingCodes: body.bookingCodes, staffName: a.name }) });
    if (body.action === 'rejected') return json({ request: await markRejected(db, id, { reason: body.reason, staffName: a.name }) });
    return json({ error: 'action harus claim, release, processed, atau rejected.' }, 400);
  } catch (err) { return fail(err); }
}
