// Menentukan PT (WHINTER / WHINDO) setiap data keuangan — 30 Des 2026.
// Belum ada data yang diubah di database: PT dihitung saat laporan dibuka,
// dari aturan yang diputuskan manajemen (lihat lib/companyEntity.js):
//   - booking            : tanggal booking (sebelum 1 Jan 2027 = WHINTER)
//   - setoran jamaah     : ikut PT booking-nya
//   - rekening Kas/Bank  : field `entity` di financial_accounts (rekening lama = WHINTER)
//   - paket              : dari booking aktif di dalamnya; campur dua PT = 'MIXED'
//   - bayar vendor / tagihan vendor / komisi : ikut PT paketnya (paket campur → lihat MIXED)
//   - biaya operasional, pindah dana, settlement EDC, saldo awal : ikut rekeningnya,
//     kalau tidak ada rekening ikut tanggal
// Field `entity` yang tersimpan langsung di dokumen selalu menang.
import { ENTITY_WHINTER, ENTITY_WHINDO, entityOfBooking, entityForDate } from './companyEntity';

export const ENTITY_MIXED = 'MIXED';
const isEntity = (e) => e === ENTITY_WHINTER || e === ENTITY_WHINDO;

export const entityOfAccount = (acc) => (isEntity(acc?.entity) ? acc.entity : ENTITY_WHINTER);

const isActive = (b) => (b?.status || 'active') === 'active';

// PT sebuah paket dari booking-booking di dalamnya. Booking batal ikut
// dihitung kalau tidak ada booking aktif sama sekali (paket batal semua).
export const entityOfPackage = (pkgId, bookingsByPackage, pkg = null) => {
  const all = bookingsByPackage.get(pkgId) || [];
  const used = all.some(isActive) ? all.filter(isActive) : all;
  const set = new Set(used.map(entityOfBooking));
  if (set.size === 1) return [...set][0];
  if (set.size > 1) return ENTITY_MIXED;
  if (isEntity(pkg?.entity)) return pkg.entity;
  return entityForDate(pkg?.createdAt || '');
};

export const buildEntityContext = ({
  financialAccounts = [], bookings = [], paymentsIncome = [], paymentsVendor = [],
  vendorBills = [], commissionPayments = [], operationalExpenses = [], packages = [],
} = {}) => {
  const accountEntity = new Map(financialAccounts.map(a => [a.id, entityOfAccount(a)]));
  const bookingEntity = new Map(bookings.map(b => [b.id, entityOfBooking(b)]));
  const bookingsByPackage = new Map();
  bookings.forEach(b => {
    if (!b.packageId) return;
    if (!bookingsByPackage.has(b.packageId)) bookingsByPackage.set(b.packageId, []);
    bookingsByPackage.get(b.packageId).push(b);
  });
  const pkgById = new Map(packages.map(p => [p.id, p]));
  const pkgByName = new Map(packages.map(p => [p.name, p]));
  const packageEntityCache = new Map();
  const packageEntity = (pkgId) => {
    if (!pkgId) return null;
    if (!packageEntityCache.has(pkgId)) packageEntityCache.set(pkgId, entityOfPackage(pkgId, bookingsByPackage, pkgById.get(pkgId)));
    return packageEntityCache.get(pkgId);
  };
  const pkgIdOf = (row) => row?.packageId || pkgByName.get(row?.packageName)?.id || null;

  const incomeBooking = new Map(paymentsIncome.map(p => [p.id, p.bookingId]));
  const vendorPkg = new Map(paymentsVendor.map(v => [v.id, pkgIdOf(v)]));
  const billPkg = new Map(vendorBills.map(v => [v.id, pkgIdOf(v)]));
  const commissionPkg = new Map(commissionPayments.map(c => [c.id, pkgIdOf(c)]));
  const expenseById = new Map(operationalExpenses.map(e => [e.id, e]));

  return { accountEntity, bookingEntity, packageEntity, pkgIdOf, incomeBooking, vendorPkg, billPkg, commissionPkg, expenseById };
};

// PT satu dokumen sumber.
export const entityOfIncome = (tx, ctx) => {
  if (isEntity(tx?.entity)) return tx.entity;
  const be = ctx.bookingEntity.get(tx?.bookingId);
  if (be) return be;
  if (tx?.accountId && ctx.accountEntity.has(tx.accountId)) return ctx.accountEntity.get(tx.accountId);
  return entityForDate(tx?.createdAt || tx?.date || '');
};

// Bisa 'MIXED' untuk paket campur (dibagi di tahap berikutnya).
export const entityOfVendorPayment = (vp, ctx) => {
  if (isEntity(vp?.entity)) return vp.entity;
  const pe = ctx.packageEntity(ctx.pkgIdOf(vp));
  if (pe) return pe;
  return entityForDate(vp?.createdAt || vp?.date || '');
};

