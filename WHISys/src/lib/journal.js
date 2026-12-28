// =====================================================================
// Jurnal Umum / Chart of Accounts — mesin akuntansi jurnal ganda WHISys
// =====================================================================
// File ini SATU-SATUNYA tempat yang boleh nulis ke collection
// `journal_entries`. Semua modul (BookingsModule, FinanceModule) manggil
// helper di sini PERSIS di titik yang sama dengan addDoc/updateDoc
// transaksi aslinya (payments_income, payments_vendor,
// expenses_operational, bookings, dst) — bukan ngerombak flow yang udah
// ada, cuma nambahin "sisi jurnal"-nya di sebelahnya.
//
// KENAPA gini strukturnya (bukan double-entry generik lepas dari bisnis):
// - Setiap akun & mapping jurnal di bawah ini SENGAJA dipetakan lurus dari
//   mekanisme yang UDAH ADA di app (revenueRecognized/recognizedAt per
//   paket, paymentMethod 'Saldo Deposit', payMethod 'Saldo Deposit
//   Vendor', dll) — biar Neraca/Buku Besar/Jurnal SELALU nyambung sama
//   angka Laba Rugi yang udah ditampilin FinanceModule.jsx, bukan jadi
//   sumber kebenaran kedua yang bisa beda sendiri.
// - "Piutang Jamaah" di-posting PENUH sebesar totalAmount begitu booking
//   dibuat (bukan cuma pas ada setoran) — pola standar akuntansi akrual
//   "akui piutang penuh saat kontrak/booking terjadi, kurangi tiap ada
//   pembayaran". Ini juga bikin Piutang Jamaah di Neraca itu ANGKA HASIL
//   JURNAL (bisa diaudit), bukan cuma live-sum field totalAmount-totalPaid.
//
// Sebagian besar fungsi di sini NON-ATOMIC (sequential await biasa, niru
// gaya adjustAccountBalance/dkk yang udah ada di FinanceModule.jsx) — TAPI
// (ditambahin 14 Sep 2026, nyusul insiden selisih Piutang Jamaah yang
// akar masalahnya persis di titik ini: `postIncomePayment` gagal keposting
// tanpa ketauan) dua alur PALING SERING & PALING BERISIKO — booking baru
// & setoran jamaah — SEKARANG BISA di-posting ATOMIK bareng dokumen
// aslinya lewat parameter `batch` opsional (lihat `postBookingCreated`/
// `postIncomePayment` di bawah, dan `buildJournalEntryDoc`/
// `setJournalEntryInBatch`). Kalau pemanggil ngasih `batch` (dari
// `writeBatch(db)`), fungsi ini nulis ke batch itu (BUKAN addDoc
// terpisah) — begitu `batch.commit()` dipanggil, dokumen transaksi ASLI
// (booking/setoran) dan JURNAL-nya SAMA-SAMA sukses atau SAMA-SAMA gagal,
// nggak ada lagi celah "dokumen kesimpen tapi jurnalnya diam-diam gagal".
// Fungsi lain yang levelnya lebih jarang/kecil resikonya (biaya vendor,
// opex, dst) TETAP pola lama (addDoc + `.catch()` + alert ke user) —
// bisa disusul dibikin atomik juga kalau perlu, tapi 2 alur di atas yang
// paling prioritas karena PALING SERING kejadian & paling gede dampaknya
// ke Neraca kalau sampai bolong.

import { db } from './firebase';
import {
  collection, addDoc, doc, getDoc, setDoc, deleteDoc, query, where, getDocs, orderBy, writeBatch
} from 'firebase/firestore';
import { calculatePPN, isPpnExemptType } from './ppn';

// ---------------------------------------------------------------------
// Chart of Accounts (COA) — daftar akun tetap/sistem. Kode dipakai juga
// sebagai document ID di collection `chart_of_accounts`, jadi seeding-nya
// idempotent (setDoc by code, aman dijalanin ulang).
// ---------------------------------------------------------------------
export const COA = [
  { code: '1101', name: 'Kas & Bank', type: 'Aset', normalBalance: 'debit' },
  { code: '1102', name: 'Piutang Settlement EDC', type: 'Aset', normalBalance: 'debit' },
  { code: '1201', name: 'Piutang Jamaah', type: 'Aset', normalBalance: 'debit' },
  { code: '1301', name: 'Piutang Deposit Vendor', type: 'Aset', normalBalance: 'debit' },
  { code: '1401', name: 'Biaya Dibayar Dimuka', type: 'Aset', normalBalance: 'debit' },
  { code: '1501', name: 'Piutang Afiliasi (Antar PT)', type: 'Aset', normalBalance: 'debit' },
  { code: '2101', name: 'Utang Deposit Jamaah', type: 'Liabilitas', normalBalance: 'credit' },
  { code: '2201', name: 'Pendapatan Diterima Dimuka', type: 'Liabilitas', normalBalance: 'credit' },
  { code: '2301', name: 'Hutang Vendor (Utang Usaha)', type: 'Liabilitas', normalBalance: 'credit' },
  { code: '2401', name: 'PPN Keluaran', type: 'Liabilitas', normalBalance: 'credit' },
  { code: '2501', name: 'Hutang Afiliasi (Antar PT)', type: 'Liabilitas', normalBalance: 'credit' },
  { code: '3101', name: 'Modal / Laba Ditahan', type: 'Ekuitas', normalBalance: 'credit' },
  { code: '4101', name: 'Pendapatan Jasa Perjalanan', type: 'Pendapatan', normalBalance: 'credit' },
  { code: '5101', name: 'Beban Pokok Penjualan (HPP)', type: 'Beban', normalBalance: 'debit' },
  { code: '5201', name: 'Beban Operasional', type: 'Beban', normalBalance: 'debit' },
  { code: '5301', name: 'Biaya Penalty/Materialized', type: 'Beban', normalBalance: 'debit' },
];

const COA_NAME_BY_CODE = COA.reduce((acc, a) => { acc[a.code] = a.name; return acc; }, {});

// Alias kode akun biar titik pemanggilan gampang dibaca (ACC.KAS_BANK,
// dst) tanpa harus apal angka kodenya.
export const ACC = {
  KAS_BANK: '1101',
  PIUTANG_SETTLEMENT_EDC: '1102',
  PIUTANG_JAMAAH: '1201',
  PIUTANG_DEPOSIT_VENDOR: '1301',
  BIAYA_DIBAYAR_DIMUKA: '1401',
  PIUTANG_AFILIASI: '1501',
  UTANG_DEPOSIT_JAMAAH: '2101',
  PENDAPATAN_DITERIMA_DIMUKA: '2201',
  HUTANG_VENDOR: '2301',
  PPN_KELUARAN: '2401',
  HUTANG_AFILIASI: '2501',
  MODAL: '3101',
  PENDAPATAN: '4101',
  HPP: '5101',
  OPEX: '5201',
  BIAYA_PENALTY: '5301',
};

// Bikin 1 baris jurnal. `extra` dipakai buat nempelin info tambahan yang
// nggak keliatan dari accountCode doang:
// - accountId/accountName (KHUSUS baris yang nyentuh akun 1101 Kas & Bank)
//   biar baris itu bisa dilacak balik ke doc `financial_accounts` mana
//   persisnya — dipakai laporan Arus Kas & rekonsiliasi saldo kas per rekening.
// - category (KHUSUS baris yang nyentuh akun 5201 Beban Operasional) biar
//   baris itu bisa difilter/dipecah per kategori biaya di Buku Besar &
//   breakdown Laba Rugi, sama kayak Kas & Bank dipecah per rekening — jadi
//   kategori baru yang ditambah user (lewat "Kelola Kategori") otomatis
//   ikut kejurnal & muncul di Buku Besar juga, bukan cuma di P&L.
const glLine = (code, debit = 0, credit = 0, extra = {}) => ({
  accountCode: code,
  accountName: COA_NAME_BY_CODE[code] || code,
  debit: Math.round(Number(debit) || 0),
  credit: Math.round(Number(credit) || 0),
  ...(extra.accountId ? { accountId: extra.accountId } : {}),
  ...(extra.accountName ? { financialAccountName: extra.accountName } : {}),
  ...(extra.category ? { category: extra.category } : {}),
});

// Seed Chart of Accounts sekali (idempotent — setDoc by code, aman
// dipanggil berkali-kali). Dipanggil otomatis begitu modul Laporan
// Keuangan dibuka pertama kali, dan juga dipanggil di awal migrasi.
export const seedChartOfAccounts = async () => {
  const created = [];
  for (const acc of COA) {
    const ref = doc(db, 'chart_of_accounts', acc.code);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, { ...acc, createdAt: new Date().toISOString() });
      created.push(acc.code);
    }
  }
  return created;
};

// ---------------------------------------------------------------------
// Inti: posting 1 entry jurnal. Nolak (throw) kalau debit != kredit —
// SEMUA pemanggil di bawah ini WAJIB balance sebelum sampai sini, jadi
// kalau ini nge-throw berarti ada bug di salah satu helper/pemanggilnya,
// bukan kondisi normal yang perlu ditolerir diam-diam.
// ---------------------------------------------------------------------
// Bangun & validasi isi 1 dokumen jurnal (balance check, buang baris
// kosong, isi default) TANPA nulis ke Firestore — dipakai bareng oleh
// `postJournalEntry` (jalur lama, `addDoc` sendirian) dan
// `setJournalEntryInBatch` (jalur baru, atomik bareng dokumen transaksi
// aslinya lewat `writeBatch`). SATU-SATUNYA tempat aturan balance
// ditegakkan, biar dua jalur itu nggak bisa pernah beda perilaku.
const buildJournalEntryDoc = ({
  date, description, source, sourceDocId, reference, lines,
  createdByUid, createdByName, isManual = false, isReversal = false
}) => {
  const validLines = (lines || []).filter(l => (l.debit || 0) !== 0 || (l.credit || 0) !== 0);
  const totalDebit = validLines.reduce((a, l) => a + (Number(l.debit) || 0), 0);
  const totalCredit = validLines.reduce((a, l) => a + (Number(l.credit) || 0), 0);

  if (validLines.length === 0) return null; // nggak ada nominal, nggak usah bikin entry kosong

  if (Math.abs(totalDebit - totalCredit) > 1) { // toleransi Rp1 buat pembulatan
    throw new Error(`Jurnal tidak balance (Debit Rp${totalDebit.toLocaleString('id-ID')} vs Kredit Rp${totalCredit.toLocaleString('id-ID')}) — "${description}". Segera lapor ke tim IT.`);
  }

  return {
    date: date || new Date().toISOString(),
    description: description || '-',
    source: source || 'manual',
    sourceDocId: sourceDocId || '',
    reference: reference || '',
    lines: validLines,
    totalDebit,
    totalCredit,
    isManual,
    isReversal,
    createdByUid: createdByUid || '',
    createdByName: createdByName || '',
    createdAt: new Date().toISOString()
  };
};

