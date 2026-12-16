import { getAdminDb } from '@/lib/firebaseAdmin';
import { authStaff, staffJson as json } from '@/lib/crmStaffAuth';
import { buildManagerReport, MANAGER_ROLES } from '@/lib/managerReport';
import { normalizePhone } from '@/lib/crmData';
import { loadFeed, buildCrmSection, personHash } from '@/lib/managerFeed';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Dashboard Manager (BACA SAJA). Hanya Super Admin / admin / Finance. Tidak membaca/mengirim NIK, paspor, tgl lahir, nomor HP.
// Field dibatasi lewat select() supaya dokumen besar (gambar flyer, berkas dokumen) tidak ikut ditarik.
const BOOKING_FIELDS = ['bookingCode', 'groupBookingCode', 'jamaahId', 'ordererId', 'ordererName', 'jamaahName', 'status', 'packageId', 'packageCode', 'packageName', 'departureDate', 'roomType',
  'totalAmount', 'totalPaid', 'paymentStatus', 'createdAt', 'leadSource', 'closingSourceId', 'closingSourceName', 'createdByName', 'cancelledAt', 'cancelReason', 'refundAmount', 'forfeitedAmount', 'cancellationFee'];
const PAYMENT_FIELDS = ['bookingId', 'amount', 'paymentStage', 'paymentMethod', 'createdAt', 'isDepositConversion'];
const PACKAGE_FIELDS = ['code', 'name', 'departureDate', 'type', 'quotaTotal', 'quotaRemaining', 'isActive', 'isCategoryConfig'];

export async function GET(req) {
  const a = await authStaff(req); if (a.error) return a.error;
  if (!MANAGER_ROLES.includes(a.role)) return json({ error: 'Dashboard Manager hanya untuk Super Admin, Admin, dan Finance.' }, 403);
  try {
    const db = getAdminDb();
    const rows = async (col, fields) => (await db.collection(col).select(...fields).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
    const [bookings, payments, packages, tcSales, jamaahPhones, feed] = await Promise.all([
      rows('bookings', BOOKING_FIELDS), rows('payments_income', PAYMENT_FIELDS), rows('packages', PACKAGE_FIELDS), rows('tc_sales', ['name']),
      rows('jamaah', ['phone']), loadFeed(db).catch((e) => { console.error('[manager-dashboard] umpan CRM gagal dibaca:', e); return null; }),
    ]);
    // Pencocokan dengan CRM lewat HMAC nomor HP (kunci = CRM_API_TOKEN); nomor mentah tidak pernah keluar dari server ini.
    const secret = process.env.CRM_API_TOKEN || '';
    const phoneOf = new Map(jamaahPhones.map((j) => [j.id, normalizePhone(j.phone)]));
    const hashesOf = secret.length >= 32 ? (b) => [b.ordererId, b.jamaahId].map((id) => phoneOf.get(id)).filter(Boolean).map((ph) => personHash(secret, ph)) : null;
    const now = new Date();
    const report = buildManagerReport({ bookings, payments, packages, tcSales, now, hashesOf });
    report.crm = hashesOf ? buildCrmSection({ groups: report.groups, feed, now }) : { available: false, reason: 'CRM_API_TOKEN belum diatur' };
    report.groups.forEach((g) => { delete g.hs; });
    report.quality.jamaahNoPhone = jamaahPhones.filter((j) => !normalizePhone(j.phone)).length;
    return json({ ok: true, report, viewer: { name: a.name, role: a.role } });
  } catch (err) {
    console.error('[staff/manager-dashboard] gagal:', err);
    return json({ error: 'Gagal memuat data dashboard.' }, 500);
  }
}
