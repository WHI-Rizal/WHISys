// Helper data untuk integrasi CRM WHI <-> WHISys. Server saja (Admin SDK).
// Semua fungsi menerima `db` (Firestore Admin) supaya bisa diuji dengan emulator.
import { todayWIB, dateOnly, assessPassport, PASSPORT_ISSUE_LABEL, missingDocs, isActiveBooking, loadPackages } from './jarvisData';
import { DOC_KEYS, DOC_LABELS } from './documentUpload';
import { LEAD_SOURCES, PAYMENT_STAGES, CRM_PAYMENT_METHODS } from './crmConst';
import { isPpnExemptType } from './ppn';

export const BASE_ROOM_TYPES = ['Quint', 'Quad', 'Triple', 'Double'];
export const MAX_PAX = 30;

// ---------- nomor telepon ----------
// Normalisasi ke bentuk kanonik tanpa tanda baca: Indonesia = 62xxxxxxxxx,
// nomor asing = digit apa adanya. Return '' kalau bukan nomor yang masuk akal.
export const normalizePhone = (raw) => {
  let d = String(raw ?? '').replace(/[^\d]/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('620')) d = '62' + d.slice(3);
  else if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8') && d.length >= 9 && d.length <= 12) d = '62' + d;
  if (d.length < 8 || d.length > 15) return '';
  return d;
};

// Bentuk-bentuk yang mungkin tersimpan di data jamaah (untuk query `in`).
export const phoneVariants = (norm) => {
  if (!norm) return [];
  const out = new Set([norm, `+${norm}`]);
  if (norm.startsWith('62')) {
    const rest = norm.slice(2);
    out.add(`0${rest}`); out.add(rest); out.add(`+62${rest}`); out.add(`62 ${rest}`);
  }
  return [...out].slice(0, 30);
};

// ---------- indeks nomor jamaah (cache) ----------
const INDEX_TTL_MS = 20 * 60 * 1000;
let indexCache = { at: 0, map: null, promise: null, dbRef: null };

export const invalidatePhoneIndex = () => { indexCache = { at: 0, map: null, promise: null, dbRef: null }; };

const buildPhoneIndex = async (db) => {
  const snap = await db.collection('jamaah').select('phone').get();
  const map = new Map();
  snap.forEach(d => {
    const n = normalizePhone(d.get('phone'));
    if (!n) return;
    if (!map.has(n)) map.set(n, []);
    map.get(n).push(d.id);
  });
  return map;
};

const getPhoneIndex = async (db) => {
  const now = Date.now();
  if (indexCache.map && indexCache.dbRef === db && now - indexCache.at < INDEX_TTL_MS) return indexCache.map;
  if (indexCache.promise && indexCache.dbRef === db) return indexCache.promise;
  const p = buildPhoneIndex(db).then(map => {
    indexCache = { at: Date.now(), map, promise: null, dbRef: db };
    return map;
  }).catch(err => { indexCache.promise = null; throw err; });
  indexCache.promise = p; indexCache.dbRef = db;
  return p;
};

// Cari id jamaah yang nomornya sama. Indeks (cache 10 mnt) + query langsung
// untuk bentuk baku, supaya jamaah yang baru dibuat < 10 menit lalu tetap ketemu.
export const findJamaahIdsByPhone = async (db, norm) => {
  if (!norm) return [];
  const ids = new Set();
  const index = await getPhoneIndex(db);
  (index.get(norm) || []).forEach(id => ids.add(id));
  const snap = await db.collection('jamaah').where('phone', 'in', phoneVariants(norm)).limit(20).get();
  snap.forEach(d => ids.add(d.id));
  return [...ids].slice(0, 10);
};

// ---------- whitelist ----------
const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const str = (v, n = 200) => String(v ?? '').slice(0, n);