export const postJournalEntry = async (params) => {
  const data = buildJournalEntryDoc(params);
  if (!data) return null;
  return addDoc(collection(db, 'journal_entries'), data);
};

// Versi ATOMIK — nulis ke `batch` (dari `writeBatch(db)`) yang udah
// dipegang pemanggil, BUKAN `addDoc` sendirian. Pemanggil WAJIB bikin doc
// ref-nya sendiri dulu (`doc(collection(db, 'journal_entries'))`) SEBELUM
// manggil ini, biar id-nya bisa langsung dipakai (misal buat notifikasi)
// tanpa nunggu commit. Balik `null` (bukan nulis apapun ke batch) kalau
// nominalnya 0 — SAMA PERSIS perilaku `postJournalEntry` biasa.
const setJournalEntryInBatch = (batch, journalRef, params) => {
  const data = buildJournalEntryDoc(params);
  if (!data) return null;
  batch.set(journalRef, data);
  return journalRef;
};

// ---------------------------------------------------------------------
// Helper per-event — dipanggil dari titik yang sama persis dengan
// addDoc/updateDoc transaksi aslinya di BookingsModule.jsx & FinanceModule.jsx.
// Semua "amount <= 0 → return null" (skip diam-diam, bukan error) biar
// pemanggil nggak perlu cek nominal dulu sebelum manggil.
// ---------------------------------------------------------------------

// 1. Booking baru dibuat — akui piutang & pendapatan diterima dimuka
//    PENUH sebesar totalAmount (bukan cuma sebesar DP yang udah masuk).
//    `batch` OPSIONAL (dari `writeBatch(db)`) — kalau diisi, jurnal ini
//    ditulis ATOMIK bareng batch itu (biasanya batch yang sama juga
//    nulis dokumen booking-nya sendiri), BUKAN `addDoc` terpisah. Lihat
//    catatan panjang di atas file ini kenapa ini penting.
export const postBookingCreated = async ({ bookingId, bookingCode, totalAmount, date, createdByUid, createdByName, batch }) => {
  const amt = Number(totalAmount) || 0;
  if (amt <= 0) return null;
  const params = {
    date, description: `Booking baru ${bookingCode || bookingId}`,
    source: 'booking_created', sourceDocId: bookingId, reference: bookingCode || '',
    lines: [
      glLine(ACC.PIUTANG_JAMAAH, amt, 0),
      glLine(ACC.PENDAPATAN_DITERIMA_DIMUKA, 0, amt),
    ],
    createdByUid, createdByName
  };
  if (batch) return setJournalEntryInBatch(batch, doc(collection(db, 'journal_entries')), params);
  return postJournalEntry(params);
};

// 2. Setoran/pembayaran jamaah masuk (payments_income) — kurangi Piutang
//    Jamaah, sisi lain Kas/Bank (atau Utang Deposit Jamaah kalau
//    dibayar pakai Saldo Deposit customer). `batch` opsional, sama kayak
//    postBookingCreated di atas.
export const postIncomePayment = async ({ paymentId, bookingCode, amount, paymentMethod, accountId, accountName, date, createdByUid, createdByName, batch, mdrAmount = 0, pendingSettlement = false }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  const viaDeposit = paymentMethod === 'Saldo Deposit';
  // Potongan MDR (EDC/QRIS) — kalau ada, Kas/Bank yang kecatet cuma
  // yang BERSIH masuk rekening (sesuai mutasi bank beneran), dan
  // selisihnya langsung kebaca sebagai Biaya Admin EDC di entry yang sama.
  const fee = (viaDeposit || pendingSettlement) ? 0 : Math.max(0, Math.min(amt, Number(mdrAmount) || 0));
  const netAmt = amt - fee;
  const lines = [];
  if (viaDeposit) {
    lines.push(glLine(ACC.UTANG_DEPOSIT_JAMAAH, amt, 0));
  } else if (pendingSettlement) {
    // Bayar pakai EDC & duitnya belum cair ke rekening: tahan dulu di
    // Piutang Settlement EDC (GROSS). Kas/Bank & Biaya Admin EDC baru
    // dicatat pas settlement lewat postEdcSettlement.
    lines.push(glLine(ACC.PIUTANG_SETTLEMENT_EDC, amt, 0));
  } else {
    lines.push(glLine(ACC.KAS_BANK, netAmt, 0, { accountId, accountName }));
    if (fee > 0) {
      lines.push(glLine(ACC.OPEX, fee, 0, { category: 'Biaya Admin EDC' }));
    }
  }
  lines.push(glLine(ACC.PIUTANG_JAMAAH, 0, amt));
  const params = {
    date, description: `Setoran - ${bookingCode || paymentId}`,
    source: 'income_payment', sourceDocId: paymentId, reference: bookingCode || '',
    lines,
    createdByUid, createdByName
  };
  if (batch) return setJournalEntryInBatch(batch, doc(collection(db, 'journal_entries')), params);
  return postJournalEntry(params);
};

// 2b. Settlement EDC — duit hasil gesek kartu akhirnya cair ke rekening.
//     grossTotal  = total nominal setoran EDC yang diselesaikan (sama dgn yg
//                   tertahan di Piutang Settlement EDC)
//     receivedAmount = nominal yang BENERAN masuk rekening (angka mutasi bank)
//     Selisihnya = potongan MDR, dicatat sebagai Biaya Admin EDC.
export const postEdcSettlement = async ({ settlementId, label, grossTotal, receivedAmount, accountId, accountName, date, createdByUid, createdByName }) => {
  const gross = Math.round(Number(grossTotal) || 0);
  const received = Math.round(Number(receivedAmount) || 0);
  if (gross <= 0) return null;
  const fee = Math.max(0, gross - received);
  const lines = [glLine(ACC.KAS_BANK, received, 0, { accountId, accountName })];
  if (fee > 0) lines.push(glLine(ACC.OPEX, fee, 0, { category: 'Biaya Admin EDC' }));
  lines.push(glLine(ACC.PIUTANG_SETTLEMENT_EDC, 0, gross));
  return postJournalEntry({
    date, description: `Settlement EDC - ${label || settlementId}`,
    source: 'edc_settlement', sourceDocId: settlementId, reference: label || '',
    lines, createdByUid, createdByName
  });
};

// 2c. Kelebihan bayar karena TAGIHAN booking turun (misal revisi paspor)
//     dipindah jadi Saldo Deposit pemesan. Uangnya sudah ada di Kas/Bank dari
//     setoran sebelumnya, jadi Kas/Bank TIDAK berubah: cuma Piutang Jamaah
//     (yang jadi saldo kredit akibat tagihan turun) ditutup ke Utang Deposit Jamaah.
export const postExcessToDeposit = async ({ paymentId, bookingCode, jamaahName, amount, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Kelebihan bayar ${bookingCode || paymentId} dipindah ke Saldo Deposit - ${jamaahName || '-'}`,
    source: 'excess_to_deposit', sourceDocId: paymentId, reference: bookingCode || '',
    lines: [
      glLine(ACC.PIUTANG_JAMAAH, amt, 0),
      glLine(ACC.UTANG_DEPOSIT_JAMAAH, 0, amt),
    ],
    createdByUid, createdByName
  });
};

// 2d. Pindah dana antar rekening Kas/Bank milik perusahaan sendiri. Total Kas &
//     Bank (1101) TIDAK berubah, cuma pindah dari satu rekening ke rekening lain,
//     jadi dua baris 1101 dengan accountId berbeda (debit rekening tujuan, kredit
//     rekening asal). Biaya admin transfer (kalau ada) dicatat terpisah sebagai
//     biaya operasional lewat postOperationalExpense.
export const postFundTransfer = async ({ transferId, fromAccountId, fromAccountName, toAccountId, toAccountName, amount, date, createdByUid, createdByName }) => {
  const amt = Math.round(Number(amount) || 0);
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Pindah dana ${fromAccountName || '-'} ke ${toAccountName || '-'}`,
    source: 'fund_transfer', sourceDocId: transferId, reference: `${fromAccountName || '-'} ke ${toAccountName || '-'}`,
    lines: [
      glLine(ACC.KAS_BANK, amt, 0, { accountId: toAccountId, accountName: toAccountName }),
      glLine(ACC.KAS_BANK, 0, amt, { accountId: fromAccountId, accountName: fromAccountName }),
    ],
    createdByUid, createdByName
  });
};

// 2e. Hutang piutang antar PT (WHINTER <-> WHINDO), dicatat dari tab Laporan
//     Keuangan > Hutang Piutang Antar PT.
//     paidBy 'whinter': WHINTER yang mengeluarkan uang (Kas/Bank berkurang sebesar
//       totalAmount). Porsi beban WHINTER (ownShare, kalau ada) jadi Beban Operasional,
//       sisanya (claimAmount) jadi Piutang Afiliasi (WHINDO berhutang ke WHINTER).
//     paidBy 'whindo': WHINDO yang mengeluarkan uang, Kas/Bank WHINTER tidak berubah.
//       Porsi beban WHINTER jadi Beban Operasional dan Hutang Afiliasi (WHINTER
//       berhutang ke WHINDO).
export const postIntercompanyTransaction = async ({ txnId, label, paidBy, totalAmount, ownShare, claimAmount, category, accountId, accountName, date, createdByUid, createdByName }) => {
  const total = Math.round(Number(totalAmount) || 0);
  const own = Math.round(Number(ownShare) || 0);
  const claim = Math.round(Number(claimAmount) || 0);
  if (total <= 0) return null;
  const lines = [];
  if (paidBy === 'whinter') {
    if (own > 0) lines.push(glLine(ACC.OPEX, own, 0, { category }));
    if (claim > 0) lines.push(glLine(ACC.PIUTANG_AFILIASI, claim, 0));
    lines.push(glLine(ACC.KAS_BANK, 0, total, { accountId, accountName }));
  } else {
    if (own > 0) lines.push(glLine(ACC.OPEX, own, 0, { category }));
    lines.push(glLine(ACC.HUTANG_AFILIASI, 0, own));
  }
  return postJournalEntry({
    date, description: `Antar PT (${paidBy === 'whinter' ? 'dibayar WHINTER' : 'dibayar WHINDO'}) - ${label || txnId}`,
    source: 'intercompany_txn', sourceDocId: txnId, reference: label || '',
    lines, createdByUid, createdByName
  });
};

