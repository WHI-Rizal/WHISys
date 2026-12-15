// Antrean "Setoran dari CRM": tim CRM mengajukan setoran (cicilan/pelunasan) lengkap dengan bukti; Finance WHISys
// memprosesnya lewat modal "Catat Setoran" yang sudah ada (terisi otomatis). CRM TIDAK menulis kas/jurnal/saldo.
// Server saja (Admin SDK).
import crypto from 'crypto';
import { normalizePhone, findJamaahIdsByPhone } from './crmData';
import { CrmError } from './crmConst';
import { validatePayment } from './crmOrders';

export const PAY_COLLECTION = 'crm_payment_requests';
export const PAY_LOCK_COLLECTION = 'crm_payment_locks';
export const PAY_STATUS = { PENDING: 'PENDING', PROCESSED: 'PROCESSED', REJECTED: 'REJECTED', CANCELLED: 'CANCELLED' };
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const lockId = (groupCode, p) => crypto.createHash('sha1').update(`${groupCode}|${p.amount}|${p.date}|${p.method}`).digest('hex');

export const publicPaymentRequest = (id, r) => ({
  id, requestId: r.requestId || id, status: r.status,
  crmCustomerId: r.crmCustomerId || '', groupCode: r.groupCode || '', bookingCodes: r.bookingCodes || [],
  packageName: r.packageName || '', jamaahNames: r.jamaahNames || [],
  payment: { amount: r.payment?.amount || 0, method: r.payment?.method || '', stage: r.payment?.stage || '', date: r.payment?.date || '', accountName: r.payment?.accountName || '', notes: r.payment?.notes || '', hasProof: !!r.payment?.proofFileId },
  crmUserName: r.crmUserName || '', createdAt: r.createdAt || '', updatedAt: r.updatedAt || '',
  processedAt: r.processedAt || '', processedByName: r.processedByName || '', rejectReason: r.rejectReason || '',
});
export const staffPaymentRequest = (id, r) => ({
  ...publicPaymentRequest(id, r), bookingIds: r.bookingIds || [], ordererName: r.ordererName || '', remainingAtRequest: r.remainingAtRequest ?? null,
  payment: { ...(r.payment || {}) },
});

