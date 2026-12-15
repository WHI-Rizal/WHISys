import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { loadCrmOptions } from '@/lib/crmData';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const fail = (err, tag) => {
  if (err instanceof CrmError) return crmJson({ error: err.message, code: err.code, ...err.extra }, err.status);
  console.error(`[crm] ${tag} gagal:`, err);
  return crmJson({ error: "Terjadi kesalahan di server WHISys." }, 500);
};

// GET /api/crm/options -> pilihan untuk form di CRM (sumber lead, TC, akun kas/bank, tahap, metode, dokumen). Tanpa saldo/rekening.
export async function GET(req) {
  const denied = authorizeCrm(req); if (denied) return denied;
  try { logCrm('options GET', {}); return crmJson(await loadCrmOptions(getAdminDb())); } catch (err) { return fail(err, 'options'); }
}
