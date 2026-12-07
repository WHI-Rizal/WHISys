// =====================================================================
// Perbaikan audit 7 Des 2026 (#1) — "omset dobel" di Laba Rugi & Akui
// Pendapatan.
//
// Masalahnya: Laba Rugi & tombol "Akui Pendapatan" (LaporanKeuanganModule)
// menjumlah SEMUA dokumen payments_income per paket. Padahal:
//  - Booking yang DIBATALKAN dengan refund: uang refund-nya udah keluar
//    (ke Kas/Bank atau ke Saldo Deposit), tapi setoran aslinya tetap
//    kehitung omset paket itu.
//  - Booking yang DI-RESCHEDULE: setorannya dikonversi jadi Saldo Deposit
//    lalu dipakai bayar booking baru di paket tujuan (dicatat lagi sebagai
//    setoran "Saldo Deposit" di paket tujuan). Uang yang sama kehitung omset
//    di paket lama DAN paket baru.
//
// Solusinya: tambahkan baris KOREKSI virtual (nominal negatif, nggak
// disimpan ke database) per booking batal/reschedule, supaya omset paket =
// uang yang beneran tertahan di paket itu:
//  - Batal: dikurangi refundAmount (bagian yang hangus/forfeit TETAP jadi
//    omset — memang pendapatan perusahaan).
//  - Reschedule: dikurangi seluruh setoran booking lama (uangnya pindah
//    utuh ke paket tujuan).
// File ini sengaja murni (tanpa Firebase) biar gampang dites.
// =====================================================================

const PENDAPATAN_CODE = '4101'; // = ACC.PENDAPATAN di src/lib/journal.js

const sumPaymentsByBooking = (paymentsIncome) => {
  const map = new Map();
  (paymentsIncome || []).forEach(p => {
    if (!p?.bookingId) return;
    map.set(p.bookingId, (map.get(p.bookingId) || 0) + (Number(p.amount) || 0));
  });
  return map;
};

export const buildRevenueAdjustments = (paymentsIncome, bookings) => {
  const paidByBooking = sumPaymentsByBooking(paymentsIncome);
  const adjustments = [];
  (bookings || []).forEach(b => {
    const paid = Math.round(paidByBooking.get(b.id) || 0);
    if (paid <= 0) return;
    let amount = 0;
    let label = '';
    let date = '';
    if (b.status === 'cancelled') {
      amount = Math.min(paid, Math.max(0, Math.round(Number(b.refundAmount) || 0)));
      label = 'Koreksi: refund pembatalan';
      date = b.cancelledAt || b.updatedAt || b.createdAt || '';
    } else if (b.status === 'rescheduled') {
      amount = paid;
      label = `Koreksi: pindah ke ${b.rescheduledToBookingCode || 'booking baru'} (reschedule)`;
      date = b.rescheduledAt || b.updatedAt || b.createdAt || '';
    }
    if (amount <= 0) return;
    adjustments.push({
      id: `rev_adj_${b.id}`,
      isRevenueAdjustment: true,
      adjustmentType: b.status,
      bookingId: b.id,
      bookingCode: b.bookingCode || '',
      jamaahName: b.jamaahName || '',
      packageId: b.packageId || '',
      packageName: b.packageName || '',
      amount: -amount,
      paymentMethod: label,
      paymentStage: 'Koreksi',
      notes: label,
      createdAt: date,
    });
  });
  return adjustments;
};

// Daftar setoran + baris koreksi. Dipakai sebagai pengganti payments_income
// mentah di tab Laba Rugi.
export const buildRevenueTransactions = (paymentsIncome, bookings) => [
  ...(paymentsIncome || []),
  ...buildRevenueAdjustments(paymentsIncome, bookings),
];

// Booking yang jurnal batal/reschedule-nya (source 'booking_cancel_refund',
// sourceDocId `refund_<bookingId>`) mendebit akun 4101 Pendapatan — artinya
// waktu batal paketnya UDAH diakui, jadi refund itu udah langsung ngurangin
// Pendapatan di jurnal. Koreksi virtual untuk booking ini JANGAN dikurangkan
// lagi dari nominal jurnal "Akui Pendapatan" (kalau paketnya diakui ulang),
// biar nggak kepotong dua kali.
export const refundBookingIdsHittingRevenue = (journalEntries) => {
  const set = new Set();
  (journalEntries || []).forEach(je => {
    if (je?.source !== 'booking_cancel_refund') return;
    const sid = String(je.sourceDocId || '');
    if (!sid.startsWith('refund_')) return;
    if ((je.lines || []).some(l => l.accountCode === PENDAPATAN_CODE && (Number(l.debit) || 0) > 0)) {
      set.add(sid.slice('refund_'.length));
    }
  });
  return set;
};

// Jurnal "Akui Pendapatan" TERAKHIR untuk satu paket — dipakai "Batalkan
// Pengakuan" supaya membalik PERSIS baris yang dulu diposting (bukan
// menghitung ulang dari data sekarang, yang bisa beda nominal).
export const latestRecognitionEntry = (journalEntries, packageId) => {
  const list = (journalEntries || []).filter(je => je?.source === 'revenue_recognition' && je.sourceDocId === packageId);
  if (list.length === 0) return null;
  return list.sort((a, b) => String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || '')))[0];
};
