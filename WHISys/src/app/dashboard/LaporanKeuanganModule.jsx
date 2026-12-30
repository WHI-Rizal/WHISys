'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/lib/firebase';
import { collection, getDocs, doc, getDoc, addDoc, updateDoc, deleteDoc, query, where, orderBy, limit, writeBatch, documentId, increment } from 'firebase/firestore';
import {
  BookOpen, Wallet, TrendingUp, Scale, Users, RefreshCw, Download,
  ChevronDown, ChevronRight, ShieldCheck, X, BarChart3, CheckCircle2, RotateCcw, Receipt, ListChecks,
  Clock, ArrowDownLeft, ArrowUpRight, Eye, Pencil, Trash2, AlertTriangle, ArrowLeftRight, FileText
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import DateFieldID from '@/components/DateFieldID';
import TaxPpnTab from './TaxPpnTab';
import TrialBalanceTab from './TrialBalanceTab';
import { logActivity } from '../../lib/activityLog';
import { calculatePPN, isPpnExemptType } from '../../lib/ppn';
import { isBpihVendorPayment, sumBpih, bpihOffsetFor } from '../../lib/hajiFunds';
import { buildRevenueTransactions, refundBookingIdsHittingRevenue, latestRecognitionEntry } from '../../lib/revenueAdjustments';
import {
  COA, ACC, seedChartOfAccounts, fetchAllJournalEntries, fetchChartOfAccounts,
  runInitialJournalMigration, postJournalEntry, postRevenueRecognition, postRevenueUnrecognition,
  backfillOpexJournalCategories, diagnoseRescheduleMigrationImpact, applyRescheduleMigrationCorrection,
  diagnoseMissingBookingJournals, applyMissingBookingJournalsCorrection,
  diagnoseArReconciliation, diagnoseOrphanIncomePaymentJournals, removeDuplicateBookingCreatedEntries, removeOrphanBookingJournalEntries,
  diagnoseMissingCommissionJournals, applyMissingCommissionJournalsCorrection, deleteJournalEntryById,
  diagnoseMissingIncomePaymentJournals, applyMissingIncomePaymentJournalsCorrection,
  postFundTransfer, postOperationalExpense, deleteJournalEntriesBySource
} from '../../lib/journal';
import { parseBankStatementFile } from '../../lib/bankStatementParser';
import IntercompanyTab from './IntercompanyTab';
import SalesReportTab from './SalesReportTab';
import { ENTITY_LABEL, companyProfileFor } from '../../lib/companyEntity';
import { buildEntityContext, entityOfAccount, entityOfIncome, entityOfVendorPayment, entityOfExpense, entityOfJournalEntry, filterByEntity, ENTITY_MIXED } from '../../lib/entityLedger';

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

// Daftar bank umum — sama persis kayak yang dipakai BookingsModule.jsx & FinanceModule.jsx.
const BANK_LIST = ['BCA', 'Mandiri', 'BNI', 'BRI', 'BSI (Bank Syariah Indonesia)', 'CIMB Niaga', 'Danamon', 'Permata', 'BTN', 'Bank Lainnya'];
const resolveBankName = (bankName, customBankName) => {
  if (bankName === 'Bank Lainnya') return (customBankName || '').trim() || 'Bank Lainnya';
  return bankName || '';
};

// Kop surat PDF — dipakai bareng oleh semua export (Buku Besar, Neraca, P&L,
// dst) biar tampilannya konsisten: logo + nama PT + PPIU + alamat + kontak,
// garis pembatas, terus judul laporan center. Balikin posisi Y abis kop biar
// pemanggil tinggal lanjut nulis isi laporan dari situ.
const addPdfLetterhead = async (docPdf, companyProfile, title, subtitle) => {
  const profile = companyProfile || DEFAULT_COMPANY_PROFILE;
  const pageWidth = docPdf.internal.pageSize.getWidth();
  const marginX = 14;
  let cursorY = 16;

  try {
    const logoDataUrl = await loadImageAsDataURL('/logo.png');
    docPdf.addImage(logoDataUrl, 'PNG', marginX, cursorY - 4, 26, 16);
  } catch (err) {
    console.warn('Logo tidak berhasil dimuat untuk PDF:', err);
  }

  const textStartX = marginX + 30;
  docPdf.setFont('helvetica', 'bold');
  docPdf.setFontSize(13);
  docPdf.text(profile.name || DEFAULT_COMPANY_PROFILE.name, textStartX, cursorY);

  docPdf.setFont('helvetica', 'normal');
  docPdf.setFontSize(8.5);
  let subY = cursorY + 5;
  if (profile.ppiuNumber) {
    docPdf.text(profile.ppiuNumber, textStartX, subY);
    subY += 4;
  }
  if (profile.address) {
    docPdf.text(profile.address, textStartX, subY, { maxWidth: pageWidth - textStartX - marginX });
    subY += 4;
  }
  const contactLine = [profile.phone, profile.email].filter(Boolean).join('  •  ');
  if (contactLine) {
    docPdf.text(contactLine, textStartX, subY);
    subY += 4;
  }

  cursorY = Math.max(cursorY + 18, subY) + 2;
  docPdf.setDrawColor(180);
  docPdf.line(marginX, cursorY, pageWidth - marginX, cursorY);
  cursorY += 8;

  docPdf.setFont('helvetica', 'bold');
  docPdf.setFontSize(12);
  docPdf.text(title, pageWidth / 2, cursorY, { align: 'center' });
  cursorY += 6;

  if (subtitle) {
    docPdf.setFont('helvetica', 'normal');
    docPdf.setFontSize(9);
    docPdf.text(subtitle, pageWidth / 2, cursorY, { align: 'center' });
    cursorY += 4.5;
  }

  docPdf.setTextColor(0);
  return { cursorY, pageWidth, marginX };
};

// ---------------------------------------------------------------------
// Helper tanggal/format kecil — duplikat sengaja dari FinanceModule.jsx
// (bukan di-share lewat import) biar modul ini tetap independen & nggak
// nambah kopling ke file lain yang nggak perlu.
// ---------------------------------------------------------------------
const todayISODate = () => new Date().toISOString().slice(0, 10);

const formatDateDDMMYYYY = (dateString) => {
  if (!dateString || dateString === '-') return '-';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return dateString;
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
};

const formatRp = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;

// Label rekening kas/bank: pakai data financial_accounts yang masih aktif
// SEKARANG (nama akun + nama bank + no. rekening) biar jelas bedanya, bukan
// cuma "nama akun" hasil snapshot pas jurnal dibuat (yang kadang digenericin
// sama user jadi sama persis buat lebih dari satu rekening). Dipakai bareng
// oleh Neraca & Buku Besar biar labelnya konsisten di dua tempat.
const describeFinancialAccount = (fa, fallbackName) => {
  if (!fa) return fallbackName || 'Rekening Tanpa Nama';
  if (fa.type === 'Bank' && fa.bankName) {
    const tail = fa.accountNumber ? ` ${fa.accountNumber}` : '';
    return `${fa.name} — ${fa.bankName}${tail}`;
  }
  return fa.name || fallbackName || 'Rekening Tanpa Nama';
};

const getPeriodKey = (dateString) => {
  const d = dateString ? new Date(dateString) : new Date();
  if (isNaN(d.getTime())) return '-';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const formatPeriodLabel = (periodKey) => {
  if (!periodKey || periodKey === '-') return '-';
  // Kasus "all" (Semua Periode) kelewat dulu — `'all'.split('-')` ngasih
  // `['all']` (nggak ada karakter '-'), jadi `m` jadi `undefined` dan hasil
  // akhirnya kebaca literal "undefined all" di UI (lihat label di atas tabel
  // Analisis Margin P&L). Ditangkep eksplisit sebelum coba di-parse sebagai bulan-tahun.
  if (periodKey === 'all') return 'Semua Periode';
  const [y, m] = periodKey.split('-');
  const months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  return `${months[Number(m) - 1] || m} ${y}`;
};

const ACCOUNT_TYPE_ORDER = ['Aset', 'Liabilitas', 'Ekuitas', 'Pendapatan', 'Beban'];

const AGING_BUCKETS = [
  { key: '0-30', label: '0-30 Hari', min: 0, max: 30 },
  { key: '31-60', label: '31-60 Hari', min: 31, max: 60 },
  { key: '61-90', label: '61-90 Hari', min: 61, max: 90 },
  { key: '90+', label: '> 90 Hari', min: 91, max: Infinity },
];

const daysBetween = (fromISO, toISO) => {
  const from = new Date(fromISO);
  const to = new Date(toISO);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) return 0;
  return Math.floor((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24));
};

const bucketFor = (days) => AGING_BUCKETS.find(b => days >= b.min && days <= b.max) || AGING_BUCKETS[AGING_BUCKETS.length - 1];

export default function LaporanKeuanganModule({ theme = 'dark', currentUser = null }) {
  const isDark = theme === 'dark';
  const isSuperAdmin = (currentUser?.role || '').toLowerCase().includes('super');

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

  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('journal');
  // Tab Kas & Bank sekarang punya 2 bagian (24 Des 2026): saldo & mutasi
  // sistem, dan Rekonsiliasi Bank (dulu tab sendiri).
  const [cashBankView, setCashBankView] = useState('system');

  const [journalEntries, setJournalEntries] = useState([]);
  const [chartOfAccounts, setChartOfAccounts] = useState(COA);
  const [bookingsList, setBookingsList] = useState([]);
  const [packagesList, setPackagesList] = useState([]);
  const [vendorBills, setVendorBills] = useState([]);
  const [vendorsList, setVendorsList] = useState([]);
  const [financialAccounts, setFinancialAccounts] = useState([]);
  const [paymentsIncome, setPaymentsIncome] = useState([]);
  const [paymentsVendor, setPaymentsVendor] = useState([]);
  const [operationalExpenses, setOperationalExpenses] = useState([]);

  const [migrating, setMigrating] = useState(false);
  const [migrationDone, setMigrationDone] = useState(false);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [companyProfile, setCompanyProfile] = useState(DEFAULT_COMPANY_PROFILE);
  // Pilihan PT (30 Des 2026): 'ALL' = gabungan seperti sebelumnya,
  // 'WHINTER' / 'WHINDO' = laporan satu PT (lihat lib/entityLedger.js).
  const [entityFilter, setEntityFilter] = useState('ALL');
  const [companySettingsDoc, setCompanySettingsDoc] = useState(null);

  // Diagnosa & koreksi dampak reschedule di Migrasi Data Awal — lihat
  // diagnoseRescheduleMigrationImpact/applyRescheduleMigrationCorrection
  // di lib/journal.js buat penjelasan lengkap masalahnya.
  const [showRescheduleDiagnosis, setShowRescheduleDiagnosis] = useState(false);
  const [rescheduleDiagnosis, setRescheduleDiagnosis] = useState(null);
  const [applyingRescheduleFix, setApplyingRescheduleFix] = useState(false);

  // Diagnosa & koreksi booking yang kesimpen tapi jurnal `booking_created`-
  // nya gagal keposting (misal network/permission error pas nyimpen booking
  // baru) — lihat diagnoseMissingBookingJournals/applyMissingBookingJournalsCorrection
  // di lib/journal.js. Pola sama persis kayak Cek Dampak Reschedule di atas.
  const [showMissingJournalDiagnosis, setShowMissingJournalDiagnosis] = useState(false);
  const [missingJournalDiagnosis, setMissingJournalDiagnosis] = useState(null);
  const [applyingMissingJournalFix, setApplyingMissingJournalFix] = useState(false);

  // Rekonsiliasi Piutang Jamaah PER BOOKING — buat nyari tau persis booking
  // mana yang bikin Neraca beda sama Total Piutang Jamaah di tab Piutang &
  // Hutang (lihat diagnoseArReconciliation/removeDuplicateBookingCreatedEntries
  // di lib/journal.js). Read-only diagnosa, cuma aksi koreksi yang disediakan
  // di sini yang well-defined & aman (hapus jurnal booking_created yang
  // eksplisit dobel-posting) — mismatch lain ditampilin apa adanya biar staf/
  // finance yang putuskan koreksinya, bukan di-auto-apply.
  const [showArReconciliation, setShowArReconciliation] = useState(false);
  const [arReconciliation, setArReconciliation] = useState(null);
  const [removingDuplicates, setRemovingDuplicates] = useState(false);
  const [removingOrphans, setRemovingOrphans] = useState(false);
  const [expandedArBookingIds, setExpandedArBookingIds] = useState([]);
  const [deletingEntryId, setDeletingEntryId] = useState(null);
  const [removingOrphanPayments, setRemovingOrphanPayments] = useState(false);
  const [fixingArBookingId, setFixingArBookingId] = useState(null);

  // Diagnosa & koreksi jurnal Komisi Mitra/Agen yang belum pernah keposting
  // (lihat catatan lengkap di diagnoseMissingCommissionJournals, lib/journal.js
  // — gap-nya baru ditambal 11 Sep 2026, histori lama perlu dibackfill manual).
  const [commissionPayments, setCommissionPayments] = useState([]);
  const [showMissingCommissionDiagnosis, setShowMissingCommissionDiagnosis] = useState(false);
  const [missingCommissionDiagnosis, setMissingCommissionDiagnosis] = useState(null);
  const [applyingMissingCommissionFix, setApplyingMissingCommissionFix] = useState(false);

  // Diagnosa & koreksi jurnal Setoran Jamaah (payments_income) yang gagal
  // keposting — lihat diagnoseMissingIncomePaymentJournals, lib/journal.js.
  // Ini KETEMU nyusul laporan user pas ngecek rincian jurnal per booking di
  // "Rekonsiliasi Piutang per Booking" — bukan dobel-posting, tapi setoran
  // yang nggak pernah kejurnal sama sekali.
  const [showMissingIncomeDiagnosis, setShowMissingIncomeDiagnosis] = useState(false);
  const [missingIncomeDiagnosis, setMissingIncomeDiagnosis] = useState(null);
  const [applyingMissingIncomeFix, setApplyingMissingIncomeFix] = useState(false);

  const fetchData = async () => {
    setLoading(true);
    try {
      await seedChartOfAccounts();
      const [
        jeList, coaList, bookSnap, pkgSnap, billSnap, vendorSnap, accSnap,
        incomeSnap, vendorPaySnap, opexSnap, migFlagSnap, profileSnap, commissionSnap
      ] = await Promise.all([
        fetchAllJournalEntries(),
        fetchChartOfAccounts(),
        getDocs(collection(db, 'bookings')),
        getDocs(collection(db, 'packages')),
        getDocs(collection(db, 'vendor_bills')),
        getDocs(collection(db, 'vendors')),
        getDocs(collection(db, 'financial_accounts')),
        getDocs(collection(db, 'payments_income')),
        getDocs(collection(db, 'payments_vendor')),
        getDocs(collection(db, 'expenses_operational')),
        getDoc(doc(db, 'settings', 'journal_migration')),
        getDoc(doc(db, 'settings', 'company_profile')),
        getDocs(collection(db, 'partner_commission_payments')),
      ]);
      const opexList = opexSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(o => !o.isCategoryConfig);

      setChartOfAccounts(coaList);
      setBookingsList(bookSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      // Filter dokumen config kategori destinasi ('_destination_categories_config')
      // yang disamarkan sebagai doc di collection 'packages' sendiri (lihat
      // PackagesModule.jsx) — kalau nggak difilter, dia ikut ke-anggep "paket"
      // di semua tab yang pakai packagesList di sini (termasuk Analisa Margin).
      setPackagesList(pkgSnap.docs.filter(d => d.id !== '_destination_categories_config').map(d => ({ id: d.id, ...d.data() })));
      setVendorBills(billSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setVendorsList(vendorSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(v => !v.isCategoryConfig));
      setFinancialAccounts(accSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setPaymentsIncome(incomeSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setPaymentsVendor(vendorPaySnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setOperationalExpenses(opexList);
      setCommissionPayments(commissionSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setMigrationDone(!!(migFlagSnap.exists() && migFlagSnap.data().done));
      if (profileSnap.exists() && profileSnap.data().company) {
        setCompanyProfile({ ...DEFAULT_COMPANY_PROFILE, ...profileSnap.data().company });
      }
      if (profileSnap.exists()) setCompanySettingsDoc(profileSnap.data());

      // Tambal baris jurnal Beban Operasional lama yang belum punya field
      // `category` (dibuat sebelum fitur breakdown-per-kategori ada) —
      // idempotent, cuma nambal yang bolong. Kalau ada yang ditambal,
      // jurnalnya di-fetch ulang biar Buku Besar/breakdown langsung
      // kepakai versi yang udah lengkap tanpa perlu reload manual.
      try {
        const patched = await backfillOpexJournalCategories(opexList);
        setJournalEntries(patched > 0 ? await fetchAllJournalEntries() : jeList);
      } catch (err) {
        console.error('Gagal menambal kategori jurnal biaya operasional lama:', err);
        setJournalEntries(jeList);
      }
    } catch (err) {
      console.error('Gagal memuat data Laporan Keuangan:', err);
    }
    setLoading(false);
  };

  useEffect(() => { fetchData(); }, []);

  const handleRunMigration = async () => {
    if (!confirm('Migrasi data awal ini akan bikin jurnal dari SELURUH data lama (booking, setoran, bayar vendor, biaya operasional, pengakuan pendapatan, pembatalan) yang belum pernah dijurnal sebelumnya. Proses ini SEKALI JALAN doang dan tidak bisa diulang kalau sudah pernah sukses. Lanjutkan?')) return;
    setMigrating(true);
    try {
      const summary = await runInitialJournalMigration({
        financialAccounts, bookings: bookingsList, paymentsIncome, paymentsVendor,
        operationalExpenses, packages: packagesList,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      alert(`Migrasi selesai!\n\nJurnal dibuat: ${summary.created}\nDilewati (nominal 0): ${summary.skipped}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
    } catch (err) {
      alert('Gagal menjalankan migrasi: ' + err.message);
    }
    setMigrating(false);
  };

  const handleOpenRescheduleDiagnosis = () => {
    const result = diagnoseRescheduleMigrationImpact({ bookings: bookingsList, paymentsIncome, journalEntries });
    setRescheduleDiagnosis(result);
    setShowRescheduleDiagnosis(true);
  };

  const handleApplyRescheduleFix = async () => {
    if (!rescheduleDiagnosis || rescheduleDiagnosis.affected.length === 0) return;
    if (!confirm(`Terapkan koreksi buat ${rescheduleDiagnosis.affected.length} booking hasil reschedule yang kena dampak? Ini bakal posting jurnal koreksi tutup-buku + reklas carry-over per booking (aman diulang, item yang udah pernah dikoreksi otomatis dilewati).`)) return;
    setApplyingRescheduleFix(true);
    try {
      const summary = await applyRescheduleMigrationCorrection({
        affected: rescheduleDiagnosis.affected, bookings: bookingsList, packages: packagesList,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      alert(`Koreksi selesai!\n\nBooking dikoreksi: ${summary.corrected}\nDilewati (udah pernah dikoreksi/nggak kena dampak lagi): ${summary.skipped}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowRescheduleDiagnosis(false);
      setRescheduleDiagnosis(null);
    } catch (err) {
      alert('Gagal menerapkan koreksi: ' + err.message);
    }
    setApplyingRescheduleFix(false);
  };

  const handleOpenMissingJournalDiagnosis = () => {
    const result = diagnoseMissingBookingJournals({ bookings: bookingsList, journalEntries });
    setMissingJournalDiagnosis(result);
    setShowMissingJournalDiagnosis(true);
  };

  const handleApplyMissingJournalFix = async () => {
    if (!missingJournalDiagnosis || missingJournalDiagnosis.affected.length === 0) return;
    if (!confirm(`Posting jurnal buat ${missingJournalDiagnosis.affected.length} booking yang kelewat ini? Ini bakal jalanin "Booking baru" (Dr Piutang Jamaah, Cr Pendapatan Diterima Dimuka) per booking, pakai tanggal & nominal asli booking-nya (bukan tanggal hari ini) — aman diulang, booking yang udah kejurnal otomatis dilewati.`)) return;
    setApplyingMissingJournalFix(true);
    try {
      const summary = await applyMissingBookingJournalsCorrection({
        affected: missingJournalDiagnosis.affected,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      alert(`Koreksi selesai!\n\nBooking dikoreksi: ${summary.corrected}\nDilewati (udah kejurnal duluan): ${summary.skipped}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowMissingJournalDiagnosis(false);
      setMissingJournalDiagnosis(null);
    } catch (err) {
      alert('Gagal menerapkan koreksi: ' + err.message);
    }
    setApplyingMissingJournalFix(false);
  };

  const handleOpenArReconciliation = () => {
    const result = {
      ...diagnoseArReconciliation({ bookings: bookingsList, journalEntries }),
      orphanPayments: diagnoseOrphanIncomePaymentJournals({ paymentsIncome, journalEntries })
    };
    setArReconciliation(result);
    setShowArReconciliation(true);
  };

  const handleRemoveDuplicates = async () => {
    if (!arReconciliation || arReconciliation.duplicateBookingCreated.length === 0) return;
    if (!confirm(`Hapus jurnal "Booking baru" yang dobel-posting buat ${arReconciliation.duplicateBookingCreated.length} booking ini? Yang dipertahankan cuma jurnal yang PALING DULU dibuat per booking (yang asli), sisanya (hasil dobel) dihapus. Aman diulang.`)) return;
    setRemovingDuplicates(true);
    try {
      const summary = await removeDuplicateBookingCreatedEntries({ duplicateBookingCreated: arReconciliation.duplicateBookingCreated });
      alert(`Selesai!\n\nJurnal dobel yang dihapus: ${summary.deleted}\nBooking yang dibereskan: ${summary.keptBookings}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowArReconciliation(false);
      setArReconciliation(null);
    } catch (err) {
      alert('Gagal menghapus jurnal dobel: ' + err.message);
    }
    setRemovingDuplicates(false);
  };

  const handleRemoveOrphans = async () => {
    if (!arReconciliation || arReconciliation.orphanEntries.length === 0) return;
    if (!confirm(`Hapus ${arReconciliation.orphanEntries.length} jurnal yatim piatu (nempel ke booking yang udah dihapus permanen dari sistem)? Ini nggak bisa dibatalkan (tapi transaksi aslinya emang udah nggak ada juga).`)) return;
    setRemovingOrphans(true);
    try {
      const summary = await removeOrphanBookingJournalEntries({ orphanEntries: arReconciliation.orphanEntries });
      alert(`Selesai!\n\nJurnal yatim piatu yang dihapus: ${summary.deleted}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowArReconciliation(false);
      setArReconciliation(null);
    } catch (err) {
      alert('Gagal menghapus jurnal yatim piatu: ' + err.message);
    }
    setRemovingOrphans(false);
  };

  const handleRemoveOrphanPayments = async () => {
    const list = arReconciliation?.orphanPayments?.orphans || [];
    if (list.length === 0) return;
    if (!confirm(`Hapus ${list.length} jurnal setoran yang pembayarannya udah nggak ada di Riwayat Pembayaran? Pastikan daftarnya udah dicek, ini nggak bisa dibatalkan.`)) return;
    setRemovingOrphanPayments(true);
    try {
      for (const o of list) await deleteJournalEntryById(o.id);
      await fetchData();
      setShowArReconciliation(false);
      setArReconciliation(null);
      alert(`Selesai, ${list.length} jurnal setoran yatim dihapus. Buka lagi Rekonsiliasi buat lihat hasilnya.`);
    } catch (err) {
      alert('Gagal menghapus jurnal setoran yatim: ' + err.message);
    }
    setRemovingOrphanPayments(false);
  };

  // ---- Koreksi per booking dari popup Rekonsiliasi Piutang ----
  // Total uang yang BENERAN tercatat di Riwayat Setoran (payments_income)
  // buat satu booking. Ini sumber kebenaran buat "Total Dibayar".
  // Perbaikan audit 7 Des 2026 (#1): Laba Rugi & Akui Pendapatan pakai
  // setoran + baris koreksi refund batal / pindah reschedule (lihat
  // src/lib/revenueAdjustments.js), bukan payments_income mentah.
  const revenueTransactions = useMemo(
    () => buildRevenueTransactions(paymentsIncome, bookingsList),
    [paymentsIncome, bookingsList]
  );

  // ===== TAMPILAN PER PT (30 Des 2026) =====
  // Data mentah di atas tetap utuh untuk aksi (akui pendapatan, migrasi,
  // perbaikan); yang di bawah ini cuma untuk TAMPILAN tab laporan.
  const entityCtx = useMemo(() => buildEntityContext({
    financialAccounts, bookings: bookingsList, paymentsIncome, paymentsVendor,
    vendorBills, commissionPayments, operationalExpenses, packages: packagesList,
  }), [financialAccounts, bookingsList, paymentsIncome, paymentsVendor, vendorBills, commissionPayments, operationalExpenses, packagesList]);
  const entityView = useMemo(() => {
    const f = entityFilter;
    const je = filterByEntity(journalEntries, f, e => entityOfJournalEntry(e, entityCtx));
    const pk = filterByEntity(packagesList, f, p => entityCtx.packageEntity(p.id));
    const mixedPackages = f === 'ALL'
      ? packagesList.filter(p => entityCtx.packageEntity(p.id) === ENTITY_MIXED)
      : pk.mixed;
    return {
      journalEntries: je.rows,
      mixedJournalCount: je.mixed.length,
      mixedPackages,
      financialAccounts: filterByEntity(financialAccounts, f, entityOfAccount).rows,
      bookings: filterByEntity(bookingsList, f, b => entityCtx.bookingEntity.get(b.id)).rows,
      paymentsIncome: filterByEntity(paymentsIncome, f, tx => entityOfIncome(tx, entityCtx)).rows,
      revenueTransactions: filterByEntity(revenueTransactions, f, tx => entityOfIncome(tx, entityCtx)).rows,
      paymentsVendor: filterByEntity(paymentsVendor, f, v => entityOfVendorPayment(v, entityCtx)).rows,
      vendorBills: filterByEntity(vendorBills, f, v => entityOfVendorPayment(v, entityCtx)).rows,
      operationalExpenses: filterByEntity(operationalExpenses, f, ex => entityOfExpense(ex, entityCtx)).rows,
      commissionPayments: filterByEntity(commissionPayments, f, c => entityOfVendorPayment(c, entityCtx)).rows,
      packages: pk.rows,
      companyProfile: f === 'WHINDO'
        ? { ...DEFAULT_COMPANY_PROFILE, ...companyProfileFor('WHINDO', companySettingsDoc) }
        : companyProfile,
    };
  }, [entityFilter, entityCtx, journalEntries, paymentsVendor, packagesList, financialAccounts, bookingsList, paymentsIncome, revenueTransactions, vendorBills, operationalExpenses, commissionPayments, companyProfile, companySettingsDoc]);

  const arPaidFromPayments = (bookingId) => (paymentsIncome || [])
    .filter(p => p.bookingId === bookingId)
    .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);

  // Kasus 1: kolom "Total Dibayar" di booking nggak sama dengan Riwayat
  // Setoran (misal setoran dihapus lewat jalur yang nggak nyinkronin booking).
  // Hitung ulang dari payments_income, sama persis kayak syncBookingTotalPaid
  // di FinanceModule.
  const handleSyncArBookingPaid = async (item) => {
    if (fixingArBookingId) return;
    setFixingArBookingId(item.bookingId);
    try {
      const paySnap = await getDocs(query(collection(db, 'payments_income'), where('bookingId', '==', item.bookingId)));
      const pays = paySnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const paidReal = pays.reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
      const bkSnap = await getDoc(doc(db, 'bookings', item.bookingId));
      if (!bkSnap.exists()) { alert('Booking nggak ditemukan lagi. Buka ulang rekonsiliasi.'); return; }
      const bk = bkSnap.data();
      const totalAmount = Number(bk.totalAmount) || 0;
      if (!confirm(`Sinkronkan Total Dibayar booking ${item.bookingCode} dari Riwayat Setoran?\n\nTotal Dibayar sekarang: ${formatRp(bk.totalPaid || 0)}\nSesudah disinkronkan: ${formatRp(paidReal)}`)) return;
      const PAY_STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];
      const eff = pays.filter(p => !p.isDepositConversion)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
        .map((p, idx) => PAY_STAGES.includes(p.paymentStage) ? p.paymentStage : (idx === 0 ? 'DP Awal' : idx === 1 ? 'DP 2' : 'Pelunasan'));
      await updateDoc(doc(db, 'bookings', item.bookingId), {
        totalPaid: paidReal,
        paymentStatus: paidReal <= 0 ? 'Belum Bayar' : (paidReal >= totalAmount ? 'Full Payment' : 'DP Paid'),
        dp2Paid: eff.some(st => st === 'DP 2' || st === 'Pelunasan'),
        pelunasanPaid: eff.some(st => st === 'Pelunasan'),
      });
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'update', module: 'Laporan Keuangan', targetLabel: item.bookingCode,
        details: `Sinkron Total Dibayar dari Riwayat Setoran: ${formatRp(bk.totalPaid || 0)} menjadi ${formatRp(paidReal)}`
      });
      await fetchData();
      setShowArReconciliation(false);
      setArReconciliation(null);
      alert('Total Dibayar sudah disinkronkan. Buka lagi "Rekonsiliasi Piutang per Booking" buat lihat hasilnya.');
    } catch (err) {
      alert('Gagal sinkron Total Dibayar: ' + err.message);
    } finally {
      setFixingArBookingId(null);
    }
  };

  // Kasus 2: Total Dibayar sudah cocok dengan Riwayat Setoran, tapi jurnal
  // piutang booking beda dengan tagihan live (total tagihan dikurangi
  // setoran). Biasanya akibat koreksi total booking (Edit Grup) yang
  // dijalankan berkali-kali pakai data lama. Posting SATU jurnal koreksi
  // (source booking_edit_adjustment, pola sama dengan Edit booking) buat
  // menyamakan jurnal ke tagihan live. Angka dihitung ulang dari Firestore
  // saat tombol diklik, bukan dari tampilan popup.
  const handleFixArBookingJournal = async (item) => {
    if (fixingArBookingId) return;
    setFixingArBookingId(item.bookingId);
    try {
      const bkSnap = await getDoc(doc(db, 'bookings', item.bookingId));
      if (!bkSnap.exists()) { alert('Booking nggak ditemukan lagi. Buka ulang rekonsiliasi.'); return; }
      const bk = bkSnap.data();
      const paySnap = await getDocs(query(collection(db, 'payments_income'), where('bookingId', '==', item.bookingId)));
      const paidReal = paySnap.docs.reduce((acc, d) => acc + (Number(d.data().amount) || 0), 0);
      if (Math.abs(paidReal - (Number(bk.totalPaid) || 0)) > 1) {
        alert('Total Dibayar di booking belum sama dengan Riwayat Setoran. Klik "Sinkron Total Dibayar" dulu, baru koreksi jurnalnya.');
        return;
      }
      const liveOutstanding = Math.max(0, (Number(bk.totalAmount) || 0) - paidReal);
      const jSnap = await getDocs(query(collection(db, 'journal_entries'), where('reference', '==', item.bookingCode)));
      let journalNet = 0;
      jSnap.docs.forEach(d => (d.data().lines || []).forEach(l => {
        if (l.accountCode === ACC.PIUTANG_JAMAAH) journalNet += (Number(l.debit) || 0) - (Number(l.credit) || 0);
      }));
      const delta = Math.round(liveOutstanding - journalNet);
      if (Math.abs(delta) <= 1) {
        alert('Jurnal booking ini sudah sama dengan tagihan live. Buka ulang rekonsiliasi buat lihat hasil terbaru.');
        await fetchData();
        setShowArReconciliation(false);
        setArReconciliation(null);
        return;
      }
      const arah = delta < 0 ? 'MENGURANGI' : 'MENAMBAH';
      if (!confirm(`Koreksi jurnal booking ${item.bookingCode}?\n\nTagihan live: ${formatRp(liveOutstanding)}\nPiutang di jurnal: ${formatRp(journalNet)}\n\nAkan diposting 1 jurnal koreksi yang ${arah} Piutang Jamaah sebesar ${formatRp(Math.abs(delta))} (lawannya Pendapatan Diterima Dimuka). Jurnal lain tidak dihapus. Lanjut?`)) return;
      const amt = Math.abs(delta);
      await postJournalEntry({
        date: new Date().toISOString(),
        description: `Koreksi Rekonsiliasi Piutang ${item.bookingCode}`,
        source: 'booking_edit_adjustment', sourceDocId: item.bookingId, reference: item.bookingCode,
        lines: delta > 0 ? [
          { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: amt, credit: 0 },
          { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: 0, credit: amt },
        ] : [
          { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: amt, credit: 0 },
          { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: 0, credit: amt },
        ],
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'update', module: 'Laporan Keuangan', targetLabel: item.bookingCode,
        details: `Koreksi jurnal rekonsiliasi piutang: ${delta < 0 ? '-' : '+'}${formatRp(amt)}`
      });
      await fetchData();
      setShowArReconciliation(false);
      setArReconciliation(null);
      alert('Jurnal koreksi sudah diposting. Buka lagi "Rekonsiliasi Piutang per Booking", booking ini harusnya sudah hilang dari daftar.');
    } catch (err) {
      alert('Gagal mengoreksi jurnal: ' + err.message);
    } finally {
      setFixingArBookingId(null);
    }
  };

  const toggleArBookingExpand = (bookingId) => {
    setExpandedArBookingIds(prev => prev.includes(bookingId) ? prev.filter(x => x !== bookingId) : [...prev, bookingId]);
  };

  const handleDeleteArEntry = async (entryId, label) => {
    if (!confirm(`Hapus jurnal ini (${label})? Cuma hapus entry ini doang, bukan seluruh booking-nya. Pastikan udah yakin ini beneran dobel/salah sebelum hapus.`)) return;
    setDeletingEntryId(entryId);
    try {
      await deleteJournalEntryById(entryId);
      await fetchData();
      // Re-diagnosa pakai data yang baru di-fetch (fetchData nge-update
      // journalEntries/bookingsList state, tapi butuh nunggu 1 tick biar
      // state-nya kepake) — paling aman minta user buka ulang modalnya.
      setShowArReconciliation(false);
      setArReconciliation(null);
      alert('Jurnal berhasil dihapus. Buka lagi "Rekonsiliasi Piutang per Booking" buat lihat hasil terbarunya.');
    } catch (err) {
      alert('Gagal menghapus jurnal: ' + err.message);
    }
    setDeletingEntryId(null);
  };

  const handleOpenMissingIncomeDiagnosis = () => {
    const result = diagnoseMissingIncomePaymentJournals({ paymentsIncome, journalEntries });
    setMissingIncomeDiagnosis(result);
    setShowMissingIncomeDiagnosis(true);
  };

  const handleApplyMissingIncomeFix = async () => {
    if (!missingIncomeDiagnosis || missingIncomeDiagnosis.affected.length === 0) return;
    if (!confirm(`Posting jurnal buat ${missingIncomeDiagnosis.affected.length} setoran jamaah yang belum pernah kejurnal? Aman diulang, yang udah kejurnal otomatis dilewati.`)) return;
    setApplyingMissingIncomeFix(true);
    try {
      const summary = await applyMissingIncomePaymentJournalsCorrection({
        affected: missingIncomeDiagnosis.affected,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      alert(`Koreksi selesai!\n\nSetoran dikoreksi: ${summary.corrected}\nDilewati (udah kejurnal duluan): ${summary.skipped}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowMissingIncomeDiagnosis(false);
      setMissingIncomeDiagnosis(null);
    } catch (err) {
      alert('Gagal menerapkan koreksi: ' + err.message);
    }
    setApplyingMissingIncomeFix(false);
  };

  const handleOpenMissingCommissionDiagnosis = () => {
    const result = diagnoseMissingCommissionJournals({ commissionPayments, journalEntries });
    setMissingCommissionDiagnosis(result);
    setShowMissingCommissionDiagnosis(true);
  };

  const handleApplyMissingCommissionFix = async () => {
    if (!missingCommissionDiagnosis || missingCommissionDiagnosis.affected.length === 0) return;
    if (!confirm(`Posting jurnal buat ${missingCommissionDiagnosis.affected.length} pembayaran komisi Mitra/Agen lama yang belum pernah kejurnal? Aman diulang, yang udah kejurnal otomatis dilewati.`)) return;
    setApplyingMissingCommissionFix(true);
    try {
      const summary = await applyMissingCommissionJournalsCorrection({
        affected: missingCommissionDiagnosis.affected,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      });
      alert(`Koreksi selesai!\n\nKomisi dikoreksi: ${summary.corrected}\nDilewati (udah kejurnal duluan): ${summary.skipped}\nError: ${summary.errors.length}${summary.errors.length > 0 ? `\n\nDetail error:\n${summary.errors.slice(0, 10).join('\n')}` : ''}`);
      await fetchData();
      setShowMissingCommissionDiagnosis(false);
      setMissingCommissionDiagnosis(null);
    } catch (err) {
      alert('Gagal menerapkan koreksi: ' + err.message);
    }
    setApplyingMissingCommissionFix(false);
  };

  // Banner rekonsiliasi PASIF — dihitung otomatis dari data yang udah
  // ke-load (nggak nunggu staf klik tombol "Cek ..." manapun), biar kondisi
  // real laporan keuangan (ada selisih/jurnal bolong atau nggak) langsung
  // kelihatan begitu halaman ini dibuka. Ini bagian dari "tutup celah" biar
  // gap kayak kasus Piutang Jamaah (14 Sep 2026) nggak bisa lagi kegulung
  // diam-diam berminggu-minggu sebelum ketauan — sekarang staf/manajemen
  // langsung liat peringatan di paling atas halaman.
  const liveReconciliationSummary = useMemo(() => {
    const arDiag = diagnoseArReconciliation({ bookings: bookingsList, journalEntries });
    const missingBooking = diagnoseMissingBookingJournals({ bookings: bookingsList, journalEntries });
    const missingIncome = diagnoseMissingIncomePaymentJournals({ paymentsIncome, journalEntries });
    const missingCommission = diagnoseMissingCommissionJournals({ commissionPayments, journalEntries });

    // Total selisih Piutang Jamaah = jumlah absolut selisih per booking yang
    // beda (arDiag.mismatches, kalau ada), bukan cuma net (biar selisih plus
    // & minus antar booking nggak saling menutupi jadi keliatan "0" padahal
    // sebenarnya ada masalah di beberapa booking).
    const arMismatchTotal = (arDiag?.mismatches || []).reduce((acc, m) => acc + Math.abs(Number(m.diff) || 0), 0);
    const arMismatchCount = (arDiag?.mismatches || []).length;
    const orphanCount = (arDiag?.orphanEntries || []).length;
    const duplicateCount = (arDiag?.duplicateBookingCreated || []).length;

    const totalGaps = arMismatchCount + orphanCount + duplicateCount + missingBooking.count + missingIncome.count + missingCommission.count;
    return {
      isClean: totalGaps === 0,
      arMismatchTotal, arMismatchCount, orphanCount, duplicateCount,
      missingBookingCount: missingBooking.count,
      missingIncomeCount: missingIncome.count,
      missingCommissionCount: missingCommission.count,
      totalGaps,
    };
  }, [bookingsList, journalEntries, paymentsIncome, commissionPayments]);

  if (loading) {
    return (
      <div className={`${styles.cardBg} border rounded-xl p-12 text-center`}>
        <RefreshCw className={`w-6 h-6 mx-auto mb-3 animate-spin ${styles.textSub}`} />
        <p className={`text-xs ${styles.textSub}`}>Memuat data Laporan Keuangan...</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} border rounded-xl p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3`}>
        <div>
          <h2 className={`text-lg font-bold ${styles.textTitle} flex items-center gap-2`}>
            <Scale className="w-5 h-5 text-indigo-500" /> Laporan Keuangan
          </h2>
          <p className={`text-xs ${styles.textSub} mt-0.5`}>Jurnal Umum, Buku Besar, Neraca, Arus Kas, Piutang & Hutang — jurnal ganda otomatis dari setiap transaksi.</p>
        </div>
        <div className="flex items-center gap-2">
          {isSuperAdmin && !migrationDone && (
            <button
              onClick={handleRunMigration}
              disabled={migrating}
              className="px-3 py-2 bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium rounded-lg flex items-center gap-1.5 disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${migrating ? 'animate-spin' : ''}`} /> {migrating ? 'Memproses...' : 'Migrasi Data Awal'}
            </button>
          )}
          {isSuperAdmin && migrationDone && (
            <span className="text-[0.6562rem] text-emerald-500 flex items-center gap-1"><ShieldCheck className="w-3.5 h-3.5" /> Migrasi data awal sudah pernah dijalankan.</span>
          )}
          {isSuperAdmin && migrationDone && (
            <button
              onClick={handleOpenRescheduleDiagnosis}
              className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              title="Cek apakah ada booking hasil reschedule (sebelum migrasi jalan) yang kena dobel-catat di Neraca"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Cek Dampak Reschedule
            </button>
          )}
          {isSuperAdmin && (
            <button
              onClick={handleOpenMissingJournalDiagnosis}
              className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              title="Cek apakah ada booking yang kesimpen tapi jurnalnya gagal keposting (misal gara-gara error koneksi)"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Cek Booking Belum Terjurnal
            </button>
          )}
          {isSuperAdmin && (
            <button
              onClick={handleOpenArReconciliation}
              className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              title="Cari tau persis booking mana yang bikin Piutang Jamaah di Neraca beda sama Total Piutang Jamaah di tab Piutang & Hutang"
            >
              <Scale className="w-3.5 h-3.5" /> Rekonsiliasi Piutang per Booking
            </button>
          )}
          {isSuperAdmin && (
            <button
              onClick={handleOpenMissingIncomeDiagnosis}
              className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              title="Cek setoran jamaah yang belum pernah kejurnal (booking_created ada tapi income_payment-nya nggak ada)"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Cek Setoran Belum Terjurnal
            </button>
          )}
          {isSuperAdmin && (
            <button
              onClick={handleOpenMissingCommissionDiagnosis}
              className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              title="Cek pembayaran komisi Mitra/Agen lama yang belum pernah kejurnal (gap ditambal 11 Sep 2026)"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Cek Komisi Mitra Belum Terjurnal
            </button>
          )}
        </div>
      </div>

      {liveReconciliationSummary.isClean ? (
        <div className={`rounded-xl p-3 border flex items-center gap-2 text-xs ${isDark ? 'bg-emerald-950/30 border-emerald-800/50 text-emerald-400' : 'bg-emerald-50 border-emerald-200 text-emerald-700'}`}>
          <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
          <span>Rekonsiliasi otomatis: nggak ada selisih/jurnal bolong yang kedeteksi saat ini. Piutang Jamaah di Neraca sudah balance sama data live.</span>
        </div>
      ) : (
        <div className={`rounded-xl p-3 border text-xs ${isDark ? 'bg-rose-950/30 border-rose-800/50 text-rose-400' : 'bg-rose-50 border-rose-200 text-rose-700'}`}>
          <div className="flex items-center gap-2 font-bold mb-1.5">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>Rekonsiliasi otomatis nemuin {liveReconciliationSummary.totalGaps} celah di laporan keuangan — cek & benerin sebelum laporan ini dipakai manajemen.</span>
          </div>
          <ul className="pl-6 list-disc space-y-0.5">
            {liveReconciliationSummary.arMismatchCount > 0 && (
              <li>{liveReconciliationSummary.arMismatchCount} booking selisih antara Piutang Jamaah di jurnal vs data live (total selisih Rp {liveReconciliationSummary.arMismatchTotal.toLocaleString('id-ID')}) — buka "Rekonsiliasi Piutang per Booking".</li>
            )}
            {liveReconciliationSummary.orphanCount > 0 && (
              <li>{liveReconciliationSummary.orphanCount} jurnal yatim piatu (nempel ke booking yang udah dihapus permanen) — buka "Rekonsiliasi Piutang per Booking".</li>
            )}
            {liveReconciliationSummary.duplicateCount > 0 && (
              <li>{liveReconciliationSummary.duplicateCount} booking kena jurnal "Booking baru" dobel-posting — buka "Rekonsiliasi Piutang per Booking".</li>
            )}
            {liveReconciliationSummary.missingBookingCount > 0 && (
              <li>{liveReconciliationSummary.missingBookingCount} booking belum pernah kejurnal sama sekali — klik "Cek Booking Belum Terjurnal".</li>
            )}
            {liveReconciliationSummary.missingIncomeCount > 0 && (
              <li>{liveReconciliationSummary.missingIncomeCount} setoran jamaah belum kejurnal — klik "Cek Setoran Belum Terjurnal".</li>
            )}
            {liveReconciliationSummary.missingCommissionCount > 0 && (
              <li>{liveReconciliationSummary.missingCommissionCount} pembayaran komisi Mitra/Agen belum kejurnal — klik "Cek Komisi Mitra Belum Terjurnal".</li>
            )}
          </ul>
        </div>
      )}

      {showRescheduleDiagnosis && rescheduleDiagnosis && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Dampak Reschedule di Migrasi Data Awal</h3>
              <button onClick={() => { setShowRescheduleDiagnosis(false); setRescheduleDiagnosis(null); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Migrasi Data Awal nge-jurnal SEMUA booking apa adanya, termasuk booking yang statusnya udah "rescheduled" SEBELUM migrasi jalan — booking lama itu nggak ditutup buku, dan setoran "Carry-Over Reschedule"-nya (bukan uang beneran masuk) sempat ke-jurnal seolah kas beneran nambah. Ini diagnosa read-only dulu, belum ada jurnal apapun yang diposting.
            </p>
            {rescheduleDiagnosis.count === 0 ? (
              <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
                <CheckCircle2 className="w-4 h-4 text-emerald-500" /> Nggak ada booking yang kena dampak ini. Neraca kamu aman dari sisi reschedule.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Booking kena dampak</p>
                    <p className={`text-lg font-bold ${styles.textTitle}`}>{rescheduleDiagnosis.count}</p>
                  </div>
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Piutang belum ditutup buku + kas hantu</p>
                    <p className="text-lg font-bold text-amber-500">{formatRp(rescheduleDiagnosis.totalWriteOff + rescheduleDiagnosis.totalGhostCash)}</p>
                  </div>
                </div>
                <div className="overflow-x-auto mb-3">
                  <table className="w-full text-[0.6875rem]">
                    <thead className={styles.tableHeaderBg}>
                      <tr>
                        <th className="text-left p-2 font-medium">Booking Lama</th>
                        <th className="text-left p-2 font-medium">-&gt; Booking Baru</th>
                        <th className="text-right p-2 font-medium">Piutang belum ditutup</th>
                        <th className="text-right p-2 font-medium">Kas hantu (carry-over)</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {rescheduleDiagnosis.affected.map(item => (
                        <tr key={item.oldBookingId}>
                          <td className="p-2">{item.oldBookingCode || item.oldBookingId} <span className={styles.textSub}>({item.oldJamaahName || '-'})</span></td>
                          <td className="p-2">{item.newBookingCode}</td>
                          <td className="p-2 text-right">{formatRp(item.writeOffAmount)}</td>
                          <td className="p-2 text-right">{formatRp(item.ghostCashAmount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  onClick={handleApplyRescheduleFix}
                  disabled={applyingRescheduleFix}
                  className="w-full px-3 py-2.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {applyingRescheduleFix ? 'Memproses...' : `Terapkan Koreksi buat ${rescheduleDiagnosis.count} Booking Ini`}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {showMissingJournalDiagnosis && missingJournalDiagnosis && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Booking Belum Terjurnal</h3>
              <button onClick={() => { setShowMissingJournalDiagnosis(false); setMissingJournalDiagnosis(null); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Booking baru di sistem otomatis nge-jurnal Piutang Jamaah begitu disimpan. Kadang jurnalnya bisa gagal keposting (misal koneksi putus pas nyimpen) walau booking-nya sendiri tetap tersimpan — daftar di bawah ini booking status aktif yang KESIMPEN tapi belum ada jurnal "Booking baru"-nya sama sekali. Ini diagnosa read-only dulu, belum ada jurnal apapun yang diposting.
            </p>
            {missingJournalDiagnosis.count === 0 ? (
              <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
                <CheckCircle2 className="w-4 h-4 text-emerald-500" /> Nggak ada booking yang kelewat. Semua booking aktif udah kejurnal.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Booking kena dampak</p>
                    <p className={`text-lg font-bold ${styles.textTitle}`}>{missingJournalDiagnosis.count}</p>
                  </div>
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Piutang yang belum kejurnal</p>
                    <p className="text-lg font-bold text-amber-500">{formatRp(missingJournalDiagnosis.totalAmount)}</p>
                  </div>
                </div>
                <div className="overflow-x-auto mb-3">
                  <table className="w-full text-[0.6875rem]">
                    <thead className={styles.tableHeaderBg}>
                      <tr>
                        <th className="text-left p-2 font-medium">Booking</th>
                        <th className="text-left p-2 font-medium">Jamaah</th>
                        <th className="text-left p-2 font-medium">Tanggal Booking</th>
                        <th className="text-right p-2 font-medium">Total Amount</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {missingJournalDiagnosis.affected.map(item => (
                        <tr key={item.bookingId}>
                          <td className="p-2">{item.bookingCode || item.bookingId}</td>
                          <td className="p-2">{item.jamaahName || '-'}</td>
                          <td className="p-2">{formatDateDDMMYYYY((item.createdAt || '').slice(0, 10))}</td>
                          <td className="p-2 text-right">{formatRp(item.totalAmount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  onClick={handleApplyMissingJournalFix}
                  disabled={applyingMissingJournalFix}
                  className="w-full px-3 py-2.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {applyingMissingJournalFix ? 'Memproses...' : `Posting Jurnal buat ${missingJournalDiagnosis.count} Booking Ini`}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {showMissingIncomeDiagnosis && missingIncomeDiagnosis && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Setoran Jamaah Belum Terjurnal</h3>
              <button onClick={() => { setShowMissingIncomeDiagnosis(false); setMissingIncomeDiagnosis(null); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Sama kayak "Cek Booking Belum Terjurnal", tapi buat sisi SETORAN (payments_income) — kadang jurnalnya bisa gagal keposting (misal koneksi putus) walau setorannya sendiri tetap tersimpan & totalPaid booking udah kena update. Daftar di bawah ini setoran yang KESIMPEN tapi belum ada jurnal "Setoran"-nya sama sekali — akibatnya Piutang Jamaah di jurnal nggak pernah "keturunin" pas ada pembayaran ini, jadi keliatan lebih besar dari yang sebenarnya. Ini diagnosa read-only dulu, belum ada jurnal apapun yang diposting.
            </p>
            {missingIncomeDiagnosis.count === 0 ? (
              <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
                <CheckCircle2 className="w-4 h-4 text-emerald-500" /> Nggak ada setoran yang kelewat. Semua udah kejurnal.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Setoran kena dampak</p>
                    <p className={`text-lg font-bold ${styles.textTitle}`}>{missingIncomeDiagnosis.count}</p>
                  </div>
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Total belum kejurnal</p>
                    <p className="text-lg font-bold text-amber-500">{formatRp(missingIncomeDiagnosis.totalAmount)}</p>
                  </div>
                </div>
                <div className="overflow-x-auto mb-3">
                  <table className="w-full text-[0.6875rem]">
                    <thead className={styles.tableHeaderBg}>
                      <tr>
                        <th className="text-left p-2 font-medium">Booking</th>
                        <th className="text-left p-2 font-medium">Jamaah</th>
                        <th className="text-left p-2 font-medium">Tanggal</th>
                        <th className="text-right p-2 font-medium">Nominal</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {missingIncomeDiagnosis.affected.map(item => (
                        <tr key={item.paymentId}>
                          <td className="p-2">{item.bookingCode || '-'}</td>
                          <td className="p-2">{item.jamaahName || '-'}</td>
                          <td className="p-2">{formatDateDDMMYYYY((item.createdAt || '').slice(0, 10))}</td>
                          <td className="p-2 text-right">{formatRp(item.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  onClick={handleApplyMissingIncomeFix}
                  disabled={applyingMissingIncomeFix}
                  className="w-full px-3 py-2.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {applyingMissingIncomeFix ? 'Memproses...' : `Posting Jurnal buat ${missingIncomeDiagnosis.count} Setoran Ini`}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {showMissingCommissionDiagnosis && missingCommissionDiagnosis && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Komisi Mitra/Agen Belum Terjurnal</h3>
              <button onClick={() => { setShowMissingCommissionDiagnosis(false); setMissingCommissionDiagnosis(null); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Pembayaran Komisi Mitra/Agen (modul Mitra & Agen) sempat nggak pernah dijurnal sama sekali sejak fitur ini dibikin — cuma nulis Biaya Operasional + mutasi akun langsung, nggak pernah lewat jurnal ganda. Ditambal 11 September 2026 (transaksi baru otomatis kejurnal), tapi histori LAMA di bawah ini perlu di-backfill manual biar Neraca/Buku Besar/Arus Kas akurat. Read-only dulu, belum ada jurnal apapun yang diposting.
            </p>
            {missingCommissionDiagnosis.count === 0 ? (
              <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
                <CheckCircle2 className="w-4 h-4 text-emerald-500" /> Nggak ada yang kelewat. Semua pembayaran komisi udah kejurnal.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Pembayaran kena dampak</p>
                    <p className={`text-lg font-bold ${styles.textTitle}`}>{missingCommissionDiagnosis.count}</p>
                  </div>
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Total belum kejurnal</p>
                    <p className="text-lg font-bold text-amber-500">{formatRp(missingCommissionDiagnosis.totalAmount)}</p>
                  </div>
                </div>
                <div className="overflow-x-auto mb-3">
                  <table className="w-full text-[0.6875rem]">
                    <thead className={styles.tableHeaderBg}>
                      <tr>
                        <th className="text-left p-2 font-medium">Mitra/Agen</th>
                        <th className="text-left p-2 font-medium">Tanggal</th>
                        <th className="text-right p-2 font-medium">Nominal</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {missingCommissionDiagnosis.affected.map(item => (
                        <tr key={item.paymentId}>
                          <td className="p-2">{item.partnerName || '-'}</td>
                          <td className="p-2">{formatDateDDMMYYYY((item.createdAt || '').slice(0, 10))}</td>
                          <td className="p-2 text-right">{formatRp(item.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  onClick={handleApplyMissingCommissionFix}
                  disabled={applyingMissingCommissionFix}
                  className="w-full px-3 py-2.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {applyingMissingCommissionFix ? 'Memproses...' : `Posting Jurnal buat ${missingCommissionDiagnosis.count} Pembayaran Ini`}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {showArReconciliation && arReconciliation && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-4xl w-full max-h-[85vh] overflow-y-auto p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Rekonsiliasi Piutang Jamaah per Booking</h3>
              <button onClick={() => { setShowArReconciliation(false); setArReconciliation(null); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Bandingin per booking aktif: nilai "Piutang Jamaah" hasil jurnal (yang kepakai di Neraca) vs sisa tagihan live (totalAmount - totalPaid, yang kepakai di tab Piutang & Hutang). Cuma booking yang BEDA yang ditampilin. Diff positif = jurnal kelebihan catat (kemungkinan dobel-posting); diff negatif = jurnal kurang catat (ada yang belum kejurnal). Read-only, belum ada apapun yang diubah.
            </p>
            {arReconciliation.orphanPayments?.orphans?.length > 0 && (
              <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 mb-3">
                <p className="text-xs font-bold text-amber-500 mb-1">Ketemu {arReconciliation.orphanPayments.orphans.length} jurnal SETORAN yang pembayarannya udah nggak ada di Riwayat Pembayaran (total {formatRp(arReconciliation.orphanPayments.total)}). Biasanya sisa dari pembayaran yang dihapus tapi jurnalnya gagal ikut terhapus:</p>
                <ul className="text-[0.6875rem] text-amber-400 list-disc list-inside mb-2 max-h-32 overflow-y-auto">
                  {arReconciliation.orphanPayments.orphans.map(o => (
                    <li key={o.id}>{o.reference || o.sourceDocId} · {o.date ? String(o.date).slice(0, 10).split('-').reverse().join('/') : '-'} · {formatRp(o.amount)}</li>
                  ))}
                </ul>
                <button
                  onClick={handleRemoveOrphanPayments}
                  disabled={removingOrphanPayments}
                  className="w-full px-3 py-2 bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {removingOrphanPayments ? 'Memproses...' : `Hapus ${arReconciliation.orphanPayments.orphans.length} Jurnal Setoran Yatim Ini`}
                </button>
              </div>
            )}
            {arReconciliation.orphanEntries.length > 0 && (
              <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 mb-3">
                <p className="text-xs font-bold text-rose-500 mb-1">Ketemu {arReconciliation.orphanEntries.length} jurnal YATIM PIATU (nempel ke booking yang udah dihapus permanen dari sistem) — total Rp {formatRp(arReconciliation.orphanTotal1201)} nempel di Neraca selamanya kalau nggak dibersihin:</p>
                <ul className="text-[0.6875rem] text-rose-400 list-disc list-inside mb-2 max-h-32 overflow-y-auto">
                  {arReconciliation.orphanEntries.map(o => (
                    <li key={o.id}>{o.reference || o.sourceDocId} — {o.description} ({formatRp(o.net1201)})</li>
                  ))}
                </ul>
                <button
                  onClick={handleRemoveOrphans}
                  disabled={removingOrphans}
                  className="w-full px-3 py-2 bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                >
                  {removingOrphans ? 'Memproses...' : `Hapus ${arReconciliation.orphanEntries.length} Jurnal Yatim Piatu Ini`}
                </button>
              </div>
            )}
            {arReconciliation.count === 0 ? (
              <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
                <CheckCircle2 className="w-4 h-4 text-emerald-500" /> Nggak ada booking yang beda. Jurnal Piutang Jamaah sudah cocok 1:1 sama live-sum-nya.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Booking yang beda</p>
                    <p className={`text-lg font-bold ${styles.textTitle}`}>{arReconciliation.count}</p>
                  </div>
                  <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                    <p className={`text-[0.6562rem] ${styles.textSub}`}>Total selisih bersih</p>
                    <p className={`text-lg font-bold ${arReconciliation.totalDiff >= 0 ? 'text-rose-500' : 'text-amber-500'}`}>{formatRp(arReconciliation.totalDiff)}</p>
                  </div>
                </div>
                {arReconciliation.duplicateBookingCreated.length > 0 && (
                  <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 mb-3">
                    <p className="text-xs font-bold text-rose-500 mb-1">Ketemu {arReconciliation.duplicateBookingCreated.length} booking dengan jurnal "Booking baru" DOBEL-posting:</p>
                    <ul className="text-[0.6875rem] text-rose-400 list-disc list-inside mb-2">
                      {arReconciliation.duplicateBookingCreated.map(d => (
                        <li key={d.bookingId}>{d.bookingCode || d.bookingId} ({d.jamaahName || '-'}) — {d.count}x jurnal</li>
                      ))}
                    </ul>
                    <button
                      onClick={handleRemoveDuplicates}
                      disabled={removingDuplicates}
                      className="w-full px-3 py-2 bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold rounded-lg disabled:opacity-60"
                    >
                      {removingDuplicates ? 'Memproses...' : `Hapus Jurnal Dobel buat ${arReconciliation.duplicateBookingCreated.length} Booking Ini (pertahankan yang paling awal)`}
                    </button>
                  </div>
                )}
                <p className={`text-[0.6562rem] ${styles.textSub} mb-1.5`}>Klik baris buat lihat rincian jurnal per booking (biar ketauan persis entry mana yang dobel/salah, sebelum dihapus satu-satu).</p>
                <div className="overflow-x-auto mb-3">
                  <table className="w-full text-[0.6875rem]">
                    <thead className={styles.tableHeaderBg}>
                      <tr>
                        <th className="text-left p-2 font-medium">Booking</th>
                        <th className="text-left p-2 font-medium">Jamaah</th>
                        <th className="text-right p-2 font-medium">Sisa Tagihan (Live)</th>
                        <th className="text-right p-2 font-medium">Piutang (Jurnal)</th>
                        <th className="text-right p-2 font-medium">Diff</th>
                        <th className="p-2"></th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {arReconciliation.mismatches.map(item => (
                        <React.Fragment key={item.bookingId}>
                          <tr className={`cursor-pointer ${isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50'}`} onClick={() => toggleArBookingExpand(item.bookingId)}>
                            <td className="p-2">{item.bookingCode || item.bookingId}{item.isDuplicate && <span className="ml-1 text-[0.6875rem] text-rose-500 font-bold">DOBEL</span>}</td>
                            <td className="p-2">{item.jamaahName || '-'}</td>
                            <td className="p-2 text-right">{formatRp(item.liveOutstanding)}</td>
                            <td className="p-2 text-right">{formatRp(item.journalNet)}</td>
                            <td className={`p-2 text-right font-bold ${item.diff >= 0 ? 'text-rose-500' : 'text-amber-500'}`}>{item.diff >= 0 ? '+' : ''}{formatRp(item.diff)}</td>
                            <td className="p-2 text-right">{expandedArBookingIds.includes(item.bookingId) ? <ChevronDown className="w-3.5 h-3.5 inline" /> : <ChevronRight className="w-3.5 h-3.5 inline" />}</td>
                          </tr>
                          {expandedArBookingIds.includes(item.bookingId) && (
                            <tr>
                              <td colSpan={6} className={`p-0 ${styles.innerBg}`}>
                                {(() => {
                                  const paidPay = arPaidFromPayments(item.bookingId);
                                  const paidMismatch = Math.abs(paidPay - item.totalPaid) > 1;
                                  return (
                                    <div className={`px-3 py-2 text-[0.6562rem] border-b border-dashed border-slate-700/30 ${styles.textSub}`}>
                                      <div className="flex flex-wrap gap-x-5 gap-y-1">
                                        <span>Total Tagihan: <b className={styles.textTitle}>{formatRp(item.totalAmount)}</b></span>
                                        <span>Total Dibayar (di booking): <b className={styles.textTitle}>{formatRp(item.totalPaid)}</b></span>
                                        <span>Total di Riwayat Setoran: <b className={styles.textTitle}>{formatRp(paidPay)}</b></span>
                                      </div>
                                      {paidMismatch ? (
                                        <div className="mt-2">
                                          <p className="text-amber-500 font-semibold">Total Dibayar di booking nggak sama dengan Riwayat Setoran (kemungkinan ada setoran yang dihapus tanpa nyinkronin booking). Sinkronkan dulu, baru lihat selisih jurnalnya.</p>
                                          <button
                                            onClick={(e) => { e.stopPropagation(); handleSyncArBookingPaid(item); }}
                                            disabled={fixingArBookingId === item.bookingId}
                                            className="mt-1.5 px-3 py-1.5 rounded-lg text-[0.6562rem] font-bold bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-60"
                                          >
                                            {fixingArBookingId === item.bookingId ? 'Memproses...' : 'Sinkron Total Dibayar dari Riwayat Setoran'}
                                          </button>
                                        </div>
                                      ) : !item.isDuplicate ? (
                                        <div className="mt-2">
                                          <p>Total Dibayar sudah cocok dengan Riwayat Setoran, jadi tagihan live ({formatRp(item.liveOutstanding)}) yang dianggap benar. Selisih {formatRp(Math.abs(item.diff))} datang dari jurnal piutang booking ini (biasanya koreksi total booking yang dijalankan berkali-kali).</p>
                                          <button
                                            onClick={(e) => { e.stopPropagation(); handleFixArBookingJournal(item); }}
                                            disabled={fixingArBookingId === item.bookingId}
                                            className="mt-1.5 px-3 py-1.5 rounded-lg text-[0.6562rem] font-bold bg-brand-600 hover:bg-brand-500 text-white disabled:opacity-60"
                                          >
                                            {fixingArBookingId === item.bookingId ? 'Memproses...' : `Samakan Jurnal dengan Tagihan Live (${item.diff > 0 ? '-' : '+'}${formatRp(Math.abs(item.diff))})`}
                                          </button>
                                        </div>
                                      ) : (
                                        <p className="mt-2 text-rose-500 font-semibold">Booking ini punya jurnal "Booking baru" dobel. Hapus dulu lewat tombol "Hapus Jurnal Dobel" di atas.</p>
                                      )}
                                    </div>
                                  );
                                })()}
                                {item.entries.length === 0 ? (
                                  <p className={`p-3 text-[0.6562rem] ${styles.textSub}`}>Nggak ada jurnal yang nyentuh 1201 buat booking ini (aneh — cek manual di Jurnal Umum pakai kode booking ini).</p>
                                ) : (
                                  <table className="w-full text-[0.6562rem]">
                                    <thead>
                                      <tr className={styles.textSub}>
                                        <th className="text-left px-3 py-1.5 font-medium">Tanggal</th>
                                        <th className="text-left px-3 py-1.5 font-medium">Source</th>
                                        <th className="text-left px-3 py-1.5 font-medium">Deskripsi</th>
                                        <th className="text-right px-3 py-1.5 font-medium">Debit</th>
                                        <th className="text-right px-3 py-1.5 font-medium">Kredit</th>
                                        <th className="px-3 py-1.5"></th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {item.entries.map(en => (
                                        <tr key={en.id} className="border-t border-dashed border-slate-700/30">
                                          <td className="px-3 py-1.5">{formatDateDDMMYYYY((en.date || '').slice(0, 10))}</td>
                                          <td className="px-3 py-1.5">{en.source}{en.isManual && ' (manual)'}</td>
                                          <td className="px-3 py-1.5">{en.description}</td>
                                          <td className="px-3 py-1.5 text-right">{en.debit > 0 ? formatRp(en.debit) : '-'}</td>
                                          <td className="px-3 py-1.5 text-right">{en.credit > 0 ? formatRp(en.credit) : '-'}</td>
                                          <td className="px-3 py-1.5 text-right">
                                            <button
                                              onClick={(e) => { e.stopPropagation(); handleDeleteArEntry(en.id, `${en.source} - ${en.description}`); }}
                                              disabled={deletingEntryId === en.id}
                                              className="text-rose-500 hover:text-rose-400 disabled:opacity-50"
                                              title="Hapus entry jurnal ini"
                                            >
                                              <Trash2 className="w-3.5 h-3.5" />
                                            </button>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Pilihan PT (30 Des 2026) */}
      <div className={`${styles.cardBg} border rounded-xl p-3 space-y-2`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-xs font-semibold ${styles.textTitle} mr-1`}>Laporan untuk:</span>
          {[
            { key: 'ALL', label: 'Gabungan (semua PT)' },
            { key: 'WHINTER', label: ENTITY_LABEL.WHINTER },
            { key: 'WHINDO', label: ENTITY_LABEL.WHINDO },
          ].map(o => (
            <button
              key={o.key}
              onClick={() => setEntityFilter(o.key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${entityFilter === o.key ? styles.tabActive : `border-transparent ${styles.textSub}`}`}
            >
              {o.label}
            </button>
          ))}
        </div>
        <p className={`text-[0.6875rem] ${styles.textSub}`}>
          Booking yang dibuat sebelum 1 Jan 2027 milik WHINTER (termasuk setoran &amp; pelunasannya), sesudahnya milik WHINDO. Rekening ikut PT yang diset di Kas &amp; Bank. Tab "Hutang Piutang Antar PT" selalu menampilkan semua data.
        </p>
        {entityView.mixedPackages.length > 0 && (
          <p className="text-[0.6875rem] text-amber-500">
            ⚠ {entityView.mixedPackages.length} paket berisi booking dua PT ({entityView.mixedPackages.slice(0, 3).map(p => p.name).join(', ')}{entityView.mixedPackages.length > 3 ? ', …' : ''}).
            {entityFilter !== 'ALL' && ` Jurnal pendapatan & biaya vendornya (${entityView.mixedJournalCount} entri) sementara ditampilkan utuh di kedua PT sampai fitur pembagian per jumlah jamaah selesai.`}
          </p>
        )}
      </div>

      <div className={`${styles.cardBg} border rounded-xl p-1.5 flex flex-wrap gap-1`}>
        {[
          { key: 'journal', label: 'Jurnal Umum', icon: BookOpen },
          { key: 'cash_bank', label: 'Kas & Bank', icon: Wallet },
          { key: 'ledger', label: 'Buku Besar', icon: Wallet },
          { key: 'trial_balance', label: 'Neraca Saldo', icon: ListChecks },
          { key: 'balance_sheet', label: 'Neraca', icon: Scale },
          { key: 'profit_loss', label: 'Laba Rugi (P&L)', icon: BarChart3 },
          { key: 'cash_flow', label: 'Arus Kas', icon: TrendingUp },
          { key: 'ar_ap', label: 'Piutang & Hutang', icon: Users },
          { key: 'margin_analysis', label: 'Analisa Margin', icon: ArrowUpRight },
          { key: 'tax_ppn', label: 'Pajak (PPN)', icon: Receipt },
          { key: 'sales_report', label: 'Sales Report', icon: FileText },
          ...(isSuperAdmin || (currentUser?.role || '').toLowerCase() === 'finance'
            ? [{ key: 'intercompany', label: 'Hutang Piutang Antar PT', icon: ArrowLeftRight }]
            : []),
        ].map(t => (
          <button
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 border ${activeTab === t.key ? styles.tabActive : `border-transparent ${styles.textSub} hover:${styles.textTitle}`}`}
          >
            <t.icon className="w-3.5 h-3.5" /> {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'journal' && (
        <JournalTab styles={styles} isDark={isDark} journalEntries={entityView.journalEntries} chartOfAccounts={chartOfAccounts} financialAccounts={entityView.financialAccounts} currentUser={currentUser} onRefresh={fetchData} />
      )}
      {activeTab === 'ledger' && (
        <LedgerTab styles={styles} isDark={isDark} journalEntries={entityView.journalEntries} chartOfAccounts={chartOfAccounts} financialAccounts={entityView.financialAccounts} companyProfile={entityView.companyProfile} />
      )}
      {activeTab === 'trial_balance' && (
        <TrialBalanceTab styles={styles} isDark={isDark} journalEntries={entityView.journalEntries} chartOfAccounts={chartOfAccounts} />
      )}
      {activeTab === 'sales_report' && (
        <SalesReportTab styles={styles} isDark={isDark} bookingsList={entityView.bookings} packagesList={entityView.packages} paymentsIncome={entityView.paymentsIncome} companyProfile={entityView.companyProfile} currentUser={currentUser} />
      )}
      {activeTab === 'tax_ppn' && (
        <TaxPpnTab styles={styles} isDark={isDark} currentUser={currentUser} journalEntries={entityView.journalEntries} financialAccounts={entityView.financialAccounts} onRefresh={fetchData} />
      )}
      {activeTab === 'balance_sheet' && (
        <BalanceSheetTab styles={styles} isDark={isDark} journalEntries={entityView.journalEntries} chartOfAccounts={chartOfAccounts} financialAccounts={entityView.financialAccounts} companyProfile={entityView.companyProfile} generatingPdf={generatingPdf} setGeneratingPdf={setGeneratingPdf} />
      )}
      {activeTab === 'cash_flow' && (
        <CashFlowTab styles={styles} isDark={isDark} journalEntries={entityView.journalEntries} financialAccounts={entityView.financialAccounts} />
      )}
      {activeTab === 'ar_ap' && (
        <ArApTab styles={styles} isDark={isDark} bookingsList={entityView.bookings} vendorBills={entityView.vendorBills} vendorsList={vendorsList} />
      )}
      {activeTab === 'profit_loss' && (
        <ProfitLossTab
          styles={styles} isDark={isDark} currentUser={currentUser}
          transactions={entityView.revenueTransactions} vendorPayments={entityView.paymentsVendor}
          journalEntries={entityView.journalEntries}
          operationalExpenses={entityView.operationalExpenses} packagesList={entityView.packages}
          commissionPayments={entityView.commissionPayments}
          onRefresh={fetchData}
          entityLocked={entityFilter !== 'ALL'}
          companyProfileOverride={entityFilter === 'WHINDO' ? entityView.companyProfile : null}
        />
      )}
      {activeTab === 'margin_analysis' && (
        <MarginAnalysisTab
          styles={styles} isDark={isDark}
          packagesList={entityView.packages} journalEntries={entityView.journalEntries} companyProfile={entityView.companyProfile}
        />
      )}
      {activeTab === 'cash_bank' && (
        <div className="space-y-3">
          <div className={`${styles.cardBg} border rounded-xl p-1.5 flex flex-wrap gap-1`}>
            {[
              { key: 'system', label: 'Saldo & Mutasi Sistem', icon: Wallet },
              { key: 'reconciliation', label: 'Rekonsiliasi Bank (Mutasi Rekening Koran)', icon: RefreshCw },
            ].map(v => (
              <button
                key={v.key}
                onClick={() => setCashBankView(v.key)}
                className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 border ${cashBankView === v.key ? styles.tabActive : `border-transparent ${styles.textSub} hover:${styles.textTitle}`}`}
              >
                <v.icon className="w-3.5 h-3.5" /> {v.label}
              </button>
            ))}
          </div>
          {cashBankView === 'system' ? (
            <CashBankTab styles={styles} isDark={isDark} currentUser={currentUser} financialAccounts={entityView.financialAccounts} journalEntries={entityView.journalEntries} migrationDone={migrationDone} onRefresh={fetchData} />
          ) : (
            <BankReconciliationTab styles={styles} isDark={isDark} currentUser={currentUser} financialAccounts={entityView.financialAccounts} />
          )}
        </div>
      )}
      {activeTab === 'intercompany' && (
        <IntercompanyTab styles={styles} isDark={isDark} currentUser={currentUser} financialAccounts={financialAccounts} operationalExpenses={operationalExpenses} onChanged={fetchData} />
      )}
    </div>
  );
}

// =====================================================================
// TAB 1: JURNAL UMUM
// =====================================================================
function JournalTab({ styles, isDark, journalEntries, chartOfAccounts, financialAccounts = [], currentUser, onRefresh }) {
  const [expandedIds, setExpandedIds] = useState([]);
  const [filterStart, setFilterStart] = useState('');
  const [filterEnd, setFilterEnd] = useState('');
  const [filterSource, setFilterSource] = useState('all');
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualForm, setManualForm] = useState({
    date: todayISODate(), description: '', debitAccount: '', creditAccount: '', amount: '',
    debitBankId: '', creditBankId: '', updateBalance: true
  });
  const [savingManual, setSavingManual] = useState(false);

  const isFinanceOrAdmin = ['finance', 'admin', 'super admin'].includes((currentUser?.role || '').toLowerCase()) || (currentUser?.role || '').toLowerCase().includes('super');

  const sources = Array.from(new Set(journalEntries.map(e => e.source).filter(Boolean)));

  const filtered = journalEntries.filter(e => {
    const dateStr = (e.date || '').slice(0, 10);
    if (filterStart && dateStr < filterStart) return false;
    if (filterEnd && dateStr > filterEnd) return false;
    if (filterSource !== 'all' && e.source !== filterSource) return false;
    return true;
  });

  const toggleExpand = (id) => setExpandedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    const amt = Number(manualForm.amount);
    if (!manualForm.debitAccount || !manualForm.creditAccount) {
      alert('Pilih akun Debit dan akun Kredit dulu.');
      return;
    }
    // Akun 1101 Kas & Bank WAJIB dirinci ke rekening (financial_accounts) —
    // biar Buku Besar per rekening, Arus Kas & Rekonsiliasi Bank nggak
    // kemasukan baris "Rekening Tanpa Nama". Debit & Kredit sama-sama 1101
    // boleh, asal rekeningnya beda (= pindah dana antar rekening).
    const debitIsBank = manualForm.debitAccount === ACC.KAS_BANK;
    const creditIsBank = manualForm.creditAccount === ACC.KAS_BANK;
    if (debitIsBank && !manualForm.debitBankId) { alert('Pilih rekening Kas/Bank untuk sisi Debit.'); return; }
    if (creditIsBank && !manualForm.creditBankId) { alert('Pilih rekening Kas/Bank untuk sisi Kredit.'); return; }
    if (manualForm.debitAccount === manualForm.creditAccount && !(debitIsBank && manualForm.debitBankId !== manualForm.creditBankId)) {
      alert(debitIsBank ? 'Rekening Debit dan Kredit tidak boleh sama.' : 'Akun Debit dan Kredit tidak boleh sama.');
      return;
    }
    if (!(amt > 0)) {
      alert('Isi nominal yang valid (lebih dari 0).');
      return;
    }
    setSavingManual(true);
    try {
      const debitAcc = chartOfAccounts.find(a => a.code === manualForm.debitAccount);
      const creditAcc = chartOfAccounts.find(a => a.code === manualForm.creditAccount);
      const debitBank = debitIsBank ? financialAccounts.find(a => a.id === manualForm.debitBankId) : null;
      const creditBank = creditIsBank ? financialAccounts.find(a => a.id === manualForm.creditBankId) : null;
      const bankDetail = (b) => (b ? { accountId: b.id, financialAccountName: b.name } : {});
      const manualId = `manual_${Date.now()}`;
      const entryDate = new Date(`${manualForm.date}T12:00:00+07:00`).toISOString();
      const desc = manualForm.description || 'Jurnal Koreksi Manual';
      await postJournalEntry({
        date: entryDate,
        description: desc,
        source: 'manual', sourceDocId: manualId, reference: '',
        lines: [
          { accountCode: debitAcc.code, accountName: debitAcc.name, debit: amt, credit: 0, ...bankDetail(debitBank) },
          { accountCode: creditAcc.code, accountName: creditAcc.name, debit: 0, credit: amt, ...bankDetail(creditBank) },
        ],
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
        isManual: true
      });
      // Opsional (default ON): samakan juga saldo rekening di Kas & Bank +
      // catat di riwayat mutasi rekening (account_mutations), pola sama
      // dengan transaksi lain — biar saldo rekening & jurnal nggak selisih.
      if (manualForm.updateBalance && (debitBank || creditBank)) {
        try {
          const mb = writeBatch(db);
          const addMut = (bank, type) => {
            mb.update(doc(db, 'financial_accounts', bank.id), { balance: increment(type === 'in' ? amt : -amt) });
            mb.set(doc(collection(db, 'account_mutations')), {
              accountId: bank.id, accountName: bank.name, type, amount: amt,
              description: `Jurnal Manual: ${desc}`, reference: '',
              source: 'manual_journal', sourceDocId: manualId, createdAt: entryDate,
            });
          };
          if (debitBank) addMut(debitBank, 'in');
          if (creditBank) addMut(creditBank, 'out');
          await mb.commit();
        } catch (balErr) {
          alert('Jurnal tersimpan, TAPI saldo/mutasi rekening gagal diperbarui: ' + balErr.message + '. Sesuaikan saldo rekening secara manual di menu Kas & Bank.');
        }
      }
      setShowManualModal(false);
      setManualForm({ date: todayISODate(), description: '', debitAccount: '', creditAccount: '', amount: '', debitBankId: '', creditBankId: '', updateBalance: true });
      onRefresh();
    } catch (err) {
      alert('Gagal menyimpan jurnal manual: ' + err.message);
    }
    setSavingManual(false);
  };

  return (
    <div className="space-y-3">
      <div className={`${styles.cardBg} border rounded-xl p-4 flex flex-wrap items-end gap-3`}>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Dari Tanggal</label>
          <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`} value={filterStart} onChange={(val) => setFilterStart(val)} />
        </div>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Sampai Tanggal</label>
          <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`} value={filterEnd} onChange={(val) => setFilterEnd(val)} />
        </div>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Sumber</label>
          <select className={`${styles.inputBg} rounded-lg p-2 text-xs border`} value={filterSource} onChange={e => setFilterSource(e.target.value)}>
            <option value="all">Semua Sumber</option>
            {sources.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="flex-1" />
        {isFinanceOrAdmin && (
          <button onClick={() => setShowManualModal(true)} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium rounded-lg">
            + Jurnal Manual
          </button>
        )}
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className={styles.tableHeaderBg}>
              <tr>
                <th className="text-left p-3 font-medium">Tanggal</th>
                <th className="text-left p-3 font-medium">Deskripsi</th>
                <th className="text-left p-3 font-medium">Sumber</th>
                <th className="text-right p-3 font-medium">Debit</th>
                <th className="text-right p-3 font-medium">Kredit</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {filtered.length === 0 && (
                <tr><td colSpan={6} className={`p-6 text-center ${styles.textSub}`}>Belum ada jurnal pada periode/filter ini.</td></tr>
              )}
              {filtered.map(entry => (
                <React.Fragment key={entry.id}>
                  <tr className={`cursor-pointer ${isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50'}`} onClick={() => toggleExpand(entry.id)}>
                    <td className="p-3 whitespace-nowrap">{formatDateDDMMYYYY(entry.date)}</td>
                    <td className={`p-3 ${styles.textTitle}`}>{entry.description}{entry.isManual ? <span className="ml-1.5 text-[0.6875rem] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-400">Manual</span> : ''}</td>
                    <td className={`p-3 ${styles.textSub}`}>{entry.source}</td>
                    <td className="p-3 text-right font-medium">{formatRp(entry.totalDebit)}</td>
                    <td className="p-3 text-right font-medium">{formatRp(entry.totalCredit)}</td>
                    <td className="p-3 text-right">{expandedIds.includes(entry.id) ? <ChevronDown className="w-4 h-4 inline" /> : <ChevronRight className="w-4 h-4 inline" />}</td>
                  </tr>
                  {expandedIds.includes(entry.id) && (
                    <tr>
                      <td colSpan={6} className={`p-0 ${styles.innerBg}`}>
                        <table className="w-full text-[0.6875rem]">
                          <thead>
                            <tr className={styles.textSub}>
                              <th className="text-left px-6 py-1.5 font-medium">Akun</th>
                              <th className="text-right px-6 py-1.5 font-medium">Debit</th>
                              <th className="text-right px-6 py-1.5 font-medium">Kredit</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(entry.lines || []).map((line, i) => (
                              <tr key={i}>
                                <td className={`px-6 py-1 ${styles.textTitle}`}>{line.accountCode} - {line.accountName}{line.financialAccountName ? ` (${line.financialAccountName})` : ''}</td>
                                <td className="px-6 py-1 text-right">{line.debit > 0 ? formatRp(line.debit) : '-'}</td>
                                <td className="px-6 py-1 text-right">{line.credit > 0 ? formatRp(line.credit) : '-'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showManualModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative`}>
            <button onClick={() => setShowManualModal(false)} className={`absolute right-4 top-4 ${styles.textSub}`}><X className="w-5 h-5" /></button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4`}>Jurnal Koreksi Manual</h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-4`}>Buat entry jurnal 2 baris (1 Debit, 1 Kredit) buat koreksi yang nggak bisa lewat transaksi normal. Nominal debit & kredit otomatis sama (balance).</p>
            <form onSubmit={handleManualSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Tanggal</label>
                <DateFieldID required className={`w-full ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.date} onChange={(val) => setManualForm({ ...manualForm, date: val })} />
              </div>
              <div>
                <label className="block mb-1 font-medium">Akun Debit</label>
                <select required className={`w-full ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.debitAccount} onChange={e => setManualForm({ ...manualForm, debitAccount: e.target.value, debitBankId: '' })}>
                  <option value="">-- Pilih Akun --</option>
                  {chartOfAccounts.map(a => <option key={a.code} value={a.code}>{a.code} - {a.name}</option>)}
                </select>
                {manualForm.debitAccount === ACC.KAS_BANK && (
                  <select required className={`w-full mt-2 ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.debitBankId} onChange={e => setManualForm({ ...manualForm, debitBankId: e.target.value })}>
                    <option value="">-- Pilih Rekening Kas/Bank --</option>
                    {financialAccounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.accountNumber ? ` - ${a.accountNumber}` : ''}</option>)}
                  </select>
                )}
              </div>
              <div>
                <label className="block mb-1 font-medium">Akun Kredit</label>
                <select required className={`w-full ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.creditAccount} onChange={e => setManualForm({ ...manualForm, creditAccount: e.target.value, creditBankId: '' })}>
                  <option value="">-- Pilih Akun --</option>
                  {chartOfAccounts.map(a => <option key={a.code} value={a.code}>{a.code} - {a.name}</option>)}
                </select>
                {manualForm.creditAccount === ACC.KAS_BANK && (
                  <select required className={`w-full mt-2 ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.creditBankId} onChange={e => setManualForm({ ...manualForm, creditBankId: e.target.value })}>
                    <option value="">-- Pilih Rekening Kas/Bank --</option>
                    {financialAccounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.accountNumber ? ` - ${a.accountNumber}` : ''}</option>)}
                  </select>
                )}
              </div>
              <div>
                <label className="block mb-1 font-medium">Nominal (Rp)</label>
                <input type="number" required className={`w-full ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.amount} onChange={e => setManualForm({ ...manualForm, amount: e.target.value })} />
              </div>
              <div>
                <label className="block mb-1 font-medium">Keterangan</label>
                <input type="text" className={`w-full ${styles.inputBg} rounded-lg p-2.5 border`} value={manualForm.description} onChange={e => setManualForm({ ...manualForm, description: e.target.value })} placeholder="Koreksi saldo..." />
              </div>
              {(manualForm.debitAccount === ACC.KAS_BANK || manualForm.creditAccount === ACC.KAS_BANK) && (
                <label className="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" className="mt-0.5" checked={manualForm.updateBalance} onChange={e => setManualForm({ ...manualForm, updateBalance: e.target.checked })} />
                  <span>Ikut perbarui saldo rekening &amp; catat di mutasi rekening <span className="opacity-70">(matikan kalau jurnal ini cuma membetulkan pencatatan dan saldo rekening di menu Kas &amp; Bank sudah benar)</span></span>
                </label>
              )}
              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowManualModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>Batal</button>
                <button type="submit" disabled={savingManual} className="px-4 py-2 bg-indigo-600 text-white rounded-lg font-medium disabled:opacity-60">{savingManual ? 'Menyimpan...' : 'Simpan Jurnal'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// TAB 2: BUKU BESAR
// =====================================================================
function LedgerTab({ styles, isDark, journalEntries, chartOfAccounts, financialAccounts, companyProfile }) {
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [accountCode, setAccountCode] = useState(chartOfAccounts[0]?.code || '');
  const [subAccountId, setSubAccountId] = useState(''); // '' = semua rekening (khusus 1101 - Kas & Bank)
  const [filterStart, setFilterStart] = useState('');
  const [filterEnd, setFilterEnd] = useState('');

  const account = chartOfAccounts.find(a => a.code === accountCode);
  const isKasBank = accountCode === ACC.KAS_BANK;
  const isOpex = accountCode === ACC.OPEX;

  // Khusus 1101 - Kas & Bank: 1 akun COA ini nampung banyak rekening
  // (financial_accounts) sekaligus, jadi dikasih dropdown tambahan buat
  // milih rekening spesifik atau lihat semuanya digabung.
  const kasBankAccountOptions = isKasBank ? (() => {
    const byId = {};
    financialAccounts.forEach(fa => { byId[fa.id] = { accountId: fa.id, label: describeFinancialAccount(fa) }; });
    journalEntries.forEach(e => (e.lines || []).forEach(l => {
      if (l.accountCode !== ACC.KAS_BANK || !l.accountId || byId[l.accountId]) return;
      byId[l.accountId] = { accountId: l.accountId, label: l.financialAccountName || 'Rekening Tanpa Nama' };
    }));
    return Object.values(byId);
  })() : [];

  // Khusus 5201 - Beban Operasional: sama persis pola-nya kayak Kas & Bank
  // di atas, cuma yang dipecah bukan rekening tapi kategori biaya — ditarik
  // langsung dari kategori yang nempel di baris jurnal (l.category), jadi
  // kategori baru yang ditambah lewat "Kelola Kategori" otomatis kebaca di
  // sini juga begitu ada transaksi pertamanya, nggak perlu setting tambahan.
  const opexCategoryOptions = isOpex ? (() => {
    const set = new Set();
    journalEntries.forEach(e => (e.lines || []).forEach(l => {
      if (l.accountCode === ACC.OPEX && l.category) set.add(l.category);
    }));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  })() : [];

  const handleAccountCodeChange = (code) => {
    setAccountCode(code);
    setSubAccountId('');
  };

  const matchesSubFilter = (l) => {
    if (isKasBank) return !subAccountId || l.accountId === subAccountId;
    if (isOpex) return !subAccountId || l.category === subAccountId;
    return true;
  };

  // Semua baris jurnal yang nyentuh akun terpilih, diurutkan tanggal ASC,
  // dihitung saldo berjalan (running balance) sesuai normalBalance akun
  // (debit-normal: +debit -credit; credit-normal: +credit -debit).
  const rows = journalEntries
    .filter(e => (e.lines || []).some(l => l.accountCode === accountCode && matchesSubFilter(l)))
    .filter(e => {
      const d = (e.date || '').slice(0, 10);
      if (filterStart && d < filterStart) return false;
      if (filterEnd && d > filterEnd) return false;
      return true;
    })
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
    .flatMap(e => (e.lines || [])
      .filter(l => l.accountCode === accountCode && matchesSubFilter(l))
      .map(l => ({
        date: e.date, description: e.description, source: e.source,
        debit: l.debit || 0, credit: l.credit || 0, financialAccountName: l.financialAccountName
      })));

  let running = 0;
  const isDebitNormal = !account || account.normalBalance === 'debit';
  const rowsWithBalance = rows.map(r => {
    running += isDebitNormal ? (r.debit - r.credit) : (r.credit - r.debit);
    return { ...r, balance: running };
  });

  const selectedSubAccountLabel = isKasBank && subAccountId
    ? (kasBankAccountOptions.find(o => o.accountId === subAccountId)?.label || '')
    : (isOpex && subAccountId ? subAccountId : '');

  const handleExportPdf = async () => {
    setGeneratingPdf(true);
    try {
      const docPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      const { cursorY } = await addPdfLetterhead(
        docPdf, companyProfile,
        `BUKU BESAR - ${account?.code || ''} ${account?.name || ''}${selectedSubAccountLabel ? ' — ' + selectedSubAccountLabel : ''}`,
        `Dicetak: ${formatDateDDMMYYYY(new Date().toISOString())}`
      );
      autoTable(docPdf, {
        startY: cursorY + 2,
        margin: { left: 14, right: 14 },
        head: [['Tanggal', 'Deskripsi', 'Debit', 'Kredit', 'Saldo']],
        body: rowsWithBalance.map(r => [
          formatDateDDMMYYYY(r.date), r.description,
          r.debit > 0 ? r.debit.toLocaleString('id-ID') : '-',
          r.credit > 0 ? r.credit.toLocaleString('id-ID') : '-',
          r.balance.toLocaleString('id-ID')
        ]),
        styles: { fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' } }
      });
      const fileSuffix = subAccountId ? '-' + (isKasBank ? subAccountId.slice(-6) : subAccountId.replace(/[^a-zA-Z0-9]+/g, '-')) : '';
      docPdf.save(`Buku-Besar-${account?.code || ''}${fileSuffix}-${todayISODate()}.pdf`);
    } catch (err) {
      alert('Gagal membuat PDF Buku Besar: ' + err.message);
    }
    setGeneratingPdf(false);
  };

  return (
    <div className="space-y-3">
      <div className={`${styles.cardBg} border rounded-xl p-4 flex flex-wrap items-end gap-3`}>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Pilih Akun</label>
          <select className={`${styles.inputBg} rounded-lg p-2 text-xs border min-w-[220px]`} value={accountCode} onChange={e => handleAccountCodeChange(e.target.value)}>
            {chartOfAccounts.map(a => <option key={a.code} value={a.code}>{a.code} - {a.name}</option>)}
          </select>
        </div>
        {isKasBank && (
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Rekening</label>
            <select className={`${styles.inputBg} rounded-lg p-2 text-xs border min-w-[220px]`} value={subAccountId} onChange={e => setSubAccountId(e.target.value)}>
              <option value="">Semua Rekening (Digabung)</option>
              {kasBankAccountOptions.map(o => <option key={o.accountId} value={o.accountId}>{o.label}</option>)}
            </select>
          </div>
        )}
        {isOpex && (
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Kategori</label>
            <select className={`${styles.inputBg} rounded-lg p-2 text-xs border min-w-[220px]`} value={subAccountId} onChange={e => setSubAccountId(e.target.value)}>
              <option value="">Semua Kategori (Digabung)</option>
              {opexCategoryOptions.map(cat => <option key={cat} value={cat}>{cat}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Dari Tanggal</label>
          <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`} value={filterStart} onChange={(val) => setFilterStart(val)} />
        </div>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Sampai Tanggal</label>
          <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`} value={filterEnd} onChange={(val) => setFilterEnd(val)} />
        </div>
        <div className="flex-1" />
        <button onClick={handleExportPdf} disabled={generatingPdf} className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5 disabled:opacity-60">
          <Download className="w-3.5 h-3.5" /> {generatingPdf ? 'Membuat...' : 'Export PDF'}
        </button>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className={styles.tableHeaderBg}>
              <tr>
                <th className="text-left p-3 font-medium">Tanggal</th>
                <th className="text-left p-3 font-medium">Deskripsi</th>
                <th className="text-right p-3 font-medium">Debit</th>
                <th className="text-right p-3 font-medium">Kredit</th>
                <th className="text-right p-3 font-medium">Saldo</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {rowsWithBalance.length === 0 && (
                <tr><td colSpan={5} className={`p-6 text-center ${styles.textSub}`}>Belum ada mutasi buat akun ini.</td></tr>
              )}
              {rowsWithBalance.map((r, i) => (
                <tr key={i}>
                  <td className="p-3 whitespace-nowrap">{formatDateDDMMYYYY(r.date)}</td>
                  <td className={`p-3 ${styles.textTitle}`}>{r.description}{r.financialAccountName ? ` — ${r.financialAccountName}` : ''}</td>
                  <td className="p-3 text-right">{r.debit > 0 ? formatRp(r.debit) : '-'}</td>
                  <td className="p-3 text-right">{r.credit > 0 ? formatRp(r.credit) : '-'}</td>
                  <td className={`p-3 text-right font-semibold ${styles.textTitle}`}>{formatRp(r.balance)}</td>
                </tr>
              ))}
            </tbody>
            {rowsWithBalance.length > 0 && (
              <tfoot>
                <tr className={styles.tableHeaderBg}>
                  <td colSpan={4} className="p-3 text-right font-bold">Saldo Akhir</td>
                  <td className="p-3 text-right font-bold">{formatRp(rowsWithBalance[rowsWithBalance.length - 1].balance)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// TAB 3: NERACA (BALANCE SHEET)
// =====================================================================
function BalanceSheetTab({ styles, isDark, journalEntries, chartOfAccounts, financialAccounts, companyProfile, generatingPdf, setGeneratingPdf }) {
  const [asOfDate, setAsOfDate] = useState(todayISODate());

  // Saldo tiap akun s/d tanggal terpilih — jumlahin semua baris jurnal yang
  // tanggalnya <= asOfDate, arah saldo sesuai normalBalance akun.
  const balanceByAccount = {};
  chartOfAccounts.forEach(a => { balanceByAccount[a.code] = 0; });
  // 1101 - Kas & Bank juga dipecah per rekening (accountId di tiap baris
  // jurnal, dari financial_accounts), biar Neraca nggak nge-gabung semua
  // rekening jadi satu angka doang.
  const kasBankByAccountId = {};
  journalEntries
    .filter(e => (e.date || '').slice(0, 10) <= asOfDate)
    .forEach(e => {
      (e.lines || []).forEach(l => {
        const acc = chartOfAccounts.find(a => a.code === l.accountCode);
        if (!acc) return;
        const delta = acc.normalBalance === 'debit' ? (l.debit - l.credit) : (l.credit - l.debit);
        balanceByAccount[l.accountCode] = (balanceByAccount[l.accountCode] || 0) + delta;
        if (l.accountCode === ACC.KAS_BANK) {
          const key = l.accountId || '__tanpa_rekening__';
          if (!kasBankByAccountId[key]) {
            kasBankByAccountId[key] = { accountId: l.accountId || null, accountName: l.financialAccountName || 'Rekening Tanpa Nama', balance: 0 };
          }
          kasBankByAccountId[key].balance += delta;
        }
      });
    });
  // Urutkan ikutin urutan financial_accounts yang masih aktif dulu, baru
  // sisanya (misal rekening yang udah dihapus tapi masih ada histori jurnal).
  const kasBankRows = [
    ...financialAccounts
      .filter(fa => kasBankByAccountId[fa.id])
      .map(fa => ({ ...kasBankByAccountId[fa.id], accountName: describeFinancialAccount(fa, kasBankByAccountId[fa.id].accountName) })),
    ...Object.entries(kasBankByAccountId)
      .filter(([key]) => !financialAccounts.some(fa => fa.id === key))
      .map(([, v]) => v),
  ].filter(r => Math.abs(r.balance) >= 1 || financialAccounts.some(fa => fa.id === r.accountId));
  // Kalau masih ada label yang sama persis (misal dua-duanya emang dikasih
  // nama "Kas & Bank" tanpa bank/no. rekening pembeda), tempelin potongan ID
  // biar tetap bisa dibedain di layar & PDF.
  const labelCount = {};
  kasBankRows.forEach(r => { labelCount[r.accountName] = (labelCount[r.accountName] || 0) + 1; });
  kasBankRows.forEach(r => {
    if (labelCount[r.accountName] > 1 && r.accountId) {
      r.accountName = `${r.accountName} (${r.accountId.slice(-4)})`;
    }
  });

  const byType = {};
  ACCOUNT_TYPE_ORDER.forEach(t => { byType[t] = []; });
  chartOfAccounts.forEach(a => {
    const bal = balanceByAccount[a.code] || 0;
    if (Math.abs(bal) < 1 && !['Aset', 'Liabilitas', 'Ekuitas'].includes(a.type)) return;
    (byType[a.type] || (byType[a.type] = [])).push({ ...a, balance: bal });
  });

  const totalAset = (byType['Aset'] || []).reduce((acc, a) => acc + a.balance, 0);
  const totalLiabilitas = (byType['Liabilitas'] || []).reduce((acc, a) => acc + a.balance, 0);
  // Laba Ditahan berjalan (belum ditutup ke Modal) dihitung dari selisih
  // Pendapatan - Beban s/d tanggal ini, ditambahkan ke Modal/Laba Ditahan
  // biar Neraca tetap balance walau belum ada proses tutup buku periodik.
  const totalPendapatan = (byType['Pendapatan'] || []).reduce((acc, a) => acc + a.balance, 0);
  const totalBeban = (byType['Beban'] || []).reduce((acc, a) => acc + a.balance, 0);
  const labaBerjalan = totalPendapatan - totalBeban;
  const totalEkuitasBase = (byType['Ekuitas'] || []).reduce((acc, a) => acc + a.balance, 0);
  const totalEkuitas = totalEkuitasBase + labaBerjalan;

  const selisih = totalAset - (totalLiabilitas + totalEkuitas);

  const handleExportPdf = async () => {
    setGeneratingPdf(true);
    try {
      const docPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      const { cursorY: tableStartY } = await addPdfLetterhead(
        docPdf, companyProfile, 'NERACA (BALANCE SHEET)', `Per Tanggal: ${formatDateDDMMYYYY(asOfDate)}`
      );

      const assetRows = [];
      (byType['Aset'] || []).forEach(a => {
        assetRows.push([`${a.code} - ${a.name}`, a.balance.toLocaleString('id-ID')]);
        if (a.code === ACC.KAS_BANK) {
          kasBankRows.forEach(r => assetRows.push([`   - ${r.accountName}`, r.balance.toLocaleString('id-ID')]));
        }
      });
      assetRows.push(['TOTAL ASET', totalAset.toLocaleString('id-ID')]);
      autoTable(docPdf, {
        startY: tableStartY, margin: { left: 14, right: 110 },
        head: [['Aset', 'Rp']], body: assetRows,
        styles: { fontSize: 8, cellPadding: 2 }, headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 1: { halign: 'right' } },
        didParseCell: (d) => { if (d.row.index === assetRows.length - 1) d.cell.styles.fontStyle = 'bold'; }
      });

      const liabRows = (byType['Liabilitas'] || []).map(a => [`${a.code} - ${a.name}`, a.balance.toLocaleString('id-ID')]);
      liabRows.push(['TOTAL LIABILITAS', totalLiabilitas.toLocaleString('id-ID')]);
      const eqRows = [...(byType['Ekuitas'] || []).map(a => [`${a.code} - ${a.name}`, a.balance.toLocaleString('id-ID')]), ['Laba Berjalan', labaBerjalan.toLocaleString('id-ID')], ['TOTAL EKUITAS', totalEkuitas.toLocaleString('id-ID')]];
      autoTable(docPdf, {
        startY: tableStartY, margin: { left: 110, right: 14 },
        head: [['Liabilitas & Ekuitas', 'Rp']], body: [...liabRows, ['', ''], ...eqRows],
        styles: { fontSize: 8, cellPadding: 2 }, headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 1: { halign: 'right' } }
      });

      const finalY = Math.max(docPdf.lastAutoTable.finalY, tableStartY) + 10;
      docPdf.setFontSize(9);
      docPdf.text(`Selisih Aset vs (Liabilitas + Ekuitas): Rp ${selisih.toLocaleString('id-ID')} ${Math.abs(selisih) < 2 ? '(Balance)' : '(TIDAK BALANCE — cek jurnal)'}`, 14, finalY);

      docPdf.save(`Neraca-WHISys-${asOfDate}.pdf`);
    } catch (err) {
      alert('Gagal membuat PDF Neraca: ' + err.message);
    }
    setGeneratingPdf(false);
  };

  return (
    <div className="space-y-3">
      <div className={`${styles.cardBg} border rounded-xl p-4 flex flex-wrap items-end gap-3`}>
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Per Tanggal</label>
          <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[110px]`} value={asOfDate} onChange={(val) => setAsOfDate(val)} />
        </div>
        <div className="flex-1" />
        <button onClick={handleExportPdf} disabled={generatingPdf} className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5 disabled:opacity-60">
          <Download className="w-3.5 h-3.5" /> {generatingPdf ? 'Membuat...' : 'Export PDF'}
        </button>
      </div>

      <div className={`rounded-xl p-3 border flex items-center gap-2 text-xs ${Math.abs(selisih) < 2 ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500' : 'bg-rose-500/10 border-rose-500/30 text-rose-500'}`}>
        <Scale className="w-4 h-4" />
        {Math.abs(selisih) < 2 ? 'Neraca Balance — Total Aset = Total Liabilitas + Ekuitas.' : `Neraca TIDAK Balance — selisih ${formatRp(selisih)}. Cek jurnal (kemungkinan ada input yang belum lewat mekanisme auto-jurnal).`}
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <h3 className={`p-3 font-bold text-sm ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Aset</h3>
          <table className="w-full text-xs">
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {(byType['Aset'] || []).map(a => (
                a.code === ACC.KAS_BANK ? (
                  <React.Fragment key={a.code}>
                    <tr>
                      <td className={`p-3 font-semibold ${styles.textTitle}`}>{a.code} - {a.name}</td>
                      <td className={`p-3 text-right font-semibold ${styles.textTitle}`}>{formatRp(a.balance)}</td>
                    </tr>
                    {kasBankRows.map(r => (
                      <tr key={r.accountId || r.accountName}>
                        <td className={`p-3 pl-6 text-[0.6875rem] ${styles.textSub}`}>— {r.accountName}</td>
                        <td className={`p-3 text-right text-[0.6875rem] ${styles.textSub}`}>{formatRp(r.balance)}</td>
                      </tr>
                    ))}
                  </React.Fragment>
                ) : (
                  <tr key={a.code}>
                    <td className={`p-3 ${styles.textSub}`}>{a.code} - {a.name}</td>
                    <td className={`p-3 text-right ${styles.textTitle}`}>{formatRp(a.balance)}</td>
                  </tr>
                )
              ))}
            </tbody>
            <tfoot>
              <tr className={styles.tableHeaderBg}>
                <td className="p-3 font-bold">Total Aset</td>
                <td className="p-3 text-right font-bold">{formatRp(totalAset)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <h3 className={`p-3 font-bold text-sm ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Liabilitas & Ekuitas</h3>
          <table className="w-full text-xs">
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {(byType['Liabilitas'] || []).map(a => (
                <tr key={a.code}>
                  <td className={`p-3 ${styles.textSub}`}>{a.code} - {a.name}</td>
                  <td className={`p-3 text-right ${styles.textTitle}`}>{formatRp(a.balance)}</td>
                </tr>
              ))}
              <tr>
                <td className={`p-3 font-semibold ${styles.textTitle}`}>Total Liabilitas</td>
                <td className={`p-3 text-right font-semibold ${styles.textTitle}`}>{formatRp(totalLiabilitas)}</td>
              </tr>
              {(byType['Ekuitas'] || []).map(a => (
                <tr key={a.code}>
                  <td className={`p-3 ${styles.textSub}`}>{a.code} - {a.name}</td>
                  <td className={`p-3 text-right ${styles.textTitle}`}>{formatRp(a.balance)}</td>
                </tr>
              ))}
              <tr>
                <td className={`p-3 ${styles.textSub}`}>Laba Berjalan (Pendapatan - Beban)</td>
                <td className={`p-3 text-right ${styles.textTitle}`}>{formatRp(labaBerjalan)}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr className={styles.tableHeaderBg}>
                <td className="p-3 font-bold">Total Ekuitas</td>
                <td className="p-3 text-right font-bold">{formatRp(totalEkuitas)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// TAB 4: ARUS KAS
// =====================================================================
function CashFlowTab({ styles, isDark, journalEntries, financialAccounts }) {
  // Semua baris jurnal yang nyentuh akun 1101 Kas & Bank, dikelompokkan per
  // bulan (kas masuk = debit, kas keluar = credit) & per source.
  const cashLines = [];
  journalEntries.forEach(e => {
    // Pindah dana antar rekening sendiri bukan kas masuk/keluar perusahaan.
    if (e.source === 'fund_transfer') return;
    (e.lines || []).filter(l => l.accountCode === ACC.KAS_BANK).forEach(l => {
      cashLines.push({ period: getPeriodKey(e.date), source: e.source, debit: l.debit || 0, credit: l.credit || 0, date: e.date, description: e.description });
    });
  });

  const byPeriod = {};
  cashLines.forEach(l => {
    if (!byPeriod[l.period]) byPeriod[l.period] = { masuk: 0, keluar: 0, bySource: {} };
    byPeriod[l.period].masuk += l.debit;
    byPeriod[l.period].keluar += l.credit;
    if (!byPeriod[l.period].bySource[l.source]) byPeriod[l.period].bySource[l.source] = { masuk: 0, keluar: 0 };
    byPeriod[l.period].bySource[l.source].masuk += l.debit;
    byPeriod[l.period].bySource[l.source].keluar += l.credit;
  });

  const periods = Object.keys(byPeriod).sort().reverse();
  const [expandedPeriods, setExpandedPeriods] = useState([]);
  const togglePeriod = (p) => setExpandedPeriods(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p]);

  const totalMasuk = cashLines.reduce((acc, l) => acc + l.debit, 0);
  const totalKeluar = cashLines.reduce((acc, l) => acc + l.credit, 0);
  const netKasJurnal = totalMasuk - totalKeluar;
  const totalSaldoAkunSaatIni = financialAccounts.reduce((acc, a) => acc + (Number(a.balance) || 0), 0);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Kas Masuk</p>
          <p className="text-lg font-bold text-emerald-500">{formatRp(totalMasuk)}</p>
        </div>
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Kas Keluar</p>
          <p className="text-lg font-bold text-rose-500">{formatRp(totalKeluar)}</p>
        </div>
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Kas Bersih (dari Jurnal)</p>
          <p className={`text-lg font-bold ${styles.textTitle}`}>{formatRp(netKasJurnal)}</p>
        </div>
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Saldo Kas/Bank Saat Ini (Rekonsiliasi)</p>
          <p className={`text-lg font-bold ${Math.abs(netKasJurnal - totalSaldoAkunSaatIni) < 2 ? 'text-emerald-500' : 'text-amber-500'}`}>{formatRp(totalSaldoAkunSaatIni)}</p>
          {Math.abs(netKasJurnal - totalSaldoAkunSaatIni) >= 2 && (
            <p className="text-[0.6875rem] text-amber-500 mt-1">Beda dgn Kas Bersih Jurnal (mungkin ada saldo awal/mutasi manual di luar jurnal).</p>
          )}
        </div>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className={styles.tableHeaderBg}>
              <tr>
                <th className="text-left p-3 font-medium">Periode</th>
                <th className="text-right p-3 font-medium">Kas Masuk</th>
                <th className="text-right p-3 font-medium">Kas Keluar</th>
                <th className="text-right p-3 font-medium">Kas Bersih</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {periods.length === 0 && (
                <tr><td colSpan={5} className={`p-6 text-center ${styles.textSub}`}>Belum ada mutasi Kas & Bank.</td></tr>
              )}
              {periods.map(p => (
                <React.Fragment key={p}>
                  <tr className={`cursor-pointer ${isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50'}`} onClick={() => togglePeriod(p)}>
                    <td className={`p-3 font-medium ${styles.textTitle}`}>{formatPeriodLabel(p)}</td>
                    <td className="p-3 text-right text-emerald-500">{formatRp(byPeriod[p].masuk)}</td>
                    <td className="p-3 text-right text-rose-500">{formatRp(byPeriod[p].keluar)}</td>
                    <td className={`p-3 text-right font-semibold ${styles.textTitle}`}>{formatRp(byPeriod[p].masuk - byPeriod[p].keluar)}</td>
                    <td className="p-3 text-right">{expandedPeriods.includes(p) ? <ChevronDown className="w-4 h-4 inline" /> : <ChevronRight className="w-4 h-4 inline" />}</td>
                  </tr>
                  {expandedPeriods.includes(p) && (
                    <tr>
                      <td colSpan={5} className={`p-0 ${styles.innerBg}`}>
                        <table className="w-full text-[0.6875rem]">
                          <thead>
                            <tr className={styles.textSub}>
                              <th className="text-left px-6 py-1.5 font-medium">Sumber</th>
                              <th className="text-right px-6 py-1.5 font-medium">Masuk</th>
                              <th className="text-right px-6 py-1.5 font-medium">Keluar</th>
                            </tr>
                          </thead>
                          <tbody>
                            {Object.entries(byPeriod[p].bySource).map(([src, v]) => (
                              <tr key={src}>
                                <td className={`px-6 py-1 ${styles.textTitle}`}>{src}</td>
                                <td className="px-6 py-1 text-right">{v.masuk > 0 ? formatRp(v.masuk) : '-'}</td>
                                <td className="px-6 py-1 text-right">{v.keluar > 0 ? formatRp(v.keluar) : '-'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// TAB 5: PIUTANG & HUTANG (AR/AP AGING)
// =====================================================================
function ArApTab({ styles, isDark, bookingsList, vendorBills, vendorsList }) {
  const today = todayISODate();

  // Piutang Jamaah — booking aktif dgn totalAmount > totalPaid, umur
  // dihitung dari tanggal booking dibuat (createdAt).
  const arList = bookingsList
    .filter(b => (b.status || 'active') === 'active')
    .map(b => ({ ...b, outstanding: Math.max(0, Number(b.totalAmount || 0) - Number(b.totalPaid || 0)) }))
    .filter(b => b.outstanding > 0)
    .map(b => ({ ...b, days: daysBetween(b.createdAt, today) }))
    .map(b => ({ ...b, bucket: bucketFor(b.days) }));

  // Hutang Vendor — dari vendor_bills status unpaid/partial, umur dari
  // dueDate (kalau ada) fallback billDate.
  const apList = vendorBills
    .filter(b => b.status !== 'paid')
    .map(b => ({ ...b, outstanding: Math.max(0, Number(b.amount || 0) - Number(b.amountPaid || 0)) }))
    .filter(b => b.outstanding > 0)
    .map(b => ({ ...b, days: daysBetween(b.dueDate || b.billDate, today) }))
    .map(b => ({ ...b, bucket: bucketFor(Math.max(0, b.days)) }));

  const arByBucket = {};
  AGING_BUCKETS.forEach(bk => { arByBucket[bk.key] = 0; });
  arList.forEach(b => { arByBucket[b.bucket.key] += b.outstanding; });
  const totalAr = arList.reduce((acc, b) => acc + b.outstanding, 0);

  const apByBucket = {};
  AGING_BUCKETS.forEach(bk => { apByBucket[bk.key] = 0; });
  apList.forEach(b => { apByBucket[b.bucket.key] += b.outstanding; });
  const totalAp = apList.reduce((acc, b) => acc + b.outstanding, 0);

  const vendorDepositPositive = vendorsList.filter(v => Number(v.depositBalance || 0) > 0);
  const totalVendorDeposit = vendorDepositPositive.reduce((acc, v) => acc + Number(v.depositBalance || 0), 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Piutang Jamaah</p>
          <p className="text-lg font-bold text-amber-500">{formatRp(totalAr)}</p>
        </div>
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Total Hutang Vendor</p>
          <p className="text-lg font-bold text-rose-500">{formatRp(totalAp)}</p>
        </div>
        <div className={`${styles.cardBg} border rounded-xl p-4`}>
          <p className={`text-[0.6562rem] ${styles.textSub}`}>Piutang Deposit Vendor (Kredit ke Kita)</p>
          <p className="text-lg font-bold text-emerald-500">{formatRp(totalVendorDeposit)}</p>
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        {/* ---- Piutang Jamaah ---- */}
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <h3 className={`p-3 font-bold text-sm ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Piutang Jamaah (AR)</h3>
          <div className={`grid grid-cols-4 divide-x ${isDark ? 'divide-slate-800' : 'divide-slate-200'} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} text-[0.6562rem]`}>
            {AGING_BUCKETS.map(bk => (
              <div key={bk.key} className="p-2 text-center">
                <p className={styles.textSub}>{bk.label}</p>
                <p className={`font-semibold ${styles.textTitle}`}>{formatRp(arByBucket[bk.key])}</p>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className={styles.tableHeaderBg}>
                <tr>
                  <th className="text-left p-2.5 font-medium">Booking</th>
                  <th className="text-left p-2.5 font-medium">Jamaah</th>
                  <th className="text-right p-2.5 font-medium">Sisa</th>
                  <th className="text-right p-2.5 font-medium">Umur</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {arList.length === 0 && (
                  <tr><td colSpan={4} className={`p-4 text-center ${styles.textSub}`}>Tidak ada piutang jamaah outstanding.</td></tr>
                )}
                {arList.sort((a, b) => b.outstanding - a.outstanding).map(b => (
                  <tr key={b.id}>
                    <td className={`p-2.5 ${styles.textSub}`}>{b.bookingCode}</td>
                    <td className={`p-2.5 ${styles.textTitle}`}>{b.jamaahName}</td>
                    <td className="p-2.5 text-right text-amber-500 font-medium">{formatRp(b.outstanding)}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{b.days}h ({b.bucket.label})</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* ---- Hutang Vendor ---- */}
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <h3 className={`p-3 font-bold text-sm ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Hutang Vendor (AP)</h3>
          <div className={`grid grid-cols-4 divide-x ${isDark ? 'divide-slate-800' : 'divide-slate-200'} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} text-[0.6562rem]`}>
            {AGING_BUCKETS.map(bk => (
              <div key={bk.key} className="p-2 text-center">
                <p className={styles.textSub}>{bk.label}</p>
                <p className={`font-semibold ${styles.textTitle}`}>{formatRp(apByBucket[bk.key])}</p>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className={styles.tableHeaderBg}>
                <tr>
                  <th className="text-left p-2.5 font-medium">Vendor</th>
                  <th className="text-left p-2.5 font-medium">No. Tagihan</th>
                  <th className="text-right p-2.5 font-medium">Sisa</th>
                  <th className="text-right p-2.5 font-medium">Umur</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {apList.length === 0 && (
                  <tr><td colSpan={4} className={`p-4 text-center ${styles.textSub}`}>Tidak ada hutang vendor outstanding.</td></tr>
                )}
                {apList.sort((a, b) => b.outstanding - a.outstanding).map(b => (
                  <tr key={b.id}>
                    <td className={`p-2.5 ${styles.textTitle}`}>{b.vendorName}</td>
                    <td className={`p-2.5 ${styles.textSub}`}>{b.billNumber || '-'}</td>
                    <td className="p-2.5 text-right text-rose-500 font-medium">{formatRp(b.outstanding)}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{Math.max(0, b.days)}h ({b.bucket.label})</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {vendorDepositPositive.length > 0 && (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <h3 className={`p-3 font-bold text-sm ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Piutang Deposit Vendor (Saldo Kredit ke Kita)</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className={styles.tableHeaderBg}>
                <tr>
                  <th className="text-left p-2.5 font-medium">Vendor</th>
                  <th className="text-right p-2.5 font-medium">Saldo Deposit</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {vendorDepositPositive.map(v => (
                  <tr key={v.id}>
                    <td className={`p-2.5 ${styles.textTitle}`}>{v.name}</td>
                    <td className="p-2.5 text-right text-emerald-500 font-medium">{formatRp(v.depositBalance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// TAB 6: LABA RUGI (P&L) — dipindah dari FinanceModule.jsx tab "Laporan"
// =====================================================================
function ProfitLossTab({ styles, isDark, currentUser, transactions, vendorPayments: allVendorPayments, operationalExpenses, packagesList, commissionPayments = [], journalEntries = [], onRefresh, entityLocked = false, companyProfileOverride = null }) {
  // Komisi mitra/agen yang alokasinya ketaut ke paket tertentu (lihat
  // `allocations` di partner_commission_payments, diisi AgentsModule.jsx
  // pas staf pilih pemesanan mana yang dibayar) — di-flatten sekali di sini
  // biar gampang di-sum per packageId pas Akui Pendapatan/Batalkan
  // Pengakuan, sama kayak vendorPayments di bawah.
  const commissionAllocations = commissionPayments.flatMap(cp => cp.allocations || []);
  const getCommissionTotalForPackage = (packageId) => commissionAllocations
    .filter(a => a.packageId === packageId)
    .reduce((acc, a) => acc + (Number(a.commissionAmount) || 0), 0);

  // Pembayaran vendor yang udah dikonversi ke Saldo Deposit Vendor (DP batal
  // tapi nggak hangus, kayak tiket block-seat yang di-roll-over ke
  // keberangkatan berikutnya) SUDAH diakui HPP/selisihnya sendiri secara
  // LANGSUNG pas konversi terjadi (lihat postVendorDepositConversion di
  // journal.js, dipanggil dari handleConvertSubmit FinanceModule.jsx) —
  // makanya dikeluarkan dari SEMUA perhitungan HPP/Biaya Dibayar Dimuka
  // "live" di tab ini (Akui Pendapatan, tabel Margin per Paket, dst), biar
  // nggak kehitung dobel pas paketnya diklik Akui Pendapatan.
  // Pembayaran vendor yang pernah "Dikoreksi Invoice" (kelebihan bayar
  // dipindah jadi Saldo Deposit Vendor, tanpa booking-nya batal — beda
  // kasus sama Konversi DP Batal di atas, lihat postVendorInvoiceCorrection
  // di journal.js) TETAP dihitung di sini, TAPI pakai nominal yang UDAH
  // dikoreksi (`correctedAmount`), bukan nominal asli yang dibayar —
  // supaya porsi yang udah lepas jadi Saldo Deposit Vendor nggak ikut
  // kehitung dobel sebagai HPP/Biaya Dibayar Dimuka paket ini pas nanti
  // "Akui Pendapatan". `amount` aslinya di Firestore TETAP utuh (jejak
  // audit "beneran dibayar segini"), cuma di tab ini aja yang dipakai
  // angka setelah dikoreksi.
  const vendorPayments = allVendorPayments
    .filter(vp => !vp.convertedToDeposit)
    .map(vp => (vp.invoiceCorrected ? { ...vp, amount: Number(vp.correctedAmount ?? vp.amount) || 0 } : vp));
  const [plPeriod, setPlPeriod] = useState('all');
  // Filter KHUSUS tabel "Analisis Margin Laba Operasional per Program Paket"
  // di bawah, independen dari plPeriod di atas — plPeriod nyaring berdasar
  // kapan paketnya "Diakui Pendapatan" (dan SENGAJA nggak nyaring paket yang
  // belum diakui sama sekali, biar nggak ke-hide sebagai action item), jadi
  // paket yang keberangkatannya masih jauh ke depan & belum diakui tetap
  // numpuk terus di tabel itu walau plPeriod diganti-ganti. Filter ini
  // nyaring berdasar TANGGAL KEBERANGKATAN paket, berlaku ke SEMUA paket
  // (udah diakui ataupun belum) — biar staf bisa nyembunyiin dulu paket yang
  // keberangkatannya masih lama.
  const [marginDepartureFilter, setMarginDepartureFilter] = useState('all');
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [companyProfile, setCompanyProfile] = useState(DEFAULT_COMPANY_PROFILE);

  const [showRecognizeModal, setShowRecognizeModal] = useState(false);
  const [pkgToRecognize, setPkgToRecognize] = useState(null);
  const [recognizeDateInput, setRecognizeDateInput] = useState(todayISODate());

  const [showProfitDetailModal, setShowProfitDetailModal] = useState(false);
  const [selectedPackageForDetail, setSelectedPackageForDetail] = useState(null);

  const [showOpexBreakdown, setShowOpexBreakdown] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        if (companyProfileOverride) { setCompanyProfile(companyProfileOverride); return; }
        const profileSnap = await getDoc(doc(db, 'settings', 'company_profile'));
        if (profileSnap.exists() && profileSnap.data().company) {
          setCompanyProfile({ ...DEFAULT_COMPANY_PROFILE, ...profileSnap.data().company });
        }
      } catch (err) {
        console.error('Gagal memuat profil perusahaan:', err);
      }
    })();
  }, [companyProfileOverride]);

  // Tampilan satu PT (30 Des 2026): data paket campur di sini cuma sebagian,
  // jadi Akui / Batal Pengakuan dikunci — lakukan dari tampilan Gabungan.
  const ENTITY_LOCK_MSG = 'Akui / batal pengakuan pendapatan hanya bisa dari tampilan "Gabungan (semua PT)" di atas, supaya nominal paket yang berisi booking dua PT tidak terpotong.';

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
  const isIncomeRecognized = (tx) => {
    const pkg = findPackageForIncome(tx);
    return pkg ? !!pkg.revenueRecognized : true;
  };
  const isVendorRecognized = (vp) => {
    const pkg = findPackageForVendor(vp);
    return pkg ? !!pkg.revenueRecognized : true;
  };
  const recognizedPeriodForIncome = (tx) => {
    const pkg = findPackageForIncome(tx);
    return pkg?.recognizedAt ? getPeriodKey(pkg.recognizedAt) : getPeriodKey(tx.createdAt);
  };
  const recognizedPeriodForVendor = (vp) => {
    const pkg = findPackageForVendor(vp);
    return pkg?.recognizedAt ? getPeriodKey(pkg.recognizedAt) : getPeriodKey(vp.createdAt);
  };

  const recognizedTransactions = transactions.filter(isIncomeRecognized);
  const recognizedVendorPayments = vendorPayments.filter(isVendorRecognized);
  const unrecognizedTransactions = transactions.filter(tx => !isIncomeRecognized(tx));
  const unrecognizedVendorPayments = vendorPayments.filter(vp => !isVendorRecognized(vp));

  const totalDeferredRevenue = unrecognizedTransactions.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  const totalPrepaidExpense = unrecognizedVendorPayments.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);

  const availablePeriods = Array.from(new Set([
    ...recognizedTransactions.map(recognizedPeriodForIncome),
    ...recognizedVendorPayments.map(recognizedPeriodForVendor),
    ...operationalExpenses.map(op => getPeriodKey(op.expenseDate || op.createdAt))
  ].filter(Boolean))).sort().reverse();

  const incomeInPeriod = plPeriod === 'all'
    ? recognizedTransactions
    : recognizedTransactions.filter(tx => recognizedPeriodForIncome(tx) === plPeriod);
  const vendorInPeriod = plPeriod === 'all'
    ? recognizedVendorPayments
    : recognizedVendorPayments.filter(vp => recognizedPeriodForVendor(vp) === plPeriod);
  const operationalInPeriod = plPeriod === 'all'
    ? operationalExpenses
    : operationalExpenses.filter(op => getPeriodKey(op.expenseDate || op.createdAt) === plPeriod);

  const plOmsetGross = incomeInPeriod.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  const plPpnBreakdown = incomeInPeriod.reduce((acc, curr) => {
    // Umroh Reguler / Haji: tanpa PPN (lib/ppn)
    const { dpp, ppn } = calculatePPN(curr.amount, isPpnExemptType(findPackageForIncome(curr)));
    acc.dpp += dpp;
    acc.ppn += ppn;
    return acc;
  }, { dpp: 0, ppn: 0 });
  // Titipan BPIH paket haji (setoran ke Kemenag) — bukan omset & bukan HPP
  // WHI; dikeluarkan dari dua-duanya (sama seperti jurnal Akui Pendapatan).
  // Dibatasi per paket ke setoran jamaah paket itu (bpihOffsetFor).
  const plBpihTitipan = (() => {
    const byPkg = {};
    vendorInPeriod.filter(isBpihVendorPayment).forEach(vp => {
      const k = findPackageForVendor(vp)?.id || vp.packageId || vp.packageName;
      byPkg[k] = (byPkg[k] || 0) + (Number(vp.amount) || 0);
    });
    return Object.entries(byPkg).reduce((acc, [k, bpih]) => {
      const inc = incomeInPeriod.filter(tx => (findPackageForIncome(tx)?.id || tx.packageId || tx.packageName) === k)
        .reduce((a, tx) => a + (Number(tx.amount) || 0), 0);
      return acc + bpihOffsetFor({ incomeTotal: inc, vendorTotal: bpih, bpihTotal: bpih });
    }, 0);
  })();
  const plOmset = plOmsetGross - plBpihTitipan;
  // Paket haji bebas PPN, jadi omset & DPP sama-sama berkurang sebesar BPIH.
  const plTotalDpp = plPpnBreakdown.dpp - plBpihTitipan;
  const plTotalPpn = plPpnBreakdown.ppn;
  const plHpp = vendorInPeriod.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0) - plBpihTitipan;
  // Laba Kotor/Bersih WAJIB dihitung dari plTotalDpp (Omset BERSIH tanpa
  // PPN), BUKAN plOmset (yang masih termasuk PPN 1,1% titipan negara) —
  // PPN itu utang ke kantor pajak, bukan pendapatan perusahaan. Pola ini
  // NYAMBUNG sama jurnal ganda (postRevenueRecognition di journal.js
  // misahin DPP ke akun 4101 Pendapatan, PPN-nya ke 2401 PPN Keluaran
  // yang liabilitas) — kalau Laba Kotor/Bersih di sini masih pakai
  // Omset ber-PPN, angkanya bakal SELALU lebih besar drpd Laba Berjalan
  // di Neraca (beda sebesar total PPN periode itu), bikin 2 laporan yang
  // harusnya nyambung malah beda sendiri-sendiri.
  const plLabaKotor = plTotalDpp - plHpp;
  const plOpex = operationalInPeriod.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  const plLabaBersih = plLabaKotor - plOpex;

  // Breakdown Beban Operasional per kategori (Gaji, Sewa, Marketing, dst),
  // ngikutin periode yang lagi difilter — biar keliatan abis di mana aja,
  // bukan cuma 1 angka gede doang. Diurutin dari yang paling gede.
  const plOpexByCategory = Object.values(
    operationalInPeriod.reduce((acc, curr) => {
      const key = curr.category || 'Tanpa Kategori';
      if (!acc[key]) acc[key] = { category: key, total: 0, count: 0 };
      acc[key].total += Number(curr.amount) || 0;
      acc[key].count += 1;
      return acc;
    }, {})
  ).sort((a, b) => b.total - a.total);

  const selectedPkgIncomes = selectedPackageForDetail
    ? transactions.filter(tx => tx.packageId === selectedPackageForDetail.id || (!tx.packageId && tx.packageName === selectedPackageForDetail.name))
    : [];
  const selectedPkgVendorCosts = selectedPackageForDetail
    ? vendorPayments.filter(vp => vp.packageId === selectedPackageForDetail.id || (!vp.packageId && vp.packageName === selectedPackageForDetail.name))
    : [];
  const totalSelectedPkgIncome = selectedPkgIncomes.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  const totalSelectedPkgVendorCost = selectedPkgVendorCosts.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  // Komisi mitra/agen yang udah dibayar & dialokasikan ke paket ini —
  // ikut ditampilkan terpisah dari Biaya Vendor biar jelas asalnya, tapi
  // sama-sama mengurangi margin (konsisten sama vendorTotal di Akui
  // Pendapatan, lihat getCommissionTotalForPackage di atas).
  const totalSelectedPkgCommissionCost = selectedPackageForDetail ? getCommissionTotalForPackage(selectedPackageForDetail.id) : 0;
  const selectedPkgProfit = totalSelectedPkgIncome - totalSelectedPkgVendorCost - totalSelectedPkgCommissionCost;
  // Item komisi per pemesanan yang kealokasi ke paket ini — direkonstruksi
  // dari commissionPayments.allocations (bukan koleksi tersendiri), biar
  // tabel "Rincian Pengeluaran HPP Vendor & Komisi" nggak keliatan kosong
  // waktu HPP paket itu murni dari komisi mitra (nggak ada biaya vendor
  // sama sekali, kayak kasus PKG-000832).
  const selectedPkgCommissionItems = selectedPackageForDetail
    ? commissionPayments.flatMap(cp => (cp.allocations || [])
        .filter(a => a.packageId === selectedPackageForDetail.id)
        .map(a => ({
          id: `${cp.id}-${a.partnerBookingId}`,
          createdAt: cp.createdAt,
          partnerName: cp.partnerName,
          groupBookingCode: a.groupBookingCode,
          commissionAmount: a.commissionAmount
        })))
    : [];

  const recognizedPackagesInPeriod = packagesList.filter(pkg => {
    if (!pkg.revenueRecognized) return false;
    if (plPeriod === 'all') return true;
    return getPeriodKey(pkg.recognizedAt) === plPeriod;
  }).map(pkg => {
    const pkgIncome = transactions
      .filter(tx => tx.packageId === pkg.id || (!tx.packageId && tx.packageName === pkg.name))
      .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
    const pkgVendorCost = vendorPayments
      .filter(vp => vp.packageId === pkg.id || (!vp.packageId && vp.packageName === pkg.name))
      .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0)
      + getCommissionTotalForPackage(pkg.id);
    return { pkg, pkgIncome, pkgVendorCost, profit: pkgIncome - pkgVendorCost };
  });

  // Tabel "Analisis Margin per Program Paket" ikut kefilter plPeriod yang sama kayak
  // ringkasan Laba Rugi di atasnya, biar nggak numpuk semua paket dari awal berdiri.
  // Paket yang BELUM diakui pendapatannya tetap selalu keliatan di semua periode —
  // itu masih jadi action item ("Akui Pendapatan") yang belum kelar, jadi jangan
  // sampai ke-hide cuma gara-gara beda periode.
  const marginTablePackages = packagesList.filter(pkg => {
    if (!pkg.revenueRecognized) return true;
    if (plPeriod === 'all') return true;
    return getPeriodKey(pkg.recognizedAt) === plPeriod;
  }).filter(pkg => {
    // Filter tambahan khusus tabel ini (lihat marginDepartureFilter di atas)
    // — berdasar bulan KEBERANGKATAN, berlaku ke paket yang udah maupun
    // belum diakui pendapatannya, biar paket yang keberangkatannya masih
    // jauh ke depan bisa disembunyikan dulu.
    if (marginDepartureFilter === 'all') return true;
    return getPeriodKey(pkg.departureDate) === marginDepartureFilter;
  });

  // Daftar bulan keberangkatan yang tersedia buat dropdown filter di atas —
  // diambil dari SELURUH paket (bukan cuma yang lolos filter plPeriod),
  // diurutin KRONOLOGIS MAJU (beda dari availablePeriods punya plPeriod yang
  // diurutin terbaru-dulu) soalnya ini soal jadwal keberangkatan ke depan,
  // bukan riwayat transaksi ke belakang.
  const availableDeparturePeriods = Array.from(new Set(
    packagesList.map(pkg => getPeriodKey(pkg.departureDate)).filter(Boolean)
  )).sort();

  const openRecognizeModal = (pkg) => {
    const parsedDeparture = pkg.departureDate ? new Date(pkg.departureDate) : null;
    // 7 Des 2026: kalau paket ini PERNAH diakui (lalu dibatalkan pengakuannya,
    // misal buat nyatet pelunasan vendor yang mundur), default tanggalnya =
    // tanggal pengakuan sebelumnya. Jadi pelunasan vendor bulan Oktober untuk
    // paket yang diakui September tetap masuk HPP September.
    const prevRecognition = latestRecognitionEntry(journalEntries, pkg.id);
    const prevRecognitionDate = prevRecognition?.date ? new Date(prevRecognition.date) : null;
    const defaultDate = prevRecognitionDate && !isNaN(prevRecognitionDate.getTime())
      ? prevRecognitionDate.toISOString().slice(0, 10)
      : parsedDeparture && !isNaN(parsedDeparture.getTime())
      ? parsedDeparture.toISOString().slice(0, 10)
      : todayISODate();
    if (entityLocked) { alert(ENTITY_LOCK_MSG); return; }
    setPkgToRecognize(pkg);
    setRecognizeDateInput(defaultDate);
    setShowRecognizeModal(true);
  };

  const handleConfirmRecognizeRevenue = async (e) => {
    e.preventDefault();
    if (!pkgToRecognize) return;
    if (entityLocked) { alert(ENTITY_LOCK_MSG); return; }
    try {
      const isoDate = new Date(recognizeDateInput).toISOString();
      // Koreksi refund/reschedule yang jurnal batalnya UDAH langsung ngurangin
      // akun Pendapatan (batal waktu paket masih berstatus diakui) nggak
      // dikurangkan lagi di sini, biar nggak kepotong dua kali.
      const refundAlreadyInRevenue = refundBookingIdsHittingRevenue(journalEntries);
      const incomeTotal = transactions
        .filter(tx => (tx.packageId ? tx.packageId === pkgToRecognize.id : tx.packageName === pkgToRecognize.name))
        .filter(tx => !(tx.isRevenueAdjustment && refundAlreadyInRevenue.has(tx.bookingId)))
        .reduce((acc, tx) => acc + (Number(tx.amount) || 0), 0);
      // HPP paket ini = biaya vendor + komisi mitra/agen yang udah dibayar &
      // dialokasikan ke paket ini (lihat getCommissionTotalForPackage di
      // atas) — biar Margin Realisasi di Analisa Margin ikut merefleksikan
      // biaya komisi reseller yang beneran keluar, bukan cuma biaya vendor.
      const pkgVendorRows = vendorPayments
        .filter(vp => (vp.packageId ? vp.packageId === pkgToRecognize.id : vp.packageName === pkgToRecognize.name));
      const vendorTotal = pkgVendorRows.reduce((acc, vp) => acc + (Number(vp.amount) || 0), 0)
        + getCommissionTotalForPackage(pkgToRecognize.id);
      // Paket haji: setoran BPIH = titipan, dikeluarkan dari omset & HPP.
      const bpihTotal = sumBpih(pkgVendorRows);

      await updateDoc(doc(db, 'packages', pkgToRecognize.id), { revenueRecognized: true, recognizedAt: isoDate });
      await postRevenueRecognition({
        packageId: pkgToRecognize.id, packageName: pkgToRecognize.name, incomeTotal, vendorTotal,
        date: isoDate, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
        ppnExempt: isPpnExemptType(pkgToRecognize), bpihTotal
      }).catch(err => console.error('Gagal posting jurnal akui pendapatan:', err));
      await onRefresh();
      setSelectedPackageForDetail(prev => prev && prev.id === pkgToRecognize.id ? { ...prev, revenueRecognized: true, recognizedAt: isoDate } : prev);
      setShowRecognizeModal(false);
      setPkgToRecognize(null);
    } catch (err) {
      alert('Gagal mengakui pendapatan: ' + err.message);
    }
  };

  const handleUnrecognizeRevenue = async (pkg) => {
    if (entityLocked) { alert(ENTITY_LOCK_MSG); return; }
    if (!confirm(`Batalkan pengakuan pendapatan untuk paket "${pkg.name}"? Omset & HPP paket ini akan kembali berstatus Diterima/Dibayar Dimuka dan keluar dari Laporan P&L.`)) return;
    try {
      const incomeTotal = transactions
        .filter(tx => (tx.packageId ? tx.packageId === pkg.id : tx.packageName === pkg.name))
        .reduce((acc, tx) => acc + (Number(tx.amount) || 0), 0);
      const pkgVendorRows = vendorPayments
        .filter(vp => (vp.packageId ? vp.packageId === pkg.id : vp.packageName === pkg.name));
      const vendorTotal = pkgVendorRows.reduce((acc, vp) => acc + (Number(vp.amount) || 0), 0)
        + getCommissionTotalForPackage(pkg.id);
      const bpihTotal = sumBpih(pkgVendorRows);

      await updateDoc(doc(db, 'packages', pkg.id), { revenueRecognized: false, recognizedAt: null });
      // Perbaikan audit 7 Des 2026 (#1): balik PERSIS jurnal "Akui Pendapatan"
      // terakhir paket ini (debit<->kredit), bukan hitung ulang dari data
      // sekarang — nominal hitungan ulang bisa beda dari yang dulu diposting
      // (misal jurnal lama masih ikut ngitung setoran booking batal/
      // reschedule), dan selisihnya bakal nyangkut selamanya di Neraca.
      // Ini juga jalan buat MEMBETULKAN paket lama: Batalkan Pengakuan lalu
      // Akui Pendapatan lagi -> jurnal lama dibalik utuh, jurnal baru pakai
      // angka yang sudah dikoreksi.
      const lastRecognition = latestRecognitionEntry(journalEntries, pkg.id);
      if (lastRecognition && (lastRecognition.lines || []).length > 0) {
        await postJournalEntry({
          // Dated SAMA dengan jurnal pengakuan yang dibalik (bukan hari ini),
          // biar di bulan pengakuan itu jurnal lama & pembaliknya saling hapus,
          // lalu jurnal pengakuan baru (dengan HPP vendor lengkap) yang tersisa.
          // Kalau pembaliknya dated hari ini, bulan pengakuan kebaca dobel &
          // bulan sekarang kebaca minus.
          date: lastRecognition.date || pkg.recognizedAt || new Date().toISOString(),
          description: `Batalkan Pengakuan Pendapatan - ${pkg.name || pkg.id}`,
          source: 'revenue_unrecognition', sourceDocId: pkg.id, reference: pkg.name || '',
          lines: lastRecognition.lines.map(l => ({ ...l, debit: Number(l.credit) || 0, credit: Number(l.debit) || 0 })),
          isReversal: true,
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => console.error('Gagal posting jurnal batal pengakuan pendapatan:', err));
      } else {
        await postRevenueUnrecognition({
          packageId: pkg.id, packageName: pkg.name, incomeTotal, vendorTotal,
          date: pkg.recognizedAt || new Date().toISOString(), createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
          ppnExempt: isPpnExemptType(pkg), bpihTotal
        }).catch(err => console.error('Gagal posting jurnal batal pengakuan pendapatan:', err));
      }
      await onRefresh();
      setSelectedPackageForDetail(prev => prev && prev.id === pkg.id ? { ...prev, revenueRecognized: false, recognizedAt: null } : prev);
    } catch (err) {
      alert('Gagal membatalkan pengakuan pendapatan: ' + err.message);
    }
  };

  const handleDownloadProfitLossPDF = async () => {
    setGeneratingPdf(true);
    try {
      const docPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      const pageWidth = docPdf.internal.pageSize.getWidth();
      const marginX = 14;
      let cursorY = 16;

      try {
        const logoDataUrl = await loadImageAsDataURL('/logo.png');
        docPdf.addImage(logoDataUrl, 'PNG', marginX, cursorY - 4, 26, 16);
      } catch (err) {
        console.warn('Logo tidak berhasil dimuat untuk PDF:', err);
      }

      const textStartX = marginX + 30;
      docPdf.setFont('helvetica', 'bold');
      docPdf.setFontSize(13);
      docPdf.text(companyProfile.name || DEFAULT_COMPANY_PROFILE.name, textStartX, cursorY);

      docPdf.setFont('helvetica', 'normal');
      docPdf.setFontSize(8.5);
      let subY = cursorY + 5;
      if (companyProfile.ppiuNumber) {
        docPdf.text(companyProfile.ppiuNumber, textStartX, subY);
        subY += 4;
      }
      if (companyProfile.address) {
        docPdf.text(companyProfile.address, textStartX, subY, { maxWidth: pageWidth - textStartX - marginX });
        subY += 4;
      }
      const contactLine = [companyProfile.phone, companyProfile.email].filter(Boolean).join('  •  ');
      if (contactLine) {
        docPdf.text(contactLine, textStartX, subY);
        subY += 4;
      }

      cursorY = Math.max(cursorY + 18, subY) + 2;
      docPdf.setDrawColor(180);
      docPdf.line(marginX, cursorY, pageWidth - marginX, cursorY);
      cursorY += 8;

      docPdf.setFont('helvetica', 'bold');
      docPdf.setFontSize(12);
      docPdf.text('LAPORAN LABA RUGI (PROFIT & LOSS)', pageWidth / 2, cursorY, { align: 'center' });
      cursorY += 6;
      docPdf.setFont('helvetica', 'normal');
      docPdf.setFontSize(9);
      docPdf.text(`Periode: ${formatPeriodLabel(plPeriod)}`, pageWidth / 2, cursorY, { align: 'center' });
      cursorY += 4.5;
      docPdf.setFontSize(8);
      docPdf.setTextColor(120);
      docPdf.text(`Dicetak: ${formatDateDDMMYYYY(new Date().toISOString())}`, pageWidth / 2, cursorY, { align: 'center' });
      docPdf.setTextColor(0);
      cursorY += 8;

      autoTable(docPdf, {
        startY: cursorY,
        margin: { left: marginX, right: marginX },
        head: [['Komponen', 'Nominal (Rp)']],
        body: [
          ['Omset Kotor (Pendapatan Diakui, termasuk PPN)', plOmset.toLocaleString('id-ID')],
          ...(plBpihTitipan > 0 ? [['  (Titipan BPIH haji diteruskan ke Kemenag — di luar omset & HPP)', plBpihTitipan.toLocaleString('id-ID')]] : []),
          ['PPN Keluaran (titipan negara, BUKAN pendapatan)', `(${plTotalPpn.toLocaleString('id-ID')})`],
          ['Omset Bersih (DPP)', plTotalDpp.toLocaleString('id-ID')],
          ['HPP / Biaya Vendor', `(${plHpp.toLocaleString('id-ID')})`],
          ['Laba Kotor', plLabaKotor.toLocaleString('id-ID')],
          ['Biaya Operasional Kantor', `(${plOpex.toLocaleString('id-ID')})`],
          ['Laba Bersih', plLabaBersih.toLocaleString('id-ID')],
        ],
        styles: { fontSize: 9, cellPadding: 2.5 },
        headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 1: { halign: 'right' } },
        didParseCell: (data) => {
          if (data.row.index === 6 && data.section === 'body') {
            data.cell.styles.fontStyle = 'bold';
          }
        }
      });

      cursorY = docPdf.lastAutoTable.finalY + 8;

      if (plOpexByCategory.length > 0) {
        docPdf.setFont('helvetica', 'bold');
        docPdf.setFontSize(10);
        docPdf.text('Rincian Biaya Operasional per Kategori', marginX, cursorY);
        cursorY += 3;
        autoTable(docPdf, {
          startY: cursorY,
          margin: { left: marginX, right: marginX },
          head: [['Kategori', 'Jumlah Transaksi', 'Nominal (Rp)', '% dari Total']],
          body: plOpexByCategory.map(c => [
            c.category, `${c.count}x`, c.total.toLocaleString('id-ID'),
            plOpex > 0 ? `${((c.total / plOpex) * 100).toFixed(1)}%` : '-'
          ]),
          styles: { fontSize: 8.5, cellPadding: 2 },
          headStyles: { fillColor: [15, 23, 42] },
          columnStyles: { 1: { halign: 'center' }, 2: { halign: 'right' }, 3: { halign: 'right' } }
        });
        cursorY = docPdf.lastAutoTable.finalY + 8;
      }

      docPdf.setFont('helvetica', 'bold');
      docPdf.setFontSize(10);
      docPdf.text('Rincian Margin per Paket (Pendapatan Sudah Diakui)', marginX, cursorY);
      cursorY += 4;

      if (recognizedPackagesInPeriod.length === 0) {
        docPdf.setFont('helvetica', 'italic');
        docPdf.setFontSize(9);
        docPdf.text('Belum ada paket dengan pendapatan diakui pada periode ini.', marginX, cursorY + 4);
        cursorY += 10;
      } else {
        autoTable(docPdf, {
          startY: cursorY + 2,
          margin: { left: marginX, right: marginX },
          head: [['Nama Paket', 'Omset', 'HPP Vendor', 'Laba/Margin']],
          body: recognizedPackagesInPeriod.map(({ pkg, pkgIncome, pkgVendorCost, profit }) => [
            `${pkg.name}${pkg.code ? ` (${pkg.code})` : ''}`,
            pkgIncome.toLocaleString('id-ID'),
            pkgVendorCost.toLocaleString('id-ID'),
            profit.toLocaleString('id-ID')
          ]),
          styles: { fontSize: 8.5, cellPadding: 2.5 },
          headStyles: { fillColor: [15, 23, 42] },
          columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } }
        });
        cursorY = docPdf.lastAutoTable.finalY + 10;
      }

      if (cursorY > 250) {
        docPdf.addPage();
        cursorY = 20;
      }
      const signColWidth = (pageWidth - marginX * 2) / 2;
      docPdf.setFont('helvetica', 'normal');
      docPdf.setFontSize(9);
      docPdf.text('Dibuat oleh,', marginX, cursorY);
      docPdf.text('Mengetahui,', marginX + signColWidth, cursorY);
      cursorY += 22;
      docPdf.text('( ______________________ )', marginX, cursorY);
      docPdf.text('( ______________________ )', marginX + signColWidth, cursorY);
      cursorY += 4.5;
      docPdf.setFontSize(8);
      docPdf.setTextColor(120);
      docPdf.text('Finance / Admin', marginX, cursorY);
      docPdf.text('Direktur', marginX + signColWidth, cursorY);
      docPdf.setTextColor(0);

      const fileSuffix = plPeriod === 'all' ? 'semua-periode' : plPeriod;
      docPdf.save(`Laporan-Laba-Rugi-WHISys-${fileSuffix}.pdf`);
    } catch (err) {
      console.error('Gagal membuat PDF laporan:', err);
      alert('Gagal membuat PDF laporan: ' + err.message);
    }
    setGeneratingPdf(false);
  };

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} border rounded-xl overflow-hidden p-4`}>
        <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-3 mb-4">
          <div>
            <h4 className={`text-sm font-bold ${styles.textTitle} flex items-center gap-2`}>
              <TrendingUp className="w-4 h-4 text-amber-500" /> Laporan Laba Rugi (P&L) Perusahaan
            </h4>
            <p className={`text-xs ${styles.textSub} mt-1`}>
              Omset seluruh jamaah dikurangi HPP vendor dan biaya operasional kantor — {formatPeriodLabel(plPeriod)}.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              className={`${styles.inputBg} rounded-lg p-2 text-xs border`}
              value={plPeriod}
              onChange={e => setPlPeriod(e.target.value)}
            >
              <option value="all">Semua Periode</option>
              {availablePeriods.map(p => (
                <option key={p} value={p}>{formatPeriodLabel(p)}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleDownloadProfitLossPDF}
              disabled={generatingPdf}
              className="flex items-center gap-1.5 bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 text-white px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" /> {generatingPdf ? 'Membuat PDF...' : 'Download Laporan (PDF)'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Omset Kotor (termasuk PPN)</span>
            <p className="text-sm font-bold text-emerald-500 mt-1">Rp {plOmset.toLocaleString('id-ID')}</p>
            {plBpihTitipan > 0 && (
              <p className={`text-[0.6875rem] ${styles.textSub} mt-0.5`} title="Setoran BPIH paket haji ke Kemenag adalah dana titipan jamaah — dikeluarkan dari Omset dan HPP">
                di luar titipan BPIH Rp {plBpihTitipan.toLocaleString('id-ID')}
              </p>
            )}
          </div>
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>HPP Vendor</span>
            <p className="text-sm font-bold text-rose-500 mt-1">Rp {plHpp.toLocaleString('id-ID')}</p>
          </div>
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Laba Kotor</span>
            <p className={`text-sm font-bold mt-1 ${plLabaKotor >= 0 ? 'text-blue-500' : 'text-amber-500'}`}>Rp {plLabaKotor.toLocaleString('id-ID')}</p>
          </div>
          <button
            type="button"
            onClick={() => setShowOpexBreakdown(v => !v)}
            className={`${styles.innerBg} p-3 rounded-lg border text-center hover:opacity-80 transition-opacity`}
          >
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase flex items-center justify-center gap-1`}>
              Biaya Operasional {showOpexBreakdown ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            </span>
            <p className="text-sm font-bold text-amber-500 mt-1">Rp {plOpex.toLocaleString('id-ID')}</p>
          </button>
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Laba Bersih</span>
            <p className={`text-sm font-bold mt-1 ${plLabaBersih >= 0 ? 'text-blue-500' : 'text-amber-500'}`}>Rp {plLabaBersih.toLocaleString('id-ID')}</p>
          </div>
        </div>

        {showOpexBreakdown && (
          <div className={`mb-6 -mt-3 rounded-lg border overflow-hidden ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <div className={`px-3 py-2 text-[0.6562rem] font-semibold ${styles.tableHeaderBg}`}>
              Rincian Biaya Operasional per Kategori — {formatPeriodLabel(plPeriod)}
            </div>
            {plOpexByCategory.length === 0 ? (
              <p className={`p-3 text-[0.6875rem] ${styles.textSub}`}>Nggak ada biaya operasional di periode ini.</p>
            ) : (
              <table className="w-full text-xs">
                <tbody className={`divide-y ${styles.tableRowBorder}`}>
                  {plOpexByCategory.map(c => (
                    <tr key={c.category}>
                      <td className={`p-2.5 ${styles.textSub}`}>{c.category} <span className="text-[0.6875rem] opacity-70">({c.count}x)</span></td>
                      <td className={`p-2.5 text-right ${styles.textTitle}`}>Rp {c.total.toLocaleString('id-ID')}</td>
                      <td className={`p-2.5 text-right w-16 ${styles.textSub}`}>{plOpex > 0 ? `${((c.total / plOpex) * 100).toFixed(1)}%` : '-'}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className={styles.tableHeaderBg}>
                    <td className="p-2.5 font-bold">Total Biaya Operasional</td>
                    <td className="p-2.5 text-right font-bold">Rp {plOpex.toLocaleString('id-ID')}</td>
                    <td className="p-2.5 text-right font-bold">100%</td>
                  </tr>
                </tfoot>
              </table>
            )}
          </div>
        )}

        <div className={`grid grid-cols-1 md:grid-cols-2 gap-3 p-3 rounded-lg border ${isDark ? 'border-slate-800 bg-slate-950/60' : 'border-slate-200 bg-slate-50'}`}>
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-slate-400 shrink-0" />
            <p className={`text-[0.6875rem] ${styles.textSub}`}>
              <span className={`font-bold ${styles.textTitle}`}>Pendapatan Diterima Dimuka: Rp {totalDeferredRevenue.toLocaleString('id-ID')}</span><br/>
              Setoran jamaah yang paketnya belum diklik "Akui Pendapatan" — belum masuk P&L.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-slate-400 shrink-0" />
            <p className={`text-[0.6875rem] ${styles.textSub}`}>
              <span className={`font-bold ${styles.textTitle}`}>Biaya Dibayar Dimuka: Rp {totalPrepaidExpense.toLocaleString('id-ID')}</span><br/>
              Pembayaran vendor yang paketnya belum diklik "Akui Pendapatan" — belum masuk P&L.
            </p>
          </div>
        </div>

        <div className={`mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg border ${isDark ? 'border-slate-800 bg-slate-950/60' : 'border-slate-200 bg-slate-50'}`}>
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>DPP Total (Periode Ini)</span>
            <p className="text-sm font-bold text-blue-500 mt-1">Rp {plTotalDpp.toLocaleString('id-ID')}</p>
          </div>
          <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
            <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>PPN Terutang (1,1%)</span>
            <p className="text-sm font-bold text-amber-500 mt-1">Rp {plTotalPpn.toLocaleString('id-ID')}</p>
          </div>
          <div className="sm:col-span-2 flex items-start gap-2">
            <Clock className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
            <p className={`text-[0.6875rem] ${styles.textSub}`}>
              <span className={`font-bold ${styles.textTitle}`}>Rekap PPN (Setoran Pajak) — {formatPeriodLabel(plPeriod)}.</span><br/>
              Estimasi PPN yang sudah termasuk di setiap harga jual jamaah pada periode ini — perlu disetorkan sesuai skema PPN Besaran Tertentu Biro Perjalanan Wisata (PMK 71/2022).
            </p>
          </div>
        </div>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden p-4`}>
        <div className="flex flex-col sm:flex-row justify-between sm:items-start gap-3 mb-2">
          <h4 className={`text-sm font-bold ${styles.textTitle} flex items-center gap-2`}>
            <BarChart3 className="w-4 h-4 text-amber-500" /> Analisis Margin Laba Operasional per Program Paket
          </h4>
          <div>
            <label className={`block text-[0.6875rem] font-medium mb-1 ${styles.textSub}`}>Filter Tanggal Keberangkatan</label>
            <select
              className={`${styles.inputBg} rounded-lg p-2 text-xs border`}
              value={marginDepartureFilter}
              onChange={e => setMarginDepartureFilter(e.target.value)}
            >
              <option value="all">Semua Keberangkatan</option>
              {availableDeparturePeriods.map(p => (
                <option key={p} value={p}>{formatPeriodLabel(p)}</option>
              ))}
            </select>
          </div>
        </div>
        <p className={`text-xs ${styles.textSub} mb-4`}>
          Membandingkan total setoran jamaah yang masuk (Omset Real) terhadap realisasi pembayaran biaya vendor (HPP). Klik <strong>Akui Pendapatan</strong> pada paket yang jasanya sudah terealisasi (mis. jamaah sudah berangkat) biar omset & HPP-nya masuk ke Laporan P&L. Sebelum diklik, nilainya tercatat sebagai Pendapatan/Biaya Dibayar Dimuka.
          Mengikuti filter periode <strong>{formatPeriodLabel(plPeriod)}</strong> di atas (paket yang belum diakui pendapatannya tetap ditampilkan di semua periode selama masih jadi action item), DITAMBAH filter Tanggal Keberangkatan <strong>{marginDepartureFilter === 'all' ? 'Semua Keberangkatan' : formatPeriodLabel(marginDepartureFilter)}</strong> di samping judul — filter keberangkatan ini berlaku ke SEMUA paket termasuk yang belum diakui, biar paket yang jadwalnya masih jauh ke depan bisa disembunyikan dulu.
        </p>

        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="p-4">Nama Program Paket</th>
                <th className="p-4 text-right">Pemasukan (Omset)</th>
                <th className="p-4 text-right">HPP / Biaya Vendor</th>
                <th className="p-4 text-right">Laba / Margin Bersih</th>
                <th className="p-4 text-center">Status Margin</th>
                <th className="p-4 text-center">Status Pengakuan</th>
                <th className="p-4 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {marginTablePackages.length === 0 ? (
                <tr>
                  <td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>Belum ada paket perjalanan pada periode ini.</td>
                </tr>
              ) : (
                marginTablePackages.map((pkg) => {
                  const pkgIncome = transactions
                    .filter(tx => tx.packageId === pkg.id || (!tx.packageId && tx.packageName === pkg.name))
                    .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
                  const pkgVendorCost = vendorPayments
                    .filter(vp => vp.packageId === pkg.id || (!vp.packageId && vp.packageName === pkg.name))
                    .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0)
                    + getCommissionTotalForPackage(pkg.id);
                  const profit = pkgIncome - pkgVendorCost;
                  const isProfit = profit >= 0;

                  return (
                    <tr key={pkg.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                      <td className={`p-4 font-semibold ${styles.textTitle}`}>
                        {pkg.name}
                        <span className={`block text-[0.6875rem] ${styles.textSub} font-mono`}>{pkg.code} • Keberangkatan: {formatDateDDMMYYYY(pkg.departureDate)}</span>
                      </td>
                      <td className="p-4 text-right font-bold text-emerald-500">
                        Rp {pkgIncome.toLocaleString('id-ID')}
                      </td>
                      <td className="p-4 text-right font-bold text-rose-500">
                        Rp {pkgVendorCost.toLocaleString('id-ID')}
                      </td>
                      <td className={`p-4 text-right font-extrabold ${isProfit ? 'text-blue-500' : 'text-amber-500'}`}>
                        Rp {profit.toLocaleString('id-ID')}
                      </td>
                      <td className="p-4 text-center">
                        {isProfit ? (
                          <span className="inline-block px-2.5 py-1 bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 rounded-full font-bold text-[0.6875rem]">
                            PROFIT
                          </span>
                        ) : (
                          <span className="inline-block px-2.5 py-1 bg-rose-500/10 text-rose-500 border border-rose-500/20 rounded-full font-bold text-[0.6875rem]">
                            DEFISIT
                          </span>
                        )}
                      </td>
                      <td className="p-4 text-center">
                        {pkg.revenueRecognized ? (
                          <div className="flex flex-col items-center gap-1">
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 rounded-full font-bold text-[0.6875rem]">
                              <CheckCircle2 className="w-3 h-3" /> DIAKUI
                            </span>
                            <span className="text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(pkg.recognizedAt)}</span>
                            <button
                              type="button"
                              onClick={() => handleUnrecognizeRevenue(pkg)}
                              className="text-[0.6875rem] text-slate-400 hover:text-rose-500 inline-flex items-center gap-1 underline"
                            >
                              <RotateCcw className="w-3 h-3" /> Batalkan
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-col items-center gap-1">
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-500/10 text-slate-400 border border-slate-500/20 rounded-full font-bold text-[0.6875rem]">
                              <Clock className="w-3 h-3" /> DITERIMA DIMUKA
                            </span>
                            <button
                              type="button"
                              onClick={() => openRecognizeModal(pkg)}
                              className="mt-0.5 px-2 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-md text-[0.6875rem] font-medium inline-flex items-center gap-1"
                            >
                              <CheckCircle2 className="w-3 h-3" /> Akui Pendapatan
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="p-4 text-center">
                        <button
                          onClick={() => {
                            setSelectedPackageForDetail(pkg);
                            setShowProfitDetailModal(true);
                          }}
                          className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors inline-flex items-center gap-1`}
                          title="Lihat Rincian Laba Rugi Paket Ini"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="md:hidden space-y-3">
          {marginTablePackages.length === 0 ? (
            <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada paket perjalanan pada periode ini.</p>
          ) : (
            marginTablePackages.map((pkg) => {
              const pkgIncome = transactions
                .filter(tx => tx.packageId === pkg.id || (!tx.packageId && tx.packageName === pkg.name))
                .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
              const pkgVendorCost = vendorPayments
                .filter(vp => vp.packageId === pkg.id || (!vp.packageId && vp.packageName === pkg.name))
                .reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0)
                + getCommissionTotalForPackage(pkg.id);
              const profit = pkgIncome - pkgVendorCost;
              const isProfit = profit >= 0;

              return (
                <div key={pkg.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                  <div>
                    <div className={`font-semibold ${styles.textTitle}`}>{pkg.name}</div>
                    <span className={`block text-[0.6875rem] ${styles.textSub} font-mono`}>{pkg.code} • Keberangkatan: {formatDateDDMMYYYY(pkg.departureDate)}</span>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Pemasukan (Omset)</span>
                    <div className="font-bold text-emerald-500">Rp {pkgIncome.toLocaleString('id-ID')}</div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">HPP / Biaya Vendor</span>
                    <div className="font-bold text-rose-500">Rp {pkgVendorCost.toLocaleString('id-ID')}</div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Laba / Margin Bersih</span>
                    <div className={`font-extrabold ${isProfit ? 'text-blue-500' : 'text-amber-500'}`}>Rp {profit.toLocaleString('id-ID')}</div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Status Margin</span>
                    <div>
                      {isProfit ? (
                        <span className="inline-block px-2.5 py-1 bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 rounded-full font-bold text-[0.6875rem]">
                          PROFIT
                        </span>
                      ) : (
                        <span className="inline-block px-2.5 py-1 bg-rose-500/10 text-rose-500 border border-rose-500/20 rounded-full font-bold text-[0.6875rem]">
                          DEFISIT
                        </span>
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="text-[0.6875rem] opacity-60 uppercase">Status Pengakuan</span>
                    <div>
                      {pkg.revenueRecognized ? (
                        <div className="flex flex-col items-start gap-1">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 rounded-full font-bold text-[0.6875rem]">
                            <CheckCircle2 className="w-3 h-3" /> DIAKUI
                          </span>
                          <span className="text-[0.6875rem] text-slate-400">{formatDateDDMMYYYY(pkg.recognizedAt)}</span>
                          <button
                            type="button"
                            onClick={() => handleUnrecognizeRevenue(pkg)}
                            className="text-[0.6875rem] text-slate-400 hover:text-rose-500 inline-flex items-center gap-1 underline"
                          >
                            <RotateCcw className="w-3 h-3" /> Batalkan
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-col items-start gap-1">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-500/10 text-slate-400 border border-slate-500/20 rounded-full font-bold text-[0.6875rem]">
                            <Clock className="w-3 h-3" /> DITERIMA DIMUKA
                          </span>
                          <button
                            type="button"
                            onClick={() => openRecognizeModal(pkg)}
                            className="mt-0.5 px-2 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-md text-[0.6875rem] font-medium inline-flex items-center gap-1"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Akui Pendapatan
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      onClick={() => {
                        setSelectedPackageForDetail(pkg);
                        setShowProfitDetailModal(true);
                      }}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-amber-500 rounded-lg transition-colors inline-flex items-center gap-1`}
                      title="Lihat Rincian Laba Rugi Paket Ini"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {showProfitDetailModal && selectedPackageForDetail && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-3xl p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button
              onClick={() => setShowProfitDetailModal(false)}
              className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}
            >
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <BarChart3 className="w-5 h-5 text-amber-500" /> Breakdown Laba Rugi Program Paket
            </h3>
            <p className={`text-xs ${styles.textSub} mb-3`}>
              Paket: <strong className={styles.textTitle}>{selectedPackageForDetail.name}</strong> • Kode: <span className="font-mono text-emerald-500">{selectedPackageForDetail.code}</span>
            </p>

            <div className="mb-4">
              {selectedPackageForDetail.revenueRecognized ? (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 rounded-full font-bold text-[0.6875rem]">
                    <CheckCircle2 className="w-3 h-3" /> PENDAPATAN SUDAH DIAKUI ({formatDateDDMMYYYY(selectedPackageForDetail.recognizedAt)})
                  </span>
                  <button
                    type="button"
                    onClick={() => handleUnrecognizeRevenue(selectedPackageForDetail)}
                    className="text-[0.6875rem] text-slate-400 hover:text-rose-500 inline-flex items-center gap-1 underline"
                  >
                    <RotateCcw className="w-3 h-3" /> Batalkan Pengakuan
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-500/10 text-slate-400 border border-slate-500/20 rounded-full font-bold text-[0.6875rem]">
                    <Clock className="w-3 h-3" /> DITERIMA / DIBAYAR DIMUKA — BELUM MASUK P&L
                  </span>
                  <button
                    type="button"
                    onClick={() => openRecognizeModal(selectedPackageForDetail)}
                    className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-md text-[0.6875rem] font-medium inline-flex items-center gap-1"
                  >
                    <CheckCircle2 className="w-3 h-3" /> Akui Pendapatan Sekarang
                  </button>
                </div>
              )}
            </div>

            <div className={`grid gap-3 mb-6 ${totalSelectedPkgCommissionCost > 0 ? 'grid-cols-2 md:grid-cols-4' : 'grid-cols-3'}`}>
              <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
                <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Total Omset (Setoran)</span>
                <p className="text-sm font-bold text-emerald-500 mt-1">Rp {totalSelectedPkgIncome.toLocaleString('id-ID')}</p>
              </div>
              <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
                <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Total Biaya Vendor (HPP)</span>
                <p className="text-sm font-bold text-rose-500 mt-1">Rp {totalSelectedPkgVendorCost.toLocaleString('id-ID')}</p>
              </div>
              {totalSelectedPkgCommissionCost > 0 && (
                <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
                  <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Komisi Mitra (HPP)</span>
                  <p className="text-sm font-bold text-rose-500 mt-1">Rp {totalSelectedPkgCommissionCost.toLocaleString('id-ID')}</p>
                </div>
              )}
              <div className={`${styles.innerBg} p-3 rounded-lg border text-center`}>
                <span className={`text-[0.6875rem] ${styles.textSub} uppercase`}>Margin Laba Bersih</span>
                <p className={`text-sm font-bold mt-1 ${selectedPkgProfit >= 0 ? 'text-blue-500' : 'text-amber-500'}`}>
                  Rp {selectedPkgProfit.toLocaleString('id-ID')}
                </p>
              </div>
            </div>

            <div className="space-y-6 text-xs">
              <div>
                <h5 className="font-bold text-emerald-500 mb-2 flex items-center gap-1.5 uppercase tracking-wider text-[0.6875rem]">
                  <ArrowDownLeft className="w-4 h-4" /> Rincian Pemasukan Setoran Jamaah ({selectedPkgIncomes.length})
                </h5>
                <div className={`hidden md:block overflow-x-auto border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg`}>
                  <table className="w-full text-left">
                    <thead className={`${styles.tableHeaderBg} uppercase`}>
                      <tr>
                        <th className="p-2.5">Tanggal</th>
                        <th className="p-2.5">Jamaah & Booking</th>
                        <th className="p-2.5">Metode & Catatan</th>
                        <th className="p-2.5 text-right">Nominal</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {selectedPkgIncomes.length === 0 ? (
                        <tr><td colSpan="4" className={`p-4 text-center ${styles.textSub}`}>Belum ada setoran jamaah untuk paket ini.</td></tr>
                      ) : (
                        selectedPkgIncomes.map((tx) => (
                          <tr key={tx.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                            <td className={`p-2.5 ${styles.textSub}`}>{formatDateDDMMYYYY(tx.createdAt)}</td>
                            <td className={`p-2.5 font-semibold ${styles.textTitle}`}>
                              {tx.jamaahName}
                              <span className="block text-[0.6875rem] text-emerald-500 font-mono">{tx.bookingCode}</span>
                            </td>
                            <td className="p-2.5">
                              <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-1.5 py-0.5 rounded text-[0.6875rem] mr-1`}>{tx.paymentMethod}{tx.accountName ? ` - ${tx.accountName}` : ''}</span>
                              <span className={styles.textSub}>{tx.notes}</span>
                            </td>
                            <td className="p-2.5 text-right font-bold text-emerald-500">+ Rp {Number(tx.amount).toLocaleString('id-ID')}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className={`md:hidden space-y-2 border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-2`}>
                  {selectedPkgIncomes.length === 0 ? (
                    <p className={`p-4 text-center ${styles.textSub}`}>Belum ada setoran jamaah untuk paket ini.</p>
                  ) : (
                    selectedPkgIncomes.map((tx) => (
                      <div key={tx.id} className={`${styles.innerBg} border rounded-lg p-2.5 space-y-1.5`}>
                        <div>
                          <div className={`font-semibold ${styles.textTitle}`}>{tx.jamaahName}</div>
                          <span className="block text-[0.6875rem] text-emerald-500 font-mono">{tx.bookingCode}</span>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Tanggal</span>
                          <div className={styles.textSub}>{formatDateDDMMYYYY(tx.createdAt)}</div>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Metode & Catatan</span>
                          <div>
                            <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-1.5 py-0.5 rounded text-[0.6875rem] mr-1`}>{tx.paymentMethod}{tx.accountName ? ` - ${tx.accountName}` : ''}</span>
                            <span className={styles.textSub}>{tx.notes}</span>
                          </div>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Nominal</span>
                          <div className="font-bold text-emerald-500">+ Rp {Number(tx.amount).toLocaleString('id-ID')}</div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <h5 className="font-bold text-rose-500 mb-2 flex items-center gap-1.5 uppercase tracking-wider text-[0.6875rem]">
                  <ArrowUpRight className="w-4 h-4" /> Rincian Pengeluaran HPP Vendor & Komisi ({selectedPkgVendorCosts.length + selectedPkgCommissionItems.length})
                </h5>
                <div className={`hidden md:block overflow-x-auto border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg`}>
                  <table className="w-full text-left">
                    <thead className={`${styles.tableHeaderBg} uppercase`}>
                      <tr>
                        <th className="p-2.5">Tanggal</th>
                        <th className="p-2.5">Vendor & Kategori</th>
                        <th className="p-2.5">Catatan Pengeluaran</th>
                        <th className="p-2.5 text-right">Nominal HPP</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {selectedPkgVendorCosts.length === 0 && selectedPkgCommissionItems.length === 0 ? (
                        <tr><td colSpan="4" className={`p-4 text-center ${styles.textSub}`}>Belum ada biaya vendor atau komisi untuk paket ini.</td></tr>
                      ) : (
                        <>
                          {selectedPkgVendorCosts.map((vp) => (
                            <tr key={vp.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                              <td className={`p-2.5 ${styles.textSub}`}>{formatDateDDMMYYYY(vp.createdAt)}</td>
                              <td className={`p-2.5 font-semibold ${styles.textTitle}`}>
                                {vp.vendorName}
                                <span className="block text-[0.6875rem] text-rose-500">{vp.category}</span>
                              </td>
                              <td className={`p-2.5 ${styles.textSub}`}>{vp.notes}</td>
                              <td className="p-2.5 text-right font-bold text-rose-500">- Rp {Number(vp.amount).toLocaleString('id-ID')}</td>
                            </tr>
                          ))}
                          {selectedPkgCommissionItems.map((item) => (
                            <tr key={item.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                              <td className={`p-2.5 ${styles.textSub}`}>{formatDateDDMMYYYY(item.createdAt)}</td>
                              <td className={`p-2.5 font-semibold ${styles.textTitle}`}>
                                Komisi Mitra - {item.partnerName}
                                <span className="block text-[0.6875rem] text-rose-500">Komisi Mitra/Agen</span>
                              </td>
                              <td className={`p-2.5 ${styles.textSub}`}>{item.groupBookingCode}</td>
                              <td className="p-2.5 text-right font-bold text-rose-500">- Rp {Number(item.commissionAmount).toLocaleString('id-ID')}</td>
                            </tr>
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className={`md:hidden space-y-2 border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-2`}>
                  {selectedPkgVendorCosts.length === 0 && selectedPkgCommissionItems.length === 0 ? (
                    <p className={`p-4 text-center ${styles.textSub}`}>Belum ada biaya vendor atau komisi untuk paket ini.</p>
                  ) : (
                    <>
                      {selectedPkgVendorCosts.map((vp) => (
                        <div key={vp.id} className={`${styles.innerBg} border rounded-lg p-2.5 space-y-1.5`}>
                          <div>
                            <div className={`font-semibold ${styles.textTitle}`}>{vp.vendorName}</div>
                            <span className="block text-[0.6875rem] text-rose-500">{vp.category}</span>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Tanggal</span>
                            <div className={styles.textSub}>{formatDateDDMMYYYY(vp.createdAt)}</div>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Catatan Pengeluaran</span>
                            <div className={styles.textSub}>{vp.notes}</div>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Nominal HPP</span>
                            <div className="font-bold text-rose-500">- Rp {Number(vp.amount).toLocaleString('id-ID')}</div>
                          </div>
                        </div>
                      ))}
                      {selectedPkgCommissionItems.map((item) => (
                        <div key={item.id} className={`${styles.innerBg} border rounded-lg p-2.5 space-y-1.5`}>
                          <div>
                            <div className={`font-semibold ${styles.textTitle}`}>Komisi Mitra - {item.partnerName}</div>
                            <span className="block text-[0.6875rem] text-rose-500">Komisi Mitra/Agen</span>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Tanggal</span>
                            <div className={styles.textSub}>{formatDateDDMMYYYY(item.createdAt)}</div>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Catatan Pengeluaran</span>
                            <div className={styles.textSub}>{item.groupBookingCode}</div>
                          </div>
                          <div>
                            <span className="text-[0.6875rem] opacity-60 uppercase">Nominal HPP</span>
                            <div className="font-bold text-rose-500">- Rp {Number(item.commissionAmount).toLocaleString('id-ID')}</div>
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className={`flex justify-end pt-4 mt-6 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <button
                onClick={() => setShowProfitDetailModal(false)}
                className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs`}
              >
                Tutup Detail
              </button>
            </div>
          </div>
        </div>
      )}

      {showRecognizeModal && pkgToRecognize && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button
              onClick={() => { setShowRecognizeModal(false); setPkgToRecognize(null); }}
              className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <CheckCircle2 className="w-5 h-5 text-blue-500" /> Akui Pendapatan Paket
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Paket: <strong className={styles.textTitle}>{pkgToRecognize.name}</strong>. Pilih tanggal pengakuan pendapatan — biasanya tanggal keberangkatan atau tanggal jasa benar-benar terealisasi. Omset & HPP paket ini akan masuk Laporan P&L di periode sesuai tanggal ini, bukan tanggal kamu klik tombol ini.
            </p>

            <form onSubmit={handleConfirmRecognizeRevenue} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Tanggal Pengakuan Pendapatan</label>
                <DateFieldID
                  required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={recognizeDateInput}
                  onChange={(val) => setRecognizeDateInput(val)}
                />
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button
                  type="button"
                  onClick={() => { setShowRecognizeModal(false); setPkgToRecognize(null); }}
                  className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}
                >
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-medium">
                  Konfirmasi & Akui Pendapatan
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// TAB: ANALISA MARGIN — Margin Planning (Rencana Anggaran yang diisi di
// Paket Perjalanan) vs Margin Realisasi (angka riil yang udah dibekukan
// di jurnal `revenue_recognition`/`revenue_unrecognition` pas staf klik
// "Akui Pendapatan" di tab Laba Rugi). Tab ini murni agregasi client-side
// dari packagesList & journalEntries yang udah di-fetch parent — nggak ada
// query Firestore baru sama sekali di sini.
// =====================================================================
function MarginAnalysisTab({ styles, isDark, packagesList, journalEntries, companyProfile }) {
  const [subView, setSubView] = useState('per_paket'); // 'per_paket' | 'per_destinasi'
  const [filterDestinasi, setFilterDestinasi] = useState('all');
  const [filterTahun, setFilterTahun] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all'); // all | recognized | not_recognized
  const [selectedPkgDetail, setSelectedPkgDetail] = useState(null);
  const [generatingPdf, setGeneratingPdf] = useState(false);

  // Realisasi Income/HPP dihitung dari NET baris jurnal source
  // 'revenue_recognition' + 'revenue_unrecognition' yang sourceDocId-nya =
  // id paket ini. Sengaja pakai jurnal (bukan re-sum payments_income/
  // payments_vendor live) karena angkanya udah dibekukan pas momen Akui
  // Pendapatan — nggak kegeser kalau ada transaksi baru masuk belakangan,
  // dan otomatis netto balik ke 0 kalau paketnya di-"Batalkan Pengakuan".
  const marginRows = packagesList.map(pkg => {
    const relatedEntries = journalEntries.filter(je =>
      je.sourceDocId === pkg.id && (je.source === 'revenue_recognition' || je.source === 'revenue_unrecognition')
    );
    let realisasiIncome = 0;
    let realisasiHpp = 0;
    relatedEntries.forEach(je => {
      (je.lines || []).forEach(line => {
        if (line.accountCode === ACC.PENDAPATAN) {
          realisasiIncome += (Number(line.credit) || 0) - (Number(line.debit) || 0);
        }
        if (line.accountCode === ACC.HPP) {
          realisasiHpp += (Number(line.debit) || 0) - (Number(line.credit) || 0);
        }
      });
    });
    const realisasiMargin = realisasiIncome - realisasiHpp;

    const budgetCostTotal = Number(pkg.budgetCostTotal || 0);
    const quotaTotal = Number(pkg.quotaTotal || 0);
    const quotaTerjual = Math.max(0, quotaTotal - Number(pkg.quotaRemaining ?? quotaTotal));
    const hargaJualUtama = Number(pkg.priceMain || pkg.priceQuad || 0);
    const planningSelling = hargaJualUtama * quotaTotal;
    const planningMargin = planningSelling - budgetCostTotal;

    const hasRealisasiActivity = relatedEntries.length > 0;
    const recognizedYear = pkg.recognizedAt ? new Date(pkg.recognizedAt).getFullYear() : null;

    return {
      pkg, quotaTotal, quotaTerjual, hargaJualUtama,
      planningSelling, budgetCostTotal, planningMargin,
      realisasiIncome, realisasiHpp, realisasiMargin,
      selisih: realisasiMargin - planningMargin,
      hasRealisasiActivity, recognizedYear,
    };
  });

  const yearsAvailable = Array.from(new Set(marginRows.filter(r => r.recognizedYear).map(r => r.recognizedYear))).sort((a, b) => b - a);
  const destinasiAvailable = Array.from(new Set(packagesList.map(p => p.destinationCity).filter(Boolean))).sort();

  const filteredRows = marginRows.filter(r => {
    if (filterDestinasi !== 'all' && r.pkg.destinationCity !== filterDestinasi) return false;
    if (filterTahun !== 'all' && String(r.recognizedYear) !== filterTahun) return false;
    if (filterStatus === 'recognized' && !r.pkg.revenueRecognized) return false;
    if (filterStatus === 'not_recognized' && r.pkg.revenueRecognized) return false;
    return true;
  });

  // Per Destinasi (Tahunan/Multi-Tahun) — cuma paket yang udah ada
  // aktivitas Realisasi (diakui pendapatannya) yang diagregasi, biar angka
  // Margin Realisasi-nya bukan 0 semua gara-gara belum pernah Akui
  // Pendapatan.
  const perDestinasiMap = {};
  filteredRows.filter(r => r.pkg.revenueRecognized || r.hasRealisasiActivity).forEach(r => {
    const key = r.pkg.destinationCity || 'Tanpa Destinasi';
    if (!perDestinasiMap[key]) {
      perDestinasiMap[key] = { destinasi: key, jumlahPaket: 0, totalPax: 0, totalPlanning: 0, totalRealisasi: 0, totalRealisasiIncome: 0 };
    }
    perDestinasiMap[key].jumlahPaket += 1;
    perDestinasiMap[key].totalPax += r.quotaTerjual;
    perDestinasiMap[key].totalPlanning += r.planningMargin;
    perDestinasiMap[key].totalRealisasi += r.realisasiMargin;
    perDestinasiMap[key].totalRealisasiIncome += r.realisasiIncome;
  });
  const perDestinasiRows = Object.values(perDestinasiMap)
    .map(d => ({
      ...d,
      marginPct: d.totalRealisasiIncome > 0 ? (d.totalRealisasi / d.totalRealisasiIncome) * 100 : 0,
      selisih: d.totalRealisasi - d.totalPlanning
    }))
    .sort((a, b) => b.totalRealisasi - a.totalRealisasi);

  const maxAbsMargin = Math.max(1, ...perDestinasiRows.map(d => Math.max(Math.abs(d.totalPlanning), Math.abs(d.totalRealisasi))));

  const handleExportPdfPerPaket = async () => {
    setGeneratingPdf(true);
    try {
      const docPdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape' });
      const { cursorY, marginX } = await addPdfLetterhead(docPdf, companyProfile, 'ANALISA MARGIN PER PAKET', 'Planning vs Realisasi');
      autoTable(docPdf, {
        startY: cursorY + 2,
        margin: { left: marginX, right: marginX },
        head: [['Paket', 'Destinasi', 'Kuota (Terjual/Total)', 'Planning Cost', 'Margin Planning', 'Status', 'Margin Realisasi', 'Selisih']],
        body: filteredRows.map(r => [
          `${r.pkg.name}${r.pkg.code ? ` (${r.pkg.code})` : ''}`,
          r.pkg.destinationCity || '-',
          `${r.quotaTerjual}/${r.quotaTotal}`,
          r.budgetCostTotal.toLocaleString('id-ID'),
          r.planningMargin.toLocaleString('id-ID'),
          r.pkg.revenueRecognized ? 'Sudah Diakui' : 'Belum Diakui',
          r.realisasiMargin.toLocaleString('id-ID'),
          r.selisih.toLocaleString('id-ID')
        ]),
        styles: { fontSize: 7.5, cellPadding: 2 },
        headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } }
      });
      docPdf.save(`Analisa-Margin-Per-Paket-${todayISODate()}.pdf`);
    } catch (err) {
      alert('Gagal membuat PDF Analisa Margin Per Paket: ' + err.message);
    }
    setGeneratingPdf(false);
  };

  const handleExportPdfPerDestinasi = async () => {
    setGeneratingPdf(true);
    try {
      const docPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      const subtitle = filterTahun === 'all' ? 'Semua Tahun' : `Tahun ${filterTahun}`;
      const { cursorY, marginX } = await addPdfLetterhead(docPdf, companyProfile, 'ANALISA MARGIN PER DESTINASI', subtitle);
      autoTable(docPdf, {
        startY: cursorY + 2,
        margin: { left: marginX, right: marginX },
        head: [['Destinasi', 'Jumlah Paket', 'Total Pax', 'Margin Planning', 'Margin Realisasi', 'Margin %', 'Selisih']],
        body: perDestinasiRows.map(d => [
          d.destinasi, String(d.jumlahPaket), String(d.totalPax),
          d.totalPlanning.toLocaleString('id-ID'), d.totalRealisasi.toLocaleString('id-ID'),
          `${d.marginPct.toFixed(1)}%`, d.selisih.toLocaleString('id-ID')
        ]),
        styles: { fontSize: 8.5, cellPadding: 2.5 },
        headStyles: { fillColor: [15, 23, 42] },
        columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } }
      });
      docPdf.save(`Analisa-Margin-Per-Destinasi-${todayISODate()}.pdf`);
    } catch (err) {
      alert('Gagal membuat PDF Analisa Margin Per Destinasi: ' + err.message);
    }
    setGeneratingPdf(false);
  };

  return (
    <div className="space-y-3">
      <div className={`${styles.cardBg} border rounded-xl p-4 flex flex-wrap items-end gap-3`}>
        <div className={`${styles.innerBg} border rounded-lg p-1 flex gap-1`}>
          <button onClick={() => setSubView('per_paket')} className={`px-3 py-1.5 rounded-md text-xs font-medium ${subView === 'per_paket' ? styles.tabActive : styles.textSub}`}>Per Paket</button>
          <button onClick={() => setSubView('per_destinasi')} className={`px-3 py-1.5 rounded-md text-xs font-medium ${subView === 'per_destinasi' ? styles.tabActive : styles.textSub}`}>Per Destinasi (Tahunan)</button>
        </div>

        {subView === 'per_paket' && (
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Destinasi</label>
            <select className={`${styles.inputBg} rounded-lg p-2 text-xs border`} value={filterDestinasi} onChange={e => setFilterDestinasi(e.target.value)}>
              <option value="all">Semua Destinasi</option>
              {destinasiAvailable.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Tahun (Akui Pendapatan)</label>
          <select className={`${styles.inputBg} rounded-lg p-2 text-xs border`} value={filterTahun} onChange={e => setFilterTahun(e.target.value)}>
            <option value="all">Semua Tahun</option>
            {yearsAvailable.map(y => <option key={y} value={String(y)}>{y}</option>)}
          </select>
        </div>
        {subView === 'per_paket' && (
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Status</label>
            <select className={`${styles.inputBg} rounded-lg p-2 text-xs border`} value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
              <option value="all">Semua Status</option>
              <option value="recognized">Sudah Diakui</option>
              <option value="not_recognized">Belum Diakui</option>
            </select>
          </div>
        )}
        <div className="flex-1" />
        <button
          onClick={subView === 'per_paket' ? handleExportPdfPerPaket : handleExportPdfPerDestinasi}
          disabled={generatingPdf}
          className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-white text-xs font-medium rounded-lg flex items-center gap-1.5 disabled:opacity-60"
        >
          <Download className="w-3.5 h-3.5" /> {generatingPdf ? 'Membuat...' : 'Export PDF'}
        </button>
      </div>

      <p className={`text-[0.6875rem] ${styles.textSub} px-1`}>
        Margin Planning = estimasi target margin dari harga jual & Rencana Anggaran yang diisi pas bikin paket (menu Paket Perjalanan). Margin Realisasi = angka riil dari jurnal pas paket di-"Akui Pendapatan". Selisih = Realisasi − Planning.
      </p>

      {subView === 'per_paket' ? (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className={styles.tableHeaderBg}>
                <tr>
                  <th className="text-left p-2.5 font-medium">Paket</th>
                  <th className="text-left p-2.5 font-medium">Destinasi</th>
                  <th className="text-right p-2.5 font-medium">Kuota</th>
                  <th className="text-right p-2.5 font-medium">Planning Cost</th>
                  <th className="text-right p-2.5 font-medium">Margin Planning</th>
                  <th className="text-center p-2.5 font-medium">Status</th>
                  <th className="text-right p-2.5 font-medium">Margin Realisasi</th>
                  <th className="text-right p-2.5 font-medium">Selisih</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {filteredRows.length === 0 && (
                  <tr><td colSpan={8} className={`p-4 text-center ${styles.textSub}`}>Tidak ada paket yang cocok dengan filter ini.</td></tr>
                )}
                {filteredRows.map(r => (
                  <tr key={r.pkg.id} className="cursor-pointer hover:bg-slate-500/5" onClick={() => setSelectedPkgDetail(r)}>
                    <td className={`p-2.5 ${styles.textTitle} font-medium`}>{r.pkg.name} {r.pkg.code ? <span className={styles.textSub}>({r.pkg.code})</span> : null}</td>
                    <td className={`p-2.5 ${styles.textSub}`}>{r.pkg.destinationCity || '-'}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{r.quotaTerjual}/{r.quotaTotal}</td>
                    <td className="p-2.5 text-right">{formatRp(r.budgetCostTotal)}</td>
                    <td className={`p-2.5 text-right font-medium ${r.planningMargin >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(r.planningMargin)}</td>
                    <td className="p-2.5 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-[0.6875rem] font-medium ${r.pkg.revenueRecognized ? 'bg-emerald-500/15 text-emerald-500' : 'bg-slate-500/15 text-slate-400'}`}>
                        {r.pkg.revenueRecognized ? 'Sudah Diakui' : 'Belum Diakui'}
                      </span>
                    </td>
                    <td className={`p-2.5 text-right font-medium ${r.realisasiMargin >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(r.realisasiMargin)}</td>
                    <td className={`p-2.5 text-right font-medium ${r.selisih >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(r.selisih)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className={styles.tableHeaderBg}>
                <tr>
                  <th className="text-left p-2.5 font-medium">Destinasi</th>
                  <th className="text-right p-2.5 font-medium">Jumlah Paket</th>
                  <th className="text-right p-2.5 font-medium">Total Pax</th>
                  <th className="text-left p-2.5 font-medium w-56">Planning vs Realisasi</th>
                  <th className="text-right p-2.5 font-medium">Margin Planning</th>
                  <th className="text-right p-2.5 font-medium">Margin Realisasi</th>
                  <th className="text-right p-2.5 font-medium">Margin %</th>
                  <th className="text-right p-2.5 font-medium">Selisih</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {perDestinasiRows.length === 0 && (
                  <tr><td colSpan={8} className={`p-4 text-center ${styles.textSub}`}>Belum ada paket yang diakui pendapatannya untuk periode/filter ini.</td></tr>
                )}
                {perDestinasiRows.map(d => (
                  <tr key={d.destinasi}>
                    <td className={`p-2.5 ${styles.textTitle} font-medium`}>{d.destinasi}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{d.jumlahPaket}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{d.totalPax}</td>
                    <td className="p-2.5">
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[0.6875rem] w-14 opacity-60">Planning</span>
                          <div className="flex-1 h-2 rounded bg-slate-500/15 overflow-hidden">
                            <div className="h-full bg-slate-400" style={{ width: `${(Math.abs(d.totalPlanning) / maxAbsMargin) * 100}%` }} />
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[0.6875rem] w-14 opacity-60">Realisasi</span>
                          <div className="flex-1 h-2 rounded bg-slate-500/15 overflow-hidden">
                            <div className={`h-full ${d.totalRealisasi >= 0 ? 'bg-emerald-500' : 'bg-rose-500'}`} style={{ width: `${(Math.abs(d.totalRealisasi) / maxAbsMargin) * 100}%` }} />
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="p-2.5 text-right">{formatRp(d.totalPlanning)}</td>
                    <td className={`p-2.5 text-right font-medium ${d.totalRealisasi >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(d.totalRealisasi)}</td>
                    <td className={`p-2.5 text-right ${styles.textSub}`}>{d.marginPct.toFixed(1)}%</td>
                    <td className={`p-2.5 text-right font-medium ${d.selisih >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(d.selisih)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedPkgDetail && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setSelectedPkgDetail(null)}>
          <div className={`${styles.cardBg} border rounded-xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-5`} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>{selectedPkgDetail.pkg.name} {selectedPkgDetail.pkg.code ? `(${selectedPkgDetail.pkg.code})` : ''}</h3>
              <button onClick={() => setSelectedPkgDetail(null)} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>

            <div className="grid grid-cols-2 gap-3 mb-4 text-xs">
              <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                <p className={`${styles.textSub} mb-1`}>Margin Planning</p>
                <p className={`text-base font-bold ${selectedPkgDetail.planningMargin >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(selectedPkgDetail.planningMargin)}</p>
              </div>
              <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
                <p className={`${styles.textSub} mb-1`}>Margin Realisasi</p>
                <p className={`text-base font-bold ${selectedPkgDetail.realisasiMargin >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{formatRp(selectedPkgDetail.realisasiMargin)}</p>
              </div>
            </div>

            {!selectedPkgDetail.pkg.revenueRecognized && (
              <p className={`text-[0.6875rem] ${styles.textSub} mb-3 italic`}>Paket ini belum "Akui Pendapatan" — Margin Realisasi masih 0 sampai diakui lewat tab Laba Rugi (P&L).</p>
            )}

            <p className={`text-[0.6875rem] font-semibold mb-1.5 ${styles.textTitle}`}>Rincian Rencana Anggaran (Fixed Cost)</p>
            <table className="w-full text-xs mb-3">
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {(selectedPkgDetail.pkg.budgetFixedCostItems || []).length === 0 && (
                  <tr><td className={`p-1.5 ${styles.textSub}`}>Belum diisi.</td></tr>
                )}
                {(selectedPkgDetail.pkg.budgetFixedCostItems || []).map((it, i) => (
                  <tr key={`fx-${i}`}><td className="p-1.5">{it.label || '-'}</td><td className="p-1.5 text-right">{formatRp(it.amount)}</td></tr>
                ))}
              </tbody>
            </table>

            <p className={`text-[0.6875rem] font-semibold mb-1.5 ${styles.textTitle}`}>Rincian Rencana Anggaran (Variable Cost TL)</p>
            <table className="w-full text-xs mb-3">
              <tbody className={`divide-y ${styles.tableRowBorder}`}>
                {(selectedPkgDetail.pkg.budgetVariableCostItems || []).length === 0 && (
                  <tr><td className={`p-1.5 ${styles.textSub}`}>Belum diisi.</td></tr>
                )}
                {(selectedPkgDetail.pkg.budgetVariableCostItems || []).map((it, i) => (
                  <tr key={`vr-${i}`}><td className="p-1.5">{it.label || '-'}</td><td className="p-1.5 text-right">{formatRp(it.amount)}</td></tr>
                ))}
              </tbody>
            </table>

            <div className={`pt-2 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'} text-xs space-y-1`}>
              <div className="flex justify-between"><span className={styles.textSub}>Realisasi Income (DPP)</span><span className="font-medium">{formatRp(selectedPkgDetail.realisasiIncome)}</span></div>
              <div className="flex justify-between"><span className={styles.textSub}>Realisasi HPP Vendor</span><span className="font-medium">{formatRp(selectedPkgDetail.realisasiHpp)}</span></div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// TAB: REKONSILIASI BANK — mutasi bank hasil IMPORT FILE (Excel/CSV,
// diupload manual staf lewat tombol "Import File Mutasi" — dibaca &
// diparse langsung di browser, lihat src/lib/bankStatementParser.js,
// nggak ada server/Google Cloud yang terlibat) dicocokin manual sama
// account_mutations sistem. SENGAJA nggak auto-match/auto-commit — staf
// yang konfirmasi tiap kecocokan (lihat catatan di bawah kenapa).
//
// Import-nya IDEMPOTEN — file yang sama diupload berkali-kali nggak
// bakal bikin data dobel: tiap baris mutasi dikasih ID dokumen Firestore
// yang deterministik (dibentuk dari akun+tanggal+keterangan+nominal),
// jadi baris yang persis sama otomatis cuma nempel ke dokumen yang sama
// (dilewatin kalau udah ada, BUKAN ditimpa — biar status kecocokan yang
// udah dikonfirmasi nggak kereset gara-gara import ulang).
// =====================================================================
function BankReconciliationTab({ styles, isDark, currentUser, financialAccounts }) {
  const [lines, setLines] = useState([]);
  const [mutations, setMutations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterAccountId, setFilterAccountId] = useState('all');
  const [filterStatus, setFilterStatus] = useState('unmatched');
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo, setFilterDateTo] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const [importAccountId, setImportAccountId] = useState('');
  const [importFile, setImportFile] = useState(null);
  const [importing, setImporting] = useState(false);
  const [savingLineId, setSavingLineId] = useState(null);

  // Buat fitur "cocokkan banyak baris bank sekaligus ke 1 mutasi sistem"
  // (skenario: 1 pembayaran sistem senilai 50jt yang aslinya masuk lewat
  // 5x transfer terpisah 10jt-an). selectedLineIds nyimpen id baris
  // bank_statement_lines yang lagi dicentang staf, dibatasi cuma boleh
  // dari akun yang sama (karena account_mutations itu scoped per akun).
  const [selectedLineIds, setSelectedLineIds] = useState(new Set());
  const [showGroupMatchModal, setShowGroupMatchModal] = useState(false);
  const [groupMatchSearch, setGroupMatchSearch] = useState('');
  const [groupMatchSubmitting, setGroupMatchSubmitting] = useState(false);

  const isSuperAdmin = (currentUser?.role || '').toLowerCase().includes('super');

  // Data dimuat SESUAI FILTER TANGGAL (24 Des 2026). Dulu selalu 500 baris
  // terbaru, jadi mutasi lama (mis. Sep–Okt) nggak pernah kelihatan & nggak
  // bisa dicocokkan. Sekarang:
  //  - tanpa tanggal  -> 500 baris terbaru (seperti dulu, hemat kuota)
  //  - ada Dari/s.d   -> SEMUA baris bank di rentang itu (maks 3.000), plus
  //    mutasi sistem rentang yang sama ±4 hari (buat saran kecocokan).
  // Tanggal disimpan sebagai string ISO, jadi query rentang string aman.
  const LINES_DEFAULT_LIMIT = 500;
  const LINES_RANGE_LIMIT = 3000;
  const [linesCapped, setLinesCapped] = useState(false);
  const shiftDay = (ymd, days) => {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const fetchReconciliationData = async (from = filterDateFrom, to = filterDateTo) => {
    setLoading(true);
    try {
      const hasRange = Boolean(from || to);
      const lineCons = [];
      const mutCons = [];
      if (from) {
        lineCons.push(where('date', '>=', `${from}T00:00:00`));
        mutCons.push(where('createdAt', '>=', `${shiftDay(from, -4)}T00:00:00`));
      }
      if (to) {
        lineCons.push(where('date', '<=', `${to}T23:59:59.999Z`));
        mutCons.push(where('createdAt', '<=', `${shiftDay(to, 4)}T23:59:59.999Z`));
      }
      const lineLimit = hasRange ? LINES_RANGE_LIMIT : LINES_DEFAULT_LIMIT;
      const [linesSnap, mutSnap] = await Promise.all([
        getDocs(query(collection(db, 'bank_statement_lines'), ...lineCons, orderBy('date', 'desc'), limit(lineLimit))),
        getDocs(query(collection(db, 'account_mutations'), ...mutCons, orderBy('createdAt', 'desc'), limit(hasRange ? 5000 : 500))),
      ]);
      setLines(linesSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setMutations(mutSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setLinesCapped(linesSnap.size >= lineLimit);
    } catch (err) {
      console.error('Gagal memuat data rekonsiliasi bank:', err);
      alert('Gagal memuat data rekonsiliasi bank: ' + err.message);
    }
    setLoading(false);
  };

  // Muat ulang tiap kali rentang tanggal berubah (jeda 0,6 dtk biar nggak
  // query berkali-kali selagi staf masih ngetik/klik tanggal).
  useEffect(() => {
    if (filterDateFrom && filterDateTo && filterDateFrom > filterDateTo) return undefined;
    const t = setTimeout(() => { fetchReconciliationData(filterDateFrom, filterDateTo); }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterDateFrom, filterDateTo]);

  // Kandidat kecocokan buat 1 baris mutasi bank — dicari dari
  // account_mutations akun yang sama, arah yang sama (in/out), nominal
  // sama persis, dalam rentang tanggal toleransi (bank kadang beda 1-2
  // hari kliring dari catatan sistem), DAN belum dipakai jadi kandidat
  // buat baris lain di render ini (biar nggak nyaranin 1 mutasi sistem
  // buat 2 baris bank yang berbeda). Ini cuma SARAN — staf yang
  // konfirmasi manual lewat tombol, nggak ada yang otomatis nge-commit.
  const usedMutationIds = new Set(lines.filter(l => l.matchStatus === 'matched' && l.matchedMutationId).map(l => l.matchedMutationId));
  const findSuggestedMatch = (line) => {
    if (line.matchStatus !== 'unmatched') return null;
    const wantType = (Number(line.credit) || 0) > 0 ? 'in' : 'out';
    const wantAmount = Math.round(Math.max(Number(line.debit) || 0, Number(line.credit) || 0));
    const lineDate = new Date((line.date || '').slice(0, 10));
    return mutations.find(m => {
      if (usedMutationIds.has(m.id)) return false;
      if (m.accountId !== line.accountId) return false;
      if (m.type !== wantType) return false;
      if (Math.round(Number(m.amount) || 0) !== wantAmount) return false;
      const mDate = new Date((m.createdAt || '').slice(0, 10));
      const diffDays = Math.abs((mDate - lineDate) / (1000 * 60 * 60 * 24));
      return diffDays <= 3;
    }) || null;
  };

  const handleConfirmMatch = async (line, mutationId) => {
    setSavingLineId(line.id);
    try {
      await updateDoc(doc(db, 'bank_statement_lines', line.id), {
        matchStatus: 'matched', matchedMutationId: mutationId,
        matchedBy: currentUser?.fullName || currentUser?.email || '-', matchedAt: new Date().toISOString(),
      });
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal konfirmasi kecocokan: ' + err.message);
    }
    setSavingLineId(null);
  };

  const handleUnmatch = async (line) => {
    setSavingLineId(line.id);
    try {
      await updateDoc(doc(db, 'bank_statement_lines', line.id), {
        matchStatus: 'unmatched', matchedMutationId: null, matchedBy: null, matchedAt: null,
      });
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal membatalkan kecocokan: ' + err.message);
    }
    setSavingLineId(null);
  };

  const handleIgnore = async (line) => {
    if (!confirm(`Tandai baris mutasi bank ini ("${line.description}", ${formatRp(line.debit || line.credit)}) sebagai DIABAIKAN? Pakai ini kalau mutasi ini emang nggak ada padanannya di sistem (misal biaya admin bank yang belum dicatat) — bukan buat nyembunyiin selisih yang belum jelas sebabnya.`)) return;
    setSavingLineId(line.id);
    try {
      await updateDoc(doc(db, 'bank_statement_lines', line.id), { matchStatus: 'ignored' });
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal menandai diabaikan: ' + err.message);
    }
    setSavingLineId(null);
  };

  // Hapus permanen 1 baris mutasi bank — dipakai buat beresin salah
  // import (misal tanggal ketuker gara-gara format file Excel-nya beda
  // dari yang diasumsikan parser). Cuma boleh baris yang BELUM dicocokkan
  // (kalau udah matched, harus dibatalkan dulu kecocokannya biar
  // account_mutations sisi lain nggak nyangkut nunjuk ke baris yang
  // udah nggak ada).
  const handleDeleteLine = async (line) => {
    if (line.matchStatus === 'matched') {
      alert('Baris ini udah dicocokkan ke mutasi sistem — batalkan kecocokannya dulu (tombol "Batalkan") sebelum dihapus.');
      return;
    }
    if (!confirm(`Hapus permanen baris mutasi bank ini?\n\n"${line.description}"\n${formatDateDDMMYYYY((line.date || '').slice(0, 10))} · ${formatRp(line.debit || line.credit)}\n\nDipakai kalau baris ini salah import (misal tanggalnya ketuker) — nggak bisa dibatalkan.`)) return;
    setSavingLineId(line.id);
    try {
      await deleteDoc(doc(db, 'bank_statement_lines', line.id));
      setSelectedLineIds(prev => { const next = new Set(prev); next.delete(line.id); return next; });
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal menghapus baris: ' + err.message);
    }
    setSavingLineId(null);
  };

  // Hapus banyak baris sekaligus (dari checkbox seleksi) — buat beresin
  // batch salah import tanpa harus hapus satu-satu.
  const handleBulkDeleteSelected = async () => {
    const toDelete = selectedLines.filter(l => l.matchStatus !== 'matched');
    if (toDelete.length === 0) {
      alert('Nggak ada baris terpilih yang bisa dihapus (baris yang udah dicocokkan harus dibatalkan dulu satu-satu).');
      return;
    }
    if (!confirm(`Hapus permanen ${toDelete.length} baris mutasi bank yang dicentang? Nggak bisa dibatalkan.`)) return;
    setGroupMatchSubmitting(true);
    try {
      for (let i = 0; i < toDelete.length; i += 400) {
        const chunk = toDelete.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(l => batch.delete(doc(db, 'bank_statement_lines', l.id)));
        await batch.commit();
      }
      clearSelection();
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal menghapus baris terpilih: ' + err.message);
    }
    setGroupMatchSubmitting(false);
  };

  // Toggle centang 1 baris bank buat mode "cocokkan banyak sekaligus".
  // Dibatasi: cuma baris 'unmatched', dan cuma boleh 1 akun dalam 1
  // seleksi (kalau staf centang baris dari akun lain, seleksi lama
  // direset dulu ke baris itu doang) — soalnya account_mutations itu
  // scoped per akun, jadi nggak masuk akal gabung lintas akun.
  const toggleLineSelection = (line) => {
    if (line.matchStatus !== 'unmatched') return;
    setSelectedLineIds(prev => {
      const next = new Set(prev);
      const selectedLines = lines.filter(l => next.has(l.id));
      const currentAccountId = selectedLines[0]?.accountId;
      if (next.has(line.id)) {
        next.delete(line.id);
      } else {
        if (currentAccountId && currentAccountId !== line.accountId) {
          // Ganti akun — mulai seleksi baru dari baris ini aja.
          next.clear();
        }
        next.add(line.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelectedLineIds(new Set());

  const selectedLines = lines.filter(l => selectedLineIds.has(l.id));
  const selectedTotal = selectedLines.reduce((sum, l) => sum + ((l.credit || 0) - (l.debit || 0)), 0);
  const selectedAccountId = selectedLines[0]?.accountId || null;

  // Buat modal pemilihan mutasi target: mutasi sistem di akun yang sama,
  // arah yang sama (in kalau total kredit, out kalau total debit), belum
  // dipakai baris lain, diurutin dari yang nominalnya paling deket sama
  // total gabungan baris yang dicentang (biar kandidat paling masuk akal
  // muncul duluan) + bisa disaring pakai kata kunci keterangan.
  const groupMatchCandidates = (() => {
    if (!selectedAccountId || selectedLines.length === 0) return [];
    const wantType = selectedTotal >= 0 ? 'in' : 'out';
    const searchLower = groupMatchSearch.trim().toLowerCase();
    return mutations
      .filter(m => m.accountId === selectedAccountId && m.type === wantType && !usedMutationIds.has(m.id))
      .filter(m => !searchLower || (m.description || '').toLowerCase().includes(searchLower))
      .sort((a, b) => Math.abs((Number(a.amount) || 0) - Math.abs(selectedTotal)) - Math.abs((Number(b.amount) || 0) - Math.abs(selectedTotal)))
      .slice(0, 30);
  })();

  const handleGroupMatchConfirm = async (mutation) => {
    if (selectedLines.length === 0) return;
    const diff = Math.abs(Math.abs(selectedTotal) - Math.abs(Number(mutation.amount) || 0));
    if (diff > 0) {
      const proceed = confirm(`Total ${selectedLines.length} baris yang dicentang (${formatRp(Math.abs(selectedTotal))}) BEDA ${formatRp(diff)} sama nominal mutasi sistem ini (${formatRp(mutation.amount)}). Tetap cocokkan? (Pastikan ini emang bukan salah pilih baris — kalau beda karena ada biaya admin/potongan bank, bisa lanjut, tapi kalau ragu batalkan dulu & cek ulang.)`);
      if (!proceed) return;
    }
    setGroupMatchSubmitting(true);
    try {
      const nowIso = new Date().toISOString();
      const matchedBy = currentUser?.fullName || currentUser?.email || '-';
      const batch = writeBatch(db);
      selectedLines.forEach(line => {
        batch.update(doc(db, 'bank_statement_lines', line.id), {
          matchStatus: 'matched', matchedMutationId: mutation.id,
          matchedBy, matchedAt: nowIso,
        });
      });
      await batch.commit();
      setShowGroupMatchModal(false);
      setGroupMatchSearch('');
      clearSelection();
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal mencocokkan gabungan: ' + err.message);
    }
    setGroupMatchSubmitting(false);
  };

  // ID dokumen deterministik per baris mutasi — sanitize teks keterangan
  // biar valid jadi Firestore doc ID (nggak boleh ada '/', dibatasi
  // panjangnya), + index kemunculan (occurrence) buat baris yang
  // tanggal+keterangan+nominalnya PERSIS SAMA dalam 1 file yang sama
  // (misal 2 transfer identik di hari yang sama) — biar dianggap 2
  // transaksi beda, bukan 1 transaksi yang "sama" & saling menimpa.
  const buildLineDocId = (accountId, row, occurrenceIndex) => {
    const dateStr = (row.date || '').slice(0, 10);
    const descSlug = (row.description || '-').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60);
    return `${accountId}_${dateStr}_${descSlug}_${Math.round(row.debit)}_${Math.round(row.credit)}_${occurrenceIndex}`;
  };

  const handleImportSubmit = async () => {
    if (!importAccountId) { alert('Pilih dulu akun Kas/Bank tujuan import ini.'); return; }
    if (!importFile) { alert('Pilih dulu file Excel/CSV mutasi bank-nya.'); return; }
    setImporting(true);
    try {
      const buffer = await importFile.arrayBuffer();
      const { rows, skipped, totalRowsScanned } = parseBankStatementFile(buffer);
      if (rows.length === 0) {
        alert(`File terbaca, tapi nggak ada baris mutasi yang valid ketemu (${skipped} baris dilewati dari ${totalRowsScanned} baris di-scan). Cek lagi isi filenya.`);
        setImporting(false);
        return;
      }

      // Bentuk ID dokumen tiap baris + hitung occurrence index buat baris
      // yang signature-nya (tanggal+keterangan+nominal) kembar.
      const occurrenceCounter = {};
      const rowsWithId = rows.map(row => {
        const baseKey = `${(row.date || '').slice(0, 10)}|${row.description}|${row.debit}|${row.credit}`;
        const occ = occurrenceCounter[baseKey] || 0;
        occurrenceCounter[baseKey] = occ + 1;
        return { row, docId: buildLineDocId(importAccountId, row, occ) };
      });

      // Cek mana yang UDAH ADA di Firestore (dari import sebelumnya) —
      // biar nggak ditimpa ulang (import idempoten, status kecocokan yang
      // udah dikonfirmasi harus tetap nempel). Query by document ID,
      // dipecah per potongan <=30 (batas Firestore buat where(...,'in',...)).
      const allIds = rowsWithId.map(r => r.docId);
      const existingIds = new Set();
      for (let i = 0; i < allIds.length; i += 30) {
        const chunk = allIds.slice(i, i + 30);
        const snap = await getDocs(query(collection(db, 'bank_statement_lines'), where(documentId(), 'in', chunk)));
        snap.docs.forEach(d => existingIds.add(d.id));
      }

      const toWrite = rowsWithId.filter(r => !existingIds.has(r.docId));
      const nowIso = new Date().toISOString();
      // writeBatch Firestore maks 500 operasi — dipecah per 400 biar aman.
      for (let i = 0; i < toWrite.length; i += 400) {
        const chunk = toWrite.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(({ row, docId }) => {
          batch.set(doc(db, 'bank_statement_lines', docId), {
            accountId: importAccountId, date: row.date, description: row.description || '-',
            debit: row.debit || 0, credit: row.credit || 0, balanceAfter: row.balanceAfter,
            amount: (row.credit || 0) - (row.debit || 0),
            matchStatus: 'unmatched', matchedMutationId: null, matchedBy: null, matchedAt: null,
            importedAt: nowIso, importedBy: currentUser?.fullName || currentUser?.email || '-',
          });
        });
        await batch.commit();
      }

      alert(`Selesai!\n\nBaris dibaca: ${rows.length}\nBaris baru masuk: ${toWrite.length}\nBaris dilewati (udah pernah diimport sebelumnya, isinya identik): ${rowsWithId.length - toWrite.length}\nBaris di file yang dilewati parser (kosong/nggak lengkap): ${skipped}`);
      setShowImportModal(false);
      setImportFile(null);
      setImportAccountId('');
      await fetchReconciliationData();
    } catch (err) {
      alert('Gagal import file mutasi: ' + err.message);
    }
    setImporting(false);
  };

  const filteredLines = lines.filter(l => {
    if (filterAccountId !== 'all' && l.accountId !== filterAccountId) return false;
    if (filterStatus !== 'all' && l.matchStatus !== filterStatus) return false;
    const lineDateStr = (l.date || '').slice(0, 10);
    if (filterDateFrom && lineDateStr < filterDateFrom) return false;
    if (filterDateTo && lineDateStr > filterDateTo) return false;
    return true;
  });

  const unmatchedCount = lines.filter(l => l.matchStatus === 'unmatched').length;
  const matchedCount = lines.filter(l => l.matchStatus === 'matched').length;
  const ignoredCount = lines.filter(l => l.matchStatus === 'ignored').length;

  const accountLabel = (accountId) => {
    const fa = financialAccounts.find(a => a.id === accountId);
    return fa ? describeFinancialAccount(fa) : (accountId || '-');
  };

  return (
    <div className="space-y-3">
      <div className={`${styles.cardBg} border rounded-xl p-4`}>
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-3">
          <div>
            <h3 className={`text-sm font-bold ${styles.textTitle}`}>Rekonsiliasi Bank</h3>
            <p className={`text-[0.6562rem] ${styles.textSub} mt-0.5`}>Mutasi bank hasil import file Excel/CSV (diupload manual, dibaca langsung di browser) dicocokin manual sama riwayat mutasi sistem. Konfirmasi kecocokan cuma nempelin catatan — nggak mengubah saldo/jurnal apapun. Import file yang sama berkali-kali aman, nggak bikin data dobel.</p>
          </div>
          {isSuperAdmin && (
            <button
              onClick={() => setShowImportModal(true)}
              className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium rounded-lg flex items-center gap-1.5 disabled:opacity-60 flex-shrink-0"
            >
              <Download className="w-3.5 h-3.5" /> Import File Mutasi
            </button>
          )}
        </div>

        <div className={`mb-3 px-3 py-2 rounded-lg border text-[0.6875rem] ${linesCapped ? 'border-amber-500/40 bg-amber-500/10 text-amber-500' : `${styles.innerBg} ${styles.textSub}`}`}>
          {(filterDateFrom || filterDateTo)
            ? <>Menampilkan <b>semua</b> mutasi bank {filterDateFrom ? `dari ${formatDateDDMMYYYY(filterDateFrom)}` : ''} {filterDateTo ? `s/d ${formatDateDDMMYYYY(filterDateTo)}` : ''} ({lines.length} baris){linesCapped ? ` — terpotong di ${LINES_RANGE_LIMIT} baris, persempit rentang tanggalnya.` : '.'}</>
            : <>Menampilkan {lines.length} baris mutasi bank <b>terbaru</b>{linesCapped ? ` (maks ${LINES_DEFAULT_LIMIT})` : ''}. Isi tanggal <b>Dari / s/d</b> di bawah untuk membuka periode yang lebih lama, mis. September–Oktober.</>}
          {(filterDateFrom && filterDateTo && filterDateFrom > filterDateTo) && <span className="block text-rose-500">Tanggal "Dari" lebih besar dari "s/d".</span>}
        </div>

        <div className="grid grid-cols-3 gap-2 mb-3">
          <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
            <p className={`text-[0.6562rem] ${styles.textSub}`}>Belum Dicocokkan</p>
            <p className={`text-lg font-bold ${unmatchedCount > 0 ? 'text-amber-500' : styles.textTitle}`}>{unmatchedCount}</p>
          </div>
          <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
            <p className={`text-[0.6562rem] ${styles.textSub}`}>Sudah Cocok</p>
            <p className={`text-lg font-bold text-emerald-500`}>{matchedCount}</p>
          </div>
          <div className={`p-3 rounded-lg ${styles.innerBg} border`}>
            <p className={`text-[0.6562rem] ${styles.textSub}`}>Diabaikan</p>
            <p className={`text-lg font-bold ${styles.textTitle}`}>{ignoredCount}</p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2 mb-3">
          <select value={filterAccountId} onChange={e => setFilterAccountId(e.target.value)} className={`px-2 py-1.5 rounded-lg border text-xs ${styles.inputBg}`}>
            <option value="all">Semua Akun</option>
            {financialAccounts.map(fa => <option key={fa.id} value={fa.id}>{describeFinancialAccount(fa)}</option>)}
          </select>
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className={`px-2 py-1.5 rounded-lg border text-xs ${styles.inputBg}`}>
            <option value="unmatched">Belum Dicocokkan</option>
            <option value="matched">Sudah Cocok</option>
            <option value="ignored">Diabaikan</option>
            <option value="all">Semua</option>
          </select>
          <div className="flex items-center gap-1.5">
            <input
              type="date" value={filterDateFrom} onChange={e => setFilterDateFrom(e.target.value)}
              className={`px-2 py-1.5 rounded-lg border text-xs ${styles.inputBg}`}
              title="Dari tanggal"
            />
            <span className={`text-xs ${styles.textSub}`}>s/d</span>
            <input
              type="date" value={filterDateTo} onChange={e => setFilterDateTo(e.target.value)}
              className={`px-2 py-1.5 rounded-lg border text-xs ${styles.inputBg}`}
              title="Sampai tanggal"
            />
            {(filterDateFrom || filterDateTo) && (
              <button
                onClick={() => { setFilterDateFrom(''); setFilterDateTo(''); }}
                className={`text-xs ${styles.textSub} hover:underline`}
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {selectedLineIds.size > 0 && (
          <div className={`mb-3 p-3 rounded-lg border border-indigo-500 bg-indigo-500/10 flex flex-col md:flex-row md:items-center md:justify-between gap-2`}>
            <p className={`text-[0.6562rem] font-medium ${styles.textTitle}`}>
              {selectedLineIds.size} baris dicentang · Total {formatRp(Math.abs(selectedTotal))} ({selectedTotal >= 0 ? 'masuk' : 'keluar'}) · {accountLabel(selectedAccountId)}
            </p>
            <div className="flex gap-1.5 flex-shrink-0">
              <button
                onClick={() => setShowGroupMatchModal(true)}
                className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white text-[0.6562rem] font-medium rounded-md"
              >
                Cocokkan ke 1 Mutasi Sistem
              </button>
              <button
                onClick={handleBulkDeleteSelected}
                disabled={groupMatchSubmitting}
                className="px-2.5 py-1.5 bg-rose-600 hover:bg-rose-500 text-white text-[0.6562rem] font-medium rounded-md disabled:opacity-60"
                title="Hapus permanen baris yang dicentang — dipakai buat beresin salah import"
              >
                Hapus Baris Terpilih
              </button>
              <button onClick={clearSelection} className={`px-2.5 py-1.5 text-[0.6562rem] font-medium rounded-md border ${styles.textSub}`}>
                Batalkan Pilihan
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <p className={`text-xs ${styles.textSub} text-center py-6`}>Memuat data...</p>
        ) : filteredLines.length === 0 ? (
          <div className={`p-4 rounded-lg ${styles.innerBg} border text-xs ${styles.textSub} flex items-center gap-2`}>
            <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
            {lines.length === 0
              ? 'Belum ada mutasi bank yang diimport. Klik "Import File Mutasi" buat upload file Excel/CSV rekening koran.'
              : 'Nggak ada baris yang cocok filter ini.'}
          </div>
        ) : (
          <div className="space-y-2">
            <div className={`hidden md:grid grid-cols-[minmax(0,1fr)_28px_minmax(0,1fr)] gap-2 px-3 text-[0.6562rem] font-semibold ${styles.textSub}`}>
              <span>🏦 MUTASI BANK (rekening koran)</span><span /><span>💻 TRANSAKSI SISTEM (WHISys)</span>
            </div>
            {filteredLines.map(line => {
              const suggested = findSuggestedMatch(line);
              const matchedMutation = line.matchedMutationId ? mutations.find(m => m.id === line.matchedMutationId) : null;
              return (
                <div key={line.id} className={`p-3 rounded-lg border ${styles.innerBg} ${selectedLineIds.has(line.id) ? 'ring-2 ring-indigo-500' : ''}`}>
                  {/* TAMPILAN 2 KOLOM (24 Des 2026): kiri = mutasi bank (rekening
                      koran), kanan = transaksi sistem WHISys (saran / yang sudah
                      dicocokkan). Di layar sempit kolomnya bertumpuk. */}
                  <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_28px_minmax(0,1fr)] gap-2 items-stretch">
                    {/* KIRI: mutasi bank */}
                    <div className={`flex items-start gap-2 rounded-md border px-2.5 py-2 ${styles.cardBg}`}>
                      {line.matchStatus === 'unmatched' ? (
                        <input
                          type="checkbox"
                          checked={selectedLineIds.has(line.id)}
                          onChange={() => toggleLineSelection(line)}
                          className="mt-0.5 flex-shrink-0"
                          title="Centang buat cocokkan gabungan beberapa baris ke 1 mutasi sistem"
                        />
                      ) : <span className="w-[13px] flex-shrink-0" />}
                      <div className="min-w-0 flex-1">
                        <p className={`text-[0.625rem] uppercase tracking-wide ${styles.textSub}`}>Mutasi bank · {formatDateDDMMYYYY((line.date || '').slice(0, 10))}</p>
                        <p className={`text-xs font-medium break-words ${styles.textTitle}`}>{line.description || '-'}</p>
                        <p className={`text-[0.6562rem] ${styles.textSub} mt-0.5`}>{accountLabel(line.accountId)}</p>
                        <p className={`text-sm font-bold mt-1 ${(line.credit || 0) > 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {(line.credit || 0) > 0 ? '+' : '-'}{formatRp(line.debit || line.credit)}
                        </p>
                      </div>
                    </div>

                    {/* PENGHUBUNG */}
                    <div className={`hidden md:flex items-center justify-center text-base font-bold ${
                      line.matchStatus === 'matched' ? 'text-emerald-500' : line.matchStatus === 'ignored' ? styles.textSub : suggested ? 'text-amber-500' : styles.textSub
                    }`}>
                      {line.matchStatus === 'matched' ? '=' : line.matchStatus === 'ignored' ? '–' : suggested ? '⇄' : '?'}
                    </div>

                    {/* KANAN: transaksi sistem */}
                    {line.matchStatus === 'matched' ? (
                      <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-2 min-w-0">
                        <p className="text-[0.625rem] uppercase tracking-wide text-emerald-500">Transaksi sistem · dicocokkan</p>
                        {matchedMutation ? (
                          <>
                            <p className={`text-xs font-medium break-words ${styles.textTitle}`}>{matchedMutation.description}</p>
                            <p className={`text-[0.6562rem] ${styles.textSub} mt-0.5`}>{formatDateDDMMYYYY((matchedMutation.createdAt || '').slice(0, 10))} · {accountLabel(matchedMutation.accountId)}</p>
                            <p className={`text-sm font-bold mt-1 ${matchedMutation.type === 'in' ? 'text-emerald-500' : 'text-rose-500'}`}>
                              {matchedMutation.type === 'in' ? '+' : '-'}{formatRp(matchedMutation.amount)}
                            </p>
                          </>
                        ) : (
                          <p className={`text-[0.6562rem] ${styles.textSub}`}>Transaksi sistemnya di luar rentang tanggal yang dimuat — perlebar filter tanggal untuk melihat detailnya.</p>
                        )}
                      </div>
                    ) : line.matchStatus === 'ignored' ? (
                      <div className={`rounded-md border border-dashed px-2.5 py-2 min-w-0 ${styles.textSub}`}>
                        <p className="text-[0.625rem] uppercase tracking-wide">Transaksi sistem</p>
                        <p className="text-xs">Diabaikan — tidak perlu padanan di WHISys.</p>
                      </div>
                    ) : suggested ? (
                      <div className="rounded-md border border-dashed border-amber-500/50 bg-amber-500/10 px-2.5 py-2 min-w-0">
                        <p className="text-[0.625rem] uppercase tracking-wide text-amber-500">Transaksi sistem · saran</p>
                        <p className={`text-xs font-medium break-words ${styles.textTitle}`}>{suggested.description}</p>
                        <p className={`text-[0.6562rem] ${styles.textSub} mt-0.5`}>{formatDateDDMMYYYY((suggested.createdAt || '').slice(0, 10))} · {accountLabel(suggested.accountId)}</p>
                        <p className={`text-sm font-bold mt-1 ${suggested.type === 'in' ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {suggested.type === 'in' ? '+' : '-'}{formatRp(suggested.amount)}
                        </p>
                      </div>
                    ) : (
                      <div className={`rounded-md border border-dashed px-2.5 py-2 min-w-0 flex flex-col justify-center ${styles.textSub}`}>
                        <p className="text-[0.625rem] uppercase tracking-wide">Transaksi sistem</p>
                        <p className="text-xs flex items-center gap-1"><AlertTriangle className="w-3 h-3 text-amber-500 flex-shrink-0" /> Belum ada padanan di WHISys</p>
                        <p className="text-[0.6562rem] mt-0.5">Cek di bagian Saldo &amp; Mutasi Sistem, atau Abaikan kalau memang tidak perlu dicatat.</p>
                      </div>
                    )}
                  </div>

                  {/* STATUS + TOMBOL */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className={`mr-auto text-[0.6875rem] px-1.5 py-0.5 rounded-full font-bold ${
                      line.matchStatus === 'matched' ? 'bg-emerald-500/15 text-emerald-500' :
                      line.matchStatus === 'ignored' ? 'bg-slate-500/15 text-slate-400' : 'bg-amber-500/15 text-amber-500'
                    }`}>
                      {line.matchStatus === 'matched' ? `COCOK${line.matchedBy ? ` · oleh ${line.matchedBy}` : ''}` : line.matchStatus === 'ignored' ? 'DIABAIKAN' : suggested ? 'BELUM COCOK · ADA SARAN' : 'BELUM COCOK'}
                    </span>
                    {line.matchStatus === 'matched' && (
                      <button onClick={() => handleUnmatch(line)} disabled={savingLineId === line.id} className="px-2.5 py-1 text-[0.6562rem] font-medium rounded-md border border-rose-500/40 text-rose-500 hover:bg-rose-500/10 disabled:opacity-50">Batalkan</button>
                    )}
                    {line.matchStatus === 'unmatched' && suggested && (
                      <button
                        onClick={() => handleConfirmMatch(line, suggested.id)}
                        disabled={savingLineId === line.id}
                        className="px-2.5 py-1 bg-brand-600 hover:bg-brand-500 text-white text-[0.6562rem] font-medium rounded-md disabled:opacity-50"
                      >
                        Konfirmasi Cocok
                      </button>
                    )}
                    {line.matchStatus === 'unmatched' && (
                      <>
                        <button
                          onClick={() => handleIgnore(line)}
                          disabled={savingLineId === line.id}
                          className={`px-2.5 py-1 text-[0.6562rem] font-medium rounded-md border ${styles.textSub}`}
                        >
                          Abaikan
                        </button>
                        <button
                          onClick={() => handleDeleteLine(line)}
                          disabled={savingLineId === line.id}
                          className="px-2.5 py-1 text-[0.6562rem] font-medium rounded-md border border-rose-500/40 text-rose-500 hover:bg-rose-500/10 disabled:opacity-50"
                          title="Hapus permanen — dipakai buat beresin salah import (misal tanggal ketuker)"
                        >
                          Hapus
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showImportModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-md w-full p-5`}>
            <div className="flex items-center justify-between mb-3">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Import File Mutasi Bank</h3>
              <button onClick={() => { setShowImportModal(false); setImportFile(null); setImportAccountId(''); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-3`}>Upload file Excel/CSV hasil export mutasi rekening koran — dibaca langsung di browser, nggak diupload ke server manapun selain Firestore WHISys sendiri. Import file yang sama berkali-kali aman (nggak bikin data dobel).</p>
            <div className="space-y-3">
              <div>
                <label className={`block text-[0.6562rem] font-medium mb-1 ${styles.textSub}`}>Akun Kas/Bank Tujuan</label>
                <select value={importAccountId} onChange={e => setImportAccountId(e.target.value)} className={`w-full px-2 py-2 rounded-lg border text-xs ${styles.inputBg}`}>
                  <option value="">Pilih akun...</option>
                  {financialAccounts.map(fa => <option key={fa.id} value={fa.id}>{describeFinancialAccount(fa)}</option>)}
                </select>
              </div>
              <div>
                <label className={`block text-[0.6562rem] font-medium mb-1 ${styles.textSub}`}>File Excel/CSV</label>
                <input
                  type="file" accept=".xlsx,.xls,.csv"
                  onChange={e => setImportFile(e.target.files?.[0] || null)}
                  className={`w-full text-xs ${styles.textSub}`}
                />
              </div>
              <button
                onClick={handleImportSubmit}
                disabled={importing}
                className="w-full px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium rounded-lg flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${importing ? 'animate-spin' : ''}`} /> {importing ? 'Memproses...' : 'Import Sekarang'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showGroupMatchModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className={`${styles.cardBg} border rounded-xl max-w-lg w-full p-5 max-h-[85vh] flex flex-col`}>
            <div className="flex items-center justify-between mb-2">
              <h3 className={`text-sm font-bold ${styles.textTitle}`}>Cocokkan Gabungan ke 1 Mutasi Sistem</h3>
              <button onClick={() => { setShowGroupMatchModal(false); setGroupMatchSearch(''); }} className={styles.textSub}><X className="w-4 h-4" /></button>
            </div>
            <p className={`text-[0.6562rem] ${styles.textSub} mb-3`}>
              {selectedLines.length} baris mutasi bank dicentang (total {formatRp(Math.abs(selectedTotal))}, {selectedTotal >= 0 ? 'masuk' : 'keluar'}). Pilih 1 mutasi sistem di bawah buat dijadikan padanannya — dipakai buat kasus 1 pembayaran sistem yang aslinya masuk lewat beberapa kali transfer bank terpisah (misal DP dicicil).
            </p>
            <input
              type="text" placeholder="Cari keterangan mutasi sistem..."
              value={groupMatchSearch} onChange={e => setGroupMatchSearch(e.target.value)}
              className={`w-full px-2 py-2 rounded-lg border text-xs mb-2 ${styles.inputBg}`}
            />
            <div className="overflow-y-auto flex-1 space-y-1.5 pr-1">
              {groupMatchCandidates.length === 0 ? (
                <p className={`text-[0.6562rem] ${styles.textSub} text-center py-4`}>Nggak ada kandidat mutasi sistem yang cocok arah/akunnya. Coba ubah kata kunci pencarian, atau cek lagi baris yang dicentang.</p>
              ) : groupMatchCandidates.map(m => {
                const diff = Math.abs((Number(m.amount) || 0) - Math.abs(selectedTotal));
                return (
                  <button
                    key={m.id}
                    onClick={() => handleGroupMatchConfirm(m)}
                    disabled={groupMatchSubmitting}
                    className={`w-full text-left p-2.5 rounded-lg border ${styles.innerBg} hover:border-indigo-500 disabled:opacity-50 flex items-center justify-between gap-2`}
                  >
                    <div>
                      <p className={`text-xs font-medium ${styles.textTitle}`}>{m.description || '-'}</p>
                      <p className={`text-[0.6562rem] ${styles.textSub}`}>{formatDateDDMMYYYY((m.createdAt || '').slice(0, 10))} · {formatRp(m.amount)}</p>
                    </div>
                    {diff === 0 ? (
                      <span className="text-[0.6875rem] px-1.5 py-0.5 rounded-full font-bold bg-emerald-500/15 text-emerald-500 flex-shrink-0">PAS</span>
                    ) : (
                      <span className="text-[0.6875rem] px-1.5 py-0.5 rounded-full font-bold bg-amber-500/15 text-amber-500 flex-shrink-0">Beda {formatRp(diff)}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// TAB 7: KAS & BANK — dipindah dari FinanceModule.jsx tab "Laporan"
// =====================================================================
function CashBankTab({ styles, isDark, currentUser, financialAccounts, journalEntries = [], migrationDone = false, onRefresh }) {
  // 9 Des 2026: saldo awal akun Kas/Bank WAJIB ikut dijurnal (Debit 1101
  // Kas & Bank, Kredit 3101 Modal/Laba Ditahan) — dulu cuma akun yang ikut
  // "Migrasi Data Awal" yang dijurnal, akun yang ditambah sesudahnya nggak,
  // jadi saldo Kas di Neraca beda dari saldo di daftar akun. Sebelum migrasi
  // jalan, jurnalnya dibiarkan ke migrasi (biar nggak dobel).
  const postOpeningBalanceJournal = async (accId, accName, amount, createdAt) => {
    const amt = Math.round(Number(amount) || 0);
    if (!accId || amt === 0) return;
    const kas = { accountCode: ACC.KAS_BANK, accountName: 'Kas & Bank', accountId: accId, financialAccountName: accName };
    const modal = { accountCode: ACC.MODAL, accountName: 'Modal / Laba Ditahan' };
    await postJournalEntry({
      date: createdAt || new Date().toISOString(),
      description: `Saldo Awal - ${accName}`,
      source: 'opening_balance', sourceDocId: accId, reference: accName,
      lines: amt > 0
        ? [{ ...kas, debit: amt, credit: 0 }, { ...modal, debit: 0, credit: amt }]
        : [{ ...modal, debit: -amt, credit: 0 }, { ...kas, debit: 0, credit: -amt }],
      createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
    });
  };
  const accountsMissingOpeningJournal = migrationDone
    ? financialAccounts.filter(a => Math.round(Number(a.openingBalance) || 0) !== 0
        && !journalEntries.some(e => e.source === 'opening_balance' && e.sourceDocId === a.id))
    : [];
  const [fixingOpening, setFixingOpening] = useState(false);
  const handleFixOpeningJournals = async () => {
    if (!confirm(`Jurnalkan saldo awal ${accountsMissingOpeningJournal.length} akun ini (Debit Kas & Bank, Kredit Modal/Laba Ditahan) sesuai saldo awal yang diisi waktu akunnya dibuat?`)) return;
    setFixingOpening(true);
    try {
      for (const a of accountsMissingOpeningJournal) {
        await postOpeningBalanceJournal(a.id, a.name, a.openingBalance, a.createdAt);
      }
      onRefresh && onRefresh();
    } catch (err) {
      alert('Gagal menjurnal saldo awal: ' + err.message);
    } finally {
      setFixingOpening(false);
    }
  };

  const [showAccountModal, setShowAccountModal] = useState(false);
  const [editingAccountId, setEditingAccountId] = useState(null);
  const [accountForm, setAccountForm] = useState({
    name: '', type: 'Kas', bankName: BANK_LIST[0], customBankName: '', accountNumber: '', openingBalance: '', entity: 'WHINDO'
  });

  const [showMutationsModal, setShowMutationsModal] = useState(false);
  const [mutationAccount, setMutationAccount] = useState(null);
  const [mutationRows, setMutationRows] = useState([]);
  const [mutationLoading, setMutationLoading] = useState(false);
  const [mutationDateFrom, setMutationDateFrom] = useState('');
  const [mutationDateTo, setMutationDateTo] = useState('');

  // ---- Pindah Dana antar rekening Kas/Bank ----
  const roleLowerCB = (currentUser?.role || '').toLowerCase();
  const canTransfer = roleLowerCB.includes('super') || roleLowerCB === 'finance';
  const TRANSFER_FEE_CATEGORY = 'Biaya Administrasi Bank';
  const emptyTransferForm = () => ({ fromId: '', toId: '', amount: '', adminFee: '', date: todayISODate(), notes: '' });
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [transferForm, setTransferForm] = useState(emptyTransferForm());
  const [savingTransfer, setSavingTransfer] = useState(false);
  const [cancelingTransferId, setCancelingTransferId] = useState(null);

  const resolveTransferCreatedAt = (dateStr) => {
    if (!dateStr) return new Date().toISOString();
    const timePart = new Date().toTimeString().slice(0, 8);
    const combined = new Date(`${dateStr}T${timePart}`);
    return isNaN(combined.getTime()) ? new Date().toISOString() : combined.toISOString();
  };

  const handleTransferSubmit = async (e) => {
    e.preventDefault();
    if (savingTransfer) return;
    if (!canTransfer) { alert('Cuma Finance dan Super Admin yang boleh memindahkan dana.'); return; }
    const from = financialAccounts.find(a => a.id === transferForm.fromId);
    const to = financialAccounts.find(a => a.id === transferForm.toId);
    const amt = Math.round(Number(transferForm.amount) || 0);
    const fee = Math.round(Number(transferForm.adminFee) || 0);
    if (!from) { alert('Pilih rekening asal dulu.'); return; }
    if (!to) { alert('Pilih rekening tujuan dulu.'); return; }
    if (from.id === to.id) { alert('Rekening asal dan tujuan nggak boleh sama.'); return; }
    if (amt <= 0) { alert('Isi nominal yang valid (lebih dari 0).'); return; }
    if (fee < 0) { alert('Biaya admin nggak boleh minus.'); return; }
    const fromBalance = Number(from.balance) || 0;
    if (fromBalance < amt + fee) {
      if (!confirm(`Saldo ${from.name} sekarang ${formatRp(fromBalance)}, lebih kecil dari total yang keluar (${formatRp(amt + fee)}). Saldonya akan jadi minus. Tetap lanjut?`)) return;
    }
    setSavingTransfer(true);
    try {
      const createdAt = resolveTransferCreatedAt(transferForm.date);
      const transferId = `ftr_${Date.now()}`;
      const feeId = `${transferId}_fee`;
      const batch = writeBatch(db);
      batch.set(doc(db, 'fund_transfers', transferId), {
        fromAccountId: from.id, fromAccountName: from.name,
        toAccountId: to.id, toAccountName: to.name,
        amount: amt, adminFee: fee, notes: transferForm.notes || '',
        transferDate: transferForm.date || todayISODate(),
        createdAt, createdByUid: currentUser?.uid || '',
        createdByName: currentUser?.fullName || currentUser?.email || ''
      });
      batch.update(doc(db, 'financial_accounts', from.id), { balance: increment(-(amt + fee)) });
      batch.update(doc(db, 'financial_accounts', to.id), { balance: increment(amt) });
      batch.set(doc(collection(db, 'account_mutations')), {
        accountId: from.id, accountName: from.name, type: 'out', amount: amt,
        description: `Pindah dana ke ${to.name}`, reference: transferForm.notes || to.name,
        source: 'fund_transfer', sourceDocId: transferId, createdAt
      });
      batch.set(doc(collection(db, 'account_mutations')), {
        accountId: to.id, accountName: to.name, type: 'in', amount: amt,
        description: `Pindah dana dari ${from.name}`, reference: transferForm.notes || from.name,
        source: 'fund_transfer', sourceDocId: transferId, createdAt
      });
      if (fee > 0) {
        batch.set(doc(db, 'expenses_operational', feeId), {
          category: TRANSFER_FEE_CATEGORY, amount: fee,
          accountId: from.id, accountName: from.name,
          notes: `Biaya admin pindah dana ${from.name} ke ${to.name}`,
          expenseDate: transferForm.date || todayISODate(),
          relatedFundTransferId: transferId, createdAt
        });
        batch.set(doc(collection(db, 'account_mutations')), {
          accountId: from.id, accountName: from.name, type: 'out', amount: fee,
          description: `${TRANSFER_FEE_CATEGORY} - pindah dana ke ${to.name}`, reference: to.name,
          source: 'operational_expense', sourceDocId: feeId, createdAt
        });
      }
      await batch.commit();

      const by = { createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email };
      try {
        await postFundTransfer({ transferId, fromAccountId: from.id, fromAccountName: from.name, toAccountId: to.id, toAccountName: to.name, amount: amt, date: createdAt, ...by });
        if (fee > 0) {
          await postOperationalExpense({ expenseId: feeId, category: TRANSFER_FEE_CATEGORY, amount: fee, accountId: from.id, accountName: from.name, date: createdAt, ...by });
        }
      } catch (jErr) {
        console.error('Gagal posting jurnal pindah dana:', jErr);
        alert(`Pindah dana tersimpan & saldo sudah berubah, TAPI jurnalnya GAGAL diposting (${jErr.message}). Laporan Keuangan belum akurat untuk transaksi ini sampai dikoreksi, segera lapor ke tim IT/Finance.`);
      }

      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'create', module: 'Akun Keuangan', targetLabel: `${from.name} ke ${to.name}`,
        details: `Pindah dana ${formatRp(amt)} dari ${from.name} ke ${to.name}${fee > 0 ? ` + biaya admin ${formatRp(fee)}` : ''}`
      });
      setShowTransferModal(false);
      setTransferForm(emptyTransferForm());
      onRefresh();
    } catch (err) {
      alert('Gagal memindahkan dana: ' + err.message);
    } finally {
      setSavingTransfer(false);
    }
  };

  // Batalkan pindah dana: kembalikan kedua saldo, hapus mutasi, jurnal, dan
  // biaya admin. Diblokir kalau salah satu sisi mutasinya sudah dicocokkan
  // di Rekonsiliasi Bank.
  const handleCancelTransfer = async (transferId) => {
    if (!canTransfer) { alert('Cuma Finance dan Super Admin yang boleh membatalkan pindah dana.'); return; }
    if (!transferId || cancelingTransferId) return;
    setCancelingTransferId(transferId);
    try {
      const trSnap = await getDoc(doc(db, 'fund_transfers', transferId));
      if (!trSnap.exists()) { alert('Pindah dana ini sudah dibatalkan sebelumnya. Muat ulang halaman buat lihat kondisi terbaru.'); return; }
      const tr = trSnap.data();
      const feeId = `${transferId}_fee`;
      const mutSnap = await getDocs(query(collection(db, 'account_mutations'), where('sourceDocId', 'in', [transferId, feeId])));
      const mutDocs = mutSnap.docs;

      // Cek rekonsiliasi di tiap rekening yang terlibat
      const accountIds = Array.from(new Set(mutDocs.map(d => d.data().accountId).filter(Boolean)));
      for (const accId of accountIds) {
        const ids = new Set(mutDocs.filter(d => d.data().accountId === accId).map(d => d.id));
        const matchedSnap = await getDocs(query(collection(db, 'bank_statement_lines'), where('accountId', '==', accId), where('matchStatus', '==', 'matched')));
        if (matchedSnap.docs.some(d => ids.has(d.data().matchedMutationId))) {
          alert('Pindah dana ini sudah "dicocokkan" dengan mutasi bank. Lepas dulu kecocokannya lewat Laporan Keuangan > Rekonsiliasi Bank, baru bisa dibatalkan.');
          return;
        }
      }

      const toAcc = financialAccounts.find(a => a.id === tr.toAccountId);
      if (toAcc && (Number(toAcc.balance) || 0) < (Number(tr.amount) || 0)) {
        if (!confirm(`Saldo ${toAcc.name} sekarang ${formatRp(toAcc.balance)}, lebih kecil dari dana yang diterima (${formatRp(tr.amount)}). Kalau dibatalkan, saldonya jadi minus. Tetap lanjut?`)) return;
      } else if (!confirm(`Batalkan pindah dana ${formatRp(tr.amount)} dari ${tr.fromAccountName} ke ${tr.toAccountName}${Number(tr.adminFee) > 0 ? ` (termasuk biaya admin ${formatRp(tr.adminFee)})` : ''}? Kedua saldo dikembalikan seperti semula.`)) return;

      const deltaByAccount = {};
      mutDocs.forEach(d => {
        const m = d.data();
        deltaByAccount[m.accountId] = (deltaByAccount[m.accountId] || 0) + (m.type === 'out' ? 1 : -1) * (Number(m.amount) || 0);
      });
      const batch = writeBatch(db);
      Object.entries(deltaByAccount).forEach(([accId, delta]) => {
        if (delta) batch.update(doc(db, 'financial_accounts', accId), { balance: increment(delta) });
      });
      mutDocs.forEach(d => batch.delete(d.ref));
      batch.delete(doc(db, 'expenses_operational', feeId));
      batch.delete(doc(db, 'fund_transfers', transferId));
      await batch.commit();

      await deleteJournalEntriesBySource('fund_transfer', transferId);
      await deleteJournalEntriesBySource('operational_expense', feeId);

      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'delete', module: 'Akun Keuangan', targetLabel: `${tr.fromAccountName} ke ${tr.toAccountName}`,
        details: `Membatalkan pindah dana ${formatRp(tr.amount)} dari ${tr.fromAccountName} ke ${tr.toAccountName}`
      });
      onRefresh();
      if (mutationAccount) handleOpenMutations(mutationAccount);
    } catch (err) {
      alert('Gagal membatalkan pindah dana: ' + err.message);
    } finally {
      setCancelingTransferId(null);
    }
  };

  const handleAccountSubmit = async (e) => {
    e.preventDefault();
    if (!accountForm.name.trim()) {
      alert('Isi nama akunnya dulu.');
      return;
    }
    try {
      const payload = {
        name: accountForm.name.trim(),
        type: accountForm.type,
        // PT pemilik rekening (30 Des 2026); rekening lama tanpa field ini = WHINTER.
        entity: accountForm.entity === 'WHINTER' ? 'WHINTER' : 'WHINDO',
        ...(accountForm.type === 'Bank' ? {
          bankName: resolveBankName(accountForm.bankName, accountForm.customBankName),
          accountNumber: accountForm.accountNumber || ''
        } : { bankName: '', accountNumber: '' })
      };
      if (editingAccountId) {
        await updateDoc(doc(db, 'financial_accounts', editingAccountId), payload);
        logActivity({
          userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
          action: 'update', module: 'Akun Keuangan', targetLabel: payload.name,
          details: `Mengubah data akun Kas/Bank "${payload.name}"`
        });
      } else {
        const openingBalanceVal = Number(accountForm.openingBalance || 0);
        const accCreatedAt = new Date().toISOString();
        const newAccRef = await addDoc(collection(db, 'financial_accounts'), {
          ...payload, openingBalance: openingBalanceVal, balance: openingBalanceVal, createdAt: accCreatedAt
        });
        if (migrationDone && openingBalanceVal !== 0) {
          await postOpeningBalanceJournal(newAccRef.id, payload.name, openingBalanceVal, accCreatedAt).catch(jErr => {
            console.error('Gagal menjurnal saldo awal akun baru:', jErr);
            alert(`Akun tersimpan, TAPI jurnal saldo awalnya GAGAL diposting (${jErr.message}). Pakai tombol "Jurnalkan Saldo Awal" yang muncul di tab Kas & Bank untuk mengulang.`);
          });
        }
        logActivity({
          userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
          action: 'create', module: 'Akun Keuangan', targetLabel: payload.name,
          details: `Menambahkan akun Kas/Bank baru "${payload.name}"`
        });
      }
      setShowAccountModal(false);
      setEditingAccountId(null);
      setAccountForm({ name: '', type: 'Kas', bankName: BANK_LIST[0], customBankName: '', accountNumber: '', openingBalance: '', entity: 'WHINDO' });
      onRefresh();
    } catch (err) {
      alert('Gagal menyimpan akun: ' + err.message);
    }
  };

  const handleEditAccount = (acc) => {
    setEditingAccountId(acc.id);
    setAccountForm({
      name: acc.name || '',
      type: acc.type || 'Kas',
      bankName: BANK_LIST.includes(acc.bankName) ? acc.bankName : (acc.bankName ? 'Bank Lainnya' : BANK_LIST[0]),
      customBankName: BANK_LIST.includes(acc.bankName) ? '' : (acc.bankName || ''),
      accountNumber: acc.accountNumber || '',
      openingBalance: acc.openingBalance ?? '',
      entity: entityOfAccount(acc)
    });
    setShowAccountModal(true);
  };

  const handleDeleteAccount = async (acc) => {
    if (Number(acc.balance || 0) !== 0) {
      alert(`Akun "${acc.name}" masih punya saldo Rp ${Number(acc.balance).toLocaleString('id-ID')}. Kosongkan dulu saldonya (pastikan semua transaksi yang keiket ke akun ini sudah beres) sebelum akunnya dihapus.`);
      return;
    }
    try {
      const mutQ = query(collection(db, 'account_mutations'), where('accountId', '==', acc.id));
      const mutSnap = await getDocs(mutQ);
      if (!mutSnap.empty) {
        if (!confirm(`Akun "${acc.name}" udah punya ${mutSnap.size} riwayat mutasi (saldonya sekarang emang 0, tapi pernah dipakai). Riwayat itu nggak ikut kehapus, cuma jadi nggak nyambung ke akun manapun lagi kalau akun ini dihapus. Tetap hapus?`)) return;
      } else {
        if (!confirm(`Hapus akun "${acc.name}"?`)) return;
      }
      await deleteDoc(doc(db, 'financial_accounts', acc.id));
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'delete', module: 'Akun Keuangan', targetLabel: acc.name,
        details: `Menghapus akun Kas/Bank "${acc.name}"`
      });
      onRefresh();
    } catch (err) {
      alert('Gagal menghapus akun: ' + err.message);
    }
  };

  const handleOpenMutations = async (acc) => {
    setMutationAccount(acc);
    setMutationDateFrom('');
    setMutationDateTo('');
    setShowMutationsModal(true);
    setMutationLoading(true);
    try {
      const q = query(collection(db, 'account_mutations'), where('accountId', '==', acc.id));
      const snap = await getDocs(q);
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      let running = Number(acc.openingBalance || 0);
      const withBalance = rows.map(r => {
        running += (r.type === 'in' ? Number(r.amount) || 0 : -(Number(r.amount) || 0));
        return { ...r, balanceAfter: running };
      });

      // Status "Sudah/Belum Rekonsiliasi" — nyambung ke tab Rekonsiliasi
      // Bank: 1 mutasi sistem dianggap "Sudah Rekon" kalau ada minimal 1
      // baris bank_statement_lines yang matchStatus-nya 'matched' dan
      // matchedMutationId-nya nunjuk ke mutasi ini (baik dicocokkan
      // sendiri-sendiri, maupun lewat "Cocokkan Gabungan").
      const matchedQ = query(
        collection(db, 'bank_statement_lines'),
        where('accountId', '==', acc.id),
        where('matchStatus', '==', 'matched')
      );
      const matchedSnap = await getDocs(matchedQ);
      const reconciledMutationIds = new Set(matchedSnap.docs.map(d => d.data().matchedMutationId).filter(Boolean));
      const withReconStatus = withBalance.map(r => ({ ...r, reconciled: reconciledMutationIds.has(r.id) }));

      setMutationRows(withReconStatus);
    } catch (err) {
      alert('Gagal mengambil riwayat mutasi: ' + err.message);
      setMutationRows([]);
    } finally {
      setMutationLoading(false);
    }
  };

  const getFilteredMutationRows = () => {
    return mutationRows.filter(r => {
      const rowDate = (r.createdAt || '').slice(0, 10);
      if (mutationDateFrom && rowDate < mutationDateFrom) return false;
      if (mutationDateTo && rowDate > mutationDateTo) return false;
      return true;
    });
  };

  const handleExportMutations = () => {
    const rows = getFilteredMutationRows();
    if (rows.length === 0) {
      alert('Nggak ada data mutasi buat diexport pada rentang tanggal ini.');
      return;
    }
    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const header = ['Tanggal', 'Keterangan', 'Referensi', 'Masuk', 'Keluar', 'Saldo', 'Status Rekonsiliasi'];
    const lines = [header.join(',')];
    rows.forEach(r => {
      lines.push([
        escapeCsv(formatDateDDMMYYYY(r.createdAt)),
        escapeCsv(r.description),
        escapeCsv(r.reference),
        r.type === 'in' ? Number(r.amount) || 0 : 0,
        r.type === 'out' ? Number(r.amount) || 0 : 0,
        Number(r.balanceAfter) || 0,
        escapeCsv(r.reconciled ? 'Sudah Rekon' : 'Belum Rekon')
      ].join(','));
    });
    const csvContent = '﻿' + lines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeAccName = (mutationAccount?.name || 'akun').replace(/[^a-z0-9]+/gi, '_');
    link.href = url;
    link.download = `Mutasi_${safeAccName}_${todayISODate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      {accountsMissingOpeningJournal.length > 0 && (
        <div className="bg-amber-500/10 border border-amber-500/30 text-amber-500 p-3 rounded-xl text-xs flex flex-col md:flex-row md:items-center justify-between gap-2">
          <span>
            <b>{accountsMissingOpeningJournal.length} akun</b> punya saldo awal yang belum dijurnal ({accountsMissingOpeningJournal.map(a => a.name).join(', ')}), jadi saldo Kas & Bank di Neraca belum sama dengan saldo di daftar akun.
          </span>
          {(roleLowerCB.includes('super') || roleLowerCB === 'finance') && (
            <button onClick={handleFixOpeningJournals} disabled={fixingOpening} className="self-start md:self-auto px-3 py-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white rounded-lg font-semibold whitespace-nowrap">
              {fixingOpening ? 'Menjurnal...' : 'Jurnalkan Saldo Awal'}
            </button>
          )}
        </div>
      )}
      <div className={`${styles.cardBg} border rounded-xl p-4 flex justify-between items-center`}>
        <div>
          <p className={`text-xs font-medium ${styles.textSub}`}>Total Saldo Seluruh Akun</p>
          <p className={`text-xl font-bold ${styles.textTitle}`}>
            Rp {financialAccounts.reduce((acc, a) => acc + (Number(a.balance) || 0), 0).toLocaleString('id-ID')}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          onClick={() => {
            setEditingAccountId(null);
            setAccountForm({ name: '', type: 'Kas', bankName: BANK_LIST[0], customBankName: '', accountNumber: '', openingBalance: '', entity: 'WHINDO' });
            setShowAccountModal(true);
          }}
          className="flex items-center gap-2 bg-blue-600 hover:bg-blue-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
        >
          <Wallet className="w-4 h-4" /> + Tambah Akun
        </button>
        {canTransfer && (
          <button
            onClick={() => { setTransferForm(emptyTransferForm()); setShowTransferModal(true); }}
            disabled={financialAccounts.length < 2}
            title={financialAccounts.length < 2 ? 'Butuh minimal 2 akun Kas/Bank' : 'Pindahkan dana antar rekening'}
            className="flex items-center gap-2 bg-brand-600 hover:bg-brand-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
          >
            <ArrowLeftRight className="w-4 h-4" /> Pindah Dana
          </button>
        )}
        </div>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="p-4">Nama Akun</th>
                <th className="p-4">Jenis</th>
                <th className="p-4">No. Rekening</th>
                <th className="p-4 text-right">Saldo Berjalan</th>
                <th className="p-4 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {financialAccounts.length === 0 ? (
                <tr>
                  <td colSpan="5" className={`p-8 text-center ${styles.textSub}`}>Belum ada akun Kas/Bank. Tambahkan dulu biar transaksi setoran/pengeluaran bisa diiket ke akun tertentu.</td>
                </tr>
              ) : (
                financialAccounts.map(acc => (
                  <tr key={acc.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                    <td className={`p-4 font-semibold ${styles.textTitle}`}>
                      {acc.name}
                      <span className={`ml-2 text-[0.625rem] font-bold px-1.5 py-0.5 rounded ${entityOfAccount(acc) === 'WHINDO' ? 'bg-emerald-500/15 text-emerald-500' : 'bg-slate-500/15 text-slate-400'}`}>{entityOfAccount(acc)}</span>
                    </td>
                    <td className="p-4">
                      <span className={`${acc.type === 'Bank' ? 'bg-blue-500/10 text-blue-500 border-blue-500/20' : 'bg-slate-500/10 text-slate-400 border-slate-500/20'} border px-2.5 py-1 rounded-full font-medium`}>
                        {acc.type}
                      </span>
                    </td>
                    <td className={`p-4 ${styles.textSub}`}>{acc.type === 'Bank' ? (acc.accountNumber || '-') : '-'}</td>
                    <td className={`p-4 text-right font-bold ${styles.textTitle}`}>Rp {Number(acc.balance || 0).toLocaleString('id-ID')}</td>
                    <td className="p-4 text-center">
                      <div className="flex items-center justify-center gap-2">
                        <button
                          onClick={() => handleOpenMutations(acc)}
                          className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                          title="Lihat Riwayat Mutasi"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => handleEditAccount(acc)}
                          className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                          title="Edit Akun"
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => handleDeleteAccount(acc)}
                          className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                          title="Hapus Akun"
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
          {financialAccounts.length === 0 ? (
            <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada akun Kas/Bank. Tambahkan dulu biar transaksi setoran/pengeluaran bisa diiket ke akun tertentu.</p>
          ) : (
            financialAccounts.map(acc => (
              <div key={acc.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                <div className={`font-semibold ${styles.textTitle}`}>
                  {acc.name}
                  <span className={`ml-2 text-[0.625rem] font-bold px-1.5 py-0.5 rounded ${entityOfAccount(acc) === 'WHINDO' ? 'bg-emerald-500/15 text-emerald-500' : 'bg-slate-500/15 text-slate-400'}`}>{entityOfAccount(acc)}</span>
                </div>
                <div>
                  <span className="text-[0.6875rem] opacity-60 uppercase">Jenis</span>
                  <div>
                    <span className={`${acc.type === 'Bank' ? 'bg-blue-500/10 text-blue-500 border-blue-500/20' : 'bg-slate-500/10 text-slate-400 border-slate-500/20'} border px-2.5 py-1 rounded-full font-medium inline-block`}>
                      {acc.type}
                    </span>
                  </div>
                </div>
                <div>
                  <span className="text-[0.6875rem] opacity-60 uppercase">No. Rekening</span>
                  <div className={styles.textSub}>{acc.type === 'Bank' ? (acc.accountNumber || '-') : '-'}</div>
                </div>
                <div>
                  <span className="text-[0.6875rem] opacity-60 uppercase">Saldo Berjalan</span>
                  <div className={`font-bold ${styles.textTitle}`}>Rp {Number(acc.balance || 0).toLocaleString('id-ID')}</div>
                </div>
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    onClick={() => handleOpenMutations(acc)}
                    className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                    title="Lihat Riwayat Mutasi"
                  >
                    <Eye className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => handleEditAccount(acc)}
                    className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                    title="Edit Akun"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => handleDeleteAccount(acc)}
                    className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                    title="Hapus Akun"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {showAccountModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowAccountModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <Wallet className="w-5 h-5 text-blue-500" /> {editingAccountId ? 'Edit Akun Kas/Bank' : 'Tambah Akun Kas/Bank'}
            </h3>

            <form onSubmit={handleAccountSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Nama Akun</label>
                <input
                  type="text" required placeholder="Contoh: Kas Kecil Kantor / BCA Operasional"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={accountForm.name}
                  onChange={e => setAccountForm({ ...accountForm, name: e.target.value })}
                />
              </div>

              <div>
                <label className="block mb-1 font-medium">Milik PT</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={accountForm.entity}
                  onChange={e => setAccountForm({ ...accountForm, entity: e.target.value })}
                >
                  <option value="WHINDO">{ENTITY_LABEL.WHINDO}</option>
                  <option value="WHINTER">{ENTITY_LABEL.WHINTER}</option>
                </select>
              </div>

              <div>
                <label className="block mb-1 font-medium">Jenis Akun</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={accountForm.type}
                  onChange={e => setAccountForm({ ...accountForm, type: e.target.value })}
                >
                  <option value="Kas">Kas (Cash)</option>
                  <option value="Bank">Bank</option>
                </select>
              </div>

              {accountForm.type === 'Bank' && (
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block mb-1 font-medium">Nama Bank</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={accountForm.bankName}
                      onChange={e => setAccountForm({ ...accountForm, bankName: e.target.value })}
                    >
                      {BANK_LIST.map(b => <option key={b} value={b}>{b}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">No. Rekening</label>
                    <input
                      type="text" placeholder="1234567890"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={accountForm.accountNumber}
                      onChange={e => setAccountForm({ ...accountForm, accountNumber: e.target.value })}
                    />
                  </div>
                  {accountForm.bankName === 'Bank Lainnya' && (
                    <div className="col-span-2">
                      <label className="block mb-1 font-medium">Nama Bank Lainnya</label>
                      <input
                        type="text" placeholder="Ketik nama banknya"
                        className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                        value={accountForm.customBankName}
                        onChange={e => setAccountForm({ ...accountForm, customBankName: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              )}

              {!editingAccountId && (
                <div>
                  <label className="block mb-1 font-medium">Saldo Awal (Rp)</label>
                  <input
                    type="number" placeholder="0"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={accountForm.openingBalance}
                    onChange={e => setAccountForm({ ...accountForm, openingBalance: e.target.value })}
                  />
                  <p className="text-[0.6875rem] mt-1 opacity-70">Saldo yang udah ada di akun ini SEBELUM mulai dicatat di sistem (boleh dikosongin/0 kalau mulai dari nol).</p>
                </div>
              )}
              {editingAccountId && (
                <p className="text-[0.6875rem] opacity-70">Saldo berjalan akun ini cuma berubah otomatis lewat transaksi (setoran/bayar vendor/dll), nggak bisa diubah manual dari sini.</p>
              )}

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowAccountModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg font-medium">
                  Simpan Akun
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showTransferModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto relative`}>
            <div className={`p-5 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} flex justify-between items-start gap-4`}>
              <div>
                <h3 className={`text-lg font-bold ${styles.textTitle}`}>Pindah Dana</h3>
                <p className={`text-xs ${styles.textSub} mt-1`}>Pindahkan dana antar rekening Kas/Bank perusahaan.</p>
              </div>
              <button onClick={() => setShowTransferModal(false)} className={`p-1.5 ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'} rounded-lg`}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleTransferSubmit} className="p-5 space-y-4 text-sm">
              <div>
                <label className="block mb-1 font-medium text-xs">Dari Rekening</label>
                <select
                  required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={transferForm.fromId}
                  onChange={e => setTransferForm({ ...transferForm, fromId: e.target.value, toId: transferForm.toId === e.target.value ? '' : transferForm.toId })}
                >
                  <option value="">- Pilih rekening asal -</option>
                  {financialAccounts.map(a => (
                    <option key={a.id} value={a.id}>{a.name} (saldo {formatRp(a.balance)})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block mb-1 font-medium text-xs">Ke Rekening</label>
                <select
                  required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={transferForm.toId}
                  onChange={e => setTransferForm({ ...transferForm, toId: e.target.value })}
                >
                  <option value="">- Pilih rekening tujuan -</option>
                  {financialAccounts.filter(a => a.id !== transferForm.fromId).map(a => (
                    <option key={a.id} value={a.id}>{a.name} (saldo {formatRp(a.balance)})</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block mb-1 font-medium text-xs">Nominal (Rp)</label>
                  <input
                    type="number" min="1" inputMode="numeric" required placeholder="0"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={transferForm.amount}
                    onChange={e => setTransferForm({ ...transferForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium text-xs">Biaya Admin (Rp)</label>
                  <input
                    type="number" min="0" inputMode="numeric" placeholder="0"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={transferForm.adminFee}
                    onChange={e => setTransferForm({ ...transferForm, adminFee: e.target.value })}
                  />
                </div>
              </div>
              <p className="text-[0.6875rem] opacity-70 -mt-2">Biaya admin opsional. Kalau diisi, otomatis dicatat sebagai Biaya Administrasi Bank dan memotong rekening asal.</p>
              <div>
                <label className="block mb-1 font-medium text-xs">Tanggal</label>
                <DateFieldID
                  value={transferForm.date}
                  onChange={(val) => setTransferForm({ ...transferForm, date: val })}
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                />
              </div>
              <div>
                <label className="block mb-1 font-medium text-xs">Catatan (opsional)</label>
                <input
                  type="text" placeholder="cth: Pindah ke rekening operasional"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={transferForm.notes}
                  onChange={e => setTransferForm({ ...transferForm, notes: e.target.value })}
                />
              </div>
              {(() => {
                const amt = Math.round(Number(transferForm.amount) || 0);
                const fee = Math.round(Number(transferForm.adminFee) || 0);
                if (amt <= 0) return null;
                return (
                  <div className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-1`}>
                    <div className="flex justify-between"><span className={styles.textSub}>Keluar dari rekening asal</span><span className="font-semibold text-rose-500">{formatRp(amt + fee)}</span></div>
                    <div className="flex justify-between"><span className={styles.textSub}>Masuk ke rekening tujuan</span><span className="font-semibold text-emerald-500">{formatRp(amt)}</span></div>
                  </div>
                );
              })()}
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowTransferModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={savingTransfer} className="px-4 py-2 bg-brand-600 hover:bg-brand-500 text-white rounded-lg font-medium disabled:opacity-60">
                  {savingTransfer ? 'Memproses...' : 'Pindahkan Dana'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showMutationsModal && mutationAccount && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-4xl max-h-[90vh] flex flex-col relative`}>
            <div className={`p-6 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} flex justify-between items-start gap-4`}>
              <div>
                <h3 className={`text-lg font-bold ${styles.textTitle}`}>Riwayat Mutasi — {mutationAccount.name}</h3>
                <p className={`text-xs ${styles.textSub} mt-1`}>
                  Saldo Awal: Rp {Number(mutationAccount.openingBalance || 0).toLocaleString('id-ID')} · Saldo Sekarang: Rp {Number(mutationAccount.balance || 0).toLocaleString('id-ID')}
                </p>
              </div>
              <button onClick={() => setShowMutationsModal(false)} className={`p-1.5 ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'} rounded-lg`}>
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 pb-3 flex flex-wrap items-end gap-3">
              <div>
                <label className={`block text-[0.6875rem] font-medium mb-1 ${styles.textSub}`}>Dari Tanggal</label>
                <DateFieldID
                  value={mutationDateFrom}
                  onChange={(val) => setMutationDateFrom(val)}
                  className={`text-xs px-3 py-2 rounded-lg border w-[120px] ${isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-300'}`}
                />
              </div>
              <div>
                <label className={`block text-[0.6875rem] font-medium mb-1 ${styles.textSub}`}>Sampai Tanggal</label>
                <DateFieldID
                  value={mutationDateTo}
                  onChange={(val) => setMutationDateTo(val)}
                  className={`text-xs px-3 py-2 rounded-lg border w-[120px] ${isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-300'}`}
                />
              </div>
              {(mutationDateFrom || mutationDateTo) && (
                <button
                  onClick={() => { setMutationDateFrom(''); setMutationDateTo(''); }}
                  className={`text-xs px-3 py-2 rounded-lg ${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
                >
                  Reset Filter
                </button>
              )}
              <button
                onClick={handleExportMutations}
                className="ml-auto flex items-center gap-2 bg-brand-600 hover:bg-brand-500 text-white px-3.5 py-2 rounded-lg text-xs font-medium transition-all"
              >
                <Download className="w-4 h-4" /> Export CSV
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 pb-6">
              <div className={`${isDark ? 'border-slate-800' : 'border-slate-200'} border rounded-xl overflow-hidden`}>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'} sticky top-0`}>
                      <tr>
                        <th className="p-3">Tanggal</th>
                        <th className="p-3">Keterangan</th>
                        <th className="p-3">Referensi</th>
                        <th className="p-3 text-right">Masuk</th>
                        <th className="p-3 text-right">Keluar</th>
                        <th className="p-3 text-right">Saldo</th>
                        <th className="p-3 text-center">Status Rekon</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {mutationLoading ? (
                        <tr><td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>Memuat riwayat mutasi...</td></tr>
                      ) : getFilteredMutationRows().length === 0 ? (
                        <tr><td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>Belum ada mutasi pada rentang tanggal ini.</td></tr>
                      ) : (
                        getFilteredMutationRows().map(r => (
                          <tr key={r.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                            <td className={`p-3 whitespace-nowrap ${styles.textSub}`}>{formatDateDDMMYYYY(r.createdAt)}</td>
                            <td className={`p-3 ${styles.textTitle}`}>
                              {r.description || '-'}
                              {r.source === 'fund_transfer' && canTransfer && (
                                <button
                                  type="button"
                                  onClick={() => handleCancelTransfer(r.sourceDocId)}
                                  disabled={cancelingTransferId === r.sourceDocId}
                                  className="block mt-1 text-[0.6875rem] font-semibold text-rose-500 hover:underline disabled:opacity-50"
                                >
                                  {cancelingTransferId === r.sourceDocId ? 'Membatalkan...' : 'Batalkan pindah dana'}
                                </button>
                              )}
                            </td>
                            <td className={`p-3 ${styles.textSub}`}>{r.reference || '-'}</td>
                            <td className="p-3 text-right font-medium text-emerald-500">{r.type === 'in' ? `Rp ${Number(r.amount).toLocaleString('id-ID')}` : '-'}</td>
                            <td className="p-3 text-right font-medium text-rose-500">{r.type === 'out' ? `Rp ${Number(r.amount).toLocaleString('id-ID')}` : '-'}</td>
                            <td className={`p-3 text-right font-bold ${styles.textTitle}`}>Rp {Number(r.balanceAfter).toLocaleString('id-ID')}</td>
                            <td className="p-3 text-center">
                              <span className={`inline-block px-2 py-0.5 rounded-full text-[0.6875rem] font-bold whitespace-nowrap ${
                                r.reconciled ? 'bg-emerald-500/15 text-emerald-500' : 'bg-amber-500/15 text-amber-500'
                              }`}>
                                {r.reconciled ? 'Sudah Rekon' : 'Belum Rekon'}
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="md:hidden space-y-3 p-3">
                  {mutationLoading ? (
                    <p className={`p-8 text-center text-xs ${styles.textSub}`}>Memuat riwayat mutasi...</p>
                  ) : getFilteredMutationRows().length === 0 ? (
                    <p className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada mutasi pada rentang tanggal ini.</p>
                  ) : (
                    getFilteredMutationRows().map(r => (
                      <div key={r.id} className={`${styles.innerBg} border rounded-lg p-3 text-xs space-y-2`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className={`font-semibold ${styles.textTitle}`}>{formatDateDDMMYYYY(r.createdAt)}</span>
                          <span className={`inline-block px-2 py-0.5 rounded-full text-[0.6875rem] font-bold whitespace-nowrap ${
                            r.reconciled ? 'bg-emerald-500/15 text-emerald-500' : 'bg-amber-500/15 text-amber-500'
                          }`}>
                            {r.reconciled ? 'Sudah Rekon' : 'Belum Rekon'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Keterangan</span>
                          <div className={styles.textTitle}>{r.description || '-'}</div>
                          {r.source === 'fund_transfer' && canTransfer && (
                            <button
                              type="button"
                              onClick={() => handleCancelTransfer(r.sourceDocId)}
                              disabled={cancelingTransferId === r.sourceDocId}
                              className="mt-1 text-[0.6875rem] font-semibold text-rose-500 hover:underline disabled:opacity-50"
                            >
                              {cancelingTransferId === r.sourceDocId ? 'Membatalkan...' : 'Batalkan pindah dana'}
                            </button>
                          )}
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Referensi</span>
                          <div className={styles.textSub}>{r.reference || '-'}</div>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Masuk</span>
                          <div className="font-medium text-emerald-500">{r.type === 'in' ? `Rp ${Number(r.amount).toLocaleString('id-ID')}` : '-'}</div>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Keluar</span>
                          <div className="font-medium text-rose-500">{r.type === 'out' ? `Rp ${Number(r.amount).toLocaleString('id-ID')}` : '-'}</div>
                        </div>
                        <div>
                          <span className="text-[0.6875rem] opacity-60 uppercase">Saldo</span>
                          <div className={`font-bold ${styles.textTitle}`}>Rp {Number(r.balanceAfter).toLocaleString('id-ID')}</div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