export const publicJamaah = (id, j, { money = false, nextDeparture = '' } = {}) => {
  const issues = nextDeparture ? assessPassport(j, nextDeparture) : [];
  const out = {
    id,
    customerCode: str(j.customerCode, 20),
    fullName: str(j.fullName, 120),
    gender: j.gender === 'P' ? 'P' : 'L',
    hasNik: !!String(j.nik || '').trim(),
    hasPassport: !!String(j.passportNumber || '').trim(),
    hasBirthDate: !!dateOnly(j.birthDate),
    passportIssues: issues.map(k => PASSPORT_ISSUE_LABEL[k] || k),
  };
  if (money) out.depositBalance = Number(j.depositBalance) || 0;
  return out;
};

export const publicBooking = (id, b, jamaahId, { money = false } = {}) => {
  const status = b.status || 'active';
  const out = {
    id,
    bookingCode: str(b.bookingCode, 30),
    groupBookingCode: str(b.groupBookingCode, 30),
    status,
    packageId: str(b.packageId, 60),
    packageCode: str(b.packageCode, 40),
    packageName: str(b.packageName, 160),
    departureDate: dateOnly(b.departureDate),
    roomType: str(b.roomType, 30),
    paymentStatus: str(b.paymentStatus, 30),
    relation: b.jamaahId === jamaahId ? 'peserta' : 'pemesan',
    jamaahName: str(b.jamaahName, 120),
    ordererName: str(b.ordererName, 120),
    missingDocs: isActiveBooking(b) ? missingDocs(b, ['passport', 'ktp_foto', 'family_cert', 'vaccine_cert']) : [],
    // Status 8 dokumen persyaratan (true = sudah ada). CRM memakainya untuk checklist & tombol "Kirim ke WHISys".
    docStatus: Object.fromEntries(DOC_KEYS.map(k => [k, !!(b.documents && b.documents[k])])),
    groupCode: str(b.groupBookingCode || b.bookingCode, 30),
    leadSource: str(b.leadSource, 80),
    createdByName: str(b.createdByName, 80),
    createdAt: str(b.createdAt, 40),
  };
  if (money) {
    const total = Number(b.totalAmount) || 0; const paid = Number(b.totalPaid) || 0;
    out.totalAmount = total; out.totalPaid = paid; out.outstanding = Math.max(0, total - paid);
  }
  return out;
};

// ---------- lookup ----------
export const lookupByPhone = async (db, rawPhone, { money = false } = {}) => {
  const norm = normalizePhone(rawPhone);
  if (!norm) return { ok: false, error: 'INVALID_PHONE' };
  const ids = await findJamaahIdsByPhone(db, norm);
  if (!ids.length) return { ok: true, found: false, phone: norm, jamaah: [], bookings: [] };

  const jamaahDocs = await db.getAll(...ids.map(id => db.collection('jamaah').doc(id)));
  const jamaahRaw = jamaahDocs.filter(d => d.exists).map(d => ({ id: d.id, ...d.data() }));

  const found = new Map();
  for (const part of chunk(ids, 10)) {
    const [asPax, asOrderer] = await Promise.all([
      db.collection('bookings').where('jamaahId', 'in', part).get(),
      db.collection('bookings').where('ordererId', 'in', part).get(),
    ]);
    [asPax, asOrderer].forEach(s => s.forEach(d => found.set(d.id, { id: d.id, ...d.data() })));
  }
  const today = todayWIB();
  const all = [...found.values()].sort((a, b) => dateOnly(b.departureDate).localeCompare(dateOnly(a.departureDate)));
  const upcoming = all.filter(b => isActiveBooking(b) && dateOnly(b.departureDate) >= today)
    .sort((a, b) => dateOnly(a.departureDate).localeCompare(dateOnly(b.departureDate)));
  const nextDeparture = upcoming.length ? dateOnly(upcoming[0].departureDate) : '';
  const primary = ids[0];
  const bookings = all.slice(0, 30).map(b => publicBooking(b.id, b, ids.includes(b.jamaahId) ? b.jamaahId : primary, { money }));
  return {
    ok: true, found: true, phone: norm,
    jamaah: jamaahRaw.map(j => publicJamaah(j.id, j, { money, nextDeparture })),
    bookings,
    totals: { bookings: all.length, active: all.filter(isActiveBooking).length, upcoming: upcoming.length },
  };
};

