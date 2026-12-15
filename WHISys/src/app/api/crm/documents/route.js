import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { uploadBookingDocument } from '@/lib/crmFiles';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;
const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: "Terjadi kesalahan di server WHISys." }, 500);
};

// POST /api/crm/documents {bookingId, docKey, fileName, base64Data, replace?, crmUserName} -> dokumen jamaah ke Drive + checklist booking.
export async function POST(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    let body; try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    logCrm('documents POST', { docKey: body?.docKey });
    return crmJson(await uploadBookingDocument(getAdminDb(), body || {}, { userName: body?.crmUserName }));
  } catch (err) { return fail(err, 'documents'); }
}
