import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { CrmError } from '@/lib/crmConst';
import { storeFeedChunk, FEED_COL } from '@/lib/managerFeed';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const fail = (err) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error('[crm] manager-feed gagal:', err);
  return crmJson({ error: 'Terjadi kesalahan di server WHISys.' }, 500);
};

// CRM mendorong data lead per potongan (hanya hash nomor, tanpa nomor HP). Hanya menulis koleksi crm_feed / crm_feed_chunks.
export async function POST(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    let body; try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    const res = await storeFeedChunk(getAdminDb(), body || {});
    logCrm('manager-feed POST', { index: body?.index, total: body?.total, final: res.final });
    return crmJson(res, 200);
  } catch (err) { return fail(err); }
}

// Status umpan terakhir (untuk CRM memeriksa hasil sinkron).
export async function GET(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    const d = await getAdminDb().collection(FEED_COL).doc('latest').get();
    if (!d.exists) return crmJson({ ok: true, exists: false });
    const m = d.data();
    return crmJson({ ok: true, exists: true, syncId: m.syncId, persons: m.persons, receivedAt: m.receivedAt });
  } catch (err) { return fail(err); }
}