export const entityOfExpense = (ex, ctx) => {
  if (isEntity(ex?.entity)) return ex.entity;
  if (ex?.accountId && ctx.accountEntity.has(ex.accountId)) return ctx.accountEntity.get(ex.accountId);
  return entityForDate(ex?.date || ex?.createdAt || '');
};

const BOOKING_SOURCES = new Set(['booking_created', 'booking_reschedule_carryover', 'booking_cancel_refund']);
const PACKAGE_SOURCES = new Set(['revenue_recognition', 'revenue_unrecognition']);

// PT satu entry jurnal. Hasil 'MIXED' = jurnal paket campur yang belum dibagi.
export const entityOfJournalEntry = (e, ctx) => {
  if (isEntity(e?.entity)) return e.entity;
  const src = e?.source || '';
  const id = String(e?.sourceDocId || '');
  if (BOOKING_SOURCES.has(src)) {
    const be = ctx.bookingEntity.get(id.replace(/^refund_/, ''));
    if (be) return be;
  }
  if (src === 'income_payment' || src === 'excess_to_deposit') {
    const be = ctx.bookingEntity.get(ctx.incomeBooking.get(id));
    if (be) return be;
  }
  if (PACKAGE_SOURCES.has(src)) {
    const pe = ctx.packageEntity(id);
    if (pe) return pe;
  }
  if (src.startsWith('vendor_')) {
    const pe = ctx.packageEntity(ctx.vendorPkg.get(id) || ctx.billPkg.get(id));
    if (pe) return pe;
  }
  if (src === 'partner_commission_payment') {
    const pe = ctx.packageEntity(ctx.commissionPkg.get(id));
    if (pe) return pe;
  }
  // Jurnal yang menggerakkan rekening: ikut PT rekeningnya.
  const accIds = (e?.lines || []).map(l => l.accountId).filter(a => a && ctx.accountEntity.has(a));
  if (accIds.length) {
    const set = new Set(accIds.map(a => ctx.accountEntity.get(a)));
    if (set.size === 1) return [...set][0];
    return ENTITY_MIXED; // mis. pindah dana dari rekening WHINTER ke WHINDO
  }
  return entityForDate(e?.date || e?.createdAt || '');
};

// Filter generik. filter = 'ALL' | 'WHINTER' | 'WHINDO'. Data 'MIXED' ikut di
// kedua PT (supaya tidak hilang) dan dihitung di `mixedCount` untuk peringatan.
export const filterByEntity = (rows, filter, entityFn) => {
  if (filter !== ENTITY_WHINTER && filter !== ENTITY_WHINDO) return { rows, mixed: [] };
  const out = [];
  const mixed = [];
  rows.forEach(r => {
    const e = entityFn(r);
    if (e === filter) out.push(r);
    else if (e === ENTITY_MIXED) { out.push(r); mixed.push(r); }
  });
  return { rows: out, mixed };
};

// Peringatan saat mencatat setoran (30 Des 2026): booking WHINDO seharusnya
// masuk rekening WHINDO, booking WHINTER ke rekening WHINTER. Hasil null =
// cocok / tidak bisa dicek; selain itu teks konfirmasi.
export const accountEntityMismatchMessage = (bookingEntity, account) => {
  if (!account || !isEntity(bookingEntity)) return null;
  const ae = entityOfAccount(account);
  if (ae === bookingEntity) return null;
  return `Perhatian: booking ini milik ${ENTITY_LABEL_SHORT[bookingEntity]}, tapi rekening "${account.name || '-'}" milik ${ENTITY_LABEL_SHORT[ae]}.\n\n`
    + `Setoran booking ${bookingEntity} seharusnya masuk rekening ${bookingEntity}. Kalau tetap disimpan, uangnya tercatat di rekening ${ae} dan selisihnya perlu dibereskan lewat Hutang Piutang Antar PT.\n\n`
    + 'Tetap simpan ke rekening ini?';
};
const ENTITY_LABEL_SHORT = { WHINTER: 'WHINTER (PT Wisata Halal Internasional)', WHINDO: 'WHINDO (PT Wisata Halal Indonesia)' };

// Dropdown rekening dipisah per PT (30 Des 2026): WHINDO di atas, WHINTER di bawah.
export const ACCOUNT_GROUP_LABEL = {
  WHINDO: 'Rekening WHINDO — PT Wisata Halal Indonesia',
  WHINTER: 'Rekening WHINTER — PT Wisata Halal Internasional',
};
export const groupAccountsByEntity = (accounts) => [ENTITY_WHINDO, ENTITY_WHINTER]
  .map(entity => ({ entity, label: ACCOUNT_GROUP_LABEL[entity], accounts: (accounts || []).filter(a => entityOfAccount(a) === entity) }))
  .filter(g => g.accounts.length > 0);
