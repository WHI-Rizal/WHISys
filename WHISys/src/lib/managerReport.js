// Laporan MANAGER (server saja, Admin SDK). Fungsi murni: menerima dokumen Firestore yang sudah di-plain-kan,
// menghasilkan data ringkas untuk dashboard manager. TIDAK memuat NIK / paspor / tgl lahir / nomor HP.
//
// Aturan hitung (sama dengan modul Booking & dashboard utama):
//  - Hanya booking berstatus aktif ('active' atau kosong) yang dihitung sebagai pemesanan; batal/reschedule dipisah.
//  - Satu pemesanan = satu kode grup (groupBookingCode, kalau kosong pakai bookingCode).
//  - Tagihan = jumlah totalAmount, terbayar = jumlah totalPaid (diverifikasi terhadap jumlah setoran di payments_income).
//  - Tanggal selalu zona Asia/Jakarta (WIB, UTC+7 tanpa DST).
//  - Sisa seat paket = kuota - booking aktif (packageId atau packageName sama), persis seperti dashboard utama.

export const MANAGER_ROLES = ['Super Admin', 'admin', 'Finance'];

const WIB_MS = 7 * 3600 * 1000;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const str = (v, n = 160) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export const toIso = (v) => {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v.toDate === 'function') { try { return v.toDate().toISOString(); } catch { return ''; } }
  if (typeof v._seconds === 'number') return new Date(v._seconds * 1000).toISOString();
  if (typeof v.seconds === 'number') return new Date(v.seconds * 1000).toISOString();
  return '';
};
export const wibDate = (v) => {
  const iso = toIso(v); if (!iso) return '';
  const t = Date.parse(iso); if (isNaN(t)) return '';
  return new Date(t + WIB_MS).toISOString().slice(0, 10);
};
const dateOnly = (v) => { const s = toIso(v); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ''; };
export const daysBetween = (fromYmd, toYmd) => {
  if (!fromYmd || !toYmd) return null;
  const a = Date.parse(`${fromYmd}T00:00:00Z`), b = Date.parse(`${toYmd}T00:00:00Z`);
  return isNaN(a) || isNaN(b) ? null : Math.round((b - a) / 86400000);
};
const isActive = (b) => (b.status || 'active') === 'active';
const mostFrequent = (counter) => { let best = '', n = -1; for (const [k, v] of Object.entries(counter)) if (v > n) { best = k; n = v; } return best; };

