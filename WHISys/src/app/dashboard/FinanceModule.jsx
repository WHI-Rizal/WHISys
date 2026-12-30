'use client';

import React, { useState, useEffect, useRef } from 'react';
import { BPIH_VENDOR_CATEGORY, withBpihCategory, bpihCategoryAllowed } from '../../lib/hajiFunds';
import { entityOfBooking } from '../../lib/companyEntity';
import { accountEntityMismatchMessage, entityOfAccount, groupAccountsByEntity } from '../../lib/entityLedger';
import { db } from '@/lib/firebase';
import { collection, addDoc, getDocs, getDoc, setDoc, deleteDoc, doc, updateDoc, query, where, increment, writeBatch, runTransaction } from 'firebase/firestore';
import { Wallet, ArrowDownLeft, ArrowUpRight, X, Trash2, TrendingUp, BarChart3, Eye, Building2, CheckCircle2, RotateCcw, Clock, Download, Pencil, Plus, Settings, FileBarChart, ChevronDown, ChevronRight, FileEdit, History } from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import DateFieldID from '@/components/DateTypeFieldID'; // kolom tanggal bisa diketik (dd/mm/yyyy) + kalender, khusus modul Keuangan
import DateRangeFieldID from '@/components/DateRangeFieldID';
import SearchableSelect from '@/components/SearchableSelect';
import SettlementEdcTab from './SettlementEdcTab';
import { logActivity } from '../../lib/activityLog';
import { calculatePPN } from '../../lib/ppn';
import {
  postIncomePayment, postDepositTopup, postDepositWithdrawal, postVendorBillCreated, postVendorPayment,
  postOperationalExpense, postVendorDepositConversion, postVendorInvoiceCorrection, postVendorDepositTopup, postVendorDepositRefund,
  deleteJournalEntriesBySource, ACC
} from '../../lib/journal';

const DEFAULT_COMPANY_PROFILE = {
  name: 'PT. WISATA HALAL INTERNASIONAL',
  ppiuNumber: '',
  address: '',
  phone: '',
  email: ''
};

const loadImageAsDataURL = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      resolve(canvas.toDataURL('image/png'));
    } catch (err) {
      reject(err);
    }
  };
  img.onerror = reject;
  img.src = src;
});

// Daftar bank umum utk field "Nama Bank" begitu Metode Bayar dipilih
// "Transfer Bank" — samain sama yang ada di BookingsModule.jsx.
const BANK_LIST = ['BCA', 'Mandiri', 'BNI', 'BRI', 'BSI (Bank Syariah Indonesia)', 'CIMB Niaga', 'Danamon', 'Permata', 'BTN', 'Bank Lainnya'];

// Resolusi nama bank final dari pasangan field bankName/customBankName.
const resolveBankName = (bankName, customBankName) => {
  if (bankName === 'Bank Lainnya') return (customBankName || '').trim() || 'Bank Lainnya';
  return bankName || '';
};

// Nama kategori buat biaya admin bank — dipakai baik pas staf catat manual
// maupun pas sistem otomatis nyatet dari field "Biaya Admin" di form Bayar
// Vendor/Biaya Operasional. Disamain sama kategori "Biaya Administrasi
// Bank" yang emang udah dipakai di sistem dari awal, biar di Laba Rugi
// nggak pecah jadi 2 baris/akun kategori yang beda buat hal yang sama.
const ADMIN_FEE_CATEGORY = 'Biaya Administrasi Bank';

const OPERATIONAL_CATEGORIES = [
  'Sewa Kantor',
  'Gaji Staff',
  'Listrik & Internet',
  'ATK',
  'Marketing',
  'Komisi Mitra/Agen',
  ADMIN_FEE_CATEGORY,
  'Lain-lain'
];

const VENDOR_CATEGORIES = [
  'Tiket Pesawat',
  'Hotel Makkah',
  'Hotel Madinah',
  'Visa & Siskopatuh',
  'LA & Bus Transport',
  'Perlengkapan Koper',
  'Lain-lain'
];

// ID dokumen konfigurasi daftar Kategori Vendor yang bisa diedit user —
// sengaja "disamarkan" sebagai salah satu dokumen di collection 'vendors'
// (bukan collection terpisah) supaya hak akses tulisnya otomatis ikut
// aturan Firestore Rules yang udah ada buat kelola data vendor
// (Finance & Super Admin), tanpa perlu minta perubahan rules baru.
const VENDOR_CATEGORY_CONFIG_ID = '_categories_config';

// Sama persis pola-nya kayak VENDOR_CATEGORY_CONFIG_ID di atas, cuma buat
// daftar Kategori Biaya Operasional — "disamarkan" jadi 1 dokumen di
// collection 'expenses_operational' sendiri biar ikut hak akses tulis yang
// udah ada (Finance/Super Admin), nggak perlu Firestore Rules baru.
const OPEX_CATEGORY_CONFIG_ID = '_categories_config';

const formatDateDDMMYYYY = (dateString) => {
  if (!dateString || dateString === '-') return '-';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return dateString;
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
};

const todayISODate = () => new Date().toISOString().slice(0, 10);

// Gabungkan tanggal setoran yang dipilih staff dengan jam-menit-detik
// SEKARANG, biar createdAt tetap kronologis kalau dibandingkan sama transaksi
// lain yang dicatat hari yang sama — sama persis dgn resolvePaymentCreatedAt
// yang dipakai di BookingsModule.jsx.
// Tanggal setoran nggak boleh diisi SEBELUM tanggal pemesanan/booking-nya
// sendiri dibuat — nggak masuk akal ada uang masuk sebelum bookingnya ada.
// Ambil bagian yyyy-mm-dd doang dari createdAt biar perbandingannya adil
// (createdAt aslinya nyimpen jam-menit-detik juga).
const getBookingMinDate = (createdAt) => (createdAt ? String(createdAt).slice(0, 10) : '');
const isPaymentDateBeforeBooking = (paymentDateStr, bookingCreatedAt) => {
  const minDate = getBookingMinDate(bookingCreatedAt);
  return !!(paymentDateStr && minDate && paymentDateStr < minDate);
};

const resolvePaymentCreatedAt = (dateStr) => {
  if (!dateStr) return new Date().toISOString();
  const now = new Date();
  const timePart = now.toTimeString().slice(0, 8);
  const combined = new Date(`${dateStr}T${timePart}`);
  return isNaN(combined.getTime()) ? now.toISOString() : combined.toISOString();
};

// Tahap pembayaran (DP Awal -> DP 2 -> Pelunasan). Setoran lama tanpa
// paymentStage ditebak dari urutan waktu (pertama = DP Awal, kedua = DP 2,
// sisanya = Pelunasan). Salinan logika yang sama dengan modul Booking.
const PAYMENT_STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];
const resolveEffectiveStages = (payments) => {
  const sorted = [...(payments || [])].filter(p => !p?.isDepositConversion).sort((a, b) => String(a?.createdAt || '').localeCompare(String(b?.createdAt || '')));
  return sorted.map((p, idx) => ({ payment: p, stage: PAYMENT_STAGES.includes(p?.paymentStage) ? p.paymentStage : (idx === 0 ? 'DP Awal' : idx === 1 ? 'DP 2' : 'Pelunasan') }));
};
const computeStageFlags = (payments) => {
  const eff = resolveEffectiveStages(payments);
  return { dp2Paid: eff.some(e => e.stage === 'DP 2' || e.stage === 'Pelunasan'), pelunasanPaid: eff.some(e => e.stage === 'Pelunasan') };
};

// Biaya operasional otomatis dari setoran EDC (potongan MDR) — hanya catatan,
// sudah masuk jurnal setoran; tidak boleh diedit/dihapus/digerakkan saldonya.
const MDR_EXPENSE_SOURCE = 'income_payment_mdr';
const MDR_BLOCK_MSG = 'Biaya ini terbentuk otomatis dari setoran EDC. Ubah/hapus lewat setoran aslinya di modul Booking.';

// Bungkus 1 baris "transaksi setoran" hasil gabungan sejumlah dokumen
// payments_income yang lahir dari 1x setoran yang sama tapi kesplit ke
// beberapa peserta dalam 1 grup booking (lihat groupTransactionId).
const buildIncomeRow = (docs, bookingsById, isFallbackMerge) => {
  const totalAmount = docs.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
  const first = docs[0];
  const bookingIds = Array.from(new Set(docs.map(d => d.bookingId).filter(Boolean)));
  const relatedBookings = bookingIds.map(id => bookingsById[id]).filter(Boolean);
  const groupCode = relatedBookings[0]
    ? (relatedBookings[0].groupBookingCode || relatedBookings[0].bookingCode)
    : (first.bookingCode || '-');
  const paxCount = relatedBookings.length > 0 ? relatedBookings.length : docs.length;
  const isMerged = docs.length > 1;
  let notes = (first.notes || '').replace(/\s*\(Grup[^)]*\)\s*$/, '').trim();
  if (isMerged) {
    notes = `${notes}${notes ? ' ' : ''}(Gabungan ${paxCount} peserta)`;
    if (isFallbackMerge) notes += ' — digabung otomatis, estimasi';
  }
  return {
    key: isMerged ? `merged_${docs.map(d => d.id).join('_')}` : first.id,
    docs,
    isMerged,
    amount: totalAmount,
    paymentMethod: first.paymentMethod,
    bankName: first.bankName || '',
    accountName: first.accountName || '',
    notes,
    createdAt: first.createdAt,
    groupCode,
    paxCount,
    packageName: first.packageName,
    jamaahName: first.jamaahName,
    ordererName: (relatedBookings[0] && relatedBookings[0].ordererName) || first.ordererName || '',
    bookingId: first.bookingId
  };
};

// Gabungkan seluruh transaksi payments_income jadi baris per TRANSAKSI ASLI
// (bukan per pecahan pax) — dokumen yang berbagi groupTransactionId yang sama
// digabung akurat (ditulis pas app benar-benar nge-split 1 setoran ke banyak
// pax dalam 1 grup booking). Data lama tanpa groupTransactionId dicoba
// digabung pakai heuristik (kode grup + metode + catatan + menit yang sama),
// ditandai jelas "digabung otomatis, estimasi" kalau kepakai.
const buildMergedIncomeRows = (paymentsFlat, bookingsList) => {
  const bookingsById = {};
  bookingsList.forEach(b => { bookingsById[b.id] = b; });
  const resolveGroupCode = (tx) => {
    const bk = bookingsById[tx.bookingId];
    return bk ? (bk.groupBookingCode || bk.bookingCode) : (tx.bookingCode || '-');
  };

  const withGtx = paymentsFlat.filter(p => p.groupTransactionId);
  const withoutGtx = paymentsFlat.filter(p => !p.groupTransactionId);

  const rows = [];
  const gtxMap = {};
  withGtx.forEach(p => {
    if (!gtxMap[p.groupTransactionId]) gtxMap[p.groupTransactionId] = [];
    gtxMap[p.groupTransactionId].push(p);
  });
  Object.values(gtxMap).forEach(docs => rows.push(buildIncomeRow(docs, bookingsById, false)));

  const fallbackMap = {};
  withoutGtx.forEach(p => {
    const key = `${resolveGroupCode(p)}||${p.paymentMethod || ''}||${(p.notes || '')}||${(p.createdAt || '').slice(0, 16)}`;
    if (!fallbackMap[key]) fallbackMap[key] = [];
    fallbackMap[key].push(p);
  });
  Object.values(fallbackMap).forEach(docs => {
    if (docs.length >= 2) {
      rows.push(buildIncomeRow(docs, bookingsById, true));
    } else {
      docs.forEach(p => rows.push(buildIncomeRow([p], bookingsById, false)));
    }
  });

  return rows;
};

const MONTH_NAMES_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