// Pelunasan/cicilan hutang piutang antar PT.
//   direction 'receivable': WHINDO membayar ke WHINTER, kas masuk, Piutang Afiliasi berkurang.
//   direction 'payable': WHINTER membayar ke WHINDO, kas keluar, Hutang Afiliasi berkurang.
export const postIntercompanySettlement = async ({ settlementId, label, direction, amount, accountId, accountName, date, createdByUid, createdByName }) => {
  const amt = Math.round(Number(amount) || 0);
  if (amt <= 0) return null;
  const lines = direction === 'receivable'
    ? [glLine(ACC.KAS_BANK, amt, 0, { accountId, accountName }), glLine(ACC.PIUTANG_AFILIASI, 0, amt)]
    : [glLine(ACC.HUTANG_AFILIASI, amt, 0), glLine(ACC.KAS_BANK, 0, amt, { accountId, accountName })];
  return postJournalEntry({
    date, description: `${direction === 'receivable' ? 'Terima pelunasan dari WHINDO' : 'Bayar ke WHINDO'} - ${label || settlementId}`,
    source: 'intercompany_settlement', sourceDocId: settlementId, reference: label || '',
    lines, createdByUid, createdByName
  });
};

// 3. Titip Deposit customer (belum tentu dipakai buat booking mana) — kas
//    masuk, jadi utang perusahaan ke jamaah (bisa dipakai/ditarik lagi).
export const postDepositTopup = async ({ sourceDocId, jamaahName, amount, accountId, accountName, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Titip Deposit - ${jamaahName || '-'}`,
    source: 'deposit_topup', sourceDocId, reference: jamaahName || '',
    lines: [
      glLine(ACC.KAS_BANK, amt, 0, { accountId, accountName }),
      glLine(ACC.UTANG_DEPOSIT_JAMAAH, 0, amt),
    ],
    createdByUid, createdByName
  });
};

// 3b. Pengembalian/pencairan Saldo Deposit jamaah — KEBALIKAN dari
//     postDepositTopup di atas. Dipakai kalau customer punya saldo deposit
//     (misal dari refund booking batal yang tadinya dipilih "jadi saldo
//     deposit" dulu, bukan langsung transfer) dan BENERAN mau ditransfer
//     balik/dicairkan, bukan dipakai buat booking lain. Utang Deposit
//     Jamaah (liability) berkurang, Kas/Bank BENERAN keluar.
export const postDepositWithdrawal = async ({ sourceDocId, jamaahName, amount, accountId, accountName, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Pengembalian Saldo Deposit - ${jamaahName || '-'}`,
    source: 'deposit_withdrawal', sourceDocId, reference: jamaahName || '',
    lines: [
      glLine(ACC.UTANG_DEPOSIT_JAMAAH, amt, 0),
      glLine(ACC.KAS_BANK, 0, amt, { accountId, accountName }),
    ],
    createdByUid, createdByName
  });
};

// 4. Tagihan Vendor baru diterima (BELUM dibayar) — fitur baru. Ini yang
//    bikin Hutang Vendor beneran ke-catat SEBELUM uang keluar, bukan cuma
//    keliatan pas dibayar kayak sebelumnya.
export const postVendorBillCreated = async ({ billId, vendorName, amount, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Tagihan Vendor - ${vendorName || '-'}`,
    source: 'vendor_bill_created', sourceDocId: billId, reference: vendorName || '',
    lines: [
      glLine(ACC.BIAYA_DIBAYAR_DIMUKA, amt, 0),
      glLine(ACC.HUTANG_VENDOR, 0, amt),
    ],
    createdByUid, createdByName
  });
};

// 5. Bayar Vendor. Dua varian:
//    - Ada `billId` (bayar tagihan yang udah dicatat) → lunasin Hutang Vendor.
//    - Nggak ada `billId` (ad-hoc, kompatibel sama alur lama tanpa tagihan)
//      → langsung ke Biaya Dibayar Dimuka kayak sebelum fitur Tagihan Vendor ada.
export const postVendorPayment = async ({ paymentId, vendorName, amount, payMethod, accountId, accountName, billId, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  const viaDeposit = payMethod === 'Saldo Deposit Vendor';
  const creditLine = viaDeposit
    ? glLine(ACC.PIUTANG_DEPOSIT_VENDOR, 0, amt)
    : glLine(ACC.KAS_BANK, 0, amt, { accountId, accountName });
  const debitLine = billId
    ? glLine(ACC.HUTANG_VENDOR, amt, 0)
    : glLine(ACC.BIAYA_DIBAYAR_DIMUKA, amt, 0);
  return postJournalEntry({
    date, description: `Bayar Vendor - ${vendorName || '-'}`,
    source: 'vendor_payment', sourceDocId: paymentId, reference: vendorName || '',
    lines: [debitLine, creditLine],
    createdByUid, createdByName
  });
};

// 5a. Top Up Deposit Vendor — DP/uang muka yang DIBAYAR ke vendor tapi
//     belum jelas bakal dipakai buat keberangkatan mana (kebalikan dari
//     postDepositTopup yang itu titipan customer ke kita). Kas/Bank BENERAN
//     keluar, tapi bukan biaya/HPP dulu: jadi aset "Piutang Deposit Vendor"
//     (1301) sampai nanti dipakai bayar vendor lewat metode "Saldo Deposit
//     Vendor" (lihat postVendorPayment, sisi kredit 1301). Biaya admin
//     transfer-nya dijurnal TERPISAH lewat postOperationalExpense.
export const postVendorDepositTopup = async ({ sourceDocId, vendorName, amount, accountId, accountName, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Top Up Deposit Vendor - ${vendorName || '-'}`,
    source: 'vendor_deposit_topup', sourceDocId, reference: vendorName || '',
    lines: [
      glLine(ACC.PIUTANG_DEPOSIT_VENDOR, amt, 0),
      glLine(ACC.KAS_BANK, 0, amt, { accountId, accountName }),
    ],
    createdByUid, createdByName
  });
};

// 5a-2. Pengembalian Deposit Vendor ke rekening kantor (15 Des 2026) —
//     kebalikan Top Up: vendor mentransfer balik sisa deposit. Kas/Bank
//     bertambah sebesar yang BENERAN diterima; kalau vendor memotong (biaya
//     admin / selisih kurs), potongannya diakui sebagai beban di akun 5301
//     Biaya Penalty/Materialized (pola sama dengan selisih konversi deposit).
//     Saldo Piutang Deposit Vendor (1301) berkurang sebesar diterima + potongan.
export const postVendorDepositRefund = async ({ sourceDocId, vendorName, receivedAmount, deductionAmount = 0, accountId, accountName, date, createdByUid, createdByName }) => {
  const rec = Math.round(Number(receivedAmount) || 0);
  const ded = Math.max(0, Math.round(Number(deductionAmount) || 0));
  if (rec + ded <= 0) return null;
  const lines = [];
  if (rec > 0) lines.push(glLine(ACC.KAS_BANK, rec, 0, { accountId, accountName }));
  if (ded > 0) lines.push(glLine(ACC.BIAYA_PENALTY, ded, 0));
  lines.push(glLine(ACC.PIUTANG_DEPOSIT_VENDOR, 0, rec + ded));
  return postJournalEntry({
    date, description: `Pengembalian Deposit Vendor - ${vendorName || '-'}${ded > 0 ? ` (potongan Rp ${ded.toLocaleString('id-ID')})` : ''}`,
    source: 'vendor_deposit_refund', sourceDocId, reference: vendorName || '',
    lines, createdByUid, createdByName
  });
};

// 5b. Konversi DP Vendor yang batal (trip cancel, tapi nggak hangus) jadi
//     Saldo Deposit Vendor — misal tiket block seat yang udah dibayar penuh
//     tapi keberangkatannya batal, sebagian nilainya di-roll-over jadi kredit
//     buat booking vendor berikutnya (bukan uang cash yang keluar/masuk lagi,
//     Kas & Bank SENGAJA nggak disentuh — uangnya emang udah beneran keluar
//     pas dibayar dulu, dicatat lewat postVendorPayment di atas).
//
//     `originalAmount` = nominal pembayaran vendor ASLI yang lagi dikonversi
//     (masih nangkring di 1401 Biaya Dibayar Dimuka sejak dibayar dulu).
//     `rolloverAmount` = porsi yang beneran bisa dipakai lagi (jadi Piutang
//     Deposit Vendor, akun 1301). Selisihnya (originalAmount - rolloverAmount)
//     = bagian yang hangus/kena penalty pembatalan-reschedule — LANGSUNG
//     diakui sebagai beban SEKARANG (nggak nunggu paketnya "Akui
//     Pendapatan", soalnya duit/kreditnya emang udah nggak balik lagi ke
//     paket yang batal itu). Staf pilih mau selisih ini masuk HPP paket yang
//     batal (`selisihAccount: 'hpp'`) atau ke akun terpisah "Biaya
//     Penalty/Materialized" (`selisihAccount: 'penalty'`) biar nggak
//     nyampur sama HPP operasional biasa.
//
//     Setelah dikonversi, `originalAmount` ini DIKELUARKAN dari perhitungan
//     HPP live per-paket (lihat filter `convertedToDeposit` di
//     LaporanKeuanganModule.jsx ProfitLossTab) — biar nggak kehitung dobel
//     pas paket itu nanti/udah diklik Akui Pendapatan.
export const postVendorDepositConversion = async ({ paymentId, vendorName, packageName, originalAmount, rolloverAmount, selisihAccount, date, createdByUid, createdByName }) => {
  const original = Math.max(0, Number(originalAmount) || 0);
  const rollover = Math.min(original, Math.max(0, Number(rolloverAmount) || 0));
  const selisih = original - rollover;
  if (original <= 0) return null;
  const lines = [];
  if (rollover > 0) lines.push(glLine(ACC.PIUTANG_DEPOSIT_VENDOR, rollover, 0));
  if (selisih > 0) {
    const acc = selisihAccount === 'penalty' ? ACC.BIAYA_PENALTY : ACC.HPP;
    lines.push(glLine(acc, selisih, 0));
  }
  lines.push(glLine(ACC.BIAYA_DIBAYAR_DIMUKA, 0, original));
  return postJournalEntry({
    date, description: `Konversi DP Vendor Batal ke Saldo Deposit - ${vendorName || '-'}${packageName ? ` (${packageName})` : ''}`,
    source: 'vendor_deposit_conversion', sourceDocId: paymentId, reference: vendorName || '',
    lines, createdByUid, createdByName
  });
};

