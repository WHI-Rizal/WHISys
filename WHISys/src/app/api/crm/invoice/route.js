import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { loadCrmInvoice } from '@/lib/crmInvoice';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/crm/invoice?bookingId=...&phone=0812...&money=1
// Invoice (tampilan sama dengan tombol "Cetak Invoice" di header grup booking dashboard WHISys), BACA SAJA.
// Berisi nominal, jadi wajib money=1 (CRM sendiri yang membatasi peran). Booking harus milik nomor tsb.
export async function GET(req) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    const sp = new URL(req.url).searchParams;
    if (sp.get('money') !== '1') return crmJson({ error: 'Invoice memuat nominal; kirim money=1.', code: 'MONEY_REQUIRED' }, 400);
    logCrm('invoice', {});
    const out = await loadCrmInvoice(getAdminDb(), { bookingId: (sp.get('bookingId') || '').slice(0, 100), phone: (sp.get('phone') || '').slice(0, 40) });
    return crmJson(out);
  } catch (err) {
    if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
    console.error('[crm] invoice gagal:', err);
    return crmJson({ error: 'Gagal menyiapkan invoice.' }, 500);
  }
}
