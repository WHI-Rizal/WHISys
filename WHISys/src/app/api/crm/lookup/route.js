import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { lookupByPhone } from '@/lib/crmData';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/crm/lookup?phone=08123...&money=1
// Apakah nomor ini sudah ada sebagai jamaah di WHISys? Baca saja, field whitelist.
export async function GET(req) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    const sp = new URL(req.url).searchParams;
    const phone = (sp.get('phone') || '').slice(0, 40);
    const money = sp.get('money') === '1';
    logCrm('lookup', { money });
    const result = await lookupByPhone(getAdminDb(), phone, { money });
    if (!result.ok) return crmJson({ error: 'Nomor HP tidak valid.', code: result.error }, 400);
    return crmJson(result);
  } catch (err) {
    console.error('[crm] lookup gagal:', err);
    return crmJson({ error: 'Gagal membaca data WHISys.' }, 500);
  }
}