// 5b. Koreksi Invoice Vendor (kelebihan bayar jadi Saldo Deposit) — BEDA
//     kasus sama Konversi DP Vendor Batal di atas. Ini buat paket yang
//     MASIH JALAN (nggak batal), cuma invoice vendornya dikoreksi turun
//     (misal ada tiket CNB/infant yang bikin harga per-pax berubah dari
//     nominal awal). Contoh: dibayar 50 juta, invoice final 45 juta ->
//     `correctionAmount` = selisihnya (5 juta).
//
//     Bedanya sama Konversi DP Vendor Batal: di sini nominal yang TETEP
//     nempel ke paket (45 juta) TIDAK ikut dijurnal sama sekali di sini —
//     dia tetep di 1401 Biaya Dibayar Dimuka, ngalir normal lewat jalur
//     "Akui Pendapatan" yang udah ada (baru jadi HPP pas revenue-nya
//     diakui). Yang dijurnal di sini CUMA selisihnya doang: keluar dari
//     Biaya Dibayar Dimuka, masuk jadi Piutang Deposit Vendor (bisa dipakai
//     lagi buat booking berikutnya) — nggak ada porsi yang langsung diakui
//     jadi beban, karena bukan kasus hangus/pembatalan.
export const postVendorInvoiceCorrection = async ({ paymentId, vendorName, packageName, correctionAmount, date, createdByUid, createdByName }) => {
  const amt = Math.max(0, Number(correctionAmount) || 0);
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Koreksi Invoice Vendor (kelebihan bayar jadi Saldo Deposit) - ${vendorName || '-'}${packageName ? ` (${packageName})` : ''}`,
    source: 'vendor_invoice_correction', sourceDocId: paymentId, reference: vendorName || '',
    lines: [
      glLine(ACC.PIUTANG_DEPOSIT_VENDOR, amt, 0),
      glLine(ACC.BIAYA_DIBAYAR_DIMUKA, 0, amt),
    ],
    createdByUid, createdByName
  });
};

// 5c. Bayar Komisi Mitra/Agen (partner_commission_payments) — mirip pola
//     Bayar Vendor tanpa billId (postVendorPayment): porsi yang KETAUTAN ke
//     paket tertentu (`allocatedAmount`, dari partner_bookings yang punya
//     packageId) dicatat sebagai Biaya Dibayar Dimuka (1401) dulu, BUKAN
//     langsung Beban Operasional — biar nanti direklasifikasi jadi HPP paket
//     itu pas paketnya "Akui Pendapatan" (lihat perhitungan vendorTotal di
//     LaporanKeuanganModule.jsx yang ikut menjumlahkan alokasi komisi per
//     paket dari `allocations` pembayaran ini). Porsi yang TIDAK ketaut ke
//     paket manapun (`unallocatedAmount` — booking lama yang link-nya dibuat
//     sebelum fitur alokasi paket ada, atau booking tanpa packageId) tetap
//     langsung dicatat sebagai Beban Operasional seperti sebelumnya, biar
//     nggak ada komisi yang "hilang" dari Laba Rugi.
export const postPartnerCommissionPayment = async ({ paymentId, partnerName, allocatedAmount, unallocatedAmount, accountId, accountName, date, createdByUid, createdByName }) => {
  const allocated = Math.max(0, Number(allocatedAmount) || 0);
  const unallocated = Math.max(0, Number(unallocatedAmount) || 0);
  const total = allocated + unallocated;
  if (total <= 0) return null;
  const lines = [];
  if (allocated > 0) lines.push(glLine(ACC.BIAYA_DIBAYAR_DIMUKA, allocated, 0));
  if (unallocated > 0) lines.push(glLine(ACC.OPEX, unallocated, 0, { category: 'Komisi Mitra/Agen' }));
  lines.push(glLine(ACC.KAS_BANK, 0, total, { accountId, accountName }));
  return postJournalEntry({
    date, description: `Bayar Komisi Mitra - ${partnerName || '-'}`,
    source: 'partner_commission_payment', sourceDocId: paymentId, reference: partnerName || '',
    lines, createdByUid, createdByName
  });
};

// 6. Biaya Operasional — selalu tunai/bank, nggak ada opsi deposit.
export const postOperationalExpense = async ({ expenseId, category, amount, accountId, accountName, date, createdByUid, createdByName }) => {
  const amt = Number(amount) || 0;
  if (amt <= 0) return null;
  return postJournalEntry({
    date, description: `Biaya Operasional - ${category || '-'}`,
    source: 'operational_expense', sourceDocId: expenseId, reference: category || '',
    lines: [
      glLine(ACC.OPEX, amt, 0, { category }),
      glLine(ACC.KAS_BANK, 0, amt, { accountId, accountName }),
    ],
    createdByUid, createdByName
  });
};

// 7. Akui Pendapatan (toggle revenueRecognized suatu paket → true).
//    `incomeTotal` = total payments_income paket itu (PERSIS metrik yang
//    sama dipakai P&L existing), `vendorTotal` = total payments_vendor
//    paket itu. PPN dipecah pakai calculatePPN yang sama dgn breakdown P&L.
// ppnExempt (28 Des 2026): paket Umroh Reguler / Haji -> seluruh omset jadi
// Pendapatan, tanpa PPN Keluaran.
export const postRevenueRecognition = async ({ packageId, packageName, incomeTotal, vendorTotal, date, createdByUid, createdByName, ppnExempt = false }) => {
  const lines = [];
  const inc = Number(incomeTotal) || 0;
  if (inc > 0) {
    const { dpp, ppn } = calculatePPN(inc, ppnExempt);
    lines.push(glLine(ACC.PENDAPATAN_DITERIMA_DIMUKA, inc, 0));
    lines.push(glLine(ACC.PENDAPATAN, 0, dpp));
    if (ppn > 0) lines.push(glLine(ACC.PPN_KELUARAN, 0, ppn));
  }
  const vc = Number(vendorTotal) || 0;
  if (vc > 0) {
    lines.push(glLine(ACC.HPP, vc, 0));
    lines.push(glLine(ACC.BIAYA_DIBAYAR_DIMUKA, 0, vc));
  }
  if (lines.length === 0) return null;
  return postJournalEntry({
    date, description: `Akui Pendapatan - ${packageName || packageId}`,
    source: 'revenue_recognition', sourceDocId: packageId, reference: packageName || '',
    lines, createdByUid, createdByName
  });
};

// 8. Batalkan Pengakuan Pendapatan — kebalikan persis dari #7.
export const postRevenueUnrecognition = async ({ packageId, packageName, incomeTotal, vendorTotal, date, createdByUid, createdByName, ppnExempt = false }) => {
  const lines = [];
  const inc = Number(incomeTotal) || 0;
  if (inc > 0) {
    const { dpp, ppn } = calculatePPN(inc, ppnExempt);
    lines.push(glLine(ACC.PENDAPATAN, dpp, 0));
    if (ppn > 0) lines.push(glLine(ACC.PPN_KELUARAN, ppn, 0));
    lines.push(glLine(ACC.PENDAPATAN_DITERIMA_DIMUKA, 0, inc));
  }
  const vc = Number(vendorTotal) || 0;
  if (vc > 0) {
    lines.push(glLine(ACC.BIAYA_DIBAYAR_DIMUKA, vc, 0));
    lines.push(glLine(ACC.HPP, 0, vc));
  }
  if (lines.length === 0) return null;
  return postJournalEntry({
    date, description: `Batalkan Pengakuan Pendapatan - ${packageName || packageId}`,
    source: 'revenue_unrecognition', sourceDocId: packageId, reference: packageName || '',
    lines, createdByUid, createdByName, isReversal: true
  });
};

// 9. Batal/Refund booking (single ATAU grup — pemanggil tinggal jumlahin
//    totalnya kalau grup). `isRecognized` = status revenueRecognized paket
//    booking ini SAAT batal (dicek oleh pemanggil) — nentuin sisi jurnal
//    yang dipakai: kalau BELUM diakui, keluar dari Pendapatan Diterima
//    Dimuka (liability); kalau UDAH diakui, keluar dari Pendapatan
//    (langsung ngurangin pendapatan yang udah tercatat). Kalau
//    refundAmount < writeOffAmount + totalPaid (ada yang dihanguskan),
//    selisihnya OTOMATIS nempel jadi pendapatan perusahaan (DP hangus) —
//    itu emang benar secara akuntansi, bukan bug.
export const postBookingCancelRefund = async ({ bookingId, bookingCode, writeOffAmount, refundAmount, isRecognized, refundToDeposit, accountId, accountName, date, createdByUid, createdByName }) => {
  const revenueAcc = isRecognized ? ACC.PENDAPATAN : ACC.PENDAPATAN_DITERIMA_DIMUKA;
  const woAmt = Math.max(0, Number(writeOffAmount) || 0);
  const refAmt = Math.max(0, Number(refundAmount) || 0);
  const totalDebit = woAmt + refAmt;
  if (totalDebit <= 0) return null;

  const lines = [glLine(revenueAcc, totalDebit, 0)];
  if (woAmt > 0) lines.push(glLine(ACC.PIUTANG_JAMAAH, 0, woAmt));
  if (refAmt > 0) {
    if (refundToDeposit) lines.push(glLine(ACC.UTANG_DEPOSIT_JAMAAH, 0, refAmt));
    else lines.push(glLine(ACC.KAS_BANK, 0, refAmt, { accountId, accountName }));
  }

  return postJournalEntry({
    date, description: `Batal/Refund Booking ${bookingCode || bookingId}`,
    source: 'booking_cancel_refund', sourceDocId: `refund_${bookingId}`, reference: bookingCode || '',
    lines, createdByUid, createdByName
  });
};

// Hapus jurnal yang nempel ke suatu transaksi yang DIHAPUS di modul lain
// (misal staf hapus setoran/pembayaran vendor/biaya operasional yang salah
// input) — dicari lewat (source, sourceDocId) yang sama kayak dipakainya
// pas posting. Dipanggil BARENGAN dengan reversal account_mutations yang
// udah ada (removeAccountMutationBySource dkk di FinanceModule.jsx),
// bukan gantiin — dua-duanya jalan bareng biar Kas/Bank & Jurnal tetap
// sinkron begitu ada transaksi yang dihapus.
let _lastJournalDeleteAlertAt = 0;
export const deleteJournalEntriesBySource = async (source, sourceDocId) => {
  if (!sourceDocId) return true;
  try {
    const q = query(collection(db, 'journal_entries'), where('source', '==', source), where('sourceDocId', '==', sourceDocId));
    const snap = await getDocs(q);
    await Promise.all(snap.docs.map(d => deleteDoc(d.ref)));
    return true;
  } catch (err) {
    console.error(`Gagal menghapus jurnal terkait (${source}/${sourceDocId}):`, err);
    // Dulu error ini ditelan diam-diam, jadi data aslinya kehapus tapi jurnalnya
    // nyangkut (bikin selisih di Neraca/Rekonsiliasi). Sekarang dikasih tau ke
    // user. Di-throttle 5 detik biar nggak muncul alert bertubi-tubi pas hapus
    // banyak baris sekaligus.
    if (typeof window !== 'undefined' && Date.now() - _lastJournalDeleteAlertAt > 5000) {
      _lastJournalDeleteAlertAt = Date.now();
      alert(`PERHATIAN: data berhasil dihapus tapi jurnalnya GAGAL ikut terhapus (${source}). Jurnal akan nyangkut dan bikin selisih. Buka Laporan Keuangan > Rekonsiliasi Piutang Jamaah per Booking buat membersihkannya. Detail: ${err.message}`);
    }
    return false;
  }
};

// Jurnal `income_payment` yang dokumen payments_income pasangannya sudah nggak
// ada (misal pembayaran dihapus tapi jurnalnya gagal ikut terhapus). Pure
// function, read-only: cuma ngasih daftar, hapusnya lewat deleteJournalEntryById.
export const diagnoseOrphanIncomePaymentJournals = ({ paymentsIncome, journalEntries }) => {
  const payIds = new Set((paymentsIncome || []).map(p => p.id));
  const orphans = (journalEntries || [])
    .filter(j => j.source === 'income_payment' && j.sourceDocId && !payIds.has(j.sourceDocId))
    .map(j => {
      const piutang = (j.lines || []).filter(l => l.accountCode === ACC.PIUTANG_JAMAAH);
      const amount = piutang.reduce((a, l) => a + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
      return { id: j.id, date: j.date, description: j.description, reference: j.reference, sourceDocId: j.sourceDocId, amount };
    });
  return { orphans, total: orphans.reduce((a, o) => a + o.amount, 0) };
};

// Perbaikan 17 Sep 2026 (kasus GRP-570533 lanjutan) — Rules Firestore
// collection `journal_entries` cuma izinin CREATE & DELETE, BUKAN UPDATE
// (biar Buku Besar immutable/nggak bisa diam-diam diubah field-nya tanpa
// jejak hapus-buat-baru). BookingsModule.jsx tadinya coba `updateDoc(d.ref,
// {date:...})` langsung buat nyamain tanggal jurnal `booking_created` pas
// staf koreksi "Tanggal Transaksi" booking — itu SELALU gagal "Missing or
// insufficient permissions" di production (baru ketauan 17 Sep 2026 lewat
// laporan user, walau fiturnya sendiri ditambahin 16 Sep). Perbaikannya:
// HAPUS jurnal lama + POSTING ULANG persis isi lines/description/
// reference-nya tapi dengan tanggal baru — konsisten sama pola
// "immutable ledger, koreksi = delete+recreate" yang dipakai di semua
// tempat lain di file ini, bukan mutate langsung dokumen jurnal yang
// sudah ada.
export const resyncBookingCreatedJournalDate = async ({ bookingId, newDate, createdByUid, createdByName }) => {
  if (!bookingId || !newDate) return;
  const snap = await getDocs(query(
    collection(db, 'journal_entries'),
    where('source', '==', 'booking_created'),
    where('sourceDocId', '==', bookingId)
  ));
  for (const d of snap.docs) {
    const old = d.data();
    await deleteDoc(d.ref);
    await postJournalEntry({
      date: newDate,
      description: old.description,
      source: old.source,
      sourceDocId: old.sourceDocId,
      reference: old.reference,
      lines: old.lines,
      createdByUid: createdByUid || old.createdByUid,
      createdByName: createdByName || old.createdByName,
    });
  }
};

// Hapus SEMUA jurnal yang nempel ke 1 booking spesifik yang mau
// dihapus/DIHAPUS PERMANEN (bukan cuma dibatalkan) — WAJIB dipanggil di
// SETIAP titik `deleteDoc(doc(db, 'bookings', id))` di BookingsModule.jsx
// (hapus booking satuan MAUPUN hapus grup), soalnya kalau booking-nya
// hilang tapi jurnalnya nggak ikut kehapus, Piutang Jamaah di Neraca akan
// SELAMANYA lebih besar dari total live booking yang ada (nggak ada cara
// nutupnya lagi dari UI manapun karena booking-nya udah nggak ada buat
// dijadiin acuan). Nyakup SEMUA source yang pernah nyentuh booking ini
// sepanjang hidupnya: `booking_created` (piutang awal), `booking_edit_adjustment`
// (koreksi selisih pas diedit), `booking_reschedule_carryover` (reklas
// carry-over kalau booking ini adalah booking BARU hasil reschedule), dan
// `booking_cancel_refund` (kalau sempat dibatalkan sebelum dihapus permanen
// — sourceDocId-nya `refund_<id>`, BUKAN id booking langsung).
export const deleteAllJournalEntriesForBooking = async (bookingId) => {
  if (!bookingId) return;
  await Promise.all([
    deleteJournalEntriesBySource('booking_created', bookingId),
    deleteJournalEntriesBySource('booking_edit_adjustment', bookingId),
    deleteJournalEntriesBySource('booking_reschedule_carryover', bookingId),
    deleteJournalEntriesBySource('booking_cancel_refund', `refund_${bookingId}`),
  ]);
};

// ---------------------------------------------------------------------
// Query helper buat modul Laporan Keuangan — baca SEMUA journal_entries,
// dipakai bareng oleh Jurnal Umum, Buku Besar, Neraca, Arus Kas.
// (Koleksi ini biasanya nggak akan sebesar payments_income dkk gabungan,
// tapi tetap kita urutin biar konsisten & gampang di-cache di komponen.)
// ---------------------------------------------------------------------
export const fetchAllJournalEntries = async () => {
  const snap = await getDocs(query(collection(db, 'journal_entries'), orderBy('date', 'asc')));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

export const fetchChartOfAccounts = async () => {
  const snap = await getDocs(collection(db, 'chart_of_accounts'));
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  return list.length > 0 ? list.sort((a, b) => a.code.localeCompare(b.code)) : COA;
};

// Tempelin field `category` ke baris jurnal 5201 (Beban Operasional) yang
// dibuat SEBELUM fitur breakdown-per-kategori ini ada (jadi baris lama
// itu belum punya field category-nya) — dicari balik dari doc
// expenses_operational asli lewat sourceDocId. Idempotent & aman dipanggil
// berkali-kali: entry yang udah punya category dilewatin, cuma yang bolong
// yang ditambal. Dipanggil otomatis tiap kali modul Laporan Keuangan
// dibuka, jadi kategori baru maupun histori lama sama-sama kefilter di
// Buku Besar, bukan cuma transaksi yang baru dicatat setelah fitur ini rilis.
//
// PENTING: Firestore Rules sengaja nolak `update` di journal_entries (biar
// jurnal immutable/nggak bisa diotak-atik diam-diam) — jadi nambal di sini
// dilakuin lewat hapus dokumen lama + bikin baru (create+delete, dua-duanya
// DIIZINKAN rules), bukan updateDoc. Field lain (tanggal, deskripsi,
// nominal, createdBy asli, dst) disalin persis apa adanya, cuma baris OPEX
// yang ditambahin field category.
export const backfillOpexJournalCategories = async (operationalExpenses) => {
  const expenseById = {};
  (operationalExpenses || []).forEach(e => { expenseById[e.id] = e; });

  const snap = await getDocs(query(collection(db, 'journal_entries'), where('source', '==', 'operational_expense')));
  const patches = [];
  snap.docs.forEach(d => {
    const data = d.data();
    const lines = data.lines || [];
    const idx = lines.findIndex(l => l.accountCode === ACC.OPEX);
    if (idx === -1 || lines[idx].category) return;
    const expense = expenseById[data.sourceDocId];
    if (!expense || !expense.category) return;
    const newLines = lines.map((l, i) => (i === idx ? { ...l, category: expense.category } : l));
    patches.push(
      addDoc(collection(db, 'journal_entries'), { ...data, lines: newLines })
        .then(() => deleteDoc(d.ref))
    );
  });

  if (patches.length > 0) await Promise.all(patches);
  return patches.length;
};

// =====================================================================
// MIGRASI DATA AWAL — backfill jurnal dari SEMUA data lama yang udah ada
// sebelum fitur Jurnal ini rilis, biar Neraca/Buku Besar akurat sejak
// hari pertama (bukan mulai dari nol).
//
// SEKALI JALAN doang (dijaga flag `settings/journal_migration.done`) —
// kalau udah pernah sukses, manggil ini lagi bakal langsung ditolak
// (throw), biar nggak keposting dobel. Data yang dibutuhkan (financial
// accounts, bookings, dst) sengaja DITERIMA sebagai parameter (bukan
// query sendiri di sini) — modul Laporan Keuangan yang manggil ini SUDAH
// fetch semua collection itu buat kebutuhan laporan lain, jadi nggak
// perlu baca Firestore dua kali.
//
// CATATAN KETERBATASAN: "Titip Deposit" (deposit_ledger) sengaja BELUM
// di-backfill di versi ini — datanya nyebar di collection terpisah dgn
// beberapa jenis transaksi (topup/usage/refund_conversion) yang volumenya
// jauh lebih kecil & manual dibanding 6 sumber utama di bawah. Saldo akun
// 2101 (Utang Deposit Jamaah) di Neraca, akibatnya, bisa sedikit meleset
// dari saldo asli `jamaah.depositBalance` sampai ini di-backfill juga
// (bisa nyusul kalau perlu).
// =====================================================================
export const runInitialJournalMigration = async ({
  financialAccounts, bookings, paymentsIncome, paymentsVendor, operationalExpenses, packages,
  createdByUid, createdByName
}) => {
  const flagRef = doc(db, 'settings', 'journal_migration');
  const flagSnap = await getDoc(flagRef);
  if (flagSnap.exists() && flagSnap.data().done) {
    throw new Error(`Migrasi data awal sudah pernah dijalankan sebelumnya (tanggal ${flagSnap.data().migratedAt || '-'}). Nggak bisa dijalankan dua kali biar jurnal nggak dobel-catat.`);
  }

  await seedChartOfAccounts();

  const summary = { created: 0, skipped: 0, errors: [] };
  const safe = async (fn, label) => {
    try {
      const res = await fn();
      if (res) summary.created += 1; else summary.skipped += 1;
    } catch (err) {
      summary.errors.push(`${label}: ${err.message}`);
    }
  };

  // 1. Saldo awal tiap akun Kas/Bank
  for (const acc of (financialAccounts || [])) {
    const opening = Number(acc.openingBalance) || 0;
    if (opening === 0) { summary.skipped += 1; continue; }
    await safe(() => postJournalEntry({
      date: acc.createdAt || new Date().toISOString(),
      description: `Saldo Awal - ${acc.name}`,
      source: 'opening_balance', sourceDocId: acc.id, reference: acc.name,
      lines: [
        glLine(ACC.KAS_BANK, opening, 0, { accountId: acc.id, accountName: acc.name }),
        glLine(ACC.MODAL, 0, opening),
      ],
      createdByUid, createdByName
    }), `Saldo awal ${acc.name}`);
  }

  // 2. Semua booking (aktif, cancelled, rescheduled) — piutang + pendapatan
  //    diterima dimuka diakui penuh persis kayak alur baru.
  for (const b of (bookings || [])) {
    await safe(() => postBookingCreated({
      bookingId: b.id, bookingCode: b.bookingCode, totalAmount: b.totalAmount,
      date: b.createdAt, createdByUid, createdByName
    }), `Booking ${b.bookingCode || b.id}`);
  }

  // 3. Semua setoran jamaah
  for (const p of (paymentsIncome || [])) {
    await safe(() => postIncomePayment({
      paymentId: p.id, bookingCode: p.bookingCode, amount: p.amount, paymentMethod: p.paymentMethod,
      accountId: p.accountId, accountName: p.accountName, mdrAmount: p.mdrAmount || 0,
      pendingSettlement: p.settlementStatus === 'pending',
      date: p.createdAt, createdByUid, createdByName
    }), `Setoran ${p.bookingCode || p.id}`);
  }

  // 4. Semua pembayaran vendor — diperlakukan AD-HOC semua (billId null),
  //    soalnya fitur Tagihan Vendor baru mulai ada sejak migrasi ini rilis.
  for (const v of (paymentsVendor || [])) {
    await safe(() => postVendorPayment({
      paymentId: v.id, vendorName: v.vendorName, amount: v.amount, payMethod: v.payMethod,
      accountId: v.accountId, accountName: v.accountName, billId: null,
      date: v.createdAt, createdByUid, createdByName
    }), `Bayar Vendor ${v.vendorName || v.id}`);
  }

  // 5. Semua biaya operasional
  for (const e of (operationalExpenses || [])) {
    // Biaya MDR EDC otomatis sudah masuk di jurnal setoran (baris Biaya Admin
    // EDC), jangan diposting lagi sebagai biaya operasional (jadi dobel).
    if (e.source === 'income_payment_mdr') continue;
    await safe(() => postOperationalExpense({
      expenseId: e.id, category: e.category, amount: e.amount,
      accountId: e.accountId, accountName: e.accountName,
      date: e.expenseDate || e.createdAt, createdByUid, createdByName
    }), `Opex ${e.category || e.id}`);
  }

  // 6. Paket yang statusnya UDAH "Akui Pendapatan" — reklas ke Pendapatan +
  //    HPP, pakai metrik sama persis kayak yang ditampilin P&L existing
  //    (live-sum payments_income/payments_vendor by packageId, fallback
  //    packageName).
  for (const pkg of (packages || [])) {
    if (!pkg.revenueRecognized) continue;
    const incomeTotal = (paymentsIncome || [])
      .filter(p => (p.packageId ? p.packageId === pkg.id : p.packageName === pkg.name))
      .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    const vendorTotal = (paymentsVendor || [])
      .filter(v => (v.packageId ? v.packageId === pkg.id : v.packageName === pkg.name))
      .reduce((acc, v) => acc + (Number(v.amount) || 0), 0);
    await safe(() => postRevenueRecognition({
      packageId: pkg.id, packageName: pkg.name, incomeTotal, vendorTotal,
      date: pkg.recognizedAt || new Date().toISOString(), createdByUid, createdByName,
      ppnExempt: isPpnExemptType(pkg)
    }), `Akui Pendapatan ${pkg.name || pkg.id}`);
  }

  // 7. Booking yang statusnya cancelled — write-off piutang sisa + jurnal refund.
  for (const b of (bookings || [])) {
    if (b.status !== 'cancelled') continue;
    const pkg = (packages || []).find(p => p.id === b.packageId);
    const writeOffAmount = Math.max(0, (Number(b.totalAmount) || 0) - (Number(b.totalPaid) || 0));
    await safe(() => postBookingCancelRefund({
      bookingId: b.id, bookingCode: b.bookingCode,
      writeOffAmount, refundAmount: Number(b.refundAmount) || 0,
      isRecognized: !!(pkg && pkg.revenueRecognized),
      refundToDeposit: b.refundMethod === 'Deposit / Saldo Akun',
      accountId: b.refundAccountId, accountName: b.refundAccountName,
      date: b.cancelledAt || b.createdAt, createdByUid, createdByName
    }), `Batal ${b.bookingCode || b.id}`);
  }

  await setDoc(flagRef, {
    done: true,
    migratedAt: new Date().toISOString(),
    migratedByUid: createdByUid || '',
    migratedByName: createdByName || '',
    summary: { created: summary.created, skipped: summary.skipped, errorCount: summary.errors.length }
  });

  return summary;
};

// =====================================================================
// KOREKSI DAMPAK RESCHEDULE DI MIGRASI DATA AWAL — lihat catatan
// MEDIUM-HIGH di Audit Sistem 9 Sep 2026 (§2). Alur reschedule yang
// LIVE (BookingsModule.jsx handleRescheduleSubmit/handleGroupRescheduleSubmit)
// udah bener dari awal: begitu booking di-reschedule, booking lama
// "ditutup buku" (write-off sisa piutang) dan setoran Carry-Over-nya
// direklas (BUKAN dianggap kas baru). Masalahnya cuma di
// `runInitialJournalMigration` — itu jurnal SEMUA booking (termasuk yang
// statusnya udah 'rescheduled' sebelum migrasi jalan) secara penuh tanpa
// nutup buku booking lamanya, DAN nganggep dokumen payments_income
// `paymentMethod: 'Carry-Over Reschedule'` sebagai setoran kas beneran
// (padahal itu cuma catatan pemindahan, bukan uang masuk) — jadi
// Piutang Jamaah & Kas/Bank di Neraca bisa kelebihan catat untuk
// booking-booking yang di-reschedule SEBELUM migrasi ini pernah jalan.
//
// Dua fungsi di bawah ini READ-ONLY DULU (diagnose) baru APPLY (correction)
// — dipisah sengaja, biar staf bisa liat dulu angka & daftar booking yang
// kena dampak sebelum ada jurnal apapun yang diposting, bukan main
// langsung apply dari balik layar.
// =====================================================================

// Diagnosa (READ-ONLY, nggak nulis apapun ke Firestore) — nerima data yang
// UDAH di-fetch pemanggil (LaporanKeuanganModule udah punya semuanya di
// state), biar nggak query Firestore dua kali. Balikin daftar booking lama
// yang KEMUNGKINAN masih kena dampak (belum pernah ditutup buku via jurnal
// `booking_cancel_refund` bersourceDocId `refund_<id>`-nya), lengkap sama
// nominal potensi koreksinya, plus total keseluruhan.
export const diagnoseRescheduleMigrationImpact = ({ bookings, paymentsIncome, journalEntries }) => {
  const bookingById = {};
  (bookings || []).forEach(b => { bookingById[b.id] = b; });

  // sourceDocId booking_cancel_refund SELALU `refund_<bookingId>` (lihat
  // postBookingCancelRefund), jadi cukup dicek ada/enggaknya per id, nggak
  // perlu ngecek isi baris jurnalnya.
  const writeOffSourceDocIds = new Set(
    (journalEntries || [])
      .filter(e => e.source === 'booking_cancel_refund')
      .map(e => e.sourceDocId)
  );
  // sourceDocId booking_reschedule_carryover SELALU id booking BARU (lihat
  // handleRescheduleSubmit/handleGroupRescheduleSubmit).
  const carryoverReclassDoneForNewBookingId = new Set(
    (journalEntries || [])
      .filter(e => e.source === 'booking_reschedule_carryover')
      .map(e => e.sourceDocId)
  );

  const affected = [];
  let totalWriteOff = 0;
  let totalGhostCash = 0;

  (bookings || []).forEach(oldBooking => {
    if (oldBooking.status !== 'rescheduled') return;
    if (writeOffSourceDocIds.has(`refund_${oldBooking.id}`)) return; // udah pernah ditutup buku (via live code ATAU koreksi sebelumnya) — skip

    const newBooking = oldBooking.rescheduledToBookingId ? bookingById[oldBooking.rescheduledToBookingId] : null;
    const carryoverPayment = newBooking
      ? (paymentsIncome || []).find(p => p.bookingId === newBooking.id && p.paymentMethod === 'Carry-Over Reschedule')
      : null;
    const carryoverAlreadyReclassed = newBooking ? carryoverReclassDoneForNewBookingId.has(newBooking.id) : false;

    const writeOffAmount = Math.max(0, (Number(oldBooking.totalAmount) || 0) - (Number(oldBooking.totalPaid) || 0));
    const ghostCashAmount = (!carryoverAlreadyReclassed && carryoverPayment) ? (Number(carryoverPayment.amount) || 0) : 0;

    if (writeOffAmount <= 0 && ghostCashAmount <= 0) return; // nggak ada dampak nominal apapun, aman dilewati

    affected.push({
      oldBookingId: oldBooking.id,
      oldBookingCode: oldBooking.bookingCode,
      oldJamaahName: oldBooking.jamaahName,
      newBookingId: newBooking?.id || null,
      newBookingCode: newBooking?.bookingCode || oldBooking.rescheduledToBookingCode || '-',
      writeOffAmount,
      ghostCashAmount,
      carryoverPaymentId: carryoverPayment?.id || null,
    });
    totalWriteOff += writeOffAmount;
    totalGhostCash += ghostCashAmount;
  });

  return { affected, totalWriteOff, totalGhostCash, count: affected.length };
};

// Terapkan koreksi (SEKALI per booking, aman dipanggil ulang — tiap item
// di-cek lagi idempotency-nya sebelum nulis apapun). Nerima `affected`
// persis dari hasil diagnoseRescheduleMigrationImpact di atas, `packages`
// buat nentuin isRecognized booking lama (best-effort — pakai status
// SEKARANG, bukan status persis di detik reschedule terjadi dulu, karena
// histori itu nggak kesimpen), dan `financialAccounts`/`bookings` cuma
// buat lookup nama & sinkron.
export const applyRescheduleMigrationCorrection = async ({ affected, bookings, packages, createdByUid, createdByName }) => {
  const bookingById = {};
  (bookings || []).forEach(b => { bookingById[b.id] = b; });

  const summary = { corrected: 0, skipped: 0, errors: [] };

  for (const item of (affected || [])) {
    try {
      // Re-cek idempotency langsung ke Firestore (bukan cuma dari snapshot
      // diagnosa) — jaga-jaga kalau ada 2 tab/staf yang nge-klik "Terapkan
      // Koreksi" hampir bersamaan, atau data udah berubah sejak diagnosa
      // ditampilin.
      const existingWriteOff = await getDocs(query(
        collection(db, 'journal_entries'),
        where('source', '==', 'booking_cancel_refund'),
        where('sourceDocId', '==', `refund_${item.oldBookingId}`)
      ));
      const alreadyDone = existingWriteOff.docs.length > 0;
      if (alreadyDone) { summary.skipped += 1; continue; }

      const oldBooking = bookingById[item.oldBookingId];
      const oldPkg = (packages || []).find(p => p.id === oldBooking?.packageId);

      // 1. Reklas Carry-Over — samain PERSIS logic yang dipakai alur
      //    reschedule LIVE: lepas dulu jurnal `income_payment` yang salah
      //    (migrasi lama nganggep carry-over sebagai kas beneran masuk),
      //    baru pasang jurnal reklas yang benar (Pendapatan Diterima Dimuka
      //    booking lama -> pengurang Piutang Jamaah booking baru, BUKAN kas).
      if (item.ghostCashAmount > 0 && item.carryoverPaymentId) {
        await deleteJournalEntriesBySource('income_payment', item.carryoverPaymentId);
        await postJournalEntry({
          date: new Date().toISOString(),
          description: `Koreksi Migrasi — Carry-Over Reschedule ${item.oldBookingCode} -> ${item.newBookingCode}`,
          source: 'booking_reschedule_carryover', sourceDocId: item.newBookingId, reference: item.newBookingCode,
          lines: [
            glLine(ACC.PENDAPATAN_DITERIMA_DIMUKA, item.ghostCashAmount, 0),
            glLine(ACC.PIUTANG_JAMAAH, 0, item.ghostCashAmount),
          ],
          createdByUid, createdByName
        });
      }

      // 2. Tutup buku booking lama — write-off sisa piutang yang nggak
      //    akan pernah ketagih (persis pola postBookingCancelRefund yang
      //    sama dipakai alur reschedule/batal LIVE).
      if (item.writeOffAmount > 0) {
        await postBookingCancelRefund({
          bookingId: item.oldBookingId, bookingCode: item.oldBookingCode,
          writeOffAmount: item.writeOffAmount, refundAmount: 0,
          isRecognized: !!(oldPkg && oldPkg.revenueRecognized),
          date: new Date().toISOString(), createdByUid, createdByName
        });
      }

      summary.corrected += 1;
    } catch (err) {
      summary.errors.push(`${item.oldBookingCode || item.oldBookingId}: ${err.message}`);
    }
  }

  return summary;
};

// ---------------------------------------------------------------------
// Diagnosa & koreksi booking yang KESIMPEN tapi jurnalnya GAGAL keposting
// (postBookingCreated dipanggil pakai `.catch(console.error)` di
// BookingsModule.jsx — booking-nya sendiri tetap sukses tersimpan walau
// jurnalnya gagal, misal network/permission error pas prosesnya). Pola
// diagnose-dulu-baru-apply ini SAMA PERSIS kayak
// diagnoseRescheduleMigrationImpact/applyRescheduleMigrationCorrection di
// atas — read-only dulu, biar staf bisa liat daftarnya sebelum ada jurnal
// baru yang diposting.
// ---------------------------------------------------------------------
export const diagnoseMissingBookingJournals = ({ bookings, journalEntries }) => {
  // Booking dianggap "udah kejurnal" kalau ada journal_entries dengan
  // source 'booking_created' & sourceDocId = id booking itu — persis
  // pola postBookingCreated di atas.
  const journaledBookingIds = new Set(
    (journalEntries || []).filter(e => e.source === 'booking_created').map(e => e.sourceDocId)
  );

  // Cuma booking status 'active' yang di-cek (booking yang udah
  // dibatalkan/di-reschedule dilewatin dulu — akuntansinya lebih rumit
  // karena ada 2 kemungkinan bolong sekaligus (booking_created DAN
  // booking_cancel_refund/booking_reschedule_carryover-nya), jadi lebih
  // aman dicek manual daripada di-auto-koreksi di sini).
  const affected = (bookings || [])
    .filter(b => (b.status || 'active') === 'active')
    .filter(b => Number(b.totalAmount || 0) > 0)
    .filter(b => !journaledBookingIds.has(b.id))
    .map(b => ({
      bookingId: b.id,
      bookingCode: b.bookingCode,
      jamaahName: b.jamaahName,
      totalAmount: Number(b.totalAmount || 0),
      createdAt: b.createdAt,
    }));

  const totalAmount = affected.reduce((acc, b) => acc + b.totalAmount, 0);
  return { affected, totalAmount, count: affected.length };
};

export const applyMissingBookingJournalsCorrection = async ({ affected, createdByUid, createdByName }) => {
  const summary = { corrected: 0, skipped: 0, errors: [] };
  for (const item of (affected || [])) {
    try {
      // Cek ulang tepat sebelum posting (bukan cuma pas diagnosa) — jaga-
      // jaga kalau ada 2 orang buka modal ini bersamaan, atau ada jurnal
      // yang masuk di antara diagnosa & klik Terapkan Koreksi.
      const existing = await getDocs(query(
        collection(db, 'journal_entries'),
        where('source', '==', 'booking_created'),
        where('sourceDocId', '==', item.bookingId)
      ));
      if (existing.docs.length > 0) { summary.skipped += 1; continue; }

      const posted = await postBookingCreated({
        bookingId: item.bookingId, bookingCode: item.bookingCode, totalAmount: item.totalAmount,
        date: item.createdAt || new Date().toISOString(), createdByUid, createdByName
      });
      if (posted) summary.corrected += 1; else summary.skipped += 1;
    } catch (err) {
      summary.errors.push(`${item.bookingCode || item.bookingId}: ${err.message}`);
    }
  }
  return summary;
};

// ---------------------------------------------------------------------
// Diagnosa & koreksi SETORAN JAMAAH (payments_income) yang KESIMPEN tapi
// jurnalnya GAGAL keposting — pola SAMA PERSIS kayak
// diagnoseMissingBookingJournals di atas (postIncomePayment juga dipanggil
// pakai `.catch(console.error)`, jadi setoran-nya sendiri tetap tersimpan
// walau jurnalnya gagal). Ini KETEMU nyusul laporan user: booking yang
// KELIHATAN "dobel" di Rekonsiliasi Piutang per Booking ternyata, begitu
// rincian jurnalnya dibuka, cuma ada SATU entry `booking_created` doang —
// nggak ada `income_payment`-nya sama sekali padahal booking itu udah ada
// setorannya (totalPaid > 0). Diff-nya PERSIS sebesar totalPaid booking
// itu — artinya bukan dobel-posting, tapi SETORANNYA yang nggak pernah
// kejurnal, jadi Piutang Jamaah di jurnal nggak pernah "keturunin" pas ada
// pembayaran, walau uangnya udah beneran masuk & totalPaid udah kesimpen.
// ---------------------------------------------------------------------
export const diagnoseMissingIncomePaymentJournals = ({ paymentsIncome, journalEntries }) => {
  const journaledPaymentIds = new Set(
    (journalEntries || []).filter(e => e.source === 'income_payment').map(e => e.sourceDocId)
  );
  const affected = (paymentsIncome || [])
    .filter(p => Number(p.amount || 0) > 0)
    // Dokumen setoran dgn paymentMethod 'Carry-Over Reschedule' SENGAJA nggak
    // pernah dikasih jurnal income_payment sendiri (mekanisme reschedule lama,
    // sebelum 29 Sep 2026) — efek keuangannya udah kecatet lewat jurnal reklas
    // terpisah (source 'booking_reschedule_carryover': Dr Pendapatan Diterima
    // Dimuka booking lama, Cr Piutang Jamaah booking baru). Kalau nggak
    // dikecualiin di sini, dokumen ini keliatan "belum kejurnal" terus padahal
    // itu memang desainnya, dan kalau staf iseng klik "Posting Jurnal" bakal
    // DOBEL-nyatet uang yang sebenarnya nggak pernah masuk sebagai kas baru.
    .filter(p => p.paymentMethod !== 'Carry-Over Reschedule')
    .filter(p => !p.isDepositConversion)
    .filter(p => !journaledPaymentIds.has(p.id))
    .map(p => ({
      paymentId: p.id, bookingCode: p.bookingCode, jamaahName: p.jamaahName,
      amount: Number(p.amount || 0), paymentMethod: p.paymentMethod,
      accountId: p.accountId, accountName: p.accountName, createdAt: p.createdAt,
      // Potongan MDR EDC (kalau ada) ikut dibawa biar jurnal yang diposting
      // ulang tetap NET di Kas/Bank + ada baris Biaya Admin EDC-nya.
      mdrAmount: Number(p.mdrAmount || 0),
      pendingSettlement: p.settlementStatus === 'pending',
    }));
  const totalAmount = affected.reduce((acc, p) => acc + p.amount, 0);
  return { affected, totalAmount, count: affected.length };
};

export const applyMissingIncomePaymentJournalsCorrection = async ({ affected, createdByUid, createdByName }) => {
  const summary = { corrected: 0, skipped: 0, errors: [] };
  for (const item of (affected || [])) {
    try {
      const existing = await getDocs(query(
        collection(db, 'journal_entries'),
        where('source', '==', 'income_payment'),
        where('sourceDocId', '==', item.paymentId)
      ));
      if (existing.docs.length > 0) { summary.skipped += 1; continue; }

      const posted = await postIncomePayment({
        paymentId: item.paymentId, bookingCode: item.bookingCode, amount: item.amount,
        paymentMethod: item.paymentMethod, accountId: item.accountId, accountName: item.accountName,
        mdrAmount: item.mdrAmount || 0,
        pendingSettlement: !!item.pendingSettlement,
        date: item.createdAt || new Date().toISOString(), createdByUid, createdByName
      });
      if (posted) summary.corrected += 1; else summary.skipped += 1;
    } catch (err) {
      summary.errors.push(`${item.bookingCode || item.paymentId}: ${err.message}`);
    }
  }
  return summary;
};

// ---------------------------------------------------------------------
// Diagnosa & koreksi Pembayaran Komisi Mitra/Agen (AgentsModule.jsx) yang
// KESIMPEN tapi jurnalnya BELUM PERNAH keposting sama sekali — beda kasus
// sama yang di atas (yang itu jurnalnya SEMPAT gagal karena error), ini
// jurnalnya emang belum pernah dikirim ke journal.js sejak fitur Mitra &
// Agen ini dibikin (cuma nulis expenses_operational + mutasi akun langsung),
// sampai ditambal 11 Sep 2026 — lihat catatan lengkap di handlePaySubmit.
// Nyakup SEMUA histori pembayaran komisi lama yang punya `operationalExpenseId`
// (berarti emang udah lolos proses simpan, bukan yang gagal duluan).
// ---------------------------------------------------------------------
export const diagnoseMissingCommissionJournals = ({ commissionPayments, journalEntries }) => {
  const journaledExpenseIds = new Set(
    (journalEntries || []).filter(e => e.source === 'operational_expense').map(e => e.sourceDocId)
  );
  const affected = (commissionPayments || [])
    .filter(p => p.operationalExpenseId && Number(p.amount || 0) > 0)
    .filter(p => !journaledExpenseIds.has(p.operationalExpenseId))
    .map(p => ({
      paymentId: p.id, expenseId: p.operationalExpenseId, partnerName: p.partnerName,
      amount: Number(p.amount || 0), accountId: p.accountId, accountName: p.accountName,
      createdAt: p.createdAt,
    }));
  const totalAmount = affected.reduce((acc, p) => acc + p.amount, 0);
  return { affected, totalAmount, count: affected.length };
};

export const applyMissingCommissionJournalsCorrection = async ({ affected, createdByUid, createdByName }) => {
  const summary = { corrected: 0, skipped: 0, errors: [] };
  for (const item of (affected || [])) {
    try {
      const existing = await getDocs(query(
        collection(db, 'journal_entries'),
        where('source', '==', 'operational_expense'),
        where('sourceDocId', '==', item.expenseId)
      ));
      if (existing.docs.length > 0) { summary.skipped += 1; continue; }

      const posted = await postOperationalExpense({
        expenseId: item.expenseId, category: 'Komisi Mitra/Agen', amount: item.amount,
        accountId: item.accountId, accountName: item.accountName,
        date: item.createdAt || new Date().toISOString(), createdByUid, createdByName
      });
      if (posted) summary.corrected += 1; else summary.skipped += 1;
    } catch (err) {
      summary.errors.push(`${item.partnerName || item.paymentId}: ${err.message}`);
    }
  }
  return summary;
};

// ---------------------------------------------------------------------
// Rekonsiliasi Piutang Jamaah PER BOOKING — dipakai buat nyari tau
// PERSIS booking mana yang bikin "1201 - Piutang Jamaah" di Neraca beda
// sama "Total Piutang Jamaah" di tab Piutang & Hutang (yang itu live-sum
// dari bookingsList, independen dari jurnal). Dibikin nyusul laporan user
// kalau selisihnya malah MELEBAR & KEBALIK arah setelah nge-klik "Cek
// Booking Belum Terjurnal" — indikasi kuat ada jurnal `booking_created`
// yang keposting DOBEL, bukan genuinely ada yang belum kejurnal.
//
// Caranya: kelompokkan SEMUA baris jurnal yang nyentuh akun 1201 by
// `reference`-nya — SELALU bookingCode di setiap fungsi yang nyentuh akun
// ini (postBookingCreated, postIncomePayment, postBookingCancelRefund,
// reklas carry-over reschedule — cek semua di atas), jadi ini valid buat
// SEMUA jenis transaksi yang pernah gerakin Piutang Jamaah booking itu,
// bukan cuma booking_created doang. Bandingin net-nya (Debit - Kredit)
// sama liveOutstanding (totalAmount - totalPaid, PERSIS rumus ArApTab) —
// yang beda berarti ada bolong (diff negatif) atau dobel-catat (diff
// positif) buat booking itu spesifik.
export const diagnoseArReconciliation = ({ bookings, journalEntries }) => {
  const journalNetByRef = {};
  const journalEntriesByRef = {};
  (journalEntries || []).forEach(e => {
    const ref = e.reference || '';
    if (!ref) return;
    (e.lines || []).forEach(l => {
      if (l.accountCode !== ACC.PIUTANG_JAMAAH) return;
      journalNetByRef[ref] = (journalNetByRef[ref] || 0) + (Number(l.debit) || 0) - (Number(l.credit) || 0);
      if (!journalEntriesByRef[ref]) journalEntriesByRef[ref] = [];
      journalEntriesByRef[ref].push({
        id: e.id, source: e.source, sourceDocId: e.sourceDocId, date: e.date,
        description: e.description, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0,
        isManual: !!e.isManual, isReversal: !!e.isReversal,
      });
    });
  });
  Object.values(journalEntriesByRef).forEach(list => list.sort((a, b) => (a.date || '').localeCompare(b.date || '')));

  // Deteksi eksplisit dobel-posting `booking_created` (2+ entry dengan
  // source+sourceDocId PERSIS sama) — ini indikator paling gamblang ada
  // jurnal yang keposting berkali-kali buat booking yang sama (misal gara-
  // gara "Cek Booking Belum Terjurnal" salah nandain booking yang
  // sebenarnya udah kejurnal duluan sebagai "belum").
  const bookingCreatedCountBySourceDocId = {};
  (journalEntries || []).forEach(e => {
    if (e.source !== 'booking_created') return;
    bookingCreatedCountBySourceDocId[e.sourceDocId] = (bookingCreatedCountBySourceDocId[e.sourceDocId] || 0) + 1;
  });
  const duplicateBookingCreated = Object.entries(bookingCreatedCountBySourceDocId)
    .filter(([, count]) => count > 1)
    .map(([bookingId, count]) => {
      const b = (bookings || []).find(bk => bk.id === bookingId);
      return { bookingId, bookingCode: b?.bookingCode || bookingId, jamaahName: b?.jamaahName || '-', count };
    });

  const mismatches = (bookings || [])
    .filter(b => (b.status || 'active') === 'active')
    .map(b => {
      const liveOutstanding = Math.max(0, Number(b.totalAmount || 0) - Number(b.totalPaid || 0));
      const journalNet = journalNetByRef[b.bookingCode] || 0;
      const diff = Math.round(journalNet - liveOutstanding);
      const isDuplicate = (bookingCreatedCountBySourceDocId[b.id] || 0) > 1;
      return {
        bookingId: b.id, bookingCode: b.bookingCode, jamaahName: b.jamaahName,
        totalAmount: Number(b.totalAmount || 0), totalPaid: Number(b.totalPaid || 0),
        liveOutstanding, journalNet, diff, isDuplicate,
        entries: journalEntriesByRef[b.bookingCode] || [],
      };
    })
    .filter(item => Math.abs(item.diff) > 1)
    .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

  const totalDiff = mismatches.reduce((acc, m) => acc + m.diff, 0);

  // Deteksi jurnal YATIM PIATU — entry dari source yang nempel ke suatu
  // booking (`booking_created`, `booking_edit_adjustment`,
  // `booking_reschedule_carryover`, `booking_cancel_refund`) tapi
  // booking-nya sendiri udah NGGAK ADA lagi di collection `bookings` (kena
  // hapus permanen lewat "Hapus Booking"/"Hapus Grup", SEBELUM
  // deleteAllJournalEntriesForBooking ada — lihat catatan di fungsi itu).
  // Ini nggak akan pernah kedeteksi sebagai "mismatch" di atas (loop-nya
  // dari `bookings`, jadi booking yang udah nggak ada otomatis nggak
  // pernah dicek) — makanya nempel di Neraca SELAMANYA, nggak pernah
  // nutup sendiri, walau live-sum (ArApTab) udah bener dari awal karena
  // dia emang cuma liat `bookings` yang MASIH ADA.
  const BOOKING_LINKED_SOURCES = ['booking_created', 'booking_edit_adjustment', 'booking_reschedule_carryover', 'booking_cancel_refund'];
  const existingBookingCodes = new Set((bookings || []).map(b => b.bookingCode).filter(Boolean));
  const orphanEntries = (journalEntries || [])
    .filter(e => BOOKING_LINKED_SOURCES.includes(e.source))
    .filter(e => e.reference && !existingBookingCodes.has(e.reference))
    .map(e => {
      const net1201 = (e.lines || [])
        .filter(l => l.accountCode === ACC.PIUTANG_JAMAAH)
        .reduce((acc, l) => acc + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
      return { id: e.id, source: e.source, sourceDocId: e.sourceDocId, reference: e.reference, date: e.date, description: e.description, net1201 };
    })
    .sort((a, b) => Math.abs(b.net1201) - Math.abs(a.net1201));
  const orphanTotal1201 = orphanEntries.reduce((acc, o) => acc + o.net1201, 0);

  return { mismatches, totalDiff, duplicateBookingCreated, orphanEntries, orphanTotal1201, count: mismatches.length };
};

// Koreksi KHUSUS buat jurnal yatim piatu yang kedetek di atas (booking
// sumbernya udah dihapus permanen) — hapus entry-entry itu langsung by id.
// Aman diulang (kalau id-nya udah nggak ada, getDoc-nya bakal gagal-diam
// lewat try/catch per item, nggak nge-gagalin yang lain).
export const removeOrphanBookingJournalEntries = async ({ orphanEntries }) => {
  const summary = { deleted: 0, errors: [] };
  for (const item of (orphanEntries || [])) {
    try {
      await deleteDoc(doc(db, 'journal_entries', item.id));
      summary.deleted += 1;
    } catch (err) {
      summary.errors.push(`${item.reference || item.sourceDocId}: ${err.message}`);
    }
  }
  return summary;
};

// Hapus 1 entry jurnal SPESIFIK by id — dipakai dari modal Rekonsiliasi
// Piutang per Booking, buat kasus dobel-posting yang bukan `booking_created`
// (misal `booking_edit_adjustment` keposting dua kali gara-gara staf
// nge-submit ulang form Edit Grup sebelum data ke-refresh). BEDA sama
// `removeDuplicateBookingCreatedEntries` yang otomatis nentuin mana yang
// dihapus (karena `booking_created` SELALU cuma boleh ada 1 per booking) —
// `booking_edit_adjustment` sebaliknya SAH kalau ada lebih dari 1 (tiap
// booking diedit ulang bikin entry baru), jadi mana yang "dobel" vs
// "legitimate edit ke-2/3" itu harus dicek manual satu-satu dulu (lihat
// rincian jurnal per booking di modal), makanya hapusnya per-id, bukan
// otomatis kayak booking_created.
export const deleteJournalEntryById = async (entryId) => {
  if (!entryId) return;
  await deleteDoc(doc(db, 'journal_entries', entryId));
};

// Koreksi KHUSUS buat kasus dobel-posting `booking_created` yang kedetek
// di atas — per booking yang kena, pertahankan entry yang PALING DULU
// dibuat (`createdAt` jurnal paling kecil = yang asli), hapus sisanya
// (yang keposting belakangan = hasil dobel/salah diagnosa). Query ulang
// LANGSUNG ke Firestore (bukan dari snapshot diagnosa) biar dapet urutan
// createdAt yang akurat & aman diulang (kalau udah cuma tersisa 1, di-skip).
export const removeDuplicateBookingCreatedEntries = async ({ duplicateBookingCreated }) => {
  const summary = { deleted: 0, keptBookings: 0, errors: [] };
  for (const item of (duplicateBookingCreated || [])) {
    try {
      const snap = await getDocs(query(
        collection(db, 'journal_entries'),
        where('source', '==', 'booking_created'),
        where('sourceDocId', '==', item.bookingId)
      ));
      if (snap.docs.length <= 1) continue; // udah kekoreksi duluan / nggak jadi dobel
      const sorted = snap.docs.slice().sort((a, b) => (a.data().createdAt || '').localeCompare(b.data().createdAt || ''));
      const [, ...extras] = sorted; // buang yang pertama (dipertahankan), sisanya dihapus
      for (const d of extras) {
        await deleteDoc(d.ref);
        summary.deleted += 1;
      }
      summary.keptBookings += 1;
    } catch (err) {
      summary.errors.push(`${item.bookingCode || item.bookingId}: ${err.message}`);
    }
  }
  return summary;
};