// hashesOf(booking) -> daftar hash nomor HP (peserta + pemesan) untuk pencocokan dengan CRM; hasilnya hanya dipakai di server
// (g.hs) dan harus dibuang sebelum dikirim ke browser.
export const buildManagerReport = ({ bookings = [], payments = [], packages = [], tcSales = [], now = new Date(), hashesOf = null }) => {
  const today = wibDate(now.toISOString());
  const byId = new Map(bookings.map((b) => [b.id, b]));
  const tcName = new Map(tcSales.map((t) => [t.id, str(t.name, 80)]));

  // setoran per booking
  const paySum = new Map();
  for (const p of payments) paySum.set(p.bookingId, (paySum.get(p.bookingId) || 0) + num(p.amount));

  // ---- pemesanan (grup) aktif
  const active = bookings.filter(isActive);
  const groupsMap = new Map();
  for (const b of active) {
    const code = str(b.groupBookingCode || b.bookingCode, 40) || b.id;
    if (!groupsMap.has(code)) groupsMap.set(code, []);
    groupsMap.get(code).push(b);
  }
  const salesNames = {};   // id -> {nama: jumlah}
  for (const b of active) { const id = str(b.closingSourceId, 60); if (!id) continue; (salesNames[id] ||= {}); const n = str(b.closingSourceName, 80); if (n) salesNames[id][n] = (salesNames[id][n] || 0) + 1; }
  const salesLabel = (id) => (id ? (tcName.get(id) || mostFrequent(salesNames[id] || {}) || '(tanpa nama)') : '(tanpa TC closing)');

  const groupOfBooking = new Map();
  const groups = [];
  for (const [code, bs] of groupsMap) {
    bs.forEach((b) => groupOfBooking.set(b.id, code));
    const first = bs.slice().sort((a, b) => toIso(a.createdAt).localeCompare(toIso(b.createdAt)))[0];
    const total = bs.reduce((s, b) => s + num(b.totalAmount), 0);
    const paid = bs.reduce((s, b) => s + num(b.totalPaid), 0);
    const rooms = {}; bs.forEach((b) => { const r = str(b.roomType, 20) || '-'; rooms[r] = (rooms[r] || 0) + 1; });
    const salesId = str(first.closingSourceId, 60);
    const dep = dateOnly(first.departureDate);
    groups.push({
      code, created: wibDate(first.createdAt),
      packageId: str(first.packageId, 60), packageCode: str(first.packageCode, 40), packageName: str(first.packageName, 160),
      departure: dep, daysToDeparture: daysBetween(today, dep),
      pax: bs.length, total, paid, outstanding: Math.max(0, total - paid),
      state: total > 0 && paid >= total - 1 ? 'LUNAS' : (paid > 0 ? 'DP' : 'BELUM'),
      salesId, sales: salesLabel(salesId), createdBy: str(first.createdByName, 60) || '-',
      source: str(first.leadSource, 60) || '(tanpa sumber)',
      orderer: str(first.ordererName || first.jamaahName, 80), rooms,
      hs: hashesOf ? [...new Set(bs.flatMap((b) => hashesOf(b) || []))] : [],
    });
  }
  groups.sort((a, b) => b.created.localeCompare(a.created) || a.code.localeCompare(b.code));

  // ---- setoran (kas masuk)
  const lastPay = new Map();
  const pay = payments.map((p) => {
    const b = byId.get(p.bookingId);
    const date = wibDate(p.createdAt);
    const g = b && isActive(b) ? (groupOfBooking.get(b.id) || '') : '';
    if (g && date && date > (lastPay.get(g) || '')) lastPay.set(g, date);
    return { date, amount: num(p.amount), method: str(p.paymentMethod, 40) || '(tanpa metode)', stage: str(p.paymentStage, 30) || '(tanpa tahap)', group: g, act: !!g, internal: !!p.isDepositConversion };
  });
  groups.forEach((g) => { g.lastPay = lastPay.get(g.code) || ''; });

  // ---- pembatalan / reschedule
  const cancelled = bookings.filter((b) => b.status === 'cancelled').map((b) => ({
    code: str(b.groupBookingCode || b.bookingCode, 40), packageName: str(b.packageName, 160), cancelledAt: wibDate(b.cancelledAt),
    reason: str(b.cancelReason, 200) || '(tanpa alasan)', paid: num(b.totalPaid), refund: num(b.refundAmount), forfeited: num(b.forfeitedAmount), fee: num(b.cancellationFee),
  })).sort((a, b) => b.cancelledAt.localeCompare(a.cancelledAt));
  const rescheduled = bookings.filter((b) => b.status === 'rescheduled').length;

  // ---- paket
  const pkgList = packages.filter((p) => !p.isCategoryConfig && (p.code || p.name)).map((p) => {
    const bs = active.filter((b) => b.packageId === p.id || (p.name && b.packageName === p.name));
    const quota = num(p.quotaTotal);
    const total = bs.reduce((s, b) => s + num(b.totalAmount), 0), paid = bs.reduce((s, b) => s + num(b.totalPaid), 0);
    const gs = new Set(bs.map((b) => groupOfBooking.get(b.id)));
    // Sisa seat RESMI = field `quotaRemaining` di paket (dipakai form Booking untuk menolak kuota habis dan oleh katalog publik);
    // bila kosong jatuh ke kuota (sama dengan katalog). `remaining` di atas = kuota - booking aktif (hitungan dashboard utama) dipakai sebagai pembanding.
    const seatLeft = Math.max(0, num(p.quotaRemaining ?? p.quotaTotal));
    return { id: p.id, code: str(p.code, 40), name: str(p.name, 160), type: str(p.type, 60), departure: dateOnly(p.departureDate), isActive: p.isActive !== false,
      quota, booked: bs.length, remaining: Math.max(0, quota - bs.length), groups: gs.size, total, paid, outstanding: Math.max(0, total - paid),
      seatLeft, seatSold: quota > 0 && seatLeft <= 0, seatDiff: seatLeft - Math.max(0, quota - bs.length) };
  }).sort((a, b) => a.departure.localeCompare(b.departure));

  // ---- kualitas data
  const pkgIds = new Set(packages.map((p) => p.id));
  const quality = {
    bookingsActive: active.length, groups: groups.length,
    noSource: active.filter((b) => !str(b.leadSource)).length,
    noSales: active.filter((b) => !str(b.closingSourceId)).length,
    noCreatedBy: active.filter((b) => !str(b.createdByName)).length,
    payMismatch: active.filter((b) => Math.abs(num(b.totalPaid) - (paySum.get(b.id) || 0)) > 1).length,
    overpaidGroups: groups.filter((g) => g.paid > g.total + 1).length,
    zeroTotal: groups.filter((g) => g.total <= 0).length,
    packageMissing: active.filter((b) => b.packageId && !pkgIds.has(b.packageId)).length,
    overbooked: pkgList.filter((p) => p.quota > 0 && p.booked > p.quota).length,
    seatMismatch: pkgList.filter((p) => p.isActive && p.departure >= today && p.seatDiff !== 0).length,
    noDeparture: groups.filter((g) => !g.departure).length,
  };

  return { generatedAt: now.toISOString(), today, groups, payments: pay, cancelled, rescheduled, packages: pkgList, quality };
};