export const createPaymentRequest = async (db, input) => {
  const requestId = String(input?.requestId || '');
  if (!ID_RE.test(requestId)) throw new CrmError('INVALID_REQUEST_ID', 'requestId harus 8-64 karakter huruf/angka/_/-.');
  const crmCustomerId = clean(input.crmCustomerId, 60);
  if (!crmCustomerId) throw new CrmError('INVALID_CUSTOMER', 'crmCustomerId wajib diisi.');
  const crmUserName = clean(input.crmUserName, 80);
  if (!crmUserName) throw new CrmError('INVALID_USER', 'crmUserName wajib diisi.');
  const phone = normalizePhone(input.customerPhone);
  if (!phone) throw new CrmError('INVALID_PHONE', 'Nomor pelanggan wajib diisi untuk mencocokkan booking.');
  const bookingId = clean(input.bookingId, 80);
  if (!bookingId) throw new CrmError('INVALID_BOOKING', 'Pilih booking yang dibayar.');

  const ref = db.collection(PAY_COLLECTION).doc(`crm_${requestId}`);
  const same = await ref.get();
  if (same.exists) return { existing: true, request: publicPaymentRequest(ref.id, same.data()) };

  const bs = await db.collection('bookings').doc(bookingId).get();
  if (!bs.exists) throw new CrmError('NOT_FOUND', 'Booking tidak ditemukan.', 404);
  const b0 = bs.data();
  // Booking harus milik nomor ini (peserta atau pemesan) — mencegah setoran salah alamat.
  const ids = await findJamaahIdsByPhone(db, phone);
  if (!ids.length || !(ids.includes(b0.jamaahId) || ids.includes(b0.ordererId))) throw new CrmError('FORBIDDEN', 'Booking ini tidak terkait dengan nomor pelanggan tersebut.', 403);

  const groupCode = b0.groupBookingCode || b0.bookingCode || '';
  let items = [{ id: bs.id, ...b0 }];
  if (b0.groupBookingCode) {
    const gs = await db.collection('bookings').where('groupBookingCode', '==', b0.groupBookingCode).get();
    items = gs.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  items = items.filter(b => (b.status || 'active') === 'active');
  if (!items.length) throw new CrmError('BOOKING_CLOSED', 'Booking ini sudah dibatalkan/dipindah, tidak bisa menerima setoran.', 409);
  items.sort((a, b) => (a.groupPaxIndex ?? 0) - (b.groupPaxIndex ?? 0));
  const remaining = items.reduce((a, b) => a + (Number(b.totalAmount) || 0) - (Number(b.totalPaid) || 0), 0);
  if (remaining <= 0) throw new CrmError('ALREADY_PAID', 'Booking ini sudah lunas, tidak ada sisa tagihan.', 409);

  const payment = await validatePayment(db, input.payment);
  if (payment.amount > remaining + 1000) {
    throw new CrmError('PAYMENT_TOO_HIGH', `Nominal setoran (Rp ${payment.amount.toLocaleString('id-ID')}) melebihi sisa tagihan (Rp ${remaining.toLocaleString('id-ID')}).`, 409, { remaining });
  }
  const now = new Date().toISOString();
  const doc = {
    requestId, status: PAY_STATUS.PENDING, crmCustomerId, crmUserId: clean(input.crmUserId, 60), crmUserName, customerPhone: phone,
    groupCode, bookingIds: items.map(b => b.id), bookingCodes: items.map(b => b.bookingCode || ''), packageName: items[0].packageName || '',
    jamaahNames: items.map(b => clean(b.jamaahName, 100)), ordererName: clean(items[0].ordererName, 100), remainingAtRequest: remaining,
    payment, createdAt: now, updatedAt: now,
  };
  const lockRef = db.collection(PAY_LOCK_COLLECTION).doc(lockId(groupCode, payment));
  try {
    await db.runTransaction(async (tx) => {
      const [lockSnap, selfSnap] = await Promise.all([tx.get(lockRef), tx.get(ref)]);
      if (selfSnap.exists) throw new CrmError('ALREADY_EXISTS', 'ada', 409, { raceExisting: true });
      if (lockSnap.exists) {
        const holder = await tx.get(db.collection(PAY_COLLECTION).doc(String(lockSnap.data().requestDocId || '_')));
        if (holder.exists && holder.data().status === PAY_STATUS.PENDING) {
          throw new CrmError('DUPLICATE_PENDING', 'Setoran dengan nominal, tanggal, dan metode yang sama sudah menunggu diproses di WHISys.', 409, { request: publicPaymentRequest(holder.id, holder.data()) });
        }
      }
      tx.create(ref, doc);
      tx.set(lockRef, { requestDocId: ref.id, groupCode, createdAt: now });
    });
  } catch (e) {
    if (e instanceof CrmError && e.extra?.raceExisting) { const again = await ref.get(); return { existing: true, request: publicPaymentRequest(ref.id, again.data()) }; }
    throw e;
  }
  return { existing: false, request: publicPaymentRequest(ref.id, doc) };
};

export const listPaymentRequestsForCustomer = async (db, crmCustomerId, limit = 20) => {
  const id = clean(crmCustomerId, 60);
  if (!id) throw new CrmError('INVALID_CUSTOMER', 'crmCustomerId wajib diisi.');
  const snap = await db.collection(PAY_COLLECTION).where('crmCustomerId', '==', id).get();
  return snap.docs.map(d => publicPaymentRequest(d.id, d.data())).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
};

const transition = async (db, id, patchFn) => {
  const ref = db.collection(PAY_COLLECTION).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new CrmError('NOT_FOUND', 'Pengajuan setoran tidak ditemukan.', 404);
    const cur = snap.data();
    if (cur.status !== PAY_STATUS.PENDING) throw new CrmError('NOT_PENDING', `Pengajuan ini sudah berstatus ${cur.status}.`, 409, { status: cur.status });
    const patch = { ...patchFn(cur), updatedAt: new Date().toISOString() };
    tx.update(ref, patch);
    tx.delete(db.collection(PAY_LOCK_COLLECTION).doc(lockId(cur.groupCode, cur.payment)));
    return publicPaymentRequest(id, { ...cur, ...patch });
  });
};
export const cancelPaymentByCrm = (db, id, { crmCustomerId, crmUserName }) => transition(db, id, (cur) => {
  if (clean(crmCustomerId, 60) !== cur.crmCustomerId) throw new CrmError('FORBIDDEN', 'Pengajuan ini bukan milik pelanggan tersebut.', 403);
  return { status: PAY_STATUS.CANCELLED, cancelledByName: clean(crmUserName, 80), cancelledAt: new Date().toISOString() };
});
export const markPaymentProcessed = (db, id, { staffName }) => transition(db, id, () => ({ status: PAY_STATUS.PROCESSED, processedByName: clean(staffName, 80), processedAt: new Date().toISOString() }));
export const markPaymentRejected = (db, id, { reason, staffName }) => {
  const r = clean(reason, 300);
  if (r.length < 3) throw new CrmError('INVALID_REASON', 'Alasan penolakan wajib diisi (minimal 3 karakter).');
  return transition(db, id, () => ({ status: PAY_STATUS.REJECTED, rejectReason: r, processedByName: clean(staffName, 80), processedAt: new Date().toISOString() }));
};
export const listPaymentsForStaff = async (db) => {
  const [pending, recent] = await Promise.all([
    db.collection(PAY_COLLECTION).where('status', '==', PAY_STATUS.PENDING).get(),
    db.collection(PAY_COLLECTION).orderBy('updatedAt', 'desc').limit(30).get(),
  ]);
  return {
    pending: pending.docs.map(d => staffPaymentRequest(d.id, d.data())).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))),
    recent: recent.docs.filter(d => d.data().status !== PAY_STATUS.PENDING).map(d => publicPaymentRequest(d.id, d.data())).slice(0, 15),
  };
};
