// Antrean "Order dari CRM": CRM WHI mengirim PERMINTAAN order, staf WHISys
// memprosesnya lewat form registrasi yang sudah ada. Server saja (Admin SDK).
import { todayWIB, dateOnly } from './jarvisData';
import { normalizePhone, findJamaahIdsByPhone, loadRoomTypeNames, MAX_PAX } from './crmData';
import { LEAD_SOURCES, PAYMENT_STAGES, CRM_PAYMENT_METHODS, MAX_MONEY, MAX_EXTRA_ROWS, CrmError } from './crmConst';
import { FILE_COLLECTION } from './crmFiles';

export const REQUEST_COLLECTION = 'crm_order_requests';
export const LOCK_COLLECTION = 'crm_order_locks';
const lockId = (customerId, packageId) => `${customerId}__${packageId}`.replace(/[\/\s]/g, '_').slice(0, 140);
export const STATUS = { PENDING: 'PENDING', PROCESSED: 'PROCESSED', REJECTED: 'REJECTED', CANCELLED: 'CANCELLED' };

const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ---- validator kecil yang dipakai bersama (juga oleh crmPayments.js) ----
export const isoDate = (v) => {
  const t = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return '';
  const d = new Date(`${t}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== t ? '' : t;
};
export const parseMoney = (v, label) => {
  const n = Number(typeof v === 'string' ? v.replace(/[^\d.-]/g, '') : v);
  if (!Number.isFinite(n) || n <= 0 || Math.round(n) !== n) throw new CrmError('INVALID_AMOUNT', `${label} harus berupa angka rupiah lebih dari 0.`);
  if (n > MAX_MONEY) throw new CrmError('INVALID_AMOUNT', `${label} terlalu besar (maksimal Rp ${MAX_MONEY.toLocaleString('id-ID')}).`);
  return n;
};
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const parsePayDate = (v) => {
  const d = isoDate(v);
  if (!d) throw new CrmError('INVALID_DATE', 'Tanggal setoran tidak valid.');
  const today = todayWIB();
  if (d > today) throw new CrmError('INVALID_DATE', 'Tanggal setoran tidak boleh di masa depan.');
  if (d < addDays(today, -120)) throw new CrmError('INVALID_DATE', 'Tanggal setoran terlalu lama (maksimal 120 hari ke belakang).');
  return d;
};
// Validasi blok pembayaran (DP di order, atau setoran cicilan). Mengembalikan objek bersih.
export const validatePayment = async (db, p) => {
  const amount = parseMoney(p?.amount, 'Nominal setoran');
  const method = String(p?.method || '').trim();
  if (!CRM_PAYMENT_METHODS.includes(method)) throw new CrmError('INVALID_METHOD', `Metode bayar harus salah satu: ${CRM_PAYMENT_METHODS.join(', ')}.`);
  const stage = String(p?.stage || '').trim();
  if (!PAYMENT_STAGES.includes(stage)) throw new CrmError('INVALID_STAGE', `Tahap pembayaran harus salah satu: ${PAYMENT_STAGES.join(', ')}.`);
  const date = parsePayDate(p?.date || todayWIB());
  const accountId = clean(p?.accountId, 80);
  let accountName = '';
  if (accountId) {
    const a = await db.collection('financial_accounts').doc(accountId).get();
    if (!a.exists || a.data()?.active === false || a.data()?.isActive === false) throw new CrmError('INVALID_ACCOUNT', 'Akun Kas/Bank tidak ditemukan atau tidak aktif.');
    accountName = clean(a.data()?.name, 80);
  }
  const proofFileId = clean(p?.proofFileId, 80);
  let proofName = '';
  if (proofFileId) {
    const f = await db.collection(FILE_COLLECTION).doc(proofFileId).get();
    if (!f.exists || f.data()?.purpose !== 'payment_proof') throw new CrmError('INVALID_PROOF', 'Bukti setoran tidak ditemukan. Lampirkan ulang.');
    proofName = clean(f.data()?.fileName, 100);
  }
  return { amount, method, stage, date, accountId, accountName, notes: clean(p?.notes, 200), proofFileId, proofName };
};
const validateExtras = (rows, label) => {
  if (rows == null || rows === '') return [];
  if (!Array.isArray(rows)) throw new CrmError('INVALID_EXTRA', `${label} tidak valid.`);
  if (rows.length > MAX_EXTRA_ROWS) throw new CrmError('INVALID_EXTRA', `${label} maksimal ${MAX_EXTRA_ROWS} baris.`);
  return rows.map((r, i) => {
    const name = clean(r?.name, 60);
    if (name.length < 2) throw new CrmError('INVALID_EXTRA', `Nama ${label.toLowerCase()} baris ${i + 1} wajib diisi.`);
    return { name, amount: parseMoney(r?.amount, `Nominal ${label.toLowerCase()} baris ${i + 1}`), notes: clean(r?.notes, 100) };
  });
};
const cleanNik = (v, i) => { const d = String(v ?? '').replace(/\D/g, ''); if (!d) return ''; if (d.length !== 16) throw new CrmError('INVALID_PARTICIPANT', `NIK peserta ${i + 1} harus 16 digit.`); return d; };
const cleanPassport = (v, i) => { const t = String(v ?? '').replace(/\s/g, '').toUpperCase(); if (!t) return ''; if (!/^[A-Z0-9]{5,20}$/.test(t)) throw new CrmError('INVALID_PARTICIPANT', `Nomor paspor peserta ${i + 1} tidak valid (5-20 huruf/angka).`); return t; };
const cleanBirth = (v, i) => { const t = String(v ?? '').trim(); if (!t) return ''; const d = isoDate(t); if (!d || d < '1900-01-01' || d > todayWIB()) throw new CrmError('INVALID_PARTICIPANT', `Tanggal lahir peserta ${i + 1} tidak valid.`); return d; };

export { CrmError };

// "Klaim" lunak: staf WHISys yang membuka order di form Registrasi Booking menandainya supaya CRM tidak mengubah/membatalkan
// order di tengah pengisian. Kedaluwarsa otomatis (staf lupa menutup form). Hanya berlaku selama status PENDING.
export const CLAIM_TTL_MS = 60 * 60 * 1000;
const activeClaim = (r) => {
  if (!r || r.status !== STATUS.PENDING || !r.claimedByName || !r.claimedAt) return null;
  const t = new Date(r.claimedAt).getTime();
  return Number.isFinite(t) && Date.now() - t < CLAIM_TTL_MS ? r : null;
};

// Bentuk dokumen yang dikembalikan ke CRM / staf (whitelist).
export const publicRequest = (id, r) => ({
  id,
  requestId: r.requestId || id,
  status: r.status,
  crmCustomerId: r.crmCustomerId || '',
  customerName: r.customerName || '',
  customerPhone: r.customerPhone || '',
  packageId: r.packageId || '', packageCode: r.packageCode || '', packageName: r.packageName || '',
  departureDate: r.departureDate || '',
  roomType: r.roomType || '', paxCount: r.paxCount || 0,
  participants: (r.participants || []).map(p => ({ fullName: p.fullName, phone: p.phone || '', isOrderer: !!p.isOrderer, existingJamaahId: p.existingJamaahId || '', hasIdentity: !!(p.nik || p.passportNumber || p.birthDate) })),
  ordererJamaahId: r.ordererJamaahId || '',
  existingJamaahId: r.existingJamaahId || '',
  notes: r.notes || '',
  leadSource: r.leadSource || '', leadSourceOther: r.leadSourceOther || '',
  closingTcName: r.closingTcName || '',
  payment: r.payment ? { amount: r.payment.amount, method: r.payment.method, stage: r.payment.stage, date: r.payment.date, accountName: r.payment.accountName || '', hasProof: !!r.payment.proofFileId } : null,
  extraChargesCount: (r.extraCharges || []).length, extraDiscountsCount: (r.extraDiscounts || []).length,
  crmUserName: r.crmUserName || '',
  createdAt: r.createdAt || '', updatedAt: r.updatedAt || '',
  processedAt: r.processedAt || '', processedByName: r.processedByName || '',
  bookingCodes: r.bookingCodes || [],
  rejectReason: r.rejectReason || '',
  editedAt: r.editedAt || '', editedByName: r.editedByName || '', editCount: r.editCount || 0,
  claimedByName: activeClaim(r) ? (r.claimedByName || '') : '', claimedAt: activeClaim(r) ? (r.claimedAt || '') : '',
});

// Tampilan untuk STAF WHISys (dashboard): sama dengan publicRequest + isian lengkap yang dipakai mengisi form
// Registrasi Booking. NIK/paspor/tgl lahir HANYA ada di sini (tidak pernah dikirim balik ke CRM).
export const staffRequest = (id, r) => ({
  ...publicRequest(id, r),
  participants: (r.participants || []).map(p => ({ fullName: p.fullName, phone: p.phone || '', isOrderer: !!p.isOrderer, existingJamaahId: p.existingJamaahId || '', nik: p.nik || '', passportNumber: p.passportNumber || '', birthDate: p.birthDate || '' })),
  closingTcId: r.closingTcId || '',
  payment: r.payment ? { ...r.payment } : null,
  extraCharges: r.extraCharges || [], extraDiscounts: r.extraDiscounts || [],
});

// Validasi + normalisasi isi permintaan dari CRM. Melempar CrmError kalau salah.
export const validateOrderInput = async (db, input, opts = {}) => {
  const requestId = String(input?.requestId || '');
  if (!ID_RE.test(requestId)) throw new CrmError('INVALID_REQUEST_ID', 'requestId harus 8-64 karakter huruf/angka/_/-.');
  const crmCustomerId = clean(input.crmCustomerId, 60);
  if (!crmCustomerId) throw new CrmError('INVALID_CUSTOMER', 'crmCustomerId wajib diisi.');
  const crmUserName = clean(input.crmUserName, 80);
  if (!crmUserName) throw new CrmError('INVALID_USER', 'crmUserName wajib diisi.');

  const packageId = clean(input.packageId, 60);
  if (!packageId) throw new CrmError('INVALID_PACKAGE', 'Pilih paket.');
  const roomType = clean(input.roomType, 30);
  const roomNames = await loadRoomTypeNames(db);
  const roomMatch = roomNames.find(n => n.toLowerCase() === roomType.toLowerCase());
  if (!roomMatch) throw new CrmError('INVALID_ROOM', `Tipe kamar tidak dikenal. Pilihan: ${roomNames.join(', ')}.`);

  const rawParticipants = Array.isArray(input.participants) ? input.participants : [];
  if (rawParticipants.length < 1 || rawParticipants.length > MAX_PAX) throw new CrmError('INVALID_PAX', `Jumlah peserta harus 1-${MAX_PAX}.`);
  const participants = rawParticipants.map((p, i) => {
    const fullName = clean(p?.fullName, 100);
    if (fullName.length < 2) throw new CrmError('INVALID_PARTICIPANT', `Nama peserta ${i + 1} minimal 2 karakter.`);
    const phoneRaw = clean(p?.phone, 30);
    const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
    if (phoneRaw && !phone) throw new CrmError('INVALID_PARTICIPANT', `Nomor HP peserta ${i + 1} tidak valid.`);
    return { fullName, phone, isOrderer: !!p?.isOrderer, nik: cleanNik(p?.nik, i), passportNumber: cleanPassport(p?.passportNumber, i), birthDate: cleanBirth(p?.birthDate, i) };
  });
  if (participants.filter(p => p.isOrderer).length > 1) throw new CrmError('INVALID_PARTICIPANT', 'Hanya satu peserta yang boleh ditandai sebagai pemesan.');

  const customerPhone = input.customerPhone ? normalizePhone(input.customerPhone) : '';
  if (input.customerPhone && !customerPhone) throw new CrmError('INVALID_PHONE', 'Nomor HP pelanggan tidak valid.');

  const pkgSnap = await db.collection('packages').doc(packageId).get();
  if (!pkgSnap.exists) throw new CrmError('PACKAGE_NOT_FOUND', 'Paket tidak ditemukan.', 404);
  const pkg = pkgSnap.data() || {};
  if (pkg.isCategoryConfig || pkg.isActive === false) throw new CrmError('PACKAGE_INACTIVE', 'Paket ini tidak aktif.', 409);
  const dep = dateOnly(pkg.departureDate);
  if (!dep || dep < todayWIB()) throw new CrmError('PACKAGE_PAST', 'Paket ini sudah berangkat atau tanggalnya belum diisi.', 409);
  const remaining = Number(pkg.quotaRemaining);
  if (Number.isFinite(remaining) && remaining < participants.length) {
    throw new CrmError('SEAT_NOT_ENOUGH', `Sisa seat ${remaining}, dibutuhkan ${participants.length}.`, 409, { quotaRemaining: remaining });
  }

  const leadRaw = clean(input.leadSource, 40);
  const knownLead = LEAD_SOURCES.includes(leadRaw) && leadRaw !== 'Lainnya';
  const leadSource = knownLead ? leadRaw : 'Lainnya';
  const leadSourceOther = knownLead ? '' : (clean(input.leadSourceOther, 60) || (leadRaw && leadRaw !== 'Lainnya' ? leadRaw : 'WhatsApp (CRM WHI)'));

  const closingTcId = clean(input.closingTcId, 80);
  let closingTcName = '';
  if (closingTcId) {
    const tc = await db.collection('tc_sales').doc(closingTcId).get();
    if (!tc.exists || tc.data()?.active === false) throw new CrmError('INVALID_TC', 'TC/Sales yang dipilih tidak ditemukan atau tidak aktif.');
    closingTcName = clean(tc.data()?.name, 80);
  }

  const extraCharges = validateExtras(input.extraCharges, 'Biaya tambahan');
  const extraDiscounts = validateExtras(input.extraDiscounts, 'Potongan harga');
  // opts.keepPayment: saat EDIT tanpa mengubah setoran, setoran lama dipakai apa adanya (tanggalnya boleh sudah > 120 hari), tetap diperiksa terhadap total.
  const payment = ('keepPayment' in opts) ? (opts.keepPayment || null) : (input.payment ? await validatePayment(db, input.payment) : null);
  if (payment) {
    // Pagar salah ketik (mis. kelebihan nol): setoran tidak boleh jauh melebihi total estimasi order.
    const unit = Number(roomMatch === 'Triple' ? (pkg.priceTriple || pkg.priceQuad || pkg.priceMain) : roomMatch === 'Double' ? (pkg.priceDouble || pkg.priceQuad || pkg.priceMain) : (pkg.priceQuad || pkg.priceMain));
    if (unit > 0) {
      const est = unit * participants.length * 1.011 + extraCharges.reduce((a, r) => a + r.amount, 0);
      if (payment.amount > est * 1.02 + 1000) throw new CrmError('PAYMENT_TOO_HIGH', `Nominal setoran (Rp ${payment.amount.toLocaleString('id-ID')}) melebihi total perkiraan order (Rp ${Math.round(est).toLocaleString('id-ID')}). Periksa lagi angkanya.`);
    }
  }
  return {
    requestId, crmCustomerId,
    crmConversationId: clean(input.crmConversationId, 60),
    crmUserId: clean(input.crmUserId, 60),
    crmUserName,
    customerName: clean(input.customerName, 100),
    customerPhone,
    packageId, packageCode: clean(pkg.code, 40), packageName: clean(pkg.name, 160), departureDate: dep,
    roomType: roomMatch, paxCount: participants.length, participants,
    notes: clean(input.notes, 500),
    leadSource, leadSourceOther,
    closingTcId, closingTcName,
    payment, extraCharges, extraDiscounts,
  };
};

const resolveExistingJamaah = async (db, v) => {
  const uniqueJamaahId = async (phone) => {
    if (!phone) return '';
    const ids = await findJamaahIdsByPhone(db, phone);
    return ids.length === 1 ? ids[0] : '';
  };
  const existingJamaahId = await uniqueJamaahId(v.customerPhone);
  const participants = await Promise.all(v.participants.map(async (p) => ({ ...p, existingJamaahId: await uniqueJamaahId(p.phone) })));
  return { existingJamaahId, participants };
};

export const createOrderRequest = async (db, input) => {
  const v = await validateOrderInput(db, input);
  const col = db.collection(REQUEST_COLLECTION);
  const ref = col.doc(`crm_${v.requestId}`);

  // Pengaman ganda #1: id yang sama dikirim ulang (klik dobel / retry) -> kembalikan yang lama.
  const same = await ref.get();
  if (same.exists) return { existing: true, request: publicRequest(ref.id, same.data()) };

  // Cocokkan nomor ke jamaah yang SUDAH ada (hanya bila tepat satu yang cocok), supaya saat diproses
  // staf tidak membuat data jamaah ganda.
  const { existingJamaahId, participants } = await resolveExistingJamaah(db, v);
  v.participants = participants;
  const now = new Date().toISOString();
  const doc = { ...v, existingJamaahId, status: STATUS.PENDING, createdAt: now, updatedAt: now, bookingCodes: [] };

  // Pengaman ganda #2 (ATOMIK): satu pelanggan CRM + satu paket hanya boleh punya SATU permintaan
  // PENDING. Dijaga dokumen kunci di dalam transaksi yang sama dengan pembuatan permintaan,
  // jadi dua klik/dua petugas bersamaan tidak bisa lolos dua-duanya.
  const lockRef = db.collection(LOCK_COLLECTION).doc(lockId(v.crmCustomerId, v.packageId));
  try {
    await db.runTransaction(async (tx) => {
      const [lockSnap, selfSnap] = await Promise.all([tx.get(lockRef), tx.get(ref)]);
      if (selfSnap.exists) throw new CrmError('ALREADY_EXISTS', 'ada', 409, { raceExisting: true });
      if (lockSnap.exists) {
        const holderRef = db.collection(REQUEST_COLLECTION).doc(String(lockSnap.data().requestDocId || '_'));
        const holder = await tx.get(holderRef);
        if (holder.exists && holder.data().status === STATUS.PENDING) {
          throw new CrmError('DUPLICATE_PENDING', 'Order untuk pelanggan dan paket ini sudah menunggu diproses di WHISys.', 409, { request: publicRequest(holder.id, holder.data()) });
        }
      }
      tx.create(ref, doc);
      tx.set(lockRef, { requestDocId: ref.id, crmCustomerId: v.crmCustomerId, packageId: v.packageId, createdAt: now });
    });
  } catch (e) {
    if (e instanceof CrmError && e.extra?.raceExisting) {
      const again = await ref.get();
      return { existing: true, request: publicRequest(ref.id, again.data()) };
    }
    throw e;
  }
  return { existing: false, request: publicRequest(ref.id, doc) };
};

export const listRequestsForCustomer = async (db, crmCustomerId, limit = 20) => {
  const id = clean(crmCustomerId, 60);
  if (!id) throw new CrmError('INVALID_CUSTOMER', 'crmCustomerId wajib diisi.');
  const snap = await db.collection(REQUEST_COLLECTION).where('crmCustomerId', '==', id).get();
  const rows = snap.docs.map(d => publicRequest(d.id, d.data())).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return rows.slice(0, limit);
};

// Pindah status dengan transaksi: hanya dari PENDING.
const transition = async (db, id, patchFn) => {
  const ref = db.collection(REQUEST_COLLECTION).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new CrmError('NOT_FOUND', 'Permintaan order tidak ditemukan.', 404);
    const cur = snap.data();
    if (cur.status !== STATUS.PENDING) throw new CrmError('NOT_PENDING', `Permintaan ini sudah berstatus ${cur.status}.`, 409, { status: cur.status });
    const patch = { ...patchFn(cur), claimedByName: '', claimedAt: '', updatedAt: new Date().toISOString() };
    tx.update(ref, patch);
    tx.delete(db.collection(LOCK_COLLECTION).doc(lockId(cur.crmCustomerId, cur.packageId)));
    return publicRequest(id, { ...cur, ...patch });
  });
};

export const cancelRequestByCrm = async (db, id, { crmCustomerId, crmUserName }) => {
  return transition(db, id, (cur) => {
    if (clean(crmCustomerId, 60) !== cur.crmCustomerId) throw new CrmError('FORBIDDEN', 'Permintaan ini bukan milik pelanggan tersebut.', 403);
    const c = activeClaim(cur);
    if (c) throw new CrmError('CLAIMED', `Order ini sedang dibuka oleh ${c.claimedByName} di WHISys, jadi belum bisa dibatalkan. Coba lagi sebentar lagi.`, 409, { claimedByName: c.claimedByName });
    return { status: STATUS.CANCELLED, cancelledByName: clean(crmUserName, 80), cancelledAt: new Date().toISOString() };
  });
};


// ---------- EDIT order oleh CRM (hanya selama PENDING dan belum dibuka staf) ----------
const NOT_PENDING_MSG = (st) => st === STATUS.PROCESSED
  ? 'Order ini sudah diproses staf WHISys menjadi booking, jadi tidak bisa diubah dari CRM. Perubahan data booking dilakukan staf di WHISys.'
  : `Order ini berstatus ${st}, jadi tidak bisa diubah.`;

const loadOwnPending = async (db, id, crmCustomerId) => {
  const ref = db.collection(REQUEST_COLLECTION).doc(String(id || '').slice(0, 80));
  const snap = await ref.get();
  if (!snap.exists) throw new CrmError('NOT_FOUND', 'Permintaan order tidak ditemukan.', 404);
  const r = snap.data();
  if (clean(crmCustomerId, 60) !== r.crmCustomerId) throw new CrmError('FORBIDDEN', 'Permintaan ini bukan milik pelanggan tersebut.', 403);
  if (r.status !== STATUS.PENDING) throw new CrmError('NOT_PENDING', NOT_PENDING_MSG(r.status), 409, { status: r.status });
  const c = activeClaim(r);
  if (c) throw new CrmError('CLAIMED', `Order ini sedang dibuka oleh ${c.claimedByName} di WHISys. Tunggu sampai staf selesai, lalu coba lagi.`, 409, { claimedByName: c.claimedByName });
  return { ref, r };
};

// Isi form Edit di CRM. NIK/paspor/tgl lahir TIDAK dikirim balik (hanya penanda sudah terisi atau belum).
export const getRequestForEdit = async (db, id, { crmCustomerId }) => {
  const { ref, r } = await loadOwnPending(db, id, crmCustomerId);
  return {
    ...publicRequest(ref.id, r),
    participants: (r.participants || []).map(p => ({ fullName: p.fullName, phone: p.phone || '', isOrderer: !!p.isOrderer, hasNik: !!p.nik, hasPassport: !!p.passportNumber, hasBirthDate: !!p.birthDate })),
    closingTcId: r.closingTcId || '',
    payment: r.payment ? { amount: r.payment.amount, method: r.payment.method, stage: r.payment.stage, date: r.payment.date, accountId: r.payment.accountId || '', notes: r.payment.notes || '', hasProof: !!r.payment.proofFileId, proofName: r.payment.proofName || '' } : null,
    extraCharges: (r.extraCharges || []).map(x => ({ name: x.name, amount: x.amount, notes: x.notes || '' })),
    extraDiscounts: (r.extraDiscounts || []).map(x => ({ name: x.name, amount: x.amount, notes: x.notes || '' })),
    baseUpdatedAt: r.updatedAt || '',
  };
};

// Ubah order yang masih PENDING. Aturan:
//  - body = isi order lengkap seperti saat membuat (paket, kamar, peserta, ...) + baseUpdatedAt dari getRequestForEdit.
//  - peserta: {keepFrom: indeks peserta lama} mewarisi NIK/paspor/tgl lahir yang sudah tersimpan bila kolomnya dikosongkan;
//    {clearIdentity:true} menghapusnya.
//  - payment: tidak dikirim = setoran lama tetap; null = hapus; objek = ganti ({keepProof:true} = pertahankan bukti lama).
//  - ditolak bila staf sudah membuka (klaim), sudah diproses/dibatalkan, atau datanya berubah sejak dibuka (baseUpdatedAt).
export const updateOrderRequest = async (db, id, input) => {
  const { ref, r: cur0 } = await loadOwnPending(db, id, input?.crmCustomerId);
  const STALE = () => new CrmError('STALE', 'Order ini baru saja berubah. Tutup lalu buka Edit Order lagi supaya memakai data terbaru.', 409);
  if (!input?.baseUpdatedAt || String(input.baseUpdatedAt) !== String(cur0.updatedAt || '')) throw STALE();

  const raw = Array.isArray(input.participants) ? input.participants : [];
  const hasPayKey = Object.prototype.hasOwnProperty.call(input, 'payment');
  const opts = hasPayKey ? {} : { keepPayment: cur0.payment || null };
  const v = await validateOrderInput(db, {
    ...input,
    requestId: cur0.requestId || String(ref.id).replace(/^crm_/, ''),
    crmCustomerId: cur0.crmCustomerId,
    customerName: cur0.customerName, customerPhone: cur0.customerPhone,
    crmConversationId: cur0.crmConversationId, crmUserId: input.crmUserId || cur0.crmUserId,
  }, opts);

  if (hasPayKey && v.payment && !v.payment.proofFileId && input.payment?.keepProof && cur0.payment?.proofFileId) {
    v.payment.proofFileId = cur0.payment.proofFileId; v.payment.proofName = cur0.payment.proofName || '';
  }
  // Warisi identitas peserta lama (hanya kolom yang dikosongkan; yang diisi ulang menimpa).
  v.participants = v.participants.map((p, i) => {
    const rp = raw[i] || {};
    const k = Number.isInteger(rp.keepFrom) ? rp.keepFrom : -1;
    const old = k >= 0 ? (cur0.participants || [])[k] : null;
    if (!old || rp.clearIdentity) return p;
    return { ...p, nik: p.nik || old.nik || '', passportNumber: p.passportNumber || old.passportNumber || '', birthDate: p.birthDate || old.birthDate || '' };
  });
  const { existingJamaahId, participants } = await resolveExistingJamaah(db, { ...v, customerPhone: cur0.customerPhone || '' });

  const lockOf = (pkgId) => db.collection(LOCK_COLLECTION).doc(lockId(cur0.crmCustomerId, pkgId));
  const now = new Date().toISOString();
  const patch = {
    packageId: v.packageId, packageCode: v.packageCode, packageName: v.packageName, departureDate: v.departureDate,
    roomType: v.roomType, paxCount: participants.length, participants,
    notes: v.notes, leadSource: v.leadSource, leadSourceOther: v.leadSourceOther, closingTcId: v.closingTcId, closingTcName: v.closingTcName,
    payment: v.payment, extraCharges: v.extraCharges, extraDiscounts: v.extraDiscounts, existingJamaahId,
    updatedAt: now, editedAt: now, editedByName: clean(input.crmUserName, 80), editCount: (cur0.editCount || 0) + 1,
  };
  if (!patch.editedByName) throw new CrmError('INVALID_USER', 'crmUserName wajib diisi.');

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new CrmError('NOT_FOUND', 'Permintaan order tidak ditemukan.', 404);
    const cur = snap.data();
    if (cur.status !== STATUS.PENDING) throw new CrmError('NOT_PENDING', NOT_PENDING_MSG(cur.status), 409, { status: cur.status });
    if (String(cur.updatedAt || '') !== String(cur0.updatedAt || '')) throw STALE();
    const c = activeClaim(cur);
    if (c) throw new CrmError('CLAIMED', `Order ini sedang dibuka oleh ${c.claimedByName} di WHISys. Tunggu sampai staf selesai, lalu coba lagi.`, 409, { claimedByName: c.claimedByName });
    const same = cur.packageId === v.packageId;
    const oldLock = lockOf(cur.packageId); const newLock = lockOf(v.packageId);
    const oldLockSnap = await tx.get(oldLock);
    let newLockSnap = null; let holder = null;
    if (!same) {
      newLockSnap = await tx.get(newLock);
      if (newLockSnap.exists) { holder = await tx.get(db.collection(REQUEST_COLLECTION).doc(String(newLockSnap.data().requestDocId || '_'))); }
      if (holder && holder.exists && holder.id !== ref.id && holder.data().status === STATUS.PENDING) {
        throw new CrmError('DUPLICATE_PENDING', 'Pelanggan ini sudah punya order lain yang menunggu untuk paket tersebut.', 409, { request: publicRequest(holder.id, holder.data()) });
      }
    }
    tx.update(ref, patch);
    if (!same && oldLockSnap.exists && oldLockSnap.data().requestDocId === ref.id) tx.delete(oldLock);
    tx.set(newLock, { requestDocId: ref.id, crmCustomerId: cur0.crmCustomerId, packageId: v.packageId, createdAt: (same && oldLockSnap.exists ? oldLockSnap.data().createdAt : now) || now });
  });
  return publicRequest(ref.id, { ...cur0, ...patch });
};

// ---------- Klaim lunak oleh staf WHISys ----------
export const claimRequest = async (db, id, { staffName, force } = {}) => {
  const ref = db.collection(REQUEST_COLLECTION).doc(String(id || '').slice(0, 80));
  const name = clean(staffName, 80);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new CrmError('NOT_FOUND', 'Permintaan order tidak ditemukan.', 404);
    const cur = snap.data();
    if (cur.status !== STATUS.PENDING) throw new CrmError('NOT_PENDING', `Permintaan ini sudah berstatus ${cur.status}.`, 409, { status: cur.status });
    const c = activeClaim(cur);
    if (c && c.claimedByName !== name && !force) throw new CrmError('CLAIMED', `Order ini sedang dibuka oleh ${c.claimedByName}.`, 409, { claimedByName: c.claimedByName });
    const patch = { claimedByName: name, claimedAt: new Date().toISOString() };
    tx.update(ref, patch);
    return staffRequest(ref.id, { ...cur, ...patch });
  });
};

export const releaseClaim = async (db, id, { staffName } = {}) => {
  const ref = db.collection(REQUEST_COLLECTION).doc(String(id || '').slice(0, 80));
  const name = clean(staffName, 80);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const cur = snap.data();
    if (cur.status !== STATUS.PENDING || !cur.claimedByName) return;
    if (cur.claimedByName !== name && activeClaim(cur)) return; // klaim milik staf lain yang masih aktif: jangan dilepas
    tx.update(ref, { claimedByName: '', claimedAt: '' });
  });
  return { released: true };
};

export const markProcessed = async (db, id, { bookingCodes, staffName }) => {
  const codes = (Array.isArray(bookingCodes) ? bookingCodes : []).map(c => clean(c, 30)).filter(Boolean).slice(0, MAX_PAX);
  if (!codes.length) throw new CrmError('INVALID_BOOKING', 'Kode booking wajib diisi.');
  return transition(db, id, () => ({ status: STATUS.PROCESSED, bookingCodes: codes, processedByName: clean(staffName, 80), processedAt: new Date().toISOString() }));
};

export const markRejected = async (db, id, { reason, staffName }) => {
  const r = clean(reason, 300);
  if (r.length < 3) throw new CrmError('INVALID_REASON', 'Alasan penolakan wajib diisi (minimal 3 karakter).');
  return transition(db, id, () => ({ status: STATUS.REJECTED, rejectReason: r, processedByName: clean(staffName, 80), processedAt: new Date().toISOString() }));
};

export const listPendingForStaff = async (db) => {
  const [pending, recent] = await Promise.all([
    db.collection(REQUEST_COLLECTION).where('status', '==', STATUS.PENDING).get(),
    db.collection(REQUEST_COLLECTION).orderBy('updatedAt', 'desc').limit(30).get(),
  ]);
  const pend = pending.docs.map(d => staffRequest(d.id, d.data())).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const done = recent.docs.filter(d => d.data().status !== STATUS.PENDING).map(d => publicRequest(d.id, d.data())).slice(0, 15);
  return { pending: pend, recent: done };
};
