import { getAdminDb } from '@/lib/firebaseAdmin';
import { authorizeCrm, crmJson, logCrm } from '@/lib/crmAuth';
import { loadOpenPackages, loadRoomTypeNames } from '@/lib/crmData';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/crm/packages?q=umrah  -> paket yang masih buka (belum berangkat, aktif) + tipe kamar
export async function GET(req) {
  const denied = authorizeCrm(req);
  if (denied) return denied;
  try {
    const sp = new URL(req.url).searchParams;
    const q = (sp.get('q') || '').slice(0, 60);
    logCrm('packages', { q });
    const db = getAdminDb();
    const [pk, roomTypes] = await Promise.all([loadOpenPackages(db, { q }), loadRoomTypeNames(db)]);
    return crmJson({ ...pk, roomTypes });
  } catch (err) {
    console.error('[crm] packages gagal:', err);
    return crmJson({ error: 'Gagal membaca paket WHISys.' }, 500);
  }
}
