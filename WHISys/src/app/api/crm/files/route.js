import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { saveProof } from '@/lib/crmFiles';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: "Terjadi kesalahan di server WHISys." }, 500);
};

// POST /api/crm/files  {fileName, base64Data, crmUserName} -> simpan BUKTI SETORAN, balikan {fileId}. Dipakai lalu di order/setoran.
export async function POST(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try {
    let body; try { body = await req.json(); } catch { return crmJson({ error: 'Isi permintaan bukan JSON.', code: 'BAD_JSON' }, 400); }
    logCrm('files POST', {});
    return crmJson(await saveProof(getAdminDb(), body || {}, { userName: body?.crmUserName }), 201);
  } catch (err) { return fail(err, 'files'); }
}