const getPeriodKey = (dateString) => {
  if (!dateString) return null;
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

const formatPeriodLabel = (periodKey) => {
  if (!periodKey || periodKey === 'all') return 'Semua Periode';
  const [year, month] = periodKey.split('-');
  return `${MONTH_NAMES_ID[Number(month) - 1]} ${year}`;
};

// Format tanggal jadi "22 September 2026" — dipakai buat label rentang
// tanggal custom (mis. Laporan Closing TC, biar HR bisa atur cutoff payroll
// sendiri, nggak kepatok tanggal 1-akhir bulan kalender).
const formatDateLabelID = (dateStr) => {
  if (!dateStr) return '-';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  return `${d.getDate()} ${MONTH_NAMES_ID[d.getMonth()]} ${d.getFullYear()}`;
};

const formatDateRangeLabel = (start, end) => {
  if (!start && !end) return 'Semua Periode';
  if (start && end) return `${formatDateLabelID(start)} – ${formatDateLabelID(end)}`;
  if (start) return `Mulai ${formatDateLabelID(start)}`;
  return `Sampai ${formatDateLabelID(end)}`;
};

// Ambil cuma bagian tanggal (YYYY-MM-DD) dari sebuah dateString/ISO string,
// berdasarkan komponen tanggal LOKAL (bukan UTC) — konsisten sama
// formatDateDDMMYYYY & getPeriodKey di atas, biar nggak ada pergeseran
// tanggal gara-gara beda timezone pas dibandingin sama input <input type="date">.
const toLocalDateOnlyString = (dateInput) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

// Konversi 1 bulan kalender ("YYYY-MM") jadi rentang tanggal awal-akhir
// bulan itu ("YYYY-MM-01" s/d tanggal terakhir bulan itu) — dipakai buat
// shortcut "Pilih Bulan" di Laporan Closing TC, biar tetap ada cara cepat
// milih 1 bulan penuh kayak sebelumnya, di samping opsi rentang tanggal bebas.
const getMonthBoundaries = (monthKey) => {
  if (!monthKey) return null;
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return null;
  const lastDay = new Date(y, m, 0).getDate();
  return { start: `${monthKey}-01`, end: `${monthKey}-${String(lastDay).padStart(2, '0')}` };
};

// Default rentang tanggal Laporan Closing TC = siklus cutoff payroll HRD
// (tanggal 22 - 21 bulan berikutnya), otomatis ngikutin tanggal hari ini:
// - Kalau hari ini udah tanggal 22 ke atas, berarti lagi masuk siklus BARU
//   yang baru mulai (22 bulan ini - 21 bulan depan).
// - Kalau belum, berarti masih di siklus yang dimulai bulan lalu
//   (22 bulan lalu - 21 bulan ini).
// Tetap bisa diubah bebas lewat 2 input tanggal di UI kalau HR butuh
// rentang lain di luar pola 22-21 ini.
const getDefaultPayrollCutoffRange = () => {
  const today = new Date();
  const y = today.getFullYear();
  const m = today.getMonth(); // 0-indexed
  const d = today.getDate();
  const pad = (n) => String(n).padStart(2, '0');

  let startY, startM, endY, endM;
  if (d >= 22) {
    startY = y; startM = m;
    endM = (m + 1) % 12;
    endY = m === 11 ? y + 1 : y;
  } else {
    endY = y; endM = m;
    startM = (m + 11) % 12;
    startY = m === 0 ? y - 1 : y;
  }
  return {
    start: `${startY}-${pad(startM + 1)}-22`,
    end: `${endY}-${pad(endM + 1)}-21`
  };
};

export default function FinanceModule({ onSelectBooking, theme = 'dark', currentUser = null }) {
  const isDark = theme === 'dark';

  // Perbaikan 18 Sep 2026 (temuan audit MEDIUM) — dulu SEMUA handler tulis
  // di modul ini (withdraw deposit, bayar vendor, opex, koreksi invoice,
  // dst) langsung updateDoc/addDoc ke Firestore tanpa cek role sama sekali
  // di level kode JS — `currentUser?.role` cuma dipakai buat isi field
  // log aktivitas, bukan buat nolak aksinya. Keamanannya 100% nunut ke
  // Firestore Rules yang nggak kelihatan dari repo ini. Guard ini nambah
  // lapisan defense-in-depth di sisi kode: kalaupun ada cara nge-trigger
  // handler ini di luar alur UI normal (misal lewat React DevTools/console
  // browser oleh user yang nyasar login tapi bukan Finance), operasinya
  // tetap ditolak duluan di sini. Logika SAMA PERSIS kayak `canAccessFinance`
  // di dashboard/page.js (yang nge-gate tab Keuangan ini muncul apa nggak) —
  // biar dua-duanya konsisten. Firestore Rules tetap harus jadi penegak
  // utamanya (guard ini gampang dilewatin siapapun yang ngerti cara ubah
  // JS bundle di browser), jadi jangan dianggap ini pengganti rules yang benar.
  const financeUserRole = (currentUser?.role || '').toLowerCase();
  const isFinanceRole = financeUserRole.includes('super') || financeUserRole === 'admin' || financeUserRole === 'finance';
  const blockIfNotFinanceRole = () => {
    if (isFinanceRole) return false;
    alert('Cuma Finance & Super Admin yang boleh melakukan aksi ini.');
    return true;
  };

  // 7 Des 2026: cek status "Diakui" paket LANGSUNG dari database (bukan state
  // lokal yang bisa basi kalau pengakuannya baru diubah di Laporan Keuangan).
  // Balik objek paketnya kalau sudah diakui, null kalau belum / nggak ada.
  const getRecognizedPackageFresh = async (packageIds) => {
    const ids = Array.from(new Set((Array.isArray(packageIds) ? packageIds : [packageIds]).filter(Boolean)));
    for (const id of ids) {
      const snap = await getDoc(doc(db, 'packages', id));
      if (snap.exists() && snap.data().revenueRecognized) return { id, ...snap.data() };
    }
    return null;
  };
  const recognizedBlockMsg = (pkgName, actionLabel) =>
    `${actionLabel} tidak bisa dilakukan karena omzet & HPP paket "${pkgName}" sudah "Diakui" dan sudah masuk Laporan Laba Rugi.\n\nBatalkan dulu pengakuan pendapatan paket ini (Laporan Keuangan → Laba Rugi → "Batalkan Pengakuan"), lakukan perubahannya, lalu klik "Akui Pendapatan" lagi — tanggal pengakuannya otomatis kembali ke tanggal sebelumnya, jadi semuanya tetap masuk bulan itu.`;

  const styles = {
    cardBg: isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm',
    innerBg: isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200',
    tableHeaderBg: isDark ? 'bg-slate-800/60 text-slate-400' : 'bg-slate-100 text-slate-500',
    textTitle: isDark ? 'text-white' : 'text-slate-900',
    textSub: isDark ? 'text-slate-400' : 'text-slate-500',
    tableRowBorder: isDark ? 'divide-slate-800/60' : 'divide-slate-200',
    inputBg: isDark ? 'bg-slate-950 text-slate-200 border-slate-800' : 'bg-white text-slate-800 border-slate-300',
    tabActive: isDark ? 'bg-slate-800 border-slate-700' : 'bg-slate-100 border-slate-300 text-slate-900 font-bold',
  };

  const [transactions, setTransactions] = useState([]);
  const [vendorPayments, setVendorPayments] = useState([]);
  const [operationalExpenses, setOperationalExpenses] = useState([]);
  // Baris jurnal yang nyentuh akun Kas & Bank (1101) — dipakai buat hitung
  // "Total Kas Masuk/Keluar" & "Saldo Kas Bersih Operasional" di tab Arus
  // Kas Operasional & Payments, SUPAYA angkanya sama persis dengan yang ada
  // di Laporan Keuangan > Arus Kas (bukan sekadar jumlah mentah field
  // `amount` di payments_income/payments_vendor/expenses_operational, yang
  // bisa keitung dobel/kelewat kalau ada transaksi yang dibayar pakai Saldo
  // Deposit — itu nggak beneran gerakin Kas/Bank).
  const [journalEntriesForCash, setJournalEntriesForCash] = useState([]);
  // Riwayat Titip Deposit / Pengembalian Saldo Deposit / pemakaian saldo
  // deposit dkk (collection `deposit_ledger`) — sebelumnya cuma DITULIS,
  // nggak pernah dibaca/ditampilkan sama sekali di UI manapun. Sekarang
  // dipakai buat tab "Riwayat Deposit Jamaah" di bawah.
  const [depositLedger, setDepositLedger] = useState([]);
  const [bookingsList, setBookingsList] = useState([]);
  const [packagesList, setPackagesList] = useState([]);
  const [jamaahList, setJamaahList] = useState([]);
  const [financialAccounts, setFinancialAccounts] = useState([]);
  const [vendorsList, setVendorsList] = useState([]);
  const [loading, setLoading] = useState(true);

  // Data Master Vendor — nama & kategori vendor dikelola terpusat di sini,
  // plus saldo deposit vendor (nampung DP block seat yang batal tapi
  // nggak hangus, bisa dipakai lagi buat booking baru ke vendor yang sama).
  const [showVendorMasterModal, setShowVendorMasterModal] = useState(false);
  const [editingVendorMasterId, setEditingVendorMasterId] = useState(null);
  const [vendorMasterForm, setVendorMasterForm] = useState({ name: '', category: VENDOR_CATEGORIES[0] });

  // Kategori Vendor sekarang bisa ditambah/diedit sendiri lewat tombol
  // "Kelola Kategori" (nggak melulu daftar bawaan VENDOR_CATEGORIES lagi).
  // Disimpan sebagai satu dokumen konfigurasi di collection 'vendors' sendiri
  // (id tetap '_categories_config', ditandai isCategoryConfig:true dan
  // disaring keluar dari vendorsList) — biar hak akses tulisnya otomatis
  // sama kayak yang udah berlaku buat kelola data vendor (Finance/Admin),
  // tanpa perlu ubah Firestore Rules lagi.
  const [vendorCategories, setVendorCategories] = useState(withBpihCategory(VENDOR_CATEGORIES));
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [categoryDraft, setCategoryDraft] = useState([]);
  const [newCategoryText, setNewCategoryText] = useState('');
  const [savingCategories, setSavingCategories] = useState(false);

  // Kategori Biaya Operasional — pola sama persis kayak Kategori Vendor di
  // atas, bisa ditambah/diedit/dihapus sendiri lewat "Kelola Kategori".
  const [operationalCategories, setOperationalCategories] = useState(OPERATIONAL_CATEGORIES);
  const [showOpexCategoryModal, setShowOpexCategoryModal] = useState(false);
  const [opexCategoryDraft, setOpexCategoryDraft] = useState([]);
  const [newOpexCategoryText, setNewOpexCategoryText] = useState('');
  const [savingOpexCategories, setSavingOpexCategories] = useState(false);

  // Modal "Konversi ke Saldo Deposit" — dibuka dari 1 baris riwayat Bayar
  // Vendor yang DP-nya batal dipakai (trip cancel) tapi nggak hangus.
  const [showConvertDepositModal, setShowConvertDepositModal] = useState(false);
  const [convertingPayment, setConvertingPayment] = useState(null);
  const [convertForm, setConvertForm] = useState({ vendorId: '', amount: '', notes: '', selisihAccount: 'hpp' });

  // Modal "Tambah/Koreksi Saldo Deposit Vendor" manual — dipakai buat input
  // saldo yang udah ada dari sebelumnya (migrasi data lama), atau koreksi
  // manual lain di luar alur konversi DP batal.
  const [showVendorDepositAdjustModal, setShowVendorDepositAdjustModal] = useState(false);
  const [adjustingVendor, setAdjustingVendor] = useState(null);
  const [vendorAdjustForm, setVendorAdjustForm] = useState({ amount: '', notes: 'Saldo awal (migrasi data lama)' });

  // Modal "Top Up Deposit Vendor" — DP/uang muka yang dibayar ke vendor tapi
  // belum jelas dipakai buat keberangkatan mana. Beda sama "Tambah/Koreksi
  // Saldo" manual di atas: ini BENERAN motong Kas/Bank, terjurnal, dan biaya
  // admin transfernya ikut tercatat otomatis.
  // Pengembalian Deposit Vendor ke rekening kantor (15 Des 2026)
  const [showVendorRefundModal, setShowVendorRefundModal] = useState(false);
  const [savingVendorRefund, setSavingVendorRefund] = useState(false);
  const [deletingVendorRefundId, setDeletingVendorRefundId] = useState(null);
  const emptyVendorRefundForm = () => ({ vendorId: '', receivedAmount: '', deductionAmount: '', accountId: '', date: todayISODate(), notes: 'Pengembalian sisa deposit dari vendor' });
  const [vendorRefundForm, setVendorRefundForm] = useState(emptyVendorRefundForm());
  const [showVendorTopupModal, setShowVendorTopupModal] = useState(false);
  const [savingVendorTopup, setSavingVendorTopup] = useState(false);
  const [deletingTopupId, setDeletingTopupId] = useState(null);
  const [vendorTopupForm, setVendorTopupForm] = useState({
    vendorId: '', amount: '', adminFee: '', accountId: '', date: todayISODate(),
    notes: 'DP ke vendor (belum ditentukan keberangkatan)'
  });

  // Modal "Riwayat Mutasi Saldo Deposit Vendor" — collection
  // 'vendor_deposit_ledger' udah ditulis dari dulu (tiap kali saldo deposit
  // vendor nambah/kepake — lihat adjustVendorDepositBalance di atas), tapi
  // sebelumnya nggak pernah ada tampilan buat mbacanya balik, jadi staf
  // cuma bisa liat saldo akhir doang. Modal ini fetch on-demand per vendor
  // pas tombol "Riwayat"-nya diklik (bukan sekaligus semua vendor pas
  // halaman dibuka, biar nggak berat).
  const [showVendorLedgerModal, setShowVendorLedgerModal] = useState(false);
  const [ledgerVendor, setLedgerVendor] = useState(null);
  const [vendorLedgerEntries, setVendorLedgerEntries] = useState([]);
  const [loadingVendorLedger, setLoadingVendorLedger] = useState(false);

  const handleOpenVendorLedger = async (v) => {
    setLedgerVendor(v);
    setShowVendorLedgerModal(true);
    setLoadingVendorLedger(true);
    try {
      const snap = await getDocs(query(collection(db, 'vendor_deposit_ledger'), where('vendorId', '==', v.id)));
      const entries = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      setVendorLedgerEntries(entries);
    } catch (err) {
      console.error('Gagal mengambil riwayat saldo deposit vendor:', err);
      alert("Gagal mengambil riwayat saldo deposit vendor: " + err.message);
      setVendorLedgerEntries([]);
    } finally {
      setLoadingVendorLedger(false);
    }
  };

  const VENDOR_LEDGER_TYPE_LABEL = {
    refund_conversion: { label: 'Konversi DP Batal', color: 'text-blue-500' },
    invoice_correction: { label: 'Koreksi Invoice', color: 'text-amber-500' },
    manual_adjustment: { label: 'Koreksi Manual', color: 'text-slate-400' },
    vendor_topup: { label: 'Top Up Deposit (DP ke Vendor)', color: 'text-emerald-500' },
    usage: { label: 'Dipakai Bayar Vendor', color: 'text-rose-500' },
    usage_reversal: { label: 'Batal Pakai (Hapus Transaksi)', color: 'text-emerald-500' },
    vendor_refund: { label: 'Pengembalian ke Rekening Kantor', color: 'text-amber-500' },
  };

  // Modal "Koreksi Invoice Vendor" — BEDA sama "Konversi ke Saldo Deposit"
  // di atas. Ini buat paket yang MASIH JALAN (bukan batal), tapi invoice
  // vendornya dikoreksi turun (misal ada tiket CNB/infant yang bikin harga
  // per-pax berubah). Kelebihan bayarnya jadi Saldo Deposit Vendor, sisanya
  // tetep nempel ke paket sebagai Biaya Dibayar Dimuka normal (baru jadi
  // HPP pas "Akui Pendapatan", BUKAN langsung diakui kayak "Konversi").
  const [showInvoiceCorrectionModal, setShowInvoiceCorrectionModal] = useState(false);
  // Tetapkan paket buat pembayaran vendor yang tadinya dicatat "Belum ada keberangkatan"
  const [assignPkgPayment, setAssignPkgPayment] = useState(null);
  const [assignPkgId, setAssignPkgId] = useState('');
  const [savingAssignPkg, setSavingAssignPkg] = useState(false);
  const [correctingPayment, setCorrectingPayment] = useState(null);
  const [invoiceCorrectionForm, setInvoiceCorrectionForm] = useState({ newAmount: '', notes: '' });
  const [savingInvoiceCorrection, setSavingInvoiceCorrection] = useState(false);

  const [showIncomeModal, setShowIncomeModal] = useState(false);
  const [showVendorModal, setShowVendorModal] = useState(false);
  // Pencarian & filter Riwayat Bayar Vendor (buat ngecek input lama)
  const emptyVpFilter = { q: '', vendor: '', category: '', pkg: '', account: '', from: '', to: '' };
  // Pencarian & filter Tagihan Vendor (8 Des 2026, request Finance)
  const emptyBillFilter = { q: '', status: '' };
  const [billFilter, setBillFilter] = useState(emptyBillFilter);
  const [vpFilter, setVpFilter] = useState(emptyVpFilter);
  const [showOperationalModal, setShowOperationalModal] = useState(false);
  const [showDepositModal, setShowDepositModal] = useState(false);
  // Modal "Pengembalian Saldo Deposit" — kebalikan dari "+ Tambah Deposit",
  // dipakai pas customer yang punya saldo deposit (misal dari refund booking
  // batal yang dulu dipilih jadi saldo dulu) akhirnya beneran minta
  // ditransfer balik, bukan dipakai buat booking lain.
  const [showWithdrawDepositModal, setShowWithdrawDepositModal] = useState(false);

  // Guard double-submit (tombol di-disable selagi proses async jalan) buat
  // form-form Finance — sebelumnya nggak ada, jadi double-klik/koneksi
  // lambat + klik ulang bisa bikin data (dan saldo, dan jurnal) tercatat
  // dobel. Lihat juga audit "Kualitas Kode & Bug" §HIGH.
  const [savingIncome, setSavingIncome] = useState(false);
  // Kunci berbasis ref: state savingIncome baru kebaca setelah render ulang, jadi
  // dobel-klik yang rapat masih bisa lolos. Ref ini ke-set seketika.
  const incomeLockRef = useRef(false);
  const [savingDeposit, setSavingDeposit] = useState(false);
  const [savingWithdrawDeposit, setSavingWithdrawDeposit] = useState(false);
  const [savingVendor, setSavingVendor] = useState(false);
  const [savingVendorBill, setSavingVendorBill] = useState(false);
  const [savingOperational, setSavingOperational] = useState(false);
  const [activeTab, setActiveTab] = useState('income');

  // Edit Titip Deposit / Pengembalian Saldo Deposit — nyimpen id baris
  // `deposit_ledger` yang lagi diedit (null = mode catat baru). Dipisah jadi
  // 2 state karena 2 modal beda (depositForm buat topup, withdrawDepositForm
  // buat withdrawal), tapi polanya sama kayak editingOperationalId.
  const [editingDepositId, setEditingDepositId] = useState(null);
  const [editingWithdrawDepositId, setEditingWithdrawDepositId] = useState(null);

  // Tab "Laporan" — HUB laporan-laporan finansial yang bakal terus nambah ke
  // depannya. reportsSubTab nentuin sub-laporan mana yang lagi ditampilkan
  // di dalam tab ini (dipisah dari activeTab biar nambah laporan baru nggak
  // ganggu tab-tab lain yang udah ada).
  const [reportsSubTab, setReportsSubTab] = useState('closing_tc');

  // Sub-laporan "Closing TC & Komisi" — filter RENTANG TANGGAL bebas
  // (bukan cuma per bulan kalender) berdasarkan tanggal transaksi booking,
  // defaultnya otomatis ngikutin siklus cutoff payroll HRD (tanggal 22 - 21
  // bulan berikutnya), tapi tetap bisa diubah manual ke rentang tanggal
  // apapun lewat 2 input tanggal di UI. Plus state accordion baris TC mana
  // yang lagi dibuka breakdown-nya.
  const [closingTcStartDate, setClosingTcStartDate] = useState(() => getDefaultPayrollCutoffRange().start);
  const [closingTcEndDate, setClosingTcEndDate] = useState(() => getDefaultPayrollCutoffRange().end);
  // Shortcut "Pilih Bulan" — nampilin & milih periode per bulan kalender
  // kayak sebelumnya, murni buat kemudahan (begitu dipilih, langsung
  // ngeset closingTcStartDate/EndDate ke tanggal 1 - akhir bulan itu).
  // Rentang tanggal manual di atas tetap jadi sumber kebenaran filternya.
  const [closingTcQuickMonth, setClosingTcQuickMonth] = useState(() => getPeriodKey(todayISODate()));
  const [expandedClosingTcIds, setExpandedClosingTcIds] = useState([]);

  // Sub-laporan "Sumber Lead per Bulan" — komposisi closing/seat per sumber
  // lead (Ads, Alumni, Pameran, dst — diisi TC/Sales pas registrasi booking
  // di modul Booking) buat 1 bulan terpilih. leadSourceMetric nentuin basis
  // hitungnya: 'purchase' = jumlah closing/pemesanan (1 grup = 1 closing,
  // pax tunggal juga dihitung 1), 'seat' = jumlah pax/seat (1 booking = 1 seat).
  const [leadSourcePeriod, setLeadSourcePeriod] = useState(() => getPeriodKey(todayISODate()));
  const [leadSourceMetric, setLeadSourceMetric] = useState('purchase');

  // Sub-laporan "Saldo Deposit Jamaah" — daftar semua jamaah yang MASIH
  // punya saldo deposit (nggak nol), biar Finance gampang liat total
  // kewajiban "Utang Deposit Jamaah" ke siapa aja tanpa buka satu-satu
  // dropdown di modal Tambah/Pengembalian Deposit. depositReportSearch buat
  // nyaring nama/kode customer di daftar panjang.
  const [depositReportSearch, setDepositReportSearch] = useState('');

  const [incomeForm, setIncomeForm] = useState({
    groupCode: '',
    amount: '',
    paymentMethod: 'Transfer Bank',
    accountId: '',
    notes: 'DP Keberangkatan',
    date: new Date().toISOString().slice(0, 10)
  });

  // Modal "+ Tambah Deposit" — buat nyatet transferan yang udah masuk tapi
  // belum jelas dipakai buat booking mana, langsung masuk saldo Pemesan DAN
  // saldo akun Kas/Bank yang nerima duitnya.
  const [depositForm, setDepositForm] = useState({
    customerId: '',
    amount: '',
    accountId: '',
    notes: 'Titip Deposit (belum ada booking)',
    date: todayISODate()
  });

  // Modal "Pengembalian Saldo Deposit" — nominal DIKELUARIN dari saldo
  // deposit customer DAN dari akun Kas/Bank yang beneran dipakai transfer,
  // kebalikan persis dari depositForm di atas.
  const [withdrawDepositForm, setWithdrawDepositForm] = useState({
    customerId: '',
    amount: '',
    accountId: '',
    notes: 'Pengembalian saldo deposit (transfer balik ke jamaah)',
    date: todayISODate()
  });

  const [vendorForm, setVendorForm] = useState({
    packageId: '',
    vendorId: '',
    vendorName: '',
    category: VENDOR_CATEGORIES[0],
    payMethod: 'Kas/Bank',
    amount: '',
    accountId: '',
    billId: '',
    notes: 'DP Booking Seat',
    paymentDate: todayISODate(),
    // Biaya admin bank (opsional) yang dipotong SEKALIAN sama transfer ini
    // (mis. transfer Rp5.000.000, potongan admin Rp6.500, yang beneran
    // kedebet dari rekening Rp5.006.500) — diisi di sini SEKALI, otomatis
    // ikut kecatet sebagai Biaya Operasional "Biaya Admin Bank" sendiri pas
    // submit, staf nggak perlu buka form Biaya Operasional kedua kalinya.
    // Cuma relevan buat bayar via Kas/Bank (bukan Saldo Deposit Vendor,
    // itu nggak nyentuh rekening bank sama sekali).
    adminFee: ''
  });

  // Tagihan Vendor (vendor_bills) — invoice yang diterima dari vendor
  // SEBELUM dibayar, biar Hutang Usaha ke vendor beneran ke-catat (nggak
  // cuma keliatan pas udah dibayar kayak sebelumnya). Bayar Vendor yang
  // udah ada tetap bisa dipakai tanpa pilih tagihan (ad-hoc, backward
  // compatible) — pilih tagihan itu OPSIONAL.
  const [vendorBills, setVendorBills] = useState([]);
  const [showVendorBillModal, setShowVendorBillModal] = useState(false);
  const [editingVendorBill, setEditingVendorBill] = useState(null); // bill yang lagi diedit (null = mode tambah baru)
  const [vendorBillForm, setVendorBillForm] = useState({
    vendorId: '',
    packageId: '',
    billNumber: '',
    category: VENDOR_CATEGORIES[0],
    amount: '',
    billDate: todayISODate(),
    dueDate: '',
    notes: ''
  });

  const [operationalForm, setOperationalForm] = useState({
    category: OPERATIONAL_CATEGORIES[0],
    amount: '',
    accountId: '',
    notes: '',
    expenseDate: todayISODate(),
    // Sama kayak adminFee di vendorForm — biaya admin bank yang dipotong
    // sekalian sama transfer pembayaran biaya operasional ini. Cuma
    // ditampilkan/dipakai pas CATAT BARU (nggak dipakai pas mode edit, biar
    // nggak nyiptain entry Biaya Admin Bank dobel tiap kali biaya yang sama
    // diedit ulang).
    adminFee: ''
  });
  // null = mode catat baru, diisi id doc `expenses_operational` = mode edit
  // (misal salah pilih kategori/akun pas nyatet).
  const [editingOperationalId, setEditingOperationalId] = useState(null);


  const fetchData = async () => {
    setLoading(true);
    try {
      const bkSnap = await getDocs(collection(db, 'bookings'));
      setBookingsList(bkSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const pkgSnap = await getDocs(collection(db, 'packages'));
      // "_destination_categories_config" itu dokumen konfigurasi daftar
      // Destinasi/Kota Tujuan (dikelola dari PackagesModule.jsx), bukan
      // paket beneran — disaring keluar biar nggak dianggap paket kosong.
      setPackagesList(pkgSnap.docs.filter(d => d.id !== '_destination_categories_config').map(d => ({ id: d.id, ...d.data() })));

      const jmhSnap = await getDocs(collection(db, 'jamaah'));
      setJamaahList(jmhSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const accSnap = await getDocs(collection(db, 'financial_accounts'));
      setFinancialAccounts(accSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const vendorMasterSnap = await getDocs(collection(db, 'vendors'));
      const vendorDocs = vendorMasterSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const categoryConfigDoc = vendorDocs.find(v => v.id === VENDOR_CATEGORY_CONFIG_ID);
      setVendorsList(vendorDocs.filter(v => v.id !== VENDOR_CATEGORY_CONFIG_ID));
      if (categoryConfigDoc && Array.isArray(categoryConfigDoc.categories) && categoryConfigDoc.categories.length > 0) {
        setVendorCategories(withBpihCategory(categoryConfigDoc.categories));
      }

      const txSnap = await getDocs(collection(db, 'payments_income'));
      setTransactions(txSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const jeSnap = await getDocs(collection(db, 'journal_entries'));
      setJournalEntriesForCash(jeSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const dlSnap = await getDocs(collection(db, 'deposit_ledger'));
      setDepositLedger(dlSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const vpSnap = await getDocs(collection(db, 'payments_vendor'));
      setVendorPayments(vpSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const vbSnap = await getDocs(collection(db, 'vendor_bills'));
      setVendorBills(vbSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const opSnap = await getDocs(collection(db, 'expenses_operational'));
      const opDocs = opSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const opexCategoryConfigDoc = opDocs.find(o => o.id === OPEX_CATEGORY_CONFIG_ID);
      setOperationalExpenses(opDocs.filter(o => o.id !== OPEX_CATEGORY_CONFIG_ID));
      if (opexCategoryConfigDoc && Array.isArray(opexCategoryConfigDoc.categories) && opexCategoryConfigDoc.categories.length > 0) {
        setOperationalCategories(opexCategoryConfigDoc.categories);
      }
    } catch (err) {
      console.error("Gagal mengambil data keuangan:", err);
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchData();
  }, []);

  const syncBookingTotalPaid = async (bookingId) => {
    if (!bookingId) return;
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', bookingId));
      const snap = await getDocs(q);
      const totalPaidReal = snap.docs.reduce((acc, curr) => acc + (Number(curr.data().amount) || 0), 0);
      const stageFlags = computeStageFlags(snap.docs.map(d => d.data()));

      // Hemat kuota Firestore (Spark 50rb baca/hari): baca 1 dokumen booking saja,
      // bukan seluruh koleksi bookings lalu dicari di memori.
      const targetBk = await getDoc(doc(db, 'bookings', bookingId));

      if (targetBk.exists()) {
        const totalAmount = Number(targetBk.data().totalAmount) || 0;
        // Sama kayak versi di BookingsModule.jsx — kalau semua setoran booking
        // ini kehapus sampai totalPaidReal balik ke 0, statusnya harus balik
        // ke "Belum Bayar", bukan nyangkut di "DP Paid".
        const status = totalPaidReal <= 0 ? 'Belum Bayar' : (totalPaidReal >= totalAmount ? 'Full Payment' : 'DP Paid');

        await updateDoc(doc(db, 'bookings', bookingId), {
          totalPaid: totalPaidReal,
          paymentStatus: status,
          dp2Paid: stageFlags.dp2Paid,
          pelunasanPaid: stageFlags.pelunasanPaid
        });
      }
    } catch (err) {
      console.error("Gagal sinkronisasi data booking:", err);
    }
  };

  // Saldo Deposit nempel ke Pemesan (collection 'jamaah'). delta positif =
  // nambah saldo (top up manual / konversi refund batal di modul Booking),
  // delta negatif = pakai saldo buat bayar setoran. Tiap perubahan dicatat
  // ke 'deposit_ledger' biar ada riwayatnya.
  const adjustDepositBalance = async (customerId, customerName, delta, type, notes, bookingCode, createdAtOverride) => {
    if (!customerId || !delta) return;
    await updateDoc(doc(db, 'jamaah', customerId), { depositBalance: increment(delta) });
    await addDoc(collection(db, 'deposit_ledger'), {
      customerId,
      customerName: customerName || '-',
      type,
      amount: delta,
      notes: notes || '',
      bookingCode: bookingCode || '',
      createdAt: createdAtOverride || new Date().toISOString()
    });
  };

  // Perbaikan 18 Sep 2026 (temuan audit MEDIUM) — versi KHUSUS buat
  // Pengembalian Saldo Deposit (withdrawal), pakai Firestore transaction
  // (bukan blind increment() kayak adjustDepositBalance di atas). Kenapa
  // perlu beda: withdrawal itu NGURANGIN saldo berdasarkan nominal yang
  // divalidasi dari data React state yang udah difetch sebelumnya (bisa
  // basi kalau ada perubahan lain di antara fetch & submit) — 2 device
  // yang narik saldo bersamaan buat jamaah yang sama bisa lolos validasi
  // client dua-duanya (masing-masing lihat saldo lama yang sama-sama masih
  // cukup) terus dua-duanya increment(-amount), hasil akhirnya saldo bisa
  // jadi MINUS tanpa ada error yang kedeteksi. Top up (delta positif) nggak
  // punya risiko ini (nambah saldo nggak bisa "kurang" dari apapun), jadi
  // tetap pakai adjustDepositBalance biasa di atas.
  // Transaction ini BACA saldo TERKINI dari Firestore (bukan dari state
  // React yang mungkin udah basi), tolak (throw, otomatis di-retry Firestore
  // SDK kalau ada write bentrok) kalau ternyata saldo real-time-nya udah
  // nggak cukup, dan baru nulis balance + deposit_ledger sekaligus atomik
  // kalau aman.
  // Versi GENERIK dari pola transactional di atas — dipakai bareng buat
  // CATAT BARU, EDIT, dan HAPUS Titip Deposit & Pengembalian Saldo Deposit
  // (fitur 23 Sep 2026, nutup gap MEDIUM dari audit 17/21 Sep: dua fitur ini
  // dulu nggak punya UI edit/delete resmi sama sekali, bahkan riwayatnya
  // `deposit_ledger` juga nggak pernah ditampilkan di UI manapun).
  //
  // `netDelta` = perubahan saldo deposit yang mau diterapkan (udah
  // dihitung di pemanggil — misal buat edit, itu selisih nominal baru
  // dikurangi nominal lama; buat hapus, itu kebalikan dari nominal barisnya).
  // Selalu divalidasi dari saldo TERKINI di Firestore (bukan state React
  // yang mungkin basi) via transaction, biar nggak ada 2 device/tab yang
  // bisa bikin saldo jadi minus bersamaan (sama kayak alasan
  // withdrawDepositBalanceTransactional versi lama).
  //
  // `ledgerDocId` + `ledgerData` ngatur baris `deposit_ledger`-nya sendiri:
  // - `ledgerData` object → baris ditulis/ditimpa (create/edit), ID-nya
  //   SENGAJA dipaksa sama dengan `ledgerDocId` (bukan auto-id kayak
  //   `addDoc`) biar bisa dipakai juga sebagai `sourceDocId` yang konsisten
  //   di `account_mutations` & `journal_entries` — tanpa ini, baris
  //   `deposit_ledger` nggak ada cara buat dilacak balik ke jurnal/mutasi
  //   kas-nya pas mau diedit/dihapus.
  // - `ledgerData` null → baris `deposit_ledger` itu DIHAPUS (dipakai pas
  //   hapus catatan).
  const applyDepositBalanceDeltaTransactional = async (customerId, netDelta, ledgerDocId, ledgerData) => {
    const delta = Number(netDelta) || 0;
    if (!customerId) return;
    const customerRef = doc(db, 'jamaah', customerId);
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(customerRef);
      if (!snap.exists()) {
        throw new Error('Data jamaah nggak ketemu — mungkin baru aja dihapus.');
      }
      const currentBalance = Number(snap.data().depositBalance || 0);
      const newBalance = currentBalance + delta;
      if (newBalance < -0.5) {
        throw new Error(`Perubahan ini bakal bikin saldo deposit jadi minus (Rp ${Math.round(newBalance).toLocaleString('id-ID')}). Kemungkinan sebagian saldo ini udah kepake buat bayar setoran lain sejak dicatat — nggak bisa diedit/dihapus langsung dari sini, perlu dicek & dikoreksi manual dulu.`);
      }
      if (delta !== 0) tx.update(customerRef, { depositBalance: newBalance });
      if (ledgerDocId) {
        const ledgerRef = doc(db, 'deposit_ledger', ledgerDocId);
        if (ledgerData === null) {
          tx.delete(ledgerRef);
        } else if (ledgerData) {
          tx.set(ledgerRef, ledgerData);
        }
      }
    });
  };

  // Saldo Deposit VENDOR (collection 'vendors', field depositBalance) —
  // nampung DP block seat/dll yang batal (trip cancel) tapi nggak hangus,
  // jadi kredit yang bisa dipakai lagi buat booking baru ke vendor yang
  // sama. Beda arah sama Saldo Deposit customer (customer nitip duit ke
  // kita, ini kita "nitip" DP ke vendor). delta positif = nambah saldo
  // (konversi dari DP yang batal / top up manual), delta negatif = dipakai
  // buat bayar vendor tanpa keluar uang baru dari Kas/Bank.
  const adjustVendorDepositBalance = async (vendorId, vendorName, delta, type, notes, reference, createdAtOverride) => {
    if (!vendorId || !delta) return;
    await updateDoc(doc(db, 'vendors', vendorId), { depositBalance: increment(delta) });
    await addDoc(collection(db, 'vendor_deposit_ledger'), {
      vendorId,
      vendorName: vendorName || '-',
      type,
      amount: delta,
      notes: notes || '',
      reference: reference || '',
      createdAt: createdAtOverride || new Date().toISOString()
    });
  };

  // Saldo tiap akun Kas/Bank (collection 'financial_accounts') — delta positif
  // = uang beneran masuk ke akun ini (setoran jamaah, top up deposit), delta
  // negatif = uang keluar dari akun ini (bayar vendor, biaya operasional).
  // Metode Bayar "Saldo Deposit" SENGAJA nggak lewat sini — itu cuma
  // mindahin saldo titipan customer, bukan uang baru yang masuk/keluar kas.
  // Tiap perubahan saldo juga dicatat ke 'account_mutations' biar ada
  // riwayat mutasi per akun buat rekonsiliasi manual sama rekening koran.
  const adjustAccountBalance = async (accountId, delta, meta = {}) => {
    if (!accountId || !delta) return;
    await updateDoc(doc(db, 'financial_accounts', accountId), { balance: increment(delta) });
    const acc = financialAccounts.find(a => a.id === accountId);
    await addDoc(collection(db, 'account_mutations'), {
      accountId,
      accountName: acc?.name || meta.accountName || '-',
      type: delta > 0 ? 'in' : 'out',
      amount: Math.abs(delta),
      description: meta.description || '-',
      reference: meta.reference || '',
      source: meta.source || '-',
      // sourceDocId = ID dokumen transaksi asal (payments_income/payments_vendor/
      // expenses_operational) — dipakai buat nemuin & ngapus/nyesuain baris ini
      // lagi kalau transaksinya diedit/dihapus, biar riwayat mutasi nggak
      // numpuk baris "koreksi" tiap ada perubahan.
      sourceDocId: meta.sourceDocId || '',
      createdAt: meta.date || new Date().toISOString()
    });
  };

  // Cek apakah transaksi ini (lewat account_mutations yang nempel ke
  // sourceDocId tertentu) udah "dicocokkan" (matched) ke salah satu baris
  // Rekonsiliasi Bank. Dipake buat NGEBLOK hapus/edit transaksi yang udah
  // direkon — biar link matchedMutationId di bank_statement_lines nggak
  // ujug-ujug nyantol ke mutasi yang udah kehapus/ganti nominal (baris
  // account_mutations SELALU dihapus+ditulis-ulang tiap ada hapus/edit,
  // nggak pernah di-updateDoc langsung — lihat catatan di
  // removeAccountMutationBySource). Staff harus lepas kecocokannya dulu
  // lewat Laporan Keuangan > Rekonsiliasi Bank, baru transaksi ini boleh
  // dihapus/diedit.
  const isAccountMutationReconciled = async (accountId, sourceDocIds) => {
    const ids = Array.from(new Set((Array.isArray(sourceDocIds) ? sourceDocIds : [sourceDocIds]).filter(Boolean)));
    if (!accountId || ids.length === 0) return false;
    const mutationIds = new Set();
    for (let i = 0; i < ids.length; i += 10) {
      const chunk = ids.slice(i, i + 10);
      const mutQ = query(collection(db, 'account_mutations'), where('accountId', '==', accountId), where('sourceDocId', 'in', chunk));
      const mutSnap = await getDocs(mutQ);
      mutSnap.docs.forEach(d => mutationIds.add(d.id));
    }
    if (mutationIds.size === 0) return false;
    const mutationIdList = Array.from(mutationIds);
    for (let i = 0; i < mutationIdList.length; i += 10) {
      const chunk = mutationIdList.slice(i, i + 10);
      const bslQ = query(collection(db, 'bank_statement_lines'), where('matchedMutationId', 'in', chunk), where('matchStatus', '==', 'matched'));
      const bslSnap = await getDocs(bslQ);
      if (!bslSnap.empty) return true;
    }
    return false;
  };

  const RECON_BLOCK_MSG = 'Transaksi ini sudah "dicocokkan" (rekonsiliasi) dengan salah satu baris mutasi bank. Lepas dulu kecocokannya lewat menu Laporan Keuangan > Rekonsiliasi Bank, baru transaksi ini bisa dihapus/diedit.';

  // Hapus baris account_mutations yang berasal dari SATU dokumen transaksi
  // (dicari lewat sourceDocId) — dipake pas transaksi asalnya dihapus, biar
  // riwayat mutasi ikutan hilang (bukan nambah baris "koreksi hapus").
  // Saldo akun tetap disesuaikan langsung (nggak nulis baris baru).
  const removeAccountMutationBySource = async (accountId, sourceDocId, delta) => {
    if (!accountId) return;
    if (delta) {
      await updateDoc(doc(db, 'financial_accounts', accountId), { balance: increment(delta) });
    }
    if (!sourceDocId) return;
    try {
      const q = query(collection(db, 'account_mutations'), where('accountId', '==', accountId), where('sourceDocId', '==', sourceDocId));
      const snap = await getDocs(q);
      await Promise.all(snap.docs.map(d => deleteDoc(d.ref)));
    } catch (err) {
      console.error('Gagal menghapus riwayat mutasi terkait:', err);
    }
  };

  // ============ Data Master Vendor (nama & kategori vendor + saldo deposit) ============

  const handleVendorMasterSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (!vendorMasterForm.name.trim()) {
      alert("Isi nama vendornya dulu.");
      return;
    }
    try {
      if (editingVendorMasterId) {
        await updateDoc(doc(db, 'vendors', editingVendorMasterId), {
          name: vendorMasterForm.name.trim(),
          category: vendorMasterForm.category
        });
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Vendor',
          targetLabel: vendorMasterForm.name.trim(),
          details: `Mengubah data vendor "${vendorMasterForm.name.trim()}" (kategori: ${vendorMasterForm.category})`
        });
      } else {
        await addDoc(collection(db, 'vendors'), {
          name: vendorMasterForm.name.trim(),
          category: vendorMasterForm.category,
          depositBalance: 0,
          createdAt: new Date().toISOString()
        });
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'create',
          module: 'Vendor',
          targetLabel: vendorMasterForm.name.trim(),
          details: `Menambahkan vendor baru "${vendorMasterForm.name.trim()}" (kategori: ${vendorMasterForm.category})`
        });
      }
      setShowVendorMasterModal(false);
      setEditingVendorMasterId(null);
      setVendorMasterForm({ name: '', category: vendorCategories[0] });
      fetchData();
    } catch (err) {
      alert("Gagal menyimpan data vendor: " + err.message);
    }
  };

  const handleEditVendorMaster = (v) => {
    setEditingVendorMasterId(v.id);
    setVendorMasterForm({ name: v.name || '', category: v.category || vendorCategories[0] });
    setShowVendorMasterModal(true);
  };

  const handleDeleteVendorMaster = async (v) => {
    if (blockIfNotFinanceRole()) return;
    // Jaga-jaga pertama: vendor yang masih ada saldo depositnya jangan bisa
    // kehapus gitu aja, biar jejak kreditnya nggak ilang.
    if (Number(v.depositBalance || 0) !== 0) {
      alert(`Vendor "${v.name}" masih punya saldo deposit Rp ${Number(v.depositBalance).toLocaleString('id-ID')}, jadi belum bisa dihapus.\n\nHabiskan dulu saldonya: pakai untuk bayar vendor, atau kalau vendor mentransfer balik uangnya, catat lewat tombol "Pengembalian Deposit ke Rekening Kantor" (ikon ↺ oranye). Jangan pakai Koreksi Manual untuk uang yang benar-benar kembali — saldo rekening & jurnalnya nggak ikut tercatat.`);
      return;
    }
    // 15 Des 2026: tagihan vendor yang belum lunas = Hutang Vendor yang masih
    // berjalan; kalau vendornya dihapus, tagihan itu jadi yatim.
    {
      const openBills = vendorBills.filter(b => b.vendorId === v.id && b.status !== 'paid');
      if (openBills.length > 0) {
        const sisa = openBills.reduce((acc, b) => acc + (Number(b.amount) || 0) - (Number(b.amountPaid) || 0), 0);
        alert(`Vendor "${v.name}" masih punya ${openBills.length} tagihan yang belum lunas (sisa Rp ${sisa.toLocaleString('id-ID')}). Lunasi atau hapus dulu tagihannya di tab Tagihan Vendor sebelum vendor ini dihapus.`);
        return;
      }
    }
    // Jaga-jaga kedua: walau saldonya 0, tetep diwanti-wanti kalau vendor
    // ini udah punya riwayat pembayaran — biar staff sadar riwayat itu
    // bakal jadi nggak nyambung ke vendor manapun lagi kalau dihapus.
    try {
      const vpQ = query(collection(db, 'payments_vendor'), where('vendorId', '==', v.id));
      const vpSnap = await getDocs(vpQ);
      if (!vpSnap.empty) {
        if (!confirm(`Vendor "${v.name}" udah punya ${vpSnap.size} riwayat pembayaran (saldo depositnya emang 0, tapi pernah dipakai). Riwayat itu nggak ikut kehapus, cuma jadi nggak nyambung ke vendor manapun lagi kalau vendor ini dihapus. Tetap hapus?`)) return;
      } else {
        if (!confirm(`Hapus vendor "${v.name}"?`)) return;
      }
      await deleteDoc(doc(db, 'vendors', v.id));
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Vendor',
        targetLabel: v.name,
        details: `Menghapus vendor "${v.name}"`
      });
      fetchData();
    } catch (err) {
      alert("Gagal menghapus vendor: " + err.message);
    }
  };

  // ============ Kelola Kategori Vendor (Tambah/Edit/Hapus) ============

  const openCategoryModal = () => {
    setCategoryDraft(vendorCategories.map((c, i) => ({ key: `existing-${i}`, original: c, value: c })));
    setNewCategoryText('');
    setShowCategoryModal(true);
  };

  const handleAddCategoryDraft = () => {
    const text = newCategoryText.trim();
    if (!text) return;
    const isDuplicate = categoryDraft.some(c => c.value.trim().toLowerCase() === text.toLowerCase());
    if (isDuplicate) {
      alert(`Kategori "${text}" udah ada di daftar.`);
      return;
    }
    setCategoryDraft(prev => [...prev, { key: `new-${Date.now()}`, original: null, value: text }]);
    setNewCategoryText('');
  };

  const handleRenameCategoryDraft = (key, value) => {
    setCategoryDraft(prev => prev.map(c => c.key === key ? { ...c, value } : c));
  };

  const handleRemoveCategoryDraft = (key) => {
    const target = categoryDraft.find(c => c.key === key);
    if (!target) return;
    if (target.original) {
      const usedCount = vendorsList.filter(v => v.category === target.original).length;
      if (usedCount > 0) {
        if (!confirm(`Kategori "${target.original}" masih dipakai oleh ${usedCount} vendor. Kalau dihapus dari daftar, vendor-vendor itu tetap tersimpan kategorinya (nggak ikut kehapus/kereset), cuma nggak muncul lagi di pilihan dropdown. Tetap hapus dari daftar?`)) return;
      }
    }
    setCategoryDraft(prev => prev.filter(c => c.key !== key));
  };

  const handleSaveCategories = async () => {
    const finalValues = categoryDraft.map(c => c.value.trim()).filter(Boolean);
    if (finalValues.length === 0) {
      alert("Minimal harus ada 1 kategori.");
      return;
    }
    const lowerSet = new Set();
    for (const v of finalValues) {
      const lower = v.toLowerCase();
      if (lowerSet.has(lower)) {
        alert(`Ada kategori yang namanya sama: "${v}". Gabungkan atau ganti dulu salah satunya.`);
        return;
      }
      lowerSet.add(lower);
    }

    setSavingCategories(true);
    try {
      // Rename: kategori lama yang namanya diubah (bukan yang baru ditambah)
      // ikut disesuaikan ke semua vendor yang masih pakai nama lama itu,
      // biar data vendor existing tetap konsisten sama daftar kategori terbaru.
      const renames = categoryDraft.filter(c => c.original && c.value.trim() && c.value.trim() !== c.original);
      for (const r of renames) {
        const affected = vendorsList.filter(v => v.category === r.original);
        await Promise.all(affected.map(v => updateDoc(doc(db, 'vendors', v.id), { category: r.value.trim() })));
      }

      await setDoc(doc(db, 'vendors', VENDOR_CATEGORY_CONFIG_ID), {
        isCategoryConfig: true,
        categories: finalValues,
        updatedAt: new Date().toISOString()
      });

      setVendorCategories(withBpihCategory(finalValues));
      setShowCategoryModal(false);
      await fetchData();
    } catch (err) {
      alert("Gagal menyimpan daftar kategori: " + err.message);
    }
    setSavingCategories(false);
  };

  // ============ Kelola Kategori Biaya Operasional (Tambah/Edit/Hapus) ============

  const openOpexCategoryModal = () => {
    setOpexCategoryDraft(operationalCategories.map((c, i) => ({ key: `existing-${i}`, original: c, value: c })));
    setNewOpexCategoryText('');
    setShowOpexCategoryModal(true);
  };

  const handleAddOpexCategoryDraft = () => {
    const text = newOpexCategoryText.trim();
    if (!text) return;
    const isDuplicate = opexCategoryDraft.some(c => c.value.trim().toLowerCase() === text.toLowerCase());
    if (isDuplicate) {
      alert(`Kategori "${text}" udah ada di daftar.`);
      return;
    }
    setOpexCategoryDraft(prev => [...prev, { key: `new-${Date.now()}`, original: null, value: text }]);
    setNewOpexCategoryText('');
  };

  const handleRenameOpexCategoryDraft = (key, value) => {
    setOpexCategoryDraft(prev => prev.map(c => c.key === key ? { ...c, value } : c));
  };

  const handleRemoveOpexCategoryDraft = (key) => {
    const target = opexCategoryDraft.find(c => c.key === key);
    if (!target) return;
    if (target.original) {
      const usedCount = operationalExpenses.filter(o => o.category === target.original).length;
      if (usedCount > 0) {
        if (!confirm(`Kategori "${target.original}" masih dipakai oleh ${usedCount} catatan biaya operasional. Kalau dihapus dari daftar, catatan-catatan itu tetap tersimpan kategorinya (nggak ikut kehapus/kereset), cuma nggak muncul lagi di pilihan dropdown. Tetap hapus dari daftar?`)) return;
      }
    }
    setOpexCategoryDraft(prev => prev.filter(c => c.key !== key));
  };

  const handleSaveOpexCategories = async () => {
    const finalValues = opexCategoryDraft.map(c => c.value.trim()).filter(Boolean);
    if (finalValues.length === 0) {
      alert("Minimal harus ada 1 kategori.");
      return;
    }
    const lowerSet = new Set();
    for (const v of finalValues) {
      const lower = v.toLowerCase();
      if (lowerSet.has(lower)) {
        alert(`Ada kategori yang namanya sama: "${v}". Gabungkan atau ganti dulu salah satunya.`);
        return;
      }
      lowerSet.add(lower);
    }

    setSavingOpexCategories(true);
    try {
      // Rename: kategori lama yang namanya diubah (bukan yang baru ditambah)
      // ikut disesuaikan ke semua catatan biaya operasional yang masih pakai
      // nama lama itu, biar data existing tetap konsisten sama daftar terbaru.
      const renames = opexCategoryDraft.filter(c => c.original && c.value.trim() && c.value.trim() !== c.original);
      for (const r of renames) {
        const affected = operationalExpenses.filter(o => o.category === r.original && o.source !== MDR_EXPENSE_SOURCE);
        await Promise.all(affected.map(o => updateDoc(doc(db, 'expenses_operational', o.id), { category: r.value.trim() })));
      }

      await setDoc(doc(db, 'expenses_operational', OPEX_CATEGORY_CONFIG_ID), {
        isCategoryConfig: true,
        categories: finalValues,
        updatedAt: new Date().toISOString()
      });

      setOperationalCategories(finalValues);
      setShowOpexCategoryModal(false);
      await fetchData();
    } catch (err) {
      alert("Gagal menyimpan daftar kategori: " + err.message);
    }
    setSavingOpexCategories(false);
  };

  // ============ Konversi DP Vendor batal (nggak hangus) -> Saldo Deposit Vendor ============

  const handleOpenConvertModal = (vp) => {
    if (vp.convertedToDeposit) {
      alert("Transaksi ini udah pernah dikonversi ke Saldo Deposit sebelumnya.");
      return;
    }
    const matchedVendor = vendorsList.find(v => v.name === vp.vendorName);
    setConvertingPayment(vp);
    setConvertForm({
      vendorId: matchedVendor?.id || '',
      amount: vp.amount,
      notes: `Konversi DP batal - ${vp.category} (${vp.packageName || '-'})`,
      selisihAccount: 'hpp'
    });
    setShowConvertDepositModal(true);
  };

  const handleConvertSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (!convertForm.vendorId) {
      alert("Pilih vendor tujuan saldo depositnya dulu.");
      return;
    }
    const originalAmount = Number(convertingPayment?.amount || 0);
    const amountVal = Number(convertForm.amount || 0);
    if (amountVal <= 0) {
      alert("Isi nominal yang valid (lebih dari 0).");
      return;
    }
    if (amountVal > originalAmount) {
      alert(`Nominal yang di-roll-over (Rp ${amountVal.toLocaleString('id-ID')}) nggak boleh lebih besar dari pembayaran aslinya (Rp ${originalAmount.toLocaleString('id-ID')}).`);
      return;
    }
    const selisihVal = originalAmount - amountVal;
    try {
      const vendor = vendorsList.find(v => v.id === convertForm.vendorId);
      const nowIso = new Date().toISOString();
      // CATATAN: konversi ini SENGAJA nggak nyentuh saldo akun Kas/Bank —
      // uang DP-nya emang udah beneran keluar dari kas pas dibayar dulu.
      // Konversi cuma nyatet bahwa vendor sekarang "berutang" jasa senilai
      // segini ke kita, yang bisa dipakai lagi buat booking berikutnya.
      await adjustVendorDepositBalance(
        convertForm.vendorId,
        vendor?.name || '-',
        amountVal,
        'refund_conversion',
        convertForm.notes,
        convertingPayment?.packageName || convertingPayment?.category || '',
        nowIso
      );
      // Jurnal: keluarkan nominal ASLI dari Biaya Dibayar Dimuka (paket yang
      // batal ini nggak lagi "berhutang" biaya itu) — porsi yang di-roll-over
      // pindah jadi aset Piutang Deposit Vendor (bisa dipakai lagi), sisanya
      // (selisih, kalau ada) LANGSUNG diakui sebagai beban sekarang, bukan
      // nunggu paketnya "Akui Pendapatan" (soalnya kreditnya emang udah
      // nggak balik lagi ke paket yang batal itu).
      await postVendorDepositConversion({
        paymentId: convertingPayment.id, vendorName: convertingPayment?.vendorName,
        packageName: convertingPayment?.packageName, originalAmount, rolloverAmount: amountVal,
        selisihAccount: convertForm.selisihAccount, date: nowIso,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal konversi DP vendor:', err);
        alert(`Konversi ke Saldo Deposit Vendor berhasil, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar/Laba Rugi) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance, atau tambahkan Jurnal Manual di Laporan Keuangan → Jurnal Umum.`);
      });
      await updateDoc(doc(db, 'payments_vendor', convertingPayment.id), {
        convertedToDeposit: true,
        convertedAmount: amountVal,
        convertedSelisihAmount: selisihVal,
        convertedSelisihAccount: convertForm.selisihAccount,
        convertedToVendorId: convertForm.vendorId,
        convertedAt: nowIso
      });
      setShowConvertDepositModal(false);
      setConvertingPayment(null);
      setConvertForm({ vendorId: '', amount: '', notes: '', selisihAccount: 'hpp' });
      fetchData();
    } catch (err) {
      alert("Gagal mengonversi ke Saldo Deposit: " + err.message);
    }
  };

  // ============ Koreksi Invoice Vendor (kelebihan bayar -> Saldo Deposit, paket TETAP JALAN) ============

  const handleOpenInvoiceCorrectionModal = (vp) => {
    if (vp.convertedToDeposit) {
      alert("Transaksi ini udah pernah dikonversi ke Saldo Deposit (DP batal). Nggak bisa dikoreksi invoice lagi.");
      return;
    }
    if (vp.invoiceCorrected) {
      alert(`Transaksi ini udah pernah dikoreksi invoicenya sebelumnya (dari Rp ${Number(vp.originalAmountBeforeCorrection || vp.amount).toLocaleString('id-ID')} jadi Rp ${Number(vp.correctedAmount).toLocaleString('id-ID')}). Kalau masih salah, koreksi lagi lewat Hapus + catat ulang, atau hubungi tim IT.`);
      return;
    }
    // Sama kayak blokir hapus pembayaran vendor — kalau paketnya omzet &
    // HPP-nya udah "Diakui" (masuk P&L final), HPP-nya udah dibekukan ke
    // Jurnal Umum pas momen itu. Koreksi invoice SETELAH itu nggak akan
    // kebawa balik ke angka yang udah dibekukan, malah bisa bikin akun
    // Biaya Dibayar Dimuka minus (karena udah kepindah abis ke HPP duluan).
    // Jadi diblok dulu, sama kayak alur "Batalkan Pengakuan" sebelum hapus.
    const recognizedPkg = findPackageForVendor(vp);
    if (recognizedPkg && recognizedPkg.revenueRecognized) {
      alert(`Invoice vendor ini tidak dapat dikoreksi karena paket "${recognizedPkg.name}" omzet & HPP-nya sudah "Diakui" dan sudah masuk Laporan P&L.\n\nBatalkan dulu pengakuan pendapatan paket ini lewat tombol "Batalkan Pengakuan" di Laporan Keuangan, baru invoice ini bisa dikoreksi.`);
      return;
    }
    setCorrectingPayment(vp);
    setInvoiceCorrectionForm({ newAmount: '', notes: `Koreksi invoice - ${vp.category} (${vp.packageName || '-'})` });
    setShowInvoiceCorrectionModal(true);
  };

  const handleInvoiceCorrectionSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    const originalAmount = Number(correctingPayment?.amount || 0);
    const newAmountVal = Number(invoiceCorrectionForm.newAmount || 0);
    if (newAmountVal <= 0) {
      alert("Isi nominal invoice yang sudah dikoreksi (lebih dari 0).");
      return;
    }
    if (newAmountVal >= originalAmount) {
      alert(`Nominal invoice baru (Rp ${newAmountVal.toLocaleString('id-ID')}) harus LEBIH KECIL dari nominal yang sudah dibayar (Rp ${originalAmount.toLocaleString('id-ID')}) — kalau nggak ada selisih, nggak perlu dikoreksi lewat sini.`);
      return;
    }
    const correctionAmount = originalAmount - newAmountVal;
    const matchedVendor = vendorsList.find(v => v.name === correctingPayment.vendorName || v.id === correctingPayment.vendorId);
    if (!matchedVendor) {
      alert("Vendor untuk transaksi ini nggak ketemu di Data Master Vendor — nggak bisa nentuin ke mana saldo depositnya harus masuk.");
      return;
    }
    setSavingInvoiceCorrection(true);
    try {
      const nowIso = new Date().toISOString();
      // CATATAN: sama kayak Konversi DP Batal, ini SENGAJA nggak nyentuh
      // saldo Kas/Bank — uangnya emang udah beneran keluar full (nominal
      // asli) pas dibayar dulu. Koreksi ini cuma mindahin STATUS sebagian
      // dari nominal itu: dari "nempel ke paket ini" jadi "kredit ke vendor
      // buat dipakai lagi". Nominal yang TETEP nempel ke paket (newAmountVal)
      // TIDAK disentuh sama sekali di sini — dia tetep ngalir normal lewat
      // "Akui Pendapatan" nanti.
      await adjustVendorDepositBalance(
        matchedVendor.id, matchedVendor.name, correctionAmount,
        'invoice_correction', invoiceCorrectionForm.notes,
        correctingPayment?.packageName || correctingPayment?.category || '', nowIso
      );
      await postVendorInvoiceCorrection({
        paymentId: correctingPayment.id, vendorName: correctingPayment?.vendorName,
        packageName: correctingPayment?.packageName, correctionAmount, date: nowIso,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal koreksi invoice vendor:', err);
        alert(`Koreksi invoice berhasil & Saldo Deposit Vendor udah nambah, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance, atau tambahkan Jurnal Manual di Laporan Keuangan → Jurnal Umum.`);
      });
      await updateDoc(doc(db, 'payments_vendor', correctingPayment.id), {
        invoiceCorrected: true,
        originalAmountBeforeCorrection: originalAmount,
        correctedAmount: newAmountVal,
        invoiceCorrectionAmount: correctionAmount,
        invoiceCorrectionNotes: invoiceCorrectionForm.notes,
        invoiceCorrectedToVendorId: matchedVendor.id,
        invoiceCorrectedAt: nowIso
      });
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Pembayaran Vendor',
        targetLabel: correctingPayment.vendorName || correctingPayment.category,
        details: `Koreksi invoice vendor "${correctingPayment.vendorName || '-'}" (${correctingPayment.packageName || '-'}) dari Rp ${originalAmount.toLocaleString('id-ID')} jadi Rp ${newAmountVal.toLocaleString('id-ID')} — selisih Rp ${correctionAmount.toLocaleString('id-ID')} masuk Saldo Deposit Vendor "${matchedVendor.name}"`
      });
      setShowInvoiceCorrectionModal(false);
      setCorrectingPayment(null);
      setInvoiceCorrectionForm({ newAmount: '', notes: '' });
      fetchData();
    } catch (err) {
      alert("Gagal menyimpan koreksi invoice vendor: " + err.message);
    } finally {
      setSavingInvoiceCorrection(false);
    }
  };

  const handleOpenVendorDepositAdjust = (v) => {
    setAdjustingVendor(v);
    setVendorAdjustForm({ amount: '', notes: 'Saldo awal (migrasi data lama)' });
    setShowVendorDepositAdjustModal(true);
  };

  // Tambah/koreksi saldo deposit vendor secara manual — dipakai buat input
  // saldo yang udah ada dari sebelum sistem ini dipakai, atau koreksi lain
  // di luar alur konversi DP batal. Nominal boleh negatif buat ngoreksi
  // turun (misal salah input kelebihan sebelumnya).
  const handleVendorDepositAdjustSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    const deltaVal = Number(vendorAdjustForm.amount || 0);
    if (deltaVal === 0) {
      alert("Isi nominal yang valid (bukan 0). Isi negatif kalau mau mengoreksi turun.");
      return;
    }
    if (deltaVal < 0 && Math.abs(deltaVal) > Number(adjustingVendor.depositBalance || 0)) {
      alert(`Saldo deposit vendor "${adjustingVendor.name}" cuma Rp ${Number(adjustingVendor.depositBalance || 0).toLocaleString('id-ID')}, nggak bisa dikoreksi turun lebih dari itu.`);
      return;
    }
    try {
      await adjustVendorDepositBalance(
        adjustingVendor.id,
        adjustingVendor.name,
        deltaVal,
        'manual_adjustment',
        vendorAdjustForm.notes,
        '',
        new Date().toISOString()
      );
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Vendor',
        targetLabel: adjustingVendor.name,
        details: `Menyesuaikan saldo deposit vendor "${adjustingVendor.name}" sebesar Rp ${deltaVal.toLocaleString('id-ID')} (${vendorAdjustForm.notes || '-'})`
      });
      setShowVendorDepositAdjustModal(false);
      setAdjustingVendor(null);
      setVendorAdjustForm({ amount: '', notes: 'Saldo awal (migrasi data lama)' });
      fetchData();
    } catch (err) {
      alert("Gagal menyesuaikan saldo deposit vendor: " + err.message);
    }
  };

  // ============ Top Up Deposit Vendor (DP ke vendor, belum ada keberangkatan) ============
  // =========================================================================
  // PENGEMBALIAN DEPOSIT VENDOR KE REKENING KANTOR (15 Des 2026)
  // Kebalikan Top Up: vendor mentransfer balik sisa deposit.
  //  - saldo deposit vendor  -= diterima + potongan (transaction, dicek cukup)
  //  - saldo rekening        += diterima  (+ Riwayat Mutasi 'in')
  //  - jurnal: Dr Kas & Bank (diterima) + Dr 5301 (potongan), Cr 1301
  //  - riwayat deposit vendor: type 'vendor_refund', amount negatif
  // Hapus (salah input) membalik semuanya; diblok kalau mutasinya sudah
  // dicocokkan di Rekonsiliasi Bank.
  // =========================================================================
  const handleOpenVendorRefund = (v) => {
    setVendorRefundForm({ ...emptyVendorRefundForm(), vendorId: v?.id || '' });
    setShowVendorRefundModal(true);
  };

  const handleVendorRefundSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (savingVendorRefund) return;
    const vendor = vendorsList.find(v => v.id === vendorRefundForm.vendorId);
    if (!vendor) { alert('Pilih vendornya dulu.'); return; }
    const received = Math.round(Number(vendorRefundForm.receivedAmount) || 0);
    const deduction = Math.round(Number(vendorRefundForm.deductionAmount) || 0);
    if (received <= 0) { alert('Isi nominal yang diterima di rekening (lebih dari 0).'); return; }
    if (deduction < 0) { alert('Potongan nggak boleh minus.'); return; }
    if (!vendorRefundForm.accountId) { alert('Pilih rekening kantor yang menerima pengembalian ini.'); return; }
    const gross = received + deduction;
    const account = financialAccounts.find(a => a.id === vendorRefundForm.accountId);
    setSavingVendorRefund(true);
    try {
      const dateResolved = resolvePaymentCreatedAt(vendorRefundForm.date);
      const ledgerDocId = `vrefund_${vendor.id}_${Date.now()}`;
      // 1. Saldo deposit vendor turun + catat riwayat (atomik, cek saldo cukup)
      await runTransaction(db, async (tx) => {
        const vendorRef = doc(db, 'vendors', vendor.id);
        const vSnap = await tx.get(vendorRef);
        const current = Number(vSnap.exists() ? vSnap.data().depositBalance : 0) || 0;
        if (gross > current + 0.5) {
          throw new Error(`Saldo deposit vendor "${vendor.name}" cuma Rp ${Math.round(current).toLocaleString('id-ID')}, lebih kecil dari pengembalian + potongan (Rp ${gross.toLocaleString('id-ID')}).`);
        }
        tx.update(vendorRef, { depositBalance: current - gross });
        tx.set(doc(db, 'vendor_deposit_ledger', ledgerDocId), {
          vendorId: vendor.id,
          vendorName: vendor.name || '-',
          type: 'vendor_refund',
          amount: -gross,
          receivedAmount: received,
          deductionAmount: deduction,
          notes: vendorRefundForm.notes || '',
          reference: `Masuk ke ${account?.name || '-'}${deduction > 0 ? `, potongan Rp ${deduction.toLocaleString('id-ID')}` : ''}`,
          accountId: vendorRefundForm.accountId,
          accountName: account?.name || '',
          createdAt: dateResolved
        });
      });
      // 2. Rekening kantor bertambah + Riwayat Mutasi
      await adjustAccountBalance(vendorRefundForm.accountId, received, {
        description: `Pengembalian Deposit Vendor - ${vendor.name}`,
        reference: vendor.name,
        source: 'vendor_deposit_refund',
        date: dateResolved,
        sourceDocId: ledgerDocId
      });
      // 3. Jurnal
      await postVendorDepositRefund({
        sourceDocId: ledgerDocId, vendorName: vendor.name,
        receivedAmount: received, deductionAmount: deduction,
        accountId: vendorRefundForm.accountId, accountName: account?.name || '',
        date: dateResolved,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal pengembalian deposit vendor:', err);
        alert(`Pengembalian tersimpan & saldo rekening sudah bertambah, TAPI jurnalnya GAGAL diposting (${err.message}). Hapus transaksi ini di Riwayat Deposit Vendor lalu catat ulang, atau lapor ke tim IT.`);
      });
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'create',
        module: 'Vendor',
        targetLabel: vendor.name,
        details: `Pengembalian Deposit Vendor "${vendor.name}" Rp ${received.toLocaleString('id-ID')} masuk ke ${account?.name || '-'}${deduction > 0 ? `, potongan vendor Rp ${deduction.toLocaleString('id-ID')}` : ''}`
      });
      setShowVendorRefundModal(false);
      fetchData();
    } catch (err) {
      alert('Gagal mencatat Pengembalian Deposit Vendor: ' + err.message);
    } finally {
      setSavingVendorRefund(false);
    }
  };

  const handleDeleteVendorRefund = async (entry) => {
    if (blockIfNotFinanceRole()) return;
    if (entry?.type !== 'vendor_refund') return;
    if (deletingVendorRefundId) return;
    if (entry.accountId && await isAccountMutationReconciled(entry.accountId, [entry.id])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const received = Math.round(Number(entry.receivedAmount) || 0);
    const gross = Math.abs(Math.round(Number(entry.amount) || 0));
    if (!confirm(`Hapus Pengembalian Deposit Vendor Rp ${received.toLocaleString('id-ID')} dari "${entry.vendorName}"?\n\nSaldo deposit vendor akan kembali bertambah Rp ${gross.toLocaleString('id-ID')}, saldo ${entry.accountName || 'rekening'} berkurang Rp ${received.toLocaleString('id-ID')}, dan jurnalnya dihapus.`)) return;
    setDeletingVendorRefundId(entry.id);
    try {
      await runTransaction(db, async (tx) => {
        const ledgerRef = doc(db, 'vendor_deposit_ledger', entry.id);
        const vendorRef = doc(db, 'vendors', entry.vendorId);
        const [ledgerSnap, vendorSnap] = await Promise.all([tx.get(ledgerRef), tx.get(vendorRef)]);
        if (!ledgerSnap.exists()) throw new Error('Transaksi ini sudah terhapus (mungkin diklik dua kali). Refresh halaman buat lihat kondisi terbaru.');
        const g = Math.abs(Math.round(Number(ledgerSnap.data().amount) || 0));
        const current = Number(vendorSnap.exists() ? vendorSnap.data().depositBalance : 0) || 0;
        tx.update(vendorRef, { depositBalance: current + g });
        tx.delete(ledgerRef);
      });
      const problems = [];
      if (entry.accountId) {
        try {
          const snap = await getDocs(query(collection(db, 'account_mutations'), where('accountId', '==', entry.accountId), where('sourceDocId', '==', entry.id)));
          const mutSum = snap.docs.reduce((acc, d) => acc + (Number(d.data().amount) || 0), 0);
          await removeAccountMutationBySource(entry.accountId, entry.id, -mutSum);
        } catch (err) { problems.push('mutasi/saldo rekening: ' + err.message); }
      }
      try { await deleteJournalEntriesBySource('vendor_deposit_refund', entry.id); }
      catch (err) { problems.push('jurnal: ' + err.message); }
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Vendor',
        targetLabel: entry.vendorName,
        details: `Menghapus Pengembalian Deposit Vendor "${entry.vendorName}" Rp ${received.toLocaleString('id-ID')}`
      });
      setVendorLedgerEntries(prev => prev.filter(x => x.id !== entry.id));
      setLedgerVendor(prev => prev ? { ...prev, depositBalance: Number(prev.depositBalance || 0) + gross } : prev);
      fetchData();
      if (problems.length > 0) {
        alert(`Transaksi sudah dihapus dan saldo deposit vendor dikembalikan, TAPI sebagian pembersihan gagal: ${problems.join(' | ')}. Cek Kas & Bank dan Jurnal Umum, lalu lapor ke tim IT.`);
      }
    } catch (err) {
      alert(err.message || 'Gagal menghapus Pengembalian Deposit Vendor.');
    } finally {
      setDeletingVendorRefundId(null);
    }
  };

  const handleOpenVendorTopup = (v) => {
    setVendorTopupForm({
      vendorId: v?.id || '', amount: '', adminFee: '', accountId: '', date: todayISODate(),
      notes: 'DP ke vendor (belum ditentukan keberangkatan)'
    });
    setShowVendorTopupModal(true);
  };

  const handleVendorTopupSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (savingVendorTopup) return;
    const vendor = vendorsList.find(v => v.id === vendorTopupForm.vendorId);
    if (!vendor) { alert("Pilih vendornya dulu."); return; }
    const amountVal = Number(vendorTopupForm.amount) || 0;
    if (amountVal <= 0) { alert("Isi nominal DP yang valid (lebih dari 0)."); return; }
    const feeVal = Number(vendorTopupForm.adminFee) || 0;
    if (feeVal < 0) { alert("Biaya admin nggak boleh minus."); return; }
    if (!vendorTopupForm.accountId) { alert("Pilih akun Kas/Bank yang dipakai bayar DP ini dulu."); return; }
    const account = financialAccounts.find(a => a.id === vendorTopupForm.accountId);
    setSavingVendorTopup(true);
    try {
      const dateResolved = resolvePaymentCreatedAt(vendorTopupForm.date);
      // ID ledger & ID biaya admin DIPAKSA deterministik, biar pas dihapus
      // mutasi bank + jurnalnya (sourceDocId sama) gampang ketemu.
      const ledgerDocId = `vtopup_${vendor.id}_${Date.now()}`;
      const feeExpenseId = `${ledgerDocId}_fee`;

      await updateDoc(doc(db, 'vendors', vendor.id), { depositBalance: increment(amountVal) });
      await setDoc(doc(db, 'vendor_deposit_ledger', ledgerDocId), {
        vendorId: vendor.id,
        vendorName: vendor.name || '-',
        type: 'vendor_topup',
        amount: amountVal,
        notes: vendorTopupForm.notes || '',
        reference: `Dibayar dari ${account?.name || '-'}`,
        accountId: vendorTopupForm.accountId,
        accountName: account?.name || '',
        adminFee: feeVal,
        createdAt: dateResolved
      });

      await adjustAccountBalance(vendorTopupForm.accountId, -amountVal, {
        description: `Top Up Deposit Vendor - ${vendor.name}`,
        reference: vendor.name,
        source: 'vendor_deposit_topup',
        date: dateResolved,
        sourceDocId: ledgerDocId
      });

      await postVendorDepositTopup({
        sourceDocId: ledgerDocId,
        vendorName: vendor.name,
        amount: amountVal,
        accountId: vendorTopupForm.accountId,
        accountName: account?.name || '',
        date: dateResolved,
        createdByUid: currentUser?.uid,
        createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal top up deposit vendor:', err);
        alert(`Top Up Deposit Vendor tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk transaksi ini belum akurat sampai dikoreksi, segera lapor ke tim IT/Finance.`);
      });

      if (feeVal > 0) {
        try {
          await setDoc(doc(db, 'expenses_operational', feeExpenseId), {
            category: ADMIN_FEE_CATEGORY,
            amount: feeVal,
            accountId: vendorTopupForm.accountId,
            accountName: account?.name || '',
            notes: `Biaya admin transfer DP ke vendor - ${vendor.name}`,
            expenseDate: vendorTopupForm.date || todayISODate(),
            relatedVendorTopupId: ledgerDocId,
            createdAt: dateResolved
          });
          await adjustAccountBalance(vendorTopupForm.accountId, -feeVal, {
            description: `${ADMIN_FEE_CATEGORY} - DP Vendor ${vendor.name}`,
            reference: vendor.name,
            source: 'operational_expense',
            date: dateResolved,
            sourceDocId: feeExpenseId
          });
          await postOperationalExpense({
            expenseId: feeExpenseId, category: ADMIN_FEE_CATEGORY, amount: feeVal,
            accountId: vendorTopupForm.accountId, accountName: account?.name || '',
            date: dateResolved,
            createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal biaya admin (top up vendor):', err);
            alert(`Biaya Admin Bank tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan untuk biaya admin ini belum akurat sampai dikoreksi, segera lapor ke tim IT/Finance.`);
          });
        } catch (feeErr) {
          console.error('Gagal mencatat biaya admin (top up vendor):', feeErr);
          alert(`Top Up Deposit tersimpan, TAPI Biaya Admin Bank (Rp ${feeVal.toLocaleString('id-ID')}) GAGAL ikut tercatat (${feeErr.message}). Catat manual lewat "+ Biaya Operasional Kantor" kalau ini beneran ada potongannya.`);
        }
      }

      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'create',
        module: 'Vendor',
        targetLabel: vendor.name,
        details: `Top Up Deposit Vendor "${vendor.name}" Rp ${amountVal.toLocaleString('id-ID')} dari ${account?.name || '-'}${feeVal > 0 ? ` + Biaya Admin Bank Rp ${feeVal.toLocaleString('id-ID')}` : ''}`
      });
      setShowVendorTopupModal(false);
      fetchData();
    } catch (err) {
      alert("Gagal mencatat Top Up Deposit Vendor: " + err.message);
    } finally {
      setSavingVendorTopup(false);
    }
  };

  // Hapus 1 baris Top Up Deposit Vendor dari Riwayat — balikin semuanya:
  // saldo deposit vendor, saldo & mutasi Kas/Bank, jurnal, dan biaya admin.
  // Langkah penjaga (saldo vendor + hapus ledger) dijalankan ATOMIK lewat
  // transaction duluan, baru bersih-bersih sisanya. Nominal yang dikembalikan
  // ke bank dihitung dari mutasi yang BENERAN ada (bukan dari angka di ledger),
  // jadi kalau dulu biaya admin gagal tercatat, bank nggak kelebihan saldo.
  const handleDeleteVendorTopup = async (entry) => {
    if (blockIfNotFinanceRole()) return;
    if (entry?.type !== 'vendor_topup') return;
    if (deletingTopupId) return;
    const feeExpenseId = `${entry.id}_fee`;
    if (entry.accountId && await isAccountMutationReconciled(entry.accountId, [entry.id, feeExpenseId])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    if (!confirm(`Hapus Top Up Deposit Vendor Rp ${(Number(entry.amount) || 0).toLocaleString('id-ID')}${Number(entry.adminFee) > 0 ? ` (+ biaya admin Rp ${Number(entry.adminFee).toLocaleString('id-ID')})` : ''}? Saldo deposit vendor dikurangi dan uang dikembalikan ke saldo akun Kas/Bank.`)) return;
    setDeletingTopupId(entry.id);
    try {
      let amountVal = 0;
      await runTransaction(db, async (tx) => {
        const ledgerRef = doc(db, 'vendor_deposit_ledger', entry.id);
        const vendorRef = doc(db, 'vendors', entry.vendorId);
        const [ledgerSnap, vendorSnap] = await Promise.all([tx.get(ledgerRef), tx.get(vendorRef)]);
        if (!ledgerSnap.exists()) {
          throw new Error('Top up ini sudah terhapus (mungkin diklik dua kali). Refresh halaman buat lihat kondisi terbaru.');
        }
        amountVal = Number(ledgerSnap.data().amount) || 0;
        const currentBalance = Number(vendorSnap.exists() ? vendorSnap.data().depositBalance : 0) || 0;
        if (currentBalance < amountVal) {
          throw new Error(`Saldo deposit vendor sekarang cuma Rp ${currentBalance.toLocaleString('id-ID')}, lebih kecil dari top up ini (Rp ${amountVal.toLocaleString('id-ID')}). Sebagian sudah dipakai bayar vendor, jadi top up ini nggak bisa dihapus. Batalkan dulu pembayaran vendor yang memakai saldo ini.`);
        }
        tx.update(vendorRef, { depositBalance: currentBalance - amountVal });
        tx.delete(ledgerRef);
      });

      // Hitung uang yang beneran perlu dikembalikan ke bank dari mutasi yang ada.
      const sumMutations = async (accId, srcId) => {
        const snap = await getDocs(query(collection(db, 'account_mutations'), where('accountId', '==', accId), where('sourceDocId', '==', srcId)));
        return snap.docs.reduce((acc, d) => acc + (Number(d.data().amount) || 0), 0);
      };
      const problems = [];
      if (entry.accountId) {
        try {
          const mainDelta = await sumMutations(entry.accountId, entry.id);
          await removeAccountMutationBySource(entry.accountId, entry.id, mainDelta);
        } catch (err) { problems.push('mutasi/saldo bank top up: ' + err.message); }
      }
      try { await deleteJournalEntriesBySource('vendor_deposit_topup', entry.id); }
      catch (err) { problems.push('jurnal top up: ' + err.message); }
      try {
        if (entry.accountId) {
          const feeDelta = await sumMutations(entry.accountId, feeExpenseId);
          await removeAccountMutationBySource(entry.accountId, feeExpenseId, feeDelta);
        }
        await deleteDoc(doc(db, 'expenses_operational', feeExpenseId));
        await deleteJournalEntriesBySource('operational_expense', feeExpenseId);
      } catch (err) { problems.push('biaya admin: ' + err.message); }

      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Vendor',
        targetLabel: entry.vendorName,
        details: `Menghapus Top Up Deposit Vendor "${entry.vendorName}" Rp ${amountVal.toLocaleString('id-ID')}`
      });
      setVendorLedgerEntries(prev => prev.filter(x => x.id !== entry.id));
      setLedgerVendor(prev => prev ? { ...prev, depositBalance: Number(prev.depositBalance || 0) - amountVal } : prev);
      fetchData();
      if (problems.length > 0) {
        alert(`Top up sudah dihapus dan saldo vendor dikurangi, TAPI sebagian pembersihan gagal: ${problems.join(' | ')}. Cek Kas & Bank, Jurnal Umum, dan Biaya Operasional, lalu lapor ke tim IT/Finance.`);
      }
    } catch (err) {
      alert(err.message || "Gagal menghapus Top Up Deposit Vendor.");
    } finally {
      setDeletingTopupId(null);
    }
  };

  const handleDepositSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    const customer = jamaahList.find(j => j.id === depositForm.customerId);
    if (!customer) {
      alert("Pilih Pemesan/Customer dulu.");
      return;
    }
    const amountVal = Number(depositForm.amount || 0);
    if (amountVal <= 0) {
      alert("Isi nominal deposit yang valid (lebih dari 0).");
      return;
    }
    if (!depositForm.accountId) {
      alert("Pilih akun Kas/Bank yang nerima transferan ini dulu.");
      return;
    }
    if (savingDeposit) return; // cegah double-submit (double-klik/koneksi lambat)
    setSavingDeposit(true);
    try {
      const account = financialAccounts.find(a => a.id === depositForm.accountId);
      const isEdit = !!editingDepositId;
      // ID baris deposit_ledger DIPAKSA SAMA dengan sourceDocId account_mutations
      // & journal_entries (baru maupun edit) — lihat catatan di
      // applyDepositBalanceDeltaTransactional kenapa ini penting.
      const ledgerDocId = isEdit ? editingDepositId : `deposit_${customer.id}_${Date.now()}`;
      let netDelta = amountVal;
      if (isEdit) {
        const oldEntry = depositLedger.find(d => d.id === editingDepositId);
        if (oldEntry?.accountId && await isAccountMutationReconciled(oldEntry.accountId, [editingDepositId])) {
          alert(RECON_BLOCK_MSG);
          return;
        }
        netDelta = amountVal - (Number(oldEntry?.amount) || 0);
      }
      // Terapkan & validasi perubahan saldo deposit DULUAN (transaction ini
      // yang bisa nolak/throw kalau saldonya jadi minus) — SEBELUM nyentuh
      // mutasi Kas/Bank & jurnal, biar kalau ternyata ditolak, belum ada
      // efek lain yang kelanjur berubah setengah-setengah.
      await applyDepositBalanceDeltaTransactional(customer.id, netDelta, ledgerDocId, {
        customerId: customer.id,
        customerName: customer.fullName,
        type: 'topup',
        amount: amountVal,
        notes: depositForm.notes || '',
        bookingCode: '',
        createdAt: resolvePaymentCreatedAt(depositForm.date),
        accountId: depositForm.accountId,
        accountName: account?.name || ''
      });
      if (isEdit) {
        // Balikin efek lama ke Kas/Bank (saldo & baris mutasi lama) &
        // jurnal lama, baru diterapin efek baru di bawah — pola
        // delete+recreate sama kayak Edit Biaya Operasional.
        const oldEntry = depositLedger.find(d => d.id === editingDepositId);
        if (oldEntry?.accountId) {
          await removeAccountMutationBySource(oldEntry.accountId, editingDepositId, -(Number(oldEntry.amount) || 0));
        }
        await deleteJournalEntriesBySource('deposit_topup', editingDepositId);
      }
      await adjustAccountBalance(depositForm.accountId, amountVal, {
        description: `Titip Deposit - ${customer.fullName || '-'}${depositForm.notes ? ` (${depositForm.notes})` : ''}`,
        reference: customer.customerCode || customer.fullName || '',
        source: 'deposit_topup',
        date: resolvePaymentCreatedAt(depositForm.date),
        sourceDocId: ledgerDocId
      });
      await postDepositTopup({
        sourceDocId: ledgerDocId, jamaahName: customer.fullName, amount: amountVal,
        accountId: depositForm.accountId, accountName: account?.name || '',
        date: resolvePaymentCreatedAt(depositForm.date),
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal titip deposit:', err);
        alert(`Deposit tersimpan & saldo Kas/Bank sudah disesuaikan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: isEdit ? 'update' : 'create',
        module: 'Keuangan',
        targetLabel: customer.fullName,
        details: `${isEdit ? 'Mengedit' : 'Mencatat'} titip deposit "${customer.fullName}" sebesar Rp ${amountVal.toLocaleString('id-ID')}`
      });
      setShowDepositModal(false);
      setEditingDepositId(null);
      setDepositForm({ customerId: '', amount: '', accountId: '', notes: 'Titip Deposit (belum ada booking)', date: todayISODate() });
      fetchData();
    } catch (err) {
      alert("Gagal menyimpan deposit: " + err.message);
    } finally {
      setSavingDeposit(false);
    }
  };

  // Modal "Pengembalian Saldo Deposit" — KEBALIKAN dari handleDepositSubmit
  // di atas. Dipakai pas saldo deposit jamaah (misal hasil konversi refund
  // booking batal yang tadinya dipilih "jadi saldo deposit dulu", lihat
  // handleCancelSubmit/handleGroupCancelSubmit di BookingsModule.jsx) akhirnya
  // beneran mau ditransfer balik ke customer, bukan dipakai buat booking lain.
  // Nominalnya DIKURANGI dari saldo deposit jamaah DAN dari akun Kas/Bank
  // yang beneran dipakai transfer (uang KELUAR beneran, beda dari "dipakai
  // buat bayar setoran" yang cuma mindahin saldo tanpa nyentuh Kas/Bank).
  const handleWithdrawDepositSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    const customer = jamaahList.find(j => j.id === withdrawDepositForm.customerId);
    if (!customer) {
      alert("Pilih Pemesan/Customer dulu.");
      return;
    }
    const amountVal = Number(withdrawDepositForm.amount || 0);
    if (amountVal <= 0) {
      alert("Isi nominal pengembalian yang valid (lebih dari 0).");
      return;
    }
    const currentBalance = Number(customer.depositBalance || 0);
    // Kalau mode EDIT, saldo yang lagi kepake state React ini SUDAH kepotong
    // nominal LAMA baris ini — jadi buat validasi kasar di sisi client,
    // nominal lama itu ditambahin balik dulu biar nggak salah nolak edit
    // yang sebenernya valid (misal nominalnya mau dinaikin). Validasi FINAL
    // & akurat tetap dari saldo TERKINI di Firestore lewat transaction di
    // applyDepositBalanceDeltaTransactional — ini cuma buat kasih pesan
    // error cepat sebelum submit ke server.
    const oldEntryForCheck = editingWithdrawDepositId ? depositLedger.find(d => d.id === editingWithdrawDepositId) : null;
    const availableBalanceForCheck = currentBalance + Math.abs(Number(oldEntryForCheck?.amount) || 0);
    if (amountVal > availableBalanceForCheck) {
      alert(`Nominal pengembalian (Rp ${amountVal.toLocaleString('id-ID')}) nggak boleh lebih besar dari saldo deposit "${customer.fullName}" yang tersedia (Rp ${availableBalanceForCheck.toLocaleString('id-ID')}).`);
      return;
    }
    if (!withdrawDepositForm.accountId) {
      alert("Pilih akun Kas/Bank yang dipakai buat transfer balik ini dulu.");
      return;
    }
    if (savingWithdrawDeposit) return; // cegah double-submit (double-klik/koneksi lambat)
    setSavingWithdrawDeposit(true);
    try {
      const account = financialAccounts.find(a => a.id === withdrawDepositForm.accountId);
      const isEdit = !!editingWithdrawDepositId;
      const ledgerDocId = isEdit ? editingWithdrawDepositId : `deposit_withdraw_${customer.id}_${Date.now()}`;
      const newSignedAmount = -amountVal;
      let netDelta = newSignedAmount;
      if (isEdit) {
        const oldEntry = depositLedger.find(d => d.id === editingWithdrawDepositId);
        if (oldEntry?.accountId && await isAccountMutationReconciled(oldEntry.accountId, [editingWithdrawDepositId])) {
          alert(RECON_BLOCK_MSG);
          return;
        }
        netDelta = newSignedAmount - (Number(oldEntry?.amount) || 0);
      }
      // Saldo deposit jamaah berkurang — pakai transaction (bukan blind
      // increment) biar saldo tervalidasi ULANG dari data Firestore TERKINI
      // di dalam transaction, bukan cuma dari state React yang udah difetch
      // sebelumnya. Cegah saldo jadi minus kalau ada 2 device/tab narik
      // saldo jamaah yang sama nyaris bersamaan. Ini SENGAJA dijalankan
      // DULUAN (sebelum nyentuh mutasi Kas/Bank & jurnal lama) — lihat
      // catatan lengkap di applyDepositBalanceDeltaTransactional.
      await applyDepositBalanceDeltaTransactional(customer.id, netDelta, ledgerDocId, {
        customerId: customer.id,
        customerName: customer.fullName,
        type: 'withdrawal',
        amount: newSignedAmount,
        notes: withdrawDepositForm.notes || '',
        bookingCode: '',
        createdAt: resolvePaymentCreatedAt(withdrawDepositForm.date),
        accountId: withdrawDepositForm.accountId,
        accountName: account?.name || ''
      });
      // Uang BENERAN keluar dari akun Kas/Bank yang dipilih (beda dari
      // pemakaian saldo deposit buat bayar setoran, yang SENGAJA nggak
      // nyentuh Kas/Bank sama sekali — lihat catatan di adjustAccountBalance).
      await adjustAccountBalance(withdrawDepositForm.accountId, -amountVal, {
        description: `Pengembalian Saldo Deposit - ${customer.fullName || '-'}${withdrawDepositForm.notes ? ` (${withdrawDepositForm.notes})` : ''}`,
        reference: customer.customerCode || customer.fullName || '',
        source: 'deposit_withdrawal',
        date: resolvePaymentCreatedAt(withdrawDepositForm.date),
        sourceDocId: ledgerDocId
      });
      // Jurnal otomatis: debit Utang Deposit Jamaah (liability berkurang),
      // kredit Kas/Bank (kas keluar beneran) — kebalikan persis dari
      // postDepositTopup.
      await postDepositWithdrawal({
        sourceDocId: ledgerDocId, jamaahName: customer.fullName, amount: amountVal,
        accountId: withdrawDepositForm.accountId, accountName: account?.name || '',
        date: resolvePaymentCreatedAt(withdrawDepositForm.date),
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal pengembalian saldo deposit:', err);
        alert(`Saldo deposit & saldo Kas/Bank sudah disesuaikan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: isEdit ? 'update' : 'create',
        module: 'Keuangan',
        targetLabel: customer.fullName,
        details: `${isEdit ? 'Mengedit' : 'Mencatat'} pengembalian saldo deposit "${customer.fullName}" sebesar Rp ${amountVal.toLocaleString('id-ID')} ditransfer via ${account?.name || '-'} (${withdrawDepositForm.notes || '-'})`
      });
      setShowWithdrawDepositModal(false);
      setEditingWithdrawDepositId(null);
      setWithdrawDepositForm({ customerId: '', amount: '', accountId: '', notes: 'Pengembalian saldo deposit (transfer balik ke jamaah)', date: todayISODate() });
      fetchData();
    } catch (err) {
      alert("Gagal mencatat pengembalian saldo deposit: " + err.message);
    } finally {
      setSavingWithdrawDeposit(false);
    }
  };

  // Buka modal Titip Deposit / Pengembalian Saldo Deposit yang SUDAH ADA
  // dalam mode edit — cuma buat 2 tipe baris itu (`topup`/`withdrawal`),
  // baris lain di Riwayat Deposit Jamaah (`usage`, `refund_conversion`, dst)
  // itu efek SAMPING dari transaksi lain (bayar setoran, batal booking) dan
  // sengaja nggak bisa diedit dari sini — koreksinya lewat transaksi
  // asalnya masing-masing. Customer/Pemesan-nya SENGAJA nggak bisa diganti
  // lewat edit (kalau salah pilih orangnya, hapus & catat ulang) — sama
  // kayak aturan ganti Metode Bayar di edit pembayaran booking.
  const handleEditDepositLedgerEntry = (entry) => {
    const commonFields = {
      customerId: entry.customerId,
      amount: String(Math.abs(Number(entry.amount) || 0)),
      accountId: entry.accountId || '',
      notes: entry.notes || '',
      date: (entry.createdAt || '').slice(0, 10) || todayISODate()
    };
    if (entry.type === 'topup') {
      setEditingDepositId(entry.id);
      setDepositForm(commonFields);
      setShowDepositModal(true);
    } else if (entry.type === 'withdrawal') {
      setEditingWithdrawDepositId(entry.id);
      setWithdrawDepositForm(commonFields);
      setShowWithdrawDepositModal(true);
    } else {
      alert('Baris ini otomatis tercatat dari transaksi lain (pemakaian saldo deposit buat bayar setoran, konversi refund pembatalan, dll) — nggak bisa diedit langsung dari sini. Koreksi lewat transaksi asalnya.');
    }
  };

  const handleDeleteDepositLedgerEntry = async (entry) => {
    if (blockIfNotFinanceRole()) return;
    if (entry.type !== 'topup' && entry.type !== 'withdrawal') {
      alert('Baris ini otomatis tercatat dari transaksi lain (pemakaian saldo deposit buat bayar setoran, konversi refund pembatalan, dll) — nggak bisa dihapus langsung dari sini. Koreksi lewat transaksi asalnya.');
      return;
    }
    if (entry.accountId && await isAccountMutationReconciled(entry.accountId, [entry.id])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const label = entry.type === 'topup' ? 'titip deposit' : 'pengembalian saldo deposit';
    if (!confirm(`Yakin mau menghapus catatan ${label} "${entry.customerName}" senilai Rp ${Math.abs(Number(entry.amount) || 0).toLocaleString('id-ID')} ini? Saldo deposit jamaah & saldo Kas/Bank terkait bakal ikut disesuaikan balik.`)) return;
    try {
      // Sama kayak di handleDepositSubmit/handleWithdrawDepositSubmit — transaction
      // validasi saldo ini SENGAJA dijalankan DULUAN, sebelum nyentuh mutasi
      // Kas/Bank & jurnal lama (yang manggil fungsi "diam-diam" tanpa throw).
      // Kalau urutannya dibalik dan transaction ini gagal (misal saldo udah
      // kepake di tempat lain), mutasi & jurnal keburu ke-hapus duluan
      // padahal saldo depositnya gagal disesuaikan — sistem jadi nyangkut
      // setengah-setengah.
      await applyDepositBalanceDeltaTransactional(entry.customerId, -(Number(entry.amount) || 0), entry.id, null);
      if (entry.accountId) {
        await removeAccountMutationBySource(entry.accountId, entry.id, -(Number(entry.amount) || 0));
      }
      await deleteJournalEntriesBySource(entry.type === 'topup' ? 'deposit_topup' : 'deposit_withdrawal', entry.id);
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Keuangan',
        targetLabel: entry.customerName,
        details: `Menghapus catatan ${label} "${entry.customerName}" senilai Rp ${Math.abs(Number(entry.amount) || 0).toLocaleString('id-ID')}`
      });
      fetchData();
    } catch (err) {
      alert(`Gagal menghapus catatan ${label}: ` + err.message);
    }
  };

  // Tombol "Bayar" di baris Tagihan Vendor — buka form Catat Pembayaran
  // Vendor yang udah keisi vendor, tagihan, paket (kalau ada) & nominal sisa.
  const handleOpenPayBill = (bill) => {
    if (blockIfNotFinanceRole()) return;
    const sisa = Math.max(0, Number(bill.amount || 0) - Number(bill.amountPaid || 0));
    setVendorForm({
      packageId: bill.packageId || '',
      vendorId: bill.vendorId || '',
      vendorName: bill.vendorName || '',
      category: bill.category || vendorCategories[0],
      payMethod: 'Kas/Bank',
      amount: sisa ? String(sisa) : '',
      accountId: '',
      billId: bill.id,
      notes: `Bayar tagihan ${bill.billNumber ? 'No. ' + bill.billNumber : bill.category || ''}`.trim(),
      paymentDate: todayISODate(),
      adminFee: ''
    });
    setShowVendorModal(true);
  };

  const handleOpenAssignPackage = (vp) => {
    if (blockIfNotFinanceRole()) return;
    setAssignPkgPayment(vp);
    setAssignPkgId('');
  };

  const handleAssignPackageSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (!assignPkgPayment || savingAssignPkg) return;
    const pkg = packagesList.find(p => p.id === assignPkgId);
    if (!pkg) { alert("Pilih paket keberangkatannya dulu."); return; }
    if (pkg.revenueRecognized) {
      alert(`Paket "${pkg.name}" omzet & HPP-nya sudah "Diakui". Batalkan dulu pengakuan pendapatannya di Laporan Keuangan, baru tetapkan pembayaran ini ke paket itu.`);
      return;
    }
    setSavingAssignPkg(true);
    try {
      await updateDoc(doc(db, 'payments_vendor', assignPkgPayment.id), { packageId: pkg.id, packageName: pkg.name });
      // Tagihan terkait yang paketnya masih kosong ikut ditetapkan juga.
      if (assignPkgPayment.billId) {
        const linkedBill = vendorBills.find(b => b.id === assignPkgPayment.billId);
        if (linkedBill && !linkedBill.packageId) {
          await updateDoc(doc(db, 'vendor_bills', linkedBill.id), { packageId: pkg.id, packageName: pkg.name });
        }
      }
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'update', module: 'Pembayaran Vendor', targetLabel: assignPkgPayment.vendorName,
        details: `Menetapkan pembayaran vendor "${assignPkgPayment.vendorName}" (${assignPkgPayment.category}) senilai Rp ${Number(assignPkgPayment.amount).toLocaleString('id-ID')} ke paket "${pkg.name}".`
      });
      setAssignPkgPayment(null);
      fetchData();
    } catch (err) {
      alert("Gagal menetapkan paket: " + err.message);
    } finally {
      setSavingAssignPkg(false);
    }
  };

  const handleDeleteVendorPayment = async (vp) => {
    if (blockIfNotFinanceRole()) return;
    // Sama kayak hapus setoran jamaah — kalau paket terkait pembayaran vendor
    // ini omzet/HPP-nya udah "diakui" (masuk Laporan P&L), hapus DIBLOK dulu
    // biar angka yang udah dilaporkan nggak berubah diam-diam.
    const recognizedPkg = findPackageForVendor(vp);
    if (recognizedPkg && recognizedPkg.revenueRecognized) {
      alert(`Pembayaran vendor ini tidak dapat dihapus karena paket "${recognizedPkg.name}" omzet & HPP-nya sudah "Diakui" dan sudah masuk Laporan P&L.\n\nBatalkan dulu pengakuan pendapatan paket ini lewat tombol "Batalkan Pengakuan" di tab Riwayat Bayar Vendor/Laporan, baru pembayaran ini bisa dihapus/dikoreksi.`);
      return;
    }
    if (vp.accountId && await isAccountMutationReconciled(vp.accountId, [vp.id])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    if (vp.convertedToDeposit) {
      if (!confirm(`PERHATIAN: transaksi ini udah pernah dikonversi jadi Saldo Deposit Vendor (Rp ${Number(vp.convertedAmount || 0).toLocaleString('id-ID')}${vp.convertedSelisihAmount > 0 ? `, selisih Rp ${Number(vp.convertedSelisihAmount).toLocaleString('id-ID')} udah keakui sebagai beban` : ''}). Jurnal konversinya bakal ikut dihapus otomatis, TAPI saldo deposit vendor yang udah kebentuk (Rp ${Number(vp.convertedAmount || 0).toLocaleString('id-ID')}) TIDAK otomatis ditarik balik. Kalau emang mau dikoreksi, sesuaikan juga saldo deposit vendornya secara manual. Tetap lanjut hapus?`)) return;
    } else if (vp.invoiceCorrected) {
      if (!confirm(`PERHATIAN: transaksi ini udah pernah "Dikoreksi Invoice" (selisih Rp ${Number(vp.invoiceCorrectionAmount || 0).toLocaleString('id-ID')} udah masuk Saldo Deposit Vendor). Jurnal koreksinya bakal ikut dihapus otomatis, TAPI saldo deposit vendor yang udah kebentuk (Rp ${Number(vp.invoiceCorrectionAmount || 0).toLocaleString('id-ID')}) TIDAK otomatis ditarik balik. Kalau emang mau dikoreksi, sesuaikan juga saldo deposit vendornya secara manual. Tetap lanjut hapus?`)) return;
    } else {
      if (!confirm("Apakah Anda yakin ingin menghapus catatan pengeluaran vendor ini?")) return;
    }
    try {
      await deleteDoc(doc(db, 'payments_vendor', vp.id));
      if (vp.payMethod === 'Saldo Deposit Vendor' && vp.vendorId) {
        // Dibayar pakai Saldo Deposit Vendor (bukan potong Kas/Bank) — pas
        // dihapus, saldo depositnya dibalikin lagi ke vendor terkait.
        await adjustVendorDepositBalance(vp.vendorId, vp.vendorName, Number(vp.amount) || 0, 'usage_reversal', `Koreksi hapus - ${vp.category || '-'}`, vp.packageName || '');
      } else if (vp.accountId) {
        // Uangnya balik lagi ke saldo akun Kas/Bank yang tadinya kepotong, dan
        // baris mutasinya ikut hilang dari riwayat (bukan nambah baris "koreksi").
        await removeAccountMutationBySource(vp.accountId, vp.id, Number(vp.amount) || 0);
      }
      // Kalau pembayaran ini tadinya dilink ke Tagihan Vendor, kembaliin lagi
      // sisa tagihannya (amountPaid dikurangi, status dihitung ulang).
      if (vp.billId) {
        const linkedBill = vendorBills.find(b => b.id === vp.billId);
        if (linkedBill) {
          const revertedAmountPaid = Math.max(0, Number(linkedBill.amountPaid || 0) - (Number(vp.amount) || 0));
          const revertedStatus = revertedAmountPaid <= 0 ? 'unpaid' : (revertedAmountPaid >= Number(linkedBill.amount) - 1 ? 'paid' : 'partial');
          await updateDoc(doc(db, 'vendor_bills', vp.billId), { amountPaid: revertedAmountPaid, status: revertedStatus });
        }
      }
      await deleteJournalEntriesBySource('vendor_payment', vp.id);
      if (vp.convertedToDeposit) {
        // Ikut hapus jurnal konversi DP-batal-ke-deposit-nya juga (kalau
        // ada) — lihat postVendorDepositConversion di journal.js. Saldo
        // deposit vendor yang udah kebentuk TETAP nggak otomatis ditarik
        // balik (sama kayak sebelumnya), staf perlu koreksi manual sendiri.
        await deleteJournalEntriesBySource('vendor_deposit_conversion', vp.id);
      }
      if (vp.invoiceCorrected) {
        // Sama pola-nya kayak konversi DP batal di atas — ikut hapus jurnal
        // koreksi invoice-nya (lihat postVendorInvoiceCorrection di
        // journal.js), saldo deposit vendor yang udah kebentuk TETAP nggak
        // otomatis ditarik balik.
        await deleteJournalEntriesBySource('vendor_invoice_correction', vp.id);
      }
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Pembayaran Vendor',
        targetLabel: vp.vendorName || vp.category,
        details: `Menghapus catatan pembayaran vendor "${vp.vendorName || '-'}" (${vp.category || '-'}) senilai Rp ${Number(vp.amount || 0).toLocaleString('id-ID')}`
      });
      fetchData();
    } catch (err) {
      alert("Gagal menghapus pembayaran vendor: " + err.message);
    }
  };

  const handleDeleteOperationalExpense = async (op) => {
    if (blockIfNotFinanceRole()) return;
    if (op?.source === 'intercompany') {
      alert('Biaya ini dibuat otomatis dari Laporan Keuangan > Hutang Piutang Antar PT. Batalkan dari tab itu.');
      return;
    }
    if (op?.source === MDR_EXPENSE_SOURCE) {
      alert(MDR_BLOCK_MSG);
      return;
    }
    if (op.accountId && await isAccountMutationReconciled(op.accountId, [op.id])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    if (!confirm("Apakah Anda yakin ingin menghapus catatan biaya operasional ini?")) return;
    try {
      await deleteDoc(doc(db, 'expenses_operational', op.id));
      if (op.accountId) await removeAccountMutationBySource(op.accountId, op.id, Number(op.amount) || 0);
      await deleteJournalEntriesBySource('operational_expense', op.id);
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Pengeluaran Operasional',
        targetLabel: op.category,
        details: `Menghapus catatan biaya operasional "${op.category || '-'}" senilai Rp ${Number(op.amount || 0).toLocaleString('id-ID')}`
      });
      fetchData();
    } catch (err) {
      alert("Gagal menghapus biaya operasional: " + err.message);
    }
  };

  // Tahap default setoran: belum ada setoran -> DP Awal; sudah ada tapi
  // booking belum dp2Paid -> DP 2; selain itu Pelunasan.
  const computeDefaultStage = (bookingId) => {
    if (!bookingId) return 'DP Awal';
    const existing = transactions.filter(t => t.bookingId === bookingId);
    if (existing.length === 0) return 'DP Awal';
    const bk = bookingsList.find(b => b.id === bookingId);
    const flags = bk && bk.dp2Paid !== undefined ? { dp2Paid: !!bk.dp2Paid } : computeStageFlags(existing);
    return flags.dp2Paid ? 'Pelunasan' : 'DP 2';
  };

  const handleIncomeSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (incomeLockRef.current || savingIncome) return; // cegah double-submit (double-klik/koneksi lambat)
    incomeLockRef.current = true;
    setSavingIncome(true);
    try {
      // 9 Des 2026: setoran cuma dibagi ke peserta AKTIF — peserta yang sudah
      // batal / reschedule uangnya sudah diselesaikan lewat jurnal batal.
      const groupItems = bookingsList
        .filter(b => (b.groupBookingCode || b.bookingCode) === incomeForm.groupCode)
        .filter(b => (b.status || 'active') === 'active')
        .sort((a, b) => {
          if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
          return 0;
        });
      if (groupItems.length === 0) {
        alert(`Nggak ada peserta aktif di kode booking ${incomeForm.groupCode} (semua sudah batal / reschedule), jadi setoran nggak bisa dicatat ke sini.`);
        return;
      }
      {
        const recognized = await getRecognizedPackageFresh(groupItems.map(b => b.packageId));
        if (recognized) { alert(recognizedBlockMsg(recognized.name || recognized.id, 'Mencatat setoran')); return; }
      }

      const amountVal = Number(incomeForm.amount);
      const paxCount = groupItems.length;
      const incomeOrdererId = groupItems[0]?.ordererId;
      const incomeOrdererName = groupItems[0]?.ordererName;

      if (isPaymentDateBeforeBooking(incomeForm.date, groupItems[0]?.createdAt)) {
        const minDate = getBookingMinDate(groupItems[0]?.createdAt);
        alert(`Tanggal setoran nggak boleh sebelum tanggal pemesanan kode ${incomeForm.groupCode} dibuat (${minDate.split('-').reverse().join('/')}).`);
        return;
      }

      if (incomeForm.paymentMethod === 'Saldo Deposit') {
        const ordererData = jamaahList.find(j => j.id === incomeOrdererId);
        const currentBalance = Number(ordererData?.depositBalance || 0);
        if (amountVal > currentBalance) {
          alert(`Saldo Deposit Pemesan tidak cukup. Saldo saat ini: Rp ${currentBalance.toLocaleString('id-ID')}, dibutuhkan: Rp ${amountVal.toLocaleString('id-ID')}.`);
          return;
        }
      } else if (!incomeForm.accountId) {
        alert("Pilih akun Kas/Bank yang nerima setoran ini dulu.");
        return;
      } else {
        // Rekening beda PT dengan booking-nya → minta konfirmasi (30 Des 2026).
        const entityMsg = accountEntityMismatchMessage(entityOfBooking(groupItems[0]), financialAccounts.find(a => a.id === incomeForm.accountId));
        if (entityMsg && !window.confirm(entityMsg)) return;
      }
      const incomeAccount = financialAccounts.find(a => a.id === incomeForm.accountId);

      // Setoran dibagi rata ke semua pax dalam kode booking ini (sisa
      // pembagian jatuh ke pax pertama) — pola sama persis dengan setoran
      // grup di modul Booking & Manifest. Kalau kode booking ini cuma 1 pax,
      // ini otomatis jadi setoran biasa (nggak kesplit).
      const baseShare = Math.floor(amountVal / paxCount);
      const remainder = amountVal - (baseShare * paxCount);

      // Seluruh dokumen payments_income hasil split dari 1x submit ini
      // ditandai groupTransactionId yang sama, biar bisa digabung balik jadi
      // 1 baris transaksi pas ditampilkan (di sini maupun di modul Booking).
      const groupTransactionId = `gtx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const isGroup = paxCount > 1;

      // Dokumen payments_income pertama yang berhasil dibuat dari 1x submit
      // ini — dipakai jadi sourceDocId mutasi kas/bank pas transaksinya cuma
      // 1 pax (bukan grup), biar konsisten sama pola hapus yang sudah ada.
      let firstPayRefId = null;

      // Setoran (payments_income) + jurnal income_payment-nya sekarang
      // dibundel jadi SATU writeBatch atomik per pax — biar nggak ada lagi
      // skenario "setoran kesimpen tapi jurnalnya diam-diam gagal" (itu yang
      // bikin Piutang Jamaah di Neraca kegulung/selisih dari data live).
      // Kalau jurnal gagal dibuat (misal nggak balance), SELURUH setoran pax
      // itu (dan cuma pax itu) ikut batal, langsung ketahuan lewat alert —
      // bukan tersimpan diam-diam kayak pola `.catch(console.error)` lama.
      const incomeBatch = writeBatch(db);
      const paxWrites = []; // { item, paxShare, payRef }

      for (let i = 0; i < groupItems.length; i++) {
        const item = groupItems[i];
        const paxShare = baseShare + (i === 0 ? remainder : 0);
        if (paxShare <= 0) continue;

        const payRef = doc(collection(db, 'payments_income'));
        incomeBatch.set(payRef, {
          bookingId: item.id,
          bookingCode: item.bookingCode,
          jamaahName: item.jamaahName,
          packageId: item.packageId,
          packageName: item.packageName,
          amount: paxShare,
          paymentMethod: incomeForm.paymentMethod,
          ...(incomeForm.paymentMethod !== 'Saldo Deposit' ? { accountId: incomeForm.accountId, accountName: incomeAccount?.name || '' } : {}),
          notes: isGroup ? `${incomeForm.notes} (Grup ${incomeForm.groupCode})` : incomeForm.notes,
          createdAt: resolvePaymentCreatedAt(incomeForm.date),
          paymentStage: incomeForm.paymentStage || computeDefaultStage(item.id),
          ...(isGroup ? { groupTransactionId } : {})
        });
        if (!firstPayRefId) firstPayRefId = payRef.id;

        await postIncomePayment({
          paymentId: payRef.id, bookingCode: item.bookingCode, amount: paxShare,
          paymentMethod: incomeForm.paymentMethod, accountId: incomeForm.accountId, accountName: incomeAccount?.name || '',
          date: resolvePaymentCreatedAt(incomeForm.date),
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
          batch: incomeBatch
        });

        paxWrites.push({ item, paxShare, payRef });
      }

      if (paxWrites.length > 0) {
        try {
          await incomeBatch.commit();
        } catch (err) {
          alert(`Gagal mencatat setoran kode ${incomeForm.groupCode}: ${err.message}. Tidak ada data yang tersimpan (setoran & jurnal dibatalkan bersamaan) — silakan coba lagi.`);
          return;
        }
      }

      for (const { item } of paxWrites) {
        await syncBookingTotalPaid(item.id);
      }

      // Mutasi Kas/Bank dicatat SATU KALI per transaksi setoran asli (bukan
      // per pecahan pax) — biar "Riwayat Mutasi" persis sama jumlah uang yang
      // beneran masuk ke rekening, gampang direkonsiliasi sama mutasi bank
      // aslinya. Rincian per-peserta tetap ada, itu di payments_income.
      if (incomeForm.paymentMethod !== 'Saldo Deposit' && amountVal > 0 && firstPayRefId) {
        await adjustAccountBalance(incomeForm.accountId, amountVal, {
          description: isGroup
            ? `Setoran Grup ${incomeForm.groupCode} (${paxCount} peserta)`
            : `Setoran - ${groupItems[0]?.jamaahName || incomeForm.groupCode} (Kode ${incomeForm.groupCode})`,
          reference: incomeForm.groupCode,
          source: 'income_payment',
          date: resolvePaymentCreatedAt(incomeForm.date),
          sourceDocId: isGroup ? groupTransactionId : firstPayRefId
        });
      }

      if (incomeForm.paymentMethod === 'Saldo Deposit' && amountVal > 0) {
        await adjustDepositBalance(incomeOrdererId, incomeOrdererName, -amountVal, 'usage', `Bayar setoran kode booking ${incomeForm.groupCode}`, incomeForm.groupCode, resolvePaymentCreatedAt(incomeForm.date));
      }

      setShowIncomeModal(false);
      setIncomeForm({ groupCode: '', amount: '', paymentMethod: 'Transfer Bank', accountId: '', notes: 'DP Keberangkatan', date: new Date().toISOString().slice(0, 10) });
      fetchData();
    } catch (err) {
      alert("Gagal mencatat pembayaran: " + err.message);
    } finally {
      incomeLockRef.current = false;
      setSavingIncome(false);
    }
  };

  const handleDeleteIncomeRow = async (row) => {
    if (blockIfNotFinanceRole()) return;
    // Kalau paket terkait setoran ini omzetnya udah "diakui" (masuk Laporan
    // P&L periode tertentu), hapus setoran ini DIBLOK dulu — kalau nggak,
    // angka omset yang udah dilaporkan ke owner bisa berubah diam-diam tanpa
    // jejak. Staff harus "Batalkan Pengakuan Pendapatan" paket itu dulu
    // (modul Paket ini balik ke status Diterima/Dibayar Dimuka, keluar dari
    // P&L), baru boleh hapus/koreksi setorannya.
    const recognizedPkg = row.docs.map(d => findPackageForIncome(d)).find(pkg => pkg && pkg.revenueRecognized);
    if (recognizedPkg) {
      alert(`Setoran ini tidak dapat dihapus karena paket "${recognizedPkg.name}" omzetnya sudah "Diakui" dan sudah masuk Laporan P&L.\n\nBatalkan dulu pengakuan pendapatan paket ini lewat tombol "Batalkan Pengakuan" di tab Riwayat Setoran Jamaah/Laporan, baru setoran ini bisa dihapus/dikoreksi.`);
      return;
    }
    if (row.docs.some(d => d.isDepositConversion)) {
      alert('Baris "Pindah ke Deposit" sudah menambah Saldo Deposit pemesan, jadi nggak bisa dihapus dari sini. Koreksi saldonya lewat Riwayat Deposit Jamaah.');
      return;
    }
    if (row.docs.some(d => d.settlementStatus === 'settled')) {
      alert('Setoran EDC ini sudah di-settlement (uangnya sudah dicatat masuk rekening). Batalkan dulu settlement-nya lewat tab Settlement EDC, baru setoran ini bisa dihapus.');
      return;
    }
    {
      const reconAccountId = row.docs.find(d => d.accountId)?.accountId;
      const reconSourceIds = [...row.docs.map(d => d.id), row.docs.find(d => d.groupTransactionId)?.groupTransactionId];
      if (reconAccountId && await isAccountMutationReconciled(reconAccountId, reconSourceIds)) {
        alert(RECON_BLOCK_MSG);
        return;
      }
    }
    let confirmMsg = row.isMerged
      ? `Hapus transaksi setoran gabungan senilai Rp ${row.amount.toLocaleString('id-ID')} ini? Ini akan menghapus ${row.docs.length} catatan setoran split (per peserta) yang jadi bagiannya sekaligus.`
      : "Apakah Anda yakin ingin menghapus catatan transaksi setoran ini?";
    // Setoran yang dibayar pakai Saldo Deposit nggak punya accountId — saldo
    // Kas/Bank memang nggak perlu disesuaikan (uangnya emang bukan uang baru
    // masuk), TAPI saldo Deposit Pemesan yang udah kepotong pas setoran ini
    // dicatat SENGAJA nggak otomatis dibalikin di sini (lihat komentar di
    // bawah) — staff gampang lupa itu kalau nggak diingetin di titik ini.
    // Perbaikan audit 7 Des 2026 (#2): bagian yang dibayar pakai Saldo Deposit
    // sekarang DIKEMBALIKAN otomatis ke Saldo Deposit Pemesan masing-masing
    // (dulu cuma diperingatkan & harus dikoreksi manual, sering kelupaan).
    const depositDocs = row.docs.filter(d => d.paymentMethod === 'Saldo Deposit');
    const depositRestoreByOrderer = new Map();
    for (const d of depositDocs) {
      const bk = bookingsList.find(b => b.id === d.bookingId);
      if (!bk?.ordererId) {
        alert(`Sebagian setoran ini dibayar pakai Saldo Deposit, tapi booking ${d.bookingCode || bk?.bookingCode || '-'} nggak punya data Pemesan — saldo deposit nggak bisa dikembalikan otomatis. Isi dulu Pemesan di Edit Booking, atau hubungi tim IT/Finance.`);
        return;
      }
      const prev = depositRestoreByOrderer.get(bk.ordererId) || { name: bk.ordererName, amount: 0, code: bk.groupBookingCode || bk.bookingCode || d.bookingCode || '' };
      prev.amount += Number(d.amount) || 0;
      depositRestoreByOrderer.set(bk.ordererId, prev);
    }
    if (depositDocs.length > 0) {
      const depositTotal = depositDocs.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
      confirmMsg += `\n\nRp ${depositTotal.toLocaleString('id-ID')} dari transaksi ini dibayar pakai Saldo Deposit — nominal itu akan dikembalikan otomatis ke Saldo Deposit Pemesan.`;
    }
    if (!confirm(confirmMsg)) return;
    try {
      // Rekening dikredit NET (gross - potongan MDR EDC) saat setoran dicatat,
      // jadi yang dibalik juga NET. Data non-EDC mdrAmount = 0 -> sama dengan gross.
      // Setoran EDC yang masih "Menunggu Settlement" belum pernah masuk rekening -> net 0.
      const netOfDoc = (d) => d.settlementStatus === 'pending' ? 0 : (Number(d.amount) || 0) - (Number(d.mdrAmount) || 0);
      const rowNetAmount = row.docs.reduce((acc, d) => acc + netOfDoc(d), 0);
      await Promise.all(row.docs.map(d => deleteDoc(doc(db, 'payments_income', d.id))));
      for (const [ordererId, info] of depositRestoreByOrderer.entries()) {
        await adjustDepositBalance(ordererId, info.name, Math.round(info.amount), 'usage_reversal',
          `Setoran ${info.code} (dibayar pakai Saldo Deposit) dihapus — saldo dikembalikan`, info.code);
      }
      await Promise.all(row.docs.map(d => deleteJournalEntriesBySource('income_payment', d.id)));
      // Uang yang beneran masuk ke Kas/Bank dicatat SATU baris mutasi per
      // transaksi setoran asli (lihat handleIncomeSubmit) — jadi pas
      // transaksinya dihapus, baris mutasi itu juga cuma perlu dihapus SEKALI
      // (dicari lewat sourceDocId yang sama: groupTransactionId kalau
      // transaksinya grup, atau id doc pertama kalau bukan grup), bukan
      // per-pax kayak dulu. Saldo akun dikurangi sebesar total setorannya.
      // (doc yang dibayar pakai Saldo Deposit nggak punya accountId, jadi
      // otomatis dilewati — saldo deposit-nya juga sengaja nggak dibalikin di
      // sini, itu koreksi manual terpisah lewat modul Booking).
      const mutationAccountId = row.docs.find(d => d.accountId)?.accountId;
      if (mutationAccountId) {
        const mutationSourceDocId = row.isMerged
          ? (row.docs.find(d => d.groupTransactionId)?.groupTransactionId || row.docs[0]?.id)
          : row.docs[0]?.id;
        const mutQ = query(collection(db, 'account_mutations'), where('accountId', '==', mutationAccountId), where('sourceDocId', '==', mutationSourceDocId));
        const mutSnap = await getDocs(mutQ);
        if (mutSnap.docs.length > 0) {
          // Transaksi baru (pasca perbaikan) — cuma 1 baris mutasi buat
          // seluruh transaksi, hapus baris itu & kurangi saldo sekali.
          await Promise.all(mutSnap.docs.map(d => deleteDoc(d.ref)));
          await updateDoc(doc(db, 'financial_accounts', mutationAccountId), { balance: increment(-rowNetAmount) });
        } else {
          // Transaksi grup lama (dibuat sebelum perbaikan ini) — tiap
          // pecahan pax masih punya baris mutasinya sendiri-sendiri, jadi
          // dicari & dihapus satu-satu lewat id doc payments_income aslinya.
          await Promise.all(row.docs.map(d => d.accountId ? removeAccountMutationBySource(d.accountId, d.id, -netOfDoc(d)) : Promise.resolve()));
        }
      }
      // Bersihkan catatan biaya admin EDC (MDR) otomatis yang terkait setoran
      // ini. Cuma catatan — fee-nya sudah ada di jurnal setoran (sudah dihapus
      // di atas), jadi TIDAK ada pergerakan saldo/jurnal di sini.
      try {
        const mdrSourceIds = new Set(row.docs.map(d => d.id));
        const gtxIds = Array.from(new Set(row.docs.map(d => d.groupTransactionId).filter(Boolean)));
        const mdrDocs = new Map();
        const idList = Array.from(mdrSourceIds);
        for (const sid of [...idList, ...gtxIds]) {
          const mq = query(collection(db, 'expenses_operational'), where('source', '==', MDR_EXPENSE_SOURCE), where('sourceDocId', '==', sid));
          const ms = await getDocs(mq);
          ms.docs.forEach(m => mdrDocs.set(m.id, m));
        }
        for (const m of mdrDocs.values()) {
          const sid = m.data().sourceDocId;
          if (gtxIds.includes(sid)) {
            // Fee grup: hapus kalau tak ada lagi setoran dengan groupTransactionId
            // itu; kalau masih ada sisa, sesuaikan nominal ke jumlah mdrAmount sisa.
            const remSnap = await getDocs(query(collection(db, 'payments_income'), where('groupTransactionId', '==', sid)));
            if (remSnap.docs.length === 0) {
              await deleteDoc(m.ref);
            } else {
              const remMdr = remSnap.docs.reduce((acc, d) => acc + (d.data().settlementStatus ? 0 : (Number(d.data().mdrAmount) || 0)), 0);
              if (remMdr > 0) await updateDoc(m.ref, { amount: remMdr });
              else await deleteDoc(m.ref);
            }
          } else {
            await deleteDoc(m.ref);
          }
        }
      } catch (mdrErr) {
        console.error('Gagal membersihkan catatan biaya admin EDC:', mdrErr);
      }
      const affectedBookingIds = Array.from(new Set(row.docs.map(d => d.bookingId).filter(Boolean)));
      await Promise.all(affectedBookingIds.map(id => syncBookingTotalPaid(id)));
      fetchData();
    } catch (err) {
      alert("Gagal menghapus transaksi: " + err.message);
    }
  };

  // Catat Tagihan Vendor baru (invoice yang diterima, BELUM dibayar) —
  // ini yang bikin Hutang Usaha ke vendor beneran ke-hitung di Neraca,
  // nggak nunggu sampai duitnya keluar.
  const handleVendorBillSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (savingVendorBill) return; // cegah double-submit
    setSavingVendorBill(true);
    try {
      if (editingVendorBill) {
        // handleVendorBillUpdate balik true kalau tersimpan. Kalau ditolak
        // (validasi gagal), modal dibiarkan terbuka biar staf bisa benerin.
        const updated = await handleVendorBillUpdate();
        if (!updated) return;
        closeVendorBillModal();
        fetchData();
        return;
      }
      const selectedVendor = vendorsList.find(v => v.id === vendorBillForm.vendorId);
      if (!selectedVendor) {
        alert("Pilih vendornya dulu dari Data Master Vendor.");
        return;
      }
      const selectedPkg = packagesList.find(p => p.id === vendorBillForm.packageId);
      // 7 Des 2026 (sisa audit #2): tagihan ke paket yang sudah "Diakui" dulu
      // lolos — nominalnya nyangkut di Biaya Dibayar Dimuka & nggak pernah
      // jadi HPP. Sekarang diblok, sama kayak pembayaran vendor.
      {
        const recognized = await getRecognizedPackageFresh(selectedPkg?.id);
        if (recognized) { alert(recognizedBlockMsg(recognized.name || selectedPkg?.name, 'Mencatat tagihan vendor ke paket ini')); return; }
      }
      const billAmountVal = Number(vendorBillForm.amount);
      if (!billAmountVal || billAmountVal <= 0) {
        alert("Isi nominal tagihan yang valid.");
        return;
      }

      const billDateResolved = resolvePaymentCreatedAt(vendorBillForm.billDate);
      const billRef = await addDoc(collection(db, 'vendor_bills'), {
        vendorId: selectedVendor.id,
        vendorName: selectedVendor.name,
        packageId: selectedPkg?.id || '',
        packageName: selectedPkg?.name || '',
        billNumber: vendorBillForm.billNumber || '',
        category: vendorBillForm.category,
        amount: billAmountVal,
        amountPaid: 0,
        status: 'unpaid',
        billDate: vendorBillForm.billDate || todayISODate(),
        dueDate: vendorBillForm.dueDate || '',
        notes: vendorBillForm.notes || '',
        createdByUid: currentUser?.uid || '',
        createdByName: currentUser?.fullName || currentUser?.email || '',
        createdAt: billDateResolved
      });

      await postVendorBillCreated({
        billId: billRef.id,
        vendorName: selectedVendor.name,
        amount: billAmountVal,
        date: billDateResolved,
        createdByUid: currentUser?.uid,
        createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal tagihan vendor:', err);
        alert(`Tagihan vendor tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Hutang Vendor di Neraca belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });

      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'create',
        module: 'Tagihan Vendor',
        targetLabel: selectedVendor.name,
        details: `Mencatat tagihan vendor "${selectedVendor.name}" (${vendorBillForm.category}) senilai Rp ${billAmountVal.toLocaleString('id-ID')}${vendorBillForm.billNumber ? ` (No. ${vendorBillForm.billNumber})` : ''}`
      });
      setShowVendorBillModal(false);
      setVendorBillForm({ vendorId: '', packageId: '', billNumber: '', category: vendorCategories[0], amount: '', billDate: todayISODate(), dueDate: '', notes: '' });
      fetchData();
    } catch (err) {
      alert("Gagal mencatat tagihan vendor: " + err.message);
    } finally {
      setSavingVendorBill(false);
    }
  };

  const closeVendorBillModal = () => {
    setShowVendorBillModal(false);
    setEditingVendorBill(null);
    setVendorBillForm({ vendorId: '', packageId: '', billNumber: '', category: vendorCategories[0], amount: '', billDate: todayISODate(), dueDate: '', notes: '' });
  };

  const handleOpenNewVendorBill = () => {
    setEditingVendorBill(null);
    setVendorBillForm({ vendorId: '', packageId: '', billNumber: '', category: vendorCategories[0], amount: '', billDate: todayISODate(), dueDate: '', notes: '' });
    setShowVendorBillModal(true);
  };

  // Edit Tagihan Vendor. Aturan akuntansinya:
  // - Jurnal tagihan (Dr Biaya Dibayar Dimuka / Cr Hutang Vendor) di-update
  //   dengan pola hapus + posting ulang (journal_entries nggak bisa di-update).
  // - Vendor TIDAK boleh diganti kalau udah ada pembayaran yang nempel (nama
  //   vendor nempel di pembayaran & saldo deposit).
  // - Nominal TIDAK boleh lebih kecil dari yang udah dibayar.
  // - HPP paket dihitung dari PEMBAYARAN vendor (payments_vendor) yang ada
  //   paketnya, bukan dari tagihan. Karena itu, paket yang ditetapkan di
  //   tagihan otomatis ikut ditulis ke pembayaran vendor terkait yang
  //   paketnya masih kosong, dan kalau paket tagihan diganti atau dikosongkan,
  //   pembayaran yang masih memakai paket lama tagihan ikut berubah (lihat
  //   paymentsToFill dan paymentsToChange di bawah). Pembayaran yang paketnya
  //   dipilih sendiri tidak diubah. Jurnal tidak berubah.
  const handleOpenEditVendorBill = (bill) => {
    if (blockIfNotFinanceRole()) return;
    setEditingVendorBill(bill);
    setVendorBillForm({
      vendorId: bill.vendorId || '',
      packageId: bill.packageId || '',
      billNumber: bill.billNumber || '',
      category: bill.category || vendorCategories[0],
      amount: String(bill.amount ?? ''),
      billDate: (bill.billDate || '').slice(0, 10) || todayISODate(),
      dueDate: (bill.dueDate || '').slice(0, 10),
      notes: bill.notes || ''
    });
    setShowVendorBillModal(true);
  };

  const handleVendorBillUpdate = async () => {
    const bill = editingVendorBill;
    if (!bill) return false;
    const selectedVendor = vendorsList.find(v => v.id === vendorBillForm.vendorId);
    if (!selectedVendor) { alert("Pilih vendornya dulu."); return false; }
    const newAmount = Number(vendorBillForm.amount);
    if (!newAmount || newAmount <= 0) { alert("Isi nominal tagihan yang valid."); return false; }
    const alreadyPaid = Number(bill.amountPaid || 0);
    if (alreadyPaid > 0 && selectedVendor.id !== bill.vendorId) {
      alert("Tagihan ini sudah ada pembayarannya, jadi vendornya nggak bisa diganti. Hapus dulu pembayaran vendor yang terkait kalau memang salah vendor.");
      return false;
    }
    if (newAmount < alreadyPaid - 1) {
      alert(`Nominal baru (Rp ${newAmount.toLocaleString('id-ID')}) lebih kecil dari yang sudah dibayar (Rp ${alreadyPaid.toLocaleString('id-ID')}). Hapus/koreksi pembayarannya dulu.`);
      return false;
    }
    const selectedPkg = packagesList.find(p => p.id === vendorBillForm.packageId);

    // Paket di tagihan ikut diteruskan ke pembayaran vendor yang nempel ke
    // tagihan ini, biar Riwayat Bayar Vendor & HPP paket selalu searah:
    // - paket DITETAPKAN: pembayaran yang paketnya masih kosong ikut diisi.
    // - paket DIGANTI / DIKOSONGKAN: pembayaran yang paketnya masih sama dengan
    //   paket lama tagihan ikut diganti / dikosongkan.
    // Pembayaran yang paketnya dipilih sendiri (beda dari paket lama tagihan)
    // nggak disentuh. Pembayaran lewat Saldo Deposit Vendor nggak pernah
    // dikosongkan paketnya (metode itu wajib punya paket).
    const oldPkgId = bill.packageId || '';
    const newPkgId = selectedPkg?.id || '';
    // 7 Des 2026: nominal atau paket tagihan nggak boleh diubah kalau paket
    // lama/barunya sudah "Diakui" (data lain seperti no. tagihan, jatuh tempo,
    // catatan tetap boleh).
    if (newAmount !== Number(bill.amount) || oldPkgId !== newPkgId) {
      const recognized = await getRecognizedPackageFresh([oldPkgId, newPkgId]);
      if (recognized) { alert(recognizedBlockMsg(recognized.name || recognized.id, 'Mengubah nominal/paket tagihan vendor ini')); return false; }
    }
    let paymentsToFill = [];
    let paymentsToChange = [];
    let paymentsKeptDeposit = 0;
    if (oldPkgId || newPkgId) {
      const linkedSnap = await getDocs(query(collection(db, 'payments_vendor'), where('billId', '==', bill.id)));
      if (newPkgId) paymentsToFill = linkedSnap.docs.filter(d => !d.data().packageId);
      if (oldPkgId && oldPkgId !== newPkgId) {
        const sameAsOld = linkedSnap.docs.filter(d => d.data().packageId === oldPkgId);
        if (newPkgId) {
          paymentsToChange = sameAsOld;
        } else {
          paymentsToChange = sameAsOld.filter(d => d.data().payMethod !== 'Saldo Deposit Vendor');
          paymentsKeptDeposit = sameAsOld.length - paymentsToChange.length;
        }
      }
      const oldPkg = oldPkgId ? packagesList.find(p => p.id === oldPkgId) : null;
      if (paymentsToChange.length > 0 && oldPkg?.revenueRecognized) {
        alert(`Paket lama "${oldPkg.name}" omzet & HPP-nya sudah "Diakui", jadi ${paymentsToChange.length} pembayaran vendor di tagihan ini belum bisa dipindah atau dilepas dari paket itu. Batalkan dulu pengakuan pendapatannya di Laporan Keuangan, baru ubah paket tagihannya.`);
        return false;
      }
      if ((paymentsToFill.length + paymentsToChange.length) > 0 && selectedPkg?.revenueRecognized) {
        alert(`Paket "${selectedPkg.name}" omzet & HPP-nya sudah "Diakui", jadi ${paymentsToFill.length + paymentsToChange.length} pembayaran vendor di tagihan ini belum bisa ditetapkan ke paket itu. Batalkan dulu pengakuan pendapatannya di Laporan Keuangan, baru tetapkan paketnya.`);
        return false;
      }
    }
    const billDateResolved = resolvePaymentCreatedAt(vendorBillForm.billDate);
    const newStatus = alreadyPaid >= newAmount - 1 ? 'paid' : (alreadyPaid > 0 ? 'partial' : 'unpaid');
    const journalChanged =
      newAmount !== Number(bill.amount) ||
      selectedVendor.id !== bill.vendorId ||
      String(billDateResolved).slice(0, 10) !== String(bill.createdAt || bill.billDate || '').slice(0, 10);

    await updateDoc(doc(db, 'vendor_bills', bill.id), {
      vendorId: selectedVendor.id,
      vendorName: selectedVendor.name,
      packageId: selectedPkg?.id || '',
      packageName: selectedPkg?.name || '',
      billNumber: vendorBillForm.billNumber || '',
      category: vendorBillForm.category,
      amount: newAmount,
      status: newStatus,
      billDate: vendorBillForm.billDate || todayISODate(),
      dueDate: vendorBillForm.dueDate || '',
      notes: vendorBillForm.notes || '',
      createdAt: billDateResolved,
      updatedAt: new Date().toISOString()
    });

    if (paymentsToFill.length + paymentsToChange.length > 0) {
      const fillBatch = writeBatch(db);
      const pkgFields = selectedPkg ? { packageId: selectedPkg.id, packageName: selectedPkg.name } : { packageId: '', packageName: '' };
      paymentsToFill.forEach(d => fillBatch.update(d.ref, pkgFields));
      paymentsToChange.forEach(d => fillBatch.update(d.ref, pkgFields));
      await fillBatch.commit();
    }

    if (journalChanged) {
      try {
        await deleteJournalEntriesBySource('vendor_bill_created', bill.id);
        await postVendorBillCreated({
          billId: bill.id,
          vendorName: selectedVendor.name,
          amount: newAmount,
          date: billDateResolved,
          createdByUid: currentUser?.uid,
          createdByName: currentUser?.fullName || currentUser?.email
        });
      } catch (jErr) {
        console.error('Gagal memperbarui jurnal tagihan vendor:', jErr);
        alert(`Tagihan tersimpan, TAPI jurnalnya GAGAL diperbarui (${jErr.message}). Hutang Vendor di Neraca belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      }
    }

    logActivity({
      userId: currentUser?.uid,
      userName: currentUser?.fullName || currentUser?.email,
      userRole: currentUser?.role,
      action: 'update',
      module: 'Tagihan Vendor',
      targetLabel: selectedVendor.name,
      details: `Mengedit tagihan vendor "${selectedVendor.name}" (${vendorBillForm.category}), nominal Rp ${Number(bill.amount).toLocaleString('id-ID')} jadi Rp ${newAmount.toLocaleString('id-ID')}${selectedPkg ? `, paket: ${selectedPkg.name}` : ', tanpa paket'}${paymentsToFill.length + paymentsToChange.length > 0 ? `, ${paymentsToFill.length + paymentsToChange.length} pembayaran vendor ikut ${selectedPkg ? 'ditetapkan ke paket ini' : 'dilepas dari paket lama'}` : ''}`
    });
    const touchedCount = paymentsToFill.length + paymentsToChange.length;
    if (touchedCount > 0 || paymentsKeptDeposit > 0) {
      const parts = [];
      if (touchedCount > 0) {
        parts.push(selectedPkg
          ? `${touchedCount} pembayaran vendor yang nempel ke tagihan ini ikut ditetapkan ke paket "${selectedPkg.name}".`
          : `${touchedCount} pembayaran vendor yang nempel ke tagihan ini ikut dilepas dari paket lama dan sekarang tampil "Belum ada keberangkatan".`);
      }
      if (paymentsKeptDeposit > 0) {
        parts.push(`${paymentsKeptDeposit} pembayaran lewat Saldo Deposit Vendor tetap di paket lama, karena metode itu wajib punya paket.`);
      }
      alert(`Tagihan tersimpan. ${parts.join(' ')}`);
    }
    return true;
  };

  // Hapus Tagihan Vendor — CUMA boleh kalau belum ada pembayaran yang
  // nempel ke tagihan ini (amountPaid === 0). Kalau udah ada pembayaran
  // yang di-link, hapus dulu/lepas link pembayarannya baru bisa hapus
  // tagihannya — biar nggak ninggalin payments_vendor yang nunjuk ke
  // tagihan yang udah nggak ada.
  const handleDeleteVendorBill = async (bill) => {
    if (blockIfNotFinanceRole()) return;
    if (Number(bill.amountPaid) > 0) {
      alert(`Tagihan ini udah ada pembayaran senilai Rp ${Number(bill.amountPaid).toLocaleString('id-ID')} yang nempel. Nggak bisa dihapus langsung — hapus dulu pembayaran vendor yang terkait tagihan ini di tab "Riwayat Bayar Vendor".`);
      return;
    }
    if (!confirm(`Yakin mau hapus tagihan vendor "${bill.vendorName}" senilai Rp ${Number(bill.amount).toLocaleString('id-ID')}?`)) return;
    try {
      await deleteDoc(doc(db, 'vendor_bills', bill.id));
      await deleteJournalEntriesBySource('vendor_bill_created', bill.id);
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Tagihan Vendor',
        targetLabel: bill.vendorName,
        details: `Menghapus tagihan vendor "${bill.vendorName}" senilai Rp ${Number(bill.amount).toLocaleString('id-ID')}`
      });
      fetchData();
    } catch (err) {
      alert("Gagal menghapus tagihan vendor: " + err.message);
    }
  };

  const handleVendorSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (savingVendor) return; // cegah double-submit
    setSavingVendor(true);
    try {
      const selectedPkg = packagesList.find(p => p.id === vendorForm.packageId);
      // Boleh TANPA paket ("Belum ada keberangkatan") KHUSUS kalau yang dibayar
      // adalah Tagihan Vendor yang udah dicatat (biayanya udah nongkrong di
      // Biaya Dibayar Dimuka sejak tagihan dicatat). Paketnya bisa ditetapkan
      // belakangan lewat tombol "Tetapkan Paket" di Riwayat Bayar Vendor.
      if (!selectedPkg && !vendorForm.billId) {
        alert("Pilih paket keberangkatan terkait dulu. Kalau belum ada keberangkatannya, pilih dulu Tagihan Vendor yang mau dibayar (kolom \"Bayar Tagihan Mana?\"), baru paket boleh dikosongin. Kalau ini biaya kantor yang bukan buat trip tertentu, catat lewat tombol \"Biaya Operasional Kantor\", bukan di sini.");
        return;
      }
      if (!selectedPkg && vendorForm.payMethod === 'Saldo Deposit Vendor') {
        alert("Bayar pakai Saldo Deposit Vendor wajib milih paket keberangkatannya.");
        return;
      }
      // Blok pembayaran ke paket yang omzet & HPP-nya sudah "Diakui". Jurnal HPP
      // cuma diposting sekali saat "Akui Pendapatan", jadi pembayaran susulan
      // bikin Laporan P&L dan Neraca selisih. Konsisten sama blok hapus
      // pembayaran/setoran di paket yang sudah diakui.
      if (selectedPkg && selectedPkg.revenueRecognized) {
        alert(`Pembayaran vendor tidak bisa dicatat ke paket "${selectedPkg.name}" karena omzet & HPP-nya sudah "Diakui" dan sudah masuk Laporan P&L.\n\nBatalkan dulu pengakuan pendapatan paket ini lewat tombol "Batalkan Pengakuan" di Laporan Keuangan, catat pembayarannya, lalu akui pendapatannya lagi — tanggal pengakuannya otomatis kembali ke tanggal pengakuan sebelumnya, jadi seluruh biaya vendor tetap masuk HPP bulan itu.`);
        return;
      }
      if (!bpihCategoryAllowed(vendorForm.category, selectedPkg)) {
        alert(`Kategori "${BPIH_VENDOR_CATEGORY}" khusus untuk paket Haji. Paket "${selectedPkg?.name || '-'}" bukan paket haji — pilih kategori lain.`);
        return;
      }
      const selectedVendor = vendorsList.find(v => v.id === vendorForm.vendorId);
      if (!selectedVendor) {
        alert("Pilih vendornya dulu dari Data Master Vendor. Kalau belum ada, tambahkan dulu lewat tab \"Data Vendor\".");
        return;
      }
      const vendorAmountVal = Number(vendorForm.amount);
      const isDepositPay = vendorForm.payMethod === 'Saldo Deposit Vendor';

      if (isDepositPay) {
        const currentDeposit = Number(selectedVendor.depositBalance || 0);
        if (vendorAmountVal > currentDeposit) {
          alert(`Saldo Deposit vendor "${selectedVendor.name}" tidak cukup. Saldo saat ini: Rp ${currentDeposit.toLocaleString('id-ID')}, dibutuhkan: Rp ${vendorAmountVal.toLocaleString('id-ID')}.`);
          return;
        }
      } else if (!vendorForm.accountId) {
        alert("Pilih akun Kas/Bank yang dipakai bayar vendor ini dulu.");
        return;
      }
      const vendorAccount = financialAccounts.find(a => a.id === vendorForm.accountId);
      const selectedBill = vendorForm.billId ? vendorBills.find(b => b.id === vendorForm.billId) : null;
      if (vendorForm.billId && !selectedBill) {
        alert("Tagihan yang dipilih nggak ketemu (mungkin udah dihapus) — pilih ulang atau kosongkan pilihan tagihan.");
        return;
      }
      if (selectedBill) {
        const sisaTagihan = Number(selectedBill.amount) - Number(selectedBill.amountPaid || 0);
        if (vendorAmountVal > sisaTagihan + 1) {
          alert(`Nominal pembayaran (Rp ${vendorAmountVal.toLocaleString('id-ID')}) lebih besar dari sisa tagihan "${selectedBill.billNumber || selectedBill.category}" (Rp ${sisaTagihan.toLocaleString('id-ID')}). Kurangi nominalnya atau bayar sisanya lewat tagihan lain.`);
          return;
        }
      }

      const paymentDateResolved = resolvePaymentCreatedAt(vendorForm.paymentDate);
      const vendorRef = await addDoc(collection(db, 'payments_vendor'), {
        packageId: selectedPkg?.id || '',
        packageName: selectedPkg?.name || '',
        vendorId: selectedVendor.id,
        vendorName: selectedVendor.name,
        category: vendorForm.category,
        amount: vendorAmountVal,
        payMethod: vendorForm.payMethod,
        ...(isDepositPay ? {} : { accountId: vendorForm.accountId, accountName: vendorAccount?.name || '' }),
        ...(selectedBill ? { billId: selectedBill.id } : {}),
        notes: vendorForm.notes,
        createdAt: paymentDateResolved
      });

      if (isDepositPay) {
        await adjustVendorDepositBalance(
          selectedVendor.id,
          selectedVendor.name,
          -vendorAmountVal,
          'usage',
          `Bayar ${vendorForm.category} - ${selectedPkg?.name || '-'}`,
          selectedPkg?.name || '',
          paymentDateResolved
        );
      } else {
        await adjustAccountBalance(vendorForm.accountId, -vendorAmountVal, {
          description: `Bayar Vendor - ${selectedVendor.name} (${vendorForm.category})`,
          reference: selectedVendor.name,
          source: 'vendor_payment',
          date: paymentDateResolved,
          sourceDocId: vendorRef.id
        });
      }

      // Kalau pembayaran ini dilink ke Tagihan Vendor, kurangi sisa
      // tagihannya & update status (unpaid/partial/paid) sekalian.
      if (selectedBill) {
        const newAmountPaid = Number(selectedBill.amountPaid || 0) + vendorAmountVal;
        const newStatus = newAmountPaid >= Number(selectedBill.amount) - 1 ? 'paid' : (newAmountPaid > 0 ? 'partial' : 'unpaid');
        await updateDoc(doc(db, 'vendor_bills', selectedBill.id), { amountPaid: newAmountPaid, status: newStatus });
      }

      await postVendorPayment({
        paymentId: vendorRef.id,
        vendorName: selectedVendor.name,
        amount: vendorAmountVal,
        payMethod: vendorForm.payMethod,
        accountId: isDepositPay ? null : vendorForm.accountId,
        accountName: isDepositPay ? null : (vendorAccount?.name || ''),
        billId: selectedBill?.id || null,
        date: paymentDateResolved,
        createdByUid: currentUser?.uid,
        createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal bayar vendor:', err);
        alert(`Pembayaran vendor tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });

      // Biaya Admin Bank (opsional) — dipotong bank SEKALIAN pas transfer
      // pembayaran vendor ini, tapi itu pengeluaran KANTOR sendiri (bukan
      // bagian dari yang dibayar ke vendor). Dicatet sebagai entry Biaya
      // Operasional TERPISAH (pakai kategori "Biaya Administrasi Bank" yang
      // sama dengan yang staf pakai kalau input manual, biar di Laba Rugi
      // ketemu jadi 1 baris/akun aja, bukan pecah 2 kategori) + jurnalnya
      // sendiri, otomatis, biar staf nggak perlu buka form Biaya
      // Operasional lagi buat nyatet potongan admin ini. Cuma jalan kalau
      // bayarnya beneran lewat Kas/Bank (Saldo Deposit Vendor nggak nyentuh
      // rekening, nggak mungkin ada potongan admin bank).
      const vendorAdminFeeVal = Number(vendorForm.adminFee) || 0;
      if (!isDepositPay && vendorAdminFeeVal > 0) {
        try {
          const adminFeeOpRef = await addDoc(collection(db, 'expenses_operational'), {
            category: ADMIN_FEE_CATEGORY,
            amount: vendorAdminFeeVal,
            accountId: vendorForm.accountId,
            accountName: vendorAccount?.name || '',
            notes: `Biaya admin transfer bayar vendor - ${selectedVendor.name} (${vendorForm.category})`,
            expenseDate: (vendorForm.paymentDate || todayISODate()),
            relatedVendorPaymentId: vendorRef.id,
            createdAt: paymentDateResolved
          });
          await adjustAccountBalance(vendorForm.accountId, -vendorAdminFeeVal, {
            description: `${ADMIN_FEE_CATEGORY} - Transfer Vendor ${selectedVendor.name}`,
            reference: selectedVendor.name,
            source: 'operational_expense',
            date: paymentDateResolved,
            sourceDocId: adminFeeOpRef.id
          });
          await postOperationalExpense({
            expenseId: adminFeeOpRef.id, category: ADMIN_FEE_CATEGORY, amount: vendorAdminFeeVal,
            accountId: vendorForm.accountId, accountName: vendorAccount?.name || '',
            date: paymentDateResolved,
            createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal biaya admin bank (vendor):', err);
            alert(`Biaya Admin Bank tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan untuk biaya admin ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
        } catch (adminFeeErr) {
          console.error('Gagal mencatat biaya admin bank (vendor):', adminFeeErr);
          alert(`Pembayaran vendor tersimpan, TAPI Biaya Admin Bank (Rp ${vendorAdminFeeVal.toLocaleString('id-ID')}) GAGAL ikut tercatat (${adminFeeErr.message}). Catat manual lewat "+ Biaya Operasional Kantor" kalau ini beneran ada potongannya.`);
        }
      }

      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'create',
        module: 'Pembayaran Vendor',
        targetLabel: selectedVendor.name,
        details: `Mencatat pembayaran vendor "${selectedVendor.name}" (${vendorForm.category}) senilai Rp ${vendorAmountVal.toLocaleString('id-ID')} ${selectedPkg ? ` untuk paket "${selectedPkg.name}"` : ' (belum ada keberangkatan)'}${selectedBill ? ` (bayar tagihan ${selectedBill.billNumber || selectedBill.category})` : ''}${vendorAdminFeeVal > 0 ? ` + Biaya Admin Bank Rp ${vendorAdminFeeVal.toLocaleString('id-ID')}` : ''}`
      });
      setShowVendorModal(false);
      setVendorForm({ packageId: '', vendorId: '', vendorName: '', category: vendorCategories[0], payMethod: 'Kas/Bank', amount: '', accountId: '', billId: '', notes: 'DP Booking Seat', paymentDate: todayISODate(), adminFee: '' });
      fetchData();
    } catch (err) {
      alert("Gagal mencatat pembayaran vendor: " + err.message);
    } finally {
      setSavingVendor(false);
    }
  };

  // Buka form Catat Biaya Operasional dalam mode EDIT — dipake pas ada
  // salah pilih kategori/akun/nominal pas nyatet, jadi nggak perlu
  // hapus-lalu-catat-ulang manual.
  const handleEditOperationalExpense = (op) => {
    if (op?.source === MDR_EXPENSE_SOURCE) {
      alert(MDR_BLOCK_MSG);
      return;
    }
    if (op?.source === 'intercompany') {
      alert('Biaya ini dibuat otomatis dari Laporan Keuangan > Hutang Piutang Antar PT. Ubah atau batalkan dari tab itu.');
      return;
    }
    setEditingOperationalId(op.id);
    setOperationalForm({
      category: op.category || operationalCategories[0],
      amount: String(op.amount ?? ''),
      accountId: op.accountId || '',
      notes: op.notes || '',
      expenseDate: (op.expenseDate || (op.createdAt || '').slice(0, 10) || todayISODate())
    });
    setShowOperationalModal(true);
  };

  const handleOperationalSubmit = async (e) => {
    e.preventDefault();
    if (blockIfNotFinanceRole()) return;
    if (savingOperational) return; // cegah double-submit
    setSavingOperational(true);
    try {
      if (!operationalForm.accountId) {
        alert("Pilih akun Kas/Bank yang dipakai bayar biaya ini dulu.");
        return;
      }
      const opAccount = financialAccounts.find(a => a.id === operationalForm.accountId);
      const opAmountVal = Number(operationalForm.amount);
      const expenseDateVal = operationalForm.expenseDate || todayISODate();
      const journalDate = resolvePaymentCreatedAt(expenseDateVal);

      if (editingOperationalId) {
        // Mode EDIT: cari data lama dulu buat tau akun & nominal SEBELUM
        // diubah, biar bisa dibalik dulu (kembaliin saldo akun lama +
        // hapus riwayat mutasi & jurnal lama) sebelum nerapin nilai baru —
        // pola yang sama kayak hapus-lalu-catat-ulang, cuma digabung jadi
        // 1 langkah biar user nggak perlu 2 aksi terpisah.
        const oldOp = operationalExpenses.find(o => o.id === editingOperationalId);
        if (oldOp?.source === MDR_EXPENSE_SOURCE) {
          alert(MDR_BLOCK_MSG);
          return;
        }
        if (oldOp?.accountId && await isAccountMutationReconciled(oldOp.accountId, [editingOperationalId])) {
          alert(RECON_BLOCK_MSG);
          setSavingOperational(false);
          return;
        }
        if (oldOp?.accountId) {
          await removeAccountMutationBySource(oldOp.accountId, editingOperationalId, Number(oldOp.amount) || 0);
        }
        await deleteJournalEntriesBySource('operational_expense', editingOperationalId);

        await updateDoc(doc(db, 'expenses_operational', editingOperationalId), {
          category: operationalForm.category,
          amount: opAmountVal,
          accountId: operationalForm.accountId,
          accountName: opAccount?.name || '',
          notes: operationalForm.notes,
          expenseDate: expenseDateVal
        });
        await adjustAccountBalance(operationalForm.accountId, -opAmountVal, {
          description: `Biaya Operasional - ${operationalForm.category}`,
          reference: operationalForm.category || '',
          source: 'operational_expense',
          date: journalDate,
          sourceDocId: editingOperationalId
        });
        await postOperationalExpense({
          expenseId: editingOperationalId, category: operationalForm.category, amount: opAmountVal,
          accountId: operationalForm.accountId, accountName: opAccount?.name || '',
          date: journalDate,
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal biaya operasional:', err);
          alert(`Biaya operasional tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar/Laba Rugi) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });

        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Pengeluaran Operasional',
          targetLabel: operationalForm.category,
          details: `Mengubah catatan biaya operasional "${oldOp?.category || '-'}" (Rp ${Number(oldOp?.amount || 0).toLocaleString('id-ID')}) jadi "${operationalForm.category}" (Rp ${opAmountVal.toLocaleString('id-ID')})`
        });
      } else {
        const opRef = await addDoc(collection(db, 'expenses_operational'), {
          category: operationalForm.category,
          amount: opAmountVal,
          accountId: operationalForm.accountId,
          accountName: opAccount?.name || '',
          notes: operationalForm.notes,
          expenseDate: expenseDateVal,
          createdAt: new Date().toISOString()
        });
        await adjustAccountBalance(operationalForm.accountId, -opAmountVal, {
          description: `Biaya Operasional - ${operationalForm.category}`,
          reference: operationalForm.category || '',
          source: 'operational_expense',
          date: journalDate,
          sourceDocId: opRef.id
        });
        await postOperationalExpense({
          expenseId: opRef.id, category: operationalForm.category, amount: opAmountVal,
          accountId: operationalForm.accountId, accountName: opAccount?.name || '',
          date: journalDate,
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal biaya operasional:', err);
          alert(`Biaya operasional tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar/Laba Rugi) untuk transaksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });

        // Biaya Admin Bank (opsional) — potongan admin transfer yang
        // kedebet SEKALIAN pas bayar biaya operasional ini. Dicatet sebagai
        // entry Biaya Operasional TERPISAH (pakai kategori "Biaya
        // Administrasi Bank" yang sama dengan yang staf pakai kalau input
        // manual, biar di Laba Rugi ketemu jadi 1 baris/akun aja) +
        // jurnalnya sendiri, otomatis, biar staf nggak perlu input manual
        // 2 kali. Cuma buat mode CATAT BARU (nggak dipakai pas edit, biar
        // nggak nyiptain entry dobel tiap kali biaya ini diedit ulang).
        const opAdminFeeVal = Number(operationalForm.adminFee) || 0;
        if (opAdminFeeVal > 0) {
          try {
            const adminFeeOpRef = await addDoc(collection(db, 'expenses_operational'), {
              category: ADMIN_FEE_CATEGORY,
              amount: opAdminFeeVal,
              accountId: operationalForm.accountId,
              accountName: opAccount?.name || '',
              notes: `Biaya admin transfer bayar biaya operasional - ${operationalForm.category}`,
              expenseDate: expenseDateVal,
              relatedOperationalExpenseId: opRef.id,
              createdAt: journalDate
            });
            await adjustAccountBalance(operationalForm.accountId, -opAdminFeeVal, {
              description: `${ADMIN_FEE_CATEGORY} - ${operationalForm.category}`,
              reference: operationalForm.category || '',
              source: 'operational_expense',
              date: journalDate,
              sourceDocId: adminFeeOpRef.id
            });
            await postOperationalExpense({
              expenseId: adminFeeOpRef.id, category: ADMIN_FEE_CATEGORY, amount: opAdminFeeVal,
              accountId: operationalForm.accountId, accountName: opAccount?.name || '',
              date: journalDate,
              createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
            }).catch(err => {
              console.error('Gagal posting jurnal biaya admin bank (operasional):', err);
              alert(`Biaya Admin Bank tersimpan & saldo Kas/Bank sudah terpotong, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan untuk biaya admin ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
            });
          } catch (adminFeeErr) {
            console.error('Gagal mencatat biaya admin bank (operasional):', adminFeeErr);
            alert(`Biaya operasional tersimpan, TAPI Biaya Admin Bank (Rp ${opAdminFeeVal.toLocaleString('id-ID')}) GAGAL ikut tercatat (${adminFeeErr.message}). Catat manual lewat "+ Biaya Operasional Kantor" kalau ini beneran ada potongannya.`);
          }
        }

        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'create',
          module: 'Pengeluaran Operasional',
          targetLabel: operationalForm.category,
          details: `Mencatat biaya operasional "${operationalForm.category}" senilai Rp ${opAmountVal.toLocaleString('id-ID')}${opAdminFeeVal > 0 ? ` + Biaya Admin Bank Rp ${opAdminFeeVal.toLocaleString('id-ID')}` : ''}`
        });
      }

      setShowOperationalModal(false);
      setEditingOperationalId(null);
      setOperationalForm({ category: operationalCategories[0], amount: '', accountId: '', notes: '', expenseDate: todayISODate(), adminFee: '' });
      fetchData();
    } catch (err) {
      alert("Gagal menyimpan biaya operasional: " + err.message);
    } finally {
      setSavingOperational(false);
    }
  };

  // Dihitung dari baris jurnal yang nyentuh akun Kas & Bank (1101), BUKAN
  // dari jumlah mentah field `amount` tiap dokumen — biar konsisten sama
  // Laporan Keuangan > Arus Kas (lihat CashFlowTab di LaporanKeuanganModule.jsx)
  // dan nggak keitung dobel buat transaksi yang dibayar pakai Saldo Deposit
  // (itu nggak beneran gerakin Kas/Bank, jadi memang nggak dijurnal ke 1101).
  const cashBankLinesFinance = [];
  journalEntriesForCash.forEach(e => {
    // Pindah dana antar rekening sendiri bukan kas masuk/keluar perusahaan.
    if (e.source === 'fund_transfer') return;
    (e.lines || []).filter(l => l.accountCode === ACC.KAS_BANK).forEach(l => {
      cashBankLinesFinance.push({ source: e.source, debit: l.debit || 0, credit: l.credit || 0 });
    });
  });
  // Total Kas Masuk & Kas Keluar SELURUH perusahaan (semua sumber) — angka
  // ini yang dipakai buat Saldo, biar selalu persis sama dengan Laporan
  // Keuangan > Arus Kas, apapun sumber transaksinya (termasuk komisi
  // mitra/agen & topup/tarik saldo deposit yang nggak tercatat di collection
  // payments_income/payments_vendor/expenses_operational).
  const totalMasukSemuaSumber = cashBankLinesFinance.reduce((acc, l) => acc + l.debit, 0);
  const totalKeluarSemuaSumber = cashBankLinesFinance.reduce((acc, l) => acc + l.credit, 0);
  // Breakdown "Keluar" — cuma dipecah 2 kategori yang relevan buat modul ini
  // (Vendor & Biaya Operasional Kantor). Kalau ada sumber kas keluar lain
  // (komisi Mitra/Agen, tarik saldo deposit jamaah, dst), selisihnya
  // ditampung di totalKeluarLainnya biar Masuk - Vendor - Operasional -
  // Lainnya tetap = Saldo (nggak ada uang yang kelihatan "hilang").
  const totalIncome = totalMasukSemuaSumber;
  const totalVendorPaid = cashBankLinesFinance.filter(l => l.source === 'vendor_payment').reduce((acc, l) => acc + l.credit, 0);
  const totalOperational = cashBankLinesFinance.filter(l => l.source === 'operational_expense').reduce((acc, l) => acc + l.credit, 0);
  const totalKeluarLainnya = Math.max(0, totalKeluarSemuaSumber - totalVendorPaid - totalOperational);
  const netCashflow = totalMasukSemuaSumber - totalKeluarSemuaSumber;

  // Opsi "Pilih Kode Booking" di modal Terima Setoran Jamaah — dikelompokkan
  // per kode booking rombongan (bukan per pax lagi), biar 1 kode booking cuma
  // muncul 1x meskipun pesertanya banyak.
  const groupedBookingOptions = (() => {
    const map = {};
    bookingsList.forEach(b => {
      const code = b.groupBookingCode || b.bookingCode;
      if (!map[code]) map[code] = [];
      map[code].push(b);
    });
    return Object.entries(map).map(([code, items]) => ({
      code,
      items,
      primary: items[0],
      paxCount: items.length
    }));
  })();

  // Baris "Riwayat Setoran Jamaah" — setoran yang kesplit ke beberapa pax
  // dalam 1 kode booking rombongan digabung balik jadi 1 baris nominal utuh.
  // Diurutkan dari tanggal/jam transaksi TERBARU di atas. Data dari Firestore
  // datang urut ID dokumen (acak), jadi tanpa sort ini setoran baru nggak
  // selalu muncul paling atas.
  const byNewestCreatedAt = (a, b) => {
    const diff = String(b?.createdAt || '').localeCompare(String(a?.createdAt || ''));
    return diff !== 0 ? diff : String(b?.id || b?.key || '').localeCompare(String(a?.id || a?.key || ''));
  };
  const incomeRows = buildMergedIncomeRows(transactions, bookingsList).sort(byNewestCreatedAt);
  const sortedVendorPayments = [...vendorPayments].sort(byNewestCreatedAt);
  const sortedOperationalExpenses = [...operationalExpenses].sort(byNewestCreatedAt);

  // ---- Pencarian & filter Riwayat Bayar Vendor ----
  const localDateKey = (iso) => {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const vpVendorOptions = Array.from(new Set(vendorPayments.map(v => v.vendorName).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const vpCategoryOptions = Array.from(new Set(vendorPayments.map(v => v.category).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const vpPackageOptions = (() => {
    const map = new Map();
    vendorPayments.forEach(v => { if (v.packageId && v.packageId !== 'GLOBAL' && !map.has(v.packageId)) map.set(v.packageId, v.packageName || v.packageId); });
    return Array.from(map.entries()).map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  })();
  const vpFilterActive = Object.values(vpFilter).some(Boolean);
  // 8 Des 2026 (request Finance): "Dibayar Lewat" — rekening Kas/Bank / Saldo
  // Deposit Vendor yang dipakai bayar. Nama rekening diambil dari data akun
  // TERKINI (kalau rekeningnya pernah di-rename), fallback ke nama yang
  // tersimpan di dokumen pembayaran.
  const vendorPaidVia = (vp) => {
    const bill = vp.billId ? vendorBills.find(b => b.id === vp.billId) : null;
    const billLabel = vp.billId ? `Tagihan ${bill?.billNumber ? `No. ${bill.billNumber}` : '(tanpa no.)'}` : '';
    if (vp.payMethod === 'Saldo Deposit Vendor') {
      return { key: '__deposit__', label: 'Saldo Deposit Vendor', method: '', billLabel, missing: false };
    }
    const accName = financialAccounts.find(a => a.id === vp.accountId)?.name || vp.accountName || '';
    return {
      key: vp.accountId || '__none__',
      label: accName || 'Rekening tidak tercatat',
      method: vp.payMethod && vp.payMethod !== accName ? vp.payMethod : '',
      billLabel,
      missing: !accName,
    };
  };
  const vpAccountOptions = Array.from(new Map(
    vendorPayments.map(vp => { const v = vendorPaidVia(vp); return [v.key, v.label]; })
  ).entries()).sort((a, b) => a[1].localeCompare(b[1], 'id'));

  const filteredVendorPayments = sortedVendorPayments.filter(vp => {
    if (vpFilter.vendor && vp.vendorName !== vpFilter.vendor) return false;
    if (vpFilter.account && vendorPaidVia(vp).key !== vpFilter.account) return false;
    if (vpFilter.category && vp.category !== vpFilter.category) return false;
    if (vpFilter.pkg === '__none__') { if (vp.packageId && vp.packageId !== 'GLOBAL') return false; }
    else if (vpFilter.pkg && vp.packageId !== vpFilter.pkg) return false;
    if (vpFilter.from || vpFilter.to) {
      const key = localDateKey(vp.createdAt);
      if (!key) return false;
      if (vpFilter.from && key < vpFilter.from) return false;
      if (vpFilter.to && key > vpFilter.to) return false;
    }
    const kata = vpFilter.q.trim().toLowerCase();
    if (kata) {
      const amt = Number(vp.amount) || 0;
      const hay = [
        vp.vendorName, vp.category, vp.packageName, vp.notes, vp.payMethod, vp.accountName,
        vendorPaidVia(vp).label, vendorPaidVia(vp).billLabel,
        String(amt), amt.toLocaleString('id-ID'), formatDateDDMMYYYY(vp.createdAt)
      ].join(' ').toLowerCase();
      if (!kata.split(/\s+/).every(w => hay.includes(w) || hay.includes(w.replace(/[.,]/g, '')))) return false;
    }
    return true;
  });

  // Tagihan Vendor: pencarian (vendor, no. tagihan, kategori, paket, catatan,
  // nominal, tanggal) + filter status. Urutan tetap terbaru dulu.
  const filteredVendorBills = vendorBills
    .filter(bill => {
      if (billFilter.status && (bill.status || 'unpaid') !== billFilter.status) return false;
      const kata = billFilter.q.trim().toLowerCase();
      if (!kata) return true;
      const amt = Number(bill.amount) || 0;
      const sisa = amt - (Number(bill.amountPaid) || 0);
      const hay = [
        bill.vendorName, bill.billNumber, bill.category, bill.packageName, bill.notes,
        String(amt), amt.toLocaleString('id-ID'), String(sisa), sisa.toLocaleString('id-ID'),
        formatDateDDMMYYYY(bill.billDate), formatDateDDMMYYYY(bill.dueDate),
      ].join(' ').toLowerCase();
      return kata.split(/\s+/).every(w => hay.includes(w) || hay.includes(w.replace(/[.,]/g, '')));
    })
    .sort((a, b) => new Date(b.billDate || b.createdAt || 0) - new Date(a.billDate || a.createdAt || 0));
  const billFilterActive = !!(billFilter.q || billFilter.status);

  // Paket terkait suatu setoran/pembayaran vendor, dipakai buat cek status pengakuan pendapatan.
  // Prioritas cari lewat packageId (akurat, nggak ambigu). packageName cuma
  // fallback buat setoran lama yang dicatat sebelum field packageId ada —
  // matching pakai nama rawan salah kalau ada 2 paket dengan nama sama persis.
  const findPackageForIncome = (tx) => {
    if (tx.packageId) {
      const byId = packagesList.find(p => p.id === tx.packageId);
      if (byId) return byId;
    }
    return packagesList.find(p => p.name === tx.packageName) || null;
  };
  const findPackageForVendor = (vp) => {
    if (!vp.packageId || vp.packageId === 'GLOBAL') return null;
    return packagesList.find(p => p.id === vp.packageId) || packagesList.find(p => p.name === vp.packageName) || null;
  };

  // ================= Laporan > Closing TC & Komisi =================
  // Cuma booking yang closing-nya lewat TC (closingSourceType === 'tc' dan
  // closingSourceId keisi) yang dihitung — closing dari Partner atau yang
  // sumbernya kosong nggak masuk laporan ini. Difilter dari bookingsList
  // berdasarkan tanggal transaksi (createdAt) yang jatuh di RENTANG TANGGAL
  // (closingTcStartDate s/d closingTcEndDate, inklusif keduanya) yang
  // dipilih — bukan lagi per bulan kalender, biar HRD bisa atur cutoff
  // payroll-nya sendiri (mis. tanggal 22 - 21 bulan berikutnya).
  //
  // Booking berstatus 'cancelled' SENGAJA DIKELUARKAN dari sini (21 Sep
  // 2026) — sebelumnya ikut kehitung, bikin "Total Closingan" beda sama
  // "2201 - Pendapatan Diterima Dimuka" di Neraca (Neraca otomatis udah
  // nggak ngitung booking yang batal, jadi laporan closing ini disamain).
  // Booking batal TETAP kelihatan di CSV export (lihat closingTcCancelledInPeriod
  // di bawah) biar tetap ketauan jejaknya, cuma nilainya dikosongin.
  //
  // Booking berstatus 'rescheduled' JUGA dikeluarkan (30 Sep 2026, pola sama
  // persis kayak 'cancelled' di atas) — begitu booking di-reschedule,
  // piutang/pendapatannya udah "ditutup buku" dan digantiin sama booking
  // BARU hasil reschedule (yang sekarang ikut bawa closingSourceType/Id-nya
  // sendiri, lihat handleRescheduleSubmit/handleGroupRescheduleSubmit di
  // BookingsModule.jsx). Kalau booking lama TETAP kehitung di sini, closing-nya
  // jadi DOBEL (di booking lama yang harusnya udah nggak berlaku, DAN di
  // booking baru) — persis kasus yang bikin "Total Closingan" beda sama
  // Neraca (selisih ~Rp 40 juta ketemu 30 Sep 2026).
  // Peserta yang ditambahin belakangan lewat "Tambah Peserta" di grup (sebelum 14 Okt 2026) nggak ikut
  // nyimpen Sumber Closing (TC/Mitra) grupnya, jadi sebelumnya cuma 1 pax (yang daftar pertama) yang
  // kehitung di laporan ini. Sekarang tiap booking yang kosong Sumber Closing-nya "meminjam" dari
  // booking lain di grup yang sama (groupBookingCode) yang punya — jadi data lama ikut benar tanpa migrasi.
  const closingBookingsList = (() => {
    const bySource = {};
    bookingsList.forEach(bk => {
      if (bk.groupBookingCode && bk.closingSourceType && bk.closingSourceId && !bySource[bk.groupBookingCode]) {
        bySource[bk.groupBookingCode] = {
          closingSourceType: bk.closingSourceType,
          closingSourceId: bk.closingSourceId,
          closingSourceName: bk.closingSourceName || ''
        };
      }
    });
    return bookingsList.map(bk => (
      (!bk.closingSourceType || !bk.closingSourceId) && bk.groupBookingCode && bySource[bk.groupBookingCode]
        ? { ...bk, ...bySource[bk.groupBookingCode] }
        : bk
    ));
  })();

  const closingTcBookingsInPeriod = closingBookingsList.filter(bk => {
    if (bk.closingSourceType !== 'tc' || !bk.closingSourceId) return false;
    if (bk.status === 'cancelled' || bk.status === 'rescheduled') return false;
    const txDate = toLocalDateOnlyString(bk.createdAt);
    if (!txDate) return false;
    if (closingTcStartDate && txDate < closingTcStartDate) return false;
    if (closingTcEndDate && txDate > closingTcEndDate) return false;
    return true;
  });

  // Booking yang closing-nya lewat TC tapi sudah DIBATALKAN, di rentang
  // tanggal yang sama — dipisah khusus buat ditampilkan di CSV export
  // (bukan buat dihitung ke total/rekap), biar HRD tetap bisa lihat ada
  // closingan yang batal tanpa itu nambah/ganggu Total Closingan.
  const closingTcCancelledInPeriod = closingBookingsList.filter(bk => {
    if (bk.closingSourceType !== 'tc' || !bk.closingSourceId) return false;
    if (bk.status !== 'cancelled') return false;
    const txDate = toLocalDateOnlyString(bk.createdAt);
    if (!txDate) return false;
    if (closingTcStartDate && txDate < closingTcStartDate) return false;
    if (closingTcEndDate && txDate > closingTcEndDate) return false;
    return true;
  });

  // Sama kayak closingTcCancelledInPeriod, tapi buat booking yang statusnya
  // 'rescheduled' — tetap kelihatan jejaknya di CSV export ("Direschedule"),
  // cuma nggak ikut dihitung ke Total Closingan.
  const closingTcRescheduledInPeriod = closingBookingsList.filter(bk => {
    if (bk.closingSourceType !== 'tc' || !bk.closingSourceId) return false;
    if (bk.status !== 'rescheduled') return false;
    const txDate = toLocalDateOnlyString(bk.createdAt);
    if (!txDate) return false;
    if (closingTcStartDate && txDate < closingTcStartDate) return false;
    if (closingTcEndDate && txDate > closingTcEndDate) return false;
    return true;
  });

  // Rekap per TC (key = closingSourceId) berisi total closingan/pax + rincian
  // per Kategori Destinasi (dari packagesList.destinationCity, fallback
  // 'Lainnya' kalau paketnya udah nggak ketemu).
  const closingTcSummary = (() => {
    const byTc = {};
    closingTcBookingsInPeriod.forEach(bk => {
      const tcId = bk.closingSourceId;
      const tcName = bk.closingSourceName || '(Tanpa Nama)';
      const pkg = packagesList.find(p => p.id === bk.packageId);
      const destCategory = pkg?.destinationCity || 'Lainnya';
      const amount = Number(bk.totalAmount) || 0;

      if (!byTc[tcId]) {
        byTc[tcId] = { tcId, tcName, totalClosing: 0, totalPax: 0, byDestination: {} };
      }
      byTc[tcId].totalClosing += amount;
      byTc[tcId].totalPax += 1;

      if (!byTc[tcId].byDestination[destCategory]) {
        byTc[tcId].byDestination[destCategory] = { category: destCategory, closing: 0, pax: 0 };
      }
      byTc[tcId].byDestination[destCategory].closing += amount;
      byTc[tcId].byDestination[destCategory].pax += 1;
    });

    return Object.values(byTc)
      .map(tc => ({
        ...tc,
        byDestination: Object.values(tc.byDestination).sort((a, b) => b.closing - a.closing)
      }))
      .sort((a, b) => b.totalClosing - a.totalClosing);
  })();

  const closingTcGrandTotal = closingTcSummary.reduce((acc, tc) => ({
    totalClosing: acc.totalClosing + tc.totalClosing,
    totalPax: acc.totalPax + tc.totalPax
  }), { totalClosing: 0, totalPax: 0 });

  // ================= Laporan > Sumber Lead per Bulan =================
  // Komposisi closing/seat per Sumber Lead (diisi TC/Sales pas registrasi
  // booking) buat 1 bulan terpilih — dipisah dari Closing TC di atas karena
  // ini soal DARI MANA calon jamaah kenal WHI, bukan siapa yang closing-in.
  const leadSourceAvailablePeriods = Array.from(new Set(
    bookingsList.map(bk => getPeriodKey(bk.createdAt)).filter(Boolean)
  )).sort().reverse();

  const LEAD_SOURCE_COLORS = ['#3b82f6', '#f97316', '#10b981', '#f59e0b', '#ec4899', '#6366f1', '#ef4444', '#22c55e', '#a855f7', '#14b8a6'];

  const leadSourceReport = (() => {
    const bookingsInPeriod = bookingsList.filter(bk => getPeriodKey(bk.createdAt) === leadSourcePeriod);

    // Basis "Purchase" = jumlah closing/pemesanan — 1 grup rombongan (dikenali
    // dari groupBookingCode) dihitung 1x, biar nggak keganda per-pax. Basis
    // "Seat" = jumlah pax/seat — tiap dokumen booking dihitung apa adanya
    // (persis pola getPackageSeatInfo di modul Paket).
    const bucket = {};
    const seenGroupKeys = new Set();

    bookingsInPeriod.forEach(bk => {
      const label = (bk.leadSource || '').trim() || 'Tidak Diisi';
      if (leadSourceMetric === 'seat') {
        bucket[label] = (bucket[label] || 0) + 1;
      } else {
        const groupKey = bk.groupBookingCode || bk.bookingCode || bk.id;
        if (seenGroupKeys.has(groupKey)) return;
        seenGroupKeys.add(groupKey);
        bucket[label] = (bucket[label] || 0) + 1;
      }
    });

    const total = Object.values(bucket).reduce((a, b) => a + b, 0);
    const entries = Object.entries(bucket)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count);

    // Sumber dengan kontribusi kecil (di luar 8 besar, atau share < 2%)
    // digabung jadi 1 slice "Lainnya" biar pie-nya tetap kebaca.
    const MAX_SLICES = 8;
    const MIN_SHARE = 0.02;
    const top = [];
    let othersCount = 0;
    entries.forEach((entry, idx) => {
      const share = total > 0 ? entry.count / total : 0;
      if (idx < MAX_SLICES && share >= MIN_SHARE) {
        top.push({ ...entry });
      } else {
        othersCount += entry.count;
      }
    });
    if (othersCount > 0) {
      const existingLainnya = top.find(e => e.label === 'Lainnya');
      if (existingLainnya) {
        existingLainnya.count += othersCount;
      } else {
        top.push({ label: 'Lainnya', count: othersCount });
      }
    }
    top.sort((a, b) => b.count - a.count);

    const slices = top.map((entry, idx) => ({
      ...entry,
      percent: total > 0 ? (entry.count / total) * 100 : 0,
      color: LEAD_SOURCE_COLORS[idx % LEAD_SOURCE_COLORS.length]
    }));

    return { slices, total };
  })();

  const leadSourceConicGradient = (() => {
    if (leadSourceReport.slices.length === 0) return null;
    let cursor = 0;
    const stops = leadSourceReport.slices.map(s => {
      const start = cursor;
      const end = cursor + s.percent;
      cursor = end;
      return `${s.color} ${start}% ${end}%`;
    });
    return `conic-gradient(${stops.join(', ')})`;
  })();

  const toggleClosingTcExpand = (tcId) => {
    setExpandedClosingTcIds(prev => prev.includes(tcId) ? prev.filter(id => id !== tcId) : [...prev, tcId]);
  };

  // Escape 1 field CSV: dibungkus tanda kutip dua kalau isinya ada koma,
  // kutip dua, atau baris baru — kutip dua di dalamnya di-double-kan.
  const csvEscapeField = (value) => {
    const str = String(value ?? '');
    if (/[",\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  // Tarikan CSV "sales report" — DIGROUP PER PEMESAN (21 Sep 2026, revisi
  // atas permintaan user: awalnya 1 baris per dokumen booking/pax, ternyata
  // yang dibutuhin 1 baris per TRANSAKSI PEMESANAN — 1 pemesan bisa daftarin
  // banyak pax sekaligus dalam 1 rombongan, semuanya kebagi jadi dokumen
  // `bookings` terpisah per pax tapi berbagi `groupBookingCode` yang sama).
  // Jadi di sini di-groupBy `groupBookingCode` (fallback `bookingCode` kalau
  // booking-nya solo/nggak ada grup), pax-nya dijumlah, nilainya dijumlah,
  // dan Kode Booking yang ditampilin adalah kode grupnya — persis pola
  // "4 pax Dhia Syarafina Halim" yang diminta.
  // Diurutkan per Nama TC, lalu per tanggal transaksi (lama ke baru).
  //
  // Booking yang DIBATALKAN tetap ikut ditarik ke CSV (biar jejaknya tetap
  // kelihatan / bisa ditelusuri) sebagai baris grup terpisah, tapi kolom
  // "Nilai Transaksi" dikosongin dan kolom "Status" ditandai "Dibatalkan" —
  // supaya kalau kolom nilainya dijumlah, hasilnya tetap sama dengan Total
  // Closingan di layar (yang memang sudah nggak menghitung booking batal,
  // biar sinkron sama Neraca). Kalau dalam 1 grup ada pax yang batal
  // sebagian aja (bukan 1 grup penuh), pax yang aktif & yang batal otomatis
  // kepisah jadi 2 baris grup (1 "Aktif", 1 "Dibatalkan") dengan kode
  // booking grup yang sama, biar tetap kebaca jelas.
  const handleDownloadClosingTcCSV = () => {
    const rows = [[
      'Nama TC',
      'Tanggal Transaksi',
      'Kode Booking',
      'Total Pax',
      'Pemesan',
      'Kategori Destinasi',
      'Nama Paket',
      'Tanggal Keberangkatan',
      'Status',
      'Nilai Transaksi (Rp)',
      'Sumber Lead',
    ]];

    const groupBookingRows = (bookings, statusLabel, includeAmount) => {
      const byGroup = {};
      bookings.forEach(bk => {
        const groupKey = `${bk.closingSourceId}|${statusLabel}|${bk.groupBookingCode || bk.bookingCode || bk.id}`;
        const txDate = toLocalDateOnlyString(bk.createdAt) || '';
        if (!byGroup[groupKey]) {
          const pkg = packagesList.find(p => p.id === bk.packageId);
          byGroup[groupKey] = {
            tcName: bk.closingSourceName || '(Tanpa Nama)',
            txDateRaw: txDate,
            bookingCode: bk.groupBookingCode || bk.bookingCode || '-',
            ordererName: bk.ordererName || bk.jamaahName || '-',
            destCategory: pkg?.destinationCity || 'Lainnya',
            packageName: bk.packageName || pkg?.name || '-',
            departureDate: bk.departureDate ? formatDateDDMMYYYY(bk.departureDate) : '-',
            status: statusLabel,
            leadSource: '',
            pax: 0,
            amount: 0,
          };
        }
        // Sumber Lead: ambil yang pertama keisi di grup (1 closing = 1 sumber lead).
        if (!byGroup[groupKey].leadSource && bk.leadSource) byGroup[groupKey].leadSource = bk.leadSource;
        // Tanggal transaksi grup dipakai yang PALING AWAL antar pax-nya,
        // jaga-jaga kalau ada perbedaan jam/detik createdAt antar dokumen
        // dalam 1 grup pendaftaran yang sama.
        if (txDate && (!byGroup[groupKey].txDateRaw || txDate < byGroup[groupKey].txDateRaw)) {
          byGroup[groupKey].txDateRaw = txDate;
        }
        byGroup[groupKey].pax += 1;
        if (includeAmount) byGroup[groupKey].amount += Number(bk.totalAmount) || 0;
      });
      return Object.values(byGroup).map(g => ({
        ...g,
        amount: includeAmount ? g.amount : '',
      }));
    };

    const detailRows = [
      ...groupBookingRows(closingTcBookingsInPeriod, 'Aktif', true),
      ...groupBookingRows(closingTcCancelledInPeriod, 'Dibatalkan', false),
      ...groupBookingRows(closingTcRescheduledInPeriod, 'Direschedule', false),
    ].sort((a, b) => {
      if (a.tcName !== b.tcName) return a.tcName.localeCompare(b.tcName, 'id');
      return a.txDateRaw.localeCompare(b.txDateRaw);
    });

    detailRows.forEach(r => {
      rows.push([
        r.tcName,
        r.txDateRaw ? formatDateDDMMYYYY(r.txDateRaw) : '-',
        r.bookingCode,
        r.pax,
        r.ordererName,
        r.destCategory,
        r.packageName,
        r.departureDate,
        r.status,
        r.amount,
        r.leadSource || '-',
      ]);
    });

    rows.push(['TOTAL', '', '', '', '', '', '', '', '', closingTcGrandTotal.totalClosing, '']);
    rows.push(['JUMLAH PAX', '', '', closingTcGrandTotal.totalPax, '', '', '', '', '', '', '']);

    // BOM di depan biar Excel baca UTF-8 dengan benar (nama TC/destinasi
    // yang pakai karakter non-ASCII nggak jadi karakter aneh pas dibuka).
    const csvContent = '﻿' + rows.map(row => row.map(csvEscapeField).join(',')).join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Laporan-Closing-TC-${closingTcStartDate || 'awal'}_${closingTcEndDate || 'akhir'}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };
  // ================ /Laporan > Closing TC & Komisi ================

  // ================= Laporan > Saldo Deposit Jamaah =================
  // Daftar semua jamaah yang MASIH punya saldo deposit (positif ATAU minus
  // — minus seharusnya nggak kejadian dalam alur normal, tapi tetap
  // ditampilin biar ketauan kalau ada yang aneh/butuh dikoreksi), diurutin
  // dari saldo terbesar biar yang paling material keliatan duluan.
  // depositReportSearch nyaring berdasarkan nama ATAU kode customer.
  const depositCustomersReport = (() => {
    const q = depositReportSearch.trim().toLowerCase();
    return jamaahList
      .filter(j => Number(j.depositBalance || 0) !== 0)
      .filter(j => {
        if (!q) return true;
        const haystack = `${j.fullName || ''} ${j.customerCode || ''}`.toLowerCase();
        return haystack.includes(q);
      })
      .map(j => ({
        id: j.id,
        fullName: j.fullName || '-',
        customerCode: j.customerCode || '-',
        phone: j.phone || '-',
        depositBalance: Number(j.depositBalance || 0),
      }))
      .sort((a, b) => b.depositBalance - a.depositBalance);
  })();

  const depositReportTotal = depositCustomersReport.reduce((acc, c) => acc + c.depositBalance, 0);

  const handleDownloadDepositReportCSV = () => {
    const rows = [['Nama Jamaah', 'Kode Customer', 'No. HP', 'Saldo Deposit']];
    depositCustomersReport.forEach(c => {
      rows.push([c.fullName, c.customerCode, c.phone, c.depositBalance]);
    });
    rows.push(['TOTAL', '', '', depositReportTotal]);

    const csvContent = '﻿' + rows.map(row => row.map(csvEscapeField).join(',')).join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Laporan-Saldo-Deposit-Jamaah-${todayISODate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Shortcut buka modal "Pengembalian Saldo Deposit" langsung dari baris
  // laporan ini, dengan customer-nya udah otomatis terpilih — biar Finance
  // nggak perlu cari nama itu lagi dari awal di modal.
  const handleQuickWithdrawFromReport = (customerId) => {
    setEditingWithdrawDepositId(null);
    setWithdrawDepositForm({ customerId, amount: '', accountId: '', notes: 'Pengembalian saldo deposit (transfer balik ke jamaah)', date: todayISODate() });
    setShowWithdrawDepositModal(true);
  };
  // ================ /Laporan > Saldo Deposit Jamaah ================

  return (
    <div className="space-y-6">
      <div className={`flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 ${styles.cardBg} p-6 rounded-xl border`}>
        <div>
          <h3 className={`text-xl font-bold ${styles.textTitle} flex items-center gap-2`}>
            <Wallet className="w-5 h-5 text-emerald-500" /> Arus Kas Operasional & Payments
          </h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>Pencatatan setoran jamaah dan pembayaran deposit/pelunasan vendor.</p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setShowIncomeModal(true)}
            className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
          >
            <ArrowDownLeft className="w-4 h-4" /> + Terima Setoran Jamaah
          </button>
          <button
            onClick={() => { setEditingDepositId(null); setDepositForm({ customerId: '', amount: '', accountId: '', notes: 'Titip Deposit (belum ada booking)', date: todayISODate() }); setShowDepositModal(true); }}
            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
          >
            <Wallet className="w-4 h-4" /> + Tambah Deposit
          </button>
          <button
            onClick={() => setShowVendorModal(true)}
            className="flex items-center gap-2 bg-rose-600 hover:bg-rose-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
          >
            <ArrowUpRight className="w-4 h-4" /> + Bayar Vendor
          </button>
          <button
            onClick={() => { setEditingOperationalId(null); setOperationalForm({ category: operationalCategories[0], amount: '', accountId: '', notes: '', expenseDate: todayISODate() }); setShowOperationalModal(true); }}
            className="flex items-center gap-2 bg-amber-600 hover:bg-amber-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
          >
            <Building2 className="w-4 h-4" /> + Biaya Operasional Kantor
          </button>
        </div>
      </div>

      <div className={`grid grid-cols-1 md:grid-cols-4 ${totalKeluarLainnya > 0 ? 'lg:grid-cols-5' : ''} gap-5`}>
        <div className={`${styles.cardBg} border p-5 rounded-xl`}>
          <p className={`text-xs ${styles.textSub} mb-1`}>Total Kas Masuk (Jamaah)</p>
          <h3 className="text-2xl font-bold text-emerald-500">Rp {totalIncome.toLocaleString('id-ID')}</h3>
        </div>
        <div className={`${styles.cardBg} border p-5 rounded-xl`}>
          <p className={`text-xs ${styles.textSub} mb-1`}>Total Keluar (Vendor & Flight)</p>
          <h3 className="text-2xl font-bold text-rose-500">Rp {totalVendorPaid.toLocaleString('id-ID')}</h3>
        </div>
        <div className={`${styles.cardBg} border p-5 rounded-xl`}>
          <p className={`text-xs ${styles.textSub} mb-1`}>Total Biaya Operasional Kantor</p>
          <h3 className="text-2xl font-bold text-amber-500">Rp {totalOperational.toLocaleString('id-ID')}</h3>
        </div>
        {totalKeluarLainnya > 0 && (
          <div className={`${styles.cardBg} border p-5 rounded-xl`}>
            <p className={`text-xs ${styles.textSub} mb-1`}>Kas Keluar/Masuk Lainnya</p>
            <h3 className="text-2xl font-bold text-orange-500">Rp {totalKeluarLainnya.toLocaleString('id-ID')}</h3>
            <p className={`text-[0.6875rem] ${styles.textSub} mt-1`}>Komisi Mitra/Agen, topup/tarik saldo deposit jamaah, dll — dicatat di modul lain tapi tetap gerakin Kas/Bank.</p>
          </div>
        )}
        <div className={`${styles.cardBg} border p-5 rounded-xl`}>
          <p className={`text-xs ${styles.textSub} mb-1`}>Saldo Kas Bersih Operasional</p>
          <h3 className={`text-2xl font-bold ${netCashflow >= 0 ? 'text-blue-500' : 'text-amber-500'}`}>
            Rp {netCashflow.toLocaleString('id-ID')}
          </h3>
          <p className={`text-[0.6875rem] ${styles.textSub} mt-1`}>Sama dengan Kas Bersih di Laporan Keuangan &gt; Arus Kas.</p>
        </div>
      </div>

      <div className={`flex gap-2 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} pb-2`}>
        <button
          onClick={() => setActiveTab('income')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
            activeTab === 'income' ? `${styles.tabActive} text-emerald-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          Riwayat Setoran Jamaah ({transactions.length})
        </button>
        <button
          onClick={() => setActiveTab('vendor')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
            activeTab === 'vendor' ? `${styles.tabActive} text-rose-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          Riwayat Bayar Vendor ({vendorPayments.length})
        </button>
        <button
          onClick={() => setActiveTab('vendor_bills')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
            activeTab === 'vendor_bills' ? `${styles.tabActive} text-orange-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          Tagihan Vendor ({vendorBills.filter(b => b.status !== 'paid').length})
        </button>
        <button
          onClick={() => setActiveTab('operational')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
            activeTab === 'operational' ? `${styles.tabActive} text-amber-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          Biaya Operasional Kantor ({operationalExpenses.length})
        </button>
        <button
          onClick={() => setActiveTab('deposit_ledger')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
            activeTab === 'deposit_ledger' ? `${styles.tabActive} text-blue-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          <Wallet className="w-3.5 h-3.5" /> Riwayat Deposit Jamaah ({depositLedger.length})
        </button>
        <button
          onClick={() => setActiveTab('vendors_master')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
            activeTab === 'vendors_master' ? `${styles.tabActive} text-rose-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          <Building2 className="w-3.5 h-3.5" /> Data Vendor ({vendorsList.length})
        </button>
        <button
          onClick={() => setActiveTab('settlement_edc')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
            activeTab === 'settlement_edc' ? `${styles.tabActive} text-amber-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          <Clock className="w-3.5 h-3.5" /> Settlement EDC
        </button>
        <button
          onClick={() => setActiveTab('reports')}
          className={`px-4 py-2 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
            activeTab === 'reports' ? `${styles.tabActive} text-indigo-500 border` : `${styles.textSub} hover:${styles.textTitle}`
          }`}
        >
          <FileBarChart className="w-3.5 h-3.5" /> Laporan
        </button>
      </div>

      {activeTab === 'settlement_edc' && (
        <SettlementEdcTab
          isDark={isDark}
          styles={styles}
          financialAccounts={financialAccounts}
          currentUser={currentUser}
          isFinanceRole={isFinanceRole}
          onChanged={fetchData}
        />
      )}

      {activeTab === 'income' && (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <tr>
                  <th className="p-4">Kode Booking / Jamaah</th>
                  <th className="p-4">Paket Travel</th>
                  <th className="p-4">Metode & Catatan</th>
                  <th className="p-4">Tanggal Setor</th>
                  <th className="p-4 text-right">Nominal Masuk</th>
                  <th className="p-4 text-center">Aksi</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {incomeRows.length === 0 ? (
                  <tr>
                    <td colSpan="6" className={`p-8 text-center ${styles.textSub}`}>Belum ada transaksi setoran jamaah.</td>
                  </tr>
                ) : (
                  incomeRows.map((row) => (
                    <tr key={row.key} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                      <td className={`p-4 font-semibold ${styles.textTitle}`}>
                        {row.paxCount > 1 ? `${row.paxCount} Peserta` : (row.jamaahName || '-')}
                        {row.ordererName && (
                          <span className={`block text-[0.6562rem] font-normal ${styles.textSub}`}>
                            {row.ordererName}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (onSelectBooking && row.bookingId) {
                              onSelectBooking(row.bookingId);
                            }
                          }}
                          className="block text-[0.6875rem] text-emerald-500 font-mono hover:underline text-left cursor-pointer"
                        >
                          {row.groupCode} ↗
                        </button>
                      </td>
                      <td className={`p-4 ${styles.textTitle}`}>{row.packageName}</td>
                      <td className="p-4">
                        <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem] mr-1`}>{row.paymentMethod}{row.accountName ? ` - ${row.accountName}` : ''}</span>
                        <span className={styles.textSub}>{row.notes}</span>
                      </td>
                      <td className={`p-4 ${styles.textSub}`}>{formatDateDDMMYYYY(row.createdAt)}</td>
                      <td className="p-4 text-right font-bold text-emerald-500">
                        + Rp {Number(row.amount).toLocaleString('id-ID')}
                      </td>
                      <td className="p-4 text-center">
                        <button
                          onClick={() => handleDeleteIncomeRow(row)}
                          className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                          title="Hapus Transaksi Setoran"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-3 p-3">
            {incomeRows.length === 0 ? (
              <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada transaksi setoran jamaah.</p>
            ) : (
              incomeRows.map((row) => (
                <div key={row.key} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                  <div>
                    <div className={`font-semibold ${styles.textTitle}`}>
                      {row.paxCount > 1 ? `${row.paxCount} Peserta` : (row.jamaahName || '-')}
                    </div>
                    {row.ordererName && (
                      <span className={`block text-[0.6562rem] font-normal ${styles.textSub}`}>{row.ordererName}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (onSelectBooking && row.bookingId) {
                          onSelectBooking(row.bookingId);
                        }
                      }}
                      className="block text-[0.6875rem] text-emerald-500 font-mono hover:underline text-left cursor-pointer"
                    >
                      {row.groupCode} ↗
                    </button>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Paket Travel</span>
                    <div className={styles.textTitle}>{row.packageName}</div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Metode & Catatan</span>
                    <div>
                      <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem] mr-1`}>{row.paymentMethod}{row.accountName ? ` - ${row.accountName}` : ''}</span>
                      <span className={styles.textSub}>{row.notes}</span>
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Tanggal Setor</span>
                    <div className={styles.textSub}>{formatDateDDMMYYYY(row.createdAt)}</div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Nominal Masuk</span>
                    <div className="font-bold text-emerald-500">+ Rp {Number(row.amount).toLocaleString('id-ID')}</div>
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      onClick={() => handleDeleteIncomeRow(row)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                      title="Hapus Transaksi Setoran"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {activeTab === 'vendor' && (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className={`p-4 space-y-3 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <input
              type="search"
              value={vpFilter.q}
              onChange={e => setVpFilter({ ...vpFilter, q: e.target.value })}
              placeholder="Cari vendor, kategori, paket, catatan, nominal, atau tanggal..."
              className={`w-full ${styles.inputBg} border rounded-lg px-3 py-2 text-xs`}
            />
            <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
              <select
                value={vpFilter.vendor}
                onChange={e => setVpFilter({ ...vpFilter, vendor: e.target.value })}
                className={`${styles.inputBg} border rounded-lg px-3 h-10 text-xs w-full`}
              >
                <option value="">Semua vendor</option>
                {vpVendorOptions.map(v => <option key={v} value={v}>{v}</option>)}
              </select>
              <select
                value={vpFilter.category}
                onChange={e => setVpFilter({ ...vpFilter, category: e.target.value })}
                className={`${styles.inputBg} border rounded-lg px-3 h-10 text-xs w-full`}
              >
                <option value="">Semua kategori</option>
                {vpCategoryOptions.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <select
                value={vpFilter.account}
                onChange={e => setVpFilter({ ...vpFilter, account: e.target.value })}
                className={`${styles.inputBg} border rounded-lg px-3 h-10 text-xs w-full`}
              >
                <option value="">Semua rekening / metode</option>
                {vpAccountOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <SearchableSelect
                isDark={isDark}
                inputClassName={`${styles.inputBg} h-10 !py-0 !px-3 text-xs`}
                placeholder="Semua paket"
                emptyOptionLabel="Semua paket"
                pinnedOptions={[{ value: '__none__', label: 'Belum ada paket / keberangkatan' }]}
                value={vpFilter.pkg}
                onChange={(val) => setVpFilter({ ...vpFilter, pkg: val })}
                options={vpPackageOptions}
              />
              <DateRangeFieldID
                isDark={isDark}
                from={vpFilter.from}
                to={vpFilter.to}
                onChange={({ from, to }) => setVpFilter({ ...vpFilter, from, to })}
                className={`${styles.inputBg} border rounded-lg px-3 h-10 text-xs w-full`}
              />
            </div>
            {vpFilterActive && (
              <div className="flex justify-end text-[0.6875rem]">
                <button type="button" onClick={() => setVpFilter(emptyVpFilter)} className="font-semibold text-blue-500 hover:underline">
                  Reset filter
                </button>
              </div>
            )}
          </div>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <tr>
                  <th className="p-4">Nama Vendor / Supplier</th>
                  <th className="p-4">Kategori Layanan</th>
                  <th className="p-4">Paket Terkait</th>
                  <th className="p-4">Dibayar Lewat</th>
                  <th className="p-4">Catatan & Tanggal</th>
                  <th className="p-4 text-right">Nominal Dibayar</th>
                  <th className="p-4 text-center">Aksi</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {filteredVendorPayments.length === 0 ? (
                  <tr>
                    <td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>
                      {vendorPayments.length === 0 ? 'Belum ada riwayat pembayaran vendor.' : 'Nggak ada pembayaran yang cocok dengan pencarian atau filter ini.'}
                    </td>
                  </tr>
                ) : (
                  filteredVendorPayments.map((vp) => (
                    <tr key={vp.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                      <td className={`p-4 font-semibold ${styles.textTitle}`}>{vp.vendorName}</td>
                      <td className="p-4">
                        <span className="bg-rose-500/10 text-rose-500 border border-rose-500/20 px-2.5 py-1 rounded-full font-medium">
                          {vp.category}
                        </span>
                      </td>
                      <td className={`p-4 ${styles.textTitle}`}>
                        {vp.packageName || (vp.packageId ? '' : <span className="text-amber-500 font-medium">Belum ada keberangkatan</span>)}
                        {vp.packageId === 'GLOBAL' && (
                          <span className="block text-[0.6875rem] text-amber-500 font-medium mt-0.5">
                            ⚠ Data lama tanpa paket — review manual
                          </span>
                        )}
                      </td>
                      <td className="p-4">
                        {(() => {
                          const via = vendorPaidVia(vp);
                          return (
                            <>
                              <span className={`font-semibold ${via.missing ? 'text-amber-500' : via.key === '__deposit__' ? 'text-emerald-500' : styles.textTitle}`}>{via.label}</span>
                              {via.method && <span className={`block text-[0.6875rem] ${styles.textSub}`}>{via.method}</span>}
                              {via.billLabel && <span className="block text-[0.6875rem] text-orange-500">{via.billLabel}</span>}
                            </>
                          );
                        })()}
                      </td>
                      <td className={`p-4 ${styles.textSub}`}>
                        {vp.notes}
                        <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(vp.createdAt)}</span>
                        {vp.payMethod === 'Saldo Deposit Vendor' && (
                          <span className="inline-block mt-1 bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">Pakai Saldo Deposit</span>
                        )}
                        {vp.convertedToDeposit && (
                          <span className="inline-block mt-1 ml-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">✓ Dikonversi ke Deposit</span>
                        )}
                        {vp.invoiceCorrected && (
                          <span className="inline-block mt-1 ml-1 bg-amber-500/10 text-amber-500 border border-amber-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">
                            ✓ Invoice Dikoreksi jadi Rp {Number(vp.correctedAmount || 0).toLocaleString('id-ID')}
                          </span>
                        )}
                      </td>
                      <td className="p-4 text-right font-bold text-rose-500">
                        - Rp {Number(vp.amount).toLocaleString('id-ID')}
                        {vp.invoiceCorrected && (
                          <span className="block text-[0.6875rem] font-normal text-amber-500">terkoreksi jadi Rp {Number(vp.correctedAmount || 0).toLocaleString('id-ID')}</span>
                        )}
                      </td>
                      <td className="p-4 text-center">
                        <div className="flex items-center justify-center gap-2">
                          {!vp.packageId && (
                            <button
                              onClick={() => handleOpenAssignPackage(vp)}
                              className={`px-2 py-1 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-orange-500 rounded-lg transition-colors text-[0.6875rem] font-semibold`}
                              title="Tetapkan paket keberangkatan untuk pembayaran ini"
                            >
                              Tetapkan Paket
                            </button>
                          )}
                          {!vp.convertedToDeposit && vp.payMethod !== 'Saldo Deposit Vendor' && (
                            <button
                              onClick={() => handleOpenConvertModal(vp)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                              title="Konversi ke Saldo Deposit (DP batal, nggak hangus)"
                            >
                              <RotateCcw className="w-4 h-4" />
                            </button>
                          )}
                          {!vp.convertedToDeposit && !vp.invoiceCorrected && vp.payMethod !== 'Saldo Deposit Vendor' && (
                            <button
                              onClick={() => handleOpenInvoiceCorrectionModal(vp)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors`}
                              title="Koreksi Invoice Vendor (kelebihan bayar jadi Saldo Deposit, paket tetap jalan)"
                            >
                              <FileEdit className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            onClick={() => handleDeleteVendorPayment(vp)}
                            className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                            title="Hapus Pembayaran Vendor"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-3 p-3">
            {filteredVendorPayments.length === 0 ? (
              <p className={`p-8 text-center text-xs ${styles.textSub}`}>
                {vendorPayments.length === 0 ? 'Belum ada riwayat pembayaran vendor.' : 'Nggak ada pembayaran yang cocok dengan pencarian atau filter ini.'}
              </p>
            ) : (
              filteredVendorPayments.map((vp) => (
                <div key={vp.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                  <div className={`font-semibold ${styles.textTitle}`}>{vp.vendorName}</div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Kategori Layanan</span>
                    <div>
                      <span className="bg-rose-500/10 text-rose-500 border border-rose-500/20 px-2.5 py-1 rounded-full font-medium inline-block">
                        {vp.category}
                      </span>
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Paket Terkait</span>
                    <div className={styles.textTitle}>
                      {vp.packageName || (vp.packageId ? '' : <span className="text-amber-500 font-medium">Belum ada keberangkatan</span>)}
                      {vp.packageId === 'GLOBAL' && (
                        <span className="block text-[0.6875rem] text-amber-500 font-medium mt-0.5">
                          ⚠ Data lama tanpa paket — review manual
                        </span>
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Dibayar Lewat</span>
                    {(() => {
                      const via = vendorPaidVia(vp);
                      return (
                        <div>
                          <span className={`font-semibold ${via.missing ? 'text-amber-500' : via.key === '__deposit__' ? 'text-emerald-500' : styles.textTitle}`}>{via.label}</span>
                          {via.method && <span className={`ml-1 ${styles.textSub}`}>· {via.method}</span>}
                          {via.billLabel && <span className="block text-[0.6875rem] text-orange-500">{via.billLabel}</span>}
                        </div>
                      );
                    })()}
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Catatan & Tanggal</span>
                    <div className={styles.textSub}>
                      {vp.notes}
                      <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(vp.createdAt)}</span>
                      {vp.payMethod === 'Saldo Deposit Vendor' && (
                        <span className="inline-block mt-1 bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">Pakai Saldo Deposit</span>
                      )}
                      {vp.convertedToDeposit && (
                        <span className="inline-block mt-1 ml-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">✓ Dikonversi ke Deposit</span>
                      )}
                      {vp.invoiceCorrected && (
                        <span className="inline-block mt-1 ml-1 bg-amber-500/10 text-amber-500 border border-amber-500/20 px-2 py-0.5 rounded-full text-[0.6875rem] font-medium">
                          ✓ Invoice Dikoreksi jadi Rp {Number(vp.correctedAmount || 0).toLocaleString('id-ID')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Nominal Dibayar</span>
                    <div className="font-bold text-rose-500">- Rp {Number(vp.amount).toLocaleString('id-ID')}</div>
                    {vp.invoiceCorrected && (
                      <div className="text-[0.6875rem] text-amber-500">terkoreksi jadi Rp {Number(vp.correctedAmount || 0).toLocaleString('id-ID')}</div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {!vp.packageId && (
                      <button
                        onClick={() => handleOpenAssignPackage(vp)}
                        className={`px-2 py-1 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-orange-500 rounded-lg transition-colors text-[0.6875rem] font-semibold`}
                        title="Tetapkan paket keberangkatan untuk pembayaran ini"
                      >
                        Tetapkan Paket
                      </button>
                    )}
                    {!vp.convertedToDeposit && vp.payMethod !== 'Saldo Deposit Vendor' && (
                      <button
                        onClick={() => handleOpenConvertModal(vp)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                        title="Konversi ke Saldo Deposit (DP batal, nggak hangus)"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                    )}
                    {!vp.convertedToDeposit && !vp.invoiceCorrected && vp.payMethod !== 'Saldo Deposit Vendor' && (
                      <button
                        onClick={() => handleOpenInvoiceCorrectionModal(vp)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors`}
                        title="Koreksi Invoice Vendor (kelebihan bayar jadi Saldo Deposit, paket tetap jalan)"
                      >
                        <FileEdit className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      onClick={() => handleDeleteVendorPayment(vp)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                      title="Hapus Pembayaran Vendor"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {activeTab === 'vendor_bills' && (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className={`p-4 flex flex-col md:flex-row gap-2 md:items-center border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <input
              type="search"
              value={billFilter.q}
              onChange={e => setBillFilter({ ...billFilter, q: e.target.value })}
              placeholder="Cari vendor, no. tagihan, kategori, paket, catatan, nominal, atau tanggal..."
              className={`flex-1 ${styles.inputBg} border rounded-lg px-3 py-2 text-xs`}
            />
            <select
              value={billFilter.status}
              onChange={e => setBillFilter({ ...billFilter, status: e.target.value })}
              className={`${styles.inputBg} border rounded-lg px-3 h-9 text-xs md:w-44`}
            >
              <option value="">Semua status</option>
              <option value="unpaid">Belum Dibayar</option>
              <option value="partial">Sebagian</option>
              <option value="paid">Lunas</option>
            </select>
            {billFilterActive && (
              <button type="button" onClick={() => setBillFilter(emptyBillFilter)} className="text-[0.6875rem] font-semibold text-blue-500 hover:underline whitespace-nowrap">
                Reset
              </button>
            )}
            <button
              onClick={handleOpenNewVendorBill}
              className="flex items-center gap-1.5 px-3 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded-lg text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" /> Catat Tagihan Vendor Baru
            </button>
          </div>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <tr>
                  <th className="p-4">Vendor / No. Tagihan</th>
                  <th className="p-4">Kategori</th>
                  <th className="p-4">Paket Terkait</th>
                  <th className="p-4">Tgl Tagihan / Jatuh Tempo</th>
                  <th className="p-4 text-right">Nominal / Sisa</th>
                  <th className="p-4 text-center">Status</th>
                  <th className="p-4 text-center">Aksi</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {filteredVendorBills.length === 0 ? (
                  <tr><td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>{vendorBills.length === 0 ? 'Belum ada tagihan vendor tercatat.' : 'Nggak ada tagihan yang cocok dengan pencarian atau filter ini.'}</td></tr>
                ) : (
                  filteredVendorBills
                    .map((bill) => {
                      const sisa = Number(bill.amount) - Number(bill.amountPaid || 0);
                      const statusStyle = bill.status === 'paid'
                        ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20'
                        : bill.status === 'partial'
                          ? 'bg-amber-500/10 text-amber-500 border-amber-500/20'
                          : 'bg-rose-500/10 text-rose-500 border-rose-500/20';
                      const statusLabel = bill.status === 'paid' ? 'Lunas' : bill.status === 'partial' ? 'Sebagian' : 'Belum Dibayar';
                      return (
                        <tr key={bill.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                          <td className={`p-4 font-semibold ${styles.textTitle}`}>
                            {bill.vendorName}
                            {bill.billNumber && <span className={`block text-[0.6875rem] font-normal ${styles.textSub}`}>No. {bill.billNumber}</span>}
                          </td>
                          <td className="p-4">
                            <span className="bg-orange-500/10 text-orange-500 border border-orange-500/20 px-2.5 py-1 rounded-full font-medium">{bill.category}</span>
                          </td>
                          <td className={`p-4 ${styles.textSub}`}>{bill.packageName || '-'}</td>
                          <td className={`p-4 ${styles.textSub}`}>
                            {formatDateDDMMYYYY(bill.billDate)}
                            {bill.dueDate && <span className="block text-[0.6875rem]">Jatuh tempo: {formatDateDDMMYYYY(bill.dueDate)}</span>}
                          </td>
                          <td className="p-4 text-right">
                            <div className={`font-bold ${styles.textTitle}`}>Rp {Number(bill.amount).toLocaleString('id-ID')}</div>
                            {sisa > 0 && bill.status !== 'unpaid' && (
                              <div className="text-[0.6875rem] text-amber-500">Sisa Rp {sisa.toLocaleString('id-ID')}</div>
                            )}
                          </td>
                          <td className="p-4 text-center">
                            <span className={`px-2.5 py-1 rounded-full border font-medium ${statusStyle}`}>{statusLabel}</span>
                          </td>
                          <td className="p-4 text-center">
                            {bill.status !== 'paid' && (
                              <button
                                onClick={() => handleOpenPayBill(bill)}
                                className="px-2.5 py-1.5 mr-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[0.6875rem] font-semibold transition-colors"
                                title="Catat pembayaran untuk tagihan ini"
                              >
                                Bayar
                              </button>
                            )}
                            <button
                              onClick={() => handleOpenEditVendorBill(bill)}
                              className={`p-1.5 mr-1 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-sky-500 rounded-lg transition-colors`}
                              title="Edit Tagihan Vendor"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleDeleteVendorBill(bill)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                              title="Hapus Tagihan Vendor"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })
                )}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-3 p-3">
            {filteredVendorBills.length === 0 ? (
              <p className={`p-8 text-center text-xs ${styles.textSub}`}>{vendorBills.length === 0 ? 'Belum ada tagihan vendor tercatat.' : 'Nggak ada tagihan yang cocok dengan pencarian atau filter ini.'}</p>
            ) : (
              filteredVendorBills
                .map((bill) => {
                  const sisa = Number(bill.amount) - Number(bill.amountPaid || 0);
                  const statusStyle = bill.status === 'paid'
                    ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20'
                    : bill.status === 'partial'
                      ? 'bg-amber-500/10 text-amber-500 border-amber-500/20'
                      : 'bg-rose-500/10 text-rose-500 border-rose-500/20';
                  const statusLabel = bill.status === 'paid' ? 'Lunas' : bill.status === 'partial' ? 'Sebagian' : 'Belum Dibayar';
                  return (
                    <div key={bill.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                      <div className="flex justify-between items-start">
                        <div className={`font-semibold ${styles.textTitle}`}>
                          {bill.vendorName}
                          {bill.billNumber && <span className={`block text-[0.6875rem] font-normal ${styles.textSub}`}>No. {bill.billNumber}</span>}
                        </div>
                        <span className={`px-2 py-0.5 rounded-full border font-medium text-[0.6875rem] ${statusStyle}`}>{statusLabel}</span>
                      </div>
                      <div><span className="bg-orange-500/10 text-orange-500 border border-orange-500/20 px-2.5 py-1 rounded-full font-medium">{bill.category}</span></div>
                      <div className={styles.textSub}>Paket: {bill.packageName || '-'}</div>
                      <div className={styles.textSub}>
                        {formatDateDDMMYYYY(bill.billDate)}
                        {bill.dueDate && ` • Jatuh tempo: ${formatDateDDMMYYYY(bill.dueDate)}`}
                      </div>
                      <div className={`font-bold ${styles.textTitle}`}>Rp {Number(bill.amount).toLocaleString('id-ID')}</div>
                      {sisa > 0 && bill.status !== 'unpaid' && <div className="text-amber-500">Sisa Rp {sisa.toLocaleString('id-ID')}</div>}
                      {bill.status !== 'paid' && (
                        <button
                          onClick={() => handleOpenPayBill(bill)}
                          className="px-2.5 py-1.5 mr-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[0.6875rem] font-semibold transition-colors"
                          title="Catat pembayaran untuk tagihan ini"
                        >
                          Bayar
                        </button>
                      )}
                      <button
                        onClick={() => handleOpenEditVendorBill(bill)}
                        className={`p-1.5 mr-1 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-sky-500 rounded-lg transition-colors`}
                        title="Edit Tagihan Vendor"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDeleteVendorBill(bill)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                        title="Hapus Tagihan Vendor"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  );
                })
            )}
          </div>
        </div>
      )}

      {activeTab === 'operational' && (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <tr>
                  <th className="p-4">Kategori</th>
                  <th className="p-4">Catatan & Tanggal</th>
                  <th className="p-4 text-right">Nominal Keluar</th>
                  <th className="p-4 text-center">Aksi</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {operationalExpenses.length === 0 ? (
                  <tr>
                    <td colSpan="4" className={`p-8 text-center ${styles.textSub}`}>Belum ada catatan biaya operasional kantor.</td>
                  </tr>
                ) : (
                  sortedOperationalExpenses.map((op) => (
                    <tr key={op.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                      <td className="p-4">
                        <span className="bg-amber-500/10 text-amber-500 border border-amber-500/20 px-2.5 py-1 rounded-full font-medium">
                          {op.category}
                        </span>
                      </td>
                      <td className={`p-4 ${styles.textSub}`}>
                        {op.notes || '-'}
                        <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(op.expenseDate || op.createdAt)}</span>
                      </td>
                      <td className="p-4 text-right font-bold text-amber-500">
                        - Rp {Number(op.amount).toLocaleString('id-ID')}
                      </td>
                      <td className="p-4 text-center">
                        {(op.source === 'income_payment_mdr' || op.source === 'intercompany') ? (
                          <span className="inline-block text-[0.6875rem] px-2 py-1 rounded-full bg-slate-500/10 text-slate-400 border border-slate-500/20">{op.source === 'intercompany' ? 'Otomatis (dari Antar PT)' : 'Otomatis (dari setoran EDC)'}</span>
                        ) : (
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            onClick={() => handleEditOperationalExpense(op)}
                            className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                            title="Edit Biaya Operasional"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDeleteOperationalExpense(op)}
                            className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                            title="Hapus Biaya Operasional"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-3 p-3">
            {operationalExpenses.length === 0 ? (
              <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada catatan biaya operasional kantor.</p>
            ) : (
              sortedOperationalExpenses.map((op) => (
                <div key={op.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                  <div>
                    <span className="bg-amber-500/10 text-amber-500 border border-amber-500/20 px-2.5 py-1 rounded-full font-medium inline-block">
                      {op.category}
                    </span>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Catatan & Tanggal</span>
                    <div className={styles.textSub}>
                      {op.notes || '-'}
                      <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(op.expenseDate || op.createdAt)}</span>
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Nominal Keluar</span>
                    <div className="font-bold text-amber-500">- Rp {Number(op.amount).toLocaleString('id-ID')}</div>
                  </div>
                  {(op.source === 'income_payment_mdr' || op.source === 'intercompany') ? (
                    <div className="pt-1"><span className="inline-block text-[0.6875rem] px-2 py-1 rounded-full bg-slate-500/10 text-slate-400 border border-slate-500/20">{op.source === 'intercompany' ? 'Otomatis (dari Antar PT)' : 'Otomatis (dari setoran EDC)'}</span></div>
                  ) : (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      onClick={() => handleEditOperationalExpense(op)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                      title="Edit Biaya Operasional"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => handleDeleteOperationalExpense(op)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                      title="Hapus Biaya Operasional"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {activeTab === 'deposit_ledger' && (() => {
        // Badge tipe baris — cuma 'topup' & 'withdrawal' yang lahir dari 2
        // modal di tab ini (Tambah Deposit / Pengembalian Saldo Deposit),
        // makanya cuma 2 tipe itu yang dikasih tombol Edit/Hapus. Tipe lain
        // ('usage' = dipakai bayar setoran, 'refund_conversion' = konversi
        // refund booking batal jadi saldo) itu EFEK SAMPING otomatis dari
        // transaksi lain (BookingsModule.jsx/FinanceModule.jsx) — sengaja
        // read-only di sini, koreksinya lewat transaksi asalnya masing-masing.
        const typeBadge = (type) => {
          const map = {
            topup: { label: 'Titip Deposit', cls: 'bg-blue-500/10 text-blue-500 border-blue-500/20' },
            withdrawal: { label: 'Pengembalian', cls: 'bg-amber-500/10 text-amber-500 border-amber-500/20' },
            usage: { label: 'Dipakai Bayar Setoran', cls: 'bg-slate-500/10 text-slate-400 border-slate-500/20' },
            usage_reversal: { label: 'Batal Pakai (Hapus/Koreksi Setoran)', cls: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20' },
            refund_conversion: { label: 'Konversi Refund Batal', cls: 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20' },
            excess_conversion: { label: 'Kelebihan (Tagihan Turun)', cls: 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20' },
          };
          return map[type] || { label: type || '-', cls: 'bg-slate-500/10 text-slate-400 border-slate-500/20' };
        };
        const sortedLedger = [...depositLedger].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        const renderActions = (entry) => (
          entry.type === 'topup' || entry.type === 'withdrawal' ? (
            <div className="flex items-center justify-center gap-1.5">
              <button
                onClick={() => handleEditDepositLedgerEntry(entry)}
                className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                title="Edit"
              >
                <Pencil className="w-4 h-4" />
              </button>
              <button
                onClick={() => handleDeleteDepositLedgerEntry(entry)}
                className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                title="Hapus"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <span className={`text-[0.6875rem] ${styles.textSub}`}>Otomatis</span>
          )
        );
        return (
          <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                  <tr>
                    <th className="p-4">Jamaah / Pemesan</th>
                    <th className="p-4">Tipe</th>
                    <th className="p-4">Catatan & Tanggal</th>
                    <th className="p-4 text-right">Nominal</th>
                    <th className="p-4 text-center">Aksi</th>
                  </tr>
                </thead>
                <tbody className={`divide-y ${styles.tableRowBorder}`}>
                  {sortedLedger.length === 0 ? (
                    <tr>
                      <td colSpan="5" className={`p-8 text-center ${styles.textSub}`}>Belum ada riwayat deposit jamaah.</td>
                    </tr>
                  ) : (
                    sortedLedger.map((entry) => {
                      const badge = typeBadge(entry.type);
                      const amt = Number(entry.amount) || 0;
                      return (
                        <tr key={entry.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                          <td className={`p-4 font-semibold ${styles.textTitle}`}>{entry.customerName || '-'}</td>
                          <td className="p-4">
                            <span className={`${badge.cls} border px-2 py-0.5 rounded-full text-[0.6875rem] font-medium`}>{badge.label}</span>
                          </td>
                          <td className={`p-4 ${styles.textSub}`}>
                            {entry.notes || '-'}
                            {entry.accountName && <span className="block text-[0.6875rem] text-slate-400">{entry.accountName}</span>}
                            <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(entry.createdAt)}</span>
                          </td>
                          <td className={`p-4 text-right font-bold ${amt >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                            {amt >= 0 ? '+' : '-'} Rp {Math.abs(amt).toLocaleString('id-ID')}
                          </td>
                          <td className="p-4 text-center">{renderActions(entry)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <div className="md:hidden space-y-3 p-3">
              {sortedLedger.length === 0 ? (
                <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada riwayat deposit jamaah.</p>
              ) : (
                sortedLedger.map((entry) => {
                  const badge = typeBadge(entry.type);
                  const amt = Number(entry.amount) || 0;
                  return (
                    <div key={entry.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                      <div className="flex items-center justify-between">
                        <span className={`font-semibold ${styles.textTitle}`}>{entry.customerName || '-'}</span>
                        <span className={`${badge.cls} border px-2 py-0.5 rounded-full text-[0.6875rem] font-medium`}>{badge.label}</span>
                      </div>
                      <div>
                        <span className="text-[0.6875rem] opacity-60 uppercase">Catatan & Tanggal</span>
                        <div className={styles.textSub}>
                          {entry.notes || '-'}
                          {entry.accountName && <span className="block text-[0.6875rem] text-slate-400">{entry.accountName}</span>}
                          <span className="block text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(entry.createdAt)}</span>
                        </div>
                      </div>
                      <div>
                        <span className="text-[0.6875rem] opacity-60 uppercase">Nominal</span>
                        <div className={`font-bold ${amt >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {amt >= 0 ? '+' : '-'} Rp {Math.abs(amt).toLocaleString('id-ID')}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">{renderActions(entry)}</div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        );
      })()}

      {activeTab === 'vendors_master' && (
        <div className="space-y-4">
          <div className={`${styles.cardBg} border rounded-xl p-4 flex justify-between items-center`}>
            <div>
              <p className={`text-xs font-medium ${styles.textSub}`}>Total Saldo Deposit Seluruh Vendor</p>
              <p className={`text-xl font-bold ${styles.textTitle}`}>
                Rp {vendorsList.reduce((acc, v) => acc + (Number(v.depositBalance) || 0), 0).toLocaleString('id-ID')}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 justify-end">
            <button
              onClick={() => {
                setEditingVendorMasterId(null);
                setVendorMasterForm({ name: '', category: vendorCategories[0] });
                setShowVendorMasterModal(true);
              }}
              className="flex items-center gap-2 bg-rose-600 hover:bg-rose-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
            >
              <Building2 className="w-4 h-4" /> + Tambah Vendor
            </button>
            <button
              onClick={() => handleOpenVendorTopup(null)}
              className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
            >
              <Wallet className="w-4 h-4" /> + Top Up Deposit Vendor
            </button>
            </div>
          </div>

          <p className={`text-[0.6562rem] ${styles.textSub}`}>
            Saldo Deposit Vendor nampung DP yang belum ditentukan keberangkatannya (lewat tombol "Top Up Deposit Vendor") atau DP yang batal (trip cancel) tapi nggak hangus. Bisa dipakai lagi buat booking berikutnya ke vendor yang sama, lewat pilihan "Metode Bayar: Saldo Deposit Vendor" di form Bayar Vendor.
          </p>

          <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                  <tr>
                    <th className="p-4">Nama Vendor</th>
                    <th className="p-4">Kategori</th>
                    <th className="p-4 text-right">Saldo Deposit</th>
                    <th className="p-4 text-center">Aksi</th>
                  </tr>
                </thead>
                <tbody className={`divide-y ${styles.tableRowBorder}`}>
                  {vendorsList.length === 0 ? (
                    <tr>
                      <td colSpan="4" className={`p-8 text-center ${styles.textSub}`}>Belum ada vendor. Tambahkan dulu biar bisa dipilih pas catat "Bayar Vendor".</td>
                    </tr>
                  ) : (
                    vendorsList.map(v => (
                      <tr key={v.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                        <td className={`p-4 font-semibold ${styles.textTitle}`}>{v.name}</td>
                        <td className="p-4">
                          <span className="bg-rose-500/10 text-rose-500 border border-rose-500/20 px-2.5 py-1 rounded-full font-medium">
                            {v.category}
                          </span>
                        </td>
                        <td className={`p-4 text-right font-bold ${Number(v.depositBalance || 0) > 0 ? 'text-emerald-500' : styles.textTitle}`}>
                          Rp {Number(v.depositBalance || 0).toLocaleString('id-ID')}
                        </td>
                        <td className="p-4 text-center">
                          <div className="flex items-center justify-center gap-2">
                            <button
                              onClick={() => handleOpenVendorLedger(v)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                              title="Riwayat Mutasi Saldo Deposit"
                            >
                              <History className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleOpenVendorTopup(v)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                              title="Top Up Deposit (DP ke Vendor)"
                            >
                              <Plus className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleOpenVendorRefund(v)}
                              disabled={Number(v.depositBalance || 0) <= 0}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed`}
                              title="Pengembalian Deposit ke Rekening Kantor"
                            >
                              <RotateCcw className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleOpenVendorDepositAdjust(v)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                              title="Tambah/Koreksi Saldo Deposit"
                            >
                              <Wallet className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleEditVendorMaster(v)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                              title="Edit Vendor"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleDeleteVendorMaster(v)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                              title="Hapus Vendor"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="md:hidden space-y-3 p-3">
              {vendorsList.length === 0 ? (
                <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada vendor. Tambahkan dulu biar bisa dipilih pas catat "Bayar Vendor".</p>
              ) : (
                vendorsList.map(v => (
                  <div key={v.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                    <div className={`font-semibold ${styles.textTitle}`}>{v.name}</div>
                    <div>
                      <span className="text-[0.6875rem] opacity-60 uppercase">Kategori</span>
                      <div>
                        <span className="bg-rose-500/10 text-rose-500 border border-rose-500/20 px-2.5 py-1 rounded-full font-medium inline-block">
                          {v.category}
                        </span>
                      </div>
                    </div>
                    <div>
                      <span className="text-[0.6875rem] opacity-60 uppercase">Saldo Deposit</span>
                      <div className={`font-bold ${Number(v.depositBalance || 0) > 0 ? 'text-emerald-500' : styles.textTitle}`}>
                        Rp {Number(v.depositBalance || 0).toLocaleString('id-ID')}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        onClick={() => handleOpenVendorLedger(v)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                        title="Riwayat Mutasi Saldo Deposit"
                      >
                        <History className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleOpenVendorTopup(v)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                        title="Top Up Deposit (DP ke Vendor)"
                      >
                        <Plus className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleOpenVendorRefund(v)}
                        disabled={Number(v.depositBalance || 0) <= 0}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed`}
                        title="Pengembalian Deposit ke Rekening Kantor"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleOpenVendorDepositAdjust(v)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                        title="Tambah/Koreksi Saldo Deposit"
                      >
                        <Wallet className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleEditVendorMaster(v)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                        title="Edit Vendor"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDeleteVendorMaster(v)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                        title="Hapus Vendor"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'reports' && (
        <div className="space-y-4">
          {/* Sub-tab strip Laporan — tambah sibling baru di sini kalau ada
              laporan baru lagi ke depannya, misal:
              { key: 'komisi_partner', label: 'Komisi Partner' } */}
          <div className={`flex gap-2 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} pb-2`}>
            <button
              onClick={() => setReportsSubTab('closing_tc')}
              className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
                reportsSubTab === 'closing_tc' ? `${styles.tabActive} text-indigo-500 border` : `${styles.textSub} hover:${styles.textTitle}`
              }`}
            >
              Closing TC
            </button>
            <button
              onClick={() => setReportsSubTab('lead_source')}
              className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
                reportsSubTab === 'lead_source' ? `${styles.tabActive} text-indigo-500 border` : `${styles.textSub} hover:${styles.textTitle}`
              }`}
            >
              Sumber Lead
            </button>
            <button
              onClick={() => setReportsSubTab('deposit_jamaah')}
              className={`px-4 py-2 rounded-lg text-xs font-medium transition-all ${
                reportsSubTab === 'deposit_jamaah' ? `${styles.tabActive} text-indigo-500 border` : `${styles.textSub} hover:${styles.textTitle}`
              }`}
            >
              Saldo Deposit Jamaah
            </button>
            {/* — sub-tab laporan berikutnya nyusul di sini — */}
          </div>

          {reportsSubTab === 'closing_tc' && (
            <div className="space-y-4">
              <div className={`${styles.cardBg} border rounded-xl overflow-hidden p-4`}>
                <div className="flex flex-col gap-3 mb-4">
                  <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-3">
                    <div>
                      <h4 className={`text-sm font-bold ${styles.textTitle} flex items-center gap-2`}>
                        <FileBarChart className="w-4 h-4 text-indigo-500" /> Laporan Closing TC & Komisi
                      </h4>
                      <p className={`text-xs ${styles.textSub} mt-1`}>
                        Rekap jumlah closingan (omset) dan jumlah pax per Travel Consultant, dipecah per kategori destinasi — booking yang dibatalkan sudah dikeluarkan dari total, biar sinkron sama Neraca. Download CSV berisi rincian lengkap per booking (tanggal transaksi, kode booking, nama jamaah, dsb), termasuk booking yang batal (nilainya dikosongin, cuma buat jejak).
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="month"
                        title="Pilih Bulan (cepat)"
                        className={`${styles.inputBg} rounded-lg p-2 text-xs border`}
                        value={closingTcQuickMonth}
                        onChange={e => {
                          const monthKey = e.target.value;
                          setClosingTcQuickMonth(monthKey);
                          const range = getMonthBoundaries(monthKey);
                          if (range) {
                            setClosingTcStartDate(range.start);
                            setClosingTcEndDate(range.end);
                          }
                        }}
                      />
                      <div className="flex items-center gap-1.5">
                        <DateFieldID
                          className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`}
                          value={closingTcStartDate}
                          max={closingTcEndDate || undefined}
                          onChange={(val) => setClosingTcStartDate(val)}
                        />
                        <span className={`text-xs ${styles.textSub}`}>s/d</span>
                        <DateFieldID
                          className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`}
                          value={closingTcEndDate}
                          min={closingTcStartDate || undefined}
                          onChange={(val) => setClosingTcEndDate(val)}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleDownloadClosingTcCSV}
                      className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" /> Download CSV
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className={`${styles.innerBg} border p-4 rounded-xl`}>
                    <p className={`text-xs ${styles.textSub} mb-1`}>Total Closingan Semua TC</p>
                    <h3 className="text-xl font-bold text-emerald-500">
                      Rp {closingTcGrandTotal.totalClosing.toLocaleString('id-ID')}
                    </h3>
                  </div>
                  <div className={`${styles.innerBg} border p-4 rounded-xl`}>
                    <p className={`text-xs ${styles.textSub} mb-1`}>Total Pax Semua TC</p>
                    <h3 className={`text-xl font-bold ${styles.textTitle}`}>
                      {closingTcGrandTotal.totalPax.toLocaleString('id-ID')}
                    </h3>
                  </div>
                </div>
              </div>

              <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                      <tr>
                        <th className="p-4 w-8"></th>
                        <th className="p-4">Nama TC</th>
                        <th className="p-4 text-right">Total Closingan</th>
                        <th className="p-4 text-right">Total Pax</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {closingTcSummary.length === 0 ? (
                        <tr>
                          <td colSpan="4" className={`p-8 text-center ${styles.textSub}`}>Belum ada closingan dari TC di periode ini.</td>
                        </tr>
                      ) : (
                        closingTcSummary.map(tc => {
                          const isExpanded = expandedClosingTcIds.includes(tc.tcId);
                          return (
                            <React.Fragment key={tc.tcId}>
                              <tr className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                                <td className="p-4">
                                  <button
                                    type="button"
                                    onClick={() => toggleClosingTcExpand(tc.tcId)}
                                    className={`p-1 rounded ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`}
                                    title={isExpanded ? 'Sembunyikan rincian' : 'Lihat rincian per destinasi'}
                                  >
                                    {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                                  </button>
                                </td>
                                <td className={`p-4 font-semibold ${styles.textTitle}`}>{tc.tcName}</td>
                                <td className="p-4 text-right font-bold text-emerald-500">
                                  Rp {tc.totalClosing.toLocaleString('id-ID')}
                                </td>
                                <td className={`p-4 text-right ${styles.textTitle}`}>{tc.totalPax}</td>
                              </tr>
                              {isExpanded && (
                                <tr>
                                  <td colSpan="4" className="p-0">
                                    <div className={`${styles.innerBg} border-y m-3 rounded-lg overflow-hidden`}>
                                      <table className="w-full text-left text-[0.6875rem]">
                                        <thead className={`${styles.tableHeaderBg} uppercase`}>
                                          <tr>
                                            <th className="p-3">Kategori Destinasi</th>
                                            <th className="p-3 text-right">Jumlah Closingan (Rp)</th>
                                            <th className="p-3 text-right">Jumlah Pax</th>
                                          </tr>
                                        </thead>
                                        <tbody className={`divide-y ${styles.tableRowBorder}`}>
                                          {tc.byDestination.map(dest => (
                                            <tr key={dest.category}>
                                              <td className={`p-3 ${styles.textTitle}`}>{dest.category}</td>
                                              <td className="p-3 text-right text-emerald-500">Rp {dest.closing.toLocaleString('id-ID')}</td>
                                              <td className={`p-3 text-right ${styles.textSub}`}>{dest.pax}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden space-y-3 p-3">
                  {closingTcSummary.length === 0 ? (
                    <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada closingan dari TC di periode ini.</p>
                  ) : (
                    closingTcSummary.map(tc => {
                      const isExpanded = expandedClosingTcIds.includes(tc.tcId);
                      return (
                        <div key={tc.tcId} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                          <div className="flex items-center justify-between">
                            <div className={`font-semibold ${styles.textTitle}`}>{tc.tcName}</div>
                            <button
                              type="button"
                              onClick={() => toggleClosingTcExpand(tc.tcId)}
                              className={`p-1 rounded ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`}
                              title={isExpanded ? 'Sembunyikan rincian' : 'Lihat rincian per destinasi'}
                            >
                              {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                            </button>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Total Closingan</span>
                            <div className="font-bold text-emerald-500">Rp {tc.totalClosing.toLocaleString('id-ID')}</div>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Total Pax</span>
                            <div className={styles.textTitle}>{tc.totalPax}</div>
                          </div>
                          {isExpanded && (
                            <div className={`${styles.cardBg} border rounded-lg p-2 space-y-2 mt-2`}>
                              {tc.byDestination.map(dest => (
                                <div key={dest.category} className="flex justify-between items-center text-[0.6875rem]">
                                  <span className={styles.textTitle}>{dest.category}</span>
                                  <span className="text-right">
                                    <span className="block text-emerald-500">Rp {dest.closing.toLocaleString('id-ID')}</span>
                                    <span className={styles.textSub}>{dest.pax} pax</span>
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}

          {reportsSubTab === 'lead_source' && (
            <div className="space-y-4">
              <div className={`${styles.cardBg} border rounded-xl p-4`}>
                <div className="flex flex-col sm:flex-row justify-between sm:items-start gap-3 mb-4">
                  <div>
                    <h4 className={`text-sm font-bold ${styles.textTitle}`}>Sumber Lead per Bulan</h4>
                    <p className={`text-xs ${styles.textSub} mt-1`}>
                      Komposisi {leadSourceMetric === 'seat' ? 'seat' : 'closing'} per sumber lead untuk bulan terpilih. Sumber dengan kontribusi kecil digabung ke "Lainnya".
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      className={`${styles.inputBg} rounded-lg p-2 text-xs border`}
                      value={leadSourcePeriod}
                      onChange={e => setLeadSourcePeriod(e.target.value)}
                    >
                      {!leadSourceAvailablePeriods.includes(leadSourcePeriod) && (
                        <option value={leadSourcePeriod}>{formatPeriodLabel(leadSourcePeriod)}</option>
                      )}
                      {leadSourceAvailablePeriods.map(p => (
                        <option key={p} value={p}>{formatPeriodLabel(p)}</option>
                      ))}
                    </select>
                    <div className={`flex items-center rounded-lg border ${isDark ? 'border-slate-700' : 'border-slate-200'} overflow-hidden text-xs font-medium`}>
                      <button
                        type="button"
                        onClick={() => setLeadSourceMetric('purchase')}
                        className={`px-3 py-2 transition-colors ${
                          leadSourceMetric === 'purchase' ? 'bg-indigo-600 text-white' : `${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-white text-slate-600 hover:bg-slate-100'}`
                        }`}
                      >
                        Purchase
                      </button>
                      <button
                        type="button"
                        onClick={() => setLeadSourceMetric('seat')}
                        className={`px-3 py-2 transition-colors border-l ${isDark ? 'border-slate-700' : 'border-slate-200'} ${
                          leadSourceMetric === 'seat' ? 'bg-indigo-600 text-white' : `${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-white text-slate-600 hover:bg-slate-100'}`
                        }`}
                      >
                        Seat
                      </button>
                    </div>
                  </div>
                </div>

                {leadSourceReport.total === 0 ? (
                  <div className={`p-10 text-center text-xs ${styles.textSub}`}>Belum ada data booking dengan Sumber Lead terisi untuk periode ini.</div>
                ) : (
                  <div className="flex flex-col md:flex-row items-center gap-8 py-2">
                    <div
                      className="w-56 h-56 rounded-full flex-shrink-0"
                      style={{ background: leadSourceConicGradient }}
                      title={`Total: ${leadSourceReport.total}`}
                    />
                    <div className="flex-1 w-full space-y-2">
                      {leadSourceReport.slices.map((s) => (
                        <div key={s.label} className="flex items-center justify-between gap-3 text-xs">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: s.color }} />
                            <span className={`${styles.textTitle} truncate`}>{s.label}</span>
                          </div>
                          <span className={`${styles.textSub} whitespace-nowrap`}>
                            {s.count} ({s.percent.toFixed(0)}%)
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {reportsSubTab === 'deposit_jamaah' && (
            <div className="space-y-4">
              <div className={`${styles.cardBg} border rounded-xl p-4`}>
                <div className="flex flex-col sm:flex-row justify-between sm:items-start gap-3 mb-4">
                  <div>
                    <h4 className={`text-sm font-bold ${styles.textTitle} flex items-center gap-2`}>
                      <Wallet className="w-4 h-4 text-blue-500" /> Saldo Deposit Jamaah
                    </h4>
                    <p className={`text-xs ${styles.textSub} mt-1`}>
                      Semua jamaah yang MASIH punya saldo deposit (dari Titip Deposit manual atau konversi refund booking batal) — ini kewajiban WHI (Utang Deposit Jamaah) yang belum dipakai/dicairkan.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingWithdrawDepositId(null);
                        setWithdrawDepositForm({ customerId: '', amount: '', accountId: '', notes: 'Pengembalian saldo deposit (transfer balik ke jamaah)', date: todayISODate() });
                        setShowWithdrawDepositModal(true);
                      }}
                      className="flex items-center gap-1.5 bg-amber-600 hover:bg-amber-500 text-white px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> + Pengembalian Deposit
                    </button>
                    <input
                      type="text"
                      placeholder="Cari nama / kode jamaah..."
                      className={`${styles.inputBg} rounded-lg p-2 text-xs border w-full sm:w-56`}
                      value={depositReportSearch}
                      onChange={e => setDepositReportSearch(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={handleDownloadDepositReportCSV}
                      disabled={depositCustomersReport.length === 0}
                      className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap disabled:opacity-50"
                    >
                      <Download className="w-3.5 h-3.5" /> Download CSV
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
                  <div className={`${styles.innerBg} border p-4 rounded-xl`}>
                    <p className={`text-xs ${styles.textSub} mb-1`}>Jumlah Jamaah dengan Saldo Deposit</p>
                    <h3 className={`text-xl font-bold ${styles.textTitle}`}>{depositCustomersReport.length.toLocaleString('id-ID')}</h3>
                  </div>
                  <div className={`${styles.innerBg} border p-4 rounded-xl`}>
                    <p className={`text-xs ${styles.textSub} mb-1`}>Total Saldo Deposit (Utang Deposit Jamaah)</p>
                    <h3 className="text-xl font-bold text-blue-500">Rp {depositReportTotal.toLocaleString('id-ID')}</h3>
                  </div>
                </div>

                {depositCustomersReport.length === 0 ? (
                  <div className={`p-10 text-center text-xs ${styles.textSub}`}>
                    {depositReportSearch ? 'Nggak ada jamaah yang cocok dengan pencarian ini.' : 'Belum ada jamaah yang punya saldo deposit saat ini.'}
                  </div>
                ) : (
                  <>
                    <div className="hidden md:block overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className={`${styles.tableHeaderBg} uppercase`}>
                          <tr>
                            <th className="p-3">Nama Jamaah</th>
                            <th className="p-3">Kode Customer</th>
                            <th className="p-3">No. HP</th>
                            <th className="p-3 text-right">Saldo Deposit</th>
                            <th className="p-3 text-right">Aksi</th>
                          </tr>
                        </thead>
                        <tbody className={`divide-y ${styles.tableRowBorder}`}>
                          {depositCustomersReport.map(c => (
                            <tr key={c.id}>
                              <td className={`p-3 font-medium ${styles.textTitle}`}>{c.fullName}</td>
                              <td className="p-3">{c.customerCode}</td>
                              <td className="p-3">{c.phone}</td>
                              <td className={`p-3 text-right font-semibold ${c.depositBalance < 0 ? 'text-rose-500' : 'text-emerald-500'}`}>
                                Rp {c.depositBalance.toLocaleString('id-ID')}
                              </td>
                              <td className="p-3 text-right">
                                <button
                                  type="button"
                                  onClick={() => handleQuickWithdrawFromReport(c.id)}
                                  className="text-amber-500 hover:underline text-[0.6875rem] font-medium"
                                >
                                  Kembalikan
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className={`font-bold border-t-2 ${isDark ? 'border-slate-700' : 'border-slate-300'}`}>
                            <td className="p-3" colSpan={3}>TOTAL</td>
                            <td className={`p-3 text-right ${styles.textTitle}`}>Rp {depositReportTotal.toLocaleString('id-ID')}</td>
                            <td className="p-3"></td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                    <div className="md:hidden space-y-3">
                      {depositCustomersReport.map(c => (
                        <div key={c.id} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-3 text-xs`}>
                          <p className={`font-bold ${styles.textTitle}`}>{c.fullName}</p>
                          <p className={styles.textSub}>{c.customerCode} &bull; {c.phone}</p>
                          <div className="flex items-center justify-between mt-2">
                            <span className={`font-semibold ${c.depositBalance < 0 ? 'text-rose-500' : 'text-emerald-500'}`}>
                              Rp {c.depositBalance.toLocaleString('id-ID')}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleQuickWithdrawFromReport(c.id)}
                              className="text-amber-500 hover:underline text-[0.6875rem] font-medium"
                            >
                              Kembalikan
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {showVendorMasterModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorMasterModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <Building2 className="w-5 h-5 text-rose-500" /> {editingVendorMasterId ? 'Edit Vendor' : 'Tambah Vendor'}
            </h3>
            <form onSubmit={handleVendorMasterSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Nama Vendor / Perusahaan</label>
                <input
                  type="text" required placeholder="Contoh: Saudi Airlines / Hotel Pullman Makkah"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorMasterForm.name}
                  onChange={e => setVendorMasterForm({ ...vendorMasterForm, name: e.target.value })}
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium">Kategori</label>
                  <button
                    type="button"
                    onClick={openCategoryModal}
                    className="text-[0.6875rem] text-rose-500 hover:underline flex items-center gap-1"
                  >
                    <Settings className="w-3 h-3" /> Kelola Kategori
                  </button>
                </div>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorMasterForm.category}
                  onChange={e => setVendorMasterForm({ ...vendorMasterForm, category: e.target.value })}
                >
                  {vendorCategories.map(cat => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>
              {editingVendorMasterId && (
                <p className="text-[0.6875rem] opacity-70">Saldo Deposit vendor ini cuma berubah otomatis lewat transaksi (konversi DP batal / pemakaian), nggak bisa diubah manual dari sini.</p>
              )}
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowVendorMasterModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-rose-600 text-white rounded-lg font-medium">
                  Simpan Vendor
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showCategoryModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowCategoryModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Settings className="w-5 h-5 text-rose-500" /> Kelola Kategori Vendor
            </h3>
            <p className={`text-[0.6875rem] ${styles.textSub} mb-4`}>
              Ubah nama kategori yang udah ada, hapus yang nggak kepake, atau tambah kategori baru. Perubahan ini langsung kepakai di semua dropdown Kategori Vendor.
            </p>

            <div className="space-y-2 mb-4">
              {categoryDraft.map((c) => (
                <div key={c.key} className="flex items-center gap-2">
                  <input
                    type="text"
                    className={`w-full ${styles.inputBg} rounded-lg p-2 text-xs`}
                    value={c.value}
                    onChange={e => handleRenameCategoryDraft(c.key, e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveCategoryDraft(c.key)}
                    className="p-2 text-rose-500 hover:bg-rose-500/10 rounded-lg transition-colors shrink-0"
                    title="Hapus kategori ini"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
              {categoryDraft.length === 0 && (
                <p className={`text-xs ${styles.textSub}`}>Belum ada kategori. Tambahkan minimal 1 di bawah.</p>
              )}
            </div>

            <div className="flex items-center gap-2 mb-5">
              <input
                type="text"
                placeholder="Nama kategori baru, cth: Katering"
                className={`w-full ${styles.inputBg} rounded-lg p-2.5 text-xs`}
                value={newCategoryText}
                onChange={e => setNewCategoryText(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddCategoryDraft(); } }}
              />
              <button
                type="button"
                onClick={handleAddCategoryDraft}
                className="flex items-center gap-1 px-3 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-medium shrink-0"
              >
                <Plus className="w-4 h-4" /> Tambah
              </button>
            </div>

            <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <button type="button" onClick={() => setShowCategoryModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs`}>
                Batal
              </button>
              <button
                type="button"
                onClick={handleSaveCategories}
                disabled={savingCategories}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white rounded-lg text-xs font-medium"
              >
                {savingCategories ? 'Menyimpan...' : 'Simpan Kategori'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showOpexCategoryModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowOpexCategoryModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Settings className="w-5 h-5 text-amber-500" /> Kelola Kategori Biaya Operasional
            </h3>
            <p className={`text-[0.6875rem] ${styles.textSub} mb-4`}>
              Ubah nama kategori yang udah ada, hapus yang nggak kepake, atau tambah kategori baru. Perubahan ini langsung kepakai di dropdown Kategori Biaya, dan juga di breakdown per kategori pada Laba Rugi.
            </p>

            <div className="space-y-2 mb-4">
              {opexCategoryDraft.map((c) => (
                <div key={c.key} className="flex items-center gap-2">
                  <input
                    type="text"
                    className={`w-full ${styles.inputBg} rounded-lg p-2 text-xs`}
                    value={c.value}
                    onChange={e => handleRenameOpexCategoryDraft(c.key, e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveOpexCategoryDraft(c.key)}
                    className="p-2 text-rose-500 hover:bg-rose-500/10 rounded-lg transition-colors shrink-0"
                    title="Hapus kategori ini"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
              {opexCategoryDraft.length === 0 && (
                <p className={`text-xs ${styles.textSub}`}>Belum ada kategori. Tambahkan minimal 1 di bawah.</p>
              )}
            </div>

            <div className="flex items-center gap-2 mb-5">
              <input
                type="text"
                placeholder="Nama kategori baru, cth: Katering"
                className={`w-full ${styles.inputBg} rounded-lg p-2.5 text-xs`}
                value={newOpexCategoryText}
                onChange={e => setNewOpexCategoryText(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddOpexCategoryDraft(); } }}
              />
              <button
                type="button"
                onClick={handleAddOpexCategoryDraft}
                className="flex items-center gap-1 px-3 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-medium shrink-0"
              >
                <Plus className="w-4 h-4" /> Tambah
              </button>
            </div>

            <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <button type="button" onClick={() => setShowOpexCategoryModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs`}>
                Batal
              </button>
              <button
                type="button"
                onClick={handleSaveOpexCategories}
                disabled={savingOpexCategories}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white rounded-lg text-xs font-medium"
              >
                {savingOpexCategories ? 'Menyimpan...' : 'Simpan Kategori'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showVendorLedgerModal && ledgerVendor && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorLedgerModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <History className="w-5 h-5 text-blue-500" /> Riwayat Mutasi Saldo Deposit
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Vendor: <strong className={styles.textTitle}>{ledgerVendor.name}</strong> · Saldo sekarang: Rp {Number(ledgerVendor.depositBalance || 0).toLocaleString('id-ID')}
            </p>
            {loadingVendorLedger ? (
              <p className={`text-xs ${styles.textSub} text-center py-8`}>Memuat riwayat...</p>
            ) : vendorLedgerEntries.length === 0 ? (
              <p className={`text-xs ${styles.textSub} text-center py-8`}>Belum ada riwayat mutasi buat vendor ini.</p>
            ) : (
              <div className="space-y-2">
                {vendorLedgerEntries.map(entry => {
                  const typeInfo = VENDOR_LEDGER_TYPE_LABEL[entry.type] || { label: entry.type || '-', color: styles.textSub };
                  const amt = Number(entry.amount || 0);
                  return (
                    <div key={entry.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs flex items-start justify-between gap-3`}>
                      <div className="min-w-0">
                        <span className={`inline-block px-2 py-0.5 rounded-full text-[0.6875rem] font-medium border ${typeInfo.color} border-current/20`}>
                          {typeInfo.label}
                        </span>
                        <p className={`mt-1 ${styles.textTitle} break-words`}>{entry.notes || '-'}</p>
                        {entry.reference && (
                          <p className={`text-[0.6875rem] ${styles.textSub}`}>Ref: {entry.reference}</p>
                        )}
                        <p className="text-[0.6875rem] text-slate-400 mt-0.5">{formatDateDDMMYYYY(entry.createdAt)}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <div className={`font-bold whitespace-nowrap ${amt >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {amt >= 0 ? '+' : ''}Rp {amt.toLocaleString('id-ID')}
                        </div>
                        {entry.type === 'vendor_topup' && Number(entry.adminFee) > 0 && (
                          <div className={`text-[0.6875rem] ${styles.textSub}`}>+ admin Rp {Number(entry.adminFee).toLocaleString('id-ID')}</div>
                        )}
                        {entry.type === 'vendor_refund' && (
                          <div className={`text-[0.6875rem] ${styles.textSub}`}>
                            diterima Rp {Number(entry.receivedAmount || 0).toLocaleString('id-ID')}{Number(entry.deductionAmount) > 0 ? ` · potongan Rp ${Number(entry.deductionAmount).toLocaleString('id-ID')}` : ''}
                          </div>
                        )}
                        {entry.type === 'vendor_refund' && (
                          <button
                            type="button"
                            onClick={() => handleDeleteVendorRefund(entry)}
                            disabled={deletingVendorRefundId === entry.id}
                            className="mt-1 p-1 text-rose-500 hover:bg-rose-500/10 disabled:opacity-40 rounded"
                            title="Hapus Pengembalian ini (salah input)"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {entry.type === 'vendor_topup' && (
                          <button
                            type="button"
                            onClick={() => handleDeleteVendorTopup(entry)}
                            disabled={deletingTopupId === entry.id}
                            className="mt-1 p-1 text-rose-500 hover:bg-rose-500/10 disabled:opacity-40 rounded"
                            title="Hapus Top Up ini"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <div className={`pt-4 mt-4 flex justify-end border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <button type="button" onClick={() => setShowVendorLedgerModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs font-medium`}>
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}

      {showVendorDepositAdjustModal && adjustingVendor && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorDepositAdjustModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <Wallet className="w-5 h-5 text-emerald-500" /> Tambah/Koreksi Saldo Deposit
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Vendor: <strong className={styles.textTitle}>{adjustingVendor.name}</strong> · Saldo sekarang: Rp {Number(adjustingVendor.depositBalance || 0).toLocaleString('id-ID')}
              <br />Pakai ini buat input saldo yang udah ada dari sebelum sistem ini dipakai, atau koreksi manual lain. Isi nominal negatif kalau mau mengoreksi turun.
            </p>
            <form onSubmit={handleVendorDepositAdjustSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Nominal (Rp) — isi negatif buat koreksi turun</label>
                <input
                  type="number" required placeholder="10000000"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorAdjustForm.amount}
                  onChange={e => setVendorAdjustForm({ ...vendorAdjustForm, amount: e.target.value })}
                />
              </div>
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorAdjustForm.notes}
                  onChange={e => setVendorAdjustForm({ ...vendorAdjustForm, notes: e.target.value })}
                />
              </div>
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowVendorDepositAdjustModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium">
                  Simpan
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showVendorRefundModal && (() => {
        const rv = vendorsList.find(v => v.id === vendorRefundForm.vendorId);
        const rec = Math.round(Number(vendorRefundForm.receivedAmount) || 0);
        const ded = Math.round(Number(vendorRefundForm.deductionAmount) || 0);
        const bal = Number(rv?.depositBalance || 0);
        const over = rv && rec + ded > bal;
        return (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorRefundModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <RotateCcw className="w-5 h-5 text-amber-500" /> Pengembalian Deposit Vendor
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Catat sisa deposit yang ditransfer balik oleh vendor ke rekening kantor. Saldo deposit vendor berkurang, saldo rekening bertambah, dan tercatat di Riwayat Mutasi untuk rekonsiliasi bank.
            </p>
            <form onSubmit={handleVendorRefundSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Vendor</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Vendor --"
                  value={vendorRefundForm.vendorId}
                  onChange={(val) => setVendorRefundForm({ ...vendorRefundForm, vendorId: val })}
                  options={vendorsList.filter(v => Number(v.depositBalance || 0) > 0).map(v => ({
                    value: v.id,
                    label: v.name,
                    sublabel: `Saldo deposit: Rp ${Number(v.depositBalance || 0).toLocaleString('id-ID')}`,
                  }))}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Diterima di Rekening (Rp)</label>
                  <input
                    type="number" required min="1"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorRefundForm.receivedAmount}
                    onChange={e => setVendorRefundForm({ ...vendorRefundForm, receivedAmount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Potongan Vendor <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <input
                    type="number" min="0" placeholder="biaya admin / selisih kurs"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorRefundForm.deductionAmount}
                    onChange={e => setVendorRefundForm({ ...vendorRefundForm, deductionAmount: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tanggal Diterima</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorRefundForm.date}
                    onChange={(val) => setVendorRefundForm({ ...vendorRefundForm, date: val })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Masuk ke Rekening</label>
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorRefundForm.accountId}
                    onChange={e => setVendorRefundForm({ ...vendorRefundForm, accountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {financialAccounts.map(a => (
                      <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Saldo: Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorRefundForm.notes}
                  onChange={e => setVendorRefundForm({ ...vendorRefundForm, notes: e.target.value })}
                />
              </div>
              {rv && (rec > 0 || ded > 0) && (
                <div className={`${styles.innerBg} border rounded-lg p-3 text-[0.6875rem] space-y-0.5`}>
                  <div>Saldo deposit {rv.name}: Rp {bal.toLocaleString('id-ID')} → <strong className={over ? 'text-rose-500' : styles.textTitle}>Rp {(bal - rec - ded).toLocaleString('id-ID')}</strong></div>
                  <div>Masuk ke rekening <strong className="text-emerald-500">Rp {rec.toLocaleString('id-ID')}</strong></div>
                  {ded > 0 && <div>Potongan vendor <strong className="text-amber-500">Rp {ded.toLocaleString('id-ID')}</strong> dicatat sebagai beban (Biaya Penalty/Materialized)</div>}
                  {over && <div className="text-rose-500 font-semibold">Melebihi saldo deposit vendor.</div>}
                </div>
              )}
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowVendorRefundModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>Batal</button>
                <button type="submit" disabled={savingVendorRefund || over} className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded-lg font-medium">
                  {savingVendorRefund ? 'Menyimpan...' : 'Simpan Pengembalian'}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {showVendorTopupModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorTopupModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <Wallet className="w-5 h-5 text-emerald-500" /> Top Up Deposit Vendor
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Catat DP/uang muka yang sudah dibayar ke vendor tapi belum jelas dipakai buat keberangkatan mana. Saldo Kas/Bank berkurang, saldo deposit vendor bertambah, dan jurnalnya otomatis. Nanti dipakai lewat Metode Bayar "Saldo Deposit Vendor" di form Bayar Vendor.
            </p>
            <form onSubmit={handleVendorTopupSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Vendor</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Vendor --"
                  value={vendorTopupForm.vendorId}
                  onChange={(val) => setVendorTopupForm({ ...vendorTopupForm, vendorId: val })}
                  options={vendorsList.map(v => ({
                    value: v.id,
                    label: v.name,
                    sublabel: `Saldo deposit: Rp ${Number(v.depositBalance || 0).toLocaleString('id-ID')}`,
                  }))}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Nominal DP (Rp)</label>
                  <input
                    type="number" required placeholder="50000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorTopupForm.amount}
                    onChange={e => setVendorTopupForm({ ...vendorTopupForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Biaya Admin Bank <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <input
                    type="number" placeholder="6500"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorTopupForm.adminFee}
                    onChange={e => setVendorTopupForm({ ...vendorTopupForm, adminFee: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tanggal Bayar</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorTopupForm.date}
                    onChange={(val) => setVendorTopupForm({ ...vendorTopupForm, date: val })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Keluar dari Akun Kas/Bank</label>
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorTopupForm.accountId}
                    onChange={e => setVendorTopupForm({ ...vendorTopupForm, accountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {financialAccounts.map(a => (
                      <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Saldo: Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorTopupForm.notes}
                  onChange={e => setVendorTopupForm({ ...vendorTopupForm, notes: e.target.value })}
                />
              </div>
              {Number(vendorTopupForm.amount) > 0 && (
                <div className={`${styles.innerBg} border rounded-lg p-3 text-[0.6875rem] space-y-0.5`}>
                  <div>Saldo deposit vendor bertambah <strong className="text-emerald-500">Rp {Number(vendorTopupForm.amount).toLocaleString('id-ID')}</strong></div>
                  <div>Total keluar dari bank <strong className={styles.textTitle}>Rp {(Number(vendorTopupForm.amount) + (Number(vendorTopupForm.adminFee) || 0)).toLocaleString('id-ID')}</strong>{Number(vendorTopupForm.adminFee) > 0 ? ' (termasuk biaya admin)' : ''}</div>
                </div>
              )}
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowVendorTopupModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingVendorTopup} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white rounded-lg font-medium">
                  {savingVendorTopup ? 'Menyimpan...' : 'Simpan Top Up'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showConvertDepositModal && convertingPayment && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowConvertDepositModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <RotateCcw className="w-5 h-5 text-emerald-500" /> Konversi ke Saldo Deposit Vendor
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Transaksi asli (Rp {Number(convertingPayment.amount || 0).toLocaleString('id-ID')} ke {convertingPayment.vendorName}) tetap tercatat apa adanya — konversi ini nggak menyentuh saldo Kas/Bank (uangnya emang udah keluar duluan). Yang berubah cuma statusnya di Laporan Keuangan: nominal yang di-roll-over pindah dari HPP/Biaya Dibayar Dimuka paket ini jadi Piutang Deposit Vendor (aset, bisa dipakai lagi), dan langsung dicatat ke Jurnal Umum saat ini juga.
            </p>
            <form onSubmit={handleConvertSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Vendor Tujuan Saldo Deposit</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Vendor --"
                  value={convertForm.vendorId}
                  onChange={(val) => setConvertForm({ ...convertForm, vendorId: val })}
                  options={vendorsList.map(v => ({
                    value: v.id,
                    label: v.name,
                    sublabel: `Saldo sekarang: Rp ${Number(v.depositBalance || 0).toLocaleString('id-ID')}`,
                  }))}
                />
                {vendorsList.length === 0 && (
                  <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada vendor di Data Master. Tambahkan dulu lewat tab "Data Vendor".</p>
                )}
              </div>
              <div>
                <label className="block mb-1 font-medium">Nominal yang Bisa Di-roll-over jadi Saldo Deposit (Rp)</label>
                <input
                  type="number" required
                  max={Number(convertingPayment.amount || 0)}
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={convertForm.amount}
                  onChange={e => setConvertForm({ ...convertForm, amount: e.target.value })}
                />
                <p className="text-[0.6875rem] mt-1 opacity-70">Default-nya sama kayak nominal DP aslinya, tapi bisa disesuaikan kalau cuma sebagian yang nggak hangus (nggak boleh lebih besar dari Rp {Number(convertingPayment.amount || 0).toLocaleString('id-ID')}).</p>
              </div>
              {(() => {
                const selisihPreview = Math.max(0, Number(convertingPayment.amount || 0) - Number(convertForm.amount || 0));
                if (selisihPreview <= 0) return null;
                return (
                  <div className={`${styles.innerBg} p-3 rounded-lg border space-y-2.5`}>
                    <p className="text-[0.6875rem] font-semibold text-amber-500">
                      Selisih Rp {selisihPreview.toLocaleString('id-ID')} nggak ikut di-roll-over (hangus/kena biaya pembatalan-reschedule) — langsung diakui sebagai beban sekarang.
                    </p>
                    <div>
                      <label className="block mb-1 font-medium">Selisih Ini Dicatat Sebagai</label>
                      <select
                        className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                        value={convertForm.selisihAccount}
                        onChange={e => setConvertForm({ ...convertForm, selisihAccount: e.target.value })}
                      >
                        <option value="hpp">HPP Paket yang Batal ({convertingPayment.packageName || convertingPayment.category || '-'})</option>
                        <option value="penalty">Akun Terpisah: Biaya Penalty/Materialized</option>
                      </select>
                    </div>
                  </div>
                );
              })()}
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={convertForm.notes}
                  onChange={e => setConvertForm({ ...convertForm, notes: e.target.value })}
                />
              </div>
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowConvertDepositModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium">
                  Konversi ke Deposit
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {assignPkgPayment && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative`}>
            <button onClick={() => setAssignPkgPayment(null)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2`}>Tetapkan Paket Keberangkatan</h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Pembayaran Rp {Number(assignPkgPayment.amount || 0).toLocaleString('id-ID')} ke {assignPkgPayment.vendorName} ({assignPkgPayment.category}) akan masuk HPP paket yang dipilih. Nggak nyentuh Kas/Bank dan nggak bikin jurnal baru, biayanya emang udah ada di Biaya Dibayar Dimuka.
            </p>
            <form onSubmit={handleAssignPackageSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <SearchableSelect
                isDark={isDark}
                inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                placeholder="-- Pilih Paket --"
                value={assignPkgId}
                onChange={(val) => setAssignPkgId(val)}
                options={packagesList.map(p => ({ value: p.id, label: p.name, sublabel: p.code }))}
              />
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setAssignPkgPayment(null)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>Batal</button>
                <button type="submit" disabled={savingAssignPkg} className="px-4 py-2 bg-orange-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingAssignPkg ? 'Menyimpan...' : 'Simpan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showInvoiceCorrectionModal && correctingPayment && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowInvoiceCorrectionModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-2 flex items-center gap-2`}>
              <FileEdit className="w-5 h-5 text-amber-500" /> Koreksi Invoice Vendor
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              Buat paket yang MASIH JALAN (bukan batal), tapi invoice vendornya dikoreksi turun — misal ada tiket CNB/infant yang bikin harga per-pax berubah. Nominal asli yang dibayar (Rp {Number(correctingPayment.amount || 0).toLocaleString('id-ID')} ke {correctingPayment.vendorName}) tetap tercatat apa adanya sebagai jejak audit. Yang berubah: selisihnya jadi Saldo Deposit Vendor (bisa dipakai lagi), sisanya TETAP nempel ke paket ini sebagai Biaya Dibayar Dimuka normal — baru jadi HPP pas paketnya "Akui Pendapatan", bukan langsung sekarang. Nggak nyentuh saldo Kas/Bank sama sekali.
            </p>
            <form onSubmit={handleInvoiceCorrectionSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Nominal Invoice Setelah Dikoreksi (Rp)</label>
                <input
                  type="number" required
                  max={Math.max(0, Number(correctingPayment.amount || 0) - 1)}
                  placeholder={`Kurang dari ${Number(correctingPayment.amount || 0).toLocaleString('id-ID')}`}
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={invoiceCorrectionForm.newAmount}
                  onChange={e => setInvoiceCorrectionForm({ ...invoiceCorrectionForm, newAmount: e.target.value })}
                />
                <p className="text-[0.6875rem] mt-1 opacity-70">Harus lebih kecil dari nominal yang udah dibayar (Rp {Number(correctingPayment.amount || 0).toLocaleString('id-ID')}) — ini nominal invoice FINAL/beneran dari vendor.</p>
              </div>
              {(() => {
                const correctionPreview = Math.max(0, Number(correctingPayment.amount || 0) - Number(invoiceCorrectionForm.newAmount || 0));
                if (correctionPreview <= 0) return null;
                const matchedVendor = vendorsList.find(v => v.name === correctingPayment.vendorName || v.id === correctingPayment.vendorId);
                return (
                  <div className={`${styles.innerBg} p-3 rounded-lg border`}>
                    <p className="text-[0.6875rem] font-semibold text-amber-500">
                      Rp {correctionPreview.toLocaleString('id-ID')} bakal masuk Saldo Deposit Vendor{matchedVendor ? ` "${matchedVendor.name}"` : ''} (sekarang: Rp {Number(matchedVendor?.depositBalance || 0).toLocaleString('id-ID')} → jadi Rp {(Number(matchedVendor?.depositBalance || 0) + correctionPreview).toLocaleString('id-ID')}).
                    </p>
                    <p className="text-[0.6562rem] mt-1 opacity-80">
                      Rp {Number(invoiceCorrectionForm.newAmount || 0).toLocaleString('id-ID')} tetap jadi HPP paket "{correctingPayment.packageName || correctingPayment.category || '-'}" seperti biasa.
                    </p>
                  </div>
                );
              })()}
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={invoiceCorrectionForm.notes}
                  onChange={e => setInvoiceCorrectionForm({ ...invoiceCorrectionForm, notes: e.target.value })}
                />
              </div>
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowInvoiceCorrectionModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingInvoiceCorrection} className="px-4 py-2 bg-amber-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingInvoiceCorrection ? 'Menyimpan...' : 'Simpan Koreksi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showIncomeModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowIncomeModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <ArrowDownLeft className="w-5 h-5 text-emerald-500" /> Catat Setoran Pembayaran Jamaah
            </h3>

            <form onSubmit={handleIncomeSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Pilih Kode Booking</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Kode Booking --"
                  value={incomeForm.groupCode}
                  onChange={(val) => setIncomeForm({ ...incomeForm, groupCode: val })}
                  options={groupedBookingOptions.map(g => ({
                    value: g.code,
                    label: `${g.code} - ${g.paxCount > 1 ? `${g.paxCount} Peserta` : g.primary.jamaahName}${g.primary.ordererName ? ` a.n. ${g.primary.ordererName}` : ''}`,
                    sublabel: g.primary.packageName,
                  }))}
                />
                <p className={`text-[0.6562rem] ${styles.textSub} mt-1`}>
                  Untuk booking rombongan, nominal setoran otomatis dibagi rata ke semua peserta dalam kode booking ini.
                </p>
              </div>

              <div>
                <label className="block mb-1 font-medium">Nominal Setoran (Rp)</label>
                <input
                  type="number" required placeholder="5000000"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={incomeForm.amount}
                  onChange={e => setIncomeForm({ ...incomeForm, amount: e.target.value })}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Metode</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={incomeForm.paymentMethod}
                    onChange={e => setIncomeForm({ ...incomeForm, paymentMethod: e.target.value })}
                  >
                    <option value="Transfer Bank">Transfer Bank</option>
                    <option value="Cash / Tunai">Cash / Tunai</option>
                    <option value="EDC / Kartu">EDC / Kartu</option>
                    <option value="Saldo Deposit">Saldo Deposit</option>
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Tanggal Setoran</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={incomeForm.date}
                    onChange={(val) => setIncomeForm({ ...incomeForm, date: val })}
                    min={getBookingMinDate(groupedBookingOptions.find(g => g.code === incomeForm.groupCode)?.primary?.createdAt)}
                  />
                  {incomeForm.groupCode && (
                    <p className={`text-[0.6875rem] mt-1 ${styles.textSub}`}>
                      Nggak bisa sebelum tanggal pemesanan dibuat ({getBookingMinDate(groupedBookingOptions.find(g => g.code === incomeForm.groupCode)?.primary?.createdAt).split('-').reverse().join('/')}).
                    </p>
                  )}
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Tahap Pembayaran</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={incomeForm.paymentStage || computeDefaultStage(groupedBookingOptions.find(g => g.code === incomeForm.groupCode)?.primary?.id)}
                  onChange={e => setIncomeForm({ ...incomeForm, paymentStage: e.target.value })}
                >
                  {PAYMENT_STAGES.map(st => <option key={st} value={st}>{st}</option>)}
                </select>
              </div>

              {incomeForm.paymentMethod !== 'Saldo Deposit' && (
                <div>
                  <label className="block mb-1 font-medium">Masuk ke Akun Kas/Bank</label>
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={incomeForm.accountId}
                    onChange={e => setIncomeForm({ ...incomeForm, accountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {groupAccountsByEntity(financialAccounts).map(g => (
                      <optgroup key={g.entity} label={g.label}>
                        {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </optgroup>
                    ))}
                  </select>
                  {financialAccounts.length === 0 && (
                    <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada akun Kas/Bank. Tambahkan dulu lewat tab "Kas & Bank".</p>
                  )}
                </div>
              )}
              {incomeForm.paymentMethod === 'Saldo Deposit' && (() => {
                const selectedGroup = groupedBookingOptions.find(g => g.code === incomeForm.groupCode);
                const ordererData = jamaahList.find(j => j.id === selectedGroup?.primary?.ordererId);
                const balance = Number(ordererData?.depositBalance || 0);
                return (
                  <p className={`text-[0.6875rem] p-2 rounded-lg ${balance > 0 ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500'}`}>
                    Saldo Deposit {ordererData ? ordererData.fullName : (selectedGroup?.primary?.ordererName || 'Pemesan')} saat ini: Rp {balance.toLocaleString('id-ID')}
                  </p>
                );
              })()}

              <div>
                <label className="block mb-1 font-medium">Keterangan</label>
                <input
                  type="text" placeholder="DP 1 / Pelunasan"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={incomeForm.notes}
                  onChange={e => setIncomeForm({ ...incomeForm, notes: e.target.value })}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowIncomeModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingIncome} className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingIncome ? 'Menyimpan...' : 'Simpan Pembayaran'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showDepositModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => { setShowDepositModal(false); setEditingDepositId(null); }} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Wallet className="w-5 h-5 text-blue-500" /> {editingDepositId ? 'Edit Titip Deposit' : 'Tambah Saldo Deposit'}
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              {editingDepositId
                ? 'Koreksi nominal/akun/tanggal/keterangan baris titip deposit ini. Pemesannya sendiri nggak bisa diganti lewat edit — kalau salah pilih orangnya, hapus baris ini terus catat ulang.'
                : 'Buat customer yang sudah transfer DP tapi belum jelas mau dipakai buat booking mana — nominalnya masuk saldo Pemesan dulu, baru dipakai belakangan lewat Metode Bayar "Saldo Deposit".'}
            </p>

            <form onSubmit={handleDepositSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Pemesan / Customer</label>
                {editingDepositId ? (
                  <p className={`${styles.innerBg} border rounded-lg p-2.5 ${styles.textTitle} font-medium`}>
                    {jamaahList.find(j => j.id === depositForm.customerId)?.fullName || '-'}
                  </p>
                ) : (
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={depositForm.customerId}
                    onChange={e => setDepositForm({ ...depositForm, customerId: e.target.value })}
                  >
                    <option value="">-- Pilih Data Master Jamaah --</option>
                    {jamaahList.map(j => (
                      <option key={j.id} value={j.id}>
                        {j.fullName} - {j.customerCode || 'CST'} (Saldo saat ini: Rp {Number(j.depositBalance || 0).toLocaleString('id-ID')})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Nominal Deposit (Rp)</label>
                  <input
                    type="number" required min="1" placeholder="5000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={depositForm.amount}
                    onChange={e => setDepositForm({ ...depositForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Tanggal Terima</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={depositForm.date}
                    onChange={(val) => setDepositForm({ ...depositForm, date: val })}
                  />
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Masuk ke Akun Kas/Bank</label>
                <select
                  required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={depositForm.accountId}
                  onChange={e => setDepositForm({ ...depositForm, accountId: e.target.value })}
                >
                  <option value="">-- Pilih Akun --</option>
                  {groupAccountsByEntity(financialAccounts).map(g => (
                    <optgroup key={g.entity} label={g.label}>
                      {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </optgroup>
                  ))}
                </select>
              </div>

              <div>
                <label className="block mb-1 font-medium">Keterangan</label>
                <input
                  type="text" placeholder="Titip Deposit (belum ada booking)"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={depositForm.notes}
                  onChange={e => setDepositForm({ ...depositForm, notes: e.target.value })}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => { setShowDepositModal(false); setEditingDepositId(null); }} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingDeposit} className="px-4 py-2 bg-blue-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingDeposit ? 'Menyimpan...' : (editingDepositId ? 'Simpan Perubahan' : 'Simpan Deposit')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showWithdrawDepositModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => { setShowWithdrawDepositModal(false); setEditingWithdrawDepositId(null); }} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <RotateCcw className="w-5 h-5 text-amber-500" /> {editingWithdrawDepositId ? 'Edit Pengembalian Saldo Deposit' : 'Pengembalian Saldo Deposit'}
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              {editingWithdrawDepositId
                ? 'Koreksi nominal/akun/tanggal/keterangan baris pengembalian ini. Pemesannya sendiri nggak bisa diganti lewat edit — kalau salah pilih orangnya, hapus baris ini terus catat ulang.'
                : 'Buat saldo deposit jamaah (misal hasil refund booking batal yang tadinya dipilih "jadi saldo deposit dulu") yang akhirnya beneran mau ditransfer balik ke customer — BUKAN dipakai buat bayar booking lain. Saldo deposit & saldo akun Kas/Bank yang dipakai transfer sama-sama berkurang, dan jurnalnya otomatis keposting.'}
            </p>

            <form onSubmit={handleWithdrawDepositSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Pemesan / Customer</label>
                {editingWithdrawDepositId ? (
                  <p className={`${styles.innerBg} border rounded-lg p-2.5 ${styles.textTitle} font-medium`}>
                    {jamaahList.find(j => j.id === withdrawDepositForm.customerId)?.fullName || '-'}
                  </p>
                ) : (
                  <>
                    <SearchableSelect
                      isDark={isDark}
                      inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                      placeholder="-- Pilih Data Master Jamaah --"
                      value={withdrawDepositForm.customerId}
                      onChange={(val) => setWithdrawDepositForm({ ...withdrawDepositForm, customerId: val })}
                      options={jamaahList
                        .filter(j => Number(j.depositBalance || 0) !== 0)
                        .map(j => ({
                          value: j.id,
                          label: `${j.fullName} - ${j.customerCode || 'CST'}`,
                          sublabel: `Saldo saat ini: Rp ${Number(j.depositBalance || 0).toLocaleString('id-ID')}`,
                        }))}
                    />
                    {jamaahList.filter(j => Number(j.depositBalance || 0) !== 0).length === 0 && (
                      <p className="text-[0.6875rem] mt-1 text-amber-500">Nggak ada jamaah yang punya saldo deposit saat ini.</p>
                    )}
                  </>
                )}
              </div>

              {withdrawDepositForm.customerId && (() => {
                const c = jamaahList.find(j => j.id === withdrawDepositForm.customerId);
                if (!c) return null;
                return (
                  <p className={`${styles.innerBg} border rounded-lg p-2.5`}>
                    Saldo Deposit <strong className={styles.textTitle}>{c.fullName}</strong> saat ini: <strong className="text-emerald-500">Rp {Number(c.depositBalance || 0).toLocaleString('id-ID')}</strong>
                  </p>
                );
              })()}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Nominal Dikembalikan (Rp)</label>
                  <input
                    type="number" required min="1" placeholder="9000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={withdrawDepositForm.amount}
                    onChange={e => setWithdrawDepositForm({ ...withdrawDepositForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Tanggal Transfer</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={withdrawDepositForm.date}
                    onChange={(val) => setWithdrawDepositForm({ ...withdrawDepositForm, date: val })}
                  />
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Keluar dari Akun Kas/Bank</label>
                <select
                  required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={withdrawDepositForm.accountId}
                  onChange={e => setWithdrawDepositForm({ ...withdrawDepositForm, accountId: e.target.value })}
                >
                  <option value="">-- Pilih Akun --</option>
                  {financialAccounts.map(a => (
                    <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Saldo: Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block mb-1 font-medium">Keterangan</label>
                <input
                  type="text" placeholder="Pengembalian saldo deposit (transfer balik ke jamaah)"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={withdrawDepositForm.notes}
                  onChange={e => setWithdrawDepositForm({ ...withdrawDepositForm, notes: e.target.value })}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => { setShowWithdrawDepositModal(false); setEditingWithdrawDepositId(null); }} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingWithdrawDeposit} className="px-4 py-2 bg-amber-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingWithdrawDeposit ? 'Menyimpan...' : (editingWithdrawDepositId ? 'Simpan Perubahan' : 'Simpan Pengembalian')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showVendorModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowVendorModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <ArrowUpRight className="w-5 h-5 text-rose-500" /> Catat Pembayaran Vendor / Supplier
            </h3>

            <form onSubmit={handleVendorSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Paket Keberangkatan Terkait</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Paket (atau kosongkan kalau bayar tagihan yg belum ada keberangkatan) --"
                  value={vendorForm.packageId}
                  onChange={(val) => setVendorForm({ ...vendorForm, packageId: val })}
                  options={packagesList.map(p => ({ value: p.id, label: p.name, sublabel: p.code }))}
                />
                {!vendorForm.packageId && vendorForm.billId && (
                  <p className="text-[0.6562rem] mt-1 text-amber-500">
                    Paket dikosongin: pembayaran ini dicatat "Belum ada keberangkatan" dan biayanya belum masuk HPP paket mana pun. Tetapkan paketnya nanti lewat tombol "Tetapkan Paket" di Riwayat Bayar Vendor.
                  </p>
                )}
                <p className={`text-[0.6562rem] ${styles.textSub} mt-1`}>
                  Biaya kantor yang bukan buat trip tertentu (sewa, gaji, listrik, dll) dicatat lewat tombol <strong>"+ Biaya Operasional Kantor"</strong>, bukan di sini.
                </p>
              </div>

              <div>
                <label className="block mb-1 font-medium">Vendor / Perusahaan</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Vendor --"
                  value={vendorForm.vendorId}
                  onChange={(val) => {
                    const v = vendorsList.find(x => x.id === val);
                    setVendorForm({ ...vendorForm, vendorId: val, category: v?.category || vendorForm.category, billId: '' });
                  }}
                  options={vendorsList.map(v => ({
                    value: v.id,
                    label: v.name,
                    sublabel: Number(v.depositBalance || 0) > 0 ? `Saldo Deposit: Rp ${Number(v.depositBalance).toLocaleString('id-ID')}` : undefined,
                  }))}
                />
                {vendorsList.length === 0 && (
                  <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada vendor. Tambahkan dulu lewat tab "Data Vendor".</p>
                )}
              </div>

              {vendorForm.vendorId && vendorBills.filter(b => b.vendorId === vendorForm.vendorId && b.status !== 'paid').length > 0 && (
                <div>
                  <label className="block mb-1 font-medium">Bayar Tagihan Mana? <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorForm.billId}
                    onChange={e => {
                      const bid = e.target.value;
                      const b = vendorBills.find(x => x.id === bid);
                      setVendorForm({
                        ...vendorForm,
                        billId: bid,
                        ...(b ? {
                          amount: String(Math.max(0, Number(b.amount || 0) - Number(b.amountPaid || 0))),
                          packageId: vendorForm.packageId || b.packageId || '',
                          category: b.category || vendorForm.category
                        } : {})
                      });
                    }}
                  >
                    <option value="">-- Bayar Ad-hoc (Tanpa Tagihan) --</option>
                    {vendorBills.filter(b => b.vendorId === vendorForm.vendorId && b.status !== 'paid').map(b => (
                      <option key={b.id} value={b.id}>
                        {b.billNumber || '(tanpa no. tagihan)'} — Sisa Rp {Number((b.amount || 0) - (b.amountPaid || 0)).toLocaleString('id-ID')}
                      </option>
                    ))}
                  </select>
                  <p className={`text-[0.6562rem] ${styles.textSub} mt-1`}>
                    Kalau dipilih, pembayaran ini otomatis ngurangin sisa tagihan vendor ini.
                  </p>
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block font-medium">Kategori Pengeluaran</label>
                    <button
                      type="button"
                      onClick={openCategoryModal}
                      className="text-[0.6875rem] text-rose-500 hover:underline flex items-center gap-1"
                    >
                      <Settings className="w-3 h-3" /> Kelola
                    </button>
                  </div>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorForm.category}
                    onChange={e => setVendorForm({ ...vendorForm, category: e.target.value })}
                  >
                    {vendorCategories.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Nominal Bayar (Rp)</label>
                  <input
                    type="number" required placeholder="50000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorForm.amount}
                    onChange={e => setVendorForm({ ...vendorForm, amount: e.target.value })}
                  />
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Metode Bayar</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorForm.payMethod}
                  onChange={e => setVendorForm({ ...vendorForm, payMethod: e.target.value })}
                >
                  <option value="Kas/Bank">Kas/Bank</option>
                  <option value="Saldo Deposit Vendor">Saldo Deposit Vendor</option>
                </select>
              </div>

              {vendorForm.payMethod === 'Kas/Bank' && (
                <div>
                  <label className="block mb-1 font-medium">Biaya Admin Bank <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <input
                    type="number" placeholder="6500"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorForm.adminFee}
                    onChange={e => setVendorForm({ ...vendorForm, adminFee: e.target.value })}
                  />
                  <p className={`text-[0.6562rem] ${styles.textSub} mt-1`}>
                    Isi kalau ada potongan biaya admin transfer dari bank (di luar nominal bayar vendor). Otomatis kecatet sebagai Biaya Operasional "Biaya Administrasi Bank" sendiri, nggak perlu input manual lagi lewat form terpisah.
                  </p>
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tanggal Pembayaran</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorForm.paymentDate}
                    onChange={(val) => setVendorForm({ ...vendorForm, paymentDate: val })}
                  />
                </div>
                {vendorForm.payMethod === 'Saldo Deposit Vendor' ? (
                  <div>
                    <label className="block mb-1 font-medium">Saldo Deposit Vendor</label>
                    <div className={`w-full ${styles.inputBg} rounded-lg p-2.5 font-semibold text-emerald-500`}>
                      Rp {Number(vendorsList.find(v => v.id === vendorForm.vendorId)?.depositBalance || 0).toLocaleString('id-ID')}
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="block mb-1 font-medium">Keluar dari Akun Kas/Bank</label>
                    <select
                      required
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={vendorForm.accountId}
                      onChange={e => setVendorForm({ ...vendorForm, accountId: e.target.value })}
                    >
                      <option value="">-- Pilih Akun --</option>
                      {financialAccounts.map(a => (
                        <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Saldo: Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div>
                <label className="block mb-1 font-medium">Keterangan Catatan</label>
                <input
                  type="text" placeholder="DP Deposit 50% Tiket Group"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorForm.notes}
                  onChange={e => setVendorForm({ ...vendorForm, notes: e.target.value })}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowVendorModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingVendor} className="px-4 py-2 bg-rose-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingVendor ? 'Menyimpan...' : 'Simpan Pengeluaran Vendor'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showVendorBillModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={closeVendorBillModal} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <ArrowUpRight className="w-5 h-5 text-orange-500" /> {editingVendorBill ? 'Edit Tagihan Vendor' : 'Catat Tagihan Vendor Baru'}
            </h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>
              {editingVendorBill
                ? 'Mengubah tagihan ikut memperbarui jurnalnya (Biaya Dibayar Dimuka dan Hutang Vendor). Paket di sini hanya label: HPP paket dihitung dari pembayaran vendor yang dipilih paketnya saat bayar.'
                : 'Catat invoice/tagihan dari vendor begitu diterima, sebelum dibayar. Nanti pas bayar, pilih tagihan ini di form "Catat Pembayaran Vendor".'}
            </p>

            <form onSubmit={handleVendorBillSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Vendor / Perusahaan</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Vendor --"
                  value={vendorBillForm.vendorId}
                  onChange={(val) => {
                    const v = vendorsList.find(x => x.id === val);
                    setVendorBillForm({ ...vendorBillForm, vendorId: val, category: v?.category || vendorBillForm.category });
                  }}
                  options={vendorsList.map(v => ({ value: v.id, label: v.name }))}
                />
                {vendorsList.length === 0 && (
                  <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada vendor. Tambahkan dulu lewat tab "Data Vendor".</p>
                )}
              </div>

              <div>
                <label className="block mb-1 font-medium">Paket Keberangkatan Terkait <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Nggak Terkait Paket Tertentu --"
                  emptyOptionLabel="-- Nggak Terkait Paket Tertentu --"
                  value={vendorBillForm.packageId}
                  onChange={(val) => setVendorBillForm({ ...vendorBillForm, packageId: val })}
                  options={packagesList.map(p => ({ value: p.id, label: p.name, sublabel: p.code }))}
                />
              </div>

              <div>
                <label className="block mb-1 font-medium">Nomor Tagihan / Invoice</label>
                <input
                  type="text" placeholder="INV-2026-001"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorBillForm.billNumber}
                  onChange={e => setVendorBillForm({ ...vendorBillForm, billNumber: e.target.value })}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block font-medium">Kategori</label>
                    <button
                      type="button"
                      onClick={openCategoryModal}
                      className="text-[0.6875rem] text-rose-500 hover:underline flex items-center gap-1"
                    >
                      <Settings className="w-3 h-3" /> Kelola
                    </button>
                  </div>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorBillForm.category}
                    onChange={e => setVendorBillForm({ ...vendorBillForm, category: e.target.value })}
                  >
                    {vendorCategories.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Nominal Tagihan (Rp)</label>
                  <input
                    type="number" required placeholder="50000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorBillForm.amount}
                    onChange={e => setVendorBillForm({ ...vendorBillForm, amount: e.target.value })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tanggal Tagihan</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorBillForm.billDate}
                    onChange={(val) => setVendorBillForm({ ...vendorBillForm, billDate: val })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Jatuh Tempo <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <DateFieldID
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={vendorBillForm.dueDate}
                    onChange={(val) => setVendorBillForm({ ...vendorBillForm, dueDate: val })}
                  />
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Keterangan Catatan</label>
                <input
                  type="text" placeholder="Tiket Group 45 Pax Keberangkatan Maret"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={vendorBillForm.notes}
                  onChange={e => setVendorBillForm({ ...vendorBillForm, notes: e.target.value })}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={closeVendorBillModal} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingVendorBill} className="px-4 py-2 bg-orange-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingVendorBill ? 'Menyimpan...' : (editingVendorBill ? 'Simpan Perubahan' : 'Simpan Tagihan Vendor')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showOperationalModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => { setShowOperationalModal(false); setEditingOperationalId(null); }} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <Building2 className="w-5 h-5 text-amber-500" /> {editingOperationalId ? 'Edit Biaya Operasional Kantor' : 'Catat Biaya Operasional Kantor'}
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Khusus buat pengeluaran yang bukan biaya trip/vendor — misalnya sewa kantor, gaji staff, listrik, ATK, dll.
            </p>

            <form onSubmit={handleOperationalSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-medium">Kategori Biaya</label>
                    <button
                      type="button"
                      onClick={openOpexCategoryModal}
                      className="flex items-center gap-1 text-[0.6875rem] text-amber-500 hover:text-amber-400"
                    >
                      <Settings className="w-3 h-3" /> Kelola Kategori
                    </button>
                  </div>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={operationalForm.category}
                    onChange={e => setOperationalForm({ ...operationalForm, category: e.target.value })}
                  >
                    {operationalCategories.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Nominal (Rp)</label>
                  <input
                    type="number" required placeholder="2500000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={operationalForm.amount}
                    onChange={e => setOperationalForm({ ...operationalForm, amount: e.target.value })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tanggal Biaya</label>
                  <DateFieldID
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={operationalForm.expenseDate}
                    onChange={(val) => setOperationalForm({ ...operationalForm, expenseDate: val })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Keluar dari Akun Kas/Bank</label>
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={operationalForm.accountId}
                    onChange={e => setOperationalForm({ ...operationalForm, accountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {financialAccounts.map(a => (
                      <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Saldo: Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Keterangan Catatan</label>
                <input
                  type="text" placeholder="Contoh: Sewa kantor bulan Agustus 2026"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={operationalForm.notes}
                  onChange={e => setOperationalForm({ ...operationalForm, notes: e.target.value })}
                />
              </div>

              {!editingOperationalId && (
                <div>
                  <label className="block mb-1 font-medium">Biaya Admin Bank <span className="font-normal text-[0.6875rem]">(opsional)</span></label>
                  <input
                    type="number" placeholder="6500"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={operationalForm.adminFee}
                    onChange={e => setOperationalForm({ ...operationalForm, adminFee: e.target.value })}
                  />
                  <p className={`text-[0.6875rem] ${styles.textSub} mt-1`}>
                    Isi kalau ada potongan biaya admin transfer dari bank (di luar nominal biaya di atas). Otomatis kecatet sebagai Biaya Operasional "Biaya Administrasi Bank" sendiri, nggak perlu input manual lagi lewat form terpisah.
                  </p>
                </div>
              )}

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => { setShowOperationalModal(false); setEditingOperationalId(null); }} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingOperational} className="px-4 py-2 bg-amber-600 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingOperational ? 'Menyimpan...' : (editingOperationalId ? 'Simpan Perubahan' : 'Simpan Biaya Operasional')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