// ---------- paket ----------
export const publicPackageForCrm = (p) => {
  const price = (v) => (Number(v) > 0 ? Number(v) : null);
  const quad = price(p.priceQuad) ?? price(p.priceMain);
  return {
    id: p.id, code: str(p.code, 40), name: str(p.name, 160), type: str(p.type, 40),
    departureDate: dateOnly(p.departureDate), durationDays: Number(p.durationDays) || null,
    destinationCity: str(p.destinationCity, 60), airline: str(p.airline, 60),
    quotaRemaining: Number.isFinite(Number(p.quotaRemaining)) ? Number(p.quotaRemaining) : null,
    prices: { Quint: price(p.priceQuint) ?? quad, Quad: quad, Triple: price(p.priceTriple) ?? quad, Double: price(p.priceDouble) ?? quad },
    // Umroh Reguler & Haji tidak dikenai PPN (lihat lib/ppn PPN_EXEMPT_TYPES)
    ppnExempt: isPpnExemptType(p.type),
  };
};

export const loadOpenPackages = async (db, { q = '', limit = 60 } = {}) => {
  const today = todayWIB();
  const needle = String(q || '').trim().toLowerCase();
  let list = await loadPackages(db);
  list = list.filter(p => dateOnly(p.departureDate) && dateOnly(p.departureDate) >= today && p.isActive !== false && p.type !== 'Visa Only');
  if (needle) list = list.filter(p => [p.name, p.code, p.destinationCity, p.type].some(v => String(v || '').toLowerCase().includes(needle)));
  list.sort((a, b) => dateOnly(a.departureDate).localeCompare(dateOnly(b.departureDate)));
  return { total: list.length, items: list.slice(0, limit).map(publicPackageForCrm) };
};

export const loadRoomTypeNames = async (db) => {
  const names = new Set(BASE_ROOM_TYPES);
  try { const snap = await db.collection('room_types').get(); snap.forEach(d => { const n = String(d.data()?.name || '').trim(); if (n) names.add(n); }); } catch (e) { /* pakai bawaan */ }
  return [...names];
};

// ---------- opsi form (dipakai drawer Buat Order & Ajukan Setoran di CRM) ----------
// Hanya nama/ID: tanpa saldo, nomor rekening, atau komisi.
export const loadCrmOptions = async (db) => {
  const [tcSnap, accSnap, roomNames] = await Promise.all([
    db.collection('tc_sales').get().catch(() => ({ docs: [] })),
    db.collection('financial_accounts').get().catch(() => ({ docs: [] })),
    loadRoomTypeNames(db),
  ]);
  const byName = (a, b) => a.name.localeCompare(b.name, 'id');
  const tcs = tcSnap.docs.map(d => ({ id: d.id, name: str(d.data()?.name, 80), active: d.data()?.active !== false })).filter(t => t.name && t.active).map(({ id, name }) => ({ id, name })).sort(byName);
  const accounts = accSnap.docs.map(d => ({ id: d.id, name: str(d.data()?.name, 80), active: d.data()?.active !== false && d.data()?.isActive !== false })).filter(a => a.name && a.active).map(({ id, name }) => ({ id, name })).sort(byName);
  return {
    leadSources: LEAD_SOURCES, stages: PAYMENT_STAGES, paymentMethods: CRM_PAYMENT_METHODS,
    tcs, accounts, roomTypes: roomNames,
    docLabels: Object.fromEntries(DOC_KEYS.map(k => [k, DOC_LABELS[k]])),
  };
};
