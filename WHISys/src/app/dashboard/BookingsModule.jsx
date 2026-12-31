'use client';

import React, { useState, useEffect, useRef } from 'react';
import { db, auth } from '@/lib/firebase';
import { collection, addDoc, getDocs, doc, updateDoc, deleteDoc, getDoc, setDoc, query, where, increment, runTransaction, writeBatch, deleteField } from 'firebase/firestore';
import { BookOpen, Plus, Search, CheckCircle, Clock, X, Edit, Trash2, Wallet, History, Printer, FileCheck, Check, AlertCircle, MessageSquare, Ban, RotateCcw, DoorOpen, Wand2, Filter, MoreHorizontal, Star, UserPlus, Eye, Link2, Upload, Loader2 } from 'lucide-react';
import { validateUploadFile, uploadDocumentFile, ALLOWED_UPLOAD_TYPES } from '@/lib/documentUpload';
import { logActivity } from '../../lib/activityLog';
import { calculatePPN, addPPN, splitGroupPPN, deriveGroupDppList, isPpnExemptType, isBookingPpnExempt } from '../../lib/ppn';
import { basePriceForRoom } from '../../lib/roomPricing';
import { postSystemChat } from '../../lib/chat';
import { TRANSFER_TO_GROUP_METHOD, planGroupCancelTransfer, splitRefundByPaid } from '../../lib/groupCancelTransfer';
import { getNextCustomerCode } from '../../lib/customerCode';
import { postBookingCreated, postIncomePayment, postDepositTopup, postExcessToDeposit, postBookingCancelRefund, postJournalEntry, deleteJournalEntriesBySource, deleteAllJournalEntriesForBooking, resyncBookingCreatedJournalDate, ACC } from '../../lib/journal';
import SearchableSelect from '@/components/SearchableSelect';
import DateFieldID from '@/components/DateFieldID';
import Drawer from '@/components/Drawer';
import ManifestImportModal from './ManifestImportModal';
import CrmOrdersPanel, { openCrmProof } from './CrmOrdersPanel';
import UmrohDataModal from '@/components/umroh/UmrohDataModal';
import { companyProfileForBooking, legalLineOf, entityOfBooking, entityForNewBooking } from '../../lib/companyEntity';
import { accountEntityMismatchMessage, entityOfAccount, groupAccountsByEntity } from '../../lib/entityLedger';
import { isUmrohHajiType, isHajiType, umrohInfoStatus } from '../../lib/umrohInfo';
import { BookingsFilterBar, BookingsInsightsPanel, BookingsPager, PAGE_SIZES, docMatches, groupDocCounts } from './BookingsInsights';

// Firestore where(..., 'in', [...]) cuma dukung maks 30 nilai sekaligus —
// buat query yang array-nya bisa aja lebih dari itu (grup rombongan gede),
// dipecah dulu jadi beberapa potongan @<=30, query per potongan, terus hasil
// docs-nya digabung balik jadi 1 array. Grup travel normal jarang >30 pax,
// tapi dipasang biar nggak diam-diam skip/nge-throw kalau suatu saat kejadian.
const chunkArray = (arr, size = 30) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

// Error khusus yang dilempar reserveQuota (lihat di dalam komponen) — dibedain
// dari error lain (mis. gagal koneksi) biar pesan alert-nya bisa spesifik
// nyebut sisa seat aktualnya (this.remaining), bukan cuma "gagal menyimpan".
class InsufficientQuotaError extends Error {
  constructor(remaining) {
    super(`INSUFFICIENT_QUOTA:${remaining}`);
    this.name = 'InsufficientQuotaError';
    this.remaining = remaining;
  }
}

// Daftar baku pilihan "Sumber Lead" — dari mana calon jamaah awalnya kenal
// WHI, dipakai TC/Sales pas registrasi booking. "Lainnya" mancing input teks
// bebas (formData.leadSourceOther) buat sumber yang belum ada di daftar,
// biar tetap kecatet tanpa perlu ubah kode tiap kali ada kanal baru.
const LEAD_SOURCE_OPTIONS = [
  'Ads',
  'Alumni',
  'Pameran',
  'War Group WA',
  'Konsorsium',
  'Reseller/Mitra',
  'Referral / Rekomendasi',
  'Website',
  'Lead Lama',
  'Lainnya'
];

// Resolve pilihan dropdown Sumber Lead (+ teks bebas kalau "Lainnya") jadi 1
// string flat yang disimpan ke field `leadSource` booking — biar laporan
// tinggal group-by 1 field, nggak perlu tau soal "Lainnya" + field lain lagi.
const resolveLeadSource = (fd) => {
  if (!fd) return '';
  if (fd.leadSource === 'Lainnya') return (fd.leadSourceOther || '').trim();
  return fd.leadSource || '';
};

const formatDateDDMMYYYY = (dateString) => {
  if (!dateString || dateString === '-') return '-';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return dateString;
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
};

// Nama bulan Indonesia, dipakai buat format tanggal+jam "Waktu Transaksi" di ringkasan grup
const MONTHS_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const formatDateTimeID = (dateString) => {
  if (!dateString) return '-';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return '-';
  const day = date.getDate();
  const month = MONTHS_ID[date.getMonth()];
  const year = date.getFullYear();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${day} ${month} ${year}, ${hh}:${mm}`;
};

// Format persentase gaya Indonesia (koma desimal), mis. 16,70%
const formatPercentID = (value) => {
  const num = isFinite(value) ? value : 0;
  return `${num.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
};

// Geser sebuah tanggal (ISO string / Date) sejumlah hari (boleh negatif),
// hasilnya string ISO 'YYYY-MM-DD' — dipakai buat hitung due date invoice.
const shiftDateByDays = (dateInput, days) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};

// Due Date Pelunasan = H-40 sebelum tanggal keberangkatan.
const getDueDatePelunasan = (booking) => (booking?.pelunasanPaid ? null : shiftDateByDays(booking?.departureDate, -40));

// Due Date DP 2 = H+30 setelah DP pertama. DP pertama dianggap sama
// dengan tanggal booking ini pertama kali dicatat (createdAt booking selalu
// diisi dari tanggal setoran DP awal, lihat komentar di alur handleSubmit).
// Hilang kalau sudah ada setoran tahap DP 2 / Pelunasan (booking.dp2Paid).
const getDueDateDP2 = (booking) => (booking?.dp2Paid ? null : shiftDateByDays(booking?.createdAt, 30));

// Tahap Pembayaran per setoran (payments_income.paymentStage).
const PAYMENT_STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];

// payments = array dokumen payments_income untuk SATU booking. Setoran lama
// yang belum punya paymentStage dikasih tahap berdasarkan urutan kronologis
// (createdAt naik): 1 = DP Awal, 2 = DP 2, 3+ = Pelunasan.
const resolveEffectiveStages = (payments) => {
  const sorted = [...(payments || [])].filter(p => !p?.isDepositConversion).sort((a, b) => String(a?.createdAt || '').localeCompare(String(b?.createdAt || '')));
  return sorted.map((payment, idx) => ({
    payment,
    stage: PAYMENT_STAGES.includes(payment?.paymentStage)
      ? payment.paymentStage
      : (idx === 0 ? 'DP Awal' : idx === 1 ? 'DP 2' : 'Pelunasan'),
  }));
};

const computeStageFlags = (payments) => {
  const eff = resolveEffectiveStages(payments);
  return {
    dp2Paid: eff.some(e => e.stage === 'DP 2' || e.stage === 'Pelunasan'),
    pelunasanPaid: eff.some(e => e.stage === 'Pelunasan'),
  };
};

// Item grup yang masih aktif (status kosong/'active') — dipakai buat flag
// ringkasan grup (DP 2/Pelunasan); fallback ke semua item kalau nggak ada yang aktif.
const groupActiveItems = (group) => {
  const all = group?.items || [];
  const act = all.filter(i => (i.status || 'active') === 'active');
  return act.length ? act : all;
};

// Saran tahap untuk setoran BARU.
const suggestPaymentStage = ({ totalAmount, totalPaid, dp2Paid, amount }) => {
  const paid = Number(totalPaid) || 0;
  if (paid <= 0) return 'DP Awal';
  const remaining = (Number(totalAmount) || 0) - paid;
  const amt = Number(amount) || 0;
  if (remaining <= 0) return 'Pelunasan'; // sudah lunas (paid > 0) -> setoran berikutnya otomatis Pelunasan
  if (amt > 0 && remaining > 0 && amt >= remaining) return 'Pelunasan';
  return dp2Paid ? 'Pelunasan' : 'DP 2';
};

// true kalau tanggal due date (ISO 'YYYY-MM-DD') sudah lewat hari ini.
const isOverdue = (dueDateStr) => {
  if (!dueDateStr) return false;
  return dueDateStr < new Date().toISOString().slice(0, 10);
};

// Bungkus 1 baris "transaksi" hasil gabungan sejumlah dokumen payments_income
// (bisa 1 dokumen doang / beberapa dokumen hasil split ke banyak pax).
const buildTransactionRow = (docs, isFallbackMerge) => {
  const totalAmount = docs.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
  const first = docs[0];
  const isMerged = docs.length > 1;
  let notes = first.notes || '';
  if (isMerged) {
    notes = `${notes} (Dibagi ke ${docs.length} peserta)`;
    if (isFallbackMerge) notes += ' (digabung otomatis, estimasi)';
  }
  return {
    key: isMerged ? `merged_${docs.map(d => d.id).join('_')}` : first.id,
    docs,
    isMerged,
    amount: totalAmount,
    paymentMethod: first.paymentMethod,
    accountName: first.accountName || '',
    notes,
    createdAt: first.createdAt
  };
};

// Gabungkan seluruh payments_income yang keambil (lintas semua peserta dalam 1
// grup) jadi baris TRANSAKSI seperti yang aslinya dialami staff yang nyetor —
// bukan per-pax hasil split. Dokumen yang share `groupTransactionId` yang sama
// digabung sebagai 1 transaksi (akurat — field ini ditulis pas app benar-benar
// nge-split 1 setoran jadi beberapa dokumen). Buat data lama sebelum field ini
// ada (`groupTransactionId` kosong), dicoba fallback heuristik: dokumen yang
// metode & catatannya sama PERSIS dan createdAt-nya jatuh di menit yang sama
// dianggap 1 transaksi juga — tapi ini cuma tebakan (nggak ada bukti pasti),
// makanya ditandai jelas "(digabung otomatis, estimasi)" di catatannya.
const buildMergedGroupTransactions = (paymentsFlat) => {
  const withGtx = paymentsFlat.filter(p => p.groupTransactionId);
  const withoutGtx = paymentsFlat.filter(p => !p.groupTransactionId);

  const rows = [];

  // 1. Gabungan AKURAT — sama groupTransactionId
  const gtxMap = {};
  withGtx.forEach(p => {
    if (!gtxMap[p.groupTransactionId]) gtxMap[p.groupTransactionId] = [];
    gtxMap[p.groupTransactionId].push(p);
  });
  Object.values(gtxMap).forEach(docs => rows.push(buildTransactionRow(docs, false)));

  // 2. Fallback heuristik buat data lama tanpa groupTransactionId — sama
  // metode+catatan persis & createdAt di menit yang sama (slice 0,16 dari ISO
  // string) dianggap 1 transaksi. Kalau cuma ketemu 1 dokumen yang cocok
  // (nggak ada pasangannya), tetap ditampilkan berdiri sendiri sebagai
  // transaksi tunggal biasa — nggak dipaksa gabung.
  const fallbackMap = {};
  withoutGtx.forEach(p => {
    const key = `${p.paymentMethod || ''}||${p.notes || ''}||${(p.createdAt || '').slice(0, 16)}`;
    if (!fallbackMap[key]) fallbackMap[key] = [];
    fallbackMap[key].push(p);
  });
  Object.values(fallbackMap).forEach(docs => {
    if (docs.length >= 2) {
      rows.push(buildTransactionRow(docs, true));
    } else {
      docs.forEach(p => rows.push(buildTransactionRow([p], false)));
    }
  });

  return rows.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
};

// Bagi rata 1 nominal FLAT (biaya visa/tipping/diskon per kode booking, bukan
// per pax) ke N booking dalam 1 grup — sisa pembagian jatuh ke pax pertama,
// pola sama persis dengan pembagian setoran pembayaran. Dipakai biar jumlah
// totalAmount seluruh pax di grup tetap match sama total harga keseluruhan
// pemesanan pas dijumlah balik di ringkasan/invoice.
const splitFlatAmount = (amount, count) => {
  if (!count || count <= 0) return [];
  const baseShare = Math.floor(amount / count);
  const remainder = amount - (baseShare * count);
  return Array.from({ length: count }, (_, i) => baseShare + (i === 0 ? remainder : 0));
};

// Gabungkan balik daftar Biaya Tambahan / Potongan Harga dari seluruh booking
// dalam 1 grup jadi 1 daftar flat lagi — tiap booking nyimpen porsi hasil
// split-nya sendiri (array of {id, name, amount, notes}), dicocokkan lewat
// `id` yang sama biar nominalnya kejumlah balik ke nilai flat aslinya waktu
// mau ditampilkan/diedit ulang (mis. buka modal Edit Grup).
const mergeExtraLists = (items, key) => {
  const map = {};
  const order = [];
  (items || []).forEach(b => {
    (b[key] || []).forEach(entry => {
      if (!map[entry.id]) {
        map[entry.id] = { id: entry.id, name: entry.name || '', notes: entry.notes || '', amount: 0 };
        order.push(entry.id);
      }
      map[entry.id].amount += Number(entry.amount) || 0;
    });
  });
  return order.map(id => map[id]);
};

// Kapasitas orang per tipe kamar (dipakai untuk Rooming List)
const DEFAULT_ROOM_CAPACITY = { Quint: 5, Quad: 4, Triple: 3, Double: 2 };

// Baca Tanggal Lahir (& jenis kelamin) dari 16 digit NIK KTP — dipakai di
// SEMUA form "tambah jamaah cepat" (Pemesan Baru / Peserta Baru) di modul
// ini, biar staf nggak perlu ngetik ulang Tanggal Lahir kalau NIK-nya udah
// diisi. Formatnya: digit ke-7—8 = tanggal lahir (perempuan +40), digit
// ke-9—10 = bulan, digit ke-11—12 = 2 digit terakhir tahun lahir.
//
// PENTING: ini cuma DEFAULT/BANTUAN — field Tanggal Lahir di form tetap
// bisa diisi/dikoreksi manual (misal NIK-nya nggak lengkap/salah ketik,
// atau emang jamaah belum punya NIK). Login Portal Jamaah WAJIB Tanggal
// Lahir cocok, jadi field ini yang bikin fitur itu jalan buat jamaah baru.
const deriveBirthInfoFromNik = (nik) => {
  const digits = String(nik || '').replace(/\D/g, '');
  if (digits.length !== 16) return null;

  let tanggal = parseInt(digits.slice(6, 8), 10);
  const bulan = parseInt(digits.slice(8, 10), 10);
  const tahun2Digit = parseInt(digits.slice(10, 12), 10);
  if (Number.isNaN(tanggal) || Number.isNaN(bulan) || Number.isNaN(tahun2Digit)) return null;

  let gender = 'L';
  if (tanggal > 40) {
    tanggal -= 40;
    gender = 'P';
  }
  if (tanggal < 1 || tanggal > 31 || bulan < 1 || bulan > 12) return null;

  // NIK cuma nyimpen 2 digit tahun — asumsikan orang yang masih aktif
  // ngurus dokumen umroh/travel nggak ada yang lahir di atas ~100 tahun
  // lalu, jadi kalau 2 digitnya lebih besar dari 2 digit tahun sekarang,
  // anggap kelahiran 19xx, selain itu 20xx.
  const currentYear2Digit = new Date().getFullYear() % 100;
  const abad = tahun2Digit > currentYear2Digit ? 1900 : 2000;
  const tahun = abad + tahun2Digit;

  const mm = String(bulan).padStart(2, '0');
  const dd = String(tanggal).padStart(2, '0');
  return { birthDate: `${tahun}-${mm}-${dd}`, gender };
};

// Daftar Dokumen Persyaratan Standard Travel (8 Dokumen)
const REQUIRED_DOCUMENTS = [
  { key: 'passport', label: 'Paspor Asli (Min. 6 Bln)' },
  { key: 'ktp_foto', label: 'Fotocopy KTP & Pasfoto 4x6' },
  { key: 'family_cert', label: 'Buku Nikah / Akta Lahir / KK' },
  { key: 'sponsor_letter', label: 'Surat Sponsor' },
  { key: 'bank_statement', label: 'Rekening Koran / Referensi Bank' },
  { key: 'vaccine_cert', label: 'Sertifikat Vaksin Meningitis' },
  { key: 'visa', label: 'Visa Umrah / Tour Issued' },
  { key: 'ticket', label: 'Tiket Pesawat (Penerbitan Issued)' }
];

export default function BookingsModule({ targetBookingId, theme = 'dark', userRole = '', currentUser = null, onOpenJamaah = null }) {
  // Sinkron sama Firestore Rules: cuma Finance & Super Admin yang boleh edit/hapus
  // riwayat setoran yang udah tercatat. Semua staf tetap boleh lihat & catat DP baru.
  const roleLower = (userRole || '').toLowerCase();
  const isSales = roleLower === 'sales';
  const isOperational = roleLower === 'operational';
  const canManagePayments = roleLower.includes('super') || roleLower === 'admin' || roleLower === 'finance';
  // Edit Booking (data penuh: identitas, room/bus, biaya tambahan/diskon,
  // closing source, dst) SEKARANG dibuka juga buat TC/Sales (Operational &
  // Sales), nggak lagi eksklusif Finance/Super Admin (23 Sep 2026 — request
  // user: "bolehkan saja TC/Sales untuk edit bookingannya", sekaligus
  // ngegantiin tombol "Tambah Peserta" yang terpisah, karena sekarang nambah
  // peserta udah bisa langsung lewat form Edit Booking ini).
  //
  // Yang TETAP dikunci ke Finance & Super Admin doang (bukan bagian dari
  // "edit data booking", tapi soal UANG/keputusan finansial & aksi yang
  // nggak bisa dibalik): Setoran Grup/Tambahan, Batalkan & Refund, Hapus
  // Booking, Reschedule, dan Koreksi Tanggal Transaksi — lihat
  // `canManagePayments` yang masih dipakai apa adanya buat semua itu.
  const canManageBookings = canManagePayments || isSales || isOperational;
  // Reschedule tetap dibatasin ke Finance & Super Admin doang — Operational
  // & Sales nggak boleh (ganti paket butuh penyesuaian kuota & berpotensi
  // "reschedule gratis" kalau dibuka bebas).
  const canReschedule = canManagePayments;
  // Nyatet setoran DP awal boleh semua staf yang login — Operational sering
  // yang input booking + DP awal jamaah di lapangan, baru setoran berikutnya
  // dilanjutin tim Finance lewat Edit Booking (yang emang udah dibatasin
  // Finance & Super Admin doang di atas).
  const canRecordPayment = true;

  // `canAddParticipant` sekarang otomatis sama nilainya kayak canManageBookings
  // di semua role yang ada (Edit Booking udah kebuka buat TC/Sales juga di
  // atas), tapi tetap dipertahankan sebagai flag terpisah (dipakai di
  // `canEditOwnGroup` & handleAddPaxToGroup) biar kalau nanti ada role baru
  // yang cuma boleh nambah peserta tanpa akses Edit Booking penuh, tinggal
  // dipisah lagi di sini tanpa bongkar logic di tempat lain.
  //
  // CATATAN: sebelumnya ini dibatasin cuma ke grup yang staff itu SENDIRI
  // yang bikin (dicek dari createdByUid, fallback cocokkan nama closingSourceName).
  // Itu keliatan bagus di atas kertas, tapi di lapangan rawan false-negative:
  // dokumen akun staf lama kadang nggak punya field `uid` lengkap, dan nama
  // "Sumber Closing" hasil pilihan dropdown Data Master TC/Sales sering beda
  // ejaan dikit sama nama akun login mereka sendiri — akibatnya tombolnya
  // nggak muncul sama sekali walau itu booking mereka sendiri (dilaporin
  // user 11 Sep 2026). Karena bikin booking BARU & registrasi grup baru
  // emang udah kebuka bebas buat semua staf login dari awal (lihat
  // Firestore Rules `bookings`: create dibuka ke isLoggedIn()), nambah 1
  // peserta ke grup yang UDAH ada itu resikonya sepadan — jadi dibuka ke
  // SEMUA Sales/Operational buat grup MANAPUN, nggak lagi digembok
  // kepemilikan. Yang tetap digembok ketat cuma Edit Booking PENUH
  // (harga/paket/biaya tambahan) — itu tetap Finance/Super Admin doang.
  const canAddParticipant = canManageBookings || isSales || isOperational;
  const canEditOwnGroup = (group) => {
    if (!canAddParticipant) return false;
    if (!group || !Array.isArray(group.items) || group.items.length === 0) return false;
    return true;
  };

  const isDark = theme === 'dark';

  const styles = {
    cardBg: isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm',
    innerBg: isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200',
    tableHeaderBg: isDark ? 'bg-slate-800/60 text-slate-400' : 'bg-slate-100 text-slate-500',
    textTitle: isDark ? 'text-white' : 'text-slate-900',
    textSub: isDark ? 'text-slate-400' : 'text-slate-500',
    tableRowBorder: isDark ? 'divide-slate-800/60' : 'divide-slate-200',
    inputBg: isDark ? 'bg-slate-950 text-slate-200 border-slate-800' : 'bg-white text-slate-800 border-slate-300',
  };

  const [bookings, setBookings] = useState([]);
  const [packagesList, setPackagesList] = useState([]);
  const [jamaahList, setJamaahList] = useState([]);
  const [financialAccounts, setFinancialAccounts] = useState([]);
  // Rekening beda PT dengan booking-nya → minta konfirmasi (30 Des 2026).
  const confirmAccountEntity = (bookingEntity, accountId) => {
    const msg = accountEntityMismatchMessage(bookingEntity, financialAccounts.find(a => a.id === accountId));
    return !msg || window.confirm(msg);
  };
  // Daftar metode EDC/QRIS terdaftar (dikelola dari Pengaturan) — dipakai buat
  // dropdown metode pembayaran & potongan MDR otomatis, lihat findEdcMethod.
  const [edcMethods, setEdcMethods] = useState([]);
  // Daftar TC/Sales internal (Data Master TC/Sales di modul Jamaah) & Mitra/Agen
  // eksternal (modul Mitra & Agen) — dipakai buat dropdown "Sumber Closing"
  // pas registrasi booking, biar kecatat dari TC siapa/mitra mana closing-nya.
  const [tcList, setTcList] = useState([]);
  const [partnersList, setPartnersList] = useState([]);
  const [loading, setLoading] = useState(true);
  
  // State Profil Perusahaan dari Settings
  const [companyInfo, setCompanyInfo] = useState(null);
  // Seluruh dokumen settings/company_profile: `company` (WHINTER) + `companyWhindo` (WHINDO, mulai 1 Jan 2027).
  const [companySettings, setCompanySettings] = useState(null);

  const [showModal, setShowModal] = useState(false);
  const [confirmDiscardBk, setConfirmDiscardBk] = useState(false);
  const initialBookingFormRef = useRef(null);
  const editOpenTokenRef = useRef(0);
  const [editingBookingId, setEditingBookingId] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  // Guard anti double-submit — cegah tap ganda (koneksi lambat) bikin
  // booking/jamaah kedobel saat handleSubmit masih berjalan.
  const [isSavingBooking, setIsSavingBooking] = useState(false);
  // Lock submit KHUSUS buat "Edit Grup" — nyusul ditambahin setelah ketauan
  // penyebab jurnal booking_edit_adjustment numpuk berkali-kali dgn nominal
  // sama persis (kasus GRP-606826, 16 Sep 2026): tombol Simpan di modal ini
  // dulu nggak punya pengaman apa-apa (beda sama tombol Simpan booking baru
  // yang udah pakai isSavingBooking), jadi 2x klik/klik pas lemot bisa bikin
  // handleGroupEditSubmit kepanggil 2x bareng — masing2 ngitung "selisih
  // koreksi" dari snapshot data yang SAMA (groupEditTarget.items, belum
  // ke-refresh), jadi masing2 posting jurnal koreksinya sendiri2 & numpuk.
  const [isSavingGroupEdit, setIsSavingGroupEdit] = useState(false);
  // Lock submit "Catat Setoran Grup" — dulu nggak ada pengaman sama sekali,
  // jadi klik ganda / Enter dua kali / koneksi lambat bikin setoran tercatat
  // dobel (2 kali groupTransactionId berbeda, nominal sama). Pakai ref (sinkron)
  // + state (buat disable tombol), karena state saja bisa lolos kalau dua klik
  // masuk sebelum render ulang.
  const groupPaymentLockRef = useRef(false);
  // Kunci anti dobel-submit berbasis ref (state React telat kebaca pas dobel-klik).
  const rescheduleLockRef = useRef(false);
  const groupRescheduleLockRef = useRef(false);
  const groupEditLockRef = useRef(false);
  const paymentEditLockRef = useRef(false);
  const [isSavingGroupPayment, setIsSavingGroupPayment] = useState(false);

  // State Riwayat Setoran
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [selectedBookingForHistory, setSelectedBookingForHistory] = useState(null);
  const [paymentHistory, setPaymentHistory] = useState([]);
  // Tanggal setoran (payments_income) PALING AWAL yang udah tercatat buat
  // booking yang lagi dibuka di modal Edit — dipakai buat batasi field
  // "Tanggal Transaksi (Koreksi)" biar nggak bisa digeser ke tanggal SETELAH
  // ada setoran yang udah masuk (nggak masuk akal ada uang masuk sebelum
  // booking-nya "ada"). null kalau belum ada setoran sama sekali.
  const [editBookingMinPaymentDate, setEditBookingMinPaymentDate] = useState(null);
  const [editingPaymentId, setEditingPaymentId] = useState(null);
  // Guard double-submit + race condition di edit setoran (satuan MAUPUN
  // grup, dua-duanya pakai flag yang sama karena cuma 1 baris yang bisa
  // dalam mode edit dalam satu waktu) — dulu tombol Simpan-nya nggak
  // di-disable pas proses async jalan, double-klik bisa nerapin delta
  // saldo akun dua kali. Lihat audit "Kualitas Kode & Bug" §MEDIUM-HIGH.
  const [savingPaymentEdit, setSavingPaymentEdit] = useState(false);

  // State Monitoring Dokumen
  const [showDocModal, setShowDocModal] = useState(false);
  const [selectedBookingForDoc, setSelectedBookingForDoc] = useState(null);
  const [docChecklist, setDocChecklist] = useState({
    passport: false,
    ktp_foto: false,
    family_cert: false,
    sponsor_letter: false,
    bank_statement: false,
    vaccine_cert: false,
    visa: false,
    ticket: false
  });
  // Upload dokumen LANGSUNG dari staf (OP) — buat kasus jamaah lansia/nggak
  // paham buka Portal Jamaah sendiri. Staf pegang file fisik/foto dari
  // jamaah (lewat WA/dikasih langsung), lalu upload dari sini. Pakai jalur
  // upload yang SAMA persis kayak Portal (Google Apps Script -> Drive, lihat
  // src/lib/documentUpload.js), tapi begitu dapet link-nya, disimpen
  // langsung pakai updateDoc client SDK (staf sudah login Firebase Auth &
  // Firestore Rules udah izinin staf nulis ke 'bookings') — TIDAK lewat
  // endpoint /api/portal/documents (itu khusus sesi Portal Customer, staf
  // nggak punya & nggak butuh token portal). Jadi TIDAK ada perubahan apapun
  // ke celah akses Portal Jamaah yang udah ditutup — staf tetap wajib login
  // dashboard staf seperti biasa, cuma nambah 1 tombol upload di modal yang
  // sudah ada.
  const [docUploadingKey, setDocUploadingKey] = useState(null);
  const [docUploadError, setDocUploadError] = useState('');

  const handleStaffUploadDocument = async (docKey, file) => {
    if (!file || !selectedBookingForDoc) return;
    setDocUploadError('');

    const label = REQUIRED_DOCUMENTS.find((d) => d.key === docKey)?.label || docKey;
    const validationErr = validateUploadFile(file, label);
    if (validationErr) {
      setDocUploadError(validationErr);
      return;
    }

    setDocUploadingKey(docKey);
    try {
      const { url, fileName } = await uploadDocumentFile({
        bookingId: selectedBookingForDoc.id,
        bookingCode: selectedBookingForDoc.bookingCode || '',
        packageName: selectedBookingForDoc.packageName || '',
        departureDate: selectedBookingForDoc.departureDate || '',
        docKey,
        file,
      });

      const nextChecklist = { ...docChecklist, [docKey]: true };
      await updateDoc(doc(db, 'bookings', selectedBookingForDoc.id), {
        documents: nextChecklist,
        [`documentFiles.${docKey}`]: {
          url,
          fileName,
          uploadedAt: new Date().toISOString(),
          uploadedBy: 'staff_dashboard',
        },
        updatedAt: new Date().toISOString(),
      });

      setDocChecklist(nextChecklist);
      setSelectedBookingForDoc((prev) => prev && {
        ...prev,
        documents: nextChecklist,
        documentFiles: { ...(prev.documentFiles || {}), [docKey]: { url, fileName } },
      });
      fetchData();
    } catch (err) {
      console.error('Gagal upload dokumen dari dashboard staf:', err);
      setDocUploadError(`Gagal upload "${label}": ${err.message || 'coba lagi sebentar lagi.'}`);
    }
    setDocUploadingKey(null);
  };

  const [formData, setFormData] = useState({
    packageId: '',
    ordererId: '',
    // Daftar Peserta: array of { jamaahId: '' | '__new__' | <jamaah doc id>, newJamaah: { fullName, phone, nik, passportNumber } }.
    // Panjang list ini SELALU sama dengan paxCount (Pax 1 nggak lagi field terpisah).
    pesertaList: [{ jamaahId: '', newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' } }],
    roomType: 'Quad',
    busGroup: 'Bus 1',
    paxCount: 1,
    initialPayment: '',
    paymentMethod: 'Transfer Bank',
    paymentStage: 'DP Awal',
    // Akun Kas/Bank yang nerima setoran ini — cuma kepake kalau paymentMethod
    // BUKAN "Saldo Deposit" (itu bukan uang baru masuk kas, cuma mindahin
    // saldo titipan customer).
    accountId: '',
    paymentNotes: 'Setoran Pembayaran',
    // Tanggal setoran (bisa diubah staff kalau nyatet setoran yg telat
    // diinput) — default hari ini. Nilai awalnya di-inline (bukan panggil
    // todayDateStr()) soalnya helper itu dideklarasikan belakangan di bawah.
    paymentDate: new Date().toISOString().slice(0, 10),
    // Biaya Tambahan & Potongan Harga — masing2 daftar BEBAS (bisa nambah
    // berapa pun baris, nama & keterangan sendiri2, mis. Visa, Tipping,
    // Asuransi). Tiap baris nominalnya FLAT per 1 kode booking (bukan per
    // pax), otomatis dibagi rata ke semua peserta kalau booking-nya rombongan
    // (lihat splitFlatAmount & mergeExtraLists di atas). Bentuk tiap entry:
    // { id, name, amount, notes }.
    extraCharges: [],
    extraDiscounts: [],
    // Sumber Closing — catetan dari mana closing pemesanan ini berasal: TC/CS
    // internal (Data Master TC/Sales di modul Jamaah) atau Mitra/Agen
    // eksternal. Cuma catetan referensi buat rekap — perhitungan/pembayaran
    // komisi TC SENGAJA nggak ada di sistem (nominal komisi TC bersifat
    // rahasia). Buat Mitra/Agen, komisi aktualnya tetap diformalkan lewat
    // "Hubungkan Pemesanan ke Mitra" di modul Mitra & Agen.
    closingSourceType: '',
    closingSourceId: '',
    closingSourceName: '',
    // Sumber Lead — dari mana calon jamaah ini awalnya kenal WHI (Ads,
    // Alumni, Pameran, War Group WA, dst), BEDA sama "Sumber Closing" di
    // atas (yang nyatet TC/Mitra mana yang closing-in). Dipakai buat
    // analisa "Sumber Lead per Bulan" di menu Keuangan & Pelunasan >
    // Laporan. leadSourceOther cuma keisi kalau leadSource === 'Lainnya'.
    leadSource: '',
    leadSourceOther: '',
    transactionDate: ''
  });

  // Draft form buat nambah/edit 1 baris di tabel "Biaya Tambahan" & "Potongan
  // Harga" pada modal Registrasi/Edit Booking — dipisah dari formData karena
  // ini cuma state sementara pas lagi isi 1 baris, belum masuk ke daftar.
  const [chargeDraft, setChargeDraft] = useState({ name: '', amount: '', notes: '' });
  const [editingChargeId, setEditingChargeId] = useState(null);
  const [discountDraft, setDiscountDraft] = useState({ name: '', amount: '', notes: '' });
  const [editingDiscountId, setEditingDiscountId] = useState(null);

  // State form Pemesan (orderer) baru yang ditambahkan langsung dari modal Booking.
  // Pemesan cuma metadata booking (siapa yang mendaftarkan), bukan otomatis ikut
  // sebagai peserta/jamaah yang berangkat — makanya form-nya dipisah dari peserta.
  const [newOrdererForm, setNewOrdererForm] = useState({
    fullName: '', phone: '', nik: '', passportNumber: '', birthDate: ''
  });

  // State grup mana yang lagi dibuka detailnya di Booking & Manifest (null = tampilan ringkasan grup)
  const [activeGroupCode, setActiveGroupCode] = useState(null);

  const [paymentEditForm, setPaymentEditForm] = useState({
    amount: '',
    paymentMethod: 'Transfer Bank',
    paymentStage: 'DP Awal',
    accountId: '',
    notes: '',
    date: ''
  });

  // State Filter Tampilan (Aktif / Semua / Dibatalkan / Reschedule)
  const [viewFilter, setViewFilter] = useState('active');

  // Filter berdasarkan Jatuh Tempo (DP 2 / Pelunasan) — dipakai buat nyari
  // booking yang perlu ditagih. 'all' = nggak difilter.
  const [dueDateFilter, setDueDateFilter] = useState('all');
  // Filter lanjutan (paket + dokumen) dan panel statistik — lihat BookingsInsights.jsx
  const [packageFilter, setPackageFilter] = useState('all');
  const [docFilterKey, setDocFilterKey] = useState('all');
  const [docFilterState, setDocFilterState] = useState('missing');
  const [statsOpen, setStatsOpenRaw] = useState(true);
  useEffect(() => { try { if (localStorage.getItem('whisys_bk_stats_open') === '0') setStatsOpenRaw(false); } catch (_) { /* abaikan */ } }, []);
  const setStatsOpen = (v) => { setStatsOpenRaw(v); try { localStorage.setItem('whisys_bk_stats_open', v ? '1' : '0'); } catch (_) { /* abaikan */ } };
  // Paginasi daftar booking (daftar ratusan baris membuat halaman berat)
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeRaw] = useState(PAGE_SIZES[0]);
  useEffect(() => { try { const v = Number(localStorage.getItem('whisys_bk_page_size')); if (PAGE_SIZES.includes(v)) setPageSizeRaw(v); } catch (_) { /* abaikan */ } }, []);
  const setPageSize = (v) => { setPageSizeRaw(v); try { localStorage.setItem('whisys_bk_page_size', String(v)); } catch (_) { /* abaikan */ } };
  useEffect(() => { setPage(1); }, [searchTerm, viewFilter, dueDateFilter, packageFilter, docFilterKey, docFilterState, pageSize]);
  const goPage = (n) => { setPage(n); if (typeof window !== 'undefined') requestAnimationFrame(() => { const el = document.getElementById('bk-list-top'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }); };
  const DUE_SOON_DAYS = 7;

  // State baris mana yang lagi diperluas aksinya (kolom Aksi diminimalkan by default)
  const [expandedActionsId, setExpandedActionsId] = useState(null);

  // State Modal Batalkan / Reschedule Booking
  const [showActionModal, setShowActionModal] = useState(false);
  const [actionMode, setActionMode] = useState('cancel'); // 'cancel' | 'reschedule'
  const [selectedBookingForAction, setSelectedBookingForAction] = useState(null);
  const [cancelForm, setCancelForm] = useState({
    refundAmount: '',
    refundMethod: 'Transfer Bank',
    refundAccountId: '',
    reason: ''
  });
  const [rescheduleForm, setRescheduleForm] = useState({
    newPackageId: '',
    roomType: 'Quad',
    busGroup: 'Bus 1'
  });

  // State Modal Setoran Grup — catat 1 pembayaran buat 1 grup booking sekaligus,
  // nominalnya dibagi rata ke semua pax dalam grup (sama kayak alur DP awal pas
  // registrasi grup baru).
  const [showGroupPaymentModal, setShowGroupPaymentModal] = useState(false);
  const [groupPaymentTarget, setGroupPaymentTarget] = useState(null);
  const [groupPaymentForm, setGroupPaymentForm] = useState({
    amount: '',
    paymentMethod: 'Transfer Bank',
    paymentStage: 'DP Awal',
    accountId: '',
    notes: 'Setoran Tambahan',
    // Sama kayak formData.paymentDate — nilai awalnya di-inline (bukan
    // panggil todayDateStr()) soalnya helper itu dideklarasikan belakangan.
    date: new Date().toISOString().slice(0, 10)
  });

  // State Modal Riwayat & Setoran Pembayaran GRUP — agregator kenyamanan yang
  // nampilin riwayat setoran SEMUA peserta dalam 1 grup sekaligus (per orang
  // tetap punya subsection sendiri, nominalnya nggak digabung/dijumlah jadi 1).
  const [showGroupHistoryModal, setShowGroupHistoryModal] = useState(false);
  const [groupHistoryItems, setGroupHistoryItems] = useState([]);
  // Riwayat setoran per booking, di-keyed by bookingId: { [bookingId]: payment[] }
  const [groupHistoryPayments, setGroupHistoryPayments] = useState({});
  const [editingGroupPaymentId, setEditingGroupPaymentId] = useState(null);

  // State Modal Edit Booking GRUP — modal kecil terpisah dari modal registrasi
  // besar, cuma buat field yang emang shared ke SELURUH grup (Paket, Pemesan,
  // Tipe Kamar, Alokasi Bus). Identitas peserta TETAP cuma bisa diubah lewat
  // Edit Booking per-peserta di "Aksi Lainnya".
  const [showGroupEditModal, setShowGroupEditModal] = useState(false);
  const [groupEditTarget, setGroupEditTarget] = useState(null);
  const [groupEditForm, setGroupEditForm] = useState({
    packageId: '',
    ordererId: '',
    roomType: 'Quad',
    busGroup: 'Bus 1',
    // Bagian "Tambah Setoran" opsional — kalau diisi, dibagi rata ke semua
    // pax aktif di grup ini (pola sama persis kayak modal Setoran Grup).
    addPaymentAmount: '',
    addPaymentMethod: 'Transfer Bank',
    addPaymentStage: 'DP Awal',
    addAccountId: '',
    addPaymentNotes: 'Setoran Tambahan',
    addPaymentDate: new Date().toISOString().slice(0, 10),
    // Biaya Tambahan & Potongan Harga — daftar bebas, flat per kode booking
    // rombongan, dibagi rata ke semua pax aktif (sama pola kayak
    // splitFlatAmount/mergeExtraLists di form registrasi).
    extraCharges: [],
    extraDiscounts: []
  });
  const [groupChargeDraft, setGroupChargeDraft] = useState({ name: '', amount: '', notes: '' });
  const [editingGroupChargeId, setEditingGroupChargeId] = useState(null);
  const [groupDiscountDraft, setGroupDiscountDraft] = useState({ name: '', amount: '', notes: '' });
  const [editingGroupDiscountId, setEditingGroupDiscountId] = useState(null);
  const [groupEditNewOrdererForm, setGroupEditNewOrdererForm] = useState({
    fullName: '', phone: '', nik: '', passportNumber: '', birthDate: ''
  });

  // "Tambah Peserta Baru" di dalam modal Edit Grup — buat peserta yang nyusul
  // belakangan ke grup booking yang sudah ada (bahkan yang udah ada riwayat
  // pembayaran). Sengaja dipisah dari form Edit Grup utama (bukan bagian dari
  // handleGroupEditSubmit) biar nggak nyampur sama logika ganti paket/kamar
  // yang berlaku ke SEMUA pax — nambah 1 peserta baru itu aksi independen.
  const [addPaxForm, setAddPaxForm] = useState({
    jamaahId: '',
    newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' },
    roomType: 'Quad'
  });

  // State Modal Reschedule GRUP — reschedule SEMUA pax aktif dalam grup
  // sekaligus ke 1 paket tujuan yang sama, jadi 1 grup baru.
  const [showGroupRescheduleModal, setShowGroupRescheduleModal] = useState(false);
  const [groupRescheduleTarget, setGroupRescheduleTarget] = useState(null);
  const [groupRescheduleForm, setGroupRescheduleForm] = useState({
    newPackageId: '',
    roomType: 'Quad',
    busGroup: 'Bus 1'
  });

  // State Modal Batalkan / Refund GRUP — nominal refund total dibagi rata ke
  // semua pax aktif di grup (pola sama kayak Setoran Grup / DP awal grup).
  const [showGroupCancelModal, setShowGroupCancelModal] = useState(false);
  const [groupCancelTarget, setGroupCancelTarget] = useState(null);
  const [groupCancelForm, setGroupCancelForm] = useState({
    refundAmount: '',
    refundMethod: 'Transfer Bank',
    refundAccountId: '',
    reason: ''
  });

  // State Modal Rooming List
  const [showRoomingModal, setShowRoomingModal] = useState(false);
  const [roomingPackageId, setRoomingPackageId] = useState('');
  // Kategori tipe kamar (bisa dikelola di Rooming List). Fallback ke default kalau belum ada data.
  const [roomTypeDocs, setRoomTypeDocs] = useState([]);
  const [showRoomTypeManager, setShowRoomTypeManager] = useState(false);
  const [roomingTab, setRoomingTab] = useState('rooming'); // 'rooming' | 'manifest'
  const [showTlPicker, setShowTlPicker] = useState(false);
  const [showManifestImport, setShowManifestImport] = useState(false);
  const [tlPickId, setTlPickId] = useState('');
  const [savingTl, setSavingTl] = useState(false);
  const [newRoomType, setNewRoomType] = useState({ name: '', capacity: '' });
  const [savingRoomType, setSavingRoomType] = useState(false);
  // Quint (5 orang, umroh) ditambahkan 28 Des 2026 — kalau daftar tipe kamar
  // sudah tersimpan di database tapi belum ada Quint, tetap ikut ditampilkan.
  const ROOM_CAPACITY = roomTypeDocs.length > 0
    ? (() => {
        const m = Object.fromEntries(roomTypeDocs.map(r => [r.name, Number(r.capacity) || 1]));
        if (!Object.keys(m).some(n => n.toLowerCase() === 'quint')) return { Quint: 5, ...m };
        return m;
      })()
    : DEFAULT_ROOM_CAPACITY;
  const canManageRoomTypes = roleLower.includes('super') || roleLower === 'admin' || isOperational;

  const fetchRoomTypes = async () => {
    try {
      const snap = await getDocs(collection(db, 'room_types'));
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (Number(b.capacity) || 0) - (Number(a.capacity) || 0) || String(a.name).localeCompare(String(b.name)));
      setRoomTypeDocs(list);
    } catch (err) {
      console.error('Gagal memuat tipe kamar:', err);
    }
  };
  useEffect(() => { fetchRoomTypes(); }, []);

  const handleAddRoomType = async () => {
    const name = newRoomType.name.trim();
    const capacity = parseInt(newRoomType.capacity, 10);
    if (!name || !capacity || capacity < 1 || capacity > 20) { alert('Isi nama tipe dan kapasitas (1-20 orang).'); return; }
    if (Object.keys(ROOM_CAPACITY).some(n => n.toLowerCase() === name.toLowerCase())) { alert('Tipe kamar itu sudah ada.'); return; }
    setSavingRoomType(true);
    try {
      // Kalau koleksi masih kosong, seed dulu tipe bawaan supaya nggak hilang dari dropdown.
      if (roomTypeDocs.length === 0) {
        for (const [n, c] of Object.entries(DEFAULT_ROOM_CAPACITY)) {
          await setDoc(doc(db, 'room_types', n.toLowerCase()), { name: n, capacity: c });
        }
      }
      await setDoc(doc(db, 'room_types', name.toLowerCase().replace(/[^a-z0-9]+/g, '_') || `t_${Date.now()}`), { name, capacity });
      setNewRoomType({ name: '', capacity: '' });
      await fetchRoomTypes();
    } catch (err) {
      alert('Gagal menambah tipe kamar: ' + err.message);
    } finally {
      setSavingRoomType(false);
    }
  };

  const handleUpdateRoomTypeCapacity = async (rt, value) => {
    const capacity = parseInt(value, 10);
    if (!capacity || capacity < 1 || capacity > 20) { alert('Kapasitas harus 1-20 orang.'); fetchRoomTypes(); return; }
    try {
      if (roomTypeDocs.length === 0) {
        for (const [n, c] of Object.entries(DEFAULT_ROOM_CAPACITY)) {
          await setDoc(doc(db, 'room_types', n.toLowerCase()), { name: n, capacity: n === rt.name ? capacity : c });
        }
      } else {
        await updateDoc(doc(db, 'room_types', rt.id), { capacity });
      }
      await fetchRoomTypes();
    } catch (err) {
      alert('Gagal mengubah kapasitas: ' + err.message);
    }
  };

  const handleDeleteRoomType = async (rt) => {
    const used = bookings.filter(b => b.roomType === rt.name && (b.status || 'active') === 'active').length;
    if (used > 0) { alert(`Tipe "${rt.name}" masih dipakai ${used} jamaah aktif. Pindahkan dulu tipe kamar mereka.`); return; }
    if (!confirm(`Hapus tipe kamar "${rt.name}"?`)) return;
    try {
      if (roomTypeDocs.length === 0) {
        for (const [n, c] of Object.entries(DEFAULT_ROOM_CAPACITY)) {
          if (n !== rt.name) await setDoc(doc(db, 'room_types', n.toLowerCase()), { name: n, capacity: c });
        }
      } else {
        await deleteDoc(doc(db, 'room_types', rt.id));
      }
      await fetchRoomTypes();
    } catch (err) {
      alert('Gagal menghapus tipe kamar: ' + err.message);
    }
  };

  // State Modal Kirim Feedback Massal
  const [showBulkFeedbackModal, setShowBulkFeedbackModal] = useState(false);
  const [bulkFeedbackPackageId, setBulkFeedbackPackageId] = useState('');
  const [sentFeedbackIds, setSentFeedbackIds] = useState([]);

  // Ambil Data Pengaturan Perusahaan Dinamis dari Firestore
  useEffect(() => {
    const fetchCompanyInfo = async () => {
      try {
        const docSnap = await getDoc(doc(db, 'settings', 'company_profile'));
        if (docSnap.exists()) {
          setCompanyInfo(docSnap.data().company);
          setCompanySettings(docSnap.data());
        }
      } catch (err) {
        console.error("Gagal mengambil data profil perusahaan untuk invoice:", err);
      }
    };
    fetchCompanyInfo();
  }, []);

  // Backfill flag dp2Paid/pelunasanPaid untuk booking lama (belum punya field
  // itu). Non-blocking & best-effort: hasil dipatch ke state, tulis ke
  // Firestore dibungkus try/catch (abaikan kalau gagal, mis. izin).
  const backfillStageFlags = async (list) => {
    try {
      const targets = list.filter(b =>
        (b.status || 'active') === 'active' &&
        b.paymentStatus !== 'Full Payment' && b.dp2Paid === undefined
      );
      if (targets.length === 0) return;
      const payMap = {};
      for (let i = 0; i < targets.length; i += 10) {
        const chunk = targets.slice(i, i + 10).map(b => b.id);
        const snap = await getDocs(query(collection(db, 'payments_income'), where('bookingId', 'in', chunk)));
        snap.docs.forEach(d => {
          const data = d.data();
          (payMap[data.bookingId] = payMap[data.bookingId] || []).push({ id: d.id, ...data });
        });
      }
      const flagsById = {};
      targets.forEach(b => { flagsById[b.id] = computeStageFlags(payMap[b.id] || []); });
      setBookings(prev => prev.map(b => (flagsById[b.id] && b.dp2Paid === undefined) ? { ...b, ...flagsById[b.id] } : b));
      for (const b of targets) {
        try { await updateDoc(doc(db, 'bookings', b.id), flagsById[b.id]); } catch (e) { /* abaikan */ }
      }
    } catch (err) {
      console.error('Backfill flag tahap pembayaran gagal:', err);
    }
  };

  const fetchData = async () => {
    // Tampilkan "Memuat..." hanya pada pemuatan pertama; muat ulang setelah simpan/aksi memperbarui tabel di tempat.
    setLoading(bookings.length === 0);
    try {
      const pkgSnap = await getDocs(collection(db, 'packages'));
      // "_destination_categories_config" itu dokumen konfigurasi daftar
      // Destinasi/Kota Tujuan (dikelola dari PackagesModule.jsx), bukan
      // paket beneran — disaring keluar biar nggak muncul jadi opsi paket
      // kosong di dropdown "Pilih Paket Travel".
      setPackagesList(pkgSnap.docs.filter(d => d.id !== '_destination_categories_config').map(d => ({ id: d.id, ...d.data() })));

      const jmhSnap = await getDocs(collection(db, 'jamaah'));
      setJamaahList(jmhSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const accSnap = await getDocs(collection(db, 'financial_accounts'));
      setFinancialAccounts(accSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const edcSnap = await getDocs(collection(db, 'edc_methods'));
      setEdcMethods(edcSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.name || '').localeCompare(b.name || '')));

      const bkSnap = await getDocs(collection(db, 'bookings'));
      const bkList = bkSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      setBookings(bkList);
      backfillStageFlags(bkList); // non-blocking

      const tcSnap = await getDocs(collection(db, 'tc_sales'));
      setTcList(tcSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const partnerSnap = await getDocs(collection(db, 'partners'));
      setPartnersList(partnerSnap.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (err) {
      console.error("Gagal mengambil data booking:", err);
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchData();
  }, []);

  // ===== Rooming List & Manifest: ingat pilihan + auto-segarkan data =====
  // 1) Pilihan modal/paket/tab disimpan di localStorage biar habis refresh halaman nggak balik ke awal.
  const roomingRestoredRef = useRef(false);
  useEffect(() => {
    try {
      const raw = localStorage.getItem('whisys_rooming_state');
      if (raw) {
        const st = JSON.parse(raw);
        if (st && st.open) {
          setRoomingPackageId(st.pkgId || '');
          setRoomingTab(st.tab === 'manifest' ? 'manifest' : 'rooming');
          setShowRoomingModal(true);
        }
      }
    } catch (e) { /* abaikan */ }
    roomingRestoredRef.current = true;
  }, []);
  useEffect(() => {
    if (!roomingRestoredRef.current) return;
    try {
      localStorage.setItem('whisys_rooming_state', JSON.stringify({ open: showRoomingModal, pkgId: roomingPackageId, tab: roomingTab }));
    } catch (e) { /* abaikan */ }
  }, [showRoomingModal, roomingPackageId, roomingTab]);

  // 2) Pas modal kebuka dan user balik ke tab ini (mis. habis edit nama jamaah di tab Data Master),
  //    tarik ulang data jamaah, booking, dan paket secara diam-diam supaya tabel langsung update.
  const refreshRoomingData = async () => {
    try {
      const [jmhSnap, bkSnap, pkgSnap] = await Promise.all([
        getDocs(collection(db, 'jamaah')),
        getDocs(collection(db, 'bookings')),
        getDocs(collection(db, 'packages')),
      ]);
      setJamaahList(jmhSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setBookings(bkSnap.docs.map(d => ({ id: d.id, ...d.data() })));
      setPackagesList(pkgSnap.docs.filter(d => d.id !== '_destination_categories_config').map(d => ({ id: d.id, ...d.data() })));
    } catch (err) {
      console.error('Gagal menyegarkan data rooming/manifest:', err);
    }
  };
  useEffect(() => {
    if (!showRoomingModal) return;
    const onVisible = () => { if (document.visibilityState === 'visible') refreshRoomingData(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshRoomingData);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshRoomingData);
    };
  }, [showRoomingModal]);

  // Dipicu dari modul lain (mis. link "Kode Booking" di modul Keuangan) —
  // langsung buka layar detail GRUP (tombol Opsi: Riwayat Pembayaran, Edit,
  // Reschedule, Batalkan, Hapus, Cetak Invoice) berdasarkan kode booking,
  // bukan langsung ke modal Riwayat Pembayaran per-peserta yang lama.
  useEffect(() => {
    if (targetBookingId && bookings.length > 0) {
      const found = bookings.find(b => b.id === targetBookingId);
      if (found) {
        setActiveGroupCode(found.groupBookingCode || found.bookingCode);
      }
    }
  }, [targetBookingId, bookings]);

  // HELPER FORMAT & KIRIM PESAN WHATSAPP
  const sendWhatsAppNotification = (booking) => {
    const jamaahData = (jamaahList.find(j => j.id === booking.jamaahId) || jamaahList.find(j => j.fullName === booking.jamaahName));
    
    if (!jamaahData || !jamaahData.phone) {
      alert("Nomor HP/WhatsApp jamaah tidak ditemukan pada Data Master Jamaah.");
      return;
    }

    let cleanPhone = jamaahData.phone.replace(/[^0-9]/g, '');
    if (cleanPhone.startsWith('0')) {
      cleanPhone = '62' + cleanPhone.slice(1);
    }

    const isLunas = booking.paymentStatus === 'Full Payment';
    const totalAmount = Number(booking.totalAmount || 0).toLocaleString('id-ID');
    const totalPaid = Number(booking.totalPaid || 0).toLocaleString('id-ID');
    const sisa = (Number(booking.totalAmount || 0) - Number(booking.totalPaid || 0)).toLocaleString('id-ID');

    const companyName = companyProfileForBooking(booking, companySettings || { company: companyInfo }).name;

    const message = `*KONFIRMASI BOOKING PROGRAM TRAVEL*
*${companyName.toUpperCase()}*
--------------------------------------------------
Assalamu'alaikum Wr. Wb.
Yth. Bpk/Ibu *${booking.jamaahName}* (${jamaahData.customerCode || 'CST'}),

Terima kasih telah mendaftar program perjalanan ibadah bersama kami. Berikut rincian booking Anda:

📋 *DETAIL BOOKING & MANIFEST:*
• *Kode Booking:* ${booking.bookingCode}
• *Program Paket:* ${booking.packageName}
• *Tgl Keberangkatan:* ${formatDateDDMMYYYY(booking.departureDate)}
• *Tipe Kamar / Bus:* ${booking.roomType} / ${booking.busGroup}

💰 *RINGKASAN KEUANGAN:*
• *Total Tagihan:* Rp ${totalAmount}
• *Setoran Diterima:* Rp ${totalPaid}
• *Sisa Tagihan / Saldo:* Rp ${sisa}
• *Status Pembayaran:* ${isLunas ? '✅ LUNAS' : '⏳ DP Paid'}

📌 *CATATAN BERKAS DOKUMEN:*
Mohon melengkapi 8 berkas dokumen (Paspor, KTP/Foto, Buku Nikah, Surat Sponsor, Rekening Koran, Vaksin Meningitis, Visa, & Tiket).

Apabila ada pertanyaan lebih lanjut, silakan hubungi tim kami.
Terima kasih.`;

    const encodedMessage = encodeURIComponent(message);
    window.open(`https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodedMessage}`, '_blank');
  };

  // Kirim link form feedback pasca-trip ke jamaah via WhatsApp (tanpa perlu login WHISys)
  const handleShareFeedbackLink = (booking) => {
    const jamaahData = (jamaahList.find(j => j.id === booking.jamaahId) || jamaahList.find(j => j.fullName === booking.jamaahName));

    if (!jamaahData || !jamaahData.phone) {
      alert("Nomor HP/WhatsApp jamaah tidak ditemukan pada Data Master Jamaah.");
      return;
    }

    let cleanPhone = jamaahData.phone.replace(/[^0-9]/g, '');
    if (cleanPhone.startsWith('0')) {
      cleanPhone = '62' + cleanPhone.slice(1);
    }

    const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
    const feedbackUrl = `${baseUrl}/feedback/${booking.bookingCode}?j=${encodeURIComponent(booking.jamaahName || '')}&p=${encodeURIComponent(booking.packageName || '')}&pid=${encodeURIComponent(booking.packageId || '')}`;

    const message = `Assalamu'alaikum Wr. Wb.
Yth. Bpk/Ibu *${booking.jamaahName}*,

Terima kasih telah mempercayakan perjalanan Anda bersama kami. Kami sangat menghargai kalau Bapak/Ibu berkenan meluangkan waktu sebentar buat memberi ulasan pengalaman perjalanan lewat link berikut:

${feedbackUrl}

Masukan dari Bapak/Ibu sangat berarti buat kami terus meningkatkan kualitas layanan. Terima kasih 🙏`;

    window.open(`https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodeURIComponent(message)}`, '_blank');
  };

  // Kirim info akses Portal Jamaah (link + Kode Jamaah) ke customer via
  // WhatsApp — SEKALI kirim per BOOKING/GRUP, ke PEMESAN aja (bukan ke
  // masing-masing peserta). Ini sengaja, soalnya kalau rombongan (misal 1
  // pemesan daftarin 3 pax), yang megang HP & yang perlu tau progres cuma
  // pemesannya — jangan sampe 3 pesan WA nyampe ke 3 pax yang belum tentu
  // semuanya pegang HP sendiri/ngerti harus login pake kode siapa.
  //
  // Portal-nya sendiri login pake Kode Jamaah & Tanggal Lahir PEMESAN (lihat
  // fetchBookings di portal/page.js — sekarang query jamaahId ATAU ordererId,
  // jadi pemesan yang login otomatis kelihatan semua booking rombongannya,
  // termasuk kalau pemesannya sendiri nggak ikut berangkat sebagai pax).
  //
  // Kalau jamaah daftar sendiri (solo, nggak ada pax lain), Pemesan = pax itu
  // sendiri (staf pilih "Sama dengan Pemesan" pas registrasi), jadi otomatis
  // tetap kekirim ke jamaah yang bersangkutan — nggak perlu logic terpisah.
  const handleSharePortalInfo = (group) => {
    const primary = group?.primary || {};
    const ordererId = primary.ordererId;
    const ordererName = primary.ordererName;
    const ordererData = jamaahList.find(j => j.id === ordererId);

    if (!ordererId || !ordererData) {
      alert(`Data Pemesan (${ordererName || 'tidak diketahui'}) belum ketemu di Data Master Jamaah, jadi info Portal belum bisa dikirim.`);
      return;
    }
    if (!ordererData.phone) {
      alert(`Nomor HP/WhatsApp Pemesan (${ordererName || '-'}) belum diisi di Data Master Jamaah.`);
      return;
    }
    if (!ordererData.customerCode) {
      alert(`Kode Jamaah Pemesan (${ordererName || '-'}) belum ada di Data Master Jamaah, jadi info Portal belum bisa dikirim. Lengkapi dulu Kode Jamaah-nya ya.`);
      return;
    }

    let cleanPhone = ordererData.phone.replace(/[^0-9]/g, '');
    if (cleanPhone.startsWith('0')) {
      cleanPhone = '62' + cleanPhone.slice(1);
    }

    const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
    const portalUrl = `${baseUrl}/portal`;
    const activeItems = (group.items || []).filter(i => (i.status || 'active') === 'active');
    const companyName = companyProfileForBooking(activeItems[0] || (group.items || [])[0], companySettings || { company: companyInfo }).name;
    const paxCount = activeItems.length || group.paxCount || 1;
    const isGroup = paxCount > 1;

    const kekurangan = Number(group.totalAmount || 0) - Number(group.totalPaid || 0);
    const isLunas = kekurangan <= 0;

    // Cek kelengkapan dokumen SELURUH pax aktif di grup ini — dipakai buat
    // nentuin baris ajakan upload dokumen di bawah. Kalau masih ada yang
    // kurang, pesannya ngajak upload lewat portal (soalnya ini yang paling
    // sering ditanya customer: "upload paspor/KTP-nya di mana?"). Kalau
    // udah lengkap semua, baris ajakannya diskip biar nggak nyuruh upload
    // sesuatu yang udah kelar.
    const anyDocMissing = activeItems.some((i) => {
      const docs = i.documents || {};
      return REQUIRED_DOCUMENTS.some((d) => !docs[d.key]);
    });
    const uploadBlock = anyDocMissing
      ? `\n\nUntuk kelengkapan *DOKUMEN* yg diperlukan silahkan upload/scan via link diatas, jika ada yg perlu dibantu bisa hubungi tim kita yaa`
      : '';

    // Template sesuai format yang dipakai tim CS/TC sehari-hari (WHI
    // Business Intelligence WA) — greeting lengkap, tiap blok dipisah baris
    // kosong biar enak dibaca di WA, link portal berdiri sendiri di
    // barisnya, penutup "Terimakasih🙏". Kalimat "seluruh peserta di
    // rombongan ini" cuma muncul kalau emang rombongan (>1 pax aktif),
    // biar nggak aneh buat yang daftar sendirian.
    const message = isLunas
      ? `Assalamu'alaikum Warahmatullahi Wabarakatuh Bpk/Ibu *${ordererName}*

Alhamdulillah, pembayaran untuk paket *${primary.packageName || '-'}* sudah *LUNAS*. Terima kasih atas kepercayaan Bpk/Ibu kepada ${companyName} 🙏

Cek kesiapan berangkat, unduh kwitansi, dan status dokumen${isGroup ? ' seluruh peserta di rombongan ini' : ''}, Bpk/Ibu bisa cek sendiri lewat Portal Jamaah kami:

${portalUrl}

Login pakai Kode Jamaah: *${ordererData.customerCode}* dan *Tanggal Lahir*${uploadBlock}

Terimakasih🙏`
      : `Assalamu'alaikum Warahmatullahi Wabarakatuh Bpk/Ibu *${ordererName}*

Alhamdulillah, DP untuk paket *${primary.packageName || '-'}* sudah kami terima. Terima kasih atas kepercayaan Bpk/Ibu kepada ${companyName} 🙏

Pantau progres persiapan keberangkatan, status pembayaran, dan cek dokumen${isGroup ? ' seluruh peserta di rombongan ini' : ''}, Bpk/Ibu bisa cek sendiri lewat Portal Jamaah kami:

${portalUrl}

Login pakai Kode Jamaah: *${ordererData.customerCode}* dan *Tanggal Lahir*${uploadBlock}

Terimakasih🙏`;

    window.open(`https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodeURIComponent(message)}`, '_blank');
  };

  // Tanggal hari ini dlm format yyyy-mm-dd, dipakai sebagai default value
  // field input tanggal setoran (type="date") di berbagai form pembayaran.
  // Memakai tanggal LOKAL perangkat (bukan UTC): jam 00:00-06:59 WIB tanggal UTC masih "kemarin", sehingga default
  // tanggal setoran dan createdAt booking sempat bergeser sehari.
  const todayDateStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  // Gabungin tanggal yang dipilih staff (dari field <input type="date">) sama
  // jam-menit-detik SEKARANG, jadi field createdAt di payments_income tetap
  // bisa diurutkan kronologis dgn wajar meski tanggalnya di-set mundur/maju
  // (misal nyatet setoran yg baru ketauan/telat diinput). Kalau field
  // tanggalnya kosong/invalid, fallback ke waktu sekarang penuh.
  const resolvePaymentCreatedAt = (dateStr) => {
    if (!dateStr) return new Date().toISOString();
    const now = new Date();
    const timePart = now.toTimeString().slice(0, 8); // HH:MM:SS
    const combined = new Date(`${dateStr}T${timePart}`);
    return isNaN(combined.getTime()) ? now.toISOString() : combined.toISOString();
  };

  // Koreksi Tanggal Transaksi (createdAt) booking — dipakai Finance/Super
  // Admin buat benerin kalau TC/Sales salah input tanggal DP awal pas
  // registrasi (createdAt otomatis ke-set dari tanggal itu, lihat
  // resolvePaymentCreatedAt di atas). Kalau tanggalnya nggak berubah dari
  // aslinya, createdAt dibiarin apa adanya (jam-menit-detik aslinya nggak
  // ikut kegeser). Kalau berubah, jam-menit-detik aslinya tetap dipertahankan
  // (cuma tanggalnya yang dikoreksi), biar urutan "Waktu Transaksi" di
  // hari yang sama tetap wajar.
  const resolveCorrectedCreatedAt = (dateStr, originalCreatedAt) => {
    if (!dateStr) return originalCreatedAt || new Date().toISOString();
    const originalDatePart = originalCreatedAt ? String(originalCreatedAt).slice(0, 10) : '';
    if (dateStr === originalDatePart) return originalCreatedAt;
    let timePart = '00:00:00';
    if (originalCreatedAt) {
      const d = new Date(originalCreatedAt);
      if (!isNaN(d.getTime())) timePart = d.toTimeString().slice(0, 8);
    }
    const combined = new Date(`${dateStr}T${timePart}`);
    return isNaN(combined.getTime()) ? (originalCreatedAt || new Date().toISOString()) : combined.toISOString();
  };

  // Tanggal setoran (DP maupun tambahan) nggak boleh diisi SEBELUM tanggal
  // pemesanan/booking-nya sendiri dibuat — nggak masuk akal ada uang masuk
  // sebelum bookingnya ada. Ambil bagian yyyy-mm-dd doang dari createdAt biar
  // perbandingannya adil (createdAt aslinya nyimpen jam-menit-detik juga).
  const getBookingMinDate = (createdAt) => (createdAt ? String(createdAt).slice(0, 10) : '');
  const isPaymentDateBeforeBooking = (paymentDateStr, bookingCreatedAt) => {
    const minDate = getBookingMinDate(bookingCreatedAt);
    return !!(paymentDateStr && minDate && paymentDateStr < minDate);
  };

  // Status pembayaran booking — dipakai di banyak tempat (bikin booking baru,
  // reschedule, tambah pax ke grup, sync ulang setelah edit/hapus setoran).
  // SEBELUMNYA cuma ternary 2 opsi (Full Payment / DP Paid), jadi kalau
  // seluruh setoran suatu booking dihapus sampai totalPaid balik ke 0,
  // statusnya nyangkut di "DP Paid" — padahal harusnya balik ke "Belum
  // Bayar". Sekarang 3 opsi, `paidAmount <= 0` selalu "Belum Bayar" apapun
  // totalAmount-nya (termasuk kalau totalAmount juga 0/belum keisi).
  const resolvePaymentStatus = (paidAmount, totalAmount) => {
    const paid = Number(paidAmount) || 0;
    const total = Number(totalAmount) || 0;
    if (paid <= 0) return 'Belum Bayar';
    if (paid >= total) return 'Full Payment';
    return 'DP Paid';
  };

  // RUANG OBROLAN: kabar otomatis LUNAS dihapus (24 Des 2026) — cuma
  // kabar closing baru yang diumumkan.
  // RUANG OBROLAN: kabar otomatis "closing baru" setelah booking tersimpan.
  const announceClosing = (pax, pkg, code) => {
    try {
      const who = formData.closingSourceName || currentUser?.fullName || 'Tim WHI';
      const dep = pkg?.departureDate ? ` (${String(pkg.departureDate).slice(0, 10).split('-').reverse().join('/')})` : '';
      postSystemChat(`🎉 Closing baru! ${who} closing ${pax} pax — ${pkg?.name || 'paket'}${dep}. Barakallah! 🙌`, `closing_${code}`);
    } catch { /* abaikan */ }
  };

  const syncBookingTotalPaid = async (bookingId, totalTagihan) => {
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', bookingId));
      const snap = await getDocs(q);
      const totalPaidReal = snap.docs.reduce((acc, curr) => acc + (Number(curr.data().amount) || 0), 0);
      const status = resolvePaymentStatus(totalPaidReal, totalTagihan);
      const { dp2Paid, pelunasanPaid } = computeStageFlags(snap.docs.map(d => ({ id: d.id, ...d.data() })));

      await updateDoc(doc(db, 'bookings', bookingId), {
        totalPaid: totalPaidReal,
        paymentStatus: status,
        dp2Paid,
        pelunasanPaid
      });
      return { totalPaidReal, status, dp2Paid, pelunasanPaid };
    } catch (err) {
      console.error("Gagal sinkronisasi pembayaran:", err);
    }
  };

  const fetchPaymentHistory = async (bookingId) => {
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', bookingId));
      const snap = await getDocs(q);
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      setPaymentHistory(list);
      return list;
    } catch (err) {
      console.error("Gagal mengambil riwayat pembayaran:", err);
      return [];
    }
  };

  // Tanggal setoran TERAKHIR yang beneran tercatat buat 1 booking — dipakai
  // reschedule (single & grup) biar jurnal Carry-Over-nya kepakein tanggal
  // uang itu ASLINYA masuk (25 Sep 2026: laporan user, DP tanggal 9 Sep tapi
  // jurnal penyesuaian carry-over-nya kepakein tanggal PAS RESCHEDULE
  // diproses — jadi nggak nyambung pas dicocokin ke Rekonsiliasi Bank/Jurnal
  // Umum bulan setoran aslinya). Kalau nggak ketemu setoran sama sekali
  // (harusnya nggak kejadian karena carry-over cuma jalan kalau totalPaid >
  // 0), fallback ke createdAt booking-nya sendiri.
  const getLastPaymentDate = async (bookingId, fallbackDate) => {
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', bookingId));
      const snap = await getDocs(q);
      const dates = snap.docs.map(d => d.data().createdAt).filter(Boolean);
      if (dates.length === 0) return fallbackDate || new Date().toISOString();
      return dates.reduce((latest, curr) => (curr > latest ? curr : latest), dates[0]);
    } catch (err) {
      console.error('Gagal mengambil tanggal setoran terakhir:', err);
      return fallbackDate || new Date().toISOString();
    }
  };

  const handleOpenHistory = async (item) => {
    setSelectedBookingForHistory(item);
    await fetchPaymentHistory(item.id);
    await syncBookingTotalPaid(item.id, item.totalAmount);
    setShowHistoryModal(true);
  };

  // ===== DATA UMROH / HAJI (Tahap 2, Des 2026) =====
  // Mahram, vaksin meningitis, nomor porsi & BPIH, ukuran seragam — per
  // booking di field umrohInfo. Cuma muncul buat paket Umroh*/Haji*.
  const [umrohModalBooking, setUmrohModalBooking] = useState(null);
  const pkgOfBooking = (b) => packagesList.find(p => p.id === b?.packageId) || null;
  const genderOfBooking = (b) => {
    const j = jamaahList.find(x => x.id === b?.jamaahId) || jamaahList.find(x => x.fullName === b?.jamaahName);
    return j?.gender || '';
  };
  const umrohStatusOf = (b) => {
    const pkg = pkgOfBooking(b);
    if (!isUmrohHajiType(pkg)) return null;
    return umrohInfoStatus(b, pkg, genderOfBooking(b));
  };

  const handleOpenDocModal = (item) => {
    setSelectedBookingForDoc(item);
    setDocChecklist({
      passport: item.documents?.passport || false,
      ktp_foto: item.documents?.ktp_foto || false,
      family_cert: item.documents?.family_cert || false,
      sponsor_letter: item.documents?.sponsor_letter || false,
      bank_statement: item.documents?.bank_statement || false,
      vaccine_cert: item.documents?.vaccine_cert || false,
      visa: item.documents?.visa || false,
      ticket: item.documents?.ticket || false
    });
    setDocUploadError('');
    setShowDocModal(true);
  };

  const handleSaveDocChecklist = async () => {
    if (!selectedBookingForDoc) return;
    try {
      await updateDoc(doc(db, 'bookings', selectedBookingForDoc.id), {
        documents: docChecklist,
        updatedAt: new Date().toISOString()
      });
      setShowDocModal(false);
      fetchData();
    } catch (err) {
      alert("Gagal memperbarui status dokumen: " + err.message);
    }
  };

  const handleDeletePayment = async (payId) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh menghapus riwayat pembayaran.");
      return;
    }
    if (blockIfBookingClosed(selectedBookingForHistory, 'Menghapus setoran')) return;
    if (await blockIfPackageRecognized(selectedBookingForHistory?.packageId, 'Menghapus setoran')) return;
    const oldPayForRecon = paymentHistory.find(p => p.id === payId);
    if (oldPayForRecon?.settlementStatus === 'settled') { alert(SETTLED_BLOCK_MSG); return; }
    if (oldPayForRecon?.isDepositConversion) { alert(DEPOSIT_CONV_BLOCK_MSG); return; }
    if (oldPayForRecon?.accountId && await isAccountMutationReconciled(oldPayForRecon.accountId, [payId, oldPayForRecon.groupTransactionId])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const payIsDeposit = oldPayForRecon?.paymentMethod === 'Saldo Deposit';
    if (payIsDeposit && !(await validateDepositPaymentChange(selectedBookingForHistory, 0))) return;
    if (!confirm(`Apakah Anda yakin ingin menghapus catatan pembayaran ini?${payIsDeposit ? `\n\nSetoran ini dibayar pakai Saldo Deposit — Rp ${(Number(oldPayForRecon?.amount) || 0).toLocaleString('id-ID')} akan dikembalikan ke Saldo Deposit ${selectedBookingForHistory?.ordererName || 'Pemesan'}.` : ''}`)) return;
    try {
      const oldPay = paymentHistory.find(p => p.id === payId);
      await deleteDoc(doc(db, 'payments_income', payId));
      if (oldPay?.paymentMethod === 'Saldo Deposit') {
        await restoreDepositForPayment(selectedBookingForHistory, Number(oldPay.amount) || 0,
          `Setoran booking ${selectedBookingForHistory?.bookingCode || ''} (dibayar pakai Saldo Deposit) dihapus — saldo dikembalikan`);
      }
      // Balikin lagi saldo akun Kas/Bank asalnya (kalau bukan dibayar pakai
      // Saldo Deposit — itu nggak nyentuh akun sama sekali). Kalau doc ini
      // porsi dari setoran grup yang digabung jadi 1 baris mutasi
      // (groupTransactionId), baris gabungannya cuma dikurangi porsinya —
      // bukan dicari lewat id doc sendiri (nggak bakal ketemu, lihat
      // catatan di adjustGroupMutationShare).
      if (oldPay?.accountId && !oldPay.settlementStatus) {
        if (oldPay.groupTransactionId) {
          // Reversal pakai NET (gross - MDR) karena baris mutasi/saldo isinya NET.
          await adjustGroupMutationShare(oldPay.accountId, oldPay.groupTransactionId, -netOf(oldPay));
        } else {
          await removeAccountMutationBySource(oldPay.accountId, payId, -netOf(oldPay));
        }
      }
      // Bersihin biaya admin EDC: single -> hapus biaya milik payId; porsi grup
      // -> hitung ulang dari sisa dokumen grup (0 = biaya terhapus).
      if (oldPay?.groupTransactionId) {
        await resyncGroupEdcAdminFee(oldPay.groupTransactionId, {
          accountId: oldPay.accountId,
          date: oldPay.createdAt,
          bookingCode: selectedBookingForHistory?.groupBookingCode || oldPay.bookingCode
        });
      } else {
        await syncEdcAdminFeeExpense(payId, { mdrAmount: 0 });
      }
      // Hapus juga jurnal yang nempel ke setoran ini — kalau nggak, Piutang
      // Jamaah & Kas/Bank di Neraca/Buku Besar tetap keitung seolah setoran
      // ini masih ada, padahal dokumennya udah kehapus.
      await deleteJournalEntriesBySource('income_payment', payId);
      await syncBookingTotalPaid(selectedBookingForHistory.id, selectedBookingForHistory.totalAmount);
      await fetchPaymentHistory(selectedBookingForHistory.id);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Pembayaran',
        targetLabel: selectedBookingForHistory?.jamaahName || selectedBookingForHistory?.bookingCode,
        details: `Menghapus catatan pembayaran senilai Rp ${(Number(oldPay?.amount) || 0).toLocaleString('id-ID')} untuk booking ${selectedBookingForHistory?.bookingCode || '-'}.`
      });
    } catch (err) {
      alert("Gagal menghapus pembayaran: " + err.message);
    }
  };

  // Tahap efektif 1 setoran (stored paymentStage atau fallback urutan) dari
  // daftar setoran 1 booking.
  const getEffectiveStageOf = (payId, payments) =>
    resolveEffectiveStages(payments || []).find(e => e.payment.id === payId)?.stage || 'DP Awal';

  // Badge kecil Tahap Pembayaran di baris Riwayat Pembayaran.
  const renderStageBadge = (stage) => (
    <span className="px-1.5 py-0.5 rounded text-[0.6875rem] mr-1 bg-emerald-500/15 text-emerald-500 font-semibold">{stage}</span>
  );

  // Badge status settlement EDC (cuma muncul buat setoran EDC yang punya status).
  const renderSettlementBadge = (status) => {
    if (status === 'pending') return <span className="px-1.5 py-0.5 rounded text-[0.6875rem] mr-1 bg-amber-500/15 text-amber-500 font-semibold">Menunggu Settlement</span>;
    if (status === 'settled') return <span className="px-1.5 py-0.5 rounded text-[0.6875rem] mr-1 bg-sky-500/15 text-sky-500 font-semibold">Sudah Settle</span>;
    return null;
  };

  const handleSavePaymentEdit = async (payId) => {
    if (paymentEditLockRef.current) return;
    paymentEditLockRef.current = true;
    try {
      return await handleSavePaymentEditInner(payId);
    } finally {
      paymentEditLockRef.current = false;
    }
  };

  const handleSavePaymentEditInner = async (payId) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh mengedit riwayat pembayaran.");
      return;
    }
    if (blockIfBookingClosed(selectedBookingForHistory, 'Mengedit setoran')) return;
    if (await blockIfPackageRecognized(selectedBookingForHistory?.packageId, 'Mengedit setoran')) return;
    const oldPay = paymentHistory.find(p => p.id === payId);
    if (oldPay?.settlementStatus === 'settled') { alert(SETTLED_BLOCK_MSG); return; }
    if (oldPay?.isDepositConversion) { alert(DEPOSIT_CONV_BLOCK_MSG); return; }
    if (oldPay && (oldPay.paymentMethod === 'Saldo Deposit') !== (paymentEditForm.paymentMethod === 'Saldo Deposit')) {
      alert("Ganti Metode Bayar ke/dari \"Saldo Deposit\" nggak bisa lewat edit ini (biar saldo deposit & akun Kas/Bank tetap akurat). Hapus catatan ini, terus catat ulang lewat \"+Bayar\".");
      return;
    }
    // Setoran ini porsi dari transaksi GRUP yang digabung (beberapa pax
    // dibayar sekaligus, satu baris account_mutations dipakai bareng —
    // lihat adjustGroupMutationShare) — pindah akun Kas/Bank nggak
    // didukung di sini karena baris mutasinya milik bersama, bukan milik
    // 1 dokumen ini doang. Diblok tegas (dulu cuma komentar, nggak
    // dicegah beneran) biar nggak diem-diem bikin saldo akun lama/baru
    // selisih dari Riwayat Pembayaran.
    if (oldPay?.groupTransactionId && oldPay?.accountId && paymentEditForm.accountId && paymentEditForm.accountId !== oldPay.accountId) {
      alert("Setoran ini bagian dari transaksi setoran grup yang digabung — akun Kas/Bank-nya nggak bisa diganti lewat sini (baris Riwayat Mutasi-nya dipakai bareng peserta lain dalam transaksi yang sama). Nominal & tanggal tetap bisa dikoreksi. Kalau akunnya emang salah, hubungi tim IT/Finance buat koreksi manual.");
      return;
    }
    if (paymentEditForm.date && isPaymentDateBeforeBooking(paymentEditForm.date, selectedBookingForHistory?.createdAt)) {
      const minDate = getBookingMinDate(selectedBookingForHistory?.createdAt);
      alert(`Tanggal setoran nggak boleh sebelum tanggal pemesanan ${selectedBookingForHistory?.bookingCode || ''} dibuat (${minDate.split('-').reverse().join('/')}).`);
      return;
    }
    // Validasi dini (sebelum ada penulisan apa pun).
    if (!(Number(paymentEditForm.amount) > 0)) {
      alert("Nominal setoran harus berupa angka lebih dari 0.");
      return;
    }
    if (paymentEditForm.paymentMethod !== 'Saldo Deposit' && !paymentEditForm.accountId) {
      alert("Akun Kas/Bank wajib dipilih untuk metode pembayaran ini.");
      return;
    }
    if (paymentEditForm.paymentMethod !== 'Saldo Deposit' && paymentEditForm.accountId !== oldPay?.accountId
      && !confirmAccountEntity(entityOfBooking(selectedBookingForHistory), paymentEditForm.accountId)) return;
    if (savingPaymentEdit) return; // cegah double-klik nerapin delta saldo akun dua kali
    if (oldPay?.accountId && await isAccountMutationReconciled(oldPay.accountId, [payId, oldPay.groupTransactionId])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const depositDelta = oldPay?.paymentMethod === 'Saldo Deposit'
      ? Math.round(Number(paymentEditForm.amount) - (Number(oldPay.amount) || 0))
      : 0;
    if (depositDelta !== 0 && !(await validateDepositPaymentChange(selectedBookingForHistory, depositDelta))) return;
    setSavingPaymentEdit(true);
    try {
      const editMdr = resolveEditMdr(oldPay, paymentEditForm.paymentMethod, paymentEditForm.amount);
      // EDC baru / EDC yang masih nunggu settlement -> tetap "menunggu settlement"
      // (nggak nyentuh saldo rekening). EDC lama (sebelum fitur settlement)
      // dianggap sudah settle & perilakunya nggak berubah.
      const legacyEdcOld = !!oldPay && !oldPay.settlementStatus && (!!findEdcMethod(oldPay.paymentMethod) || (Number(oldPay.mdrAmount) || 0) > 0);
      const newPendingEdc = !!findEdcMethod(paymentEditForm.paymentMethod) && !legacyEdcOld;
      await updateDoc(doc(db, 'payments_income', payId), {
        amount: Number(paymentEditForm.amount),
        paymentMethod: paymentEditForm.paymentMethod,
        paymentStage: PAYMENT_STAGES.includes(paymentEditForm.paymentStage) ? paymentEditForm.paymentStage : getEffectiveStageOf(payId, paymentHistory),
        notes: paymentEditForm.notes,
        ...(paymentEditForm.paymentMethod !== 'Saldo Deposit' ? { accountId: paymentEditForm.accountId, accountName: financialAccounts.find(a => a.id === paymentEditForm.accountId)?.name || '' } : {}),
        // EDC: kalau metode baru match edc_methods, simpen MDR-nya; kalau
        // pindah KELUAR dari EDC, field2 ini di-reset biar nggak nyangkut.
        mdrAmount: newPendingEdc ? 0 : editMdr.mdrAmount,
        mdrPercent: editMdr.mdrPercent,
        edcMethodId: editMdr.edcMethodId,
        settlementStatus: newPendingEdc ? 'pending' : deleteField(),
        estimatedMdrAmount: newPendingEdc ? editMdr.mdrAmount : deleteField(),
        // Kalau field tanggalnya dikosongin, biarin createdAt lama (jangan
        // dipaksa ke waktu sekarang) — cuma di-update kalau staff emang
        // sengaja ganti tanggalnya.
        ...(paymentEditForm.date ? { createdAt: resolvePaymentCreatedAt(paymentEditForm.date) } : {})
      });
      if (depositDelta !== 0) {
        await restoreDepositForPayment(selectedBookingForHistory, -depositDelta,
          `Koreksi nominal setoran booking ${selectedBookingForHistory?.bookingCode || ''} (Saldo Deposit): Rp ${(Number(oldPay.amount) || 0).toLocaleString('id-ID')} -> Rp ${Number(paymentEditForm.amount).toLocaleString('id-ID')}`);
      }

      // Kalau akun Kas/Bank-nya DIGANTI (bukan cuma nominal), uangnya harus
      // dipindah PENUH dari akun lama ke akun baru — bukan cuma nyesuain
      // selisih nominal di akun lama kayak sebelumnya. Cara lama itu yang
      // bikin Riwayat Mutasi akun lama (misal BCA) masih nyimpen sisa uang
      // yang sebenarnya udah "pindah" ke akun baru (misal BSI) di
      // payments_income/Riwayat Pembayaran, jadi saldo dua akun itu beda
      // sama yang seharusnya (kasus selisih BSI/BCA).
      // Tanggal yang bakal dipakai buat baris mutasi (kalau staff ganti
      // field tanggal di form edit) — dihitung SEKALI di sini, dipakai
      // konsisten ke semua percabangan di bawah, biar Riwayat Mutasi ikut
      // kekoreksi persis kayak Riwayat Pembayaran, bukan diam-diam nyisain
      // tanggal lama.
      const resolvedNewDate = paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : oldPay?.createdAt;
      const paymentAccountChanged = oldPay?.accountId && paymentEditForm.accountId && paymentEditForm.accountId !== oldPay.accountId;
      // EDC: method lama/baru dicocokin ke daftar edc_methods — kalau salah
      // satunya match, nominal yang kecatat di baris mutasi (account_mutations)
      // harus NET (dikurangi potongan MDR), bukan gross, biar sama kayak yang
      // beneran masuk ke rekening.
      // "Dulunya EDC" dideteksi dari data tersimpan (mdrAmount > 0) selain nama
      // metode — biar tetap benar kalau metode EDC-nya udah direname/dihapus.
      const oldWasEdc = !!findEdcMethod(oldPay?.paymentMethod) || (Number(oldPay?.mdrAmount) || 0) > 0;
      const newEdcMatch = findEdcMethod(paymentEditForm.paymentMethod);
      const mdrAmount = newPendingEdc ? 0 : editMdr.mdrAmount;
      const isOrWasEdc = oldWasEdc || !!newEdcMatch || mdrAmount > 0;
      const newNetAmount = Number(paymentEditForm.amount) - mdrAmount;
      if (oldPay?.accountId && paymentEditForm.paymentMethod !== 'Saldo Deposit') {
        if (paymentAccountChanged || (isOrWasEdc && !oldPay.groupTransactionId)) {
          // (Transaksi grup gabungan udah diblok di validasi awal — titik
          // ini cuma kejalanin buat setoran non-grup, aman dipindah penuh.)
          // EDC (match lama/baru): delta GROSS nggak valid buat baris mutasi
          // (isinya NET setelah MDR), jadi diganti total (hapus+tulis ulang)
          // kayak pindah akun, bukan delta — reversal pakai NET lama
          // (oldPay.amount - oldPay.mdrAmount), kredit baru pakai NET baru.
          await removeAccountMutationBySource(oldPay.accountId, payId, -netOf(oldPay));
          await adjustAccountBalance(paymentEditForm.accountId, newNetAmount, {
            description: paymentEditForm.notes || selectedBookingForHistory?.bookingCode || '-',
            source: 'income_payment',
            sourceDocId: payId,
            date: resolvedNewDate
          });
        } else {
          if (oldPay.groupTransactionId) {
            // Porsi EDC dari setoran grup gabungan (akun nggak berubah,
            // diblok di validasi awal) — delta dihitung dari selisih
            // NOMINAL BERSIH (gross - MDR), bukan gross, biar baris mutasi
            // gabungan (isinya net) tetap akurat.
            const deltaNet = (newNetAmount) - netOf(oldPay);
            await adjustGroupMutationShare(oldPay.accountId, oldPay.groupTransactionId, deltaNet, resolvedNewDate);
          } else {
            const delta = Number(paymentEditForm.amount) - (Number(oldPay.amount) || 0);
            await updateAccountMutationAmount(oldPay.accountId, payId, Number(paymentEditForm.amount), delta, resolvedNewDate);
          }
        }
      } else if (!oldPay?.accountId && paymentEditForm.accountId && paymentEditForm.paymentMethod !== 'Saldo Deposit') {
        // Kasus lama: setoran ini SEBELUMNYA nggak punya akun tercatat (data
        // lawas/nggak lengkap) tapi sekarang staf ngisi akunnya lewat edit —
        // catat sebagai mutasi baru di akun itu (belum pernah ada mutasi
        // buat dokumen ini sama sekali).
        await adjustAccountBalance(paymentEditForm.accountId, newNetAmount, {
          description: paymentEditForm.notes || selectedBookingForHistory?.bookingCode || '-',
          source: 'income_payment',
          sourceDocId: payId,
          date: resolvedNewDate
        });
      }

      // Jurnal lama buat setoran ini nggak bisa di-update langsung (jurnal
      // sengaja immutable), jadi dihapus terus diposting ulang pakai nominal
      // & akun yang baru — biar Piutang Jamaah & Kas/Bank di Neraca/Buku
      // Besar ikut kekoreksi, bukan nyangkut di nominal lama selamanya.
      await deleteJournalEntriesBySource('income_payment', payId);
      await postIncomePayment({
        paymentId: payId,
        bookingCode: selectedBookingForHistory?.bookingCode,
        amount: Number(paymentEditForm.amount),
        mdrAmount,
        pendingSettlement: newPendingEdc,
        paymentMethod: paymentEditForm.paymentMethod,
        accountId: paymentEditForm.accountId,
        accountName: financialAccounts.find(a => a.id === paymentEditForm.accountId)?.name || '',
        date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : oldPay?.createdAt,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting ulang jurnal edit setoran:', err);
        alert(`Setoran berhasil diedit, TAPI jurnal koreksinya GAGAL diposting ulang (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk setoran ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });
      // Akun yang beneran dikredit = akun di form (kalau bukan Saldo Deposit).
      const creditedAccountId = paymentEditForm.accountId || oldPay?.accountId || '';
      if (oldPay?.groupTransactionId) {
        // Porsi grup: biaya admin dicatat SATU doc per transaksi (key =
        // groupTransactionId) = total MDR semua porsi (nilai terbaru).
        await resyncGroupEdcAdminFee(oldPay.groupTransactionId, {
          accountId: creditedAccountId,
          date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : oldPay?.createdAt,
          bookingCode: selectedBookingForHistory?.groupBookingCode || selectedBookingForHistory?.bookingCode
        });
      } else {
        await syncEdcAdminFeeExpense(payId, {
          mdrAmount,
          accountId: creditedAccountId,
          accountName: financialAccounts.find(a => a.id === creditedAccountId)?.name || '',
          date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : oldPay?.createdAt,
          bookingCode: selectedBookingForHistory?.bookingCode
        });
      }

      setEditingPaymentId(null);
      await syncBookingTotalPaid(selectedBookingForHistory.id, selectedBookingForHistory.totalAmount);
      await fetchPaymentHistory(selectedBookingForHistory.id);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Pembayaran',
        targetLabel: selectedBookingForHistory?.jamaahName || selectedBookingForHistory?.bookingCode,
        details: `Mengedit catatan pembayaran booking ${selectedBookingForHistory?.bookingCode || '-'} menjadi Rp ${Number(paymentEditForm.amount).toLocaleString('id-ID')}.`
      });
    } catch (err) {
      alert("Gagal memperbarui pembayaran: " + err.message);
    } finally {
      setSavingPaymentEdit(false);
    }
  };

  // Bikin satu slot kosong Daftar Peserta (dipakai pas nambah pax / buka modal Tambah Booking)
  const emptyPesertaEntry = () => ({ jamaahId: '', newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' } });

  // ===== Order dari CRM (CRM WHI -> WHISys) =====
  // Permintaan order dari Kotak Masuk CRM dibuka sebagai Registrasi Booking yang sudah terisi.
  // Booking-nya sendiri tetap dibuat oleh form ini (PPN, jurnal, seat, kode) — bukan oleh CRM.
  const [crmRequest, setCrmRequest] = useState(null);
  const [crmRefresh, setCrmRefresh] = useState(0);
  const crmRequestRef = useRef(null);
  const lastCreatedCodesRef = useRef([]);
  const toLocalPhone = (norm) => (norm && String(norm).startsWith('62') ? `0${String(norm).slice(2)}` : (norm || ''));
  // Klaim lunak: selama form ini terbuka, CRM tidak bisa mengubah/membatalkan order yang sama (kedaluwarsa otomatis 60 menit).
  const crmOrderCall = async (payload) => {
    const token = await auth.currentUser.getIdToken();
    const res = await fetch('/api/staff/crm-orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(payload), keepalive: payload.action === 'release' });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  };
  const releaseCrmClaim = (req) => { if (req?.id) crmOrderCall({ id: req.id, action: 'release' }).catch(() => {}); };
  const handleOpenFromCrm = async (reqIn) => {
    let req = reqIn;
    try {
      let c = await crmOrderCall({ id: req.id, action: 'claim' });
      if (!c.ok && c.json.code === 'CLAIMED') {
        if (!window.confirm(`Order ini sedang dibuka oleh ${c.json.claimedByName || 'staf lain'}. Tetap buka dan ambil alih?`)) return;
        c = await crmOrderCall({ id: req.id, action: 'claim', force: true });
      }
      if (!c.ok) { alert(c.json.error || `Order belum bisa dibuka (${c.status}). Muat ulang daftar order dari CRM.`); setCrmRefresh(n => n + 1); return; }
      req = c.json.request || req; // pakai data TERBARU (CRM bisa saja baru mengedit order ini)
    } catch (err) { alert(`Order belum bisa dibuka: ${err.message}`); return; }
    openCrmRequestForm(req);
  };
  const openCrmRequestForm = (req) => {
    handleOpenAddModal();
    const blankJ = { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' };
    const orderer = (req.participants || []).find(p => p.isOrderer) || null;
    const ordererExisting = orderer ? (orderer.existingJamaahId || '') : (req.existingJamaahId || '');
    const ordererName = orderer ? orderer.fullName : (req.customerName || req.participants?.[0]?.fullName || '');
    const ordererPhone = orderer ? orderer.phone : req.customerPhone;
    // Identitas (NIK/paspor/lahir) dari CRM hanya dipakai untuk jamaah BARU; jamaah yang sudah terdaftar tidak ditimpa.
    const ident = (p) => ({ nik: p?.nik || '', passportNumber: p?.passportNumber || '', birthDate: p?.birthDate || '' });
    const pesertaList = (req.participants || []).map(p => {
      if (p.isOrderer) return { jamaahId: '__same_as_orderer__', newJamaah: { ...blankJ } };
      if (p.existingJamaahId) return { jamaahId: p.existingJamaahId, newJamaah: { ...blankJ } };
      return { jamaahId: '__new__', newJamaah: { ...blankJ, fullName: p.fullName, phone: toLocalPhone(p.phone), ...ident(p) } };
    });
    const knownLead = LEAD_SOURCE_OPTIONS.includes(req.leadSource) && req.leadSource !== 'Lainnya';
    const tc = req.closingTcId ? tcList.find(t => t.id === req.closingTcId && t.active !== false) : null;
    const pay = req.payment || null;
    const payAccountOk = pay?.accountId && financialAccounts.some(a => a.id === pay.accountId);
    const mkRow = (prefix, r, i) => ({ id: `${prefix}_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`, name: r.name, amount: Number(r.amount) || 0, notes: r.notes || '' });
    setFormData(prev => ({
      ...prev,
      packageId: req.packageId, roomType: req.roomType, paxCount: pesertaList.length, pesertaList,
      ordererId: ordererExisting || '__new__',
      leadSource: knownLead ? req.leadSource : 'Lainnya',
      leadSourceOther: knownLead ? '' : (req.leadSourceOther || (req.leadSource && req.leadSource !== 'Lainnya' ? req.leadSource : '') || 'WhatsApp (CRM WHI)'),
      ...(tc ? { closingSourceType: 'tc', closingSourceId: tc.id, closingSourceName: tc.name || '' } : {}),
      extraCharges: (req.extraCharges || []).map((r, i) => mkRow('chg', r, i)),
      extraDiscounts: (req.extraDiscounts || []).map((r, i) => mkRow('dsc', r, i)),
      ...(pay ? {
        initialPayment: String(pay.amount || ''), paymentMethod: pay.method || 'Transfer Bank', paymentStage: pay.stage || 'DP Awal',
        accountId: payAccountOk ? pay.accountId : '', paymentDate: pay.date || todayDateStr(),
        paymentNotes: `${pay.notes || 'DP Pendaftaran'} (via CRM: ${req.crmUserName || 'CRM'})`,
      } : {}),
    }));
    setNewOrdererForm({ ...blankJ, fullName: ordererExisting ? '' : ordererName, phone: ordererExisting ? '' : toLocalPhone(ordererPhone), ...(ordererExisting ? {} : ident(orderer)) });
    crmRequestRef.current = req; lastCreatedCodesRef.current = [];
    setCrmRequest(req);
  };
  // ---- Pengajuan setoran dari CRM: buka modal "Catat Setoran" yang sudah ada, terisi dari pengajuan ----
  const crmPaymentRef = useRef(null);
  const [crmPayment, setCrmPayment] = useState(null);
  const handleOpenPaymentFromCrm = (req) => {
    if (!canManagePayments) { alert('Cuma Finance & Super Admin yang boleh memproses setoran dari CRM.'); return false; }
    const ids = new Set(req.bookingIds || []);
    let items = bookings.filter(b => ids.has(b.id) && (b.status || 'active') === 'active');
    if (!items.length && req.groupCode) items = bookings.filter(b => (b.groupBookingCode || b.bookingCode) === req.groupCode && (b.status || 'active') === 'active');
    if (!items.length) { alert(`Booking ${req.groupCode || ''} tidak ditemukan atau sudah tidak aktif. Muat ulang halaman, atau tolak pengajuan ini dengan alasan.`); return false; }
    items = [...items].sort((a, b) => (a.groupPaxIndex ?? 0) - (b.groupPaxIndex ?? 0));
    const isGroup = !!items[0].groupBookingCode;
    handleOpenGroupPaymentModal({ code: isGroup ? items[0].groupBookingCode : items[0].bookingCode, items, primary: items[0], paxCount: items.length });
    const pay = req.payment || {};
    const accOk = pay.accountId && financialAccounts.some(a => a.id === pay.accountId);
    setGroupPaymentForm(prev => ({
      ...prev, amount: String(pay.amount || ''), paymentMethod: pay.method || 'Transfer Bank',
      paymentStage: PAYMENT_STAGES.includes(pay.stage) ? pay.stage : prev.paymentStage,
      accountId: accOk ? pay.accountId : '', date: pay.date || todayDateStr(),
      notes: `${pay.notes || 'Setoran Tambahan'} (via CRM: ${req.crmUserName || 'CRM'})`,
    }));
    crmPaymentRef.current = req; setCrmPayment(req);
    return true;
  };
  // Setelah setoran TERSIMPAN: tandai pengajuan selesai. Setoran sudah tercatat, jadi kegagalan di sini hanya diberi tahu.
  const finalizeCrmPayment = async () => {
    const req = crmPaymentRef.current; crmPaymentRef.current = null;
    if (!req) return;
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/staff/crm-orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ id: req.id, kind: 'payment', action: 'processed' }) });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
    } catch (err) {
      alert(`Setoran sudah tercatat, TAPI pengajuan CRM-nya belum bisa ditandai "diproses" (${err.message}). Buka "Order dari CRM" > Setoran, muat ulang; bila masih menunggu, hubungi admin sistem.`);
    } finally { setCrmPayment(null); setCrmRefresh(n => n + 1); }
  };
  useEffect(() => { if (!showGroupPaymentModal) { crmPaymentRef.current = null; setCrmPayment(null); } }, [showGroupPaymentModal]);

  // Setelah booking tersimpan: tandai order CRM sebagai diproses. Booking SUDAH tersimpan, jadi
  // kegagalan di sini hanya diberi tahu (tidak membatalkan apa pun) dan bisa ditandai ulang manual.
  const finalizeCrmRequest = async () => {
    const req = crmRequestRef.current; const codes = lastCreatedCodesRef.current;
    crmRequestRef.current = null; lastCreatedCodesRef.current = [];
    if (!req || !codes.length) return;
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/staff/crm-orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ id: req.id, action: 'processed', bookingCodes: codes }) });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
    } catch (err) {
      alert(`Booking ${codes.join(', ')} sudah tersimpan, TAPI order CRM-nya belum bisa ditandai "diproses" (${err.message}). Buka "Order dari CRM" lalu muat ulang; bila masih menunggu, hubungi admin sistem.`);
    } finally { setCrmRequest(null); setCrmRefresh(n => n + 1); }
  };
  useEffect(() => { if (!showModal) { releaseCrmClaim(crmRequestRef.current); crmRequestRef.current = null; setCrmRequest(null); } }, [showModal]);

  const handleOpenAddModal = () => {
    releaseCrmClaim(crmRequestRef.current); crmRequestRef.current = null; setCrmRequest(null); lastCreatedCodesRef.current = [];
    editOpenTokenRef.current += 1; // batalkan pembukaan Edit yang masih menunggu
    setEditingBookingId(null);
    setFormData({
      packageId: '', ordererId: '', pesertaList: [emptyPesertaEntry()],
      roomType: 'Quad', busGroup: 'Bus 1', paxCount: 1,
      initialPayment: '', paymentMethod: 'Transfer Bank', paymentStage: 'DP Awal', accountId: '', paymentNotes: 'DP Pendaftaran',
      paymentDate: todayDateStr(),
      extraCharges: [], extraDiscounts: [],
      closingSourceType: '', closingSourceId: '', closingSourceName: '',
      leadSource: '', leadSourceOther: '', transactionDate: ''
    });
    setEditBookingMinPaymentDate(null);
    setChargeDraft({ name: '', amount: '', notes: '' });
    setEditingChargeId(null);
    setDiscountDraft({ name: '', amount: '', notes: '' });
    setEditingDiscountId(null);
    setNewOrdererForm({ fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' });
    setShowModal(true);
  };

  const handleOpenEditModal = async (item) => {
    // Edit Booking (form penuh: identitas jamaah, room/bus, biaya
    // tambahan/diskon, closing source, dst) kebuka buat semua staf yang
    // punya canManageBookings, termasuk TC/Sales sekarang.
    if (!canManageBookings) {
      alert("Kamu tidak punya akses untuk mengedit booking ini.");
      return;
    }
    const openToken = ++editOpenTokenRef.current;
    setEditingBookingId(item.id);
    // Cari tanggal setoran paling awal yang udah tercatat buat booking ini,
    // buat batas atas field koreksi Tanggal Transaksi di bawah — field itu
    // sendiri masih Finance/Super Admin doang (canManagePayments), jadi
    // fetch-nya juga digantung ke situ, bukan canManageBookings.
    setEditBookingMinPaymentDate(null);
    if (canManagePayments) {
      const payments = await fetchPaymentHistory(item.id);
      const dates = (payments || [])
        .map(p => (p.createdAt ? String(p.createdAt).slice(0, 10) : null))
        .filter(Boolean)
        .sort();
      setEditBookingMinPaymentDate(dates.length > 0 ? dates[0] : null);
    }
    // Klik Edit di baris lain saat pengambilan riwayat masih berjalan: abaikan hasil yang basi supaya form tidak
    // berisi data booking A sementara yang disimpan adalah booking B.
    if (openToken !== editOpenTokenRef.current) return;
    setFormData({
      packageId: item.packageId || '',
      // Booking lama belum punya field Pemesan. Kalau ada namanya tapi ID-nya
      // kosong, arahkan ke opsi "Tambah Pemesan Baru" & prefill namanya biar
      // Finance/Admin gampang lengkapi datanya lewat Edit Booking.
      ordererId: item.ordererId || (item.ordererName ? '__new__' : ''),
      // Edit selalu berkaitan sama 1 booking/pax existing — Daftar Peserta cuma 1
      // entry, di-preselect ke jamaahId booking ini, tapi tetap bisa diganti.
      pesertaList: [{ jamaahId: item.jamaahId || '', newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' } }],
      roomType: item.roomType || 'Quad',
      busGroup: item.busGroup || 'Bus 1',
      paxCount: 1,
      initialPayment: '',
      paymentMethod: 'Transfer Bank',
      paymentStage: suggestPaymentStage({ totalAmount: item.totalAmount, totalPaid: item.totalPaid, dp2Paid: item.dp2Paid, amount: 0 }),
      accountId: '',
      paymentNotes: 'Setoran Tambahan',
      paymentDate: todayDateStr(),
      // Prefill Biaya Tambahan & Potongan Harga booking ini kalau sebelumnya
      // udah pernah diisi.
      extraCharges: item.extraCharges || [],
      extraDiscounts: item.extraDiscounts || [],
      // Prefill Sumber Closing kalau sebelumnya udah pernah diisi (biar bisa
      // dikoreksi belakangan, misal salah pilih TC pas awal input).
      closingSourceType: item.closingSourceType || '',
      closingSourceId: item.closingSourceId || '',
      closingSourceName: item.closingSourceName || '',
      // Prefill Sumber Lead — kalau nilai tersimpannya persis salah satu
      // opsi baku, pilih langsung di dropdown; kalau nggak (teks bebas dari
      // "Lainnya" atau data lama), arahkan ke opsi "Lainnya" + isi teksnya.
      leadSource: item.leadSource
        ? (LEAD_SOURCE_OPTIONS.includes(item.leadSource) ? item.leadSource : 'Lainnya')
        : '',
      leadSourceOther: item.leadSource && !LEAD_SOURCE_OPTIONS.includes(item.leadSource) ? item.leadSource : '',
      // Tanggal Transaksi (Koreksi) — prefill dari createdAt booking ini.
      // Cuma dipakai/ditampilkan kalau canManagePayments (Finance/Super
      // Admin); TC/Sales nggak lihat field ini soalnya field ini nentuin
      // periode laporan keuangan (Closing TC, P&L, Sumber Lead per Bulan).
      transactionDate: item.createdAt ? String(item.createdAt).slice(0, 10) : ''
    });
    setChargeDraft({ name: '', amount: '', notes: '' });
    setEditingChargeId(null);
    setDiscountDraft({ name: '', amount: '', notes: '' });
    setEditingDiscountId(null);
    setNewOrdererForm({ fullName: item.ordererName || '', phone: '', nik: '', passportNumber: '', birthDate: '' });
    setShowModal(true);
  };

  // ===== Drawer Booking: deteksi perubahan yang belum disimpan =====
  // Foto isi form saat drawer dibuka; saat ditutup (ESC / klik latar / X) bila isinya sudah berubah, tanya dulu
  // supaya isian panjang (peserta, biaya, setoran) tidak hilang karena salah klik.
  const bookingFormSnapshot = () => JSON.stringify([formData, newOrdererForm, chargeDraft, discountDraft]);
  useEffect(() => {
    initialBookingFormRef.current = showModal ? bookingFormSnapshot() : null;
    setConfirmDiscardBk(false);
  }, [showModal]); // eslint-disable-line react-hooks/exhaustive-deps
  const isBookingDirty = showModal && initialBookingFormRef.current !== null && initialBookingFormRef.current !== bookingFormSnapshot();
  const requestCloseBooking = () => {
    if (isSavingBooking) return;
    if (isBookingDirty) { setConfirmDiscardBk(true); return; }
    setShowModal(false);
  };
  // Enter di kolom mini-form Biaya Tambahan / Potongan = tambah baris (bukan mengirim seluruh booking).
  const onDraftEnter = (fn) => (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); fn(); } };

  // ===== Handler baris dinamis Biaya Tambahan & Potongan Harga — Form Registrasi/Edit Booking =====
  const handleSaveChargeRow = () => {
    const name = (chargeDraft.name || '').trim();
    const amount = Number(chargeDraft.amount) || 0;
    if (!name) { alert('Nama biaya wajib diisi.'); return; }
    if (!(amount > 0)) { alert('Jumlah biaya harus lebih dari 0. Untuk potongan harga, pakai bagian Potongan Harga.'); return; }
    setFormData(prev => {
      const list = prev.extraCharges || [];
      if (editingChargeId) {
        return { ...prev, extraCharges: list.map(c => c.id === editingChargeId ? { ...c, name, amount, notes: chargeDraft.notes || '' } : c) };
      }
      const newRow = { id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name, amount, notes: chargeDraft.notes || '' };
      return { ...prev, extraCharges: [...list, newRow] };
    });
    setChargeDraft({ name: '', amount: '', notes: '' });
    setEditingChargeId(null);
  };
  const handleEditChargeRow = (row) => {
    setEditingChargeId(row.id);
    setChargeDraft({ name: row.name || '', amount: row.amount ?? '', notes: row.notes || '' });
  };
  const handleCancelChargeEdit = () => {
    setEditingChargeId(null);
    setChargeDraft({ name: '', amount: '', notes: '' });
  };
  const handleDeleteChargeRow = (id) => {
    setFormData(prev => ({ ...prev, extraCharges: (prev.extraCharges || []).filter(c => c.id !== id) }));
    if (editingChargeId === id) handleCancelChargeEdit();
  };

  const handleSaveDiscountRow = () => {
    const name = (discountDraft.name || '').trim();
    const amount = Number(discountDraft.amount) || 0;
    if (!name) { alert('Nama diskon wajib diisi.'); return; }
    if (!(amount > 0)) { alert('Jumlah diskon harus lebih dari 0.'); return; }
    setFormData(prev => {
      const list = prev.extraDiscounts || [];
      if (editingDiscountId) {
        return { ...prev, extraDiscounts: list.map(d => d.id === editingDiscountId ? { ...d, name, amount, notes: discountDraft.notes || '' } : d) };
      }
      const newRow = { id: `dsc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name, amount, notes: discountDraft.notes || '' };
      return { ...prev, extraDiscounts: [...list, newRow] };
    });
    setDiscountDraft({ name: '', amount: '', notes: '' });
    setEditingDiscountId(null);
  };
  const handleEditDiscountRow = (row) => {
    setEditingDiscountId(row.id);
    setDiscountDraft({ name: row.name || '', amount: row.amount ?? '', notes: row.notes || '' });
  };
  const handleCancelDiscountEdit = () => {
    setEditingDiscountId(null);
    setDiscountDraft({ name: '', amount: '', notes: '' });
  };
  const handleDeleteDiscountRow = (id) => {
    setFormData(prev => ({ ...prev, extraDiscounts: (prev.extraDiscounts || []).filter(d => d.id !== id) }));
    if (editingDiscountId === id) handleCancelDiscountEdit();
  };

  // ===== Handler baris dinamis Biaya Tambahan & Potongan Harga — Modal Edit Grup =====
  const handleSaveGroupChargeRow = () => {
    const name = (groupChargeDraft.name || '').trim();
    const amount = Number(groupChargeDraft.amount) || 0;
    if (!name) { alert('Nama biaya wajib diisi.'); return; }
    if (!(amount > 0)) { alert('Jumlah biaya harus lebih dari 0. Untuk potongan harga, pakai bagian Potongan Harga.'); return; }
    setGroupEditForm(prev => {
      const list = prev.extraCharges || [];
      if (editingGroupChargeId) {
        return { ...prev, extraCharges: list.map(c => c.id === editingGroupChargeId ? { ...c, name, amount, notes: groupChargeDraft.notes || '' } : c) };
      }
      const newRow = { id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name, amount, notes: groupChargeDraft.notes || '' };
      return { ...prev, extraCharges: [...list, newRow] };
    });
    setGroupChargeDraft({ name: '', amount: '', notes: '' });
    setEditingGroupChargeId(null);
  };
  const handleEditGroupChargeRow = (row) => {
    setEditingGroupChargeId(row.id);
    setGroupChargeDraft({ name: row.name || '', amount: row.amount ?? '', notes: row.notes || '' });
  };
  const handleCancelGroupChargeEdit = () => {
    setEditingGroupChargeId(null);
    setGroupChargeDraft({ name: '', amount: '', notes: '' });
  };
  const handleDeleteGroupChargeRow = (id) => {
    setGroupEditForm(prev => ({ ...prev, extraCharges: (prev.extraCharges || []).filter(c => c.id !== id) }));
    if (editingGroupChargeId === id) handleCancelGroupChargeEdit();
  };

  const handleSaveGroupDiscountRow = () => {
    const name = (groupDiscountDraft.name || '').trim();
    const amount = Number(groupDiscountDraft.amount) || 0;
    if (!name) { alert('Nama diskon wajib diisi.'); return; }
    if (!(amount > 0)) { alert('Jumlah diskon harus lebih dari 0.'); return; }
    setGroupEditForm(prev => {
      const list = prev.extraDiscounts || [];
      if (editingGroupDiscountId) {
        return { ...prev, extraDiscounts: list.map(d => d.id === editingGroupDiscountId ? { ...d, name, amount, notes: groupDiscountDraft.notes || '' } : d) };
      }
      const newRow = { id: `dsc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name, amount, notes: groupDiscountDraft.notes || '' };
      return { ...prev, extraDiscounts: [...list, newRow] };
    });
    setGroupDiscountDraft({ name: '', amount: '', notes: '' });
    setEditingGroupDiscountId(null);
  };
  const handleEditGroupDiscountRow = (row) => {
    setEditingGroupDiscountId(row.id);
    setGroupDiscountDraft({ name: row.name || '', amount: row.amount ?? '', notes: row.notes || '' });
  };
  const handleCancelGroupDiscountEdit = () => {
    setEditingGroupDiscountId(null);
    setGroupDiscountDraft({ name: '', amount: '', notes: '' });
  };
  const handleDeleteGroupDiscountRow = (id) => {
    setGroupEditForm(prev => ({ ...prev, extraDiscounts: (prev.extraDiscounts || []).filter(d => d.id !== id) }));
    if (editingGroupDiscountId === id) handleCancelGroupDiscountEdit();
  };

  // Sesuaikan panjang Daftar Peserta saat Jumlah Pax berubah: nambah -> tambah
  // slot kosong di akhir, ngurangin -> potong dari akhir, minimal tetap 1.
  //
  // Field-nya sengaja dibiarin bisa KOSONG sementara pas lagi diketik ulang
  // (khususnya kerasa banget di HP): kalau langsung di-clamp jadi 1 begitu
  // dikosongin, angka "1" balik muncul lagi di tengah proses ngetik, jadi TC
  // harus blok/select-all dulu baru bisa ganti ke misal "3". Clamp ke rentang
  // 1-20 baru dipaksain pas field-nya di-blur (ninggalin field ini) lewat
  // handlePaxCountBlur di bawah, bukan di setiap ketikan.
  const handlePaxCountChange = (value) => {
    if (value === '') {
      setFormData(prev => ({ ...prev, paxCount: '' }));
      return;
    }
    const count = Math.max(1, Math.min(20, Math.floor(Number(value)) || 1));
    setFormData(prev => {
      const currentList = prev.pesertaList || [];
      // Daftar peserta hanya DIPERBESAR saat mengetik. Memperkecilnya ditunda sampai kolom ditinggalkan (blur):
      // mengganti 5 -> 10 dengan mengetik "1" lalu "0" dulu membuang isian Peserta 2-5.
      const newList = count > currentList.length
        ? [...currentList, ...Array.from({ length: count - currentList.length }, () => emptyPesertaEntry())]
        : currentList;
      return { ...prev, paxCount: count, pesertaList: newList };
    });
  };

  // Dipanggil pas field Jumlah Pax kehilangan fokus — jaga-jaga kalau
  // ditinggal dalam keadaan kosong/nggak valid, balikin ke angka wajar
  // (minimal 1) sekalian nyamain lagi panjang Daftar Peserta-nya.
  const handlePaxCountBlur = () => {
    setFormData(prev => {
      const count = Math.max(1, Math.min(20, Math.floor(Number(prev.paxCount)) || 1));
      const currentList = prev.pesertaList || [];
      if (count === Number(prev.paxCount) && currentList.length === count) return prev;
      let newList;
      if (count > currentList.length) {
        const additions = Array.from({ length: count - currentList.length }, () => emptyPesertaEntry());
        newList = [...currentList, ...additions];
      } else {
        newList = currentList.slice(0, Math.max(1, count));
      }
      return { ...prev, paxCount: count, pesertaList: newList };
    });
  };

  // Ganti pilihan jamaah (existing / __new__) utk satu slot Daftar Peserta.
  // Ada 1 opsi tambahan khusus Peserta 1: "__same_as_orderer__" — biar staff
  // nggak perlu pilih/ketik ulang data yang sama kalau Pemesan-nya juga ikut
  // berangkat sebagai Peserta 1. Kalau Pemesannya udah ada di Data Master
  // Jamaah, disimpan sebagai penanda "__same_as_orderer__" (BUKAN disalin
  // jadi entry jamaah baru yang terpisah) — pas submit, Peserta 1 bakal
  // nempel langsung ke id Pemesan yang sama (baik yang udah ada di Data
  // Master Jamaah, maupun yang baru aja dibuat dari "Tambah Pemesan Baru").
  // Awalnya sempat salah bikin salinan data baru (lihat handleSubmit versi
  // lama) — akibatnya kalau Pemesannya "Tambah Baru", Peserta 1 ikut bikin
  // 1 dokumen jamaah terpisah lagi dari data yang sama persis, jadi dobel
  // di Data Master Jamaah. Sekarang cukup 1 dokumen jamaah buat 2 peran itu.
  const handlePesertaJamaahIdChange = (idx, value) => {
    if (value === '__same_as_orderer__') {
      if (!formData.ordererId) {
        alert("Pilih Pemesan-nya dulu di atas sebelum pakai opsi \"Sama dengan Pemesan\".");
        return;
      }
      if (formData.ordererId === '__new__' && !newOrdererForm.fullName.trim()) {
        alert("Isi dulu Nama Lengkap Pemesan Baru di atas sebelum pakai opsi \"Sama dengan Pemesan\".");
        return;
      }
      setFormData(prev => {
        const updated = [...prev.pesertaList];
        updated[idx] = { ...updated[idx], jamaahId: '__same_as_orderer__', newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' } };
        return { ...prev, pesertaList: updated };
      });
      return;
    }
    setFormData(prev => {
      const updated = [...prev.pesertaList];
      updated[idx] = { ...updated[idx], jamaahId: value };
      return { ...prev, pesertaList: updated };
    });
  };

  // Ganti isian form "Tambah Jamaah Baru" utk satu slot Daftar Peserta
  const handlePesertaNewJamaahChange = (idx, field, value) => {
    setFormData(prev => {
      const updated = [...prev.pesertaList];
      const nextNewJamaah = { ...updated[idx].newJamaah, [field]: value };
      // Auto-isi Tanggal Lahir dari NIK begitu NIK-nya lengkap 16 digit —
      // CUMA kalau field Tanggal Lahir-nya masih kosong, biar nggak nimpa
      // koreksi manual yang udah diketik staf sebelumnya.
      if (field === 'nik' && !nextNewJamaah.birthDate) {
        const nikInfo = deriveBirthInfoFromNik(value);
        if (nikInfo) nextNewJamaah.birthDate = nikInfo.birthDate;
      }
      updated[idx] = { ...updated[idx], newJamaah: nextNewJamaah };
      return { ...prev, pesertaList: updated };
    });
  };

  const handleDeleteBooking = async (item) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh menghapus booking.");
      return;
    }
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', item.id));
      const paySnap = await getDocs(q);

      if (!paySnap.empty) {
        alert(`Booking ${item.bookingCode} tidak dapat dihapus karena masih memiliki ${paySnap.size} riwayat transaksi pembayaran di Arus Kas.\n\nSilakan hapus semua riwayat pembayaran jamaah ini terlebih dahulu di menu Arus Kas/Riwayat Setoran.`);
        return;
      }

      // Sama kayak hapus grup — cek juga link komisi Mitra/Agen yang nempel
      // ke pemesanan ini. Kode "pemesanan" yang dipakai modul Mitra & Agen
      // adalah groupBookingCode kalau ada (booking ini bagian dari rombongan),
      // fallback ke bookingCode sendiri kalau ini booking single-pax berdiri
      // sendiri (harus SAMA persis dengan cara AgentsModule.jsx ngelompokkin
      // `b.groupBookingCode || b.bookingCode` — sebelumnya di sini cuma pakai
      // bookingCode doang, jadi kalau yang dihapus adalah salah satu pax dari
      // rombongan, pengecekan ini nggak pernah ketemu linknya sama sekali).
      const matchCode = item.groupBookingCode || item.bookingCode;
      const partnerLinkQ = query(collection(db, 'partner_bookings'), where('groupBookingCode', '==', matchCode));
      const partnerLinkSnap = await getDocs(partnerLinkQ);

      if (!partnerLinkSnap.empty) {
        const partnerId = partnerLinkSnap.docs[0].data().partnerId;
        const partnerName = partnerLinkSnap.docs[0].data().partnerName || '-';
        const payQ = query(collection(db, 'partner_commission_payments'), where('partnerId', '==', partnerId));
        const paySnapPartner = await getDocs(payQ);
        if (!paySnapPartner.empty) {
          alert(`Booking ${item.bookingCode} tidak dapat dihapus karena pemesanan ini sudah terhubung ke Mitra/Agen "${partnerName}" yang sudah punya riwayat pembayaran komisi.\n\nHapus dulu riwayat pembayaran komisi "${partnerName}" di menu Mitra & Agen > Pembayaran Komisi, baru booking ini bisa dihapus (link komisinya akan otomatis ikut terhapus).`);
          return;
        }
      }

      // Booking lain yang MASIH ada & masih share kode pemesanan yang sama
      // (berarti item ini cuma salah satu pax dari rombongan, bukan satu-
      // satunya) — kalau masih ada sisa, link komisi mitra JANGAN ikut
      // dihapus (pax lain di rombongan itu masih valid & masih butuh link-nya),
      // cukup diinget-inget aja ke staff biar paxCount/nominal komisinya
      // dicek manual di modul Mitra & Agen.
      const siblingStillExists = !partnerLinkSnap.empty && bookings.some(b => b.id !== item.id && (b.groupBookingCode || b.bookingCode) === matchCode);

      const partnerWarning = !partnerLinkSnap.empty
        ? (siblingStillExists
            ? `\n\nPemesanan ini masih terhubung ke Mitra/Agen "${partnerLinkSnap.docs[0].data().partnerName || '-'}" — karena masih ada pax lain di rombongan yang sama, link komisinya TIDAK ikut dihapus, tapi jumlah pax/nominalnya perlu dicek ulang manual di menu Mitra & Agen.`
            : `\n\nBooking ini juga masih terhubung ke Mitra/Agen "${partnerLinkSnap.docs[0].data().partnerName || '-'}" — link komisinya akan ikut terhapus.`)
        : '';
      if (!confirm(`Apakah Anda yakin ingin menghapus booking ${item.bookingCode}?${partnerWarning}`)) return;

      await deleteDoc(doc(db, 'bookings', item.id));
      // Booking-nya beneran hilang dari sistem — jurnal apapun yang nempel
      // ke booking ini (piutang awal, koreksi edit, dst) WAJIB ikut dihapus,
      // kalau nggak Piutang Jamaah di Neraca bakal kelebihan catat selamanya
      // buat booking yang udah nggak ada ini (lihat catatan lengkap di
      // deleteAllJournalEntriesForBooking, lib/journal.js).
      await deleteAllJournalEntriesForBooking(item.id).catch(err => {
        console.error('Gagal menghapus jurnal booking yang dihapus:', err);
        alert(`Booking berhasil dihapus, TAPI jurnal yang nempel ke booking ini GAGAL ikut dihapus (${err.message}). Piutang Jamaah di Neraca bisa kelebihan catat sampai dikoreksi manual — segera lapor ke tim IT/Finance.`);
      });

      if (!partnerLinkSnap.empty && !siblingStillExists) {
        await Promise.all(partnerLinkSnap.docs.map(d => deleteDoc(d.ref)));
      }

      // Booking-nya udah kehapus — perlengkapan (equipment_distribution) yang
      // nempel ke booking ini juga harus dibersihin. Yang statusnya "given"
      // (udah diserahin fisiknya) stoknya wajib dibalikin dulu ke Data Master
      // Barang, baru record distribusinya dihapus (kalau nggak, stok gudang
      // bakal keliatan kurang padahal barangnya nggak pernah kepakai lagi).
      try {
        const equipQ = query(collection(db, 'equipment_distribution'), where('bookingId', '==', item.id));
        const equipSnap = await getDocs(equipQ);
        if (!equipSnap.empty) {
          await Promise.all(equipSnap.docs.map(async (d) => {
            const data = d.data();
            if (data.given === true) {
              await updateDoc(doc(db, 'equipment_items', data.itemId), { stock: increment(Number(data.qty) || 1) });
            }
            await deleteDoc(d.ref);
          }));
        }
      } catch (equipErr) {
        console.error('Gagal mengembalikan stok perlengkapan:', equipErr);
      }

      // Kuota cuma dilepas kalau booking ini statusnya masih 'active' pas
      // dihapus — kalau udah 'cancelled' atau 'rescheduled' sebelumnya,
      // kuotanya udah kelepas duluan di proses itu (lihat handleCancelSubmit
      // & handleRescheduleSubmit). Tanpa pengecekan ini, hapus booking yang
      // udah cancelled/rescheduled bakal nambah kuota LAGI (dobel-lepas) dan
      // bikin paket keliatan punya seat lebih banyak dari kapasitas aslinya.
      if (item.packageId && (item.status || 'active') === 'active') {
        // Pakai increment() (atomic di server) — bukan baca-lalu-tulis dari
        // client — supaya nggak salah hitung kalau ada aksi lain yang
        // barengan ubah kuota paket yang sama. Dibungkus try/catch sendiri:
        // booking-nya udah kehapus duluan, jangan sampai gagal nambah balik
        // kuota (mis. paketnya udah kehapus juga) bikin proses ini error.
        try {
          await updateDoc(doc(db, 'packages', item.packageId), { quotaRemaining: increment(1) });
        } catch (quotaErr) {
          console.error('Gagal mengembalikan kuota paket:', quotaErr);
        }
      }

      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Booking',
        targetLabel: item.jamaahName || item.bookingCode,
        details: `Menghapus booking ${item.bookingCode} an. ${item.jamaahName || '-'}.`
      });
    } catch (err) {
      alert("Gagal menghapus booking: " + err.message);
    }
  };

  // ============ ALUR BATALKAN / RESCHEDULE BOOKING ============

  const handleOpenActionModal = (item, mode) => {
    if (mode === 'reschedule' && !canReschedule) {
      alert("Cuma Finance & Super Admin yang boleh reschedule booking.");
      return;
    }
    if (mode === 'cancel' && !canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh membatalkan booking & proses refund.");
      return;
    }
    setSelectedBookingForAction(item);
    setActionMode(mode);
    setCancelForm({
      refundAmount: item.totalPaid || 0,
      refundMethod: 'Transfer Bank',
      refundAccountId: '',
      reason: '',
      cancellationFee: '',
      extraIds: []
    });
    setRescheduleForm({
      newPackageId: '',
      roomType: item.roomType || 'Quad',
      busGroup: item.busGroup || 'Bus 1'
    });
    setShowActionModal(true);
  };

  // Melepas kembali kuota seat ke paket terkait (dipakai saat batal/reschedule).
  // Pakai increment() (atomic di server), bukan baca-lalu-tulis dari client,
  // supaya nggak salah hitung kalau ada booking lain yang barengan ubah
  // kuota paket yang sama.
  const releaseQuotaToPackage = async (packageId) => {
    if (!packageId) return;
    try {
      await updateDoc(doc(db, 'packages', packageId), { quotaRemaining: increment(1) });
    } catch (quotaErr) {
      console.error('Gagal mengembalikan kuota paket:', quotaErr);
    }
  };

  // "Reservasi" kuota seat — cek sisa seat DAN kurangi kuotanya dalam SATU
  // Firestore transaction (read + write atomik di server), bukan lagi pola
  // "cek dari state client dulu, baru increment belakangan" seperti
  // sebelumnya. Pola lama itu rawan race condition: 2 staff yang submit
  // booking buat seat TERAKHIR yang sama hampir bersamaan bisa sama-sama
  // lolos pengecekan (soalnya masing-masing masih baca quotaRemaining dari
  // cache/state lama), dan kuota jadi minus (overbooking) tanpa error sama
  // sekali. Dengan transaction, baca-cek-tulis-nya dijamin server nggak
  // ke-interleave sama transaction lain yang nyentuh dokumen paket yang
  // sama — submit kedua otomatis gagal dgn pesan yang jelas, bukan diam2 lolos.
  // Dipanggil SEBELUM booking/pembayaran dibuat di tiap alur, biar kalau
  // kuotanya ternyata udah keburu habis, belum ada booking baru yang
  // kelanjur tercipta. Lempar InsufficientQuotaError (didefinisikan di luar
  // komponen, di atas) kalau kuotanya kurang.
  const reserveQuota = async (packageId, count) => {
    const pkgRef = doc(db, 'packages', packageId);
    await runTransaction(db, async (transaction) => {
      const pkgSnap = await transaction.get(pkgRef);
      if (!pkgSnap.exists()) {
        throw new Error('Paket travel ini tidak ditemukan (mungkin sudah dihapus).');
      }
      const current = Number(pkgSnap.data().quotaRemaining) || 0;
      if (current < count) {
        throw new InsufficientQuotaError(current);
      }
      transaction.update(pkgRef, { quotaRemaining: current - count });
    });
  };

  // Saldo Deposit nempel ke Pemesan (data di collection 'jamaah'), bukan ke
  // booking. delta positif = nambah saldo (top up / konversi refund batal),
  // delta negatif = pakai saldo buat bayar. Tiap perubahan juga dicatat ke
  // 'deposit_ledger' biar ada riwayatnya.
  // `date` opsional (dipakai reschedule biar entri top-up deposit-nya
  // dated tanggal setoran ASLI, bukan tanggal aksi ini diproses) —
  // default tetap "sekarang" kalau nggak dikasih, jadi semua pemanggil
  // lain (batal/refund, pemakaian saldo deposit buat bayar setoran, dst)
  // nggak berubah behaviornya sama sekali.
  // 7 Des 2026: penjagaan paket yang omzet & HPP-nya sudah "Diakui".
  // Jurnal "Akui Pendapatan" memindahkan nominal paket dari Pendapatan
  // Diterima Dimuka ke Pendapatan (+ PPN Keluaran) SEKALI di tanggal
  // pengakuan. Perubahan angka sesudahnya (batal/refund, reschedule, ubah
  // tagihan, setoran baru/edit/hapus, peserta baru) nggak ikut kepindah, jadi
  // Laba Rugi, PPN Keluaran & Neraca selisih. Sama kayak pembayaran vendor di
  // modul Keuangan: wajib Batalkan Pengakuan dulu, lakukan perubahannya, lalu
  // Akui Pendapatan lagi (tanggal pengakuannya otomatis kembali ke tanggal
  // sebelumnya, jadi semuanya tetap masuk bulan pengakuan itu).
  // Status paketnya dibaca LANGSUNG dari database (bukan state lokal) biar
  // nggak salah blok/lolos kalau pengakuannya baru diubah di tab lain.
  const blockIfPackageRecognized = async (packageIds, actionLabel) => {
    const ids = Array.from(new Set((Array.isArray(packageIds) ? packageIds : [packageIds]).filter(Boolean)));
    for (const id of ids) {
      const snap = await getDoc(doc(db, 'packages', id));
      const pkg = snap.exists() ? snap.data() : null;
      if (pkg?.revenueRecognized) {
        alert(`${actionLabel} tidak bisa dilakukan karena omzet & HPP paket "${pkg.name || id}" sudah "Diakui" dan sudah masuk Laporan Laba Rugi.\n\nBatalkan dulu pengakuan pendapatan paket ini (Laporan Keuangan → Laba Rugi → "Batalkan Pengakuan"), lakukan perubahannya, lalu klik "Akui Pendapatan" lagi — tanggal pengakuannya otomatis kembali ke tanggal sebelumnya.`);
        return true;
      }
    }
    return false;
  };

  // Perbaikan audit 7 Des 2026 (#3): kode booking/grup DIJAMIN unik.
  // Dulu kodenya cuma `BK-`/`GRP-` + 6 digit terakhir jam sistem (ms), yang
  // berulang tiap ~16,7 menit — makin banyak booking makin besar peluang
  // kembar (±39% di 1.000 booking, ±86% di 2.000). Kode grup yang kembar
  // bikin dua rombongan beda kebaca jadi SATU grup (Batalkan/Reschedule/
  // Bayar Grup bisa ikut kena ke rombongan orang lain). Sekarang tiap kode
  // dicek dulu ke database (bookingCode & groupBookingCode), kalau udah
  // dipakai dibikin ulang. Format tetap PREFIX-6 digit biar tampilannya sama.
  const generateUniqueBookingCode = async (prefix) => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const digits = attempt === 0
        ? Date.now().toString().slice(-6)
        : String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
      const code = `${prefix}-${digits}`;
      const [byCode, byGroup] = await Promise.all([
        getDocs(query(collection(db, 'bookings'), where('bookingCode', '==', code))),
        getDocs(query(collection(db, 'bookings'), where('groupBookingCode', '==', code))),
      ]);
      if (byCode.empty && byGroup.empty) return code;
    }
    throw new Error('Gagal membuat kode booking unik setelah 10 kali percobaan, coba simpan ulang.');
  };

  // Perbaikan audit 7 Des 2026 (#2): setoran yang dibayar pakai "Saldo
  // Deposit" dihapus / nominalnya diedit -> Saldo Deposit Pemesan ikut
  // dikembalikan / disesuaikan. Sebelumnya saldo yang udah kepotong hilang
  // begitu aja, padahal jurnalnya (Utang Deposit Jamaah) ikut dihapus/diubah,
  // jadi saldo deposit customer & akun 2101 di Neraca nggak cocok lagi.
  // amount positif = saldo dikembalikan ke customer, negatif = dipotong lagi.
  const restoreDepositForPayment = async (booking, amount, notes) => {
    const amt = Math.round(Number(amount) || 0);
    if (amt === 0 || !booking?.ordererId) return;
    await adjustDepositBalance(
      booking.ordererId, booking.ordererName, amt,
      amt > 0 ? 'usage_reversal' : 'usage', notes,
      booking.groupBookingCode || booking.bookingCode || ''
    );
  };
  // Cek sebelum nulis apapun: setoran Saldo Deposit wajib punya Pemesan (biar
  // saldonya bisa dikembalikan), dan kalau nominalnya NAIK saldo pemesan harus
  // cukup. Balik false (+ alert) kalau nggak lolos.
  const validateDepositPaymentChange = async (booking, extraDeduction) => {
    if (!booking?.ordererId) {
      alert('Setoran ini dibayar pakai Saldo Deposit, tapi booking-nya nggak punya data Pemesan — saldo deposit nggak bisa disesuaikan otomatis. Isi dulu Pemesan di Edit Booking, atau hubungi tim IT/Finance.');
      return false;
    }
    const need = Math.round(Number(extraDeduction) || 0);
    if (need > 0) {
      const snap = await getDoc(doc(db, 'jamaah', booking.ordererId));
      const balance = Number(snap.exists() ? snap.data().depositBalance || 0 : 0);
      if (need > balance) {
        alert(`Saldo Deposit Pemesan tidak cukup buat menaikkan nominal setoran ini. Saldo saat ini: Rp ${balance.toLocaleString('id-ID')}, tambahan yang dibutuhkan: Rp ${need.toLocaleString('id-ID')}.`);
        return false;
      }
    }
    return true;
  };

  const adjustDepositBalance = async (customerId, customerName, delta, type, notes, bookingCode, date) => {
    if (!customerId || !delta) return;
    await updateDoc(doc(db, 'jamaah', customerId), { depositBalance: increment(delta) });
    await addDoc(collection(db, 'deposit_ledger'), {
      customerId,
      customerName: customerName || '-',
      type,
      amount: delta,
      notes: notes || '',
      bookingCode: bookingCode || '',
      createdAt: date || new Date().toISOString()
    });
  };

  // ============ Kelebihan Bayar -> Saldo Deposit Pemesan ============
  // Cek dulu apakah nominal setoran melebihi sisa tagihan. Kalau iya, minta
  // konfirmasi: sisa tagihan dicatat sebagai pembayaran booking, kelebihannya
  // otomatis jadi Saldo Deposit Pemesan (pola sama persis dgn "Titip Deposit"
  // di modul Keuangan: Dr Kas/Bank, Cr Utang Deposit Jamaah).
  const checkOverpayment = ({ amount, remaining, method, orderer, mdrAmount = 0, label }) => {
    const rem = Math.max(0, Math.round(Number(remaining) || 0));
    const excess = Math.max(0, Math.round(amount) - rem);
    if (excess <= 0) return { ok: true, applied: amount, excess: 0 };
    if (method === 'Saldo Deposit') {
      alert(`Nominal (Rp ${amount.toLocaleString('id-ID')}) lebih besar dari sisa tagihan (Rp ${rem.toLocaleString('id-ID')}). Kalau bayar pakai Saldo Deposit, nominalnya nggak boleh melebihi sisa tagihan.`);
      return { ok: false };
    }
    if (!orderer?.id) {
      alert('Nominal melebihi sisa tagihan, tapi Pemesan belum terdata, jadi kelebihannya nggak bisa dimasukkan ke Saldo Deposit. Isi Pemesan dulu atau kurangi nominalnya.');
      return { ok: false };
    }
    if (mdrAmount > 0) {
      alert(`Setoran via EDC nggak boleh melebihi sisa tagihan (nominal Rp ${amount.toLocaleString('id-ID')}, sisa tagihan Rp ${rem.toLocaleString('id-ID')}), karena potongan MDR dihitung dari total yang digesek. Isi nominal sebesar sisa tagihan, lalu catat kelebihannya lewat Titip Deposit di modul Keuangan.`);
      return { ok: false };
    }
    const okConfirm = window.confirm(
      `Nominal setoran Rp ${amount.toLocaleString('id-ID')} lebih besar dari sisa tagihan Rp ${rem.toLocaleString('id-ID')}.\n\n` +
      `- Rp ${rem.toLocaleString('id-ID')} dicatat sebagai pembayaran ${label}\n` +
      `- Kelebihan Rp ${excess.toLocaleString('id-ID')} otomatis masuk Saldo Deposit ${orderer.name || 'Pemesan'}\n\nLanjut?`
    );
    return { ok: okConfirm, applied: amount - excess, excess };
  };

  const recordExcessToDeposit = async ({ customerId, customerName, amount, accountId, bookingCode, date }) => {
    if (!customerId || !amount || amount <= 0) return;
    const account = financialAccounts.find(a => a.id === accountId);
    const ledgerDocId = `deposit_${customerId}_${Date.now()}`;
    await updateDoc(doc(db, 'jamaah', customerId), { depositBalance: increment(amount) });
    await setDoc(doc(db, 'deposit_ledger', ledgerDocId), {
      customerId,
      customerName: customerName || '-',
      type: 'topup',
      amount,
      notes: `Kelebihan bayar booking ${bookingCode}`,
      bookingCode: bookingCode || '',
      createdAt: date,
      accountId,
      accountName: account?.name || ''
    });
    await adjustAccountBalance(accountId, amount, {
      description: `Kelebihan Bayar ${bookingCode} masuk Saldo Deposit - ${customerName || '-'}`,
      reference: bookingCode || '',
      source: 'deposit_topup',
      date,
      sourceDocId: ledgerDocId
    });
    await postDepositTopup({
      sourceDocId: ledgerDocId, jamaahName: customerName, amount,
      accountId, accountName: account?.name || '', date,
      createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
    }).catch(err => {
      console.error('Gagal posting jurnal kelebihan bayar:', err);
      alert(`Kelebihan bayar masuk Saldo Deposit & Kas/Bank sudah disesuaikan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan belum akurat sampai dikoreksi, segera lapor ke tim IT/Finance.`);
    });
  };

  // ============ Kelebihan Bayar karena TAGIHAN turun -> Saldo Deposit ============
  // Kasus: booking sudah lunas, lalu total tagihan direvisi turun (misal revisi
  // paspor) sehingga total terbayar > tagihan. Uangnya sudah ada di Kas/Bank,
  // jadi yang dipindah cuma pencatatannya: Saldo Deposit pemesan naik, 1 baris
  // pembayaran minus ("Pindah ke Deposit") bikin total terbayar pas lagi dengan
  // tagihan, jurnal Dr Piutang Jamaah / Cr Utang Deposit Jamaah (Kas/Bank tetap).
  const DEPOSIT_CONV_BLOCK_MSG = 'Baris "Pindah ke Deposit" ini sudah menambah Saldo Deposit pemesan, jadi nggak bisa diedit atau dihapus dari sini. Koreksi saldonya lewat Keuangan > Riwayat Deposit Jamaah.';

  const sumPaidOfBooking = async (bookingId) => {
    const snap = await getDocs(query(collection(db, 'payments_income'), where('bookingId', '==', bookingId)));
    return snap.docs.reduce((acc, d) => acc + (Number(d.data().amount) || 0), 0);
  };

  const convertExcessToDeposit = async (booking, excess) => {
    const ex = Math.round(Number(excess) || 0);
    if (ex <= 0 || !booking?.ordererId) return false;
    const nowIso = new Date().toISOString();
    const customerId = booking.ordererId;
    const customerName = booking.ordererName || '-';
    const payRef = await addDoc(collection(db, 'payments_income'), {
      bookingId: booking.id,
      bookingCode: booking.bookingCode || '',
      jamaahName: booking.jamaahName || '',
      packageId: booking.packageId || '',
      packageName: booking.packageName || '',
      amount: -ex,
      paymentMethod: 'Pindah ke Deposit',
      isDepositConversion: true,
      notes: `Kelebihan bayar (tagihan turun) dipindah ke Saldo Deposit ${customerName}`,
      createdAt: nowIso
    });
    const ledgerDocId = `deposit_${customerId}_${Date.now()}`;
    await updateDoc(doc(db, 'jamaah', customerId), { depositBalance: increment(ex) });
    await setDoc(doc(db, 'deposit_ledger', ledgerDocId), {
      customerId,
      customerName,
      type: 'excess_conversion',
      amount: ex,
      notes: `Kelebihan bayar booking ${booking.bookingCode} (tagihan turun) dipindah ke Saldo Deposit`,
      bookingCode: booking.bookingCode || '',
      paymentId: payRef.id,
      createdAt: nowIso
    });
    await postExcessToDeposit({
      paymentId: payRef.id, bookingCode: booking.bookingCode, jamaahName: customerName, amount: ex, date: nowIso,
      createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
    }).catch(err => {
      console.error('Gagal posting jurnal pindah kelebihan ke deposit:', err);
      alert(`Saldo Deposit sudah bertambah, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan belum akurat sampai dikoreksi, segera lapor ke tim IT/Finance.`);
    });
    await syncBookingTotalPaid(booking.id, booking.totalAmount);
    return true;
  };

  // Cek 1..N booking: kalau total terbayar (dibaca fresh dari payments_income)
  // melebihi tagihan, tawarkan pemindahan ke Saldo Deposit. Balik jumlah
  // booking yang dipindah (0 = nggak ada / ditolak / gagal).
  const offerExcessConversion = async (bookingsToCheck) => {
    if (!canManagePayments) return 0;
    const found = [];
    for (const b of (bookingsToCheck || [])) {
      if (!b?.id) continue;
      const paid = await sumPaidOfBooking(b.id);
      const ex = Math.round(paid - (Number(b.totalAmount) || 0));
      if (ex > 0) found.push({ b, ex });
    }
    if (found.length === 0) return 0;
    if (found.some(f => !f.b.ordererId)) {
      alert('Total terbayar melebihi tagihan, tapi Pemesan belum terdata, jadi kelebihannya nggak bisa dipindah ke Saldo Deposit. Isi Pemesan dulu lewat Edit Booking.');
      return 0;
    }
    const total = found.reduce((a, f) => a + f.ex, 0);
    const detail = found.map(f => `- ${f.b.bookingCode}: Rp ${f.ex.toLocaleString('id-ID')}`).join('\n');
    if (!confirm(`Total yang sudah dibayar lebih besar dari tagihan. Kelebihan bayar Rp ${total.toLocaleString('id-ID')}:\n${detail}\n\nPindahkan ke Saldo Deposit pemesan sekarang? (Batal = biarkan dulu, bisa dipindah nanti dari Riwayat Pembayaran.)`)) return 0;
    let done = 0;
    for (const f of found) {
      try {
        if (await convertExcessToDeposit(f.b, f.ex)) done += 1;
      } catch (err) {
        alert(`Gagal memindahkan kelebihan ${f.b.bookingCode} ke Saldo Deposit: ${err.message}`);
      }
    }
    if (done > 0) alert(`Kelebihan bayar ${done} booking sudah dipindah ke Saldo Deposit pemesan.`);
    return done;
  };

  // Saldo tiap akun Kas/Bank (collection 'financial_accounts') — delta
  // positif = uang beneran masuk (setoran jamaah), delta negatif = keluar.
  // Metode Bayar "Saldo Deposit" SENGAJA nggak lewat sini — itu cuma
  // mindahin saldo titipan customer, bukan uang baru yang masuk ke kas.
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
      // sourceDocId = ID dokumen transaksi asal (payments_income/dst) —
      // dipakai buat nemuin & ngapus/nyesuain baris ini lagi kalau
      // transaksinya diedit/dihapus, biar riwayat mutasi nggak numpuk
      // baris "koreksi" tiap ada perubahan.
      sourceDocId: meta.sourceDocId || '',
      createdAt: meta.date || new Date().toISOString()
    });
  };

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

  // Cek apakah transaksi ini (lewat account_mutations yang nempel ke
  // sourceDocId tertentu — id doc payments_income sendiri ATAU
  // groupTransactionId-nya kalau ini porsi setoran grup) udah "dicocokkan"
  // (matched) ke salah satu baris Rekonsiliasi Bank. Dipake buat NGEBLOK
  // hapus/edit pembayaran yang udah direkon — baris account_mutations
  // SELALU dihapus+ditulis-ulang tiap ada hapus/edit (nggak pernah
  // di-updateDoc langsung, lihat updateAccountMutationAmount/
  // adjustGroupMutationShare di bawah), jadi kalau dibiarkan link
  // matchedMutationId di bank_statement_lines bakal nyantol ke mutasi yang
  // udah kehapus/ganti nominal diam-diam. Staff harus lepas kecocokannya
  // dulu lewat Laporan Keuangan > Rekonsiliasi Bank.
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

  const SETTLED_BLOCK_MSG = 'Setoran EDC ini sudah di-settlement (uangnya sudah dicatat masuk rekening). Batalkan dulu settlement-nya lewat Keuangan > Settlement EDC, baru setoran ini bisa diedit/dihapus.';
  const RECON_BLOCK_MSG = 'Transaksi ini sudah "dicocokkan" (rekonsiliasi) dengan salah satu baris mutasi bank. Lepas dulu kecocokannya lewat menu Laporan Keuangan > Rekonsiliasi Bank, baru transaksi ini bisa dihapus/diedit.';

  // Update NOMINAL baris account_mutations yang berasal dari satu dokumen
  // transaksi (dicari lewat sourceDocId) — dipake pas transaksi asalnya
  // diedit nominalnya, biar riwayat mutasi tetap 1 baris per transaksi
  // (bukan nambah baris "koreksi edit"). Saldo akun disesuaikan pakai delta.
  // CATATAN: collection account_mutations di Firestore Rules sengaja cuma
  // dikasih izin create & delete (nggak ada "update"), biar riwayat mutasi
  // nggak bisa diam-diam diubah lewat cara laen di luar app ini — jadi
  // nominal baris di sini DIGANTI lewat hapus-baris-lama+tulis-baris-baru,
  // BUKAN updateDoc langsung (yang bakal ditolak Rules & gagal diem-diem).
  const updateAccountMutationAmount = async (accountId, sourceDocId, newAmount, delta, newDate) => {
    if (!accountId) return;
    if (delta) {
      await updateDoc(doc(db, 'financial_accounts', accountId), { balance: increment(delta) });
    }
    if (!sourceDocId) return;
    try {
      const q = query(collection(db, 'account_mutations'), where('accountId', '==', accountId), where('sourceDocId', '==', sourceDocId));
      const snap = await getDocs(q);
      await Promise.all(snap.docs.map(async (d) => {
        const old = d.data();
        await deleteDoc(d.ref);
        // `newDate` (kalau dikasih) dipakai buat nimpa `createdAt` baris
        // mutasinya juga — dulu di sini cuma `amount` yang ke-update, jadi
        // kalau staff koreksi TANGGAL setoran lewat Edit, Riwayat Pembayaran
        // langsung berubah tapi Riwayat Mutasi diam-diam tetap nyimpen
        // tanggal LAMA selamanya (baris kesimpen ulang tiap edit, tapi
        // createdAt-nya nggak pernah disentuh) — itu yang bikin dua-duanya
        // beda tanggal padahal transaksinya sama.
        await addDoc(collection(db, 'account_mutations'), { ...old, amount: Math.abs(newAmount), createdAt: newDate || old.createdAt });
      }));
    } catch (err) {
      console.error('Gagal memperbarui riwayat mutasi terkait:', err);
    }
  };

  // Sesuaikan (bukan hapus/timpa) baris account_mutations GABUNGAN yang
  // dibentuk dari beberapa dokumen payments_income sekaligus (satu setoran
  // grup yang dipecah per-pax, sourceDocId = groupTransactionId). Dipakai
  // kalau yang dihapus/diedit cuma SATU porsi pax dari transaksi itu lewat
  // modal Riwayat Pembayaran booking-nya sendiri (bukan modal Riwayat Grup) —
  // porsi pax lain dalam transaksi yang sama masih valid & masih harus
  // kehitung, jadi baris mutasinya cuma dikurangi/ditambah selisihnya, bukan
  // dihapus/diganti total (beda dari removeAccountMutationBySource /
  // updateAccountMutationAmount yang nyari lewat id dokumen sendiri —  nggak
  // bakal pernah ketemu buat kasus ini karena sourceDocId-nya groupTransactionId,
  // bukan id dokumen pax ini). Baris dihapus kalau abis sisa <= 0.
  // Sama kayak updateAccountMutationAmount — account_mutations nggak boleh
  // di-updateDoc langsung (Rules-nya cuma izinin create/delete), jadi nominal
  // baru ditulis lewat hapus-baris-lama+tulis-baris-baru (dgn field2 lain
  // yang sama biar tetep 1 baris per transaksi), bukan updateDoc.
  const adjustGroupMutationShare = async (accountId, groupTransactionId, deltaAmount, newDate) => {
    if (!accountId || !groupTransactionId) return;
    // Dulu di sini nge-skip total kalau deltaAmount 0 — jadi kalau staff
    // cuma koreksi TANGGAL doang (nominal nggak berubah), baris mutasi
    // gabungannya nggak pernah disentuh sama sekali, `createdAt`-nya tetap
    // tanggal lama selamanya. Sekarang tetap lanjut kalau ada `newDate` yang
    // mau diterapkan, walau deltaAmount-nya 0.
    if (!deltaAmount && !newDate) return;
    try {
      if (deltaAmount) {
        await updateDoc(doc(db, 'financial_accounts', accountId), { balance: increment(deltaAmount) });
      }
      const q = query(collection(db, 'account_mutations'), where('accountId', '==', accountId), where('sourceDocId', '==', groupTransactionId));
      const snap = await getDocs(q);
      await Promise.all(snap.docs.map(async (d) => {
        const old = d.data();
        const newAmount = (Number(old.amount) || 0) + (deltaAmount || 0);
        await deleteDoc(d.ref);
        if (newAmount > 0) {
          await addDoc(collection(db, 'account_mutations'), { ...old, amount: newAmount, createdAt: newDate || old.createdAt });
        }
      }));
    } catch (err) {
      console.error('Gagal menyesuaikan porsi riwayat mutasi gabungan:', err);
    }
  };

  const EDC_MDR_CATEGORY = 'Biaya Admin EDC';

  // Cari method EDC yang namanya cocok sama paymentMethod yang dipilih staf.
  const findEdcMethod = (paymentMethodValue) => edcMethods.find(m => m.name === paymentMethodValue) || null;

  // Nominal BERSIH yang beneran masuk ke rekening dari 1 dokumen payments_income
  // (amount = GROSS, mdrAmount = potongan EDC). Dipakai buat semua reversal
  // saldo/mutasi akun — baris account_mutations & saldo akun selalu NET.
  const netOf = (p) => p?.settlementStatus === 'pending' ? 0 : (Number(p?.amount) || 0) - (Number(p?.mdrAmount) || 0);

  // Hitung potongan MDR, dibulatkan ke rupiah terdekat.
  const computeEdcMdrAmount = (amount, mdrPercent) => {
    const amt = Number(amount) || 0;
    const pct = Number(mdrPercent) || 0;
    if (amt <= 0 || pct <= 0) return 0;
    return Math.round((amt * pct) / 100);
  };

  // MDR saat EDIT setoran. Kalau metode bayarnya TIDAK diganti, pakai persen MDR
  // yang TERSIMPAN di setoran itu (bukan persen EDC hari ini, yang bisa aja
  // sudah diubah di Pengaturan EDC, dan bukan dicocokkan lewat nama yang bisa
  // sudah di-rename/dihapus). Hitung ulang pakai persen EDC saat ini cuma kalau
  // metodenya diganti. Nominal sama dgn sebelumnya -> MDR lama dipertahankan persis.
  const resolveEditMdr = (oldPay, newMethod, newAmount) => {
    const amt = Number(newAmount) || 0;
    const oldAmt = Number(oldPay?.amount) || 0;
    const oldMdr = Number(oldPay?.mdrAmount) || 0;
    let oldPct = Number(oldPay?.mdrPercent) || 0;
    if (oldPct <= 0 && oldMdr > 0 && oldAmt > 0) oldPct = (oldMdr / oldAmt) * 100;
    if (oldPay && oldPay.paymentMethod === newMethod && (oldPct > 0 || oldMdr > 0)) {
      return {
        mdrAmount: amt === oldAmt && oldMdr > 0 ? oldMdr : computeEdcMdrAmount(amt, oldPct),
        mdrPercent: Number(oldPay?.mdrPercent) || oldPct,
        edcMethodId: oldPay.edcMethodId || null
      };
    }
    const m = findEdcMethod(newMethod);
    return {
      mdrAmount: m ? computeEdcMdrAmount(amt, m.mdrPercent) : 0,
      mdrPercent: m ? (Number(m.mdrPercent) || 0) : 0,
      edcMethodId: m ? m.id : null
    };
  };

  // Sinkronkan (create/update/delete) record biaya admin EDC di expenses_operational
  // yang nempel ke 1 payment tertentu (sourceDocId = paymentId), supaya kalo
  // setoran-nya diedit/dihapus, biaya MDR-nya ikut ke-update/kehapus juga.
  const syncEdcAdminFeeExpense = async (paymentId, { mdrAmount, accountId, accountName, date, bookingCode }) => {
    try {
      // accountName selalu nama akun Kas/Bank yang beneran dikredit (bukan
      // nama metode EDC) — dicari dari financialAccounts berdasar accountId.
      const resolvedAccountName = financialAccounts.find(a => a.id === accountId)?.name || accountName || '-';
      const resolvedDate = date || new Date().toISOString();
      const q = query(
        collection(db, 'expenses_operational'),
        where('source', '==', 'income_payment_mdr'),
        where('sourceDocId', '==', paymentId)
      );
      const snap = await getDocs(q);
      const fee = Number(mdrAmount) || 0;
      if (fee > 0) {
        const payload = {
          category: EDC_MDR_CATEGORY,
          amount: fee,
          accountId: accountId || null,
          accountName: resolvedAccountName,
          date: resolvedDate,
          // Tanggal efektif beban buat Laba Rugi periodik (ikut tanggal
          // setoran, bukan waktu record dibuat/diedit).
          expenseDate: String(resolvedDate).slice(0, 10),
          notes: 'Potongan MDR EDC (otomatis)',
          source: 'income_payment_mdr',
          sourceDocId: paymentId,
          updatedAt: new Date().toISOString()
        };
        // Deskripsi cuma ditimpa kalau kode booking dikasih (resync grup bisa
        // dipanggil tanpa kode — biar deskripsi lama nggak hilang).
        if (bookingCode || snap.empty) payload.description = `Potongan MDR EDC - ${bookingCode || paymentId}`;
        if (!snap.empty) {
          // Update refresh amount/date/expenseDate/akun; createdAt tetap waktu dibuat.
          await updateDoc(doc(db, 'expenses_operational', snap.docs[0].id), payload);
        } else {
          await addDoc(collection(db, 'expenses_operational'), { ...payload, createdAt: new Date().toISOString() });
        }
      } else if (!snap.empty) {
        await Promise.all(snap.docs.map(d => deleteDoc(doc(db, 'expenses_operational', d.id))));
      }
    } catch (err) {
      console.error('Gagal sinkron biaya admin EDC:', err);
    }
  };

  // Sinkronkan ulang biaya admin EDC milik transaksi GRUP (key =
  // groupTransactionId): total MDR = jumlah mdrAmount SEMUA dokumen
  // payments_income yang masih ada dengan groupTransactionId itu (dibaca
  // ulang dari Firestore, jadi pasti pakai nilai terbaru setelah edit/hapus).
  // Total 0 -> doc biayanya ikut terhapus. Kalau query gagal, biaya dibiarkan
  // apa adanya (nggak salah hapus).
  const resyncGroupEdcAdminFee = async (groupTransactionId, { accountId, date, bookingCode }) => {
    if (!groupTransactionId) return;
    let totalMdr = 0;
    try {
      const gSnap = await getDocs(query(collection(db, 'payments_income'), where('groupTransactionId', '==', groupTransactionId)));
      totalMdr = gSnap.docs.reduce((acc, d) => acc + (d.data().settlementStatus ? 0 : (Number(d.data().mdrAmount) || 0)), 0);
    } catch (err) {
      console.error('Gagal membaca ulang MDR transaksi grup:', err);
      return;
    }
    await syncEdcAdminFeeExpense(groupTransactionId, {
      mdrAmount: totalMdr,
      accountId,
      accountName: financialAccounts.find(a => a.id === accountId)?.name || '',
      date,
      bookingCode
    });
  };

  // Balikin stok perlengkapan (equipment_distribution) yang statusnya udah
  // "given" buat booking-booking ini — dipakai pas booking BATAL/RESCHEDULE
  // (bukan dihapus). Booking-nya sendiri masih ada, cuma nggak aktif lagi,
  // jadi record distribusinya TIDAK dihapus (beda dari hapus booking) —
  // cukup ditandai given:false persis kayak staff uncheck manual di modul
  // Perlengkapan, biar stok gudang balik akurat dan, kalau booking ini
  // nantinya beneran dihapus, proses hapus nggak nyoba balikin stok yang
  // sama dua kali (di situ query-nya udah nggak match given:true lagi).
  const restoreEquipmentStockForBookings = async (bookingIds) => {
    const ids = (bookingIds || []).filter(Boolean);
    if (ids.length === 0) return;
    try {
      const chunks = chunkArray(ids);
      const snaps = await Promise.all(chunks.map(chunk =>
        getDocs(query(collection(db, 'equipment_distribution'), where('bookingId', 'in', chunk), where('given', '==', true)))
      ));
      const allDocs = snaps.flatMap(s => s.docs);
      await Promise.all(allDocs.map(async (d) => {
        const data = d.data();
        await updateDoc(doc(db, 'equipment_items', data.itemId), { stock: increment(Number(data.qty) || 1) });
        await updateDoc(d.ref, { given: false, givenAt: null });
      }));
    } catch (err) {
      console.error('Gagal mengembalikan stok perlengkapan:', err);
    }
  };

  // Ngasih tau staff kalau pemesanan yang barusan dibatalin/di-reschedule/
  // diedit itu masih terhubung ke Mitra/Agen — biar nggak "diem-diem" nyisa
  // komisi yang keitung padahal datanya udah nggak akurat lagi (misal
  // tripnya batal tapi komisinya tetep keitung penuh, atau pax/harganya
  // baru aja berubah). Sengaja CUMA ngasih peringatan, bukan otomatis
  // ngutak-atik nominal komisi atau hapus link-nya sendiri — itu keputusan
  // finansial yang harus staff yang putuskan manual (misal pakai "Putuskan
  // Hubungan" atau nge-link ulang) di menu Mitra & Agen > Komisi per Booking.
  const warnIfPartnerLinked = async (groupCode, actionLabel) => {
    if (!groupCode) return;
    try {
      const linkQ = query(collection(db, 'partner_bookings'), where('groupBookingCode', '==', groupCode));
      const linkSnap = await getDocs(linkQ);
      if (linkSnap.empty) return;
      const link = linkSnap.docs[0].data();
      alert(`Catatan: pemesanan ${groupCode} yang barusan ${actionLabel} masih terhubung ke Mitra/Agen "${link.partnerName}" dengan komisi tercatat Rp ${Number(link.commissionAmount || 0).toLocaleString('id-ID')}.\n\nSistem TIDAK otomatis menyesuaikan nominal ini — silakan cek & sesuaikan manual (atau putuskan hubungannya kalau memang sudah tidak relevan lagi) di menu Mitra & Agen > Komisi per Booking.`);
    } catch (err) {
      console.error('Gagal mengecek link mitra:', err);
    }
  };

  // 9 Des 2026: booking yang sudah DIBATALKAN / DI-RESCHEDULE uangnya sudah
  // "ditutup" (refund / hangus / dialihkan / pindah ke paket baru) lewat jurnal
  // batal. Menambah, mengubah, atau menghapus setoran booking itu sesudahnya
  // bikin piutang & omset selisih (terbukti di simulasi jurnal), jadi diblok.
  const blockIfBookingClosed = (bks, actionLabel) => {
    const closed = (Array.isArray(bks) ? bks : [bks]).filter(Boolean).find(b => (b.status || 'active') !== 'active');
    if (!closed) return false;
    const st = closed.status === 'cancelled' ? 'dibatalkan' : 'di-reschedule';
    alert(`${actionLabel} tidak bisa dilakukan karena booking ${closed.bookingCode || ''}${closed.jamaahName ? ` (${closed.jamaahName})` : ''} sudah ${st}.\n\nUang booking ini sudah diselesaikan saat proses ${st === 'dibatalkan' ? 'pembatalan (refund / hangus / dialihkan ke peserta lain)' : 'reschedule (dipindah ke booking baru)'}, jadi setorannya tidak boleh ditambah, diubah, atau dihapus lagi — piutang dan laporan omset akan selisih. Kalau ada yang salah catat, hubungi tim Finance/IT untuk koreksi lewat jurnal.`);
    return true;
  };

  // 9 Des 2026 (masukan Finance): peserta AKTIF lain di grup yang sama —
  // penerima pengalihan setoran & Cancellation Fee kalau satu peserta batal.
  const getGroupMatesForCancel = (bk) => {
    const code = bk?.groupBookingCode;
    if (!code) return [];
    return bookings
      .filter(b => b.id !== bk.id && b.groupBookingCode === code && (b.status || 'active') === 'active')
      .sort((a, b) => (Number(a.groupPaxIndex) || 0) - (Number(b.groupPaxIndex) || 0));
  };

  // Batal 1 peserta grup + setorannya DIALIHKAN rata ke peserta lain di grup
  // (+ Cancellation Fee opsional, dibagi rata ke peserta tersisa sebagai Biaya
  // Tambahan). Pencatatannya lewat jalur Saldo Deposit yang udah ada:
  // setoran peserta batal -> Saldo Deposit pemesan (refund_conversion) ->
  // langsung dipakai bayar peserta lain (usage). Jejaknya kelihatan di Riwayat
  // Deposit & Riwayat Pembayaran, saldo deposit balik 0 (kecuali ada sisa
  // karena semua peserta lain udah lunas), jurnalnya balance, dan laporan
  // omset paket tetap benar (lihat src/lib/revenueAdjustments.js).
  // 10 Des 2026: peserta yang dibatalkan dalam SATU proses = peserta yang
  // diklik + peserta lain di grup yang dicentang di form (cancelForm.extraIds).
  const getCancelSelection = () => {
    const bk = selectedBookingForAction;
    if (!bk) return [];
    const extra = getGroupMatesForCancel(bk).filter(m => (cancelForm.extraIds || []).includes(m.id));
    return [bk, ...extra];
  };

  // Batal 1 ATAU BEBERAPA peserta grup sekaligus + setorannya DIALIHKAN rata ke
  // peserta lain yang tersisa (+ Cancellation Fee opsional, dibagi rata ke
  // peserta tersisa sebagai Biaya Tambahan). Cancellation Fee dari pembatalan
  // SEBELUMNYA yang nempel di peserta yang sekarang batal ikut dipindah ke
  // peserta tersisa, biar nilai fee di invoice nggak bergeser/hilang.
  // Pencatatannya lewat jalur Saldo Deposit yang udah ada: setoran peserta
  // batal -> Saldo Deposit pemesan (refund_conversion) -> langsung dipakai
  // bayar peserta lain (usage). Jurnalnya balance & omset paket tetap benar
  // (lihat src/lib/revenueAdjustments.js).
  const handleCancelTransferToGroup = async () => {
    const bk = selectedBookingForAction;
    const list = getCancelSelection();
    const mates = getGroupMatesForCancel(bk).filter(m => !list.some(x => x.id === m.id));
    if (mates.length === 0) { alert('Nggak ada peserta aktif yang tersisa di grup ini untuk menerima pengalihan setoran. Kalau semua peserta batal, pakai Batalkan Grup.'); return; }
    if (!bk.ordererId) { alert('Booking ini belum punya data Pemesan. Pengalihan setoran dicatat lewat Saldo Deposit pemesan, jadi isi dulu Pemesan di Edit Booking.'); return; }
    if (!String(cancelForm.reason || '').trim()) { alert('Isi alasan pembatalan.'); return; }
    const plan = planGroupCancelTransfer({ cancelledList: list, mates, cancellationFee: cancelForm.cancellationFee });
    const names = list.map(x => x.jamaahName || x.bookingCode).join(', ');
    const summary = plan.rows.map(r => `- ${r.booking.jamaahName || r.booking.bookingCode}: setoran +Rp ${r.transfer.toLocaleString('id-ID')}${r.newTotal !== r.oldTotal ? `, tagihan +Rp ${(r.newTotal - r.oldTotal).toLocaleString('id-ID')}` : ''}`).join('\n');
    if (!confirm(
      `Batalkan ${list.length} peserta (${names}) dan alihkan setorannya (Rp ${plan.paid.toLocaleString('id-ID')}) ke ${mates.length} peserta lain di grup ${bk.groupBookingCode}?\n\n${summary}` +
      `${plan.carriedFee > 0 ? `\n\nCancellation Fee dari pembatalan sebelumnya (Rp ${plan.carriedFee.toLocaleString('id-ID')}) yang ikut di peserta ini dipindah ke peserta tersisa.` : ''}` +
      `${plan.leftover > 0 ? `\n\nSisa Rp ${plan.leftover.toLocaleString('id-ID')} tidak bisa dialihkan (peserta lain sudah lunas) dan tetap di Saldo Deposit ${bk.ordererName || 'pemesan'}.` : ''}`
    )) return;

    const nowIso = new Date().toISOString();
    const groupCode = bk.groupBookingCode;
    const by = { createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email };
    try {
      // 1. Peserta yang batal (masing-masing: refund = setorannya sendiri, ke Saldo Deposit)
      for (let ci = 0; ci < list.length; ci++) {
        const x = list[ci];
        const xPaid = plan.paidPer[ci];
        await updateDoc(doc(db, 'bookings', x.id), {
          status: 'cancelled',
          cancelReason: cancelForm.reason || '-',
          refundAmount: xPaid,
          refundMethod: TRANSFER_TO_GROUP_METHOD,
          forfeitedAmount: 0,
          cancellationFee: plan.fee,
          cancelBatchNames: names,
          transferredToGroupCode: groupCode,
          cancelledAt: nowIso
        });
        if (xPaid > 0) {
          await adjustDepositBalance(bk.ordererId, bk.ordererName, xPaid, 'refund_conversion',
            `Setoran ${x.bookingCode} (${x.jamaahName || '-'}) batal, dialihkan ke peserta grup ${groupCode}`, x.bookingCode);
        }
        await postBookingCancelRefund({
          bookingId: x.id, bookingCode: x.bookingCode,
          writeOffAmount: Math.max(0, Number(x.totalAmount || 0) - Number(x.totalPaid || 0)),
          refundAmount: xPaid, isRecognized: false, refundToDeposit: true,
          date: nowIso, ...by
        }).catch(err => {
          console.error('Gagal posting jurnal batal (alihkan ke grup):', err);
          alert(`Pembatalan ${x.bookingCode} tersimpan, TAPI jurnal batalnya GAGAL diposting (${err.message}). Laporan Keuangan belum akurat sampai dikoreksi — lapor ke tim IT/Finance.`);
        });
        await releaseQuotaToPackage(x.packageId);
      }
      await restoreEquipmentStockForBookings(list.map(x => x.id));

      // 2. Cancellation Fee baru + fee lama yang kebawa -> Biaya Tambahan peserta tersisa
      const feeId = `cxl_${Date.now()}`;
      for (const r of plan.rows) {
        const m = r.booking;
        const addEntries = [
          ...(r.feeShare > 0 ? [{ id: feeId, name: `Cancellation Fee - ${names}`, notes: `Pembatalan ${list.map(x => x.bookingCode).join(', ')}`, amount: r.feeShare }] : []),
          ...r.carriedEntries,
        ];
        if (addEntries.length === 0) continue;
        const charges = [...(m.extraCharges || [])].map(c => ({ ...c }));
        addEntries.forEach(e => {
          const ex = charges.find(c => c.id === e.id);
          if (ex) ex.amount = (Number(ex.amount) || 0) + e.amount;
          else charges.push({ id: e.id, name: e.name, notes: e.notes || '', amount: e.amount });
        });
        await updateDoc(doc(db, 'bookings', m.id), { extraCharges: charges, totalAmount: r.newTotal, updatedAt: nowIso });
        const delta = r.newTotal - r.oldTotal;
        if (delta !== 0) {
          await postJournalEntry({
            date: nowIso,
            description: `Koreksi Total Booking ${m.bookingCode} (Cancellation Fee ${list.map(x => x.bookingCode).join(', ')})`,
            source: 'booking_edit_adjustment', sourceDocId: m.id, reference: m.bookingCode,
            lines: [
              { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: delta, credit: 0 },
              { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: 0, credit: delta },
            ],
            ...by
          }).catch(err => {
            console.error('Gagal posting jurnal cancellation fee:', err);
            alert(`Cancellation Fee ${m.bookingCode} tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Lapor ke tim IT/Finance.`);
          });
        }
      }

      // 3. Alihkan setoran -> setoran "Saldo Deposit" di peserta tersisa
      for (const r of plan.rows) {
        const m = r.booking;
        if (r.transfer > 0) {
          const payRef = await addDoc(collection(db, 'payments_income'), {
            bookingId: m.id,
            bookingCode: m.bookingCode,
            jamaahName: m.jamaahName,
            packageId: m.packageId,
            packageName: m.packageName,
            amount: r.transfer,
            paymentMethod: 'Saldo Deposit',
            paymentStage: suggestPaymentStage({ totalAmount: r.newTotal, totalPaid: r.paidBefore, dp2Paid: m.dp2Paid, amount: r.transfer }),
            notes: `Pengalihan setoran dari ${names} (batal)`,
            transferFromBookingIds: list.map(x => x.id),
            createdAt: nowIso
          });
          await postIncomePayment({
            paymentId: payRef.id, bookingCode: m.bookingCode, amount: r.transfer,
            paymentMethod: 'Saldo Deposit', date: nowIso, ...by
          }).catch(err => {
            console.error('Gagal posting jurnal pengalihan setoran:', err);
            alert(`Pengalihan setoran ke ${m.bookingCode} tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Lapor ke tim IT/Finance.`);
          });
          await adjustDepositBalance(bk.ordererId, bk.ordererName, -r.transfer, 'usage',
            `Pengalihan setoran ${list.map(x => x.bookingCode).join(', ')} (batal) ke ${m.bookingCode}`, m.bookingCode);
        }
        if (r.transfer > 0 || r.newTotal !== r.oldTotal) await syncBookingTotalPaid(m.id, r.newTotal);
      }

      await warnIfPartnerLinked(groupCode, `dibatalkan sebagian (${list.length} peserta)`);

      setShowActionModal(false);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: names,
        details: `Membatalkan ${list.length} peserta (${list.map(x => x.bookingCode).join(', ')}) — setoran Rp ${plan.paid.toLocaleString('id-ID')} dialihkan ke ${mates.length} peserta grup ${groupCode}${plan.fee > 0 ? `, Cancellation Fee Rp ${plan.fee.toLocaleString('id-ID')}` : ''}${plan.carriedFee > 0 ? `, fee lama Rp ${plan.carriedFee.toLocaleString('id-ID')} dipindah ke peserta tersisa` : ''}${plan.leftover > 0 ? `, sisa Rp ${plan.leftover.toLocaleString('id-ID')} di Saldo Deposit` : ''}. Alasan: ${cancelForm.reason || '-'}`
      });
      if (plan.leftover > 0) alert(`Selesai. Sisa Rp ${plan.leftover.toLocaleString('id-ID')} tetap di Saldo Deposit ${bk.ordererName || 'pemesan'} karena peserta lain sudah lunas.`);
    } catch (err) {
      alert('Gagal memproses pembatalan & pengalihan setoran: ' + err.message + '\n\nCek Riwayat Pembayaran & Riwayat Deposit grup ini sebelum mencoba lagi.');
    }
  };

  const handleCancelSubmit = async (e) => {
    e.preventDefault();
    if (!selectedBookingForAction) return;
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh memproses pembatalan/refund.");
      return;
    }
    if (await blockIfPackageRecognized(selectedBookingForAction?.packageId, 'Pembatalan/refund booking')) return;
    if (cancelForm.refundMethod === TRANSFER_TO_GROUP_METHOD) {
      await handleCancelTransferToGroup();
      return;
    }

    const isNoRefund = cancelForm.refundMethod === 'No Refund';
    // "No Refund" = seluruh setoran customer dihanguskan, nggak ada duit keluar sama sekali.
    const refundAmountVal = isNoRefund ? 0 : Number(cancelForm.refundAmount || 0);
    // Refund yang beneran keluar dari rekening/kas perusahaan (Transfer Bank
    // / Cash) WAJIB milih akunnya dulu, biar bisa dicatat & direkonsiliasi —
    // beda dari "Deposit / Saldo Akun" yang nggak ngeluarin duit fisik sama
    // sekali (cuma mindahin ke saldo Pemesan di sistem).
    if (cancelForm.refundMethod !== 'Deposit / Saldo Akun' && refundAmountVal > 0 && !cancelForm.refundAccountId) {
      alert("Pilih akun Kas/Bank sumber dana refund ini dulu.");
      return;
    }
    // Nominal refund nggak boleh lebih besar dari yang beneran udah disetor
    // jamaah ini — kalau nggak dicek, saldo Kas/Bank (atau Saldo Deposit
    // Pemesan) bisa dikurangi/ditambah lebih dari uang yang sebenarnya
    // pernah diterima, tanpa peringatan apapun.
    const cancelList = getCancelSelection();
    const totalPaidForRefund = cancelList.reduce((acc, x) => acc + (Number(x.totalPaid) || 0), 0);
    if (refundAmountVal > totalPaidForRefund) {
      alert(`Nominal refund (Rp ${refundAmountVal.toLocaleString('id-ID')}) tidak boleh lebih besar dari total setoran yang sudah diterima booking ini (Rp ${totalPaidForRefund.toLocaleString('id-ID')}).`);
      return;
    }

    // 10 Des 2026: bisa beberapa peserta sekaligus — refund total dibagi
    // PROPORSIONAL terhadap setoran tiap peserta (splitRefundByPaid).
    const refundShares = splitRefundByPaid(refundAmountVal, cancelList.map(x => x.totalPaid));
    if (cancelList.length > 1 && !confirm(
      `Batalkan ${cancelList.length} peserta sekaligus?\n\n` +
      cancelList.map((x, i) => `- ${x.jamaahName || x.bookingCode}: setoran Rp ${(Number(x.totalPaid) || 0).toLocaleString('id-ID')}, refund Rp ${refundShares[i].toLocaleString('id-ID')}`).join('\n') +
      `\n\nMetode: ${cancelForm.refundMethod}`
    )) return;

    try {
      for (let ci = 0; ci < cancelList.length; ci++) {
        const item = cancelList[ci];
        const itemRefund = refundShares[ci];
        await updateDoc(doc(db, 'bookings', item.id), {
          status: 'cancelled',
          cancelReason: cancelForm.reason || '-',
          refundAmount: itemRefund,
          refundMethod: cancelForm.refundMethod,
          forfeitedAmount: Math.max(0, Number(item.totalPaid || 0) - itemRefund),
          ...(cancelForm.refundMethod !== 'Deposit / Saldo Akun' && !isNoRefund ? { refundAccountId: cancelForm.refundAccountId, refundAccountName: financialAccounts.find(a => a.id === cancelForm.refundAccountId)?.name || '' } : {}),
          cancelledAt: new Date().toISOString()
        });

        // Kalau refund-nya dipindah jadi Saldo Deposit (bukan ditransfer balik
        // ke rekening customer), saldo Pemesan booking ini ditambah otomatis.
        if (cancelForm.refundMethod === 'Deposit / Saldo Akun' && itemRefund > 0 && item.ordererId) {
          await adjustDepositBalance(
            item.ordererId,
            item.ordererName,
            itemRefund,
            'refund_conversion',
            `Konversi refund pembatalan booking ${item.bookingCode}`,
            item.bookingCode
          );
        } else if (itemRefund > 0 && cancelForm.refundAccountId) {
          // Refund Transfer Bank/Cash beneran keluar dari akun Kas/Bank —
          // dicatat sebagai mutasi KELUAR biar Riwayat Mutasi-nya kepakai buat
          // rekonsiliasi (sebelumnya nggak kecatat sama sekali di sini).
          await adjustAccountBalance(cancelForm.refundAccountId, -itemRefund, {
            description: `Refund pembatalan booking ${item.bookingCode} (${cancelForm.refundMethod})`,
            reference: item.bookingCode,
            source: 'booking_cancel_refund',
            date: new Date().toISOString(),
            sourceDocId: `refund_${item.id}`
          });
        }

        // Jurnal batal/refund — sisa piutang yang nggak akan ketagih di-write
        // off, refund (kalau ada) dikreditkan dari Pendapatan Diterima Dimuka/
        // Pendapatan (tergantung status pengakuan pendapatan paketnya). Selisih
        // antara totalPaid dan refundAmount (kalau ada DP yang dihanguskan)
        // otomatis nempel jadi pendapatan perusahaan — lihat penjelasan di journal.js.
        {
          const cancelPkg = packagesList.find(p => p.id === item.packageId);
          const cancelWriteOff = Math.max(0, Number(item.totalAmount || 0) - Number(item.totalPaid || 0));
          await postBookingCancelRefund({
            bookingId: item.id, bookingCode: item.bookingCode,
            writeOffAmount: cancelWriteOff, refundAmount: itemRefund,
            isRecognized: !!(cancelPkg && cancelPkg.revenueRecognized),
            refundToDeposit: cancelForm.refundMethod === 'Deposit / Saldo Akun',
            accountId: cancelForm.refundAccountId,
            accountName: financialAccounts.find(a => a.id === cancelForm.refundAccountId)?.name || '',
            date: new Date().toISOString(), createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal batal/refund booking:', err);
            alert(`Pembatalan booking tersimpan, TAPI jurnal batal/refund-nya GAGAL diposting (${err.message}). Laporan Keuangan untuk pembatalan ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
        }

        // Kuota seat yang dibatalkan dikembalikan ke paket
        await releaseQuotaToPackage(item.packageId);

        // Balikin juga stok perlengkapan yang udah kepotong buat booking ini.
        await restoreEquipmentStockForBookings([item.id]);
      }

      await warnIfPartnerLinked(selectedBookingForAction.groupBookingCode || selectedBookingForAction.bookingCode, cancelList.length > 1 ? `dibatalkan (${cancelList.length} peserta)` : 'dibatalkan');

      setShowActionModal(false);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: cancelList.map(x => x.jamaahName || x.bookingCode).join(', '),
        details: `Membatalkan ${cancelList.length > 1 ? `${cancelList.length} peserta ` : 'booking '}${cancelList.map(x => `${x.bookingCode} an. ${x.jamaahName || '-'}`).join(', ')} (refund total Rp ${refundAmountVal.toLocaleString('id-ID')}, ${cancelForm.refundMethod}). Alasan: ${cancelForm.reason || '-'}`
      });
    } catch (err) {
      alert("Gagal memproses pembatalan: " + err.message);
    }
  };

  const handleRescheduleSubmit = async (e) => {
    if (rescheduleLockRef.current) return;
    rescheduleLockRef.current = true;
    try {
      return await handleRescheduleSubmitInner(e);
    } finally {
      rescheduleLockRef.current = false;
    }
  };

  const handleRescheduleSubmitInner = async (e) => {
    e.preventDefault();
    if (!selectedBookingForAction) return;
    if (!canReschedule) {
      alert("Cuma Finance & Super Admin yang boleh memproses reschedule.");
      return;
    }
    if (await blockIfPackageRecognized([selectedBookingForAction?.packageId, rescheduleForm.newPackageId], 'Reschedule booking')) return;
    if (!rescheduleForm.newPackageId) {
      alert("Pilih paket/keberangkatan tujuan reschedule.");
      return;
    }

    try {
      const oldBooking = selectedBookingForAction;
      const newPkg = packagesList.find(p => p.id === rescheduleForm.newPackageId);
      if (!newPkg) return;
      // Satu timestamp dipakein konsisten buat SEMUA hal yang emang "terjadi
      // hari ini" (booking baru lahir, pemakaian saldo deposit ke booking
      // baru, tutup buku sisa piutang booking lama) — beda dari carryOverDate
      // (tanggal setoran asli) yang dipakai khusus buat konversi ke deposit.
      const nowIsoReschedule = new Date().toISOString();

      // Reservasi 1 seat di paket tujuan secara atomik (transaction) SEBELUM
      // booking baru dibuat — kalau ternyata kuotanya udah keburu habis
      // (mis. 2 Finance mroses reschedule ke paket yang sama, seat terakhir,
      // hampir bersamaan), gagal di sini duluan, belum ada booking baru yang
      // kelanjur tercipta.
      try {
        await reserveQuota(newPkg.id, 1);
      } catch (quotaErr) {
        if (quotaErr instanceof InsufficientQuotaError) {
          alert(`Kuota paket tujuan sudah habis! Sisa seat: ${quotaErr.remaining}.`);
        } else {
          alert("Gagal memeriksa kuota paket tujuan: " + quotaErr.message);
        }
        return;
      }

      const newPkgPpnExempt = isPpnExemptType(newPkg);
      let newPrice = basePriceForRoom(newPkg, rescheduleForm.roomType);
      newPrice = addPPN(newPrice, newPkgPpnExempt).total; // + PPN 1,1% (Umroh Reguler/Haji: tanpa PPN)

      const carryOverAmount = Number(oldBooking.totalPaid || 0);
      const newBookingCode = await generateUniqueBookingCode('BK');

      // 1. Buat booking baru di paket tujuan
      const newBookingRef = await addDoc(collection(db, 'bookings'), {
        bookingCode: newBookingCode,
        packageId: newPkg.id,
        packageName: newPkg.name,
        packageCode: newPkg.code,
        departureDate: newPkg.departureDate,
        jamaahId: oldBooking.jamaahId,
        jamaahName: oldBooking.jamaahName,
        passportNumber: oldBooking.passportNumber || '-',
        // Bawa terus data Pemesan dari booking lama ke booking hasil reschedule
        ordererId: oldBooking.ordererId || null,
        ordererName: oldBooking.ordererName || '',
        roomType: rescheduleForm.roomType,
        busGroup: rescheduleForm.busGroup,
        totalAmount: newPrice,
        ppnExempt: newPkgPpnExempt,
        totalPaid: carryOverAmount,
        paymentStatus: resolvePaymentStatus(carryOverAmount, newPrice),
        documents: oldBooking.documents || {
          passport: false, ktp_foto: false, family_cert: false, sponsor_letter: false,
          bank_statement: false, vaccine_cert: false, visa: false, ticket: false
        },
        rescheduledFromBookingId: oldBooking.id,
        rescheduledFromBookingCode: oldBooking.bookingCode,
        // Bawa terus kepemilikan (createdByUid/Name) dari booking lama ke
        // booking hasil reschedule — biar TC/Sales yang bikin booking aslinya
        // tetap bisa Edit booking barunya juga (reschedule sendiri tetap
        // eksklusif Finance/Super Admin, cuma kepemilikannya yang di-carry).
        createdByUid: oldBooking.createdByUid || '',
        createdByName: oldBooking.createdByName || '',
        // Sumber Lead ikut dibawa dari booking lama, biar analisa "Sumber
        // Lead per Bulan" nggak kehilangan jejak asal lead cuma gara-gara
        // pesertanya reschedule.
        leadSource: oldBooking.leadSource || '',
        // Closing TC/Partner JUGA ikut dibawa (30 Sep 2026) — sebelumnya
        // nggak di-carry, jadi booking lama (yang udah 'rescheduled') masih
        // nyantol di "Total Closingan Semua TC" walau piutangnya udah
        // ditutup buku, SEMENTARA booking baru hasil reschedule nggak
        // kehitung closing-nya sama sekali (nggak punya closingSourceType).
        // Ini bikin "Total Closingan" beda sama "2201 - Pendapatan Diterima
        // Dimuka" di Neraca. TC yang bawa closing awal tetap harus dapet
        // kredit closingannya, cuma sekarang nempel di booking baru (lihat
        // juga pengecualian status 'rescheduled' di closingTcBookingsInPeriod,
        // FinanceModule.jsx, biar booking lama nggak kehitung dobel).
        closingSourceType: oldBooking.closingSourceType || '',
        closingSourceId: oldBooking.closingSourceId || '',
        closingSourceName: oldBooking.closingSourceName || '',
        createdAt: nowIsoReschedule
      });

      // Jurnal booking baru — piutang & pendapatan diterima dimuka penuh
      // sebesar newPrice, sama kayak booking normal.
      await postBookingCreated({
        bookingId: newBookingRef.id, bookingCode: newBookingCode, totalAmount: newPrice,
        date: nowIsoReschedule, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting jurnal booking reschedule:', err);
        alert(`Booking hasil reschedule (${newBookingCode}) berhasil dibuat, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Piutang Jamaah) untuk booking ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance, atau tambahkan Jurnal Manual di Laporan Keuangan → Jurnal Umum.`);
      });

      // 2. Setoran yang udah dibayar di booking lama (carry-over) — SEKARANG
      // dilewatin ke Saldo Deposit customer dulu, BUKAN reclass langsung
      // kayak sebelumnya (25 Sep 2026, permintaan user: "pakai deposit
      // customer, jurnal top up-nya sesuai uang masuk awal"). Alasannya:
      // ini makai jalur yang SAMA PERSIS kayak fitur "Batalkan/Refund ->
      // Deposit / Saldo Akun" yang udah teruji, jejaknya kelihatan jelas di
      // riwayat Saldo Deposit customer (bukan reclass senyap), dan kalau
      // prosesnya somehow kepotong di tengah jalan, uangnya "aman" nyangkut
      // sebagai saldo deposit customer, bukan hilang jejak.
      //
      // Urutannya: (a) TOP UP dulu — booking lama "ditutup" & uangnya
      // dikonversi jadi Saldo Deposit, dated tanggal SETORAN ASLI (bukan
      // tanggal reschedule) biar nyambung ke Rekonsiliasi Bank/Jurnal Umum
      // bulan setoran itu terjadi. (b) baru USAGE — saldo deposit itu
      // langsung dipakein buat bayar booking BARU, dated tanggal reschedule
      // diproses (booking barunya emang baru "lahir" hari ini).
      const oldPkg = packagesList.find(p => p.id === oldBooking.packageId);
      if (carryOverAmount > 0) {
        // Dipakein tanggal setoran TERAKHIR yang beneran masuk ke booking
        // lama (bukan tanggal reschedule diproses).
        const carryOverDate = await getLastPaymentDate(oldBooking.id, oldBooking.createdAt);

        // (a) Booking lama: konversi carryOverAmount jadi Saldo Deposit
        // Pemesan — sama persis pola "Batalkan/Refund -> Deposit/Saldo
        // Akun" (adjustDepositBalance + postBookingCancelRefund
        // refundToDeposit:true), TAPI writeOffAmount dipisah 0 di sini
        // (sisa piutang yang beneran belum dibayar di-write-off TERPISAH
        // di bawah, dated tanggal reschedule, bukan tanggal setoran).
        if (oldBooking.ordererId) {
          await adjustDepositBalance(
            oldBooking.ordererId, oldBooking.ordererName, carryOverAmount,
            'refund_conversion', `Konversi carry-over reschedule booking ${oldBooking.bookingCode} -> ${newBookingCode}`,
            oldBooking.bookingCode, carryOverDate
          );
        }
        await postBookingCancelRefund({
          bookingId: oldBooking.id, bookingCode: oldBooking.bookingCode,
          writeOffAmount: 0, refundAmount: carryOverAmount,
          isRecognized: !!(oldPkg && oldPkg.revenueRecognized),
          refundToDeposit: true,
          date: carryOverDate, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal konversi carry-over ke deposit (reschedule):', err);
          alert(`Reschedule tersimpan, TAPI jurnal konversi carry-over ke Saldo Deposit GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });

        // (b) Booking baru: saldo deposit yang barusan kebentuk langsung
        // dipakein buat bayar booking baru ini — dicatat sebagai setoran
        // biasa dengan metode "Saldo Deposit" (sama kayak staf pilih
        // "Saldo Deposit" manual di form Setoran), jadi kelihatan konsisten
        // di Riwayat Pembayaran booking baru ini.
        const carryPayRef = await addDoc(collection(db, 'payments_income'), {
          bookingId: newBookingRef.id,
          bookingCode: newBookingCode,
          jamaahName: oldBooking.jamaahName,
          packageId: newPkg.id,
          packageName: newPkg.name,
          amount: carryOverAmount,
          paymentMethod: 'Saldo Deposit',
          notes: `Carry-over reschedule dari booking ${oldBooking.bookingCode} (via Saldo Deposit)`,
          createdAt: nowIsoReschedule
        });
        await postIncomePayment({
          paymentId: carryPayRef.id, bookingCode: newBookingCode, amount: carryOverAmount,
          paymentMethod: 'Saldo Deposit', date: nowIsoReschedule,
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal pemakaian Saldo Deposit (reschedule):', err);
          alert(`Reschedule tersimpan, TAPI jurnal pemakaian Saldo Deposit buat booking baru GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });
        if (oldBooking.ordererId) {
          await adjustDepositBalance(
            oldBooking.ordererId, oldBooking.ordererName, -carryOverAmount,
            'usage', `Bayar booking hasil reschedule ${newBookingCode} (carry-over dari ${oldBooking.bookingCode})`,
            newBookingCode
          );
        }
      }

      // Tutup buku booking lama — sisa piutang yang belum dibayar (nggak
      // akan pernah ketagih lewat booking lama karena udah di-reschedule)
      // di-write-off, dikreditkan ke Pendapatan Diterima Dimuka/Pendapatan
      // (tergantung status pengakuan pendapatan paket lama) persis kayak
      // pola pembatalan booking — bukan pembatalan beneran, tapi booking
      // lama emang nggak lanjut lagi jadi piutangnya harus ditutup. Ini
      // TERPISAH dari konversi carry-over di atas (beda tanggal: ini dated
      // tanggal reschedule diproses, bukan tanggal setoran).
      {
        const oldWriteOff = Math.max(0, Number(oldBooking.totalAmount || 0) - Number(oldBooking.totalPaid || 0));
        if (oldWriteOff > 0) {
          await postBookingCancelRefund({
            bookingId: oldBooking.id, bookingCode: oldBooking.bookingCode,
            writeOffAmount: oldWriteOff, refundAmount: 0,
            isRecognized: !!(oldPkg && oldPkg.revenueRecognized),
            date: nowIsoReschedule, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal tutup buku booking lama (reschedule):', err);
            alert(`Reschedule tersimpan, TAPI jurnal tutup buku booking lamanya GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
        }
      }

      // 3. Tandai booking lama sebagai rescheduled & kembalikan kuota paket lama
      await updateDoc(doc(db, 'bookings', oldBooking.id), {
        status: 'rescheduled',
        rescheduledAt: new Date().toISOString(),
        rescheduledToBookingId: newBookingRef.id,
        rescheduledToBookingCode: newBookingCode
      });
      await releaseQuotaToPackage(oldBooking.packageId);

      // 4. Kuota paket tujuan udah dikurangi duluan lewat reserveQuota() di
      // atas (atomic transaction), sebelum booking baru ini dibuat — nggak
      // perlu increment(-1) lagi di sini.

      // 5. Balikin stok perlengkapan yang udah kepotong buat booking lama —
      // keberangkatannya beda sekarang, jadi distribusi barang yang lama
      // nggak relevan lagi & stoknya harus balik ke gudang.
      await restoreEquipmentStockForBookings([oldBooking.id]);

      await warnIfPartnerLinked(oldBooking.groupBookingCode || oldBooking.bookingCode, 'di-reschedule');

      setShowActionModal(false);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: oldBooking.jamaahName || oldBooking.bookingCode,
        details: `Reschedule booking ${oldBooking.bookingCode} an. ${oldBooking.jamaahName || '-'} ke paket ${newPkg.name} (booking baru ${newBookingCode}).`
      });
    } catch (err) {
      alert("Gagal memproses reschedule: " + err.message);
    }
  };

  // ============ SETORAN GRUP (BAYAR SEKALIGUS UTK 1 GRUP BOOKING) ============

  const handleOpenGroupPaymentModal = (group) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh mencatat setoran tambahan lewat sini.");
      return;
    }
    // 9 Des 2026: setoran grup cuma dibagi ke peserta AKTIF (peserta batal/
    // reschedule ikut kebagi kalau filter tampilan lagi "Semua").
    const activeGroupItems = (group?.items || []).filter(b => (b.status || 'active') === 'active');
    if (activeGroupItems.length === 0) {
      blockIfBookingClosed(group?.items || [], 'Mencatat setoran');
      return;
    }
    group = { ...group, items: activeGroupItems, primary: activeGroupItems[0], paxCount: activeGroupItems.length };
    setGroupPaymentTarget(group);
    setGroupPaymentForm({
      amount: '', paymentMethod: 'Transfer Bank',
      paymentStage: suggestPaymentStage({
        totalAmount: (group.items || []).reduce((a, b) => a + (Number(b.totalAmount) || 0), 0),
        totalPaid: (group.items || []).reduce((a, b) => a + (Number(b.totalPaid) || 0), 0),
        dp2Paid: (() => { const all = group.items || []; const act = all.filter(i => (i.status || 'active') === 'active'); return (act.length ? act : all).some(b => b.dp2Paid); })(),
        amount: 0
      }),
      accountId: '', notes: 'Setoran Tambahan', date: todayDateStr()
    });
    setShowGroupPaymentModal(true);
  };

  const handleGroupPaymentSubmit = async (e) => {
    e.preventDefault();
    if (!groupPaymentTarget) return;
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh mencatat setoran tambahan lewat sini.");
      return;
    }
    if (await blockIfPackageRecognized(groupPaymentTarget?.primary?.packageId, 'Mencatat setoran')) return;

    const amount = Number(groupPaymentForm.amount || 0);
    if (amount <= 0) {
      alert("Isi nominal setoran yang valid (lebih dari 0).");
      return;
    }
    if (isPaymentDateBeforeBooking(groupPaymentForm.date, groupPaymentTarget.primary?.createdAt)) {
      const minDate = getBookingMinDate(groupPaymentTarget.primary?.createdAt);
      alert(`Tanggal setoran nggak boleh sebelum tanggal pemesanan kode ${groupPaymentTarget.code} dibuat (${minDate.split('-').reverse().join('/')}).`);
      return;
    }

    const groupOrdererId = groupPaymentTarget.primary?.ordererId;
    const groupOrdererName = groupPaymentTarget.primary?.ordererName;
    if (groupPaymentForm.paymentMethod === 'Saldo Deposit') {
      const ordererData = jamaahList.find(j => j.id === groupOrdererId);
      const currentBalance = Number(ordererData?.depositBalance || 0);
      if (amount > currentBalance) {
        alert(`Saldo Deposit Pemesan tidak cukup. Saldo saat ini: Rp ${currentBalance.toLocaleString('id-ID')}, dibutuhkan: Rp ${amount.toLocaleString('id-ID')}.`);
        return;
      }
    } else if (!groupPaymentForm.accountId) {
      alert("Pilih akun Kas/Bank yang nerima setoran ini dulu.");
      return;
    } else if (!confirmAccountEntity(entityOfBooking(groupPaymentTarget.primary), groupPaymentForm.accountId)) {
      return;
    }

    const gOverRemaining = groupPaymentTarget.items.reduce((a, b) => a + (Number(b.totalAmount) || 0) - (Number(b.totalPaid) || 0), 0);
    const gOverEdc = findEdcMethod(groupPaymentForm.paymentMethod);
    const gOver = checkOverpayment({
      amount, remaining: gOverRemaining, method: groupPaymentForm.paymentMethod,
      orderer: { id: groupOrdererId, name: groupOrdererName },
      mdrAmount: gOverEdc ? computeEdcMdrAmount(amount, gOverEdc.mdrPercent) : 0,
      label: `grup ${groupPaymentTarget.code}`
    });
    if (!gOver.ok) return;
    const gApplied = gOver.applied;
    const gExcess = gOver.excess;

    if (groupPaymentLockRef.current) return; // sudah ada proses simpan yang berjalan
    groupPaymentLockRef.current = true;
    setIsSavingGroupPayment(true);
    try {
      // Urutan pax dalam grup harus sama kayak pas grup ini pertama kali
      // dibuat (biar sisa pembagian tetap konsisten jatuh ke pax pertama) —
      // urutkan berdasarkan groupPaxIndex kalau ada, fallback ke urutan array asli.
      const groupItems = [...groupPaymentTarget.items].sort((a, b) => {
        if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
        return 0;
      });
      const paxCount = groupItems.length;
      const groupPaymentAccount = financialAccounts.find(a => a.id === groupPaymentForm.accountId);
      const groupPaymentStageValue = PAYMENT_STAGES.includes(groupPaymentForm.paymentStage)
        ? groupPaymentForm.paymentStage
        : suggestPaymentStage({
            totalAmount: groupItems.reduce((a, b) => a + (Number(b.totalAmount) || 0), 0),
            totalPaid: groupItems.reduce((a, b) => a + (Number(b.totalPaid) || 0), 0),
            dp2Paid: groupItems.some(b => b.dp2Paid),
            amount: gApplied > 0 ? gApplied : amount
          });

      // Bagi rata nominal setoran ke semua pax (sisa pembagian masuk ke pax pertama)
      // — pola yang sama persis dengan pembagian DP awal pas registrasi grup baru.
      // Yang dibagi cuma bagian yang menutup tagihan (gApplied); kelebihan
      // bayar (gExcess) masuk Saldo Deposit Pemesan di bawah.
      const baseShare = Math.floor(gApplied / paxCount);
      const remainder = gApplied - (baseShare * paxCount);

      // EDC: potongan MDR dihitung SEKALI dari total nominal setoran grup,
      // terus dibagi rata ke tiap pax pakai pola bagi-rata yang sama kayak
      // paxShare (sisa pembagian masuk ke pax pertama) — biar tiap baris
      // jurnal per-pax tetap konsisten sama total yang beneran kepotong di
      // rekening.
      const groupEdcMatch = findEdcMethod(groupPaymentForm.paymentMethod);
      const groupMdrAmount = groupEdcMatch ? computeEdcMdrAmount(amount, groupEdcMatch.mdrPercent) : 0;
      const mdrBaseShare = Math.floor(groupMdrAmount / paxCount);
      const mdrRemainder = groupMdrAmount - (mdrBaseShare * paxCount);

      // Semua dokumen payments_income yang lahir dari 1 kali submit setoran
      // grup ini ditandai groupTransactionId yang SAMA, biar nanti bisa
      // digabung balik jadi 1 baris transaksi pas ditampilkan di modal
      // Riwayat Pembayaran (yang dilihat staff = nominal aslinya, bukan
      // pecahan per-pax hasil split).
      const groupTransactionId = `gtx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      for (let i = 0; i < groupItems.length; i++) {
        const item = groupItems[i];
        const paxShare = baseShare + (i === 0 ? remainder : 0);
        const mdrShare = groupMdrAmount > 0 ? (mdrBaseShare + (i === 0 ? mdrRemainder : 0)) : 0;

        if (paxShare > 0) {
          const gPayRef = await addDoc(collection(db, 'payments_income'), {
            bookingId: item.id,
            bookingCode: item.bookingCode,
            jamaahName: item.jamaahName,
            packageId: item.packageId,
            packageName: item.packageName,
            amount: paxShare,
            paymentMethod: groupPaymentForm.paymentMethod,
            paymentStage: groupPaymentStageValue,
            ...(groupPaymentForm.paymentMethod !== 'Saldo Deposit' ? { accountId: groupPaymentForm.accountId, accountName: groupPaymentAccount?.name || '' } : {}),
            notes: `${groupPaymentForm.notes} (Grup ${groupPaymentTarget.code})`,
            createdAt: resolvePaymentCreatedAt(groupPaymentForm.date),
            groupTransactionId,
            mdrAmount: 0,
            mdrPercent: groupEdcMatch ? (Number(groupEdcMatch.mdrPercent) || 0) : 0,
            edcMethodId: groupEdcMatch ? groupEdcMatch.id : null,
            ...(groupEdcMatch ? { settlementStatus: 'pending', estimatedMdrAmount: mdrShare } : {})
          });
          await postIncomePayment({
            paymentId: gPayRef.id, bookingCode: item.bookingCode, amount: paxShare,
            mdrAmount: 0, pendingSettlement: !!groupEdcMatch,
            paymentMethod: groupPaymentForm.paymentMethod,
            accountId: groupPaymentForm.accountId, accountName: groupPaymentAccount?.name || '',
            date: resolvePaymentCreatedAt(groupPaymentForm.date),
            createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal setoran grup:', err);
            alert(`Setoran ${item.bookingCode} tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk setoran ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
        }

        // Sinkronkan totalPaid/paymentStatus tiap pax dari data payments_income
        // asli — dijalankan utk semua pax di grup, bukan cuma yang kebagian
        // setoran nonzero, biar tetap konsisten kalau ada penyesuaian rounding.
        await syncBookingTotalPaid(item.id, item.totalAmount);
      }

      // Mutasi Kas/Bank dicatat SATU KALI per transaksi setoran grup (bukan
      // per pecahan pax) — biar "Riwayat Mutasi" persis sama jumlah uang yang
      // beneran masuk ke rekening, gampang direkonsiliasi sama mutasi bank
      // aslinya, dan pas transaksinya dihapus cuma perlu hapus 1 baris (lihat
      // handleDeleteMergedGroupPayment). Rincian per-peserta tetap ada di
      // payments_income, dicari lewat groupTransactionId yang sama.
      if (groupPaymentForm.paymentMethod !== 'Saldo Deposit' && gApplied > 0 && !groupEdcMatch) {
        await adjustAccountBalance(groupPaymentForm.accountId, gApplied - groupMdrAmount, {
          description: `Setoran Grup ${groupPaymentTarget.code} (${paxCount} peserta)`,
          reference: groupPaymentTarget.code,
          source: 'group_payment',
          date: resolvePaymentCreatedAt(groupPaymentForm.date),
          sourceDocId: groupTransactionId
        });
        // Biaya admin EDC dicatat SATU KALI per transaksi grup (nempel ke
        // groupTransactionId, sama kayak baris mutasinya), bukan per-pax —
        // dipanggil tetap walau groupMdrAmount 0, buat bersihin record MDR
        // basi kalau sebelumnya pernah EDC.
        await syncEdcAdminFeeExpense(groupTransactionId, {
          mdrAmount: groupMdrAmount,
          accountId: groupPaymentForm.accountId,
          accountName: groupPaymentAccount?.name || '',
          date: resolvePaymentCreatedAt(groupPaymentForm.date),
          bookingCode: groupPaymentTarget.code
        });
      }

      if (groupPaymentForm.paymentMethod === 'Saldo Deposit') {
        await adjustDepositBalance(groupOrdererId, groupOrdererName, -amount, 'usage', `Bayar setoran grup ${groupPaymentTarget.code}`, groupPaymentTarget.code);
      }

      if (gExcess > 0) {
        await recordExcessToDeposit({
          customerId: groupOrdererId, customerName: groupOrdererName, amount: gExcess,
          accountId: groupPaymentForm.accountId, bookingCode: groupPaymentTarget.code,
          date: resolvePaymentCreatedAt(groupPaymentForm.date)
        });
      }

      const crmPayReq = crmPaymentRef.current;
      setShowGroupPaymentModal(false);
      setGroupPaymentForm({ amount: '', paymentMethod: 'Transfer Bank', paymentStage: 'DP Awal', accountId: '', notes: 'Setoran Tambahan', date: todayDateStr() });
      fetchData();
      if (crmPayReq) { crmPaymentRef.current = crmPayReq; finalizeCrmPayment(); }
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'create',
        module: 'Pembayaran',
        targetLabel: groupPaymentTarget.code,
        details: `Mencatat setoran grup ${groupPaymentTarget.code} senilai Rp ${amount.toLocaleString('id-ID')} untuk ${paxCount} peserta.` + (gExcess > 0 ? ` Kelebihan bayar Rp ${gExcess.toLocaleString('id-ID')} masuk Saldo Deposit ${groupOrdererName || 'Pemesan'}.` : '')
      });
    } catch (err) {
      alert("Gagal mencatat setoran grup: " + err.message);
    } finally {
      groupPaymentLockRef.current = false;
      setIsSavingGroupPayment(false);
    }
  };

  // ============ 5 AKSI UTAMA LEVEL GRUP (Riwayat, Edit, Reschedule, Batalkan, Hapus) ============
  // Owner sekarang mikirin "1 booking" itu ya 1 GRUP (kode di kolom Kode ringkasan),
  // bukan per baris peserta. 5 aksi di bawah ini jadi versi PRIMER level grup dari
  // aksi yang UDAH ADA per-peserta di dropdown "Aksi Lainnya" tiap baris — versi
  // per-peserta itu TETAP ada & TETAP jalan apa adanya, buat kasus cuma 1 orang
  // dalam grup yang perlu ditangani sendirian.

  // ---- 1. Riwayat Pembayaran ----
  // Ambil dulu SEMUA payments_income lintas tiap peserta dalam grup, di-keyed
  // by bookingId (dipakai jg buat cari booking mana yang perlu disinkronkan
  // pas edit/hapus). Data mentah ini baru digabung jadi baris TRANSAKSI (bukan
  // per-pax) pas dirender — lihat buildMergedGroupTransactions di atas.
  const fetchGroupHistoryPayments = async (items) => {
    const entries = await Promise.all(items.map(async (b) => {
      try {
        const q = query(collection(db, 'payments_income'), where('bookingId', '==', b.id));
        const snap = await getDocs(q);
        return [b.id, snap.docs.map(d => ({ id: d.id, ...d.data() }))];
      } catch (err) {
        console.error('Gagal mengambil riwayat setoran grup:', err);
        return [b.id, []];
      }
    }));
    const map = {};
    entries.forEach(([bid, list]) => { map[bid] = list; });
    setGroupHistoryPayments(map);
  };

  const handleOpenGroupHistory = async (items) => {
    setGroupHistoryItems(items);
    setEditingGroupPaymentId(null);
    setShowGroupHistoryModal(true);
    await fetchGroupHistoryPayments(items);
  };

  // Adaptasi kecil dari handleDeletePayment/handleSavePaymentEdit: di modal grup
  // nggak ada 1 "selectedBookingForHistory" tunggal (isinya beberapa booking
  // sekaligus), jadi booking mana yang perlu di-syncBookingTotalPaid ditentukan
  // dari field bookingId yang emang udah nempel di tiap dokumen payments_income.
  const handleDeleteGroupPayment = async (pay) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh menghapus riwayat pembayaran.");
      return;
    }
    if (blockIfBookingClosed(groupHistoryItems.find(b => b.id === pay.bookingId), 'Menghapus setoran')) return;
    if (await blockIfPackageRecognized(groupHistoryItems.find(b => b.id === pay.bookingId)?.packageId || pay.packageId, 'Menghapus setoran')) return;
    if (pay.settlementStatus === 'settled') { alert(SETTLED_BLOCK_MSG); return; }
    if (pay.isDepositConversion) { alert(DEPOSIT_CONV_BLOCK_MSG); return; }
    if (pay.accountId && await isAccountMutationReconciled(pay.accountId, [pay.id, pay.groupTransactionId])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const groupPayBooking = groupHistoryItems.find(b => b.id === pay.bookingId);
    const groupPayIsDeposit = pay.paymentMethod === 'Saldo Deposit';
    if (groupPayIsDeposit && !(await validateDepositPaymentChange(groupPayBooking, 0))) return;
    if (!confirm(`Apakah Anda yakin ingin menghapus catatan pembayaran ini?${groupPayIsDeposit ? `\n\nSetoran ini dibayar pakai Saldo Deposit — Rp ${(Number(pay.amount) || 0).toLocaleString('id-ID')} akan dikembalikan ke Saldo Deposit ${groupPayBooking?.ordererName || 'Pemesan'}.` : ''}`)) return;
    try {
      await deleteDoc(doc(db, 'payments_income', pay.id));
      if (groupPayIsDeposit) {
        await restoreDepositForPayment(groupPayBooking, Number(pay.amount) || 0,
          `Setoran booking ${groupPayBooking?.bookingCode || pay.bookingCode || ''} (dibayar pakai Saldo Deposit) dihapus — saldo dikembalikan`);
      }
      if (pay.accountId && !pay.settlementStatus) {
        if (pay.groupTransactionId) {
          // Porsi dari setoran grup gabungan: baris mutasinya milik bersama
          // (sourceDocId = groupTransactionId), jadi cuma dikurangi porsi NET-nya.
          await adjustGroupMutationShare(pay.accountId, pay.groupTransactionId, -netOf(pay));
        } else {
          await removeAccountMutationBySource(pay.accountId, pay.id, -netOf(pay));
        }
      }
      if (pay.groupTransactionId) {
        await resyncGroupEdcAdminFee(pay.groupTransactionId, {
          accountId: pay.accountId,
          date: pay.createdAt,
          bookingCode: groupHistoryItems.find(b => b.id === pay.bookingId)?.groupBookingCode || pay.bookingCode
        });
      } else {
        await syncEdcAdminFeeExpense(pay.id, { mdrAmount: 0 });
      }
      await deleteJournalEntriesBySource('income_payment', pay.id);
      const bookingItem = groupHistoryItems.find(b => b.id === pay.bookingId);
      if (bookingItem) await syncBookingTotalPaid(bookingItem.id, bookingItem.totalAmount);
      await fetchGroupHistoryPayments(groupHistoryItems);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Pembayaran',
        targetLabel: bookingItem?.jamaahName || bookingItem?.bookingCode,
        details: `Menghapus catatan pembayaran grup senilai Rp ${(Number(pay.amount) || 0).toLocaleString('id-ID')} untuk booking ${bookingItem?.bookingCode || '-'}.`
      });
    } catch (err) {
      alert("Gagal menghapus pembayaran: " + err.message);
    }
  };

  const handleSaveGroupPaymentEdit = async (pay) => {
    if (paymentEditLockRef.current) return;
    paymentEditLockRef.current = true;
    try {
      return await handleSaveGroupPaymentEditInner(pay);
    } finally {
      paymentEditLockRef.current = false;
    }
  };

  const handleSaveGroupPaymentEditInner = async (pay) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh mengedit riwayat pembayaran.");
      return;
    }
    if (blockIfBookingClosed(groupHistoryItems.find(b => b.id === pay.bookingId), 'Mengedit setoran')) return;
    if (await blockIfPackageRecognized(groupHistoryItems.find(b => b.id === pay.bookingId)?.packageId || pay.packageId, 'Mengedit setoran')) return;
    if (pay.settlementStatus === 'settled') { alert(SETTLED_BLOCK_MSG); return; }
    if (pay.isDepositConversion) { alert(DEPOSIT_CONV_BLOCK_MSG); return; }
    if ((pay.paymentMethod === 'Saldo Deposit') !== (paymentEditForm.paymentMethod === 'Saldo Deposit')) {
      alert("Ganti Metode Bayar ke/dari \"Saldo Deposit\" nggak bisa lewat edit ini (biar saldo deposit & akun Kas/Bank tetap akurat). Hapus catatan ini, terus catat ulang lewat \"+Bayar\".");
      return;
    }
    // Sama kayak handleSavePaymentEdit — kalau setoran ini masih porsi dari
    // transaksi grup yang digabung, baris Riwayat Mutasinya dipakai bareng
    // peserta lain, jadi akunnya nggak boleh diganti lewat sini.
    if (pay?.groupTransactionId && pay?.accountId && paymentEditForm.accountId && paymentEditForm.accountId !== pay.accountId) {
      alert("Setoran ini bagian dari transaksi setoran grup yang digabung — akun Kas/Bank-nya nggak bisa diganti lewat sini (baris Riwayat Mutasi-nya dipakai bareng peserta lain dalam transaksi yang sama). Nominal & tanggal tetap bisa dikoreksi. Kalau akunnya emang salah, hubungi tim IT/Finance buat koreksi manual.");
      return;
    }
    const bookingItemForDate = groupHistoryItems.find(b => b.id === pay.bookingId);
    if (paymentEditForm.date && isPaymentDateBeforeBooking(paymentEditForm.date, bookingItemForDate?.createdAt)) {
      const minDate = getBookingMinDate(bookingItemForDate?.createdAt);
      alert(`Tanggal setoran nggak boleh sebelum tanggal pemesanan ${bookingItemForDate?.bookingCode || ''} dibuat (${minDate.split('-').reverse().join('/')}).`);
      return;
    }
    // Validasi dini (sebelum ada penulisan apa pun).
    if (!(Number(paymentEditForm.amount) > 0)) {
      alert("Nominal setoran harus berupa angka lebih dari 0.");
      return;
    }
    if (paymentEditForm.paymentMethod !== 'Saldo Deposit' && !paymentEditForm.accountId) {
      alert("Akun Kas/Bank wajib dipilih untuk metode pembayaran ini.");
      return;
    }
    if (paymentEditForm.paymentMethod !== 'Saldo Deposit' && paymentEditForm.accountId !== pay?.accountId
      && !confirmAccountEntity(entityOfBooking(groupHistoryItems.find(b => b.id === pay.bookingId)), paymentEditForm.accountId)) return;
    if (savingPaymentEdit) return;
    // Sama kayak handleSavePaymentEdit: blok kalau mutasinya udah direkonsiliasi.
    if (pay?.accountId && await isAccountMutationReconciled(pay.accountId, [pay.id, pay.groupTransactionId])) {
      alert(RECON_BLOCK_MSG);
      return;
    }
    const groupDepositDelta = pay?.paymentMethod === 'Saldo Deposit'
      ? Math.round(Number(paymentEditForm.amount) - (Number(pay.amount) || 0))
      : 0;
    if (groupDepositDelta !== 0 && !(await validateDepositPaymentChange(bookingItemForDate, groupDepositDelta))) return;
    setSavingPaymentEdit(true);
    try {
      // EDC: "dulunya EDC" dideteksi dari data tersimpan (mdrAmount > 0) selain
      // nama metode, biar tetap benar kalau metodenya udah direname/dihapus.
      // Nominal di baris mutasi harus NET (dikurangi potongan MDR), bukan gross.
      const oldWasEdc = !!findEdcMethod(pay?.paymentMethod) || (Number(pay?.mdrAmount) || 0) > 0;
      const newEdcMatch = findEdcMethod(paymentEditForm.paymentMethod);
      const editMdr = resolveEditMdr(pay, paymentEditForm.paymentMethod, paymentEditForm.amount);
      const legacyEdcOld = !!pay && !pay.settlementStatus && (!!findEdcMethod(pay.paymentMethod) || (Number(pay.mdrAmount) || 0) > 0);
      const newPendingEdc = !!findEdcMethod(paymentEditForm.paymentMethod) && !legacyEdcOld;
      const mdrAmount = newPendingEdc ? 0 : editMdr.mdrAmount;
      const isOrWasEdc = oldWasEdc || !!newEdcMatch || mdrAmount > 0;
      const newNetAmount = Number(paymentEditForm.amount) - mdrAmount;

      await updateDoc(doc(db, 'payments_income', pay.id), {
        amount: Number(paymentEditForm.amount),
        paymentMethod: paymentEditForm.paymentMethod,
        paymentStage: PAYMENT_STAGES.includes(paymentEditForm.paymentStage) ? paymentEditForm.paymentStage : getEffectiveStageOf(pay.id, groupHistoryPayments[pay.bookingId] || []),
        notes: paymentEditForm.notes,
        ...(paymentEditForm.paymentMethod !== 'Saldo Deposit' ? { accountId: paymentEditForm.accountId, accountName: financialAccounts.find(a => a.id === paymentEditForm.accountId)?.name || '' } : {}),
        mdrAmount,
        mdrPercent: editMdr.mdrPercent,
        edcMethodId: editMdr.edcMethodId,
        settlementStatus: newPendingEdc ? 'pending' : deleteField(),
        estimatedMdrAmount: newPendingEdc ? editMdr.mdrAmount : deleteField(),
        ...(paymentEditForm.date ? { createdAt: resolvePaymentCreatedAt(paymentEditForm.date) } : {})
      });
      if (groupDepositDelta !== 0) {
        await restoreDepositForPayment(bookingItemForDate, -groupDepositDelta,
          `Koreksi nominal setoran booking ${bookingItemForDate?.bookingCode || pay.bookingCode || ''} (Saldo Deposit): Rp ${(Number(pay.amount) || 0).toLocaleString('id-ID')} -> Rp ${Number(paymentEditForm.amount).toLocaleString('id-ID')}`);
      }

      // Sama kayak handleSavePaymentEdit — kalau akunnya diganti, uangnya
      // dipindah PENUH ke akun baru (bukan cuma nyesuain selisih nominal di
      // akun lama), biar Riwayat Mutasi per akun (BSI/BCA/dst) nggak
      // selisih sama Riwayat Pembayaran. Tanggal barunya (kalau diganti) juga
      // dihitung sekali & dipakai konsisten ke semua percabangan, biar
      // Riwayat Mutasi nggak diam-diam nyisain tanggal lama.
      const resolvedNewDate = paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : pay?.createdAt;
      const groupPaymentAccountChanged = pay.accountId && paymentEditForm.accountId && paymentEditForm.accountId !== pay.accountId;
      if (pay.accountId && paymentEditForm.paymentMethod !== 'Saldo Deposit') {
        if (groupPaymentAccountChanged || (isOrWasEdc && !pay.groupTransactionId)) {
          // (Porsi grup gabungan yang pindah akun udah diblok di validasi awal.)
          // EDC (lama/baru): delta GROSS nggak valid buat baris mutasi (isinya
          // NET setelah MDR), jadi diganti total (hapus+tulis ulang) pakai
          // NET lama untuk reversal & NET baru untuk kredit.
          await removeAccountMutationBySource(pay.accountId, pay.id, -netOf(pay));
          await adjustAccountBalance(paymentEditForm.accountId, newNetAmount, {
            description: paymentEditForm.notes || pay.bookingCode || '-',
            source: 'income_payment',
            sourceDocId: pay.id,
            date: resolvedNewDate
          });
        } else if (pay.groupTransactionId) {
          // Porsi dari setoran grup gabungan (akun nggak berubah): baris
          // mutasi bersama (sourceDocId = groupTransactionId, isinya NET)
          // disesuaikan lewat delta NET, bukan dihapus/ditulis ulang per doc.
          const deltaNet = (newNetAmount) - netOf(pay);
          await adjustGroupMutationShare(pay.accountId, pay.groupTransactionId, deltaNet, resolvedNewDate);
        } else {
          const delta = Number(paymentEditForm.amount) - (Number(pay.amount) || 0);
          await updateAccountMutationAmount(pay.accountId, pay.id, Number(paymentEditForm.amount), delta, resolvedNewDate);
        }
      } else if (!pay.accountId && paymentEditForm.accountId && paymentEditForm.paymentMethod !== 'Saldo Deposit') {
        await adjustAccountBalance(paymentEditForm.accountId, newNetAmount, {
          description: paymentEditForm.notes || pay.bookingCode || '-',
          source: 'income_payment',
          sourceDocId: pay.id,
          date: resolvedNewDate
        });
      }

      const bookingItem = groupHistoryItems.find(b => b.id === pay.bookingId);

      // Sama kayak handleSavePaymentEdit — jurnal lama dihapus & diposting
      // ulang pakai nominal/akun barunya, biar Neraca/Buku Besar ikut
      // kekoreksi.
      await deleteJournalEntriesBySource('income_payment', pay.id);
      await postIncomePayment({
        paymentId: pay.id,
        bookingCode: bookingItem?.bookingCode || pay.bookingCode,
        amount: Number(paymentEditForm.amount),
        mdrAmount,
        pendingSettlement: newPendingEdc,
        paymentMethod: paymentEditForm.paymentMethod,
        accountId: paymentEditForm.accountId,
        accountName: financialAccounts.find(a => a.id === paymentEditForm.accountId)?.name || '',
        date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : pay?.createdAt,
        createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
      }).catch(err => {
        console.error('Gagal posting ulang jurnal edit setoran grup:', err);
        alert(`Setoran berhasil diedit, TAPI jurnal koreksinya GAGAL diposting ulang (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk setoran ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
      });
      // Akun yang beneran dikredit = akun di form (kalau bukan Saldo Deposit).
      const creditedAccountId = paymentEditForm.accountId || pay?.accountId || '';
      if (pay.groupTransactionId) {
        // Porsi grup: satu doc biaya per transaksi (key = groupTransactionId)
        // = total MDR semua porsi (dibaca ulang setelah update di atas).
        await resyncGroupEdcAdminFee(pay.groupTransactionId, {
          accountId: creditedAccountId,
          date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : pay?.createdAt,
          bookingCode: bookingItem?.groupBookingCode || bookingItem?.bookingCode || pay.bookingCode
        });
      } else {
        await syncEdcAdminFeeExpense(pay.id, {
          mdrAmount,
          accountId: creditedAccountId,
          accountName: financialAccounts.find(a => a.id === creditedAccountId)?.name || '',
          date: paymentEditForm.date ? resolvePaymentCreatedAt(paymentEditForm.date) : pay?.createdAt,
          bookingCode: bookingItem?.bookingCode || pay.bookingCode
        });
      }

      setEditingGroupPaymentId(null);
      if (bookingItem) await syncBookingTotalPaid(bookingItem.id, bookingItem.totalAmount);
      await fetchGroupHistoryPayments(groupHistoryItems);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Pembayaran',
        targetLabel: bookingItem?.jamaahName || bookingItem?.bookingCode,
        details: `Mengedit catatan pembayaran grup booking ${bookingItem?.bookingCode || '-'} menjadi Rp ${Number(paymentEditForm.amount).toLocaleString('id-ID')}.`
      });
    } catch (err) {
      alert("Gagal memperbarui pembayaran: " + err.message);
    } finally {
      setSavingPaymentEdit(false);
    }
  };

  // Hapus 1 baris TRANSAKSI GABUNGAN (hasil split ke beberapa pax sekaligus)
  // dari modal Riwayat Pembayaran — semua dokumen payments_income yang
  // digabung jadi baris itu ikut kehapus, terus totalPaid/paymentStatus tiap
  // booking yang kena dampak disinkronkan ulang. Baris gabungan sengaja nggak
  // punya opsi Edit (redistribusi ulang totalnya ke N porsi berisiko salah
  // hitung) — kalau perlu dikoreksi, hapus di sini terus catat ulang lewat "+Bayar".
  const handleDeleteMergedGroupPayment = async (docs) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh menghapus riwayat pembayaran.");
      return;
    }
    if (blockIfBookingClosed((docs || []).map(d => bookings.find(b => b.id === d.bookingId)), 'Menghapus setoran')) return;
    if (await blockIfPackageRecognized((docs || []).map(d => d.packageId), 'Menghapus setoran')) return;
    if (docs.some(d => d.settlementStatus === 'settled')) { alert(SETTLED_BLOCK_MSG); return; }
    if (docs.some(d => d.isDepositConversion)) { alert(DEPOSIT_CONV_BLOCK_MSG); return; }
    {
      const reconAccountId = docs.find(d => d.accountId)?.accountId;
      const reconSourceIds = [...docs.map(d => d.id), docs.find(d => d.groupTransactionId)?.groupTransactionId];
      if (reconAccountId && await isAccountMutationReconciled(reconAccountId, reconSourceIds)) {
        alert(RECON_BLOCK_MSG);
        return;
      }
    }
    if (!confirm(`Apakah Anda yakin ingin menghapus transaksi setoran ini? ${docs.length} catatan pembagian ke peserta akan ikut terhapus.`)) return;
    try {
      const totalAmount = docs.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
      // Baris mutasi & saldo akun isinya NET (gross - MDR) — reversal pakai total NET.
      const totalNet = docs.reduce((acc, d) => acc + netOf(d), 0);
      await Promise.all(docs.map(d => deleteDoc(doc(db, 'payments_income', d.id))));
      // Tiap pecahan pax di transaksi gabungan ini punya jurnal `income_payment`
      // sendiri-sendiri (sourceDocId = id doc payments_income masing-masing,
      // BUKAN groupTransactionId) — jadi dihapus satu-satu juga.
      await Promise.all(docs.map(d => deleteJournalEntriesBySource('income_payment', d.id)));
      // Setoran grup yang dicatat lewat "Terima Setoran Jamaah" di modul
      // Keuangan cuma punya SATU baris mutasi buat seluruh transaksi
      // (sourceDocId = groupTransactionId, lihat FinanceModule.jsx) — jadi
      // dicoba cari & hapus itu dulu. Kalau nggak ketemu (transaksi lama /
      // dicatat lewat "Catat Setoran Grup" yang masih 1 baris mutasi per
      // pecahan pax), baru fallback hapus satu-satu lewat id doc aslinya.
      const mutationAccountId = docs.find(d => d.accountId)?.accountId;
      if (mutationAccountId) {
        const mergedSourceDocId = docs.find(d => d.groupTransactionId)?.groupTransactionId;
        let foundMerged = false;
        if (mergedSourceDocId) {
          const mutQ = query(collection(db, 'account_mutations'), where('accountId', '==', mutationAccountId), where('sourceDocId', '==', mergedSourceDocId));
          const mutSnap = await getDocs(mutQ);
          if (mutSnap.docs.length > 0) {
            foundMerged = true;
            await Promise.all(mutSnap.docs.map(d => deleteDoc(d.ref)));
            await updateDoc(doc(db, 'financial_accounts', mutationAccountId), { balance: increment(-totalNet) });
          }
        }
        if (!foundMerged) {
          // Tiap doc balikin porsinya sendiri ke saldo akun Kas/Bank asalnya, dan
          // baris mutasinya masing-masing ikut hilang dari riwayat (doc yang
          // dibayar pakai Saldo Deposit dilewati — nggak punya accountId).
          await Promise.all(docs.map(d => d.accountId ? removeAccountMutationBySource(d.accountId, d.id, -netOf(d)) : Promise.resolve()));
        }
      }
      // Bersihin biaya admin EDC: tiap id doc (jalur per-pecahan) + groupTransactionId (jalur gabungan).
      {
        const mdrKeys = new Set(docs.map(d => d.id));
        docs.forEach(d => { if (d.groupTransactionId) mdrKeys.add(d.groupTransactionId); });
        await Promise.all([...mdrKeys].map(k => syncEdcAdminFeeExpense(k, { mdrAmount: 0 })));
      }

      // Sinkronkan totalPaid/paymentStatus tiap booking unik yang kena dampak
      const uniqueBookingIds = [...new Set(docs.map(d => d.bookingId))];
      await Promise.all(uniqueBookingIds.map(bid => {
        const bookingItem = groupHistoryItems.find(b => b.id === bid);
        return bookingItem ? syncBookingTotalPaid(bookingItem.id, bookingItem.totalAmount) : Promise.resolve();
      }));

      await fetchGroupHistoryPayments(groupHistoryItems);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Pembayaran',
        targetLabel: docs[0]?.bookingCode,
        details: `Menghapus transaksi setoran grup senilai Rp ${totalAmount.toLocaleString('id-ID')} (${docs.length} catatan pembagian peserta).`
      });
    } catch (err) {
      alert("Gagal menghapus transaksi setoran: " + err.message);
    }
  };

  // ---- 2. Edit Booking (Grup) ----
  // Modal kecil TERPISAH dari modal registrasi besar — sengaja nggak dipakai
  // ulang biar nggak keruwetan sama alur single/multi-pax & Edit per-peserta
  // yang udah jalan. Cuma edit field yang emang shared se-grup: Paket, Pemesan,
  // Tipe Kamar, Alokasi Bus. Identitas peserta TETAP di Edit per-peserta.
  const handleOpenGroupEditModal = (group) => {
    if (!canEditOwnGroup(group)) {
      alert("Cuma Finance, Super Admin, TC, atau Sales yang boleh mengakses ini.");
      return;
    }
    setGroupEditTarget(group);
    // Prefill Biaya Tambahan & Potongan Harga dari gabungan seluruh pax di
    // grup ini — karena tiap booking nyimpen porsi hasil split-nya sendiri,
    // digabung balik (mergeExtraLists) jadi daftar flat aslinya.
    setGroupEditForm({
      packageId: group.primary?.packageId || '',
      ordererId: group.primary?.ordererId || (group.primary?.ordererName ? '__new__' : ''),
      roomType: group.primary?.roomType || 'Quad',
      busGroup: group.primary?.busGroup || 'Bus 1',
      addPaymentAmount: '',
      addPaymentMethod: 'Transfer Bank',
      addPaymentStage: suggestPaymentStage({
        totalAmount: (group.items || []).reduce((a, b) => a + (Number(b.totalAmount) || 0), 0),
        totalPaid: (group.items || []).reduce((a, b) => a + (Number(b.totalPaid) || 0), 0),
        dp2Paid: (() => { const all = group.items || []; const act = all.filter(i => (i.status || 'active') === 'active'); return (act.length ? act : all).some(b => b.dp2Paid); })(),
        amount: 0
      }),
      addAccountId: '',
      addPaymentNotes: 'Setoran Tambahan',
      addPaymentDate: todayDateStr(),
      // 9 Des 2026: cuma dari peserta AKTIF — biaya/diskon milik peserta yang
      // sudah batal/reschedule jangan ikut kebagi lagi ke peserta tersisa.
      extraCharges: mergeExtraLists((group.items || []).filter(b => (b.status || 'active') === 'active'), 'extraCharges'),
      extraDiscounts: mergeExtraLists((group.items || []).filter(b => (b.status || 'active') === 'active'), 'extraDiscounts')
    });
    setGroupChargeDraft({ name: '', amount: '', notes: '' });
    setEditingGroupChargeId(null);
    setGroupDiscountDraft({ name: '', amount: '', notes: '' });
    setEditingGroupDiscountId(null);
    setGroupEditNewOrdererForm({ fullName: group.primary?.ordererName || '', phone: '', nik: '', passportNumber: '', birthDate: '' });
    setAddPaxForm({
      jamaahId: '',
      newJamaah: { fullName: '', phone: '', nik: '', passportNumber: '', birthDate: '' },
      roomType: group.primary?.roomType || 'Quad'
    });
    setShowGroupEditModal(true);
  };

  // ---- 2b. Tambah Peserta Baru ke grup yang sudah ada (nyusul belakangan) ----
  // Finance/Super Admin/TC/Sales semua boleh, ke grup MANAPUN (nggak digembok
  // kepemilikan lagi, lihat canAddParticipant) — beda sama edit data grup
  // (harga/paket/biaya tambahan) yang tetap eksklusif Finance/Super Admin
  // lewat handleGroupEditSubmit di bawah.
  const handleAddPaxToGroup = async () => {
    if (!groupEditTarget || !canEditOwnGroup(groupEditTarget)) {
      alert("Cuma Finance, Super Admin, TC, atau Sales yang boleh menambah peserta.");
      return;
    }
    if (await blockIfPackageRecognized(groupEditTarget?.primary?.packageId, 'Menambah peserta')) return;
    if (!addPaxForm.jamaahId) {
      alert("Pilih Data Master Jamaah untuk peserta baru ini, atau tambah jamaah baru.");
      return;
    }
    if (addPaxForm.jamaahId === '__new__' && !addPaxForm.newJamaah.fullName.trim()) {
      alert("Isi nama lengkap peserta baru terlebih dahulu.");
      return;
    }

    try {
      const pkg = packagesList.find(p => p.id === groupEditTarget.primary?.packageId);
      if (!pkg) {
        alert("Paket travel grup ini tidak ditemukan.");
        return;
      }
      // Reservasi 1 seat secara atomik SEBELUM jamaah/booking baru dibuat —
      // lihat penjelasan lengkap di reserveQuota().
      try {
        await reserveQuota(pkg.id, 1);
      } catch (quotaErr) {
        if (quotaErr instanceof InsufficientQuotaError) {
          alert(`Kuota paket ini sudah habis. Sisa seat: ${quotaErr.remaining}.`);
        } else {
          alert("Gagal memeriksa kuota paket: " + quotaErr.message);
        }
        return;
      }

      let newJamaahData;
      if (addPaxForm.jamaahId === '__new__') {
        const newCode = await getNextCustomerCode();
        // Tanggal Lahir WAJIB buat login Portal Jamaah nanti — prioritas dari
        // field Tanggal Lahir yang diisi manual staf, kalau kosong baru coba
        // baca otomatis dari NIK (lihat deriveBirthInfoFromNik di atas).
        const addPaxNikInfo = deriveBirthInfoFromNik(addPaxForm.newJamaah.nik);
        const newJamaahRef = await addDoc(collection(db, 'jamaah'), {
          customerCode: newCode,
          fullName: addPaxForm.newJamaah.fullName.trim(),
          nik: addPaxForm.newJamaah.nik || '',
          gender: addPaxNikInfo?.gender || 'L',
          birthDate: addPaxForm.newJamaah.birthDate || addPaxNikInfo?.birthDate || '',
          phone: addPaxForm.newJamaah.phone || '',
          passportNumber: addPaxForm.newJamaah.passportNumber || '',
          passportExpiry: '',
          address: '',
          createdAt: new Date().toISOString()
        });
        newJamaahData = { id: newJamaahRef.id, fullName: addPaxForm.newJamaah.fullName.trim(), passportNumber: addPaxForm.newJamaah.passportNumber || '-' };
      } else {
        const existing = jamaahList.find(j => j.id === addPaxForm.jamaahId);
        if (!existing) { alert("Data jamaah tidak ditemukan."); return; }
        newJamaahData = { id: existing.id, fullName: existing.fullName, passportNumber: existing.passportNumber || '-' };
      }

      const addPaxPpnExempt = isPpnExemptType(pkg);
      let price = basePriceForRoom(pkg, addPaxForm.roomType);
      price = addPPN(price, addPaxPpnExempt).total; // + PPN 1,1% (Umroh Reguler/Haji: tanpa PPN)

      const existingIndexes = groupEditTarget.items.map(b => Number(b.groupPaxIndex) || 0);
      const newIndex = (existingIndexes.length > 0 ? Math.max(...existingIndexes) : groupEditTarget.items.length) + 1;
      const newTotalPax = groupEditTarget.items.length + 1;
      const bookingCode = `${groupEditTarget.code}-${newIndex}`;

      const emptyDocChecklist = {
        passport: false, ktp_foto: false, family_cert: false, sponsor_letter: false,
        bank_statement: false, vaccine_cert: false, visa: false, ticket: false
      };

      // Booking pax baru + jurnal `booking_created`-nya diposting ATOMIK
      // lewat writeBatch — sama kayak alur registrasi booking baru (lihat
      // catatan panjang di journal.js).
      const addPaxBatch = writeBatch(db);
      const addPaxBookingRef = doc(collection(db, 'bookings'));
      addPaxBatch.set(addPaxBookingRef, {
        bookingCode,
        groupBookingCode: groupEditTarget.code,
        groupPaxIndex: newIndex,
        groupTotalPax: newTotalPax,
        packageId: pkg.id,
        packageName: pkg.name,
        packageCode: pkg.code,
        departureDate: pkg.departureDate,
        jamaahId: newJamaahData.id,
        jamaahName: newJamaahData.fullName,
        passportNumber: newJamaahData.passportNumber || '-',
        ordererId: groupEditTarget.primary?.ordererId || null,
        ordererName: groupEditTarget.primary?.ordererName || '',
        roomType: addPaxForm.roomType,
        busGroup: groupEditTarget.primary?.busGroup || 'Bus 1',
        extraCharges: [],
        extraDiscounts: [],
        totalAmount: price,
        ppnExempt: addPaxPpnExempt,
        totalPaid: 0,
        paymentStatus: 'Belum Bayar',
        documents: emptyDocChecklist,
        // Ikutin jejak audit "dibuat oleh" pax pertama di grup ini (kalau
        // ada) — murni buat konsistensi log aktivitas, BUKAN buat cek akses
        // lagi (canEditOwnGroup sekarang nggak gembok kepemilikan).
        createdByUid: groupEditTarget.primary?.createdByUid || '',
        createdByName: groupEditTarget.primary?.createdByName || '',
        // Sumber Lead ikutin punya grupnya (pax pertama) — 1 closing = 1 sumber lead yang sama.
        leadSource: groupEditTarget.primary?.leadSource || '',
        // Sumber Closing (TC/Mitra) juga ikut grupnya — kalau nggak, pax tambahan nggak kehitung di Laporan Closing TC.
        closingSourceType: groupEditTarget.primary?.closingSourceType || '',
        closingSourceId: groupEditTarget.primary?.closingSourceId || '',
        closingSourceName: groupEditTarget.primary?.closingSourceName || '',
        createdAt: new Date().toISOString()
      });

      await postBookingCreated({
        bookingId: addPaxBookingRef.id, bookingCode, totalAmount: price,
        date: new Date().toISOString(), createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
        batch: addPaxBatch
      });

      try {
        await addPaxBatch.commit();
      } catch (err) {
        alert(`Gagal menambahkan peserta baru: ${err.message}. TIDAK ada yang tersimpan (aman) — coba lagi, atau lapor ke tim IT kalau terus gagal.`);
        return;
      }

      // Sinkronkan groupTotalPax ke semua booking lain di grup ini juga,
      // biar badge "Grup X/Y" di tiap baris peserta tetap akurat.
      await Promise.all(groupEditTarget.items.map(item =>
        updateDoc(doc(db, 'bookings', item.id), { groupTotalPax: newTotalPax })
      ));

      // Kuota paket udah dikurangi duluan lewat reserveQuota() di atas (atomic
      // transaction), sebelum booking baru ini dibuat — nggak perlu increment(-1) lagi di sini.

      alert(`Peserta baru "${newJamaahData.fullName}" berhasil ditambahkan ke grup ${groupEditTarget.code}. Setoran untuk peserta ini bisa dicatat lewat "Catat Setoran Grup" atau riwayat pembayaran per-peserta.`);
      await warnIfPartnerLinked(groupEditTarget.code, 'ditambah pesertanya');
      setShowGroupEditModal(false);
      fetchData();
    } catch (err) {
      alert("Gagal menambahkan peserta baru: " + err.message);
    }
  };

  const handleGroupEditSubmit = async (e) => {
    if (groupEditLockRef.current) return;
    groupEditLockRef.current = true;
    try {
      return await handleGroupEditSubmitInner(e);
    } finally {
      groupEditLockRef.current = false;
    }
  };

  const handleGroupEditSubmitInner = async (e) => {
    e.preventDefault();
    if (!groupEditTarget) return;
    // Anti-dobel-submit — lihat penjelasan di deklarasi isSavingGroupEdit di
    // atas. Ditaruh paling awal, SEBELUM validasi apapun, biar klik kedua
    // (dobel-klik/klik pas masih lemot) langsung ke-block total, bukan cuma
    // ke-block pas udah lewat validasi.
    if (isSavingGroupEdit) return;
    setIsSavingGroupEdit(true);
    // Sisa validasi & proses simpennya semua digabung ke SATU try/finally
    // (bukan cuma sebagian) — biar isSavingGroupEdit PASTI ke-reset ke false
    // lewat jalur manapun form ini berhenti (validasi gagal, sukses, ATAU
    // error), nggak ada celah tombol Simpan kelupaan ke-lock permanen.
    try {
      // Edit data grup (identitas, room/bus, biaya tambahan/diskon/closing
      // source, dst) sekarang kebuka juga buat TC/Sales (Operational &
      // Sales), nggak eksklusif Finance/Super Admin lagi. Cek ini tetap
      // dipertahankan sebagai jaga-jaga (defense in depth) — form ini sendiri
      // udah digembok di JSX buat role yang nggak masuk canManageBookings.
      if (!canManageBookings) {
        alert("Kamu tidak punya akses untuk mengedit data booking ini.");
        return;
      }
      if (!groupEditForm.packageId) {
        alert("Pilih Paket Travel.");
        return;
      }
      // Jaga-jaga (defense in depth) — field Paket Travel di form ini sengaja
      // dikunci (disabled) di JSX, TC/Sales/Finance sekalipun cuma boleh ganti
      // paket lewat "Reschedule Grup" (canReschedule = Finance/Super Admin
      // doang), bukan dari Edit Grup ini. Tolak di sini juga kalau entah
      // gimana caranya packageId tetap kekirim beda dari aslinya.
      if (groupEditForm.packageId !== groupEditTarget.primary?.packageId) {
        alert('Paket nggak bisa diganti lewat Edit Grup. Pakai tombol "Reschedule Grup" (Finance/Super Admin) buat pindah paket.');
        return;
      }
      if (!groupEditForm.ordererId) {
        alert("Pilih atau isi data Pemesan (yang melakukan pemesanan).");
        return;
      }
      if (groupEditForm.ordererId === '__new__' && !groupEditNewOrdererForm.fullName.trim()) {
        alert("Isi nama lengkap pemesan baru terlebih dahulu.");
        return;
      }

      // Cuma booking yang statusnya masih 'active' yang kena edit/quota math —
      // yang udah cancelled/rescheduled dibiarin apa adanya (histori lama).
      const activeItems = groupEditTarget.items.filter(b => (b.status || 'active') === 'active');
      if (activeItems.length === 0) {
        alert("Tidak ada booking aktif di grup ini yang bisa diedit.");
        return;
      }

      const newPkg = packagesList.find(p => p.id === groupEditForm.packageId);
      if (!newPkg) return;

      // Resolusi Pemesan — pola sama persis dgn Pemesan di form registrasi/edit per-peserta
      let selectedOrderer = null;
      if (groupEditForm.ordererId === '__new__') {
        const newOrdererCode = await getNextCustomerCode();
        // Tanggal Lahir WAJIB buat login Portal Jamaah nanti — prioritas dari
        // field Tanggal Lahir yang diisi manual staf, kalau kosong baru coba
        // baca otomatis dari NIK (lihat deriveBirthInfoFromNik di atas).
        const groupEditOrdererNikInfo = deriveBirthInfoFromNik(groupEditNewOrdererForm.nik);
        const newOrdererRef = await addDoc(collection(db, 'jamaah'), {
          customerCode: newOrdererCode,
          fullName: groupEditNewOrdererForm.fullName.trim(),
          nik: groupEditNewOrdererForm.nik || '',
          gender: groupEditOrdererNikInfo?.gender || 'L',
          birthDate: groupEditNewOrdererForm.birthDate || groupEditOrdererNikInfo?.birthDate || '',
          phone: groupEditNewOrdererForm.phone || '',
          passportNumber: groupEditNewOrdererForm.passportNumber || '',
          passportExpiry: '',
          address: '',
          createdAt: new Date().toISOString()
        });
        selectedOrderer = { id: newOrdererRef.id, fullName: groupEditNewOrdererForm.fullName.trim() };
      } else {
        selectedOrderer = jamaahList.find(j => j.id === groupEditForm.ordererId) || null;
      }
      const ordererId = selectedOrderer?.id || null;
      const ordererName = selectedOrderer?.fullName || '';

      const groupEditPpnExempt = isPpnExemptType(newPkg);
      let price = basePriceForRoom(newPkg, groupEditForm.roomType);

      const oldPackageId = groupEditTarget.primary?.packageId;
      const packageChanged = newPkg.id !== oldPackageId;

      if (packageChanged && Number(newPkg.quotaRemaining || 0) < activeItems.length) {
        alert(`Kuota paket tujuan tidak cukup. Sisa seat: ${newPkg.quotaRemaining || 0}, dibutuhkan: ${activeItems.length}.`);
        return;
      }

      // Urutan pax dipertahankan sama kayak pas grup ini pertama kali dibuat —
      // dipakai buat pembagian biaya tambahan/diskon (sisa ke pax pertama).
      const sortedActiveForExtra = [...activeItems].sort((a, b) => {
        if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
        return 0;
      });
      // Biaya Tambahan & Potongan Harga — daftar bebas, flat per kode booking
      // rombongan ini. Tiap baris (charge/discount) dibagi rata sendiri2 ke
      // semua pax aktif (sisa ke pax pertama), lalu di-"transpose" jadi
      // daftar per-pax (perPaxExtras[i]) yang isinya sama nama/keterangan
      // tapi nominal udah jadi porsi masing2.
      const chargesList = groupEditForm.extraCharges || [];
      const discountsList = groupEditForm.extraDiscounts || [];
      const chargeSharesPerItem = chargesList.map(c => splitFlatAmount(Number(c.amount) || 0, sortedActiveForExtra.length));
      const discountSharesPerItem = discountsList.map(d => splitFlatAmount(Number(d.amount) || 0, sortedActiveForExtra.length));
      const perPaxBase = sortedActiveForExtra.map((item, i) => {
        const paxCharges = chargesList.map((c, idx) => ({ id: c.id, name: c.name, notes: c.notes || '', amount: chargeSharesPerItem[idx][i] || 0 }));
        const paxDiscounts = discountsList.map((d, idx) => ({ id: d.id, name: d.name, notes: d.notes || '', amount: discountSharesPerItem[idx][i] || 0 }));
        const chargeTotal = paxCharges.reduce((acc, c) => acc + c.amount, 0);
        const discountTotal = paxDiscounts.reduce((acc, d) => acc + d.amount, 0);
        return { paxCharges, paxDiscounts, paxDpp: price + chargeTotal - discountTotal };
      });
      // PPN dihitung atas total DPP grup lalu dibagi ke pax (lihat splitGroupPPN)
      // — mencegah selisih Rp1 antara total grup dan jumlah total per pax.
      const perPaxPpn = splitGroupPPN(perPaxBase.map(x => x.paxDpp), groupEditPpnExempt);
      const perPaxExtras = perPaxBase.map((x, i) => ({
        paxCharges: x.paxCharges, paxDiscounts: x.paxDiscounts, totalAmount: x.paxDpp + perPaxPpn[i], // + porsi PPN grup 1,1%
      }));

      // Update field2 yang emang shared ke SEMUA booking aktif di grup ini —
      // identitas peserta (jamaahId/jamaahName/dst) SENGAJA nggak disentuh.
      // totalAmount tiap pax = harga paket + porsi biaya tambahan/diskon
      // hasil bagi rata di atas.
      {
        const groupAmountsChanged = packageChanged
          || Number(groupEditForm.addPaymentAmount || 0) > 0
          || perPaxExtras.some((x, i) => Number(x.totalAmount || 0) !== Number(sortedActiveForExtra[i]?.totalAmount || 0));
        if (groupAmountsChanged && await blockIfPackageRecognized([oldPackageId, newPkg.id], 'Mengubah tagihan / paket / setoran grup ini')) return;
      }
      await Promise.all(sortedActiveForExtra.map((item, i) => updateDoc(doc(db, 'bookings', item.id), {
        packageId: newPkg.id,
        packageName: newPkg.name,
        packageCode: newPkg.code,
        departureDate: newPkg.departureDate,
        ordererId,
        ordererName,
        roomType: groupEditForm.roomType,
        busGroup: groupEditForm.busGroup,
        extraCharges: perPaxExtras[i].paxCharges,
        extraDiscounts: perPaxExtras[i].paxDiscounts,
        totalAmount: perPaxExtras[i].totalAmount,
        ppnExempt: groupEditPpnExempt,
        updatedAt: new Date().toISOString()
      })));

      // Selisih totalAmount tiap pax (biaya tambahan/diskon/kamar bisa
      // berubah dari Edit Grup ini) disesuaikan ke Piutang Jamaah &
      // Pendapatan Diterima Dimuka — pola sama persis dengan Edit booking
      // SATUAN (source `booking_edit_adjustment`), cuma dijalanin per pax
      // di sini karena Edit Grup nyentuh banyak booking sekaligus.
      await Promise.all(sortedActiveForExtra.map((item, i) => {
        const totalAmountDelta = perPaxExtras[i].totalAmount - Number(item.totalAmount || 0);
        if (totalAmountDelta === 0) return Promise.resolve();
        return postJournalEntry({
          date: new Date().toISOString(),
          description: `Koreksi Total Booking (Edit Grup) ${item.bookingCode}`,
          source: 'booking_edit_adjustment', sourceDocId: item.id, reference: item.bookingCode,
          lines: totalAmountDelta > 0 ? [
            { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: totalAmountDelta, credit: 0 },
            { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: 0, credit: totalAmountDelta },
          ] : [
            { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: -totalAmountDelta, credit: 0 },
            { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: 0, credit: -totalAmountDelta },
          ],
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal koreksi total booking grup:', err);
          alert(`Koreksi total booking grup tersimpan, TAPI jurnal koreksinya GAGAL diposting (${err.message}). Laporan Keuangan untuk koreksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });
      }));

      if (packageChanged) {
        // 1 updateDoc per paket pakai increment(activeItems.length) — lebih
        // efisien drpd loop +1/-1 per pax kayak alur hapus per-booking.
        if (oldPackageId) {
          await updateDoc(doc(db, 'packages', oldPackageId), { quotaRemaining: increment(activeItems.length) });
        }
        await updateDoc(doc(db, 'packages', newPkg.id), { quotaRemaining: increment(-activeItems.length) });
      }

      // Bagian "Tambah Setoran" opsional — dibagi rata ke activeItems, pola
      // baseShare/remainder yang sama persis dgn handleGroupPaymentSubmit.
      const addAmount = Number(groupEditForm.addPaymentAmount || 0);
      if (addAmount > 0) {
        if (groupEditForm.addPaymentMethod === 'Saldo Deposit') {
          const ordererData = jamaahList.find(j => j.id === ordererId);
          const currentBalance = Number(ordererData?.depositBalance || 0);
          if (addAmount > currentBalance) {
            alert(`Saldo Deposit Pemesan tidak cukup. Saldo saat ini: Rp ${currentBalance.toLocaleString('id-ID')}, dibutuhkan: Rp ${addAmount.toLocaleString('id-ID')}.`);
            return;
          }
        } else if (!groupEditForm.addAccountId) {
          alert("Pilih akun Kas/Bank yang nerima setoran ini dulu.");
          return;
        } else if (!confirmAccountEntity(entityOfBooking((groupEditTarget?.items || [])[0]), groupEditForm.addAccountId)) {
          return;
        }
        const groupEditAccount = financialAccounts.find(a => a.id === groupEditForm.addAccountId);
        const groupEditStageValue = PAYMENT_STAGES.includes(groupEditForm.addPaymentStage)
          ? groupEditForm.addPaymentStage
          : suggestPaymentStage({
              totalAmount: activeItems.reduce((a, b) => a + (Number(b.totalAmount) || 0), 0),
              totalPaid: activeItems.reduce((a, b) => a + (Number(b.totalPaid) || 0), 0),
              dp2Paid: activeItems.some(b => b.dp2Paid),
              amount: addAmount
            });
        const sortedActive = [...activeItems].sort((a, b) => {
          if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
          return 0;
        });
        const baseShare = Math.floor(addAmount / sortedActive.length);
        const remainder = addAmount - (baseShare * sortedActive.length);
        // EDC: potongan MDR dihitung sekali dari total setoran, dibagi rata
        // ke tiap pax pakai pola bagi-rata yang sama kayak baseShare/remainder
        // — sama persis dengan handleGroupPaymentSubmit.
        const addEdcMatch = findEdcMethod(groupEditForm.addPaymentMethod);
        const addMdrAmount = addEdcMatch ? computeEdcMdrAmount(addAmount, addEdcMatch.mdrPercent) : 0;
        const mdrBaseShare = Math.floor(addMdrAmount / sortedActive.length);
        const mdrRemainder = addMdrAmount - (mdrBaseShare * sortedActive.length);
        // Sama kayak handleGroupPaymentSubmit — tandai seluruh dokumen split
        // dari 1 kali submit setoran ini dgn groupTransactionId yang sama,
        // biar bisa digabung balik jadi 1 baris di modal Riwayat Pembayaran.
        const groupTransactionId = `gtx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        for (let i = 0; i < sortedActive.length; i++) {
          const item = sortedActive[i];
          const share = baseShare + (i === 0 ? remainder : 0);
          const mdrShare = addMdrAmount > 0 ? (mdrBaseShare + (i === 0 ? mdrRemainder : 0)) : 0;
          if (share > 0) {
            const geIncomeRef = await addDoc(collection(db, 'payments_income'), {
              bookingId: item.id,
              bookingCode: item.bookingCode,
              jamaahName: item.jamaahName,
              packageId: newPkg.id,
              packageName: newPkg.name,
              amount: share,
              paymentMethod: groupEditForm.addPaymentMethod,
              paymentStage: groupEditStageValue,
              ...(groupEditForm.addPaymentMethod !== 'Saldo Deposit' ? { accountId: groupEditForm.addAccountId, accountName: groupEditAccount?.name || '' } : {}),
              notes: `${groupEditForm.addPaymentNotes} (Grup ${groupEditTarget.code})`,
              createdAt: resolvePaymentCreatedAt(groupEditForm.addPaymentDate),
              groupTransactionId,
              mdrAmount: 0,
              mdrPercent: addEdcMatch ? (Number(addEdcMatch.mdrPercent) || 0) : 0,
              edcMethodId: addEdcMatch ? addEdcMatch.id : null,
              ...(addEdcMatch ? { settlementStatus: 'pending', estimatedMdrAmount: mdrShare } : {})
            });
            await postIncomePayment({
              paymentId: geIncomeRef.id, bookingCode: item.bookingCode, amount: share,
              mdrAmount: 0, pendingSettlement: !!addEdcMatch,
              paymentMethod: groupEditForm.addPaymentMethod,
              accountId: groupEditForm.addAccountId, accountName: groupEditAccount?.name || '',
              date: resolvePaymentCreatedAt(groupEditForm.addPaymentDate),
              createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
            }).catch(err => {
              console.error('Gagal posting jurnal setoran grup (edit):', err);
              alert(`Setoran ${item.bookingCode} tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk setoran ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
            });
          }
        }

        // Mutasi Kas/Bank dicatat SATU KALI per transaksi setoran ini (bukan
        // per pecahan pax) — pola sama persis dengan setoran grup lainnya,
        // biar "Riwayat Mutasi" persis sama jumlah uang yang beneran masuk.
        if (groupEditForm.addPaymentMethod !== 'Saldo Deposit' && addAmount > 0 && !addEdcMatch) {
          await adjustAccountBalance(groupEditForm.addAccountId, addAmount - addMdrAmount, {
            description: `Setoran Grup (Edit) ${groupEditTarget.code} (${sortedActive.length} peserta)`,
            reference: groupEditTarget.code,
            source: 'group_edit_payment',
            date: resolvePaymentCreatedAt(groupEditForm.addPaymentDate),
            sourceDocId: groupTransactionId
          });
          await syncEdcAdminFeeExpense(groupTransactionId, {
            mdrAmount: addMdrAmount,
            accountId: groupEditForm.addAccountId,
            accountName: groupEditAccount?.name || '',
            date: resolvePaymentCreatedAt(groupEditForm.addPaymentDate),
            bookingCode: groupEditTarget.code
          });
        }

        if (groupEditForm.addPaymentMethod === 'Saldo Deposit') {
          await adjustDepositBalance(ordererId, ordererName, -addAmount, 'usage', `Bayar setoran grup ${groupEditTarget.code}`, groupEditTarget.code);
        }
      }

      // Sinkronkan totalPaid/paymentStatus tiap booking aktif dari data
      // payments_income asli (totalAmount-nya bisa aja berubah kalau paket/kamar
      // ganti, atau kalau biaya tambahan/diskonnya baru diubah).
      await Promise.all(sortedActiveForExtra.map((item, i) =>
        syncBookingTotalPaid(item.id, perPaxExtras[i].totalAmount)
      ));

      // Tagihan pax yang turun & total terbayarnya jadi lebih besar -> tawarkan
      // pindah kelebihannya ke Saldo Deposit pemesan.
      await offerExcessConversion(
        sortedActiveForExtra
          .map((item, i) => ({ ...item, totalAmount: perPaxExtras[i].totalAmount, _old: Number(item.totalAmount || 0) }))
          .filter(x => x.totalAmount < x._old)
      );

      await warnIfPartnerLinked(groupEditTarget.code, 'diedit (paket/harga/biaya tambahan)');

      setShowGroupEditModal(false);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: groupEditTarget.code,
        details: `Mengedit booking grup ${groupEditTarget.code} (paket ${newPkg.name}, ${activeItems.length} peserta aktif).`
      });
    } catch (err) {
      alert("Gagal mengedit booking grup: " + err.message);
    } finally {
      setIsSavingGroupEdit(false);
    }
  };

  // ---- 3. Reschedule (Grup) ----
  const handleOpenGroupRescheduleModal = (group) => {
    if (!canReschedule) {
      alert("Cuma Finance & Super Admin yang boleh reschedule booking.");
      return;
    }
    setGroupRescheduleTarget(group);
    setGroupRescheduleForm({
      newPackageId: '',
      roomType: group.primary?.roomType || 'Quad',
      busGroup: group.primary?.busGroup || 'Bus 1'
    });
    setShowGroupRescheduleModal(true);
  };

  const handleGroupRescheduleSubmit = async (e) => {
    if (groupRescheduleLockRef.current) return;
    groupRescheduleLockRef.current = true;
    try {
      return await handleGroupRescheduleSubmitInner(e);
    } finally {
      groupRescheduleLockRef.current = false;
    }
  };

  const handleGroupRescheduleSubmitInner = async (e) => {
    e.preventDefault();
    if (!groupRescheduleTarget) return;
    if (!canReschedule) {
      alert("Cuma Finance & Super Admin yang boleh memproses reschedule.");
      return;
    }
    if (await blockIfPackageRecognized([groupRescheduleTarget?.primary?.packageId, groupRescheduleForm.newPackageId], 'Reschedule grup')) return;
    if (!groupRescheduleForm.newPackageId) {
      alert("Pilih paket/keberangkatan tujuan reschedule.");
      return;
    }

    try {
      const activeItems = groupRescheduleTarget.items.filter(b => (b.status || 'active') === 'active');
      if (activeItems.length === 0) {
        alert("Tidak ada booking aktif di grup ini yang bisa di-reschedule.");
        return;
      }
      // Urutan pax dipertahankan sama kayak pas grup ini pertama kali dibuat
      // (groupPaxIndex), biar pax 1 tetap pax 1 di grup hasil reschedule.
      const sortedActive = [...activeItems].sort((a, b) => {
        if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
        return 0;
      });

      const newPkg = packagesList.find(p => p.id === groupRescheduleForm.newPackageId);
      if (!newPkg) return;

      try {
        await reserveQuota(newPkg.id, sortedActive.length);
      } catch (quotaErr) {
        if (quotaErr instanceof InsufficientQuotaError) {
          alert(`Kuota paket tujuan tidak cukup. Sisa seat: ${quotaErr.remaining}, dibutuhkan: ${sortedActive.length}.`);
        } else {
          alert("Gagal memeriksa kuota paket tujuan: " + quotaErr.message);
        }
        return;
      }

      const groupReschedPpnExempt = isPpnExemptType(newPkg);
      let newPrice = basePriceForRoom(newPkg, groupRescheduleForm.roomType);
      newPrice = addPPN(newPrice, groupReschedPpnExempt).total; // + PPN 1,1% (Umroh Reguler/Haji: tanpa PPN)

      const newGroupBookingCode = await generateUniqueBookingCode('GRP');
      const nowIso = new Date().toISOString();

      for (let i = 0; i < sortedActive.length; i++) {
        const oldBooking = sortedActive[i];
        // Setoran yg udah dibayar pax ini dibawa APA ADANYA (nggak dibagi rata
        // ulang) — persis kayak alur reschedule per-peserta yang udah jalan.
        const carryOverAmount = Number(oldBooking.totalPaid || 0);
        const newBookingCode = `${newGroupBookingCode}-${i + 1}`;

        const newBookingRef = await addDoc(collection(db, 'bookings'), {
          bookingCode: newBookingCode,
          groupBookingCode: newGroupBookingCode,
          groupPaxIndex: i + 1,
          groupTotalPax: sortedActive.length,
          packageId: newPkg.id,
          packageName: newPkg.name,
          packageCode: newPkg.code,
          departureDate: newPkg.departureDate,
          jamaahId: oldBooking.jamaahId,
          jamaahName: oldBooking.jamaahName,
          passportNumber: oldBooking.passportNumber || '-',
          ordererId: oldBooking.ordererId || null,
          ordererName: oldBooking.ordererName || '',
          roomType: groupRescheduleForm.roomType,
          busGroup: groupRescheduleForm.busGroup,
          totalAmount: newPrice,
          ppnExempt: groupReschedPpnExempt,
          totalPaid: carryOverAmount,
          paymentStatus: resolvePaymentStatus(carryOverAmount, newPrice),
          documents: oldBooking.documents || {
            passport: false, ktp_foto: false, family_cert: false, sponsor_letter: false,
            bank_statement: false, vaccine_cert: false, visa: false, ticket: false
          },
          rescheduledFromBookingId: oldBooking.id,
          rescheduledFromBookingCode: oldBooking.bookingCode,
          // Bawa terus kepemilikan (createdByUid/Name) dari booking lama —
          // sama kayak reschedule per-peserta, biar TC/Sales yang bikin
          // booking aslinya tetap bisa Edit booking hasil reschedule grup ini.
          createdByUid: oldBooking.createdByUid || '',
          createdByName: oldBooking.createdByName || '',
          leadSource: oldBooking.leadSource || '',
          // Closing TC/Partner ikut dibawa (30 Sep 2026) — lihat catatan
          // panjang di handleRescheduleSubmit soal kenapa ini perlu, biar
          // "Total Closingan Semua TC" nggak beda sama Neraca abis reschedule.
          closingSourceType: oldBooking.closingSourceType || '',
          closingSourceId: oldBooking.closingSourceId || '',
          closingSourceName: oldBooking.closingSourceName || '',
          createdAt: nowIso
        });

        await postBookingCreated({
          bookingId: newBookingRef.id, bookingCode: newBookingCode, totalAmount: newPrice,
          date: nowIso, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal booking reschedule grup:', err);
          alert(`Booking hasil reschedule grup (${newBookingCode}) berhasil dibuat, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Piutang Jamaah) untuk booking ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance, atau tambahkan Jurnal Manual di Laporan Keuangan → Jurnal Umum.`);
        });

        // Carry-over sekarang dilewatin ke Saldo Deposit Pemesan dulu —
        // sama persis pola reschedule per-peserta (lihat komentar panjang di
        // handleRescheduleSubmit): (a) TOP UP booking lama -> Saldo Deposit,
        // dated tanggal setoran ASLI; (b) USAGE saldo itu buat bayar booking
        // baru, dated tanggal reschedule grup diproses.
        const oldPkgForWriteOff = packagesList.find(p => p.id === oldBooking.packageId);
        if (carryOverAmount > 0) {
          const carryOverDate = await getLastPaymentDate(oldBooking.id, oldBooking.createdAt);

          if (oldBooking.ordererId) {
            await adjustDepositBalance(
              oldBooking.ordererId, oldBooking.ordererName, carryOverAmount,
              'refund_conversion', `Konversi carry-over reschedule grup booking ${oldBooking.bookingCode} -> ${newBookingCode}`,
              oldBooking.bookingCode, carryOverDate
            );
          }
          await postBookingCancelRefund({
            bookingId: oldBooking.id, bookingCode: oldBooking.bookingCode,
            writeOffAmount: 0, refundAmount: carryOverAmount,
            isRecognized: !!(oldPkgForWriteOff && oldPkgForWriteOff.revenueRecognized),
            refundToDeposit: true,
            date: carryOverDate, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal konversi carry-over ke deposit (reschedule grup):', err);
            alert(`Reschedule grup tersimpan, TAPI jurnal konversi carry-over ke Saldo Deposit GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });

          const carryPayRef = await addDoc(collection(db, 'payments_income'), {
            bookingId: newBookingRef.id,
            bookingCode: newBookingCode,
            jamaahName: oldBooking.jamaahName,
            packageId: newPkg.id,
            packageName: newPkg.name,
            amount: carryOverAmount,
            paymentMethod: 'Saldo Deposit',
            notes: `Carry-over reschedule grup dari booking ${oldBooking.bookingCode} (via Saldo Deposit)`,
            createdAt: nowIso
          });
          await postIncomePayment({
            paymentId: carryPayRef.id, bookingCode: newBookingCode, amount: carryOverAmount,
            paymentMethod: 'Saldo Deposit', date: nowIso,
            createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal pemakaian Saldo Deposit (reschedule grup):', err);
            alert(`Reschedule grup tersimpan, TAPI jurnal pemakaian Saldo Deposit buat booking baru GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
          if (oldBooking.ordererId) {
            await adjustDepositBalance(
              oldBooking.ordererId, oldBooking.ordererName, -carryOverAmount,
              'usage', `Bayar booking hasil reschedule grup ${newBookingCode} (carry-over dari ${oldBooking.bookingCode})`,
              newBookingCode
            );
          }
        }

        // Tutup buku booking lama — write-off sisa piutang yang nggak akan
        // ketagih lewat booking lama (pola sama kayak reschedule per-peserta).
        // TERPISAH dari konversi carry-over di atas (dated tanggal reschedule
        // diproses, bukan tanggal setoran).
        {
          const oldWriteOff = Math.max(0, Number(oldBooking.totalAmount || 0) - Number(oldBooking.totalPaid || 0));
          if (oldWriteOff > 0) {
            await postBookingCancelRefund({
              bookingId: oldBooking.id, bookingCode: oldBooking.bookingCode,
              writeOffAmount: oldWriteOff, refundAmount: 0,
              isRecognized: !!(oldPkgForWriteOff && oldPkgForWriteOff.revenueRecognized),
              date: nowIso, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
            }).catch(err => {
              console.error('Gagal posting jurnal tutup buku booking lama (reschedule grup):', err);
              alert(`Reschedule grup tersimpan, TAPI jurnal tutup buku booking lamanya GAGAL diposting (${err.message}). Laporan Keuangan untuk reschedule ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
            });
          }
        }

        await updateDoc(doc(db, 'bookings', oldBooking.id), {
          status: 'rescheduled',
          rescheduledAt: nowIso,
          rescheduledToBookingId: newBookingRef.id,
          rescheduledToBookingCode: newBookingCode
        });
      }

      // Lepas kuota dari paket lama & kurangi dari paket baru — 1 updateDoc
      // per paket (bukan loop +1/-1 per pax).
      const oldPackageId = groupRescheduleTarget.primary?.packageId;
      if (oldPackageId) {
        await updateDoc(doc(db, 'packages', oldPackageId), { quotaRemaining: increment(sortedActive.length) });
      }
      // Kuota paket tujuan udah dikurangi duluan lewat reserveQuota() di atas
      // (atomic transaction) — nggak perlu increment(-sortedActive.length) lagi di sini.

      // Balikin stok perlengkapan yang udah kepotong buat SELURUH booking
      // lama di grup ini — keberangkatannya beda sekarang.
      await restoreEquipmentStockForBookings(sortedActive.map(b => b.id));

      await warnIfPartnerLinked(groupRescheduleTarget.code, 'di-reschedule');

      setShowGroupRescheduleModal(false);
      // Grup lama udah nggak aktif lagi (semua pax-nya pindah ke grup baru) —
      // balik ke tampilan ringkasan, bukan nyoba nampilin grup lama yang kosong.
      setActiveGroupCode(null);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: groupRescheduleTarget.code,
        details: `Reschedule booking grup ${groupRescheduleTarget.code} ke paket ${newPkg.name} (grup baru ${newGroupBookingCode}, ${sortedActive.length} peserta).`
      });
    } catch (err) {
      alert("Gagal memproses reschedule grup: " + err.message);
    }
  };

  // ---- 4. Batalkan / Refund (Grup) ----
  const handleOpenGroupCancelModal = (group) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh membatalkan booking & proses refund.");
      return;
    }
    const activeItems = group.items.filter(b => (b.status || 'active') === 'active');
    setGroupCancelTarget(group);
    setGroupCancelForm({
      refundAmount: activeItems.reduce((acc, b) => acc + Number(b.totalPaid || 0), 0),
      refundMethod: 'Transfer Bank',
      refundAccountId: '',
      reason: ''
    });
    setShowGroupCancelModal(true);
  };

  const handleGroupCancelSubmit = async (e) => {
    e.preventDefault();
    if (!groupCancelTarget) return;
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh memproses pembatalan/refund.");
      return;
    }
    if (await blockIfPackageRecognized(groupCancelTarget?.primary?.packageId, 'Pembatalan/refund grup')) return;

    const isNoRefund = groupCancelForm.refundMethod === 'No Refund';
    const totalRefund = isNoRefund ? 0 : Number(groupCancelForm.refundAmount || 0);
    if (groupCancelForm.refundMethod !== 'Deposit / Saldo Akun' && totalRefund > 0 && !groupCancelForm.refundAccountId) {
      alert("Pilih akun Kas/Bank sumber dana refund ini dulu.");
      return;
    }
    // Sama kayak pembatalan per-pax — nominal refund total nggak boleh
    // lebih besar dari total setoran yang beneran udah masuk dari seluruh
    // peserta AKTIF grup ini (yang cancelled/rescheduled sebelumnya nggak
    // ikut dihitung, uangnya udah diurus di proses itu masing-masing).
    const totalPaidActiveForRefund = groupCancelTarget.items
      .filter(b => (b.status || 'active') === 'active')
      .reduce((acc, b) => acc + (Number(b.totalPaid) || 0), 0);
    if (totalRefund > totalPaidActiveForRefund) {
      alert(`Nominal refund (Rp ${totalRefund.toLocaleString('id-ID')}) tidak boleh lebih besar dari total setoran yang sudah diterima dari seluruh peserta aktif grup ini (Rp ${totalPaidActiveForRefund.toLocaleString('id-ID')}).`);
      return;
    }

    try {
      const activeItems = groupCancelTarget.items.filter(b => (b.status || 'active') === 'active');
      if (activeItems.length === 0) {
        alert("Tidak ada booking aktif di grup ini yang bisa dibatalkan.");
        return;
      }
      const sortedActive = [...activeItems].sort((a, b) => {
        if (a.groupPaxIndex != null && b.groupPaxIndex != null) return a.groupPaxIndex - b.groupPaxIndex;
        return 0;
      });

      // Nominal refund total dibagi rata ke semua pax aktif (sisa pembagian
      // masuk ke pax pertama) — pola sama persis dgn Setoran Grup/DP awal grup.
      const baseShare = Math.floor(totalRefund / sortedActive.length);
      const remainder = totalRefund - (baseShare * sortedActive.length);
      const nowIso = new Date().toISOString();
      const refundAccount = financialAccounts.find(a => a.id === groupCancelForm.refundAccountId);

      await Promise.all(sortedActive.map((item, i) => {
        const share = baseShare + (i === 0 ? remainder : 0);
        return updateDoc(doc(db, 'bookings', item.id), {
          status: 'cancelled',
          cancelReason: groupCancelForm.reason || '-',
          refundAmount: share,
          refundMethod: groupCancelForm.refundMethod,
          forfeitedAmount: Math.max(0, Number(item.totalPaid || 0) - share),
          ...(groupCancelForm.refundMethod !== 'Deposit / Saldo Akun' && !isNoRefund ? { refundAccountId: groupCancelForm.refundAccountId, refundAccountName: refundAccount?.name || '' } : {}),
          cancelledAt: nowIso
        });
      }));

      // Kalau refund-nya dipindah jadi Saldo Deposit, saldo Pemesan grup ini
      // ditambah nilai TOTAL refund sekaligus (bukan per-pax) — satu grup
      // cuma punya 1 Pemesan yang sama.
      if (groupCancelForm.refundMethod === 'Deposit / Saldo Akun' && totalRefund > 0 && groupCancelTarget.primary?.ordererId) {
        await adjustDepositBalance(
          groupCancelTarget.primary.ordererId,
          groupCancelTarget.primary.ordererName,
          totalRefund,
          'refund_conversion',
          `Konversi refund pembatalan grup ${groupCancelTarget.code}`,
          groupCancelTarget.code
        );
      } else if (totalRefund > 0 && groupCancelForm.refundAccountId) {
        // Refund Transfer Bank/Cash utk SELURUH grup dicatat SATU baris
        // mutasi keluar (bukan per-pax) — pola sama persis dgn setoran grup.
        await adjustAccountBalance(groupCancelForm.refundAccountId, -totalRefund, {
          description: `Refund pembatalan grup ${groupCancelTarget.code} (${groupCancelForm.refundMethod})`,
          reference: groupCancelTarget.code,
          source: 'booking_cancel_refund_group',
          date: nowIso,
          sourceDocId: `refund_${groupCancelTarget.code}`
        });
      }

      // Jurnal batal/refund per-pax (bukan digabung 1 baris) — tiap pax bisa
      // beda status pengakuan pendapatan paketnya & beda sisa piutang, jadi
      // dipakai helper yang sama persis dengan pembatalan per-peserta,
      // dipanggil satu-satu pakai share refund masing-masing.
      await Promise.all(sortedActive.map((item, i) => {
        const share = baseShare + (i === 0 ? remainder : 0);
        const cancelPkg = packagesList.find(p => p.id === item.packageId);
        const writeOff = Math.max(0, Number(item.totalAmount || 0) - Number(item.totalPaid || 0));
        return postBookingCancelRefund({
          bookingId: item.id, bookingCode: item.bookingCode,
          writeOffAmount: writeOff, refundAmount: share,
          isRecognized: !!(cancelPkg && cancelPkg.revenueRecognized),
          refundToDeposit: groupCancelForm.refundMethod === 'Deposit / Saldo Akun',
          accountId: groupCancelForm.refundAccountId, accountName: refundAccount?.name || '',
          date: nowIso, createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
        }).catch(err => {
          console.error('Gagal posting jurnal batal/refund booking grup:', err);
          alert(`Pembatalan booking grup tersimpan, TAPI jurnal batal/refund-nya GAGAL diposting (${err.message}). Laporan Keuangan untuk pembatalan ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
        });
      }));

      // Kuota seat yang dibatalkan dikembalikan ke paket — 1 updateDoc pakai
      // increment(sortedActive.length), bukan loop +1 per pax.
      const oldPackageId = groupCancelTarget.primary?.packageId;
      if (oldPackageId) {
        await updateDoc(doc(db, 'packages', oldPackageId), { quotaRemaining: increment(sortedActive.length) });
      }

      // Balikin stok perlengkapan yang udah kepotong buat SELURUH pax aktif
      // yang dibatalkan di grup ini.
      await restoreEquipmentStockForBookings(sortedActive.map(item => item.id));

      await warnIfPartnerLinked(groupCancelTarget.code, 'dibatalkan');

      setShowGroupCancelModal(false);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking',
        targetLabel: groupCancelTarget.code,
        details: `Membatalkan booking grup ${groupCancelTarget.code} (${sortedActive.length} peserta, refund total Rp ${totalRefund.toLocaleString('id-ID')}).`
      });
    } catch (err) {
      alert("Gagal memproses pembatalan grup: " + err.message);
    }
  };

  // ---- 5. Hapus Booking (Grup) ----
  const handleGroupDeleteBooking = async (group) => {
    if (!canManagePayments) {
      alert("Cuma Finance & Super Admin yang boleh menghapus booking.");
      return;
    }
    try {
      // Pengecekan riwayat pembayaran pakai SELURUH booking di grup (bukan cuma
      // yang aktif) — booking yang udah cancelled/rescheduled pun bisa aja masih
      // nyisain riwayat transaksi yang perlu dibersihin dulu.
      const allItems = group.items;
      const ids = allItems.map(b => b.id);
      if (ids.length === 0) return;

      // Query pakai where(..., 'in', ids) drpd loop query per booking satu-satu
      // — Firestore 'in' cuma dukung s.d. 30 value sekaligus, jadi dipecah dulu
      // (chunkArray) buat jaga-jaga grup rombongan yang pax-nya >30.
      const paySnaps = await Promise.all(chunkArray(ids).map(chunk =>
        getDocs(query(collection(db, 'payments_income'), where('bookingId', 'in', chunk)))
      ));
      const payDocs = paySnaps.flatMap(s => s.docs);

      if (payDocs.length > 0) {
        const bookingIdsWithPayments = new Set(payDocs.map(d => d.data().bookingId));
        alert(`Grup ${group.code} tidak dapat dihapus karena ${bookingIdsWithPayments.size} dari ${allItems.length} booking di grup ini masih memiliki riwayat transaksi pembayaran di Arus Kas.\n\nSilakan hapus semua riwayat pembayaran jamaah-jamaah tsb terlebih dahulu di menu Arus Kas/Riwayat Setoran.`);
        return;
      }

      // Cek juga apakah pemesanan ini udah dihubungkan ke Mitra/Agen (modul
      // Mitra & Agen). Kalau iya DAN mitranya udah punya riwayat pembayaran
      // komisi, hapus booking-nya diBLOK dulu — soalnya pembayaran komisi
      // dicatat per-mitra (bukan per-link), jadi nggak bisa dipastikan porsi
      // mana yang udah kebayar buat link spesifik ini. Staff harus hapus dulu
      // riwayat pembayaran komisi mitra itu di modul Mitra & Agen, baru
      // booking-nya bisa dihapus (link komisinya otomatis ikut kehapus).
      const partnerLinkQ = query(collection(db, 'partner_bookings'), where('groupBookingCode', '==', group.code));
      const partnerLinkSnap = await getDocs(partnerLinkQ);

      if (!partnerLinkSnap.empty) {
        const partnerId = partnerLinkSnap.docs[0].data().partnerId;
        const partnerName = partnerLinkSnap.docs[0].data().partnerName || '-';
        const payQ = query(collection(db, 'partner_commission_payments'), where('partnerId', '==', partnerId));
        const paySnapPartner = await getDocs(payQ);
        if (!paySnapPartner.empty) {
          alert(`Grup ${group.code} tidak dapat dihapus karena sudah terhubung ke Mitra/Agen "${partnerName}" yang sudah punya riwayat pembayaran komisi.\n\nHapus dulu riwayat pembayaran komisi "${partnerName}" di menu Mitra & Agen > Pembayaran Komisi, baru booking ini bisa dihapus (link komisinya akan otomatis ikut terhapus).`);
          return;
        }
      }

      const partnerWarning = !partnerLinkSnap.empty
        ? `\n\nPemesanan ini juga masih terhubung ke Mitra/Agen "${partnerLinkSnap.docs[0].data().partnerName || '-'}" — link komisinya akan ikut terhapus.`
        : '';
      if (!confirm(`Apakah Anda yakin ingin menghapus SELURUH ${allItems.length} booking dalam grup ${group.code}?${partnerWarning}`)) return;

      await Promise.all(allItems.map(item => deleteDoc(doc(db, 'bookings', item.id))));
      // Sama kayak hapus booking satuan — semua jurnal yang nempel ke
      // TIAP booking di grup ini WAJIB ikut dihapus, kalau nggak Piutang
      // Jamaah di Neraca kelebihan catat selamanya buat grup yang udah
      // nggak ada ini.
      await Promise.all(allItems.map(item => deleteAllJournalEntriesForBooking(item.id).catch(err => {
        console.error('Gagal menghapus jurnal booking grup yang dihapus:', err);
        alert(`Booking ${item.bookingCode} berhasil dihapus, TAPI jurnal yang nempel ke booking ini GAGAL ikut dihapus (${err.message}). Piutang Jamaah di Neraca bisa kelebihan catat sampai dikoreksi manual — segera lapor ke tim IT/Finance.`);
      })));

      if (!partnerLinkSnap.empty) {
        await Promise.all(partnerLinkSnap.docs.map(d => deleteDoc(d.ref)));
      }

      // Sama kayak hapus booking single — beresin equipment_distribution buat
      // SELURUH booking di grup ini, balikin dulu stok barang yang statusnya
      // udah "given" sebelum record distribusinya ikut kehapus.
      try {
        const equipSnaps = await Promise.all(chunkArray(ids).map(chunk =>
          getDocs(query(collection(db, 'equipment_distribution'), where('bookingId', 'in', chunk)))
        ));
        const equipDocs = equipSnaps.flatMap(s => s.docs);
        await Promise.all(equipDocs.map(async (d) => {
          const data = d.data();
          if (data.given === true) {
            await updateDoc(doc(db, 'equipment_items', data.itemId), { stock: increment(Number(data.qty) || 1) });
          }
          await deleteDoc(d.ref);
        }));
      } catch (equipErr) {
        console.error('Gagal mengembalikan stok perlengkapan:', equipErr);
      }

      // Kuota cuma dilepas buat booking yang statusnya masih 'active' — yang
      // udah cancelled/rescheduled sebelumnya udah dilepas kuotanya duluan,
      // jangan sampai di-double release di sini.
      const activeCount = allItems.filter(b => (b.status || 'active') === 'active').length;
      const packageId = group.primary?.packageId;
      if (packageId && activeCount > 0) {
        try {
          await updateDoc(doc(db, 'packages', packageId), { quotaRemaining: increment(activeCount) });
        } catch (quotaErr) {
          console.error('Gagal mengembalikan kuota paket:', quotaErr);
        }
      }

      setActiveGroupCode(null);
      fetchData();
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Booking',
        targetLabel: group.code,
        details: `Menghapus SELURUH booking grup ${group.code} (${allItems.length} peserta).`
      });
    } catch (err) {
      alert("Gagal menghapus booking grup: " + err.message);
    }
  };

  // ============ ROOMING LIST ============

  const handleSaveRoomLabel = async (bookingId, roomLabel) => {
    try {
      await updateDoc(doc(db, 'bookings', bookingId), { roomLabel });
      setBookings(prev => prev.map(b => b.id === bookingId ? { ...b, roomLabel } : b));
    } catch (err) {
      alert("Gagal menyimpan nomor kamar: " + err.message);
    }
  };

  // ===== TOUR LEADER (disimpan di dokumen paket: packages.tourLeaders = [{ jamaahId, name, roomLabel }]) =====
  const saveTourLeaders = async (pkgId, list) => {
    await updateDoc(doc(db, 'packages', pkgId), { tourLeaders: list });
    setPackagesList(prev => prev.map(p => p.id === pkgId ? { ...p, tourLeaders: list } : p));
  };

  const handleAddTourLeader = async () => {
    const pkg = packagesList.find(p => p.id === roomingPackageId);
    const j = jamaahList.find(x => x.id === tlPickId);
    if (!pkg || !j) { alert('Pilih orangnya dulu.'); return; }
    const current = pkg.tourLeaders || [];
    if (current.some(t => t.jamaahId === j.id)) { alert('Orang ini sudah jadi Tour Leader di paket ini.'); return; }
    setSavingTl(true);
    try {
      await saveTourLeaders(pkg.id, [...current, { jamaahId: j.id, name: j.fullName || '', roomLabel: '' }]);
      setTlPickId('');
      setShowTlPicker(false);
    } catch (err) {
      alert('Gagal menambah Tour Leader: ' + err.message);
    } finally {
      setSavingTl(false);
    }
  };

  const handleRemoveTourLeader = async (jamaahId) => {
    const pkg = packagesList.find(p => p.id === roomingPackageId);
    if (!pkg) return;
    if (!confirm('Hapus Tour Leader ini dari manifest?')) return;
    try {
      await saveTourLeaders(pkg.id, (pkg.tourLeaders || []).filter(t => t.jamaahId !== jamaahId));
    } catch (err) {
      alert('Gagal menghapus Tour Leader: ' + err.message);
    }
  };

  const handleSaveTlRoomLabel = async (jamaahId, roomLabel) => {
    const pkg = packagesList.find(p => p.id === roomingPackageId);
    if (!pkg) return;
    try {
      await saveTourLeaders(pkg.id, (pkg.tourLeaders || []).map(t => t.jamaahId === jamaahId ? { ...t, roomLabel } : t));
    } catch (err) {
      alert('Gagal menyimpan nomor kamar TL: ' + err.message);
    }
  };

  // Catatan per orang di Manifest. Jamaah biasa: disimpan di dokumen booking (field manifestNote).
  // Tour Leader: disimpan di packages.tourLeaders[].note.
  // Note 2 (29 Des 2026): kolom catatan kedua — booking.manifestNote2 / tourLeaders[].note2.
  const handleSaveManifestNote = async (row, note, which = 1) => {
    const tlKey = which === 2 ? 'note2' : 'note';
    const bookingKey = which === 2 ? 'manifestNote2' : 'manifestNote';
    try {
      if (row.isTL) {
        const pkg = packagesList.find(p => p.id === roomingPackageId);
        if (!pkg) return;
        await saveTourLeaders(pkg.id, (pkg.tourLeaders || []).map(t => t.jamaahId === row.jamaahId ? { ...t, [tlKey]: note } : t));
      } else {
        await updateDoc(doc(db, 'bookings', row.id), { [bookingKey]: note });
        setBookings(prev => prev.map(b => b.id === row.id ? { ...b, [bookingKey]: note } : b));
      }
    } catch (err) {
      alert('Gagal menyimpan catatan: ' + err.message);
    }
  };

  // Centang "sudah dicek" per orang di Manifest (31 Des 2026). Jamaah biasa:
  // booking.manifestChecked (+ siapa & kapan); Tour Leader: tourLeaders[].checked.
  const handleToggleManifestCheck = async (row, checked) => {
    const meta = {
      manifestCheckedBy: checked ? (currentUser?.fullName || currentUser?.email || '') : '',
      manifestCheckedAt: checked ? new Date().toISOString() : '',
    };
    try {
      if (row.isTL) {
        const pkg = packagesList.find(p => p.id === roomingPackageId);
        if (!pkg) return;
        await saveTourLeaders(pkg.id, (pkg.tourLeaders || []).map(t => t.jamaahId === row.jamaahId
          ? { ...t, checked, checkedBy: meta.manifestCheckedBy, checkedAt: meta.manifestCheckedAt } : t));
      } else {
        setBookings(prev => prev.map(b => b.id === row.id ? { ...b, manifestChecked: checked, ...meta } : b));
        await updateDoc(doc(db, 'bookings', row.id), { manifestChecked: checked, ...meta });
      }
    } catch (err) {
      setBookings(prev => prev.map(b => b.id === row.id ? { ...b, manifestChecked: !checked } : b));
      alert('Gagal menyimpan centang: ' + err.message);
    }
  };

  // ===== MANIFEST =====
  const calcAge = (birthDate) => {
    if (!birthDate) return '';
    const d = new Date(birthDate);
    if (isNaN(d)) return '';
    return new Date().getFullYear() - d.getFullYear(); // sama kayak contoh manifest: YEAR(TODAY())-YEAR(lahir)
  };

  const handleSaveJamaahField = async (jamaahId, field, value) => {
    if (!jamaahId) { alert('Data jamaah tidak ditemukan untuk baris ini.'); return; }
    try {
      await updateDoc(doc(db, 'jamaah', jamaahId), { [field]: value });
      setJamaahList(prev => prev.map(j => j.id === jamaahId ? { ...j, [field]: value } : j));
    } catch (err) {
      alert('Gagal menyimpan data jamaah: ' + err.message);
    }
  };

  const handleExportManifest = async (roomingBookings, pkg) => {
    try {
      // xlsx-js-style = fork SheetJS yang bisa nulis warna sel (fill). API-nya sama dengan 'xlsx'.
      const mod = await import('xlsx-js-style');
      const XLSX = mod.default || mod;
      const toDate = (v) => { if (!v) return ''; const d = new Date(v); return isNaN(d) ? '' : d; };
      const title = `${pkg?.name || ''} ${formatDateDDMMYYYY(pkg?.departureDate)}`.toUpperCase().trim();
      // Kolom: 0 No, 1 Name, 2 Kode Booking, 3 Paspor, 4 F/M, 5 Place of Birth, 6 DOB, 7 AGE,
      // 8 Date of Issue, 9 Date of Expiry, 10 Issuing Office, 11 Room, 12 NUMBER, 13 Note, 14 TC
      // (kolom TC ditambah 10 Des 2026 — isinya sama dengan kolom TC di tab Manifest, lihat manifestTcName)
      const header = ['No', 'Name', 'Kode Booking', 'Paspor No.', 'F/M', 'Place of Birth', 'Date of Birth', 'AGE', 'Date of Issue', 'Date of Expiry', 'Issuing Office', 'Room', 'NUMBER', 'Note', 'Note 2', 'TC'];
      // Paket Umroh/Haji (Tahap 2, Des 2026): kolom tambahan di BELAKANG
      // (indeks 0-13 di atas tetap, dipakai rekap F/M & Room di bawah).
      const umrohPkg = isUmrohHajiType(pkg);
      const hajiPkg = isHajiType(pkg);
      if (umrohPkg) {
        header.push('Mahram', 'Hubungan Mahram', 'Vaksin Meningitis', 'Meningitis s/d', 'Ukuran Seragam');
        if (hajiPkg) header.push('No. Porsi', 'BPIH');
      }
      const COLS = header.length;
      const rows = roomingBookings.map((b, i) => {
        // 15 Des 2026: cari berdasarkan ID jamaah DULU (sama seperti tabel Manifest di layar).
        // Dulu pakai `id === ... || fullName === ...` dalam satu find, jadi kalau ada jamaah
        // lain bernama sama (data dobel) yang letaknya lebih atas, data orang itu yang kepakai
        // dan kolom paspor dkk di Excel jadi kosong walau di layar terisi.
        const j = jamaahList.find(x => x.id === b.jamaahId) || jamaahList.find(x => x.fullName === b.jamaahName) || {};
        return [
          i + 1,
          String(b.jamaahName || j.fullName || '').trim().toUpperCase() + (b.isTL ? ' (TOUR LEADER)' : ''),
          b.isTL ? '' : (b.groupBookingCode || b.bookingCode || ''),
          j.passportNumber || (b.passportNumber && b.passportNumber !== '-' ? b.passportNumber : ''),
          j.gender === 'P' ? 'F' : j.gender === 'L' ? 'M' : '',
          String(j.birthPlace || '').toUpperCase(),
          toDate(j.birthDate),
          calcAge(j.birthDate),
          toDate(j.passportIssueDate),
          toDate(j.passportExpiry),
          String(j.passportIssuingOffice || '').toUpperCase(),
          ROOM_CAPACITY[b.roomType] ? String(b.roomType).toUpperCase() : '',
          b.roomLabel || '',
          (b.isTL ? b.note : b.manifestNote) || '',
          (b.isTL ? b.note2 : b.manifestNote2) || '',
          manifestTcName(b) || '',
          ...(umrohPkg ? (() => {
            const u = b.umrohInfo || {};
            const cols = [u.mahramName || '', u.mahramRelation || '', toDate(u.meningitisDate), toDate(u.meningitisValidUntil), u.uniformSize || ''];
            if (hajiPkg) cols.push(u.hajiPorsiNumber || '', Number(u.hajiBpih) > 0 ? `${u.hajiBpihCurrency || ''} ${Number(u.hajiBpih).toLocaleString('id-ID')}`.trim() : '');
            return cols;
          })() : [])
        ];
      });
      const countBy = (arr) => arr.reduce((m, k) => { if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
      const gCount = countBy(rows.map(r => r[4]));
      const rCount = countBy(rows.map(r => r[11]));
      const aoa = [[title], header, ...rows, [], ['', '', '', 'F', gCount.F || 0, '', 'ROOM', ''], ['', '', '', 'M', gCount.M || 0]];
      Object.entries(rCount).forEach(([k, v], idx) => {
        const rowIdx = rows.length + 3 + idx;
        while (aoa.length <= rowIdx) aoa.push([]);
        aoa[rowIdx][6] = k; aoa[rowIdx][7] = v;
      });
      aoa.push([]);
      aoa.push(['', '', '', 'Grand Total', rows.length, '', 'Grand Total', Object.values(rCount).reduce((a, b) => a + b, 0)]);
      const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
      ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }];
      ws['!cols'] = [6, 30, 18, 14, 6, 18, 14, 7, 14, 14, 16, 12, 10, 28, 28, 22, 24, 16, 14, 14, 10, 18, 16].slice(0, COLS).map(w => ({ wch: w }));
      Object.keys(ws).forEach(addr => {
        if (addr[0] === '!') return;
        if (ws[addr].t === 'd') ws[addr].z = 'dd-mmm-yyyy';
      });

      // Merge kolom Kode Booking + warna selang-seling (kuning / biru muda) per kode booking.
      // Data mulai di baris index 2 (0 = judul, 1 = header). Baris sudah diurutkan per kode, jadi satu kode selalu nempel.
      const FILLS = ['FFF59D', 'BDE3F7'];
      const thin = { style: 'thin', color: { rgb: 'BFBFBF' } };
      const border = { top: thin, bottom: thin, left: thin, right: thin };
      let colorIdx = -1;
      let start = 0;
      for (let i = 1; i <= rows.length; i++) {
        const code = rows[start][2];
        if (i === rows.length || rows[i][2] !== code || !code) {
          // kelompok [start, i-1]
          if (code) {
            colorIdx = (colorIdx + 1) % FILLS.length;
            if (i - start > 1) ws['!merges'].push({ s: { r: 2 + start, c: 2 }, e: { r: 2 + i - 1, c: 2 } });
            for (let r = start; r < i; r++) {
              for (let c = 0; c < COLS; c++) {
                const addr = XLSX.utils.encode_cell({ r: 2 + r, c });
                if (!ws[addr]) ws[addr] = { t: 's', v: '' };
                ws[addr].s = {
                  ...(ws[addr].s || {}),
                  fill: { patternType: 'solid', fgColor: { rgb: FILLS[colorIdx] } },
                  border,
                  ...(c === 2 ? { alignment: { vertical: 'center', horizontal: 'center' } } : {})
                };
              }
            }
          }
          // baris tanpa kode (mis. Tour Leader) tidak diwarnai
          start = i;
        }
      }
      // Header tebal
      for (let c = 0; c < COLS; c++) {
        const addr = XLSX.utils.encode_cell({ r: 1, c });
        if (ws[addr]) ws[addr].s = { font: { bold: true }, border };
      }

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'MANIFEST');
      const safe = (pkg?.name || 'manifest').replace(/[^A-Za-z0-9]+/g, '_');
      XLSX.writeFile(wb, `Manifest_${safe}_${pkg?.code || ''}.xlsx`);
    } catch (err) {
      alert('Gagal export manifest: ' + err.message);
    }
  };

  // Ubah tipe kamar dari Rooming List. Cuma ngubah field roomType, harga booking TIDAK dihitung ulang.
  const handleSaveRoomType = async (bookingId, roomType) => {
    try {
      // Umroh / Haji (28 Des 2026): harga beda per tipe kamar. Rooming List cuma
      // mengganti tipe kamar, tagihan TIDAK dihitung ulang — ingatkan kalau
      // harga tipe kamar baru berbeda.
      const bk = bookings.find(b => b.id === bookingId);
      const pk = bk ? packagesList.find(p => p.id === bk.packageId) : null;
      if (pk && /^(umroh|haji)/i.test(String(pk.type || '')) && basePriceForRoom(pk, roomType) !== basePriceForRoom(pk, bk.roomType)) {
        if (!confirm(`Harga ${roomType} (Rp ${basePriceForRoom(pk, roomType).toLocaleString('id-ID')}) berbeda dengan ${bk.roomType} (Rp ${basePriceForRoom(pk, bk.roomType).toLocaleString('id-ID')}).\n\nDi Rooming List tagihan jamaah TIDAK ikut berubah. Kalau harganya perlu disesuaikan, ubah tipe kamar lewat Edit booking / Edit Grup.\n\nTetap ganti tipe kamar saja?`)) return;
      }
      await updateDoc(doc(db, 'bookings', bookingId), { roomType });
      setBookings(prev => prev.map(b => b.id === bookingId ? { ...b, roomType } : b));
    } catch (err) {
      alert("Gagal menyimpan tipe kamar: " + err.message);
    }
  };

  const handleAutoAssignRooms = async (roomingBookings) => {
    try {
      const byRoomType = {};
      roomingBookings.forEach(b => {
        const rt = b.roomType;
        if (!rt || !ROOM_CAPACITY[rt]) return; // tipe kamar belum diatur, lewati
        if (!byRoomType[rt]) byRoomType[rt] = [];
        byRoomType[rt].push(b);
      });

      const updates = [];
      Object.entries(byRoomType).forEach(([roomType, list]) => {
        const capacity = ROOM_CAPACITY[roomType] || 4;
        list.forEach((b, idx) => {
          const roomNumber = Math.floor(idx / capacity) + 1;
          const others = Object.keys(ROOM_CAPACITY).filter(n => n !== roomType && n.charAt(0).toUpperCase() === roomType.charAt(0).toUpperCase());
          const prefix = others.length > 0 ? roomType.slice(0, 2) : roomType.charAt(0);
          const roomLabel = `${prefix}${roomNumber}`;
          updates.push(updateDoc(doc(db, 'bookings', b.id), { roomLabel }));
        });
      });

      if (updates.length === 0) { alert("Belum ada jamaah dengan tipe kamar. Atur dulu tipe kamarnya."); return; }
      await Promise.all(updates);
      fetchData();
    } catch (err) {
      alert("Gagal auto-assign kamar: " + err.message);
    }
  };

  const handlePrintRoomingList = (roomingBookings, pkg) => {
    const grouped = {};
    roomingBookings.forEach(b => {
      const label = b.roomLabel || 'Belum Ditentukan';
      if (!grouped[label]) grouped[label] = [];
      grouped[label].push(b);
    });

    const roomRowsHtml = Object.entries(grouped).map(([label, members]) => `
      <tr>
        <td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #f1f5f9;">${label}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">${members[0]?.roomType || '-'}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;">
          ${members.map((m, i) => `${i + 1}. ${m.jamaahName} (${m.passportNumber || '-'}) <span style="color:#64748b;font-size:10px;">[${m.groupBookingCode || m.bookingCode || '-'}]</span>`).join('<br/>')}
        </td>
        <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:center;">${members.length}</td>
      </tr>
    `).join('');

    const docContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Rooming List - ${pkg?.name || ''}</title>
          <style>
            body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color:#1e293b; padding:30px; }
            h1 { font-size:18px; color:#065f46; margin-bottom:2px; }
            p.sub { font-size:11px; color:#64748b; margin-top:0; }
            table { width:100%; border-collapse:collapse; margin-top:16px; }
            th { background:#f1f5f9; text-align:left; padding:8px 12px; font-size:11px; text-transform:uppercase; color:#475569; }
          </style>
        </head>
        <body>
          <h1>Rooming List</h1>
          <p class="sub">${pkg?.name || '-'} (${pkg?.code || '-'}) &bull; Keberangkatan: ${formatDateDDMMYYYY(pkg?.departureDate)}</p>
          <table>
            <thead><tr><th>Kamar</th><th>Tipe</th><th>Anggota Kamar</th><th style="text-align:center;">Jml</th></tr></thead>
            <tbody>${roomRowsHtml || '<tr><td colspan="4" style="padding:12px;text-align:center;color:#94a3b8;">Belum ada data.</td></tr>'}</tbody>
          </table>
        </body>
      </html>
    `;

    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc2 = iframe.contentWindow.document;
    doc2.open();
    doc2.write(docContent);
    doc2.close();

    iframe.contentWindow.focus();
    setTimeout(() => {
      iframe.contentWindow.print();
      document.body.removeChild(iframe);
    }, 500);
  };

  // Bangun HTML "kotak invoice" utk SATU booking/pax (dipanggil baik dari cetak
  // 1 invoice doang, maupun dari cetak invoice sekaligus 1 grup — hasilnya
  // digabung jadi beberapa halaman dlm 1 dokumen print).
  // Variabel Dinamis Profil Perusahaan & Bank — dipakai bareng-bareng oleh
  // invoice per-pax maupun invoice gabungan 1 grup, biar konsisten.
  // PT di kop invoice mengikuti PT pemilik booking (30 Des 2026): booking
  // sebelum 1 Jan 2027 = WHINTER, sesudahnya = WHINDO (lib/companyEntity.js).
  const getCompanyInvoiceVars = (booking) => {
    const profile = companyProfileForBooking(booking, companySettings || { company: companyInfo });
    const bankAccountsList = profile.bankAccounts;
    // Ringkas, 1 baris per rekening (Nama Bank — No. Rekening & A.N).
    const bankAccountsHtml = bankAccountsList.map(acc => `
              <div class="bank-row"><strong>${acc.bankName}</strong><br>No. Rek: <strong>${acc.bankAccount}</strong></div>`
    ).join('');
    const legal = legalLineOf(profile);
    return {
      compName: profile.name,
      compAddress: profile.address,
      compPhone: profile.phone,
      compEmail: profile.email,
      compTagline: profile.tagline,
      compLegalHtml: legal ? `<br>${legal}` : '',
      bankAccountsList,
      bankAccountsHtml
    };
  };

  // Baris "Jatuh Tempo" di invoice — cuma dimunculkan selama booking belum
  // lunas. Tanggal yang udah lewat ditandai merah biar kelihatan.
  const buildDueDatesHtml = (booking) => {
    if (booking.paymentStatus === 'Full Payment') return '';
    const dueDP2 = getDueDateDP2(booking);
    const duePelunasan = getDueDatePelunasan(booking);
    const rows = [];
    if (dueDP2) {
      rows.push(`<p>Jatuh Tempo DP 2: <strong style="${isOverdue(dueDP2) ? 'color:#e11d48;' : ''}">${formatDateDDMMYYYY(dueDP2)}${isOverdue(dueDP2) ? ' (lewat)' : ''}</strong></p>`);
    }
    if (duePelunasan) {
      rows.push(`<p>Jatuh Tempo Pelunasan: <strong style="${isOverdue(duePelunasan) ? 'color:#e11d48;' : ''}">${formatDateDDMMYYYY(duePelunasan)}${isOverdue(duePelunasan) ? ' (lewat)' : ''}</strong></p>`);
    }
    return rows.join('');
  };

  const buildInvoiceBoxHtml = (booking, payments) => {
    const isLunas = booking.paymentStatus === 'Full Payment';
    const totalAmount = Number(booking.totalAmount) || 0;
    // Biaya Tambahan & Potongan Harga (daftar bebas) disimpan flat di tiap
    // dokumen booking — harga paket murni dihitung mundur dari totalAmount
    // biar rinciannya tetap akurat walau nggak ada field harga dasar terpisah.
    const chargesList = booking.extraCharges || [];
    const discountsList = booking.extraDiscounts || [];
    const chargesTotal = chargesList.reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
    const discountsTotal = discountsList.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
    // PPN Besaran Tertentu Biro Perjalanan Wisata (PMK 71/2022): skema
    // EXCLUDE — DPP (harga paket + biaya tambahan, SEBELUM pajak) dihitung
    // dulu, PPN 1,1% dihitung DARI DPP itu, baru DITAMBAHKAN ke atasnya jadi
    // totalAmount (= nilai akhir yang ditagihkan). ppnDpp di sini = DPP utuh
    // (harga paket + charges - discounts, SEBELUM pajak), didapat balik dari
    // totalAmount karena dokumen booking cuma nyimpen nilai akhirnya.
    const invoicePpnExempt = isBookingPpnExempt(booking, packagesList.find(p => p.id === booking.packageId));
    const { dpp: ppnDpp, ppn: ppnAmount } = calculatePPN(totalAmount, invoicePpnExempt);
    // Harga paket MURNI (belum kena tambahan/potongan/PPN): DPP utuh dikurangi
    // charges & ditambah balik discounts. PENTING dihitung dari ppnDpp
    // (DPP, bebas pajak), BUKAN dari totalAmount (yang udah kena PPN) — kalau
    // dari totalAmount, PPN-nya keikut nempel di baris "Harga Paket" dan
    // invoice keliatan seperti skema include lagi, padahal sistem pakai
    // skema exclude (PPN dihitung & ditambahkan terpisah di baris sendiri).
    const basePackagePrice = ppnDpp - chargesTotal + discountsTotal;
    const chargeRowsHtml = chargesList.map(c => `
          <tr>
            <td>${c.name || 'Biaya Tambahan'}${c.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${c.notes})</span>` : ''}:</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${Number(c.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const discountRowsHtml = discountsList.map(d => `
          <tr>
            <td>${d.name || 'Diskon'}${d.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${d.notes})</span>` : ''}:</td>
            <td style="text-align: right; color: #d97706; white-space: nowrap;">- Rp ${Number(d.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const { compName, compAddress, compPhone, compEmail, compTagline, compLegalHtml, bankAccountsHtml } = getCompanyInvoiceVars(booking);

    const totalPaid = payments.length > 0
      ? payments.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0)
      : (Number(booking.totalPaid) || 0);

    const sisaTagihan = totalAmount - totalPaid;

    const paymentRowsHtml = payments.length > 0
      ? payments.map((pay, idx) => `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #475569;">
            <td style="padding: 6px 12px; border-bottom: 1px solid #f1f5f9;">
              • Setoran #${idx + 1} (${formatDateDDMMYYYY(pay.createdAt)}) - <span style="font-style: italic;">${pay.paymentMethod || 'Transfer'}${pay.accountName ? ' - ' + pay.accountName : ''} (${pay.notes || 'Setoran'})</span>
            </td>
            <td style="text-align: right; padding: 6px 12px; font-weight: 600; color: #059669; border-bottom: 1px solid #f1f5f9; white-space: nowrap;">
              + Rp ${Number(pay.amount || 0).toLocaleString('id-ID')}
            </td>
          </tr>
        `).join('')
      : `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #94a3b8;">
            <td style="padding: 6px 12px;" colspan="2">• Belum ada catatan setoran masuk</td>
          </tr>
        `;

    return `
      <div class="invoice-box">
        <div class="kop-header">
          <div>
            <h1 class="company-logo-title">${compName}</h1>
            <p class="company-sub">${compTagline}</p>
            <p class="company-address">
              ${compAddress}<br>
              Telp/WA: ${compPhone} | Email: ${compEmail}${compLegalHtml}
            </p>
          </div>
          <div>
            <div class="invoice-type" style="color: ${isLunas ? '#059669' : '#d97706'};">${isLunas ? 'INVOICE' : 'PROFORMA INVOICE'}</div>
            <div class="badge" style="background-color: ${isLunas ? '#d1fae5' : '#fef3c7'}; color: ${isLunas ? '#065f46' : '#92400e'};">${isLunas ? 'LUNAS / PAID' : 'BELUM LUNAS / UNPAID'}</div>
          </div>
        </div>

        <div class="meta-grid">
          <div class="meta-card">
            <h4>Ditagihkan Kepada (Customer):</h4>
            <p>Nama Lengkap: <strong>${booking.jamaahName || '-'}</strong></p>
            <p>No. Telepon / WA: <strong>${booking.jamaahPhone || booking.phone || '-'}</strong></p>
            <p>NPWP: <strong>${booking.jamaahNpwp || booking.npwp || '-'}</strong></p>
            <p>Alamat: <strong>${booking.jamaahAddress || booking.address || '-'}</strong></p>
          </div>
          <div class="meta-card">
            <h4>Rincian Dokumen:</h4>
            <p>Kode Booking: <strong style="color: #059669; font-family: monospace;">${booking.groupBookingCode || booking.bookingCode}</strong></p>
            <p>Tanggal Terbit: <strong>${new Date().toLocaleDateString('id-ID')}</strong></p>
            <p>Status Setoran: <strong>${booking.paymentStatus || 'DP Paid'}</strong></p>
            ${buildDueDatesHtml(booking)}
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Program Paket Travel</th>
              <th>Tgl Keberangkatan</th>
              <th style="text-align: right;">Jumlah Tagihan</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>${booking.packageName || '-'}</strong></td>
              <td>${formatDateDDMMYYYY(booking.departureDate)}</td>
              <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
            </tr>
          </tbody>
        </table>

        <div class="summary-footer-grid">
          <div class="summary-footer-left">
            <div class="bank-info">
              <h5>Informasi Pembayaran / Transfer:</h5>
              <div class="bank-details">
                ${bankAccountsHtml}
              </div>
            </div>
          </div>

          <table class="summary-table">
          <tr class="summary-header-row">
            <td>Harga Paket:</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${basePackagePrice.toLocaleString('id-ID')}</td>
          </tr>
          ${chargeRowsHtml}
          ${discountRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1; font-size: 10px; color: #94a3b8;">
            <td>Subtotal (DPP):</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${ppnDpp.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="font-size: 10px; color: #94a3b8;">
            <td>${invoicePpnExempt ? 'PPN:' : 'PPN (1,1%):'}</td>
            <td style="text-align: right; white-space: nowrap;">${invoicePpnExempt ? 'Tidak dikenakan PPN' : `+ Rp ${ppnAmount.toLocaleString('id-ID')}`}</td>
          </tr>
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">${invoicePpnExempt ? 'Total Tagihan:' : 'Total Tagihan (sudah + PPN):'}</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="background-color: #f1f5f9; border-top: 1px solid #e2e8f0;">
            <td colspan="2" style="font-weight: bold; font-size: 11px; color: #047857; text-transform: uppercase;">
              Rincian Setoran Pembayaran Diterima:
            </td>
          </tr>
          ${paymentRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">Total Terbayar:</td>
            <td style="text-align: right; font-weight: bold; color: #059669; white-space: nowrap;">
              Rp ${totalPaid.toLocaleString('id-ID')}
            </td>
          </tr>
          <tr class="total-row">
            <td>Sisa Tagihan / Saldo:</td>
            <td style="text-align: right; color: ${sisaTagihan > 0 ? '#d97706' : '#059669'}; white-space: nowrap;">
              Rp ${sisaTagihan.toLocaleString('id-ID')}
            </td>
          </tr>
          </table>
        </div>

        <div class="final-footer-grid">
          <div class="footer-note">
            <p>Terima kasih atas kepercayaan Anda. Dokumen ini sah dan diterbitkan secara otomatis oleh sistem ERP WHISys — tanpa memerlukan tanda tangan basah maupun stempel perusahaan.</p>
          </div>

          <div class="signature-box">
            <p>Jakarta, ${new Date().toLocaleDateString('id-ID')}<br>Finance & Billing Dept.</p>
            <div class="signature-space">
              ${isLunas ? `
              <div class="paid-stamp">
                <div class="stamp-title">LUNAS</div>
                <div class="stamp-sub">PAID IN FULL</div>
              </div>` : ''}
            </div>
            <p><strong>( ${compName} )</strong></p>
            <p class="validity-note">Sah tanpa tanda tangan &amp; stempel basah</p>
          </div>
        </div>
      </div>
    `;
  };

  // Bungkus 1 atau lebih "kotak invoice" jadi 1 dokumen HTML lengkap siap print.
  const wrapInvoiceDocument = (title, bodyHtml) => `
      <!DOCTYPE html>
      <html>
        <head>
          <title>${title}</title>
          <style>
            body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #1e293b; margin: 0; padding: 40px; background-color: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            .invoice-box { position: relative; max-width: 800px; margin: auto; border: 1px solid #e2e8f0; padding: 35px; border-radius: 12px; overflow: hidden; }
            .paid-stamp { position: absolute; top: -6px; left: 50%; width: 110px; text-align: center; border: 3px solid #059669; border-radius: 8px; box-shadow: inset 0 0 0 3px rgba(5,150,105,0.35); padding: 6px 2px; transform: translateX(-50%) rotate(-13deg); opacity: 0.85; pointer-events: none; }
            .paid-stamp .stamp-title { font-size: 15px; font-weight: 900; color: #059669; letter-spacing: 1.5px; font-family: 'Courier New', Courier, monospace; line-height: 1.15; }
            .paid-stamp .stamp-sub { font-size: 6px; font-weight: 700; color: #059669; letter-spacing: 1px; margin-top: 2px; font-family: 'Courier New', Courier, monospace; }
            .validity-note { font-size: 9px; color: #94a3b8; font-style: italic; margin-top: 6px; }
            .kop-header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px double #059669; padding-bottom: 20px; margin-bottom: 25px; }
            .company-logo-title { font-size: 22px; font-weight: 800; color: #065f46; letter-spacing: -0.5px; margin: 0; }
            .company-sub { font-size: 11px; color: #047857; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin: 2px 0 8px 0; }
            .company-address { font-size: 11px; color: #475569; line-height: 1.5; margin: 0; }
            .invoice-type { font-size: 20px; font-weight: 800; text-transform: uppercase; text-align: right; }
            .badge { display: inline-block; padding: 4px 12px; border-radius: 20px; font-size: 11px; font-weight: bold; margin-top: 5px; }
            .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 25px; }
            .meta-card { background: #f8fafc; padding: 15px; border-radius: 8px; border: 1px solid #f1f5f9; }
            .meta-card h4 { margin: 0 0 8px 0; font-size: 11px; text-transform: uppercase; color: #059669; letter-spacing: 0.5px; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; }
            .meta-card p { margin: 3px 0; font-size: 12px; color: #334155; }
            table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
            th { background-color: #f1f5f9; text-align: left; padding: 10px 12px; font-size: 11px; text-transform: uppercase; color: #475569; border-bottom: 2px solid #cbd5e1; }
            td { padding: 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; }
            .summary-table { width: 100%; margin: 0; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
            .summary-table td { padding: 8px 12px; }
            .summary-header-row { background-color: #f1f5f9; font-weight: bold; }
            .summary-table .total-row { font-size: 14px; font-weight: bold; color: #0f172a; background-color: #f8fafc; border-top: 2px solid #cbd5e1; }
            .summary-footer-grid { display: grid; grid-template-columns: 260px 1fr; gap: 16px; align-items: end; margin-bottom: 20px; }
            .summary-footer-left { display: flex; flex-direction: column; gap: 10px; }
            .bank-info { background-color: #f0fdf4; border: 1px dashed #a7f3d0; padding: 10px 12px; border-radius: 8px; font-size: 10.5px; color: #065f46; line-height: 1.5; box-sizing: border-box; }
            .bank-info h5 { margin: 0 0 4px 0; font-size: 11px; color: #047857; text-transform: uppercase; letter-spacing: 0.5px; }
            .bank-info .bank-row { margin-top: 3px; padding-top: 3px; border-top: 1px dashed #bbf7d0; }
            .bank-info .bank-row:first-of-type { margin-top: 4px; padding-top: 0; border-top: none; }
            .final-footer-grid { display: grid; grid-template-columns: 1fr 260px; gap: 16px; align-items: center; margin-top: 6px; border-top: 1px solid #e2e8f0; padding-top: 14px; }
            .signature-box { text-align: center; font-size: 10.5px; color: #64748b; }
            .signature-space { height: 44px; position: relative; }
            .footer-note { text-align: left; font-size: 10px; color: #94a3b8; }
            @media print { body { padding: 0; } .invoice-box { border: none; padding: 0; } }
          </style>
        </head>
        <body>
          ${bodyHtml}
        </body>
      </html>
    `;

  // Cetak 1 dokumen HTML lewat iframe tersembunyi (dipakai bareng-bareng buat
  // cetak invoice 1 pax maupun invoice sekaligus 1 grup).
  const printHtmlDocument = (docContent) => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(docContent);
    doc.close();

    iframe.contentWindow.focus();
    setTimeout(() => {
      iframe.contentWindow.print();
      document.body.removeChild(iframe);
    }, 500);
  };

  const fetchPaymentsForBooking = async (bookingId) => {
    try {
      const q = query(collection(db, 'payments_income'), where('bookingId', '==', bookingId));
      const snap = await getDocs(q);
      return snap.docs.map(d => d.data());
    } catch (err) {
      console.error("Gagal mengambil riwayat setoran untuk invoice:", err);
      return [];
    }
  };

  const handlePrintInvoice = async (booking) => {
    const isLunas = booking.paymentStatus === 'Full Payment';
    const payments = await fetchPaymentsForBooking(booking.id);
    const boxHtml = buildInvoiceBoxHtml(booking, payments);
    const docContent = wrapInvoiceDocument(`${isLunas ? 'INVOICE' : 'PROFORMA INVOICE'} - ${booking.bookingCode}`, boxHtml);
    printHtmlDocument(docContent);
  };

  // Bangun HTML invoice GABUNGAN buat 1 grup booking — beda dari
  // buildInvoiceBoxHtml (yang per-pax): di sini nominalnya dijumlah jadi 1
  // (kode booking rombongan, total pax, & total harga keseluruhan pemesanan),
  // bukan 1 invoice terpisah per peserta. Daftar nama peserta tetap
  // ditampilkan sebagai rincian, tapi cuma jadi 1 baris tabel per orang di
  // DALAM 1 invoice yang sama, bukan halaman terpisah-pisah.
  const buildGroupInvoiceBoxHtml = (items, allPayments) => {
    const first = items[0];
    const groupCode = first.groupBookingCode || first.bookingCode;
    // Flag DP 2/Pelunasan di invoice cuma dihitung dari peserta aktif (bukan yang batal/reschedule).
    const activeInvItems = items.filter(b => (b.status || 'active') === 'active');
    const totalAmount = items.reduce((acc, b) => acc + (Number(b.totalAmount) || 0), 0);
    const totalPaid = allPayments.length > 0
      ? allPayments.reduce((acc, p) => acc + (Number(p.amount) || 0), 0)
      : items.reduce((acc, b) => acc + (Number(b.totalPaid) || 0), 0);
    const sisaTagihan = totalAmount - totalPaid;
    const isLunas = sisaTagihan <= 0;
    // Biaya Tambahan & Potongan Harga (daftar bebas) digabung balik dari
    // porsi tiap pax (mergeExtraLists) — hasilnya daftar flat aslinya yang
    // diinput staff.
    const chargesList = mergeExtraLists(items, 'extraCharges');
    const discountsList = mergeExtraLists(items, 'extraDiscounts');
    const chargesTotal = chargesList.reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
    const discountsTotal = discountsList.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
    // PPN Besaran Tertentu Biro Perjalanan Wisata (PMK 71/2022): skema
    // EXCLUDE — DPP (harga paket seluruh peserta + biaya tambahan, SEBELUM
    // pajak) dihitung dulu, PPN 1,1% dihitung DARI DPP itu, baru
    // DITAMBAHKAN ke atasnya jadi totalAmount (= nilai akhir yang
    // ditagihkan). ppnDpp = DPP utuh, didapat balik dari totalAmount karena
    // dokumen booking cuma nyimpen nilai akhirnya.
    // 17 Des 2026: DPP & PPN diurai PER PAX pakai deriveGroupDppList (lib/ppn)
    // — kebalikan persis dari splitGroupPPN. Dulu DPP tiap pax dihitung
    // mundur sendiri-sendiri (total / 1,011) sehingga bisa meleset Rp1
    // (harga per pax tampil 23.899.999). DPP & PPN grup = jumlah per pax.
    const invoicePpnExempt = isBookingPpnExempt(items[0], packagesList.find(p => p.id === items[0]?.packageId));
    const { dppList: groupDppList, ppnList: groupPpnList } = deriveGroupDppList(
      items.map(b => Number(b.totalAmount) || 0),
      items.map(b => (b.extraCharges || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
        - (b.extraDiscounts || []).reduce((acc, d) => acc + (Number(d.amount) || 0), 0)),
      invoicePpnExempt
    );
    const ppnDpp = groupDppList.reduce((acc, d) => acc + d, 0);
    const ppnAmount = groupPpnList.reduce((acc, d) => acc + d, 0);
    // Harga Paket PER PAX (bukan cuma dibagi rata dari agregat) — dihitung
    // per booking individual di grup ini, biar tetap akurat kalau ada pax
    // dengan tipe kamar/harga beda dalam 1 grup yang sama. Tiap harga per
    // pax di sini tetap DPP MURNI (dihitung dari calculatePPN atas
    // totalAmount pax itu sendiri, dikurangi biaya tambahan & ditambah balik
    // potongan harga porsi dia) — bebas PPN, sesuai skema exclude, biar PPN
    // nggak keikut nempel di baris "Harga Paket" (invoice keliatan seperti
    // skema include lagi kalau nempel).
    const perPaxPriceList = items.map((b, idx) => {
      const itemCharges = (b.extraCharges || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
      const itemDiscounts = (b.extraDiscounts || []).reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
      const itemDpp = groupDppList[idx];
      return itemDpp - itemCharges + itemDiscounts;
    });
    // Total Harga Paket seluruh peserta = jumlah harga per-pax di atas —
    // ini yang ditampilkan sebagai "Harga Paket" di invoice, hasilnya sama
    // aja kalau semua pax harganya seragam (harga per pax x jumlah pax).
    const basePackagePrice = perPaxPriceList.reduce((acc, p) => acc + p, 0);
    // Kelompokkan pax berdasarkan harga paketnya masing-masing — biasanya
    // seragam (1 tipe kamar/harga buat 1 grup), tapi bisa beda kalau
    // grupnya campuran beberapa tipe kamar/harga sekaligus.
    const priceGroupsMap = {};
    const priceGroupOrder = [];
    perPaxPriceList.forEach(price => {
      const key = String(price);
      if (!priceGroupsMap[key]) { priceGroupsMap[key] = { price, count: 0 }; priceGroupOrder.push(key); }
      priceGroupsMap[key].count += 1;
    });
    const priceGroupList = priceGroupOrder.map(k => priceGroupsMap[k]);
    // Kalau seragam (1 harga aja buat semua pax): tampil simpel "Harga Paket
    // (per Pax)" + "Total Harga Paket (N Pax x Rp ...)". Kalau campuran
    // beberapa harga: tampil rincian per kelompok harga, baru totalnya.
    const packagePriceRowsHtml = priceGroupList.length <= 1
      ? `
          <tr class="summary-header-row">
            <td>Harga Paket (per Pax):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${(priceGroupList[0]?.price || 0).toLocaleString('id-ID')}</td>
          </tr>
          <tr>
            <td>Total Harga Paket (${items.length} Pax x Rp ${(priceGroupList[0]?.price || 0).toLocaleString('id-ID')}):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${basePackagePrice.toLocaleString('id-ID')}</td>
          </tr>`
      : `
          <tr class="summary-header-row">
            <td colspan="2" style="font-weight: bold;">Rincian Harga Paket per Pax:</td>
          </tr>
          ${priceGroupList.map(g => `
          <tr>
            <td>${g.count} Pax x Rp ${g.price.toLocaleString('id-ID')}:</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${(g.price * g.count).toLocaleString('id-ID')}</td>
          </tr>`).join('')}
          <tr>
            <td style="font-weight: bold;">Total Harga Paket (Seluruh Peserta):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${basePackagePrice.toLocaleString('id-ID')}</td>
          </tr>`;
    const chargeRowsHtml = chargesList.map(c => `
          <tr>
            <td>${c.name || 'Biaya Tambahan'}${c.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${c.notes})</span>` : ''}:</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${Number(c.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const discountRowsHtml = discountsList.map(d => `
          <tr>
            <td>${d.name || 'Diskon'}${d.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${d.notes})</span>` : ''}:</td>
            <td style="text-align: right; color: #d97706; white-space: nowrap;">- Rp ${Number(d.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const { compName, compAddress, compPhone, compEmail, compTagline, compLegalHtml, bankAccountsHtml } = getCompanyInvoiceVars(items[0]);

    const pesertaRowsHtml = items.map((b, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${b.jamaahName || '-'}</td>
        <td style="text-align: right; white-space: nowrap;">Rp ${Number(b.totalAmount || 0).toLocaleString('id-ID')}</td>
      </tr>
    `).join('');

    // Gabungan semua setoran dari SELURUH pax dlm grup ini jadi baris
    // TRANSAKSI (pakai logika gabung yang sama dengan modal Riwayat
    // Pembayaran) — jadi 1x setoran DP yang otomatis kesplit ke N peserta
    // tetap muncul sebagai 1 baris nominal gabungan, bukan N baris per pax.
    const mergedTransactions = buildMergedGroupTransactions(allPayments);
    const paymentRowsHtml = mergedTransactions.length > 0
      ? mergedTransactions.map((tx, idx) => `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #475569;">
            <td style="padding: 6px 12px; border-bottom: 1px solid #f1f5f9;">
              • Setoran #${idx + 1} (${formatDateDDMMYYYY(tx.createdAt)}) - <span style="font-style: italic;">${tx.paymentMethod || 'Transfer'}${tx.accountName ? ' - ' + tx.accountName : ''} (${tx.notes || 'Setoran'})</span>
            </td>
            <td style="text-align: right; padding: 6px 12px; font-weight: 600; color: #059669; border-bottom: 1px solid #f1f5f9; white-space: nowrap;">
              + Rp ${Number(tx.amount || 0).toLocaleString('id-ID')}
            </td>
          </tr>
        `).join('')
      : `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #94a3b8;">
            <td style="padding: 6px 12px;" colspan="2">• Belum ada catatan setoran masuk</td>
          </tr>
        `;

    return `
      <div class="invoice-box">
        <div class="kop-header">
          <div>
            <h1 class="company-logo-title">${compName}</h1>
            <p class="company-sub">${compTagline}</p>
            <p class="company-address">
              ${compAddress}<br>
              Telp/WA: ${compPhone} | Email: ${compEmail}${compLegalHtml}
            </p>
          </div>
          <div>
            <div class="invoice-type" style="color: ${isLunas ? '#059669' : '#d97706'};">${isLunas ? 'INVOICE' : 'PROFORMA INVOICE'}</div>
            <div class="badge" style="background-color: ${isLunas ? '#d1fae5' : '#fef3c7'}; color: ${isLunas ? '#065f46' : '#92400e'};">${isLunas ? 'LUNAS / PAID' : 'BELUM LUNAS / UNPAID'}</div>
          </div>
        </div>

        <div class="meta-grid">
          <div class="meta-card">
            <h4>Ditagihkan Kepada (Pemesan):</h4>
            <p>Nama Pemesan: <strong>${first.ordererName || '-'}</strong></p>
            <p>Jumlah Peserta: <strong>${items.length} Pax</strong></p>
          </div>
          <div class="meta-card">
            <h4>Rincian Pemesanan:</h4>
            <p>Kode Booking (Rombongan): <strong style="color: #059669; font-family: monospace;">${groupCode}</strong></p>
            <p>Tanggal Terbit: <strong>${new Date().toLocaleDateString('id-ID')}</strong></p>
            <p>Status Setoran: <strong>${isLunas ? 'Lunas' : 'DP Paid / Cicilan'}</strong></p>
            ${buildDueDatesHtml({
              departureDate: first.departureDate,
              createdAt: items.reduce((earliest, b) => (!earliest || new Date(b.createdAt) < new Date(earliest)) ? b.createdAt : earliest, null),
              paymentStatus: isLunas ? 'Full Payment' : 'DP Paid',
              dp2Paid: (activeInvItems.length ? activeInvItems : items).some(b => b.dp2Paid),
              pelunasanPaid: (activeInvItems.length ? activeInvItems : items).every(b => b.pelunasanPaid)
            })}
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Program Paket Travel</th>
              <th>Tgl Keberangkatan</th>
              <th>Jumlah Pax</th>
              <th style="text-align: right;">Total Harga Pemesanan</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>${first.packageName || '-'}</strong></td>
              <td>${formatDateDDMMYYYY(first.departureDate)}</td>
              <td>${items.length} Pax</td>
              <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
            </tr>
          </tbody>
        </table>

        <table>
          <thead>
            <tr>
              <th>No</th>
              <th>Nama Peserta</th>
              <th style="text-align: right;">Tagihan Peserta</th>
            </tr>
          </thead>
          <tbody>
            ${pesertaRowsHtml}
          </tbody>
        </table>

        <div class="summary-footer-grid">
          <div class="summary-footer-left">
            <div class="bank-info">
              <h5>Informasi Pembayaran / Transfer:</h5>
              <div class="bank-details">
                ${bankAccountsHtml}
              </div>
            </div>
          </div>

          <table class="summary-table">
          ${packagePriceRowsHtml}
          ${chargeRowsHtml}
          ${discountRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1; font-size: 10px; color: #94a3b8;">
            <td>Subtotal (DPP):</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${ppnDpp.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="font-size: 10px; color: #94a3b8;">
            <td>${invoicePpnExempt ? 'PPN:' : 'PPN (1,1%):'}</td>
            <td style="text-align: right; white-space: nowrap;">${invoicePpnExempt ? 'Tidak dikenakan PPN' : `+ Rp ${ppnAmount.toLocaleString('id-ID')}`}</td>
          </tr>
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">${invoicePpnExempt ? 'Total Tagihan:' : 'Total Tagihan (sudah + PPN):'}</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="background-color: #f1f5f9; border-top: 1px solid #e2e8f0;">
            <td colspan="2" style="font-weight: bold; font-size: 11px; color: #047857; text-transform: uppercase;">
              Rincian Setoran Pembayaran Diterima (Seluruh Peserta):
            </td>
          </tr>
          ${paymentRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">Total Terbayar:</td>
            <td style="text-align: right; font-weight: bold; color: #059669; white-space: nowrap;">
              Rp ${totalPaid.toLocaleString('id-ID')}
            </td>
          </tr>
          <tr class="total-row">
            <td>Sisa Tagihan / Saldo:</td>
            <td style="text-align: right; color: ${sisaTagihan > 0 ? '#d97706' : '#059669'}; white-space: nowrap;">
              Rp ${sisaTagihan.toLocaleString('id-ID')}
            </td>
          </tr>
          </table>
        </div>

        <div class="final-footer-grid">
          <div class="footer-note">
            <p>Terima kasih atas kepercayaan Anda. Dokumen ini sah dan diterbitkan secara otomatis oleh sistem ERP WHISys — tanpa memerlukan tanda tangan basah maupun stempel perusahaan.</p>
          </div>

          <div class="signature-box">
            <p>Jakarta, ${new Date().toLocaleDateString('id-ID')}<br>Finance & Billing Dept.</p>
            <div class="signature-space">
              ${isLunas ? `
              <div class="paid-stamp">
                <div class="stamp-title">LUNAS</div>
                <div class="stamp-sub">PAID IN FULL</div>
              </div>` : ''}
            </div>
            <p><strong>( ${compName} )</strong></p>
            <p class="validity-note">Sah tanpa tanda tangan &amp; stempel basah</p>
          </div>
        </div>
      </div>
    `;
  };

  // Cetak invoice buat 1 grup booking — HASILNYA 1 INVOICE AJA (bukan
  // per-pax/per-halaman), nominalnya udah ditotal: kode booking rombongan,
  // total pax, & total harga keseluruhan pemesanan. Dipanggil dari tombol
  // Cetak di header grup (bukan lagi dari baris masing-masing peserta).
  const handlePrintGroupInvoices = async (itemsAll) => {
    // 9 Des 2026: invoice grup cuma peserta AKTIF (peserta batal/reschedule
    // nggak ikut dijumlah, walau filter tampilan lagi "Semua"). Kalau semua
    // peserta udah batal, baru pakai semuanya biar invoice tetap bisa dicetak.
    const activeOnly = (itemsAll || []).filter(b => (b.status || 'active') === 'active');
    const items = activeOnly.length > 0 ? activeOnly : itemsAll;
    if (!items || items.length === 0) return;
    try {
      const paymentsPerBooking = await Promise.all(items.map(b => fetchPaymentsForBooking(b.id)));
      const allPayments = paymentsPerBooking.flat();
      const boxHtml = buildGroupInvoiceBoxHtml(items, allPayments);
      const first = items[0];
      const title = `Invoice - ${first.groupBookingCode || first.bookingCode}`;
      const docContent = wrapInvoiceDocument(title, boxHtml);
      printHtmlDocument(docContent);
    } catch (err) {
      alert("Gagal menyiapkan invoice: " + err.message);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSavingBooking) return;
    setIsSavingBooking(true);
    try {
    if (!formData.packageId) {
      alert("Pilih Paket Travel.");
      return;
    }
    if (!formData.ordererId) {
      alert("Pilih atau isi data Pemesan (yang melakukan pemesanan).");
      return;
    }
    if (formData.ordererId === '__new__' && !newOrdererForm.fullName.trim()) {
      alert("Isi nama lengkap pemesan baru terlebih dahulu.");
      return;
    }
    const pesertaEntries = formData.pesertaList || [];
    if (pesertaEntries.length === 0) {
      alert("Tambahkan minimal 1 peserta.");
      return;
    }
    for (let i = 0; i < pesertaEntries.length; i++) {
      const entry = pesertaEntries[i];
      if (!entry.jamaahId) {
        alert(`Pilih atau isi data Peserta ${i + 1}.`);
        return;
      }
      if (entry.jamaahId === '__new__' && !(entry.newJamaah?.fullName || '').trim()) {
        alert(`Isi nama lengkap Peserta ${i + 1} (Jamaah Baru) terlebih dahulu.`);
        return;
      }
      if (entry.jamaahId === '__same_as_orderer__' && !formData.ordererId) {
        alert(`Peserta ${i + 1} pakai opsi "Sama dengan Pemesan", tapi Pemesan-nya belum dipilih/diisi.`);
        return;
      }
    }
    // Validasi tambahan — semuanya sebelum ada data yang ditulis.
    if ((Number(formData.initialPayment) || 0) < 0) {
      alert("Nominal bayar tidak boleh negatif.");
      return;
    }
    if ((chargeDraft.name || '').trim() || String(chargeDraft.amount ?? '').trim() !== '') {
      alert('Ada isian Biaya Tambahan yang belum ditambahkan. Klik "Tambah Biaya" atau kosongkan dulu supaya tidak hilang.');
      return;
    }
    if ((discountDraft.name || '').trim() || String(discountDraft.amount ?? '').trim() !== '') {
      alert('Ada isian Potongan Harga yang belum ditambahkan. Klik "Tambah Diskon" atau kosongkan dulu supaya tidak hilang.');
      return;
    }

    try {
      const selectedPkg = packagesList.find(p => p.id === formData.packageId);
      if (!editingBookingId && selectedPkg && await blockIfPackageRecognized(selectedPkg.id, 'Registrasi booking baru ke paket ini')) return;

      // Salinan kerja data jamaah — dipakai buat generate kode customer baru
      // (utk Pemesan maupun tiap entry Daftar Peserta) tanpa tabrakan kode
      // kalau lebih dari satu sama-sama "Tambah Baru" dalam satu submit yang sama.
      let workingJamaahList = [...jamaahList];

      // Resolusi data Pemesan (orderer) — independen dari peserta/jamaah yang
      // berangkat. Pemesan cuma metadata pada booking (siapa yang melakukan
      // pemesanan), BUKAN entry pax/manifest — jadi nggak pernah didorong ke
      // documents/participant array manapun.
      let selectedOrderer = null;
      if (formData.ordererId === '__new__') {
        const newOrdererCode = await getNextCustomerCode();
        // Tanggal Lahir WAJIB buat login Portal Jamaah nanti — prioritas dari
        // field Tanggal Lahir yang diisi manual staf, kalau kosong baru coba
        // baca otomatis dari NIK (lihat deriveBirthInfoFromNik di atas).
        const newOrdererNikInfo = deriveBirthInfoFromNik(newOrdererForm.nik);
        const newOrdererRef = await addDoc(collection(db, 'jamaah'), {
          customerCode: newOrdererCode,
          fullName: newOrdererForm.fullName.trim(),
          nik: newOrdererForm.nik || '',
          gender: newOrdererNikInfo?.gender || 'L',
          birthDate: newOrdererForm.birthDate || newOrdererNikInfo?.birthDate || '',
          phone: newOrdererForm.phone || '',
          passportNumber: newOrdererForm.passportNumber || '',
          passportExpiry: '',
          address: '',
          createdAt: new Date().toISOString()
        });
        selectedOrderer = {
          id: newOrdererRef.id,
          customerCode: newOrdererCode,
          fullName: newOrdererForm.fullName.trim()
        };
        workingJamaahList = [...workingJamaahList, selectedOrderer];
      } else {
        selectedOrderer = jamaahList.find(j => j.id === formData.ordererId) || null;
      }
      const ordererId = selectedOrderer?.id || null;
      const ordererName = selectedOrderer?.fullName || '';

      // Resolusi tiap entry Daftar Peserta — pola sama persis dengan Pemesan:
      // pilih jamaah existing, atau bikin baru kalau "__new__". Nggak ada lagi
      // fuzzy name-matching (findJamaahByName) — tiap peserta eksplisit dipilih
      // dari Data Master Jamaah, atau eksplisit dibuatkan data barunya.
      const paxList = [];
      for (const entry of pesertaEntries) {
        if (entry.jamaahId === '__same_as_orderer__') {
          // Peserta ini "Sama dengan Pemesan" — pakai id Pemesan yang udah
          // diresolusi di atas (baik yang existing maupun yang baru aja
          // dibuat), BUKAN bikin dokumen jamaah baru lagi. Ini yang mencegah
          // data dobel di Data Master Jamaah.
          if (!selectedOrderer) {
            throw new Error('Data Pemesan belum lengkap untuk dipakai sebagai Peserta (opsi "Sama dengan Pemesan").');
          }
          paxList.push({ jamaahId: selectedOrderer.id, jamaahName: selectedOrderer.fullName, passportNumber: selectedOrderer.passportNumber || '-' });
        } else if (entry.jamaahId === '__new__') {
          const newCode = await getNextCustomerCode();
          // Tanggal Lahir WAJIB buat login Portal Jamaah nanti — prioritas
          // dari field Tanggal Lahir yang diisi manual staf, kalau kosong
          // baru coba baca otomatis dari NIK (lihat deriveBirthInfoFromNik
          // di atas).
          const pesertaNikInfo = deriveBirthInfoFromNik(entry.newJamaah.nik);
          const newJamaahRef = await addDoc(collection(db, 'jamaah'), {
            customerCode: newCode,
            fullName: entry.newJamaah.fullName.trim(),
            nik: entry.newJamaah.nik || '',
            gender: pesertaNikInfo?.gender || 'L',
            birthDate: entry.newJamaah.birthDate || pesertaNikInfo?.birthDate || '',
            phone: entry.newJamaah.phone || '',
            passportNumber: entry.newJamaah.passportNumber || '',
            passportExpiry: '',
            address: '',
            createdAt: new Date().toISOString()
          });
          const newJamaahData = {
            id: newJamaahRef.id,
            customerCode: newCode,
            fullName: entry.newJamaah.fullName.trim(),
            phone: entry.newJamaah.phone || '',
            passportNumber: entry.newJamaah.passportNumber || ''
          };
          workingJamaahList = [...workingJamaahList, newJamaahData];
          paxList.push({ jamaahId: newJamaahData.id, jamaahName: newJamaahData.fullName, passportNumber: newJamaahData.passportNumber || '-' });
        } else {
          const existing = workingJamaahList.find(j => j.id === entry.jamaahId);
          if (!existing) {
            throw new Error('Data jamaah peserta tidak ditemukan. Silakan pilih ulang.');
          }
          paxList.push({ jamaahId: existing.id, jamaahName: existing.fullName, passportNumber: existing.passportNumber || '-' });
        }
      }

      // Pax pertama di Daftar Peserta dipakai sebagai "selectedJamaah" utk alur
      // edit & registrasi 1 pax (perilaku sama seperti field "Pilih Jamaah" lama).
      const primaryPax = paxList[0];
      const selectedJamaah = { id: primaryPax.jamaahId, fullName: primaryPax.jamaahName, passportNumber: primaryPax.passportNumber };

      let price = basePriceForRoom(selectedPkg, formData.roomType);
      // Umroh Reguler & Haji: tanpa PPN (lib/ppn isPpnExemptType)
      const formPpnExempt = isPpnExemptType(selectedPkg);

      // Biaya Tambahan & Potongan Harga — daftar bebas, nominalnya FLAT per
      // kode booking ini (bukan per pax). Buat booking rombongan, tiap baris
      // dibagi rata ke semua peserta pas ditulis ke masing-masing dokumen
      // booking (lihat splitFlatAmount), biar totalAmount tiap pax pas
      // dijumlah balik tetap sama dgn total harga keseluruhan pemesanan.
      const formCharges = formData.extraCharges || [];
      const formDiscounts = formData.extraDiscounts || [];
      const chargesTotalInput = formCharges.reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
      const discountsTotalInput = formDiscounts.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);

      let paymentVal = Number(formData.initialPayment || 0);
      if (paymentVal > 0 && !canRecordPayment) {
        // Jaga-jaga: role yang nggak boleh nyatet setoran (mis. Operational)
        // tetap bisa proses booking-nya, tapi setorannya diabaikan di sini.
        paymentVal = 0;
      }

      // Kalau bayarnya pakai Saldo Deposit, pastikan saldo Pemesan cukup
      // dulu sebelum lanjut — validasi di sini, potongan aktualnya baru
      // dieksekusi (adjustDepositBalance) setelah booking/pembayaran berhasil dicatat.
      // Selain Saldo Deposit, wajib pilih akun Kas/Bank yang nerima uangnya.
      const orderer_ForDeposit = jamaahList.find(j => j.id === formData.ordererId);
      if (paymentVal > 0 && formData.paymentMethod === 'Saldo Deposit') {
        const currentBalance = Number(orderer_ForDeposit?.depositBalance || 0);
        if (paymentVal > currentBalance) {
          alert(`Saldo Deposit Pemesan tidak cukup. Saldo saat ini: Rp ${currentBalance.toLocaleString('id-ID')}, dibutuhkan: Rp ${paymentVal.toLocaleString('id-ID')}.`);
          return;
        }
      } else if (paymentVal > 0 && !formData.accountId) {
        alert("Pilih akun Kas/Bank yang nerima setoran ini dulu.");
        return;
      } else if (paymentVal > 0 && !confirmAccountEntity(
        editingBookingId ? entityOfBooking(bookings.find(b => b.id === editingBookingId)) : entityForNewBooking(),
        formData.accountId
      )) {
        return;
      }
      const payAccount = financialAccounts.find(a => a.id === formData.accountId);

      if (editingBookingId) {
        const currentBooking = bookings.find(b => b.id === editingBookingId);
        // Jaga-jaga (defense in depth) — field Paket Travel di form Edit
        // Booking sengaja dikunci (disabled) di JSX: ganti paket dari sini
        // nggak pernah nyesuaiin kuota paket lama/baru sama sekali, dan
        // sekaligus jadi celah "reschedule gratis" buat TC/Sales (yang
        // seharusnya cuma boleh Finance/Super Admin). Tolak juga di sini
        // kalau entah gimana caranya packageId tetap kekirim beda dari
        // aslinya. Pindah paket wajib lewat tombol "Reschedule".
        if (formData.packageId !== currentBooking?.packageId) {
          alert('Paket nggak bisa diganti lewat Edit Booking. Pakai tombol "Reschedule" (Finance/Super Admin) buat pindah paket.');
          return;
        }
        // Defense in depth — sinkron sama gate di handleOpenEditModal.
        if (!canManageBookings) {
          alert("Kamu tidak punya akses untuk mengedit booking ini.");
          return;
        }
        if (paymentVal > 0 && isPaymentDateBeforeBooking(formData.paymentDate, currentBooking?.createdAt)) {
          const minDate = getBookingMinDate(currentBooking?.createdAt);
          alert(`Tanggal setoran tambahan nggak boleh sebelum tanggal pemesanan ${currentBooking?.bookingCode || ''} dibuat (${minDate.split('-').reverse().join('/')}).`);
          return;
        }
        // Koreksi Tanggal Transaksi (createdAt) — cuma Finance/Super Admin
        // yang bisa geser field ini (lihat gating di JSX). Nggak boleh
        // digeser ke tanggal SETELAH ada setoran yang udah tercatat buat
        // booking ini, biar nggak ada uang masuk "sebelum" booking-nya ada.
        if (canManagePayments && formData.transactionDate && editBookingMinPaymentDate && formData.transactionDate > editBookingMinPaymentDate) {
          alert(`Tanggal Transaksi nggak boleh digeser ke setelah tanggal setoran yang udah tercatat (${editBookingMinPaymentDate.split('-').reverse().join('/')}). Betulkan/hapus dulu setorannya lewat Riwayat Pembayaran kalau memang tanggal setoran itu yang salah.`);
          return;
        }
        // Edit selalu 1 booking/pax (paxCount dipaksa 1 di handleOpenEditModal),
        // jadi daftar biaya/diskonnya langsung dipakai apa adanya (nggak
        // perlu dibagi rata splitFlatAmount — itu cuma buat registrasi rombongan baru).
        const editedTotalAmount = addPPN(price + chargesTotalInput - discountsTotalInput, formPpnExempt).total; // + PPN 1,1% (Umroh Reguler/Haji: tanpa PPN)

        // Kelebihan bayar -> Saldo Deposit Pemesan (dicek SEBELUM ada yang ditulis).
        const editPayEdcPre = findEdcMethod(formData.paymentMethod);
        const editOver = paymentVal > 0
          ? checkOverpayment({
              amount: paymentVal,
              remaining: editedTotalAmount - Number(currentBooking?.totalPaid || 0),
              method: formData.paymentMethod,
              orderer: { id: ordererId, name: ordererName },
              mdrAmount: editPayEdcPre ? computeEdcMdrAmount(paymentVal, editPayEdcPre.mdrPercent) : 0,
              label: `booking ${currentBooking?.bookingCode || ''}`
            })
          : { ok: true, applied: 0, excess: 0 };
        if (!editOver.ok) return;
        const payApplied = editOver.applied;
        const payExcess = editOver.excess;
        if ((editedTotalAmount !== Number(currentBooking?.totalAmount || 0) || paymentVal > 0)
          && blockIfBookingClosed(currentBooking, 'Mengubah tagihan / menambah setoran')) return;
        if ((editedTotalAmount !== Number(currentBooking?.totalAmount || 0) || paymentVal > 0)
          && await blockIfPackageRecognized(currentBooking?.packageId, 'Mengubah tagihan / menambah setoran booking ini')) return;

        // Dihitung duluan (bukan inline di updateDoc) karena nilainya juga
        // dipakai buat nyamain tanggal jurnal `booking_created` di bawah —
        // lihat penjelasan di situ soal kenapa ini perlu.
        const correctedCreatedAt = canManagePayments
          ? resolveCorrectedCreatedAt(formData.transactionDate, currentBooking?.createdAt)
          : null;

        await updateDoc(doc(db, 'bookings', editingBookingId), {
          packageId: selectedPkg.id,
          packageName: selectedPkg.name,
          packageCode: selectedPkg.code,
          departureDate: selectedPkg.departureDate,
          jamaahId: selectedJamaah.id,
          jamaahName: selectedJamaah.fullName,
          passportNumber: selectedJamaah.passportNumber || '-',
          ordererId,
          ordererName,
          roomType: formData.roomType,
          busGroup: formData.busGroup,
          extraCharges: formCharges,
          extraDiscounts: formDiscounts,
          totalAmount: editedTotalAmount,
          ppnExempt: formPpnExempt,
          closingSourceType: formData.closingSourceType || '',
          closingSourceId: formData.closingSourceId || '',
          closingSourceName: formData.closingSourceName || '',
          leadSource: resolveLeadSource(formData),
          ...(correctedCreatedAt ? { createdAt: correctedCreatedAt } : {}),
          updatedAt: new Date().toISOString()
        });

        // "Koreksi Tanggal Transaksi" di atas cuma nggeser createdAt di
        // dokumen booking-nya — jurnal `booking_created` yang udah keposting
        // dari SEBELUM tanggalnya dikoreksi itu TETAP nyimpen tanggal
        // lama-nya sendiri (nggak otomatis ikut geser), soalnya keduanya
        // dokumen yang beda & terpisah. Akibatnya "Waktu Transaksi" di
        // tampilan booking bisa keliatan benar (udah dikoreksi), TAPI baris
        // "Booking baru ..." di Buku Besar/Jurnal Umum masih nunjuk ke
        // tanggal lama yang salah (kasus GRP-570533, 16 Sep 2026 — tanggal
        // jurnalnya kebaca 15/12/2026 padahal Waktu Transaksi udah dikoreksi
        // ke 12/09/2026). Begitu tanggalnya beneran digeser, jurnal
        // `booking_created` booking ini disamain juga tanggalnya di sini,
        // biar Buku Besar & tampilan booking konsisten.
        if (correctedCreatedAt && correctedCreatedAt !== currentBooking?.createdAt) {
          try {
            // Perbaikan 17 Sep 2026: dulu updateDoc langsung ke journal_entries
            // di sini (SELALU gagal "Missing or insufficient permissions" di
            // production karena rules cuma izinin create/delete, bukan update
            // — lihat catatan lengkap di resyncBookingCreatedJournalDate).
            // Sekarang hapus + posting ulang jurnalnya dengan tanggal baru.
            await resyncBookingCreatedJournalDate({
              bookingId: editingBookingId,
              newDate: correctedCreatedAt,
              createdByUid: currentUser?.uid,
              createdByName: currentUser?.fullName || currentUser?.email,
            });
          } catch (syncDateErr) {
            console.error('Gagal menyinkronkan tanggal jurnal booking_created:', syncDateErr);
            alert(`Tanggal Transaksi booking tersimpan, TAPI tanggal jurnal "Booking baru" di Buku Besar GAGAL disinkronkan (${syncDateErr.message}). Jurnalnya masih nunjuk tanggal lama — lapor ke tim IT/Finance kalau perlu dibenerin manual.`);
          }
        }

        // Kalau totalAmount berubah gara-gara edit biaya/diskon, sesuaikan
        // Piutang Jamaah & Pendapatan Diterima Dimuka selisihnya (bisa naik
        // atau turun) — biar tetap nyambung sama totalAmount booking yg baru.
        {
          const totalAmountDelta = editedTotalAmount - Number(currentBooking?.totalAmount || 0);
          if (totalAmountDelta !== 0) {
            await postJournalEntry({
              date: new Date().toISOString(),
              description: `Koreksi Total Booking ${currentBooking.bookingCode}`,
              source: 'booking_edit_adjustment', sourceDocId: editingBookingId, reference: currentBooking.bookingCode,
              lines: totalAmountDelta > 0 ? [
                { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: totalAmountDelta, credit: 0 },
                { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: 0, credit: totalAmountDelta },
              ] : [
                { accountCode: ACC.PENDAPATAN_DITERIMA_DIMUKA, accountName: 'Pendapatan Diterima Dimuka', debit: -totalAmountDelta, credit: 0 },
                { accountCode: ACC.PIUTANG_JAMAAH, accountName: 'Piutang Jamaah', debit: 0, credit: -totalAmountDelta },
              ],
              createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
            }).catch(err => {
              console.error('Gagal posting jurnal koreksi total booking:', err);
              alert(`Koreksi total booking tersimpan, TAPI jurnal koreksinya GAGAL diposting (${err.message}). Laporan Keuangan untuk koreksi ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
            });
          }
        }

        if (payApplied > 0) {
          const editPayEdcMatch = findEdcMethod(formData.paymentMethod);
          const editPayMdrAmount = editPayEdcMatch ? computeEdcMdrAmount(paymentVal, editPayEdcMatch.mdrPercent) : 0;
          const formStageValue = PAYMENT_STAGES.includes(formData.paymentStage)
            ? formData.paymentStage
            : suggestPaymentStage({ totalAmount: editedTotalAmount, totalPaid: currentBooking?.totalPaid, dp2Paid: currentBooking?.dp2Paid, amount: payApplied });
          const payRef = await addDoc(collection(db, 'payments_income'), {
            bookingId: editingBookingId,
            bookingCode: currentBooking.bookingCode,
            jamaahName: selectedJamaah.fullName,
            packageId: selectedPkg.id,
            packageName: selectedPkg.name,
            amount: payApplied,
            paymentMethod: formData.paymentMethod,
            paymentStage: formStageValue,
            ...(formData.paymentMethod !== 'Saldo Deposit' ? { accountId: formData.accountId, accountName: payAccount?.name || '' } : {}),
            notes: formData.paymentNotes,
            createdAt: resolvePaymentCreatedAt(formData.paymentDate),
            mdrAmount: 0,
            mdrPercent: editPayEdcMatch ? (Number(editPayEdcMatch.mdrPercent) || 0) : 0,
            edcMethodId: editPayEdcMatch ? editPayEdcMatch.id : null,
            ...(editPayEdcMatch ? { settlementStatus: 'pending', estimatedMdrAmount: editPayMdrAmount } : {})
          });
          await postIncomePayment({
            paymentId: payRef.id, bookingCode: currentBooking.bookingCode, amount: payApplied,
            mdrAmount: 0, pendingSettlement: !!editPayEdcMatch,
            paymentMethod: formData.paymentMethod, accountId: formData.accountId, accountName: payAccount?.name || '',
            date: resolvePaymentCreatedAt(formData.paymentDate),
            createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email
          }).catch(err => {
            console.error('Gagal posting jurnal setoran edit booking:', err);
            alert(`Setoran tersimpan, TAPI jurnalnya GAGAL diposting (${err.message}). Laporan Keuangan (Neraca/Buku Besar) untuk setoran ini belum akurat sampai dikoreksi — segera lapor ke tim IT/Finance.`);
          });
          if (formData.paymentMethod === 'Saldo Deposit') {
            await adjustDepositBalance(ordererId, ordererName, -paymentVal, 'usage', `Bayar setoran booking ${currentBooking.bookingCode}`, currentBooking.bookingCode);
          } else if (!editPayEdcMatch) {
            await adjustAccountBalance(formData.accountId, payApplied - editPayMdrAmount, {
              description: `Setoran Booking ${currentBooking.bookingCode} - an. ${selectedJamaah.fullName || '-'}`,
              reference: currentBooking.bookingCode,
              source: 'booking_edit_payment',
              date: resolvePaymentCreatedAt(formData.paymentDate),
              sourceDocId: payRef.id
            });
            await syncEdcAdminFeeExpense(payRef.id, {
              mdrAmount: editPayMdrAmount,
              accountId: formData.accountId,
              accountName: payAccount?.name || '',
              date: resolvePaymentCreatedAt(formData.paymentDate),
              bookingCode: currentBooking.bookingCode
            });
          }
        }

        if (payExcess > 0) {
          await recordExcessToDeposit({
            customerId: ordererId, customerName: ordererName, amount: payExcess,
            accountId: formData.accountId, bookingCode: currentBooking.bookingCode,
            date: resolvePaymentCreatedAt(formData.paymentDate)
          });
        }

        await syncBookingTotalPaid(editingBookingId, editedTotalAmount);

        // Tagihan turun (misal revisi paspor) & total terbayar jadi lebih besar
        // dari tagihan -> tawarkan pindah kelebihannya ke Saldo Deposit pemesan.
        if (editedTotalAmount < Number(currentBooking?.totalAmount || 0)) {
          await offerExcessConversion([{
            ...currentBooking, totalAmount: editedTotalAmount, ordererId, ordererName,
            jamaahName: selectedJamaah.fullName, packageId: selectedPkg.id, packageName: selectedPkg.name
          }]);
        }

        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Booking',
          targetLabel: selectedJamaah.fullName || currentBooking?.bookingCode,
          details: `Mengedit booking ${currentBooking?.bookingCode || '-'} an. ${selectedJamaah.fullName || '-'}, paket ${selectedPkg.name}.`
            + (canManagePayments && formData.transactionDate && currentBooking?.createdAt && formData.transactionDate !== String(currentBooking.createdAt).slice(0, 10)
                ? ` Tanggal Transaksi dikoreksi dari ${String(currentBooking.createdAt).slice(0, 10).split('-').reverse().join('/')} ke ${formData.transactionDate.split('-').reverse().join('/')}.`
                : '')
        });

      } else {
        // paxCount diambil dari paxList yang sudah diresolusi di atas (Daftar
        // Peserta) — bukan dari formData.paxCount lagi, biar selalu akurat
        // sesuai jumlah entry peserta yang benar-benar berhasil diresolusi.
        const paxCount = paxList.length;

        try {
          await reserveQuota(selectedPkg.id, paxCount);
        } catch (quotaErr) {
          if (quotaErr instanceof InsufficientQuotaError) {
            alert(`Kuota paket ini tidak cukup. Sisa seat: ${quotaErr.remaining}, dibutuhkan: ${paxCount}.`);
          } else {
            alert("Gagal memeriksa kuota paket: " + quotaErr.message);
          }
          return;
        }

        const emptyDocChecklist = {
          passport: false, ktp_foto: false, family_cert: false, sponsor_letter: false,
          bank_statement: false, vaccine_cert: false, visa: false, ticket: false
        };

        if (paxCount === 1) {
          // ===== REGISTRASI 1 PAX (alur normal, tidak berubah) =====
          const bookingCode = await generateUniqueBookingCode('BK');
          const singleTotalAmount = addPPN(price + chargesTotalInput - discountsTotalInput, formPpnExempt).total; // + PPN 1,1% (Umroh Reguler/Haji: tanpa PPN)

          // Booking + jurnal `booking_created` (+ setoran DP awal + jurnal
          // `income_payment`-nya, kalau ada) SEKARANG diposting ATOMIK lewat
          // 1 `writeBatch` — nggak ada lagi celah "dokumen kesimpen, jurnal
          // diam-diam gagal" kayak yang kejadian 11-14 Sep 2026 (lihat
          // catatan panjang di journal.js). Kalau jurnalnya nggak balance
          // (bug/data aneh), `postBookingCreated`/`postIncomePayment` throw
          // SEBELUM batch di-commit — booking-nya juga otomatis IKUT GAGAL
          // tersimpan (bukan nyangkut setengah jalan kayak sebelumnya),
          // jadi staf langsung tau ada masalah lewat pesan error, bukan
          // nemuin belakangan pas Neraca udah selisih.
          const bookingBatch = writeBatch(db);
          const newBookingRef = doc(collection(db, 'bookings'));
          bookingBatch.set(newBookingRef, {
            bookingCode,
            packageId: selectedPkg.id,
            packageName: selectedPkg.name,
            packageCode: selectedPkg.code,
            departureDate: selectedPkg.departureDate,
            jamaahId: selectedJamaah.id,
            jamaahName: selectedJamaah.fullName,
            passportNumber: selectedJamaah.passportNumber || '-',
            ordererId,
            ordererName,
            roomType: formData.roomType,
            busGroup: formData.busGroup,
            extraCharges: formCharges,
            extraDiscounts: formDiscounts,
            totalAmount: singleTotalAmount,
            ppnExempt: formPpnExempt,
            totalPaid: paymentVal,
            paymentStatus: resolvePaymentStatus(paymentVal, singleTotalAmount),
            documents: emptyDocChecklist,
            closingSourceType: formData.closingSourceType || '',
            closingSourceId: formData.closingSourceId || '',
            closingSourceName: formData.closingSourceName || '',
            leadSource: resolveLeadSource(formData),
            // Dicatat otomatis pas booking dibuat — dipakai buat log aktivitas &
            // jejak audit siapa yang bikin booking ini (BUKAN lagi buat gembok
            // akses "Tambah Peserta", itu sekarang dibuka ke semua Sales/
            // Operational, lihat canAddParticipant di atas).
            createdByUid: currentUser?.uid || '',
            createdByName: currentUser?.fullName || currentUser?.email || '',
              // Waktu Transaksi booking ikut field tanggal yang diisi staff pas
            // registrasi/DP awal (formData.paymentDate) — bukan jam submit
            // sistem, biar bisa tetap akurat kalau input booking dilakukan
            // belakangan dari tanggal transaksi aslinya.
            createdAt: resolvePaymentCreatedAt(formData.paymentDate)
          });

          await postBookingCreated({
            bookingId: newBookingRef.id, bookingCode, totalAmount: singleTotalAmount,
            date: resolvePaymentCreatedAt(formData.paymentDate), createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
            batch: bookingBatch
          });

          let payRef = null;
          const singleDpEdcMatch = findEdcMethod(formData.paymentMethod);
          const singleDpMdrAmount = singleDpEdcMatch ? computeEdcMdrAmount(paymentVal, singleDpEdcMatch.mdrPercent) : 0;
          if (paymentVal > 0) {
            payRef = doc(collection(db, 'payments_income'));
            bookingBatch.set(payRef, {
              bookingId: newBookingRef.id,
              bookingCode: bookingCode,
              jamaahName: selectedJamaah.fullName,
              packageId: selectedPkg.id,
              packageName: selectedPkg.name,
              amount: paymentVal,
              paymentMethod: formData.paymentMethod,
              paymentStage: PAYMENT_STAGES.includes(formData.paymentStage) ? formData.paymentStage : 'DP Awal',
              ...(formData.paymentMethod !== 'Saldo Deposit' ? { accountId: formData.accountId, accountName: payAccount?.name || '' } : {}),
              notes: formData.paymentNotes,
              createdAt: resolvePaymentCreatedAt(formData.paymentDate),
              mdrAmount: 0,
              mdrPercent: singleDpEdcMatch ? (Number(singleDpEdcMatch.mdrPercent) || 0) : 0,
              edcMethodId: singleDpEdcMatch ? singleDpEdcMatch.id : null,
              ...(singleDpEdcMatch ? { settlementStatus: 'pending', estimatedMdrAmount: singleDpMdrAmount } : {})
            });
            await postIncomePayment({
              paymentId: payRef.id, bookingCode, amount: paymentVal,
              mdrAmount: 0, pendingSettlement: !!singleDpEdcMatch,
              paymentMethod: formData.paymentMethod, accountId: formData.accountId, accountName: payAccount?.name || '',
              date: resolvePaymentCreatedAt(formData.paymentDate),
              createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
              batch: bookingBatch
            });
          }

          try {
            await bookingBatch.commit();
          } catch (err) {
            alert(`Gagal menyimpan booking baru: ${err.message}. Booking TIDAK tersimpan sama sekali (aman, nggak ada data setengah jalan) — coba lagi, atau lapor ke tim IT kalau terus gagal.`);
            return;
          }

          if (paymentVal > 0) {
            if (formData.paymentMethod === 'Saldo Deposit') {
              await adjustDepositBalance(ordererId, ordererName, -paymentVal, 'usage', `Bayar DP booking ${bookingCode}`, bookingCode);
            } else if (!singleDpEdcMatch) {
              await adjustAccountBalance(formData.accountId, paymentVal - singleDpMdrAmount, {
                description: `DP Booking ${bookingCode} - an. ${selectedJamaah.fullName || '-'}`,
                reference: bookingCode,
                source: 'booking_new_payment',
                date: resolvePaymentCreatedAt(formData.paymentDate),
                sourceDocId: payRef.id
              });
              await syncEdcAdminFeeExpense(payRef.id, {
                mdrAmount: singleDpMdrAmount,
                accountId: formData.accountId,
                accountName: payAccount?.name || '',
                date: resolvePaymentCreatedAt(formData.paymentDate),
                bookingCode
              });
            }
          }

          // Kuota paket udah dikurangi duluan lewat reserveQuota() di atas
          // (atomic transaction) — nggak perlu increment(-1) lagi di sini.

          logActivity({
            userId: currentUser?.uid,
            userName: currentUser?.fullName || currentUser?.email,
            userRole: currentUser?.role,
            action: 'create',
            module: 'Booking',
            targetLabel: selectedJamaah.fullName || bookingCode,
            details: `Membuat booking baru ${bookingCode} untuk ${selectedJamaah.fullName || '-'}, paket ${selectedPkg.name}.`
          });
          lastCreatedCodesRef.current = [bookingCode];
          announceClosing(1, selectedPkg, bookingCode);

        } else {
          // ===== REGISTRASI GROUP / MULTI-PAX (jadi 1 manifest, kode grup sama) =====
          // paxList udah lengkap & final dari hasil resolusi Daftar Peserta di
          // atas (semua entry, termasuk Pax 1) — nggak perlu disusun ulang di sini.
          const groupBookingCode = await generateUniqueBookingCode('GRP');

          // Bagi rata setoran awal ke semua pax (sisa pembagian masuk ke pax pertama)
          const baseShare = Math.floor(paymentVal / paxCount);
          const remainder = paymentVal - (baseShare * paxCount);
          // EDC: potongan MDR dihitung sekali dari total DP awal grup, dibagi
          // rata ke tiap pax pakai pola bagi-rata yang sama kayak baseShare.
          const groupDpEdcMatch = findEdcMethod(formData.paymentMethod);
          const groupDpMdrAmount = groupDpEdcMatch ? computeEdcMdrAmount(paymentVal, groupDpEdcMatch.mdrPercent) : 0;
          const groupDpMdrBaseShare = Math.floor(groupDpMdrAmount / paxCount);
          const groupDpMdrRemainder = groupDpMdrAmount - (groupDpMdrBaseShare * paxCount);
          // Tandai seluruh dokumen payments_income hasil split DP awal grup ini
          // dgn groupTransactionId yang sama, biar bisa digabung balik jadi 1
          // baris transaksi pas ditampilkan di modal Riwayat Pembayaran.
          const groupTransactionId = `gtx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

          // Biaya tambahan (visa, tipping) & diskon flat per kode booking
          // rombongan ini — dibagi rata ke semua pax (sisa ke pax pertama),
          // pola sama persis dgn pembagian setoran awal di atas.
          const chargeSharesPerItem = formCharges.map(c => splitFlatAmount(Number(c.amount) || 0, paxCount));
          const discountSharesPerItem = formDiscounts.map(d => splitFlatAmount(Number(d.amount) || 0, paxCount));

          // SATU batch buat SELURUH grup (semua booking + jurnal
          // `booking_created` + setoran DP + jurnal `income_payment`-nya) —
          // atomik: kalau ada 1 aja yang gagal (misal jurnal nggak balance),
          // SEMUA pax di grup ini otomatis ikut GAGAL tersimpan, bukan
          // nyangkut setengah (sebagian pax kesimpen, sebagian nggak, jurnal
          // sebagian bolong) kayak yang bisa kejadian di pola lama. Lihat
          // catatan panjang di journal.js.
          const groupBatch = writeBatch(db);

          // DPP tiap pax dulu, lalu PPN dihitung SEKALI atas total grup dan
          // dibagi ke tiap pax (splitGroupPPN) — biar total tagihan grup ==
          // DPP grup + PPN grup, nggak selisih Rp1 karena pembulatan per pax.
          const paxDppList = paxList.map((_, i) =>
            price
            + formCharges.reduce((acc, c, idx) => acc + (chargeSharesPerItem[idx][i] || 0), 0)
            - formDiscounts.reduce((acc, d, idx) => acc + (discountSharesPerItem[idx][i] || 0), 0));
          const paxPpnList = splitGroupPPN(paxDppList, formPpnExempt);

          for (let i = 0; i < paxList.length; i++) {
            const pax = paxList[i];
            const paxShare = baseShare + (i === 0 ? remainder : 0);
            const bookingCode = `${groupBookingCode}-${i + 1}`;
            const paxCharges = formCharges.map((c, idx) => ({ id: c.id, name: c.name, notes: c.notes || '', amount: chargeSharesPerItem[idx][i] || 0 }));
            const paxDiscounts = formDiscounts.map((d, idx) => ({ id: d.id, name: d.name, notes: d.notes || '', amount: discountSharesPerItem[idx][i] || 0 }));
            const paxChargeTotal = paxCharges.reduce((acc, c) => acc + c.amount, 0);
            const paxDiscountTotal = paxDiscounts.reduce((acc, d) => acc + d.amount, 0);
            const paxTotalAmount = (price + paxChargeTotal - paxDiscountTotal) + paxPpnList[i]; // + porsi PPN grup 1,1%

            const newBookingRef = doc(collection(db, 'bookings'));
            groupBatch.set(newBookingRef, {
              bookingCode,
              groupBookingCode,
              groupPaxIndex: i + 1,
              groupTotalPax: paxCount,
              packageId: selectedPkg.id,
              packageName: selectedPkg.name,
              packageCode: selectedPkg.code,
              departureDate: selectedPkg.departureDate,
              jamaahId: pax.jamaahId,
              jamaahName: pax.jamaahName,
              passportNumber: pax.passportNumber,
              // Semua pax dalam satu grup berbagi Pemesan yang sama — Pemesan
              // cuma metadata, bukan entry pax.
              ordererId,
              ordererName,
              roomType: formData.roomType,
              busGroup: formData.busGroup,
              extraCharges: paxCharges,
              extraDiscounts: paxDiscounts,
              totalAmount: paxTotalAmount,
              ppnExempt: formPpnExempt,
              totalPaid: paxShare,
              paymentStatus: resolvePaymentStatus(paxShare, paxTotalAmount),
              documents: emptyDocChecklist,
              // Sumber Closing sama buat semua pax dalam grup ini (1 closing =
              // 1 pemesanan, bukan per pax) — nominal komisi TC ditulis apa
              // adanya di tiap pax (BUKAN dibagi rata), dedup-nya nanti
              // dilakukan per groupBookingCode pas ngitung akumulasi komisi.
              closingSourceType: formData.closingSourceType || '',
              closingSourceId: formData.closingSourceId || '',
              closingSourceName: formData.closingSourceName || '',
              leadSource: resolveLeadSource(formData),
              // Sama kayak alur 1 pax — jejak audit siapa yang bikin booking ini.
              createdByUid: currentUser?.uid || '',
              createdByName: currentUser?.fullName || currentUser?.email || '',
                  // Sama kayak alur 1 pax — Waktu Transaksi ikut field tanggal
              // yang diisi staff, bukan jam submit sistem.
              createdAt: resolvePaymentCreatedAt(formData.paymentDate)
            });

            await postBookingCreated({
              bookingId: newBookingRef.id, bookingCode, totalAmount: paxTotalAmount,
              date: resolvePaymentCreatedAt(formData.paymentDate), createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
              batch: groupBatch
            });

            if (paxShare > 0) {
              const paxMdrShare = groupDpMdrAmount > 0 ? (groupDpMdrBaseShare + (i === 0 ? groupDpMdrRemainder : 0)) : 0;
              const groupNewPayRef = doc(collection(db, 'payments_income'));
              groupBatch.set(groupNewPayRef, {
                bookingId: newBookingRef.id,
                bookingCode,
                jamaahName: pax.jamaahName,
                packageId: selectedPkg.id,
                packageName: selectedPkg.name,
                amount: paxShare,
                paymentMethod: formData.paymentMethod,
                paymentStage: PAYMENT_STAGES.includes(formData.paymentStage) ? formData.paymentStage : 'DP Awal',
                ...(formData.paymentMethod !== 'Saldo Deposit' ? { accountId: formData.accountId, accountName: payAccount?.name || '' } : {}),
                notes: `${formData.paymentNotes} (Grup ${groupBookingCode}, ${paxCount} pax)`,
                createdAt: resolvePaymentCreatedAt(formData.paymentDate),
                groupTransactionId,
                mdrAmount: 0,
                mdrPercent: groupDpEdcMatch ? (Number(groupDpEdcMatch.mdrPercent) || 0) : 0,
                edcMethodId: groupDpEdcMatch ? groupDpEdcMatch.id : null,
                ...(groupDpEdcMatch ? { settlementStatus: 'pending', estimatedMdrAmount: paxMdrShare } : {})
              });
              await postIncomePayment({
                paymentId: groupNewPayRef.id, bookingCode, amount: paxShare,
                mdrAmount: 0, pendingSettlement: !!groupDpEdcMatch,
                paymentMethod: formData.paymentMethod, accountId: formData.accountId, accountName: payAccount?.name || '',
                date: resolvePaymentCreatedAt(formData.paymentDate),
                createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
                batch: groupBatch
              });
            }
          }

          try {
            await groupBatch.commit();
          } catch (err) {
            alert(`Gagal menyimpan booking grup baru: ${err.message}. SELURUH grup TIDAK tersimpan sama sekali (aman, nggak ada pax yang nyangkut setengah jalan) — coba lagi, atau lapor ke tim IT kalau terus gagal.`);
            return;
          }

          // Mutasi Kas/Bank dicatat SATU KALI per transaksi DP awal grup ini
          // (bukan per pecahan pax) — biar "Riwayat Mutasi" persis sama
          // jumlah uang yang beneran masuk ke rekening, gampang direkonsiliasi
          // sama mutasi bank aslinya. Rincian per-peserta tetap ada di
          // payments_income, dicari lewat groupTransactionId yang sama —
          // dipakai juga pas transaksinya dihapus (handleDeleteMergedGroupPayment).
          if (formData.paymentMethod !== 'Saldo Deposit' && paymentVal > 0 && !groupDpEdcMatch) {
            await adjustAccountBalance(formData.accountId, paymentVal - groupDpMdrAmount, {
              description: `DP Booking Grup ${groupBookingCode} (${paxCount} peserta)`,
              reference: groupBookingCode,
              source: 'booking_group_new_payment',
              date: resolvePaymentCreatedAt(formData.paymentDate),
              sourceDocId: groupTransactionId
            });
            await syncEdcAdminFeeExpense(groupTransactionId, {
              mdrAmount: groupDpMdrAmount,
              accountId: formData.accountId,
              accountName: payAccount?.name || '',
              date: resolvePaymentCreatedAt(formData.paymentDate),
              bookingCode: groupBookingCode
            });
          }

          if (formData.paymentMethod === 'Saldo Deposit' && paymentVal > 0) {
            await adjustDepositBalance(ordererId, ordererName, -paymentVal, 'usage', `Bayar DP booking grup ${groupBookingCode}`, groupBookingCode);
          }

          // Kuota paket udah dikurangi duluan lewat reserveQuota() di atas
          // (atomic transaction) — nggak perlu increment(-paxCount) lagi di sini.

          logActivity({
            userId: currentUser?.uid,
            userName: currentUser?.fullName || currentUser?.email,
            userRole: currentUser?.role,
            action: 'create',
            module: 'Booking',
            targetLabel: groupBookingCode,
            details: `Membuat booking grup baru ${groupBookingCode} (${paxCount} peserta), paket ${selectedPkg.name}.`
          });
          lastCreatedCodesRef.current = [groupBookingCode];
          announceClosing(paxCount, selectedPkg, groupBookingCode);
        }
      }

      if (!editingBookingId && crmRequestRef.current) finalizeCrmRequest();
      setShowModal(false);
      fetchData();
    } catch (err) {
      alert("Gagal memproses booking: " + err.message);
    }
    } finally {
      setIsSavingBooking(false);
    }
  };

  const filteredBookings = bookings
    .filter(b => {
      const status = b.status || 'active';
      if (viewFilter === 'active') return status === 'active';
      if (viewFilter === 'cancelled') return status === 'cancelled';
      if (viewFilter === 'rescheduled') return status === 'rescheduled';
      return true; // 'all'
    })
    .filter(b =>
      (b.jamaahName && b.jamaahName.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (b.packageName && b.packageName.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (b.bookingCode && b.bookingCode.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (b.groupBookingCode && b.groupBookingCode.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (b.ordererName && b.ordererName.toLowerCase().includes(searchTerm.toLowerCase()))
    )
    .filter(b => {
      if (dueDateFilter === 'all') return true;
      // Booking yang udah lunas/batal/reschedule nggak punya due date yang
      // relevan lagi (sama kayak renderDueDates di tabel).
      if (b.status === 'cancelled' || b.status === 'rescheduled' || b.paymentStatus === 'Full Payment') return false;
      const dueDP2 = getDueDateDP2(b);
      const duePelunasan = getDueDatePelunasan(b);
      const soonThreshold = shiftDateByDays(new Date().toISOString().slice(0, 10), DUE_SOON_DAYS);
      if (dueDateFilter === 'overdue_dp2') return dueDP2 && isOverdue(dueDP2);
      if (dueDateFilter === 'overdue_pelunasan') return duePelunasan && isOverdue(duePelunasan);
      if (dueDateFilter === 'overdue_any') return (dueDP2 && isOverdue(dueDP2)) || (duePelunasan && isOverdue(duePelunasan));
      if (dueDateFilter === 'upcoming_dp2') return dueDP2 && !isOverdue(dueDP2) && dueDP2 <= soonThreshold;
      if (dueDateFilter === 'upcoming_pelunasan') return duePelunasan && !isOverdue(duePelunasan) && duePelunasan <= soonThreshold;
      return true;
    })
    .filter(b => (packageFilter === 'all' || b.packageId === packageFilter) && docMatches(b, docFilterKey, docFilterState));
  const totalInView = bookings.filter(b => viewFilter === 'all' || (b.status || 'active') === viewFilter).length;

  // Ringkasan angka di atas daftar (hanya booking aktif). Logika "lewat jatuh tempo" sama persis dengan filter di atas.
  const bookingStats = (() => {
    const active = bookings.filter(b => (b.status || 'active') === 'active');
    const groupOf = (b) => b.groupBookingCode || b.bookingCode;
    const groups = new Set(active.map(groupOf));
    const overdueGroups = new Set(active.filter(b => {
      if (b.paymentStatus === 'Full Payment') return false;
      const d2 = getDueDateDP2(b); const dp = getDueDatePelunasan(b);
      return (d2 && isOverdue(d2)) || (dp && isOverdue(dp));
    }).map(groupOf));
    const totalAmount = active.reduce((a, b) => a + (Number(b.totalAmount) || 0), 0);
    const totalPaid = active.reduce((a, b) => a + (Number(b.totalPaid) || 0), 0);
    const outstanding = active.reduce((a, b) => a + Math.max(0, (Number(b.totalAmount) || 0) - (Number(b.totalPaid) || 0)), 0);
    return { groups: groups.size, pax: active.length, totalAmount, totalPaid, outstanding, overdue: overdueGroups.size };
  })();
  const rpShort = (n) => {
    const v = Number(n) || 0;
    if (Math.abs(v) >= 1e9) return `Rp ${(v / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
    if (Math.abs(v) >= 1e6) return `Rp ${(v / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
    return `Rp ${v.toLocaleString('id-ID')}`;
  };

  // ============ RINGKASAN GRUP UNTUK TAMPILAN DEFAULT BOOKING & MANIFEST ============
  // Kelompokkan booking berdasarkan groupBookingCode; booking single-pax (tanpa
  // groupBookingCode) diperlakukan sebagai grup isi 1 orang sendiri.
  const groupedBookingSummary = (() => {
    const map = {};
    filteredBookings.forEach(b => {
      const code = b.groupBookingCode || b.bookingCode;
      if (!map[code]) map[code] = [];
      map[code].push(b);
    });

    return Object.entries(map).map(([code, items]) => {
      const primary = items[0];
      const totalAmount = items.reduce((acc, i) => acc + (Number(i.totalAmount) || 0), 0);
      const totalPaid = items.reduce((acc, i) => acc + (Number(i.totalPaid) || 0), 0);
      const percentBayar = totalAmount > 0 ? (totalPaid / totalAmount) * 100 : 0;

      // Waktu Transaksi grup = createdAt paling awal di antara pax-pax dalam grup
      const earliestCreatedAt = items.reduce((earliest, i) => {
        if (!i.createdAt) return earliest;
        if (!earliest) return i.createdAt;
        return new Date(i.createdAt) < new Date(earliest) ? i.createdAt : earliest;
      }, null);

      return { code, items, primary, paxCount: items.length, totalAmount, totalPaid, percentBayar, earliestCreatedAt };
    }).sort((a, b) => new Date(b.earliestCreatedAt || 0) - new Date(a.earliestCreatedAt || 0));
  })();

  // Paginasi: hanya potongan halaman aktif yang dirender (tabel desktop + kartu HP)
  const pageCount = Math.max(1, Math.ceil(groupedBookingSummary.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const pagedGroups = groupedBookingSummary.slice((safePage - 1) * pageSize, safePage * pageSize);

  // Daftar booking per-pax (tampilan detail lama) untuk grup yang lagi dibuka
  const activeGroupBookings = activeGroupCode
    ? filteredBookings.filter(b => (b.groupBookingCode || b.bookingCode) === activeGroupCode)
    : [];

  // Objek "group" ad-hoc buat grup yang lagi dibuka di tampilan detail — bentuknya
  // disamain kayak entry groupedBookingSummary (code/items/primary/paxCount) biar
  // ke-5 handler aksi level grup bisa dipakai dari header manapun (ringkasan / detail).
  const activeGroupSummary = {
    code: activeGroupCode,
    items: activeGroupBookings,
    primary: activeGroupBookings[0] || {},
    paxCount: activeGroupBookings.length
  };
  // Subset pax yang statusnya masih aktif di grup yang lagi dibuka — dipakai buat
  // nentuin kapan tombol Reschedule/Batalkan Grup muncul & buat kuota math-nya.
  const activeGroupItems = activeGroupBookings.filter(b => (b.status || 'active') === 'active');

  // Dikelompokkan per rombongan (kode booking), lalu urut pax di dalam rombongan
  const roomingBookingsForPackage = bookings.filter(
    b => b.packageId === roomingPackageId && (b.status || 'active') === 'active'
  ).sort((a, b) => {
    const ca = String(a.groupBookingCode || a.bookingCode || '');
    const cb = String(b.groupBookingCode || b.bookingCode || '');
    if (ca !== cb) return ca.localeCompare(cb);
    return (Number(a.groupPaxIndex) || 0) - (Number(b.groupPaxIndex) || 0);
  });
  const roomingPackage = packagesList.find(p => p.id === roomingPackageId);
  // Nama TC (Sumber Closing) buat kolom TC di tab Manifest. Peserta yang nggak nyimpen sumber
  // closing-nya sendiri (mis. ditambah belakangan di grup) meminjam dari peserta lain di grup yang sama.
  const manifestTcName = (b) => {
    if (b.isTL) return '';
    const src = b.closingSourceName
      ? b
      : (b.groupBookingCode ? bookings.find(x => x.groupBookingCode === b.groupBookingCode && x.closingSourceName) : null);
    if (!src) return '';
    return src.closingSourceName + (src.closingSourceType === 'partner' ? ' (Mitra)' : '');
  };

  // Form Batalkan: peserta yang dicentang ikut dibatalkan dalam satu proses.
  const cancelSelection = (showActionModal && selectedBookingForAction) ? getCancelSelection() : [];
  const cancelSelectionPaid = cancelSelection.reduce((acc, x) => acc + (Number(x.totalPaid) || 0), 0);
  const cancelAllMates = selectedBookingForAction ? getGroupMatesForCancel(selectedBookingForAction) : [];
  const cancelRemainingMates = cancelAllMates.filter(m => !(cancelForm.extraIds || []).includes(m.id));
  const toggleCancelExtra = (id) => {
    const cur = cancelForm.extraIds || [];
    const next = cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id];
    const sel = [selectedBookingForAction, ...cancelAllMates.filter(m => next.includes(m.id))];
    const paid = sel.reduce((acc, x) => acc + (Number(x?.totalPaid) || 0), 0);
    const remaining = cancelAllMates.length - next.length;
    const method = cancelForm.refundMethod === TRANSFER_TO_GROUP_METHOD && remaining === 0 ? 'Transfer Bank' : cancelForm.refundMethod;
    setCancelForm({ ...cancelForm, extraIds: next, refundMethod: method, refundAmount: method === 'No Refund' ? 0 : paid });
  };

  // Baris manifest: Tour Leader selalu paling atas, lalu jamaah (urut rombongan).
  const manifestRows = [
    ...((roomingPackage?.tourLeaders || []).map(t => {
      const jm = jamaahList.find(x => x.id === t.jamaahId);
      return { id: `tl_${t.jamaahId}`, isTL: true, jamaahId: t.jamaahId, jamaahName: jm?.fullName || t.name, roomType: '', roomLabel: t.roomLabel || '', note: t.note || '', note2: t.note2 || '', manifestChecked: t.checked === true, manifestCheckedBy: t.checkedBy || '', manifestCheckedAt: t.checkedAt || '' };
    })),
    ...roomingBookingsForPackage,
  ];

  const bulkFeedbackBookings = bookings.filter(
    b => b.packageId === bulkFeedbackPackageId && (b.status || 'active') === 'active'
  );

  // Badge status booking — dipakai di ringkasan grup maupun tabel detail per-pax,
  // reuse logic/label/warna yang sama persis (Aktif = Lunas/DP, Dibatalkan, Reschedule).
  const renderStatusBadge = (item) => {
    if (item.status === 'cancelled') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-rose-500/10 text-rose-500 border border-rose-500/20 rounded-full font-semibold whitespace-nowrap">
          <Ban className="w-3 h-3" /> Dibatalkan
        </span>
      );
    }
    if (item.status === 'rescheduled') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-500/10 text-blue-500 border border-blue-500/20 rounded-full font-semibold whitespace-nowrap">
          <RotateCcw className="w-3 h-3" /> Reschedule
        </span>
      );
    }
    if (item.paymentStatus === 'Full Payment') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 rounded-full font-semibold whitespace-nowrap">
          <CheckCircle className="w-3 h-3" /> Lunas
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-500/10 text-amber-500 border border-amber-500/20 rounded-full font-semibold whitespace-nowrap">
        <Clock className="w-3 h-3" /> DP / Cicilan
      </span>
    );
  };

  // Due date pembayaran — dipakai di tabel dashboard & invoice. Cuma
  // relevan selama status masih aktif & belum lunas (booking yang udah
  // lunas/batal/reschedule nggak perlu diingetin lagi).
  // - Due Date DP 2: H+30 dari DP pertama (createdAt booking).
  // - Due Date Pelunasan: H-40 sebelum tanggal keberangkatan.
  const renderDueDates = (item) => {
    if (item.status === 'cancelled' || item.status === 'rescheduled' || item.paymentStatus === 'Full Payment') return null;
    const dueDP2 = getDueDateDP2(item);
    const duePelunasan = getDueDatePelunasan(item);
    return (
      <div className="mt-1 space-y-0.5">
        {dueDP2 && (
          <div className={`text-[0.6875rem] ${isOverdue(dueDP2) ? 'text-rose-500 font-semibold' : 'text-slate-400'}`}>
            Jatuh Tempo DP 2: {formatDateDDMMYYYY(dueDP2)}{isOverdue(dueDP2) ? ' — lewat!' : ''}
          </div>
        )}
        {duePelunasan && (
          <div className={`text-[0.6875rem] ${isOverdue(duePelunasan) ? 'text-rose-500 font-semibold' : 'text-slate-400'}`}>
            Jatuh Tempo Pelunasan: {formatDateDDMMYYYY(duePelunasan)}{isOverdue(duePelunasan) ? ' — lewat!' : ''}
          </div>
        )}
      </div>
    );
  };

  // ===== Tampilan form booking (drawer) =====
  const secCard = `rounded-2xl border p-4 space-y-3.5 ${isDark ? 'border-slate-800 bg-slate-950/40' : 'border-slate-200 bg-slate-50/70'}`;
  const subCard = `rounded-xl border p-3 space-y-2.5 ${isDark ? 'border-slate-800 bg-slate-900/70' : 'border-slate-200 bg-white'}`;
  const secTitle = `flex items-center gap-1.5 text-[0.6875rem] font-semibold uppercase tracking-wider ${isDark ? 'text-brand-300' : 'text-brand-700'}`;
  const inputCx = 'border rounded-lg p-2.5 text-sm outline-none transition-colors focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30';

  // Ringkasan tagihan booking baru (dipakai kartu ringkasan di form dan total di footer, satu sumber hitungan).
  const bookingPreview = (() => {
    if (editingBookingId || !formData.packageId) return null;
    const pkgPreview = packagesList.find(p => p.id === formData.packageId);
    if (!pkgPreview) return null;
    const unitPrice = basePriceForRoom(pkgPreview, formData.roomType);
    const previewPpnExempt = isPpnExemptType(pkgPreview);
    const packageTotal = unitPrice * (formData.paxCount || 1);
    const extraNet = (formData.extraCharges || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
      - (formData.extraDiscounts || []).reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
    const { ppn, total } = addPPN(packageTotal + extraNet, previewPpnExempt);
    return { unitPrice, packageTotal, extraNet, ppn, total, ppnExempt: previewPpnExempt };
  })();

  const bookingFooter = (
    <div>
      {confirmDiscardBk && (
        <div role="alert" className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${isDark ? 'border-amber-500/30 bg-amber-500/10 text-amber-300' : 'border-amber-300 bg-amber-50 text-amber-800'}`}>
          <span className="font-medium">Buang perubahan yang belum disimpan?</span>
          <span className="flex items-center gap-2">
            <button type="button" onClick={() => setConfirmDiscardBk(false)} className="rounded-md px-2 py-1 font-medium underline-offset-2 hover:underline">Lanjut mengisi</button>
            <button type="button" onClick={() => { setConfirmDiscardBk(false); setShowModal(false); }} className="rounded-md bg-rose-600 px-2.5 py-1 font-semibold text-white hover:bg-rose-500">Buang</button>
          </span>
        </div>
      )}
      <div className="flex items-center gap-3">
        {bookingPreview && (
          <div className="min-w-0 mr-auto">
            <p className={`text-[0.6875rem] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>Total tagihan (+PPN)</p>
            <p className={`truncate text-base font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>Rp {bookingPreview.total.toLocaleString('id-ID')}</p>
          </div>
        )}
        <div className="ml-auto flex items-center gap-2">
          <button type="button" onClick={requestCloseBooking} disabled={isSavingBooking} className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-60 ${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
            Batal
          </button>
          <button type="submit" form="booking-form" disabled={isSavingBooking} title="Ctrl + Enter" className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-5 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-60">
            {isSavingBooking ? 'Memproses...' : (editingBookingId ? 'Simpan Perubahan' : 'Proses Booking')}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className={`flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 ${styles.cardBg} p-6 rounded-xl border`}>
        <div>
          <h3 className={`text-xl font-bold ${styles.textTitle} flex items-center gap-2`}>
            <BookOpen className="w-5 h-5 text-emerald-500" /> Booking & Manifest Group
          </h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>Plotting jamaah, kelengkapan berkas/dokumen, dan setoran pembayaran.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => { setShowRoomingModal(true); }}
            className={`flex items-center gap-2 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} px-4 py-2 rounded-lg text-sm font-medium transition-all`}
          >
            <DoorOpen className="w-4 h-4" /> Rooming List
          </button>
          <button
            onClick={() => { setBulkFeedbackPackageId(''); setSentFeedbackIds([]); setShowBulkFeedbackModal(true); }}
            className={`flex items-center gap-2 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} px-4 py-2 rounded-lg text-sm font-medium transition-all`}
          >
            <Star className="w-4 h-4" /> Kirim Feedback Massal
          </button>
          <CrmOrdersPanel isDark={isDark} onProcess={handleOpenFromCrm} onProcessPayment={handleOpenPaymentFromCrm} refreshToken={crmRefresh} />
          <button
            onClick={handleOpenAddModal}
            className="flex items-center gap-2 bg-brand-600 hover:bg-brand-500 text-white px-4 py-2 rounded-lg text-sm font-medium transition-all shadow-lg"
          >
            <Plus className="w-4 h-4" /> Tambah Booking Baru
          </button>
        </div>
      </div>

      {!activeGroupCode && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Ringkasan booking">
          {[
            { key: 'groups', label: 'Booking aktif', value: loading ? '—' : bookingStats.groups.toLocaleString('id-ID'), sub: loading ? ' ' : `${bookingStats.pax.toLocaleString('id-ID')} peserta`, tone: 'brand', onClick: () => { setViewFilter('active'); setDueDateFilter('all'); }, active: viewFilter === 'active' && dueDateFilter === 'all' },
            { key: 'total', label: 'Total tagihan', value: loading ? '—' : rpShort(bookingStats.totalAmount), sub: loading ? ' ' : `Terbayar ${rpShort(bookingStats.totalPaid)}`, title: `Rp ${bookingStats.totalAmount.toLocaleString('id-ID')}`, tone: 'slate' },
            { key: 'out', label: 'Sisa tagihan', value: loading ? '—' : rpShort(bookingStats.outstanding), sub: loading ? ' ' : (bookingStats.totalAmount > 0 ? `${Math.round((bookingStats.totalPaid / bookingStats.totalAmount) * 100)}% sudah dibayar` : 'Belum ada tagihan'), title: `Rp ${bookingStats.outstanding.toLocaleString('id-ID')}`, tone: 'amber' },
            { key: 'overdue', label: 'Lewat jatuh tempo', value: loading ? '—' : bookingStats.overdue.toLocaleString('id-ID'), sub: bookingStats.overdue > 0 ? 'Klik untuk melihat daftarnya' : 'Semua tertib', tone: bookingStats.overdue > 0 ? 'rose' : 'emerald', onClick: () => { setViewFilter('active'); setDueDateFilter(dueDateFilter === 'overdue_any' ? 'all' : 'overdue_any'); }, active: dueDateFilter === 'overdue_any' },
          ].map(t => {
            const tones = {
              brand: isDark ? 'text-brand-300' : 'text-brand-700', slate: isDark ? 'text-white' : 'text-slate-900',
              amber: 'text-amber-500', rose: 'text-rose-500', emerald: 'text-emerald-500',
            };
            const cls = `text-left rounded-xl border px-4 py-3 transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'} ${t.onClick ? (isDark ? 'hover:border-brand-500/60 cursor-pointer' : 'hover:border-brand-400 cursor-pointer') : ''} ${t.active ? '!border-brand-500 ring-1 ring-brand-500/40' : ''}`;
            const body = (
              <>
                <p className={`text-[0.6875rem] font-medium ${styles.textSub}`}>{t.label}</p>
                <p className={`mt-0.5 truncate text-xl font-bold ${tones[t.tone]}`} title={t.title}>{t.value}</p>
                <p className={`mt-0.5 truncate text-[0.6875rem] ${styles.textSub}`}>{t.sub}</p>
              </>
            );
            return t.onClick
              ? <button key={t.key} type="button" onClick={t.onClick} aria-pressed={!!t.active} className={cls}>{body}</button>
              : <div key={t.key} className={cls}>{body}</div>;
          })}
        </div>
      )}

      <div className={`${styles.cardBg} p-4 rounded-xl border flex flex-col sm:flex-row items-stretch sm:items-center gap-3`}>
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
          <input
            type="text"
            placeholder="Cari Kode Booking, Nama Jamaah, atau Nama Paket..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className={`w-full ${styles.inputBg} pl-9 pr-4 py-2 rounded-lg text-xs focus:outline-none focus:border-brand-500`}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Filter className={`w-3.5 h-3.5 ${styles.textSub}`} />
          {[
            { key: 'active', label: 'Aktif' },
            { key: 'cancelled', label: 'Dibatalkan' },
            { key: 'rescheduled', label: 'Reschedule' },
            { key: 'all', label: 'Semua' }
          ].map(f => (
            <button
              key={f.key}
              onClick={() => setViewFilter(f.key)}
              className={`px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold transition-colors ${
                viewFilter === f.key
                  ? 'bg-brand-600 text-white'
                  : `${isDark ? 'bg-slate-800 text-slate-400 hover:bg-slate-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <Clock className={`w-3.5 h-3.5 ${styles.textSub}`} />
          <select
            value={dueDateFilter}
            onChange={e => setDueDateFilter(e.target.value)}
            className={`${styles.inputBg} px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold focus:outline-none`}
          >
            <option value="all">Semua Jatuh Tempo</option>
            <option value="overdue_any">Lewat Jatuh Tempo (DP 2 / Pelunasan)</option>
            <option value="overdue_dp2">DP 2 — Lewat Jatuh Tempo</option>
            <option value="upcoming_dp2">DP 2 — Jatuh Tempo {DUE_SOON_DAYS} Hari Lagi</option>
            <option value="overdue_pelunasan">Pelunasan — Lewat Jatuh Tempo</option>
            <option value="upcoming_pelunasan">Pelunasan — Jatuh Tempo {DUE_SOON_DAYS} Hari Lagi</option>
          </select>
        </div>
      </div>

      <BookingsFilterBar
        isDark={isDark} styles={styles} bookings={bookings} packagesList={packagesList}
        packageFilter={packageFilter} setPackageFilter={setPackageFilter}
        docKey={docFilterKey} setDocKey={setDocFilterKey} docState={docFilterState} setDocState={setDocFilterState}
        statsOpen={statsOpen} setStatsOpen={setStatsOpen} resultPax={filteredBookings.length} totalPax={totalInView}
      />
      {!activeGroupCode && statsOpen && !loading && (
        <BookingsInsightsPanel
          isDark={isDark} styles={styles} bookings={filteredBookings} packagesList={packagesList} jamaahList={jamaahList}
          onPickPackage={(id) => setPackageFilter(id)}
          onPickDoc={(k, st) => { setDocFilterKey(k); setDocFilterState(st); }}
        />
      )}

      <div id="bk-list-top" data-testid="bk-list" className={`${styles.cardBg} border rounded-xl overflow-hidden scroll-mt-4`}>
        {activeGroupCode ? (
        <>
        <div className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
          <button
            onClick={() => setActiveGroupCode(null)}
            className={`flex items-center gap-1.5 text-xs font-semibold ${isDark ? 'text-slate-300 hover:text-white' : 'text-slate-600 hover:text-slate-900'}`}
          >
            ‹ Kembali ke Ringkasan Booking
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-mono text-emerald-500 mr-1">Grup: {activeGroupCode}</span>

            {/* 5 AKSI UTAMA LEVEL GRUP — versi primer/menonjol dari aksi yang
                udah ada per-peserta di dropdown "Aksi Lainnya" tiap baris.
                Aksi per-peserta TETAP ada & TETAP jalan, ini cuma tambahan
                supaya nangani grup sekaligus nggak perlu buka baris satu-satu. */}

            {/* 1. RIWAYAT PEMBAYARAN — selalu tampil, kayak tombol Riwayat
                per-peserta yang juga nggak digembok permission. Nampilin
                transaksi setoran ASLI (udah digabung balik), bukan pecahan
                per-pax hasil split. */}
            <button
              onClick={() => handleOpenGroupHistory(activeGroupBookings)}
              className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium transition-colors`}
              title="Riwayat Pembayaran Pemesanan Ini"
            >
              <History className="w-3.5 h-3.5" /> Riwayat Pembayaran
            </button>

            {/* 2. EDIT BOOKING (GRUP) — buka modal yang sama buat Finance/Super
                Admin maupun TC/Sales, tapi isinya beda: Finance/Super Admin
                bebas edit data bersama grup (paket/harga/biaya tambahan) DAN
                nambah peserta baru ke grup manapun; TC/Sales boleh buka grup
                MANAPUN juga (nggak digembok kepemilikan lagi, lihat
                canAddParticipant) tapi cuma dikasih bagian "Tambah Peserta"
                doang (form data grup di bawahnya disembunyikan buat mereka,
                lihat modal-nya). */}
            {canEditOwnGroup(activeGroupSummary) && (
              <button
                onClick={() => handleOpenGroupEditModal(activeGroupSummary)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium transition-colors"
                title={canManageBookings ? "Edit Data Bersama Seluruh Peserta di Grup Ini" : "Tambah Peserta Baru ke Grup Ini"}
              >
                {canManageBookings ? (<><Edit className="w-3.5 h-3.5" /> Edit</>) : (<><UserPlus className="w-3.5 h-3.5" /> Tambah Peserta</>)}
              </button>
            )}

            {/* 3. RESCHEDULE (GRUP) — cuma muncul kalau masih ada pax aktif */}
            {activeGroupItems.length > 0 && canReschedule && (
              <button
                onClick={() => handleOpenGroupRescheduleModal(activeGroupSummary)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-[0.6875rem] font-medium transition-colors"
                title="Reschedule Seluruh Peserta Aktif di Grup Ini"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Reschedule Grup
              </button>
            )}

            {/* 4. BATALKAN / REFUND (GRUP) — cuma muncul kalau masih ada pax aktif */}
            {activeGroupItems.length > 0 && canManagePayments && (
              <button
                onClick={() => handleOpenGroupCancelModal(activeGroupSummary)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-[0.6875rem] font-medium transition-colors"
                title="Batalkan & Refund Seluruh Peserta Aktif di Grup Ini"
              >
                <Ban className="w-3.5 h-3.5" /> Batalkan
              </button>
            )}

            {/* 5. HAPUS BOOKING (GRUP) */}
            {canManagePayments && (
              <button
                onClick={() => handleGroupDeleteBooking(activeGroupSummary)}
                className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg text-[0.6875rem] font-medium transition-colors`}
                title="Hapus Seluruh Booking di Grup Ini"
              >
                <Trash2 className="w-3.5 h-3.5" /> Hapus
              </button>
            )}

            {/* TOMBOL CETAK — dipindah ke sini (level kode booking/grup), cetak
                sekaligus semua invoice pax dlm grup ini jadi 1 dokumen, bukan
                tombol print terpisah per baris peserta kayak sebelumnya. */}
            <button
              onClick={() => handlePrintGroupInvoices(activeGroupBookings)}
              className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium transition-colors`}
              title="Cetak Invoice Semua Peserta di Grup Ini"
            >
              <Printer className="w-3.5 h-3.5" /> Cetak Invoice
            </button>
          </div>
        </div>
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase tracking-wider border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="p-4">Kode / Jamaah</th>
                <th className="p-4">Paket & Tgl</th>
                <th className="p-4">Kamar & Bus</th>
                <th className="p-4">Kelengkapan Dokumen</th>
                <th className="p-4">Tagihan & Setor</th>
                <th className="p-4">Status Bayar</th>
                <th className="p-4 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {loading ? (
                <tr><td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>Memuat data manifest...</td></tr>
              ) : activeGroupBookings.length === 0 ? (
                <tr><td colSpan="7" className={`p-8 text-center ${styles.textSub}`}>Belum ada data booking.</td></tr>
              ) : (
                activeGroupBookings.map((item) => {
                  const docs = item.documents || {};
                  const collectedCount = REQUIRED_DOCUMENTS.filter(d => docs[d.key]).length;
                  const docPercent = Math.round((collectedCount / REQUIRED_DOCUMENTS.length) * 100);
                  const isDocComplete = collectedCount === REQUIRED_DOCUMENTS.length;
                  const umrohSt = umrohStatusOf(item);

                  return (
                    <tr key={item.id} className={`${isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'} transition-colors`}>
                      <td className={`p-4 font-semibold ${styles.textTitle}`}>
                        {item.jamaahName || '-'}
                        <span className="block text-[0.6875rem] text-emerald-500 font-mono">{item.bookingCode}</span>
                        {item.groupBookingCode && (
                          <span className={`inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded text-[0.6875rem] font-semibold ${isDark ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' : 'bg-purple-50 text-purple-600 border border-purple-200'}`}>
                            👥 Grup {item.groupPaxIndex}/{item.groupTotalPax}
                          </span>
                        )}
                      </td>
                      <td className="p-4">
                        <span className={styles.textTitle}>{item.packageName || '-'}</span>
                        <span className={`block text-[0.6875rem] ${styles.textSub}`}>
                          {formatDateDDMMYYYY(item.departureDate)}
                        </span>
                      </td>
                      <td className="p-4">
                        <span className={`inline-block ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem] mr-1`}>{item.roomType}</span>
                        <span className={`inline-block ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem]`}>{item.busGroup}</span>
                      </td>
                      
                      {/* KOLOM KELENGKAPAN DOKUMEN */}
                      <td className="p-4">
                        <button
                          onClick={() => handleOpenDocModal(item)}
                          className="group text-left p-1.5 -ml-1.5 rounded-lg hover:bg-slate-800/40 transition-all cursor-pointer"
                          title="Klik untuk kelola checklist dokumen"
                        >
                          <div className="flex items-center gap-2 mb-1">
                            <span className={`text-[0.6875rem] font-bold group-hover:underline ${isDocComplete ? 'text-emerald-500' : 'text-amber-500'}`}>
                              {collectedCount}/{REQUIRED_DOCUMENTS.length} Berkas ({docPercent}%) ↗
                            </span>
                          </div>
                          <div className={`w-28 h-1.5 ${isDark ? 'bg-slate-800' : 'bg-slate-200'} rounded-full overflow-hidden`}>
                            <div 
                              className={`h-full ${isDocComplete ? 'bg-emerald-500' : 'bg-amber-500'} transition-all`} 
                              style={{ width: `${docPercent}%` }}
                            />
                          </div>
                        </button>
                        {umrohSt && (
                          <button
                            onClick={() => setUmrohModalBooking(item)}
                            className={`mt-1 block text-[0.6875rem] font-bold hover:underline ${umrohSt.complete ? 'text-emerald-500' : 'text-amber-500'}`}
                            title={umrohSt.warnings.length ? umrohSt.warnings.join('\n') : 'Data umroh/haji lengkap'}
                          >
                            🕋 Data {isHajiType(pkgOfBooking(item)) ? 'Haji' : 'Umroh'}: {umrohSt.filled}/{umrohSt.total}{umrohSt.warnings.length ? ' ⚠' : ' ✓'} ↗
                          </button>
                        )}
                      </td>

                      <td className="p-4">
                        <div className={`font-bold ${styles.textTitle}`}>
                          Rp {item.totalAmount ? Number(item.totalAmount).toLocaleString('id-ID') : '0'}
                        </div>
                        <div className="text-[0.6875rem] font-bold text-emerald-500">
                          Setor: Rp {item.totalPaid ? Number(item.totalPaid).toLocaleString('id-ID') : '0'}
                        </div>
                      </td>
                      <td className="p-4">
                        {renderStatusBadge(item)}
                        {item.status === 'cancelled' && (
                          <div className="text-[0.6875rem] text-rose-400 mt-1">Refund: Rp {Number(item.refundAmount || 0).toLocaleString('id-ID')}</div>
                        )}
                        {item.status === 'rescheduled' && (
                          <div className="text-[0.6875rem] text-blue-400 mt-1">Ke: {item.rescheduledToBookingCode || '-'}</div>
                        )}
                        {renderDueDates(item)}
                      </td>
                      <td className="p-4 text-center">
                        <div className="flex items-center justify-center gap-1.5">
                          {/* TOMBOL RIWAYAT PEMBAYARAN - selalu tampil, paling sering dipakai */}
                          <button
                            onClick={() => handleOpenHistory(item)}
                            className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                            title="Riwayat & Setoran Pembayaran"
                          >
                            <Wallet className="w-4 h-4" />
                          </button>

                          {/* TOMBOL MAXIMIZE/MINIMIZE AKSI LAINNYA */}
                          <button
                            onClick={() => setExpandedActionsId(expandedActionsId === item.id ? null : item.id)}
                            className={`p-1.5 ${expandedActionsId === item.id ? 'bg-emerald-600 text-white' : (isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-300' : 'bg-slate-100 hover:bg-slate-200 text-slate-600')} rounded-lg transition-colors`}
                            title={expandedActionsId === item.id ? 'Sembunyikan Aksi Lainnya' : 'Tampilkan Aksi Lainnya'}
                          >
                            <MoreHorizontal className="w-4 h-4" />
                          </button>

                          {expandedActionsId === item.id && (
                            <>
                              {/* TOMBOL WHATSAPP */}
                              <button
                                onClick={() => sendWhatsAppNotification(item)}
                                className="p-1.5 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-400 hover:text-white rounded-lg transition-colors"
                                title="Kirim Konfirmasi via WhatsApp"
                              >
                                <MessageSquare className="w-4 h-4" />
                              </button>

                              {/* TOMBOL EDIT PEMBAYARAN — cetak invoice udah dipindah ke
                                  header grup (satu tombol buat semua pax), jadi slot ini
                                  diisi akses cepat buat catat/edit setoran booking INI
                                  doang (tanpa dibagi rata ke pax lain kayak tombol Setoran
                                  Grup di ringkasan). Pakai modal & handler yang sama dgn
                                  Setoran Grup, cuma "grup"-nya di-isi 1 booking ini aja. */}
                              {canManagePayments && (
                                <button
                                  onClick={() => handleOpenGroupPaymentModal({
                                    code: item.bookingCode,
                                    items: [item],
                                    primary: item,
                                    paxCount: 1
                                  })}
                                  className="p-1.5 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-500 hover:text-white rounded-lg transition-colors"
                                  title="Edit / Catat Pembayaran Booking Ini"
                                >
                                  <Wallet className="w-4 h-4" />
                                </button>
                              )}

                              {canManageBookings && (
                                <>
                                  {/* TOMBOL EDIT BOOKING (data penuh: identitas,
                                      room/bus, biaya tambahan/diskon, dst) — sekarang
                                      kebuka juga buat TC/Sales. */}
                                  <button
                                    onClick={() => handleOpenEditModal(item)}
                                    className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                                    title="Edit Booking"
                                  >
                                    <Edit className="w-4 h-4" />
                                  </button>
                                </>
                              )}

                              {(item.status || 'active') === 'active' && (
                                <>
                                  {canReschedule && (
                                    <>
                                      {/* TOMBOL RESCHEDULE */}
                                      <button
                                        onClick={() => handleOpenActionModal(item, 'reschedule')}
                                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                                        title="Reschedule ke Paket Lain"
                                      >
                                        <RotateCcw className="w-4 h-4" />
                                      </button>
                                    </>
                                  )}

                                  {canManagePayments && (
                                    <>
                                      {/* TOMBOL BATALKAN / REFUND */}
                                      <button
                                        onClick={() => handleOpenActionModal(item, 'cancel')}
                                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                                        title="Batalkan Booking & Proses Refund"
                                      >
                                        <Ban className="w-4 h-4" />
                                      </button>
                                    </>
                                  )}
                                </>
                              )}

                              {canManagePayments && (
                                <>
                                  {/* TOMBOL HAPUS BOOKING */}
                                  <button
                                    onClick={() => handleDeleteBooking(item)}
                                    className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                                    title="Hapus Booking"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* MOBILE CARD VIEW - Manifest Grup Aktif */}
        <div className="md:hidden space-y-3">
          {loading ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Memuat data manifest...</div>
          ) : activeGroupBookings.length === 0 ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada data booking.</div>
          ) : (
            activeGroupBookings.map((item) => {
              const docs = item.documents || {};
              const collectedCount = REQUIRED_DOCUMENTS.filter(d => docs[d.key]).length;
              const docPercent = Math.round((collectedCount / REQUIRED_DOCUMENTS.length) * 100);
              const isDocComplete = collectedCount === REQUIRED_DOCUMENTS.length;
              const umrohSt = umrohStatusOf(item);

              return (
                <div key={item.id} className={`${styles.innerBg} border ${styles.borderColor} rounded-xl p-3.5 text-xs`}>
                  <div className={`font-semibold ${styles.textTitle}`}>
                    {item.jamaahName || '-'}
                    <span className="block text-[0.6875rem] text-emerald-500 font-mono">{item.bookingCode}</span>
                    {item.groupBookingCode && (
                      <span className={`inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded text-[0.6875rem] font-semibold ${isDark ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' : 'bg-purple-50 text-purple-600 border border-purple-200'}`}>
                        👥 Grup {item.groupPaxIndex}/{item.groupTotalPax}
                      </span>
                    )}
                  </div>

                  <div className={`mt-2 space-y-1 ${styles.textSub}`}>
                    <div><span className="font-medium">Paket:</span> {item.packageName || '-'}</div>
                    <div><span className="font-medium">Tgl Berangkat:</span> {formatDateDDMMYYYY(item.departureDate)}</div>
                    <div><span className="font-medium">Kamar / Bus:</span> {item.roomType} / {item.busGroup}</div>
                    <div>
                      <button
                        onClick={() => handleOpenDocModal(item)}
                        className="font-medium underline"
                        title="Klik untuk kelola checklist dokumen"
                      >
                        <span className={isDocComplete ? 'text-emerald-500' : 'text-amber-500'}>
                          Dokumen: {collectedCount}/{REQUIRED_DOCUMENTS.length} ({docPercent}%) ↗
                        </span>
                      </button>
                    </div>
                    {umrohSt && (
                      <div>
                        <button onClick={() => setUmrohModalBooking(item)} className="font-medium underline">
                          <span className={umrohSt.complete ? 'text-emerald-500' : 'text-amber-500'}>
                            🕋 Data {isHajiType(pkgOfBooking(item)) ? 'Haji' : 'Umroh'}: {umrohSt.filled}/{umrohSt.total}{umrohSt.warnings.length ? ' ⚠' : ' ✓'} ↗
                          </span>
                        </button>
                      </div>
                    )}
                    <div><span className="font-medium">Tagihan:</span> Rp {item.totalAmount ? Number(item.totalAmount).toLocaleString('id-ID') : '0'}</div>
                    <div className="text-emerald-500 font-semibold"><span className="font-medium text-inherit">Setor:</span> Rp {item.totalPaid ? Number(item.totalPaid).toLocaleString('id-ID') : '0'}</div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">Status:</span> {renderStatusBadge(item)}
                    </div>
                    {item.status === 'cancelled' && (
                      <div className="text-rose-400">Refund: Rp {Number(item.refundAmount || 0).toLocaleString('id-ID')}</div>
                    )}
                    {item.status === 'rescheduled' && (
                      <div className="text-blue-400">Ke: {item.rescheduledToBookingCode || '-'}</div>
                    )}
                    <div>{renderDueDates(item)}</div>
                  </div>

                  <div className="flex flex-wrap gap-2 mt-3">
                    <button
                      onClick={() => handleOpenHistory(item)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                      title="Riwayat & Setoran Pembayaran"
                    >
                      <Wallet className="w-4 h-4" />
                    </button>

                    <button
                      onClick={() => sendWhatsAppNotification(item)}
                      className="p-1.5 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-400 hover:text-white rounded-lg transition-colors"
                      title="Kirim Konfirmasi via WhatsApp"
                    >
                      <MessageSquare className="w-4 h-4" />
                    </button>

                    {canManagePayments && (
                      <button
                        onClick={() => handleOpenGroupPaymentModal({
                          code: item.bookingCode,
                          items: [item],
                          primary: item,
                          paxCount: 1
                        })}
                        className="p-1.5 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-500 hover:text-white rounded-lg transition-colors"
                        title="Edit / Catat Pembayaran Booking Ini"
                      >
                        <Wallet className="w-4 h-4" />
                      </button>
                    )}

                    {canManageBookings && (
                      <button
                        onClick={() => handleOpenEditModal(item)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                        title="Edit Booking"
                      >
                        <Edit className="w-4 h-4" />
                      </button>
                    )}

                    {(item.status || 'active') === 'active' && canReschedule && (
                      <button
                        onClick={() => handleOpenActionModal(item, 'reschedule')}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-blue-500 rounded-lg transition-colors`}
                        title="Reschedule ke Paket Lain"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                    )}

                    {(item.status || 'active') === 'active' && canManagePayments && (
                      <button
                        onClick={() => handleOpenActionModal(item, 'cancel')}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                        title="Batalkan Booking & Proses Refund"
                      >
                        <Ban className="w-4 h-4" />
                      </button>
                    )}

                    {canManagePayments && (
                      <button
                        onClick={() => handleDeleteBooking(item)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                        title="Hapus Booking"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
        </>
        ) : (
        <>
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase tracking-wider border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="px-3 py-3.5">Kode</th>
                <th className="px-3 py-3.5">Paket Wisata</th>
                <th className="px-3 py-3.5">Pemesan</th>
                <th className="px-3 py-3.5">Closingan</th>
                <th className="px-3 py-3.5">Keberangkatan</th>
                <th className="px-3 py-3.5">Jumlah Pax</th>
                <th className="px-3 py-3.5">Waktu Transaksi</th>
                <th className="px-3 py-3.5">Status</th>
                <th className="px-3 py-3.5 text-right">Kekurangan</th>
                <th className="px-3 py-3.5">% Bayar</th>
                <th className="px-3 py-3.5 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {loading ? (
                <tr><td colSpan="11" className={`p-8 text-center ${styles.textSub}`}>Memuat data manifest...</td></tr>
              ) : groupedBookingSummary.length === 0 ? (
                <tr><td colSpan="11" className={`p-8 text-center ${styles.textSub}`}>Belum ada data booking.</td></tr>
              ) : (
                pagedGroups.map((group) => (
                  <tr
                    key={group.code}
                    onClick={() => setActiveGroupCode(group.code)}
                    className={`${isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'} transition-colors cursor-pointer`}
                  >
                    <td className="px-3 py-3.5 font-mono text-emerald-500 font-semibold whitespace-nowrap">{group.code}</td>
                    <td className={`px-3 py-3.5 ${styles.textTitle}`}>{group.primary.packageName || '-'}</td>
                    <td className={`px-3 py-3.5 ${styles.textTitle}`}>{group.primary.ordererName || '-'}</td>
                    <td className={`px-3 py-3.5 ${styles.textSub}`}>{group.primary.closingSourceName || '-'}</td>
                    <td className={`px-3 py-3.5 ${styles.textSub}`}>{formatDateDDMMYYYY(group.primary.departureDate)}</td>
                    <td className={`px-3 py-3.5 ${styles.textTitle}`}>
                      {group.paxCount} Pax
                      {(() => { const c = groupDocCounts(group.items); return c.n > 0 ? (
                        <div className="mt-0.5 whitespace-nowrap text-[0.6875rem] font-normal" data-testid="bk-group-docs">
                          <span className={c.passport === c.n ? 'text-emerald-500' : styles.textSub}>Paspor {c.passport}/{c.n}</span>
                          <span className={styles.textSub}> · </span>
                          <span className={c.ktp === c.n ? 'text-emerald-500' : styles.textSub}>KTP {c.ktp}/{c.n}</span>
                        </div>
                      ) : null; })()}
                    </td>
                    <td className={`px-3 py-3.5 ${styles.textSub}`}>{(() => { const [d, h] = String(formatDateTimeID(group.earliestCreatedAt) || '').split(', '); return (<><div className="whitespace-nowrap">{d || '-'}</div>{h && <div className="text-[0.6875rem] opacity-70">{h}</div>}</>); })()}</td>
                    <td className="px-3 py-3.5">
                      {renderStatusBadge(group.primary)}
                      {renderDueDates({ ...group.primary, createdAt: group.earliestCreatedAt, dp2Paid: groupActiveItems(group).some(i => i.dp2Paid), pelunasanPaid: groupActiveItems(group).every(i => i.pelunasanPaid) })}
                    </td>
                    <td className="px-3 py-3.5 text-right whitespace-nowrap">
                      <div className={`text-[0.6875rem] ${styles.textSub}`}>
                        Tagihan: Rp {Number(group.totalAmount || 0).toLocaleString('id-ID')}
                      </div>
                      {(() => {
                        const kekurangan = Number(group.totalAmount || 0) - Number(group.totalPaid || 0);
                        if (group.primary.status === 'cancelled' || group.primary.status === 'rescheduled') {
                          return <span className={styles.textSub}>-</span>;
                        }
                        if (kekurangan <= 0) {
                          return <span className="font-semibold text-emerald-500">Lunas</span>;
                        }
                        return <span className="font-bold text-amber-500">Rp {kekurangan.toLocaleString('id-ID')}</span>;
                      })()}
                    </td>
                    <td className={`px-3 py-3.5 font-semibold ${styles.textTitle}`}>{formatPercentID(group.percentBayar)}</td>
                    <td className="px-3 py-3.5 text-center whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {canManagePayments && (
                          <button
                            onClick={(e) => { e.stopPropagation(); handleOpenGroupPaymentModal(group); }}
                            className="inline-flex items-center justify-center p-2 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-500 hover:text-white rounded-lg transition-colors"
                            title="Catat Setoran Grup"
                          >
                            <Wallet className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {/* TOMBOL KIRIM INFO PORTAL — sekali kirim per booking/grup,
                            ke Pemesan aja (bukan ke tiap peserta). Lihat komentar
                            handleSharePortalInfo. */}
                        <button
                          onClick={(e) => { e.stopPropagation(); handleSharePortalInfo(group); }}
                          className="inline-flex items-center justify-center p-2 bg-teal-600/20 hover:bg-teal-600 text-teal-500 hover:text-white rounded-lg transition-colors"
                          title="Kirim Info Portal Jamaah ke Pemesan via WhatsApp"
                        >
                          <Link2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                        onClick={(e) => { e.stopPropagation(); setActiveGroupCode(group.code); }}
                        className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium"
                      >
                        Opsi ›
                      </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* MOBILE CARD VIEW - Ringkasan Booking (default, per grup/kode) */}
        <div className="md:hidden space-y-3">
          {loading ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Memuat data manifest...</div>
          ) : groupedBookingSummary.length === 0 ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada data booking.</div>
          ) : (
            pagedGroups.map((group) => {
              const kekurangan = Number(group.totalAmount || 0) - Number(group.totalPaid || 0);
              return (
                <div
                  key={group.code}
                  onClick={() => setActiveGroupCode(group.code)}
                  className={`${styles.innerBg} border ${styles.borderColor} rounded-xl p-3.5 text-xs cursor-pointer`}
                >
                  <div className={`font-semibold ${styles.textTitle}`}>
                    {group.primary.packageName || '-'}
                    <span className="block text-[0.6875rem] text-emerald-500 font-mono">{group.code}</span>
                  </div>

                  <div className={`mt-2 space-y-1 ${styles.textSub}`}>
                    <div><span className="font-medium">Pemesan:</span> {group.primary.ordererName || '-'}</div>
                    <div><span className="font-medium">Closingan:</span> {group.primary.closingSourceName || '-'}</div>
                    <div><span className="font-medium">Sumber Lead:</span> {group.primary.leadSource || '-'}</div>
                    <div><span className="font-medium">Keberangkatan:</span> {formatDateDDMMYYYY(group.primary.departureDate)}</div>
                    <div><span className="font-medium">Jumlah Pax:</span> {group.paxCount} Pax</div>
                    {(() => { const c = groupDocCounts(group.items); return c.n > 0 ? <div data-testid="bk-group-docs-m"><span className="font-medium">Dokumen:</span> Paspor {c.passport}/{c.n} · KTP {c.ktp}/{c.n}</div> : null; })()}
                    <div><span className="font-medium">Waktu Transaksi:</span> {formatDateTimeID(group.earliestCreatedAt)}</div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">Status:</span> {renderStatusBadge(group.primary)}
                    </div>
                    <div>{renderDueDates({ ...group.primary, createdAt: group.earliestCreatedAt, dp2Paid: groupActiveItems(group).some(i => i.dp2Paid), pelunasanPaid: groupActiveItems(group).every(i => i.pelunasanPaid) })}</div>
                    <div><span className="font-medium">Tagihan:</span> Rp {Number(group.totalAmount || 0).toLocaleString('id-ID')}</div>
                    <div>
                      <span className="font-medium">Kekurangan:</span>{' '}
                      {group.primary.status === 'cancelled' || group.primary.status === 'rescheduled' ? (
                        <span>-</span>
                      ) : kekurangan <= 0 ? (
                        <span className="font-semibold text-emerald-500">Lunas</span>
                      ) : (
                        <span className="font-bold text-amber-500">Rp {kekurangan.toLocaleString('id-ID')}</span>
                      )}
                    </div>
                    <div className={`font-semibold ${styles.textTitle}`}>% Bayar: {formatPercentID(group.percentBayar)}</div>
                  </div>

                  <div className="flex flex-wrap gap-2 mt-3">
                    {canManagePayments && (
                      <button
                        onClick={(e) => { e.stopPropagation(); handleOpenGroupPaymentModal(group); }}
                        className="p-1.5 bg-emerald-600/20 hover:bg-emerald-600 text-emerald-500 hover:text-white rounded-lg transition-colors"
                        title="Catat Setoran Grup"
                      >
                        <Wallet className="w-4 h-4" />
                      </button>
                    )}
                    {/* TOMBOL KIRIM INFO PORTAL — sekali kirim per booking/grup,
                        ke Pemesan aja (bukan ke tiap peserta). Lihat komentar
                        handleSharePortalInfo. */}
                    <button
                      onClick={(e) => { e.stopPropagation(); handleSharePortalInfo(group); }}
                      className="p-1.5 bg-teal-600/20 hover:bg-teal-600 text-teal-500 hover:text-white rounded-lg transition-colors"
                      title="Kirim Info Portal Jamaah ke Pemesan via WhatsApp"
                    >
                      <Link2 className="w-4 h-4" />
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); setActiveGroupCode(group.code); }}
                      className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium"
                    >
                      Opsi ›
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
        {!loading && (
          <BookingsPager isDark={isDark} styles={styles} page={safePage} pageCount={pageCount} pageSize={pageSize} setPageSize={setPageSize}
            total={groupedBookingSummary.length} onPage={goPage} />
        )}
        </>
        )}
      </div>

      {/* MODAL CHECKLIST MONITORING DOKUMEN JAMAAH */}
      {umrohModalBooking && (
        <UmrohDataModal
          booking={umrohModalBooking}
          pkg={pkgOfBooking(umrohModalBooking)}
          gender={genderOfBooking(umrohModalBooking)}
          candidates={bookings.filter(b => b.packageId === umrohModalBooking.packageId && (b.status || 'active') === 'active')}
          theme={theme}
          currentUser={currentUser}
          onClose={() => setUmrohModalBooking(null)}
          onSaved={(info) => {
            setBookings(prev => prev.map(b => b.id === umrohModalBooking.id ? { ...b, umrohInfo: info } : b));
            setUmrohModalBooking(null);
          }}
        />
      )}

      {showDocModal && selectedBookingForDoc && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowDocModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <FileCheck className="w-5 h-5 text-purple-500" /> Checklist Dokumen Jamaah
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Jamaah: <strong className={styles.textTitle}>{selectedBookingForDoc.jamaahName}</strong> • Kode: <span className="font-mono text-emerald-500">{selectedBookingForDoc.bookingCode}</span>
            </p>

            {docUploadError && (
              <div className="mb-3 p-2.5 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-[0.6875rem]">
                {docUploadError}
              </div>
            )}

            <div className="space-y-2.5 mb-6">
              {REQUIRED_DOCUMENTS.map((docItem) => {
                const isChecked = docChecklist[docItem.key] || false;
                // Kalau jamaah upload sendiri lewat Portal Customer ATAU
                // di-uploadin staf dari sini (tombol Upload di bawah), link
                // file-nya (ke Google Drive) kesimpen di
                // documentFiles.{key} (lihat portal/page.js &
                // handleStaffUploadDocument) — munculin link "Lihat" di sini
                // biar staf bisa langsung buka & verifikasi filenya.
                const uploadedFile = selectedBookingForDoc?.documentFiles?.[docItem.key];
                const isUploadingThis = docUploadingKey === docItem.key;
                return (
                  <div
                    key={docItem.key}
                    className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border transition-all ${
                      isChecked
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500'
                        : `${styles.innerBg} text-slate-400`
                    }`}
                  >
                    <label className="flex-1 cursor-pointer text-xs font-semibold" onClick={() => setDocChecklist({ ...docChecklist, [docItem.key]: !isChecked })}>
                      {docItem.label}
                    </label>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {uploadedFile?.url && (
                        <a
                          href={uploadedFile.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`${uploadedFile.uploadedBy === 'staff_dashboard' ? 'Di-upload staf dari Dashboard' : 'Diupload jamaah lewat Portal'} (Google Drive) • ${uploadedFile.fileName || ''}`}
                          className="flex items-center gap-1 bg-slate-950/30 hover:bg-slate-950/60 text-emerald-400 px-1.5 py-1 rounded text-[0.6875rem] font-medium"
                        >
                          <Eye className="w-3 h-3" /> Lihat
                        </a>
                      )}
                      {/* Upload dari staf — buat bantu jamaah lansia/yang nggak
                          paham buka Portal Jamaah sendiri. Staf pegang file
                          (foto/PDF dikirim jamaah lewat WA, atau hasil scan
                          dokumen fisik) lalu upload langsung dari sini. */}
                      <label
                        className={`flex items-center gap-1 px-1.5 py-1 rounded text-[0.6875rem] font-medium cursor-pointer ${
                          isUploadingThis
                            ? 'bg-slate-950/30 text-slate-500 cursor-wait'
                            : 'bg-slate-950/30 hover:bg-slate-950/60 text-sky-400'
                        }`}
                        title="Upload dokumen ini atas nama jamaah (bantu jamaah lansia/yang nggak paham Portal)"
                      >
                        {isUploadingThis ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
                        {isUploadingThis ? 'Upload...' : (uploadedFile?.url ? 'Ganti' : 'Upload')}
                        <input
                          type="file"
                          accept={ALLOWED_UPLOAD_TYPES.join(',')}
                          className="hidden"
                          disabled={isUploadingThis}
                          onClick={(e) => { e.stopPropagation(); }}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = '';
                            if (file) handleStaffUploadDocument(docItem.key, file);
                          }}
                        />
                      </label>
                      <div
                        onClick={() => setDocChecklist({ ...docChecklist, [docItem.key]: !isChecked })}
                        className={`w-5 h-5 rounded-md flex items-center justify-center border transition-all cursor-pointer ${
                          isChecked ? 'bg-emerald-500 border-emerald-500 text-white' : 'border-slate-500'
                        }`}
                      >
                        {isChecked && <Check className="w-3.5 h-3.5 stroke-[3]" />}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={`pt-4 flex justify-between items-center border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <span className="text-[0.6875rem] text-slate-400 flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5 text-amber-500" /> Upload otomatis centang & simpan. Centang manual masih perlu tombol Simpan.
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowDocModal(false)}
                  className={`px-3.5 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs`}
                >
                  Batal
                </button>
                <button
                  onClick={handleSaveDocChecklist}
                  className="px-4 py-2 bg-emerald-600 text-white rounded-lg text-xs font-medium"
                >
                  Simpan Status Dokumen
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* DRAWER FORM BOOKING — geser dari kanan (dulu modal tengah) */}
      <Drawer
        open={showModal}
        onClose={requestCloseBooking}
        isDark={isDark}
        width="xl"
        icon={<BookOpen className="h-5 w-5" />}
        title={editingBookingId ? 'Edit Booking & Tambah Setoran' : 'Registrasi Booking Baru'}
        subtitle={editingBookingId ? 'Ubah data booking dan/atau catat setoran tambahan.' : 'Pilih paket, isi pemesan dan peserta, lalu catat setoran awal bila ada.'}
        footer={bookingFooter}
      >
        <form
          id="booking-form"
          onSubmit={handleSubmit}
          onKeyDown={(e) => {
            // Enter di kolom isian TIDAK boleh mengirim form (ini form uang: booking + setoran). Kirim lewat tombol
            // atau Ctrl/Cmd + Enter.
            if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
              e.preventDefault();
              if (e.ctrlKey || e.metaKey) { e.target.blur(); setTimeout(() => document.getElementById('booking-form')?.requestSubmit(), 0); }
            }
          }}
          className={`space-y-4 px-5 py-5 text-xs ${styles.textSub}`}
        >
              {crmRequest && !editingBookingId && (
                <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sky-500" data-testid="crm-form-banner">
                  <p className="font-semibold">Order dari CRM — {crmRequest.customerName || crmRequest.participants?.[0]?.fullName} <span className="font-normal opacity-80">(oleh {crmRequest.crmUserName || 'CRM'})</span></p>
                  {crmRequest.editCount > 0 && <p className="font-semibold" data-testid="crm-form-edited">Order ini sudah diedit CRM{crmRequest.editedByName ? ` oleh ${crmRequest.editedByName}` : ''} — data di bawah adalah versi terbaru.</p>}
                  <p>Semua yang diisi tim CRM sudah masuk ke form ini: paket, kamar, peserta{crmRequest.participants?.some(p => p.nik || p.passportNumber || p.birthDate) ? ', NIK/paspor/tanggal lahir' : ''}, sumber lead{crmRequest.closingTcId ? ', TC closing' : ''}{crmRequest.payment ? ', setoran' : ''}{(crmRequest.extraCharges?.length || crmRequest.extraDiscounts?.length) ? ', biaya/potongan' : ''}. Periksa sekilas{crmRequest.payment && !crmRequest.payment.accountId ? ', pilih akun Kas/Bank penerima setoran' : ''}, lalu simpan. Order CRM otomatis ditandai selesai setelah booking tersimpan.</p>
                  {crmRequest.notes && <p className="mt-1">Catatan CRM: {crmRequest.notes}</p>}
                  {crmRequest.payment?.proofFileId && <p className="mt-1"><button type="button" onClick={() => openCrmProof(crmRequest.payment.proofFileId).catch(err => alert(err.message))} className="underline font-semibold" data-testid="crm-form-proof">Lihat bukti transfer dari CRM</button></p>}
                </div>
              )}
              <div>
                <label className="block mb-1 font-medium">Pilih Paket Travel</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} ${inputCx} ${editingBookingId ? 'opacity-60 cursor-not-allowed' : ''}`}
                  placeholder="-- Pilih Program Keberangkatan --"
                  disabled={!!editingBookingId}
                  value={formData.packageId}
                  onChange={(val) => setFormData({ ...formData, packageId: val })}
                  options={packagesList.map(p => ({
                    value: p.id,
                    label: `${p.name} (${p.code})`,
                    sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)} • Sisa Seat: ${p.quotaRemaining ?? p.quotaTotal}`,
                  }))}
                />
                {editingBookingId && (
                  <p className="text-[0.6875rem] mt-1 text-amber-500">
                    Paket nggak bisa diganti lewat Edit Booking (biar kuota paket lama/baru selalu ke-update bener). Kalau jamaah ini mau pindah ke paket keberangkatan lain, pakai tombol "Reschedule" (Finance/Super Admin).
                  </p>
                )}
              </div>

              {/* PEMESAN (ORDERER) — siapa yang melakukan pemesanan, belum tentu ikut
                  berangkat. Integrasi ke Data Master Jamaah, pola UX-nya sama persis
                  dengan Daftar Peserta di bawah: pilih existing atau Tambah Baru. */}
              <div>
                <label className="block mb-1 font-medium">Pemesan (Yang Melakukan Pemesanan)</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} ${inputCx}`}
                  placeholder="-- Pilih Data Master Jamaah --"
                  value={formData.ordererId}
                  onChange={(val) => setFormData({ ...formData, ordererId: val })}
                  pinnedOptions={[{ value: '__new__', label: '➕ Tambah Pemesan Baru (Belum Terdaftar)' }]}
                  options={jamaahList.map(j => ({
                    value: j.id,
                    label: j.fullName,
                    sublabel: `${j.customerCode || 'CST'} - Paspor: ${j.passportNumber || 'Belum Ada'}`,
                  }))}
                />
                <p className="text-[0.6875rem] mt-1 opacity-70">
                  Pemesan bukan otomatis peserta. Kalau Pemesan juga ikut berangkat, pilih/ketik lagi namanya di bagian Peserta di bawah.
                </p>
              </div>

              {formData.ordererId === '__new__' && (
                <div className={`${subCard}`}>
                  <p className={secTitle}>Data Pemesan Baru</p>
                  <input
                    type="text" required
                    placeholder="Nama Lengkap (wajib)"
                    className={`w-full ${styles.inputBg} ${inputCx}`}
                    value={newOrdererForm.fullName}
                    onChange={e => setNewOrdererForm({ ...newOrdererForm, fullName: e.target.value })}
                  />
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      placeholder="No. HP / WhatsApp"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={newOrdererForm.phone}
                      onChange={e => setNewOrdererForm({ ...newOrdererForm, phone: e.target.value })}
                    />
                    <input
                      type="text"
                      placeholder="NIK"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={newOrdererForm.nik}
                      onChange={e => {
                        const nik = e.target.value;
                        const nikInfo = deriveBirthInfoFromNik(nik);
                        setNewOrdererForm(prev => ({
                          ...prev, nik,
                          birthDate: prev.birthDate || nikInfo?.birthDate || prev.birthDate
                        }));
                      }}
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="No. Paspor (opsional)"
                    className={`w-full ${styles.inputBg} ${inputCx}`}
                    value={newOrdererForm.passportNumber}
                    onChange={e => setNewOrdererForm({ ...newOrdererForm, passportNumber: e.target.value })}
                  />
                  <div>
                    <label className="text-[0.6875rem] opacity-70 block mb-1">Tanggal Lahir (wajib — dipakai buat login Portal Jamaah)</label>
                    <DateFieldID
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={newOrdererForm.birthDate}
                      onChange={(val) => setNewOrdererForm({ ...newOrdererForm, birthDate: val })}
                    />
                  </div>
                  <p className="text-[0.6875rem] opacity-70">Data lengkap lainnya (KTP, alamat, dll) bisa dilengkapi belakangan di menu Data Master Jamaah.</p>
                </div>
              )}

              {!editingBookingId && (
                <div>
                  <label className="block mb-1 font-medium">Jumlah Pax</label>
                  <input
                    type="number" min="1" max="20"
                    className={`w-full ${styles.inputBg} ${inputCx}`}
                    value={formData.paxCount}
                    onChange={e => handlePaxCountChange(e.target.value)}
                    onBlur={handlePaxCountBlur}
                  />
                  <p className="text-[0.6875rem] mt-1 opacity-70">Kalau daftar bareng lebih dari 1 orang (keluarga/rombongan), isi jumlahnya di sini.</p>
                </div>
              )}

              {/* DAFTAR PESERTA — tiap slot pakai pola select + quick-add persis
                  seperti Pemesan di atas: pilih jamaah existing dari Data Master
                  Jamaah, atau "Tambah Jamaah Baru". Peserta = orang yang beneran
                  berangkat & masuk manifest/dokumen — independen dari Pemesan.
                  Panjang list ini selalu = Jumlah Pax (Pax 1 bukan field terpisah lagi). */}
              <div className="space-y-3">
                <label className="block font-medium">
                  Daftar Peserta {formData.pesertaList.length > 1 ? `(${formData.pesertaList.length} orang)` : ''}
                </label>
                {formData.pesertaList.map((entry, idx) => (
                  <div key={idx} className={`${subCard}`}>
                    <p className={secTitle}>
                      Peserta {idx + 1}{idx === 0 && formData.pesertaList.length > 1 ? ' (Penanggung Jawab Rombongan)' : ''}
                    </p>
                    <SearchableSelect
                      isDark={isDark}
                      inputClassName={`${styles.inputBg} ${inputCx}`}
                      placeholder="-- Pilih Data Master Jamaah --"
                      value={entry.jamaahId}
                      onChange={(val) => handlePesertaJamaahIdChange(idx, val)}
                      pinnedOptions={[
                        ...(idx === 0 ? [{ value: '__same_as_orderer__', label: '🔁 Sama dengan Pemesan' }] : []),
                        { value: '__new__', label: '➕ Tambah Jamaah Baru (Belum Terdaftar)' },
                      ]}
                      options={jamaahList.map(j => ({
                        value: j.id,
                        label: j.fullName,
                        sublabel: `${j.customerCode || 'CST'} - Paspor: ${j.passportNumber || 'Belum Ada'}`,
                      }))}
                    />

                    {entry.jamaahId === '__new__' && (
                      <div className="space-y-2.5">
                        <input
                          type="text" required
                          placeholder="Nama Lengkap (wajib)"
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          value={entry.newJamaah.fullName}
                          onChange={e => handlePesertaNewJamaahChange(idx, 'fullName', e.target.value)}
                        />
                        <div className="grid grid-cols-2 gap-2.5">
                          <input
                            type="text"
                            placeholder="No. HP / WhatsApp"
                            className={`w-full ${styles.inputBg} ${inputCx}`}
                            value={entry.newJamaah.phone}
                            onChange={e => handlePesertaNewJamaahChange(idx, 'phone', e.target.value)}
                          />
                          <input
                            type="text"
                            placeholder="NIK"
                            className={`w-full ${styles.inputBg} ${inputCx}`}
                            value={entry.newJamaah.nik}
                            onChange={e => handlePesertaNewJamaahChange(idx, 'nik', e.target.value)}
                          />
                        </div>
                        <input
                          type="text"
                          placeholder="No. Paspor (opsional)"
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          value={entry.newJamaah.passportNumber}
                          onChange={e => handlePesertaNewJamaahChange(idx, 'passportNumber', e.target.value)}
                        />
                        <div>
                          <label className="text-[0.6875rem] opacity-70 block mb-1">Tanggal Lahir (wajib — dipakai buat login Portal Jamaah)</label>
                          <DateFieldID
                            className={`w-full ${styles.inputBg} ${inputCx}`}
                            value={entry.newJamaah.birthDate}
                            onChange={(val) => handlePesertaNewJamaahChange(idx, 'birthDate', val)}
                          />
                        </div>
                        <p className="text-[0.6875rem] opacity-70">Data lengkap lainnya (KTP, alamat, dll) bisa dilengkapi belakangan di menu Data Master Jamaah.</p>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {/* Tipe Kamar & Alokasi Bus sengaja dihilangkan dari form booking baru: diatur belakangan di Rooming List.
                  Default tetap Quad / Bus 1 (lihat formData) supaya harga & data lama aman.
                  KECUALI paket Umroh / Haji (28 Des 2026): harganya beda per tipe kamar
                  (Quint/Quad/Triple/Double), jadi tipe kamar dipilih di sini. */}
              {(() => {
                const pkgRoom = packagesList.find(p => p.id === formData.packageId);
                if (!pkgRoom || !/^(umroh|haji)/i.test(String(pkgRoom.type || ''))) return null;
                return (
                  <div className={`${secCard}`}>
                    <p className={secTitle}>Tipe Kamar (Umroh / Haji)</p>
                    <p className="text-[0.6875rem] opacity-70 -mt-2">Harga per jamaah mengikuti tipe kamar. {formData.paxCount > 1 ? 'Semua peserta di rombongan ini memakai tipe kamar yang sama; bisa diubah per peserta lewat Edit Grup.' : ''}</p>
                    <select
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={formData.roomType}
                      onChange={e => setFormData({ ...formData, roomType: e.target.value })}
                    >
                      {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => (
                        <option key={rt} value={rt}>{rt} ({cap} orang) — Rp {basePriceForRoom(pkgRoom, rt).toLocaleString('id-ID')}</option>
                      ))}
                    </select>
                    {isPpnExemptType(pkgRoom) && <p className="text-[0.6875rem] text-emerald-500">Paket ini tidak dikenai PPN.</p>}
                  </div>
                );
              })()}

              <div className={`${secCard}`}>
                <p className={secTitle}>Sumber Closing (Opsional)</p>
                <p className="text-[0.6875rem] opacity-70 -mt-2">Catetan closing pemesanan ini dari TC/CS siapa atau Mitra/Agen mana — buat rekap. (Perhitungan komisi TC nggak ada di sistem ini.)</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block mb-1 font-medium">Closing Dari</label>
                    <select
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={formData.closingSourceType}
                      onChange={e => setFormData({ ...formData, closingSourceType: e.target.value, closingSourceId: '', closingSourceName: '' })}
                    >
                      <option value="">-- Tidak Ada --</option>
                      <option value="tc">TC / Sales Internal</option>
                      <option value="partner">Mitra / Agen</option>
                    </select>
                  </div>
                  {formData.closingSourceType === 'tc' && (
                    <div>
                      <label className="block mb-1 font-medium">Nama TC / Sales</label>
                      <select
                        className={`w-full ${styles.inputBg} ${inputCx}`}
                        value={formData.closingSourceId}
                        onChange={e => {
                          const tc = tcList.find(t => t.id === e.target.value);
                          setFormData({ ...formData, closingSourceId: e.target.value, closingSourceName: tc?.name || '' });
                        }}
                      >
                        <option value="">-- Pilih TC --</option>
                        {tcList.filter(t => t.active !== false).map(t => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                      </select>
                      {tcList.length === 0 && (
                        <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada data TC/Sales. Tambahkan dulu lewat tab "TC / Sales" di menu Jamaah.</p>
                      )}
                    </div>
                  )}
                  {formData.closingSourceType === 'partner' && (
                    <div>
                      <label className="block mb-1 font-medium">Nama Mitra / Agen</label>
                      <select
                        className={`w-full ${styles.inputBg} ${inputCx}`}
                        value={formData.closingSourceId}
                        onChange={e => {
                          const p = partnersList.find(p => p.id === e.target.value);
                          setFormData({ ...formData, closingSourceId: e.target.value, closingSourceName: p?.name || '' });
                        }}
                      >
                        <option value="">-- Pilih Mitra/Agen --</option>
                        {partnersList.filter(p => p.active !== false).map(p => (
                          <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                        ))}
                      </select>
                      {partnersList.length === 0 && (
                        <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada data Mitra/Agen. Tambahkan dulu lewat menu Mitra & Agen.</p>
                      )}
                    </div>
                  )}
                </div>
                {formData.closingSourceType === 'partner' && (
                  <p className="text-[0.6875rem] opacity-70">Ini cuma catetan referensi. Komisi aktual buat Mitra/Agen tetap diformalkan lewat "Hubungkan Pemesanan ke Mitra" di menu Mitra & Agen.</p>
                )}
              </div>

              <div className={`${secCard}`}>
                <p className={secTitle}>Sumber Lead (Opsional)</p>
                <p className="text-[0.6875rem] opacity-70 -mt-2">Dari mana calon jamaah ini awalnya kenal WHI (Ads, Alumni, Pameran, dsb) — beda sama Sumber Closing di atas. Dipakai buat analisa "Sumber Lead per Bulan" di menu Keuangan &gt; Laporan.</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block mb-1 font-medium">Sumber Lead</label>
                    <select
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={formData.leadSource}
                      onChange={e => setFormData({ ...formData, leadSource: e.target.value, leadSourceOther: e.target.value === 'Lainnya' ? formData.leadSourceOther : '' })}
                    >
                      <option value="">-- Tidak Diisi --</option>
                      {LEAD_SOURCE_OPTIONS.map(opt => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  </div>
                  {formData.leadSource === 'Lainnya' && (
                    <div>
                      <label className="block mb-1 font-medium">Sebutkan Sumber Lead</label>
                      <input
                        type="text"
                        placeholder="mis. TikTok, Google Search, dst"
                        className={`w-full ${styles.inputBg} ${inputCx}`}
                        value={formData.leadSourceOther}
                        onChange={e => setFormData({ ...formData, leadSourceOther: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              </div>

              {editingBookingId && canManagePayments && (
                <div className={`${secCard}`}>
                  <p className={secTitle}>Koreksi Tanggal Transaksi (Finance/Super Admin)</p>
                  <p className="text-[0.6875rem] opacity-70 -mt-2">
                    Tanggal ini otomatis ke-set dari tanggal DP awal pas booking ini pertama kali diregistrasi, dan dipakai sebagai dasar "Waktu Transaksi" di laporan (Closing TC, P&amp;L, Sumber Lead per Bulan). Ubah cuma kalau TC/Sales salah input tanggal DP awal pas registrasi.
                  </p>
                  <div>
                    <label className="block mb-1 font-medium">Tanggal Transaksi</label>
                    <DateFieldID
                      max={editBookingMinPaymentDate || undefined}
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={formData.transactionDate}
                      onChange={(val) => setFormData({ ...formData, transactionDate: val })}
                    />
                    {editBookingMinPaymentDate && (
                      <p className="text-[0.6875rem] mt-1 opacity-70">
                        Nggak bisa digeser ke setelah tanggal setoran yang udah tercatat ({editBookingMinPaymentDate.split('-').reverse().join('/')}).
                      </p>
                    )}
                  </div>
                </div>
              )}

              {bookingPreview && (
                <div className={`rounded-2xl border p-4 text-[0.75rem] space-y-1.5 ${isDark ? 'border-emerald-500/25 bg-emerald-500/10' : 'border-emerald-200 bg-emerald-50'}`}>
                  <div className="flex justify-between items-center gap-3">
                    <span className="text-emerald-500 font-medium">
                      Rp {bookingPreview.unitPrice.toLocaleString('id-ID')} / pax {formData.paxCount > 1 ? `x ${formData.paxCount} pax` : ''}
                    </span>
                    <span className="font-semibold text-emerald-500 whitespace-nowrap">Rp {bookingPreview.packageTotal.toLocaleString('id-ID')}</span>
                  </div>
                  {bookingPreview.extraNet !== 0 && (
                    <div className="flex justify-between items-center gap-3 opacity-90">
                      <span className="text-emerald-500">Biaya tambahan &amp; potongan (flat)</span>
                      <span className="font-semibold text-emerald-500 whitespace-nowrap">{bookingPreview.extraNet >= 0 ? '+ ' : '- '}Rp {Math.abs(bookingPreview.extraNet).toLocaleString('id-ID')}</span>
                    </div>
                  )}
                  <div className="flex justify-between items-center gap-3 opacity-90">
                    <span className="text-emerald-500">{bookingPreview.ppnExempt ? 'PPN' : 'PPN (1,1%)'}</span>
                    <span className="font-semibold text-emerald-500 whitespace-nowrap">{bookingPreview.ppnExempt ? 'Tidak dikenakan (Umroh Reguler / Haji)' : `+ Rp ${bookingPreview.ppn.toLocaleString('id-ID')}`}</span>
                  </div>
                  <div className="flex justify-between items-center gap-3 pt-1.5 border-t border-emerald-500/25">
                    <span className="font-bold text-emerald-500">{bookingPreview.ppnExempt ? 'Total Tagihan' : 'Total Tagihan (sudah + PPN)'}</span>
                    <span className="font-bold text-emerald-500 whitespace-nowrap">Rp {bookingPreview.total.toLocaleString('id-ID')}</span>
                  </div>
                </div>
              )}

              <div className={`${secCard}`}>
                <p className={secTitle}>
                  <Wallet className="w-3.5 h-3.5" /> Biaya Tambahan
                </p>
                {formData.paxCount > 1 && (
                  <p className="text-[0.6875rem] opacity-70 -mt-2">Tiap nominal dianggap total keseluruhan pemesanan ini, otomatis dibagi rata ke {formData.paxCount} pax.</p>
                )}
                {(formData.extraCharges || []).length > 0 && (
                  <>
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-[0.6875rem]">
                      <thead>
                        <tr className="opacity-70 text-left">
                          <th className="pb-1 pr-2 w-6">No</th>
                          <th className="pb-1 pr-2">Nama Biaya</th>
                          <th className="pb-1 pr-2">Jumlah</th>
                          <th className="pb-1 pr-2">Keterangan</th>
                          <th className="pb-1 w-14">Opsi</th>
                        </tr>
                      </thead>
                      <tbody>
                        {formData.extraCharges.map((c, idx) => (
                          <tr key={c.id} className="border-t border-white/10">
                            <td className="py-1.5 pr-2">{idx + 1}</td>
                            <td className="py-1.5 pr-2">{c.name}</td>
                            <td className="py-1.5 pr-2 whitespace-nowrap">Rp {Number(c.amount || 0).toLocaleString('id-ID')}</td>
                            <td className="py-1.5 pr-2 opacity-70">{c.notes || '-'}</td>
                            <td className="py-1.5">
                              <div className="flex items-center gap-2">
                                <button type="button" onClick={() => handleEditChargeRow(c)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                                <button type="button" onClick={() => handleDeleteChargeRow(c.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="md:hidden space-y-2">
                    {formData.extraCharges.map((c, idx) => (
                      <div key={c.id} className={`${styles.innerBg} border ${styles.borderColor} rounded-lg p-2.5 text-[0.6875rem]`}>
                        <div className="font-semibold">{idx + 1}. {c.name}</div>
                        <div className="mt-1 space-y-0.5 opacity-90">
                          <div>Jumlah: Rp {Number(c.amount || 0).toLocaleString('id-ID')}</div>
                          <div className="opacity-70">Keterangan: {c.notes || '-'}</div>
                        </div>
                        <div className="flex items-center gap-2 mt-1.5">
                          <button type="button" onClick={() => handleEditChargeRow(c)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                          <button type="button" onClick={() => handleDeleteChargeRow(c.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                  </>
                )}
                <div className="grid grid-cols-3 gap-2 items-end">
                  <div>
                    <label className="block mb-1 font-medium">Nama Biaya</label>
                    <input
                      type="text" placeholder="Contoh: Visa, Tipping, Asuransi"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={chargeDraft.name}
                      onChange={e => setChargeDraft({ ...chargeDraft, name: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveChargeRow)}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Jumlah (Rp)</label>
                    <input
                      type="number" placeholder="0"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={chargeDraft.amount}
                      onChange={e => setChargeDraft({ ...chargeDraft, amount: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveChargeRow)}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Keterangan</label>
                    <input
                      type="text" placeholder="Opsional"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={chargeDraft.notes}
                      onChange={e => setChargeDraft({ ...chargeDraft, notes: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveChargeRow)}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={handleSaveChargeRow} className="flex items-center gap-1 px-3 py-2 rounded-lg bg-amber-500 text-white text-[0.6875rem] font-medium hover:bg-amber-600">
                    <Plus className="w-3.5 h-3.5" /> {editingChargeId ? 'Simpan Perubahan' : 'Tambah Biaya'}
                  </button>
                  {editingChargeId && (
                    <button type="button" onClick={handleCancelChargeEdit} className="px-3 py-2 rounded-lg text-[0.6875rem] font-medium opacity-70 hover:opacity-100">Batal</button>
                  )}
                </div>
              </div>

              <div className={`${secCard}`}>
                <p className={secTitle}>
                  <Wallet className="w-3.5 h-3.5" /> Potongan Harga
                </p>
                {formData.paxCount > 1 && (
                  <p className="text-[0.6875rem] opacity-70 -mt-2">Tiap nominal dianggap total keseluruhan pemesanan ini, otomatis dibagi rata ke {formData.paxCount} pax.</p>
                )}
                {(formData.extraDiscounts || []).length > 0 && (
                  <>
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-[0.6875rem]">
                      <thead>
                        <tr className="opacity-70 text-left">
                          <th className="pb-1 pr-2 w-6">No</th>
                          <th className="pb-1 pr-2">Nama Diskon</th>
                          <th className="pb-1 pr-2">Jumlah</th>
                          <th className="pb-1 pr-2">Keterangan</th>
                          <th className="pb-1 w-14">Opsi</th>
                        </tr>
                      </thead>
                      <tbody>
                        {formData.extraDiscounts.map((d, idx) => (
                          <tr key={d.id} className="border-t border-white/10">
                            <td className="py-1.5 pr-2">{idx + 1}</td>
                            <td className="py-1.5 pr-2">{d.name}</td>
                            <td className="py-1.5 pr-2 whitespace-nowrap text-orange-500">- Rp {Number(d.amount || 0).toLocaleString('id-ID')}</td>
                            <td className="py-1.5 pr-2 opacity-70">{d.notes || '-'}</td>
                            <td className="py-1.5">
                              <div className="flex items-center gap-2">
                                <button type="button" onClick={() => handleEditDiscountRow(d)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                                <button type="button" onClick={() => handleDeleteDiscountRow(d.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="md:hidden space-y-2">
                    {formData.extraDiscounts.map((d, idx) => (
                      <div key={d.id} className={`${styles.innerBg} border ${styles.borderColor} rounded-lg p-2.5 text-[0.6875rem]`}>
                        <div className="font-semibold">{idx + 1}. {d.name}</div>
                        <div className="mt-1 space-y-0.5 opacity-90">
                          <div className="text-orange-500">Jumlah: - Rp {Number(d.amount || 0).toLocaleString('id-ID')}</div>
                          <div className="opacity-70">Keterangan: {d.notes || '-'}</div>
                        </div>
                        <div className="flex items-center gap-2 mt-1.5">
                          <button type="button" onClick={() => handleEditDiscountRow(d)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                          <button type="button" onClick={() => handleDeleteDiscountRow(d.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                  </>
                )}
                <div className="grid grid-cols-3 gap-2 items-end">
                  <div>
                    <label className="block mb-1 font-medium">Nama Diskon</label>
                    <input
                      type="text" placeholder="Contoh: Diskon Early Bird"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={discountDraft.name}
                      onChange={e => setDiscountDraft({ ...discountDraft, name: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveDiscountRow)}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Jumlah (Rp)</label>
                    <input
                      type="number" placeholder="0"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={discountDraft.amount}
                      onChange={e => setDiscountDraft({ ...discountDraft, amount: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveDiscountRow)}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Keterangan</label>
                    <input
                      type="text" placeholder="Opsional"
                      className={`w-full ${styles.inputBg} ${inputCx}`}
                      value={discountDraft.notes}
                      onChange={e => setDiscountDraft({ ...discountDraft, notes: e.target.value })}
                      onKeyDown={onDraftEnter(handleSaveDiscountRow)}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={handleSaveDiscountRow} className="flex items-center gap-1 px-3 py-2 rounded-lg bg-orange-500 text-white text-[0.6875rem] font-medium hover:bg-orange-600">
                    <Plus className="w-3.5 h-3.5" /> {editingDiscountId ? 'Simpan Perubahan' : 'Tambah Diskon'}
                  </button>
                  {editingDiscountId && (
                    <button type="button" onClick={handleCancelDiscountEdit} className="px-3 py-2 rounded-lg text-[0.6875rem] font-medium opacity-70 hover:opacity-100">Batal</button>
                  )}
                </div>
              </div>

              <div className={`${secCard}`}>
                <p className={secTitle}>
                  <Wallet className="w-3.5 h-3.5" /> Pembayaran / Setoran {editingBookingId ? 'Tambahan' : 'Awal'}
                </p>
                {canRecordPayment ? (
                  <>
                    {formData.paxCount > 1 && (
                      <p className="text-[0.6875rem] opacity-70 -mt-2">Nominal di bawah akan dibagi rata otomatis ke {formData.paxCount} pax.</p>
                    )}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block mb-1 font-medium">Nominal Bayar (Rp)</label>
                        <input
                          type="number" placeholder="5000000 (Kosongkan jika 0)"
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          min="0"
                          value={formData.initialPayment}
                          onChange={e => setFormData({ ...formData, initialPayment: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="block mb-1 font-medium">Metode Bayar</label>
                        <select
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          value={formData.paymentMethod}
                          onChange={e => {
                            const val = e.target.value;
                            const edcMatch = edcMethods.find(m => m.name === val);
                            setFormData({ ...formData, paymentMethod: val, accountId: (edcMatch && edcMatch.accountId) ? edcMatch.accountId : formData.accountId });
                          }}
                        >
                          <option value="Transfer Bank">Transfer Bank</option>
                          <option value="Cash / Tunai">Cash / Tunai</option>
                          {edcMethods.length > 0 ? (
                            <optgroup label="EDC / Kartu (MDR Otomatis)">
                              {edcMethods.map(m => (
                                <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                              ))}
                            </optgroup>
                          ) : (
                            <option value="EDC / Kartu">EDC / Kartu</option>
                          )}
                          <option value="Saldo Deposit">Saldo Deposit</option>
                        </select>
                      </div>
                      <div>
                        <label className="block mb-1 font-medium">Tahap Pembayaran</label>
                        <select
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          value={formData.paymentStage}
                          onChange={e => setFormData({ ...formData, paymentStage: e.target.value })}
                        >
                          {PAYMENT_STAGES.map(st => <option key={st} value={st}>{st}</option>)}
                        </select>
                      </div>
                    </div>
                    {formData.paymentMethod !== 'Saldo Deposit' && (
                      <div>
                        <label className="block mb-1 font-medium">Masuk ke Akun Kas/Bank</label>
                        <select
                          className={`w-full ${styles.inputBg} ${inputCx}`}
                          value={formData.accountId}
                          onChange={e => setFormData({ ...formData, accountId: e.target.value })}
                        >
                          <option value="">-- Pilih Akun --</option>
                          {groupAccountsByEntity(financialAccounts).map(g => (
                            <optgroup key={g.entity} label={g.label}>
                              {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                            </optgroup>
                          ))}
                        </select>
                        {financialAccounts.length === 0 && (
                          <p className="text-[0.6875rem] mt-1 text-amber-500">Belum ada akun Kas/Bank. Tambahkan dulu lewat tab "Kas & Bank" di menu Keuangan.</p>
                        )}
                        {(() => {
                          const edcMatch = findEdcMethod(formData.paymentMethod);
                          if (!edcMatch) return null;
                          const mdr = computeEdcMdrAmount(formData.initialPayment, edcMatch.mdrPercent);
                          return (
                            <p className="text-[0.6875rem] mt-1 text-amber-500">
                              Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                            </p>
                          );
                        })()}
                      </div>
                    )}
                    {formData.paymentMethod === 'Saldo Deposit' && (() => {
                      const ordererData = jamaahList.find(j => j.id === formData.ordererId);
                      const balance = Number(ordererData?.depositBalance || 0);
                      return (
                        <p className={`text-[0.6875rem] p-2 rounded-lg ${balance > 0 ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500'}`}>
                          Saldo Deposit {ordererData ? ordererData.fullName : 'Pemesan'} saat ini: Rp {balance.toLocaleString('id-ID')}
                        </p>
                      );
                    })()}
                    <div>
                      <label className="block mb-1 font-medium">Tanggal Setoran</label>
                      <DateFieldID
                        min={editingBookingId ? getBookingMinDate(bookings.find(b => b.id === editingBookingId)?.createdAt) : undefined}
                        className={`w-full ${styles.inputBg} ${inputCx}`}
                        value={formData.paymentDate}
                        onChange={(val) => setFormData({ ...formData, paymentDate: val })}
                      />
                      <p className="text-[0.6875rem] mt-1 opacity-70">
                        {editingBookingId
                          ? `Ganti tanggalnya kalau setoran ini sebenarnya diterima di hari lain (misal telat diinput ke sistem). Nggak bisa sebelum tanggal pemesanan dibuat.`
                          : `Ganti tanggalnya kalau setoran ini sebenarnya diterima di hari lain (misal telat diinput ke sistem).`}
                      </p>
                    </div>
                    <div>
                      <label className="block mb-1 font-medium">Catatan Pembayaran</label>
                      <input
                        type="text" placeholder="Catatan setoran..."
                        className={`w-full ${styles.inputBg} ${inputCx}`}
                        value={formData.paymentNotes}
                        onChange={e => setFormData({ ...formData, paymentNotes: e.target.value })}
                      />
                    </div>
                  </>
                ) : (
                  <p className="text-[0.6875rem] italic opacity-70">
                    Role kamu nggak bisa mencatat setoran pembayaran di sini. Booking akan diproses tanpa setoran awal — nanti Sales/Finance yang catat pembayarannya.
                  </p>
                )}
              </div>

        </form>
      </Drawer>

      {/* MODAL RIWAYAT PEMBAYARAN */}
      {showHistoryModal && selectedBookingForHistory && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-2xl p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowHistoryModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <History className="w-5 h-5 text-emerald-500" /> Riwayat Pembayaran Jamaah
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Jamaah: <strong className={styles.textTitle}>{selectedBookingForHistory.jamaahName}</strong> • Kode: <span className="font-mono text-emerald-500">{selectedBookingForHistory.bookingCode}</span>
            </p>

            {canManagePayments && (() => {
              const paidNow = paymentHistory.reduce((a, p) => a + (Number(p.amount) || 0), 0);
              const ex = Math.round(paidNow - (Number(selectedBookingForHistory.totalAmount) || 0));
              if (ex <= 0) return null;
              return (
                <div className="mb-4 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs flex flex-wrap items-center gap-2 justify-between">
                  <span className="text-amber-500">Kelebihan bayar <b>Rp {ex.toLocaleString('id-ID')}</b> (total terbayar lebih besar dari tagihan).</span>
                  <button
                    onClick={async () => {
                      const n = await offerExcessConversion([selectedBookingForHistory]);
                      if (n > 0) { await fetchPaymentHistory(selectedBookingForHistory.id); fetchData(); }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold"
                  >
                    Pindahkan ke Saldo Deposit
                  </button>
                </div>
              );
            })()}

            <div className={`hidden md:block overflow-x-auto max-h-60 overflow-y-auto mb-4 border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg`}>
              <table className="w-full text-left text-xs">
                <thead className={`${styles.tableHeaderBg} uppercase`}>
                  <tr>
                    <th className="p-3">Tanggal</th>
                    <th className="p-3">Metode & Catatan</th>
                    <th className="p-3">Nominal</th>
                    <th className="p-3 text-center">Aksi</th>
                  </tr>
                </thead>
                <tbody className={`divide-y ${styles.tableRowBorder}`}>
                  {paymentHistory.length === 0 ? (
                    <tr><td colSpan="4" className={`p-6 text-center ${styles.textSub}`}>Belum ada riwayat setoran pembayaran.</td></tr>
                  ) : (
                    paymentHistory.map(pay => (
                      <tr key={pay.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                        {editingPaymentId === pay.id && canManagePayments ? (
                          <>
                            <td className="p-2" colSpan="3">
                              {/* Susunan 3 kolom ini sengaja disamain sama urutan header tabel
                                  (Tanggal | Metode & Catatan | Nominal) — Metode & Catatan digabung
                                  jadi 1 sel biar nggak geser posisi kolom Nominal di sebelahnya. */}
                              <div className="grid grid-cols-3 gap-2">
                                <DateFieldID
                                  min={getBookingMinDate(selectedBookingForHistory?.createdAt)}
                                  className={`${styles.inputBg} p-1.5 rounded`}
                                  value={paymentEditForm.date}
                                  onChange={(val) => setPaymentEditForm({ ...paymentEditForm, date: val })}
                                />
                                <div className="flex gap-1">
                                  <select
                                    className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                                    value={paymentEditForm.paymentMethod}
                                    onChange={e => {
                                      const val = e.target.value;
                                      const edcMatch = edcMethods.find(m => m.name === val);
                                      setPaymentEditForm({ ...paymentEditForm, paymentMethod: val, ...((edcMatch && edcMatch.accountId && !pay?.groupTransactionId) ? { accountId: edcMatch.accountId } : {}) });
                                    }}
                                  >
                                    <option value="Transfer Bank">Transfer Bank</option>
                                    <option value="Cash / Tunai">Cash / Tunai</option>
                                    {edcMethods.length > 0 ? (
                                      <optgroup label="EDC / Kartu (MDR Otomatis)">
                                        {edcMethods.map(m => (
                                          <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                                        ))}
                                      </optgroup>
                                    ) : (
                                      <option value="EDC / Kartu">EDC / Kartu</option>
                                    )}
                                  </select>
                                  <input
                                    type="text"
                                    placeholder="Catatan"
                                    className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                                    value={paymentEditForm.notes}
                                    onChange={e => setPaymentEditForm({ ...paymentEditForm, notes: e.target.value })}
                                  />
                                </div>
                                <select
                                  className={`${styles.inputBg} p-1.5 rounded`}
                                  value={paymentEditForm.paymentStage}
                                  onChange={e => setPaymentEditForm({ ...paymentEditForm, paymentStage: e.target.value })}
                                >
                                  {PAYMENT_STAGES.map(st => <option key={st} value={st}>Tahap: {st}</option>)}
                                </select>
                                <input
                                  type="number"
                                  placeholder="Nominal"
                                  className={`${styles.inputBg} p-1.5 rounded`}
                                  value={paymentEditForm.amount}
                                  onChange={e => setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })}
                                />
                              </div>
                              {paymentEditForm.paymentMethod !== 'Saldo Deposit' && (
                                <select
                                  className={`${styles.inputBg} p-1.5 rounded w-full mt-2`}
                                  value={paymentEditForm.accountId}
                                  onChange={e => setPaymentEditForm({ ...paymentEditForm, accountId: e.target.value })}
                                >
                                  <option value="">-- Akun Kas/Bank --</option>
                                  {groupAccountsByEntity(financialAccounts).map(g => (
                                    <optgroup key={g.entity} label={g.label}>
                                      {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                    </optgroup>
                                  ))}
                                </select>
                              )}
                              {(() => {
                                const edcMatch = findEdcMethod(paymentEditForm.paymentMethod);
                                if (!edcMatch) return null;
                                const mdr = computeEdcMdrAmount(paymentEditForm.amount, edcMatch.mdrPercent);
                                return (
                                  <p className="text-[0.6875rem] mt-1 text-amber-500">
                                    Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                                  </p>
                                );
                              })()}
                            </td>
                            <td className="p-2 text-center">
                              <button onClick={() => handleSavePaymentEdit(pay.id)} disabled={savingPaymentEdit} className="px-2 py-1 bg-emerald-600 text-white text-[0.6875rem] rounded mr-1 disabled:opacity-60">
                                {savingPaymentEdit ? 'Menyimpan...' : 'Simpan'}
                              </button>
                              <button onClick={() => setEditingPaymentId(null)} className={`px-2 py-1 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-200 text-slate-700'} text-[0.6875rem] rounded`}>
                                Batal
                              </button>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className={`p-3 ${styles.textSub}`}>
                              {formatDateDDMMYYYY(pay.createdAt)}
                            </td>
                            <td className="p-3">
                              <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-1.5 py-0.5 rounded text-[0.6875rem] mr-1`}>{pay.paymentMethod}{pay.accountName ? ` - ${pay.accountName}` : ''}</span>
                              {renderStageBadge(getEffectiveStageOf(pay.id, paymentHistory))}
                              {renderSettlementBadge(pay.settlementStatus)}
                              <span className={styles.textSub}>{pay.notes}</span>
                            </td>
                            <td className="p-3 font-bold text-emerald-500">
                              Rp {Number(pay.amount).toLocaleString('id-ID')}
                            </td>
                            <td className="p-3 text-center">
                              {canManagePayments ? (
                                <>
                                  <button
                                    onClick={() => {
                                      setEditingPaymentId(pay.id);
                                      setPaymentEditForm({ amount: pay.amount, paymentMethod: pay.paymentMethod, paymentStage: getEffectiveStageOf(pay.id, paymentHistory), accountId: pay.accountId || '', notes: pay.notes, date: (pay.createdAt || '').slice(0, 10) });
                                    }}
                                    className="text-emerald-500 hover:underline mr-2"
                                  >
                                    Edit
                                  </button>
                                  <button onClick={() => handleDeletePayment(pay.id)} className="text-rose-500 hover:underline">
                                    Hapus
                                  </button>
                                </>
                              ) : (
                                <span className={styles.textSub}>—</span>
                              )}
                            </td>
                          </>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="md:hidden max-h-60 overflow-y-auto mb-4 space-y-3">
              {paymentHistory.length === 0 ? (
                <p className={`p-6 text-center text-xs ${styles.textSub}`}>Belum ada riwayat setoran pembayaran.</p>
              ) : (
                paymentHistory.map(pay => (
                  <div key={pay.id} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-3 text-xs`}>
                    {editingPaymentId === pay.id && canManagePayments ? (
                      <div className="space-y-2">
                        <DateFieldID
                          min={getBookingMinDate(selectedBookingForHistory?.createdAt)}
                          className={`w-full ${styles.inputBg} p-1.5 rounded`}
                          value={paymentEditForm.date}
                          onChange={(val) => setPaymentEditForm({ ...paymentEditForm, date: val })}
                        />
                        <div className="flex gap-1">
                          <select
                            className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                            value={paymentEditForm.paymentMethod}
                            onChange={e => {
                              const val = e.target.value;
                              const edcMatch = edcMethods.find(m => m.name === val);
                              setPaymentEditForm({ ...paymentEditForm, paymentMethod: val, ...((edcMatch && edcMatch.accountId && !pay?.groupTransactionId) ? { accountId: edcMatch.accountId } : {}) });
                            }}
                          >
                            <option value="Transfer Bank">Transfer Bank</option>
                            <option value="Cash / Tunai">Cash / Tunai</option>
                            {edcMethods.length > 0 ? (
                              <optgroup label="EDC / Kartu (MDR Otomatis)">
                                {edcMethods.map(m => (
                                  <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                                ))}
                              </optgroup>
                            ) : (
                              <option value="EDC / Kartu">EDC / Kartu</option>
                            )}
                          </select>
                          <input
                            type="text"
                            placeholder="Catatan"
                            className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                            value={paymentEditForm.notes}
                            onChange={e => setPaymentEditForm({ ...paymentEditForm, notes: e.target.value })}
                          />
                        </div>
                        <select
                          className={`${styles.inputBg} p-1.5 rounded`}
                          value={paymentEditForm.paymentStage}
                          onChange={e => setPaymentEditForm({ ...paymentEditForm, paymentStage: e.target.value })}
                        >
                          {PAYMENT_STAGES.map(st => <option key={st} value={st}>Tahap: {st}</option>)}
                        </select>
                        <input
                          type="number"
                          placeholder="Nominal"
                          className={`w-full ${styles.inputBg} p-1.5 rounded`}
                          value={paymentEditForm.amount}
                          onChange={e => setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })}
                        />
                        {paymentEditForm.paymentMethod !== 'Saldo Deposit' && (
                          <select
                            className={`${styles.inputBg} p-1.5 rounded w-full`}
                            value={paymentEditForm.accountId}
                            onChange={e => setPaymentEditForm({ ...paymentEditForm, accountId: e.target.value })}
                          >
                            <option value="">-- Akun Kas/Bank --</option>
                            {groupAccountsByEntity(financialAccounts).map(g => (
                              <optgroup key={g.entity} label={g.label}>
                                {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                              </optgroup>
                            ))}
                          </select>
                        )}
                        {(() => {
                          const edcMatch = findEdcMethod(paymentEditForm.paymentMethod);
                          if (!edcMatch) return null;
                          const mdr = computeEdcMdrAmount(paymentEditForm.amount, edcMatch.mdrPercent);
                          return (
                            <p className="text-[0.6875rem] text-amber-500">
                              Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                            </p>
                          );
                        })()}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button onClick={() => handleSavePaymentEdit(pay.id)} disabled={savingPaymentEdit} className="px-2 py-1 bg-emerald-600 text-white text-[0.6875rem] rounded disabled:opacity-60">
                            {savingPaymentEdit ? 'Menyimpan...' : 'Simpan'}
                          </button>
                          <button onClick={() => setEditingPaymentId(null)} className={`px-2 py-1 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-200 text-slate-700'} text-[0.6875rem] rounded`}>
                            Batal
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className={`font-bold ${styles.textTitle}`}>Rp {Number(pay.amount).toLocaleString('id-ID')}</p>
                        <div className={`mt-1 space-y-0.5 ${styles.textSub}`}>
                          <p>Tanggal: {formatDateDDMMYYYY(pay.createdAt)}</p>
                          <p>Metode: {pay.paymentMethod}{pay.accountName ? ` - ${pay.accountName}` : ''} {renderStageBadge(getEffectiveStageOf(pay.id, paymentHistory))}{renderSettlementBadge(pay.settlementStatus)}</p>
                          {pay.notes && <p>Catatan: {pay.notes}</p>}
                        </div>
                        {canManagePayments && (
                          <div className="flex flex-wrap gap-2 mt-2">
                            <button
                              onClick={() => {
                                setEditingPaymentId(pay.id);
                                setPaymentEditForm({ amount: pay.amount, paymentMethod: pay.paymentMethod, paymentStage: getEffectiveStageOf(pay.id, paymentHistory), accountId: pay.accountId || '', notes: pay.notes, date: (pay.createdAt || '').slice(0, 10) });
                              }}
                              className="text-emerald-500 hover:underline"
                            >
                              Edit
                            </button>
                            <button onClick={() => handleDeletePayment(pay.id)} className="text-rose-500 hover:underline">
                              Hapus
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className={`flex flex-col gap-1 pt-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'} text-xs`}>
              <div className="flex justify-between items-center">
                <span className={styles.textSub}>Total Tagihan: <strong className={styles.textTitle}>Rp {Number(selectedBookingForHistory.totalAmount).toLocaleString('id-ID')}</strong></span>
                <button onClick={() => setShowHistoryModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Tutup
                </button>
              </div>
              <span className={`${styles.textSub} text-[0.6875rem] opacity-70`}>
                {isBookingPpnExempt(selectedBookingForHistory, packagesList.find(p => p.id === selectedBookingForHistory.packageId))
                  ? '*Tidak dikenakan PPN (Umroh Reguler / Haji)'
                  : `*Sudah termasuk PPN (1,1%): Rp ${calculatePPN(Number(selectedBookingForHistory.totalAmount) || 0).ppn.toLocaleString('id-ID')}`}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* MODAL BATALKAN / RESCHEDULE BOOKING */}
      {showActionModal && selectedBookingForAction && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowActionModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              {actionMode === 'cancel' ? (
                <><Ban className="w-5 h-5 text-rose-500" /> Batalkan Booking & Refund</>
              ) : (
                <><RotateCcw className="w-5 h-5 text-blue-500" /> Reschedule ke Paket Lain</>
              )}
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Jamaah: <strong className={styles.textTitle}>{selectedBookingForAction.jamaahName}</strong> • Kode: <span className="font-mono text-emerald-500">{selectedBookingForAction.bookingCode}</span>
            </p>

            {/* Tab switch cancel / reschedule */}
            <div className={`flex gap-1.5 p-1 mb-4 rounded-lg ${isDark ? 'bg-slate-950' : 'bg-slate-100'}`}>
              <button
                onClick={() => setActionMode('cancel')}
                className={`flex-1 py-1.5 rounded-md text-xs font-semibold transition-colors ${actionMode === 'cancel' ? 'bg-rose-600 text-white' : styles.textSub}`}
              >
                Batalkan / Refund
              </button>
              <button
                onClick={() => setActionMode('reschedule')}
                className={`flex-1 py-1.5 rounded-md text-xs font-semibold transition-colors ${actionMode === 'reschedule' ? 'bg-blue-600 text-white' : styles.textSub}`}
              >
                Reschedule
              </button>
            </div>

            {actionMode === 'cancel' ? (
              <form onSubmit={handleCancelSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
                {cancelAllMates.length > 0 && (
                  <div className={`${styles.innerBg} p-3 rounded-lg border space-y-1.5`}>
                    <p className={`text-[0.6875rem] font-semibold ${styles.textTitle}`}>Peserta yang dibatalkan (grup {selectedBookingForAction.groupBookingCode})</p>
                    <label className="flex items-center gap-2 text-[0.6875rem] opacity-80">
                      <input type="checkbox" checked disabled />
                      <span className={styles.textTitle}>{selectedBookingForAction.jamaahName || selectedBookingForAction.bookingCode}</span>
                      <span className="ml-auto">Rp {Number(selectedBookingForAction.totalPaid || 0).toLocaleString('id-ID')}</span>
                    </label>
                    {cancelAllMates.map(m => (
                      <label key={m.id} className="flex items-center gap-2 text-[0.6875rem] cursor-pointer">
                        <input type="checkbox" checked={(cancelForm.extraIds || []).includes(m.id)} onChange={() => toggleCancelExtra(m.id)} />
                        <span>{m.jamaahName || m.bookingCode}</span>
                        <span className="ml-auto">Rp {Number(m.totalPaid || 0).toLocaleString('id-ID')}</span>
                      </label>
                    ))}
                    <p className="text-[0.6875rem] opacity-70">Centang peserta lain yang ikut batal supaya diproses sekaligus (Cancellation Fee tetap utuh di invoice).</p>
                  </div>
                )}
                <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem]`}>
                  Total sudah disetor{cancelSelection.length > 1 ? ` (${cancelSelection.length} peserta)` : ''}: <strong className={styles.textTitle}>Rp {cancelSelectionPaid.toLocaleString('id-ID')}</strong>
                </div>
                {cancelForm.refundMethod !== TRANSFER_TO_GROUP_METHOD && (
                <div>
                  <label className="block mb-1 font-medium">Nominal Refund (Rp)</label>
                  <input
                    type="number" required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    disabled={cancelForm.refundMethod === 'No Refund'}
                    value={cancelForm.refundMethod === 'No Refund' ? 0 : cancelForm.refundAmount}
                    onChange={e => setCancelForm({ ...cancelForm, refundAmount: e.target.value })}
                  />
                  <p className="text-[0.6875rem] mt-1 opacity-70">Boleh kurang dari total setoran kalau ada potongan/biaya pembatalan.</p>
                </div>
                )}
                {cancelForm.refundMethod !== 'No Refund' && cancelForm.refundMethod !== TRANSFER_TO_GROUP_METHOD && (
                  <div>
                    <label className="block mb-1 font-medium">Nominal Hangus / Cancellation Fee (Rp)</label>
                    <input
                      type="number" min="0"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={Math.max(0, cancelSelectionPaid - Number(cancelForm.refundAmount || 0))}
                      onChange={e => {
                        const paid = cancelSelectionPaid;
                        const h = Math.min(paid, Math.max(0, Number(e.target.value || 0)));
                        setCancelForm({ ...cancelForm, refundAmount: paid - h });
                      }}
                    />
                    <p className="text-[0.6875rem] mt-1 opacity-70">Isi misal 3.000.000 kalau cuma DP yang hangus, sisanya otomatis jadi nominal refund. Saling nyambung sama kolom Nominal Refund di atas.</p>
                  </div>
                )}
                <div>
                  <label className="block mb-1 font-medium">Metode Refund</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={cancelForm.refundMethod}
                    onChange={e => {
                      const m = e.target.value;
                      setCancelForm({
                        ...cancelForm,
                        refundMethod: m,
                        refundAmount: m === 'No Refund' ? 0 : (cancelForm.refundMethod === 'No Refund' ? cancelSelectionPaid : cancelForm.refundAmount),
                        refundAccountId: m === 'No Refund' ? '' : cancelForm.refundAccountId
                      });
                    }}
                  >
                    <option value="Transfer Bank">Transfer Bank</option>
                    <option value="Cash / Tunai">Cash / Tunai</option>
                    <option value="Deposit / Saldo Akun">Deposit / Saldo Akun</option>
                    <option value="No Refund">No Refund (setoran hangus)</option>
                    {cancelRemainingMates.length > 0 && (
                      <option value={TRANSFER_TO_GROUP_METHOD}>Alihkan ke peserta lain di grup (bagi rata)</option>
                    )}
                  </select>
                  {cancelForm.refundMethod === 'No Refund' && (
                    <p className="text-[0.6875rem] mt-1.5 text-amber-500">Uang customer Rp {cancelSelectionPaid.toLocaleString('id-ID')} nggak dikembalikan. Nggak ada mutasi Kas/Bank, dan nominalnya otomatis jadi pendapatan perusahaan (lewat Pendapatan Diterima Dimuka sampai paketnya diakui).</p>
                  )}
                </div>
                {cancelForm.refundMethod === TRANSFER_TO_GROUP_METHOD && (() => {
                  const mates = cancelRemainingMates;
                  const plan = planGroupCancelTransfer({ cancelledList: cancelSelection, mates, cancellationFee: cancelForm.cancellationFee });
                  return (
                    <div className="space-y-3">
                      <div>
                        <label className="block mb-1 font-medium">Cancellation Fee (Rp, opsional)</label>
                        <input
                          type="number" min="0"
                          className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                          value={cancelForm.cancellationFee}
                          onChange={e => setCancelForm({ ...cancelForm, cancellationFee: e.target.value })}
                          placeholder="0"
                        />
                        <p className="text-[0.6875rem] mt-1 opacity-70">Dibagi rata ke {mates.length} peserta tersisa sebagai Biaya Tambahan "Cancellation Fee" — ikut jadi nilai transaksi invoice grup (PPN dihitung dari total, bukan terpisah).</p>
                      </div>
                      <div className={`${styles.innerBg} border rounded-lg overflow-hidden`}>
                        <div className={`px-3 py-2 text-[0.6875rem] font-semibold ${styles.textTitle}`}>Pratinjau — setoran Rp {plan.paid.toLocaleString('id-ID')} dialihkan ke:</div>
                        <table className="w-full text-[0.6875rem]">
                          <thead className={styles.tableHeaderBg}>
                            <tr><th className="px-3 py-1.5 text-left">Peserta</th><th className="px-3 py-1.5 text-right">+ Setoran</th><th className="px-3 py-1.5 text-right">+ Tagihan</th><th className="px-3 py-1.5 text-right">Sisa Tagihan</th></tr>
                          </thead>
                          <tbody>
                            {plan.rows.map(r => (
                              <tr key={r.booking.id}>
                                <td className="px-3 py-1.5">{r.booking.jamaahName || r.booking.bookingCode}</td>
                                <td className="px-3 py-1.5 text-right text-emerald-500">{r.transfer.toLocaleString('id-ID')}</td>
                                <td className="px-3 py-1.5 text-right">{(r.newTotal - r.oldTotal).toLocaleString('id-ID')}</td>
                                <td className="px-3 py-1.5 text-right">{Math.max(0, r.remainingAfter).toLocaleString('id-ID')}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {plan.carriedFee > 0 && (
                          <p className="px-3 py-2 text-[0.6875rem] text-blue-500">Termasuk Cancellation Fee dari pembatalan sebelumnya Rp {plan.carriedFee.toLocaleString('id-ID')} yang ikut di peserta ini — dipindah ke peserta tersisa supaya nilai fee di invoice tetap utuh.</p>
                        )}
                        {plan.leftover > 0 && (
                          <p className="px-3 py-2 text-[0.6875rem] text-amber-500">Rp {plan.leftover.toLocaleString('id-ID')} tidak bisa dialihkan (peserta lain sudah lunas) — tetap di Saldo Deposit pemesan.</p>
                        )}
                      </div>
                      {!selectedBookingForAction.ordererId && (
                        <p className="text-[0.6875rem] text-rose-500">Booking ini belum punya data Pemesan — isi dulu di Edit Booking, pengalihan dicatat lewat Saldo Deposit pemesan.</p>
                      )}
                    </div>
                  );
                })()}
                {cancelForm.refundMethod !== 'Deposit / Saldo Akun' && cancelForm.refundMethod !== 'No Refund' && cancelForm.refundMethod !== TRANSFER_TO_GROUP_METHOD && (
                  <div>
                    <label className="block mb-1 font-medium">Akun Kas/Bank Sumber Dana Refund</label>
                    <select
                      required
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={cancelForm.refundAccountId}
                      onChange={e => setCancelForm({ ...cancelForm, refundAccountId: e.target.value })}
                    >
                      <option value="">-- Pilih Akun --</option>
                      {financialAccounts.map(a => (
                        <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                      ))}
                    </select>
                    <p className="text-[0.6875rem] mt-1 opacity-70">Saldo akun ini akan berkurang & tercatat di Riwayat Mutasi, biar bisa direkonsiliasi.</p>
                  </div>
                )}
                <div>
                  <label className="block mb-1 font-medium">Alasan Pembatalan</label>
                  <textarea
                    required rows={3}
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    placeholder="Contoh: Sakit, kendala visa, ganti jadwal keluarga, dll."
                    value={cancelForm.reason}
                    onChange={e => setCancelForm({ ...cancelForm, reason: e.target.value })}
                  />
                </div>
                <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                  <button type="button" onClick={() => setShowActionModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                    Batal
                  </button>
                  <button type="submit" className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-lg font-medium">
                    Proses Pembatalan & Refund
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleRescheduleSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
                <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem]`}>
                  Setoran sebesar <strong className={styles.textTitle}>Rp {Number(selectedBookingForAction.totalPaid || 0).toLocaleString('id-ID')}</strong> akan otomatis dipindah (carry-over) ke booking baru.
                </div>
                <div>
                  <label className="block mb-1 font-medium">Paket / Keberangkatan Tujuan</label>
                  <SearchableSelect
                    isDark={isDark}
                    inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                    placeholder="-- Pilih Program Keberangkatan Baru --"
                    value={rescheduleForm.newPackageId}
                    onChange={(val) => setRescheduleForm({ ...rescheduleForm, newPackageId: val })}
                    options={packagesList
                      .filter(p => p.id !== selectedBookingForAction.packageId)
                      .map(p => ({
                        value: p.id,
                        label: `${p.name} (${p.code})`,
                        sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)} • Sisa Seat: ${p.quotaRemaining ?? p.quotaTotal}`,
                      }))}
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block mb-1 font-medium">Tipe Kamar</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={rescheduleForm.roomType}
                      onChange={e => setRescheduleForm({ ...rescheduleForm, roomType: e.target.value })}
                    >
                      {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => <option key={rt} value={rt}>{rt} ({cap} Orang)</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Alokasi Bus</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={rescheduleForm.busGroup}
                      onChange={e => setRescheduleForm({ ...rescheduleForm, busGroup: e.target.value })}
                    >
                      <option value="Bus 1">Bus 1</option>
                      <option value="Bus 2">Bus 2</option>
                      <option value="Bus 3">Bus 3</option>
                    </select>
                  </div>
                </div>
                <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                  <button type="button" onClick={() => setShowActionModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                    Batal
                  </button>
                  <button type="submit" className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-medium">
                    Proses Reschedule
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* MODAL SETORAN GRUP — catat 1 setoran buat 1 grup booking sekaligus,
          nominalnya dibagi rata otomatis ke semua pax di grup itu. */}
      {showGroupPaymentModal && groupPaymentTarget && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative`}>
            <button onClick={() => setShowGroupPaymentModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Wallet className="w-5 h-5 text-emerald-500" /> Catat Setoran Grup
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Kode: <span className="font-mono text-emerald-500">{groupPaymentTarget.code}</span> • Paket: <strong className={styles.textTitle}>{groupPaymentTarget.primary?.packageName || '-'}</strong>
            </p>

            <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem] mb-4 space-y-1`}>
              <div>Pemesan: <strong className={styles.textTitle}>{groupPaymentTarget.primary?.ordererName || '-'}</strong></div>
              <div>Jumlah Pax: <strong className={styles.textTitle}>{groupPaymentTarget.paxCount} Pax</strong></div>
              <div className="opacity-70 mt-1">Nominal setoran di bawah akan dibagi rata otomatis ke {groupPaymentTarget.paxCount} pax dalam grup ini.</div>
            </div>

            {crmPayment && (
              <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 mb-4 text-[0.6875rem] text-sky-500" data-testid="crm-pay-banner">
                <p className="font-semibold">Pengajuan setoran dari CRM (oleh {crmPayment.crmUserName || 'CRM'})</p>
                <p>Nominal, metode, tahap, tanggal{crmPayment.payment?.accountId ? ', dan akun' : ''} sudah terisi dari CRM. Cocokkan dengan bukti{!crmPayment.payment?.accountId ? ', pilih akun Kas/Bank penerima' : ''}, lalu simpan — pengajuan otomatis ditandai selesai.</p>
                {crmPayment.payment?.proofFileId && <p className="mt-1"><button type="button" onClick={() => openCrmProof(crmPayment.payment.proofFileId).catch(err => alert(err.message))} className="underline font-semibold" data-testid="crm-pay-proof">Lihat bukti transfer</button></p>}
              </div>
            )}
            <form onSubmit={handleGroupPaymentSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block mb-1 font-medium">Nominal Setoran (Rp)</label>
                  <input
                    type="number" required min="1"
                    placeholder="5000000"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupPaymentForm.amount}
                    onChange={e => setGroupPaymentForm({ ...groupPaymentForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Metode Bayar</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupPaymentForm.paymentMethod}
                    onChange={e => {
                      const val = e.target.value;
                      const edcMatch = edcMethods.find(m => m.name === val);
                      setGroupPaymentForm({ ...groupPaymentForm, paymentMethod: val, accountId: (edcMatch && edcMatch.accountId) ? edcMatch.accountId : groupPaymentForm.accountId });
                    }}
                  >
                    <option value="Transfer Bank">Transfer Bank</option>
                    <option value="Cash / Tunai">Cash / Tunai</option>
                    {edcMethods.length > 0 ? (
                      <optgroup label="EDC / Kartu (MDR Otomatis)">
                        {edcMethods.map(m => (
                          <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                        ))}
                      </optgroup>
                    ) : (
                      <option value="EDC / Kartu">EDC / Kartu</option>
                    )}
                    <option value="Saldo Deposit">Saldo Deposit</option>
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Tahap Pembayaran</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupPaymentForm.paymentStage}
                    onChange={e => setGroupPaymentForm({ ...groupPaymentForm, paymentStage: e.target.value })}
                  >
                    {PAYMENT_STAGES.map(st => <option key={st} value={st}>{st}</option>)}
                  </select>
                </div>
              </div>
              {groupPaymentForm.paymentMethod !== 'Saldo Deposit' && (
                <div>
                  <label className="block mb-1 font-medium">Masuk ke Akun Kas/Bank</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupPaymentForm.accountId}
                    onChange={e => setGroupPaymentForm({ ...groupPaymentForm, accountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {groupAccountsByEntity(financialAccounts).map(g => (
                      <optgroup key={g.entity} label={g.label}>
                        {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </optgroup>
                    ))}
                  </select>
                  {(() => {
                    const edcMatch = findEdcMethod(groupPaymentForm.paymentMethod);
                    if (!edcMatch) return null;
                    const mdr = computeEdcMdrAmount(groupPaymentForm.amount, edcMatch.mdrPercent);
                    return (
                      <p className="text-[0.6875rem] mt-1 text-amber-500">
                        Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                      </p>
                    );
                  })()}
                </div>
              )}
              {groupPaymentForm.paymentMethod === 'Saldo Deposit' && (() => {
                const ordererData = jamaahList.find(j => j.id === groupPaymentTarget.primary?.ordererId);
                const balance = Number(ordererData?.depositBalance || 0);
                return (
                  <p className={`text-[0.6875rem] p-2 rounded-lg ${balance > 0 ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500'}`}>
                    Saldo Deposit {groupPaymentTarget.primary?.ordererName || 'Pemesan'} saat ini: Rp {balance.toLocaleString('id-ID')}
                  </p>
                );
              })()}
              <div>
                <label className="block mb-1 font-medium">Tanggal Setoran</label>
                <DateFieldID
                  min={getBookingMinDate(groupPaymentTarget.primary?.createdAt)}
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={groupPaymentForm.date}
                  onChange={(val) => setGroupPaymentForm({ ...groupPaymentForm, date: val })}
                />
                <p className="text-[0.6875rem] mt-1 opacity-70">
                  Nggak bisa sebelum tanggal pemesanan dibuat ({getBookingMinDate(groupPaymentTarget.primary?.createdAt).split('-').reverse().join('/')}).
                </p>
              </div>
              <div>
                <label className="block mb-1 font-medium">Catatan Pembayaran</label>
                <input
                  type="text" placeholder="Catatan setoran..."
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={groupPaymentForm.notes}
                  onChange={e => setGroupPaymentForm({ ...groupPaymentForm, notes: e.target.value })}
                />
              </div>
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowGroupPaymentModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={isSavingGroupPayment} className="px-4 py-2 bg-brand-600 hover:bg-brand-500 text-white rounded-lg font-medium disabled:opacity-60 disabled:cursor-not-allowed">
                  {isSavingGroupPayment ? 'Menyimpan...' : 'Simpan Setoran'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL RIWAYAT PEMBAYARAN — nampilin TRANSAKSI setoran seperti yang
          aslinya dialami staff yang nyetor (mis. sekali setor 9 juta buat 3
          pax = 1 baris "Rp 9.000.000"), bukan pecahan per-pax hasil split yang
          kesimpen di payments_income. Baris yang beneran gabungan dari
          beberapa dokumen ditandai "(Dibagi ke N peserta)" di catatannya. */}
      {showGroupHistoryModal && (() => {
        const paymentsFlat = Object.values(groupHistoryPayments).flat();
        const transactions = buildMergedGroupTransactions(paymentsFlat);
        return (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-2xl p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => { setShowGroupHistoryModal(false); setEditingGroupPaymentId(null); }} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <History className="w-5 h-5 text-emerald-500" /> Riwayat Pembayaran
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Riwayat transaksi setoran masuk untuk pemesanan ini.
            </p>

            {canManagePayments && (() => {
              const over = (groupHistoryItems || [])
                .map(b => ({ b, ex: Math.round((groupHistoryPayments[b.id] || []).reduce((a, p) => a + (Number(p.amount) || 0), 0) - (Number(b.totalAmount) || 0)) }))
                .filter(x => x.ex > 0);
              if (over.length === 0) return null;
              const totalEx = over.reduce((a, x) => a + x.ex, 0);
              return (
                <div className="mb-4 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs flex flex-wrap items-center gap-2 justify-between">
                  <span className="text-amber-500">Kelebihan bayar <b>Rp {totalEx.toLocaleString('id-ID')}</b> di {over.length} peserta (total terbayar lebih besar dari tagihan).</span>
                  <button
                    onClick={async () => {
                      const n = await offerExcessConversion(over.map(x => x.b));
                      if (n > 0) { await fetchGroupHistoryPayments(groupHistoryItems); fetchData(); }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold"
                  >
                    Pindahkan ke Saldo Deposit
                  </button>
                </div>
              );
            })()}

            <div className={`hidden md:block overflow-x-auto max-h-[60vh] overflow-y-auto mb-4 border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg`}>
              <table className="w-full text-left text-xs">
                <thead className={`${styles.tableHeaderBg} uppercase`}>
                  <tr>
                    <th className="p-3">Tanggal</th>
                    <th className="p-3">Metode & Catatan</th>
                    <th className="p-3">Nominal</th>
                    <th className="p-3 text-center">Aksi</th>
                  </tr>
                </thead>
                <tbody className={`divide-y ${styles.tableRowBorder}`}>
                  {transactions.length === 0 ? (
                    <tr><td colSpan="4" className={`p-6 text-center ${styles.textSub}`}>Belum ada riwayat setoran pembayaran.</td></tr>
                  ) : (
                    transactions.map(tx => {
                      const singlePay = !tx.isMerged ? tx.docs[0] : null;
                      const isEditingThis = singlePay && editingGroupPaymentId === singlePay.id;
                      return (
                        <tr key={tx.key} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                          {isEditingThis && canManagePayments ? (
                            <>
                              <td className="p-2" colSpan="3">
                                <div className="grid grid-cols-3 gap-2">
                                  <DateFieldID
                                    min={getBookingMinDate(groupHistoryItems.find(b => b.id === singlePay.bookingId)?.createdAt)}
                                    className={`${styles.inputBg} p-1.5 rounded`}
                                    value={paymentEditForm.date}
                                    onChange={(val) => setPaymentEditForm({ ...paymentEditForm, date: val })}
                                  />
                                  <div className="flex gap-1">
                                    <select
                                      className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                                      value={paymentEditForm.paymentMethod}
                                      onChange={e => {
                                        const val = e.target.value;
                                        const edcMatch = edcMethods.find(m => m.name === val);
                                        setPaymentEditForm({ ...paymentEditForm, paymentMethod: val, ...((edcMatch && edcMatch.accountId && !singlePay?.groupTransactionId) ? { accountId: edcMatch.accountId } : {}) });
                                      }}
                                    >
                                      <option value="Transfer Bank">Transfer Bank</option>
                                      <option value="Cash / Tunai">Cash / Tunai</option>
                                      {edcMethods.length > 0 ? (
                                        <optgroup label="EDC / Kartu (MDR Otomatis)">
                                          {edcMethods.map(m => (
                                            <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                                          ))}
                                        </optgroup>
                                      ) : (
                                        <option value="EDC / Kartu">EDC / Kartu</option>
                                      )}
                                    </select>
                                    <input
                                      type="text"
                                      placeholder="Catatan"
                                      className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                                      value={paymentEditForm.notes}
                                      onChange={e => setPaymentEditForm({ ...paymentEditForm, notes: e.target.value })}
                                    />
                                  </div>
                                  <select
                                    className={`${styles.inputBg} p-1.5 rounded`}
                                    value={paymentEditForm.paymentStage}
                                    onChange={e => setPaymentEditForm({ ...paymentEditForm, paymentStage: e.target.value })}
                                  >
                                    {PAYMENT_STAGES.map(st => <option key={st} value={st}>Tahap: {st}</option>)}
                                  </select>
                                  <input
                                    type="number"
                                    placeholder="Nominal"
                                    className={`${styles.inputBg} p-1.5 rounded`}
                                    value={paymentEditForm.amount}
                                    onChange={e => setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })}
                                  />
                                </div>
                                {paymentEditForm.paymentMethod !== 'Saldo Deposit' && (
                                  <select
                                    className={`${styles.inputBg} p-1.5 rounded w-full mt-2`}
                                    value={paymentEditForm.accountId}
                                    onChange={e => setPaymentEditForm({ ...paymentEditForm, accountId: e.target.value })}
                                  >
                                    <option value="">-- Akun Kas/Bank --</option>
                                    {groupAccountsByEntity(financialAccounts).map(g => (
                                      <optgroup key={g.entity} label={g.label}>
                                        {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                      </optgroup>
                                    ))}
                                  </select>
                                )}
                                {(() => {
                                  const edcMatch = findEdcMethod(paymentEditForm.paymentMethod);
                                  if (!edcMatch) return null;
                                  const mdr = computeEdcMdrAmount(paymentEditForm.amount, edcMatch.mdrPercent);
                                  return (
                                    <p className="text-[0.6875rem] mt-1 text-amber-500">
                                      Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                                    </p>
                                  );
                                })()}
                              </td>
                              <td className="p-2 text-center">
                                <button onClick={() => handleSaveGroupPaymentEdit(singlePay)} disabled={savingPaymentEdit} className="px-2 py-1 bg-emerald-600 text-white text-[0.6875rem] rounded mr-1 disabled:opacity-60">
                                  {savingPaymentEdit ? 'Menyimpan...' : 'Simpan'}
                                </button>
                                <button onClick={() => setEditingGroupPaymentId(null)} className={`px-2 py-1 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-200 text-slate-700'} text-[0.6875rem] rounded`}>
                                  Batal
                                </button>
                              </td>
                            </>
                          ) : (
                            <>
                              <td className={`p-3 ${styles.textSub}`}>
                                {formatDateDDMMYYYY(tx.createdAt)}
                              </td>
                              <td className="p-3">
                                <span className={`${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-1.5 py-0.5 rounded text-[0.6875rem] mr-1`}>{tx.paymentMethod}{tx.accountName ? ` - ${tx.accountName}` : ''}</span>
                                {renderStageBadge(getEffectiveStageOf(tx.docs[0].id, groupHistoryPayments[tx.docs[0].bookingId] || []))}
                                {renderSettlementBadge(tx.docs.some(d => d.settlementStatus === 'pending') ? 'pending' : tx.docs[0].settlementStatus)}
                                <span className={styles.textSub}>{tx.notes}</span>
                              </td>
                              <td className="p-3 font-bold text-emerald-500">
                                Rp {Number(tx.amount).toLocaleString('id-ID')}
                              </td>
                              <td className="p-3 text-center">
                                {canManagePayments ? (
                                  tx.isMerged ? (
                                    // Transaksi gabungan cuma bisa dihapus (bukan diedit) — redistribusi
                                    // ulang totalnya ke N porsi peserta berisiko salah hitung.
                                    <button onClick={() => handleDeleteMergedGroupPayment(tx.docs)} className="text-rose-500 hover:underline">
                                      Hapus
                                    </button>
                                  ) : (
                                    <>
                                      <button
                                        onClick={() => {
                                          setEditingGroupPaymentId(singlePay.id);
                                          setPaymentEditForm({ amount: singlePay.amount, paymentMethod: singlePay.paymentMethod, paymentStage: getEffectiveStageOf(singlePay.id, groupHistoryPayments[singlePay.bookingId] || []), accountId: singlePay.accountId || '', notes: singlePay.notes, date: (singlePay.createdAt || '').slice(0, 10) });
                                        }}
                                        className="text-emerald-500 hover:underline mr-2"
                                      >
                                        Edit
                                      </button>
                                      <button onClick={() => handleDeleteGroupPayment(singlePay)} className="text-rose-500 hover:underline">
                                        Hapus
                                      </button>
                                    </>
                                  )
                                ) : (
                                  <span className={styles.textSub}>—</span>
                                )}
                              </td>
                            </>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="md:hidden max-h-[60vh] overflow-y-auto mb-4 space-y-3">
              {transactions.length === 0 ? (
                <p className={`p-6 text-center text-xs ${styles.textSub}`}>Belum ada riwayat setoran pembayaran.</p>
              ) : (
                transactions.map(tx => {
                  const singlePay = !tx.isMerged ? tx.docs[0] : null;
                  const isEditingThis = singlePay && editingGroupPaymentId === singlePay.id;
                  return (
                    <div key={tx.key} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-3 text-xs`}>
                      {isEditingThis && canManagePayments ? (
                        <div className="space-y-2">
                          <DateFieldID
                            min={getBookingMinDate(groupHistoryItems.find(b => b.id === singlePay.bookingId)?.createdAt)}
                            className={`w-full ${styles.inputBg} p-1.5 rounded`}
                            value={paymentEditForm.date}
                            onChange={(val) => setPaymentEditForm({ ...paymentEditForm, date: val })}
                          />
                          <div className="flex gap-1">
                            <select
                              className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                              value={paymentEditForm.paymentMethod}
                              onChange={e => {
                                const val = e.target.value;
                                const edcMatch = edcMethods.find(m => m.name === val);
                                setPaymentEditForm({ ...paymentEditForm, paymentMethod: val, ...((edcMatch && edcMatch.accountId && !singlePay?.groupTransactionId) ? { accountId: edcMatch.accountId } : {}) });
                              }}
                            >
                              <option value="Transfer Bank">Transfer Bank</option>
                              <option value="Cash / Tunai">Cash / Tunai</option>
                              {edcMethods.length > 0 ? (
                                <optgroup label="EDC / Kartu (MDR Otomatis)">
                                  {edcMethods.map(m => (
                                    <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                                  ))}
                                </optgroup>
                              ) : (
                                <option value="EDC / Kartu">EDC / Kartu</option>
                              )}
                            </select>
                            <input
                              type="text"
                              placeholder="Catatan"
                              className={`${styles.inputBg} p-1.5 rounded w-1/2`}
                              value={paymentEditForm.notes}
                              onChange={e => setPaymentEditForm({ ...paymentEditForm, notes: e.target.value })}
                            />
                          </div>
                          <select
                            className={`${styles.inputBg} p-1.5 rounded`}
                            value={paymentEditForm.paymentStage}
                            onChange={e => setPaymentEditForm({ ...paymentEditForm, paymentStage: e.target.value })}
                          >
                            {PAYMENT_STAGES.map(st => <option key={st} value={st}>Tahap: {st}</option>)}
                          </select>
                          <input
                            type="number"
                            placeholder="Nominal"
                            className={`w-full ${styles.inputBg} p-1.5 rounded`}
                            value={paymentEditForm.amount}
                            onChange={e => setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })}
                          />
                          {paymentEditForm.paymentMethod !== 'Saldo Deposit' && (
                            <select
                              className={`${styles.inputBg} p-1.5 rounded w-full`}
                              value={paymentEditForm.accountId}
                              onChange={e => setPaymentEditForm({ ...paymentEditForm, accountId: e.target.value })}
                            >
                              <option value="">-- Akun Kas/Bank --</option>
                              {groupAccountsByEntity(financialAccounts).map(g => (
                                <optgroup key={g.entity} label={g.label}>
                                  {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                </optgroup>
                              ))}
                            </select>
                          )}
                          {(() => {
                            const edcMatch = findEdcMethod(paymentEditForm.paymentMethod);
                            if (!edcMatch) return null;
                            const mdr = computeEdcMdrAmount(paymentEditForm.amount, edcMatch.mdrPercent);
                            return (
                              <p className="text-[0.6875rem] text-amber-500">
                                Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                              </p>
                            );
                          })()}
                          <div className="flex flex-wrap gap-2 pt-1">
                            <button onClick={() => handleSaveGroupPaymentEdit(singlePay)} disabled={savingPaymentEdit} className="px-2 py-1 bg-emerald-600 text-white text-[0.6875rem] rounded disabled:opacity-60">
                              {savingPaymentEdit ? 'Menyimpan...' : 'Simpan'}
                            </button>
                            <button onClick={() => setEditingGroupPaymentId(null)} className={`px-2 py-1 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-200 text-slate-700'} text-[0.6875rem] rounded`}>
                              Batal
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className={`font-bold ${styles.textTitle}`}>Rp {Number(tx.amount).toLocaleString('id-ID')}</p>
                          <div className={`mt-1 space-y-0.5 ${styles.textSub}`}>
                            <p>Tanggal: {formatDateDDMMYYYY(tx.createdAt)}</p>
                            <p>Metode: {tx.paymentMethod}{tx.accountName ? ` - ${tx.accountName}` : ''} {renderStageBadge(getEffectiveStageOf(tx.docs[0].id, groupHistoryPayments[tx.docs[0].bookingId] || []))}{renderSettlementBadge(tx.docs.some(d => d.settlementStatus === 'pending') ? 'pending' : tx.docs[0].settlementStatus)}</p>
                            {tx.notes && <p>Catatan: {tx.notes}</p>}
                          </div>
                          {canManagePayments && (
                            <div className="flex flex-wrap gap-2 mt-2">
                              {tx.isMerged ? (
                                <button onClick={() => handleDeleteMergedGroupPayment(tx.docs)} className="text-rose-500 hover:underline">
                                  Hapus
                                </button>
                              ) : (
                                <>
                                  <button
                                    onClick={() => {
                                      setEditingGroupPaymentId(singlePay.id);
                                      setPaymentEditForm({ amount: singlePay.amount, paymentMethod: singlePay.paymentMethod, paymentStage: getEffectiveStageOf(singlePay.id, groupHistoryPayments[singlePay.bookingId] || []), accountId: singlePay.accountId || '', notes: singlePay.notes, date: (singlePay.createdAt || '').slice(0, 10) });
                                    }}
                                    className="text-emerald-500 hover:underline"
                                  >
                                    Edit
                                  </button>
                                  <button onClick={() => handleDeleteGroupPayment(singlePay)} className="text-rose-500 hover:underline">
                                    Hapus
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className={`flex justify-end pt-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'} text-xs`}>
              <button onClick={() => { setShowGroupHistoryModal(false); setEditingGroupPaymentId(null); }} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                Tutup
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* MODAL EDIT BOOKING GRUP — cuma field yang emang shared se-grup (Paket,
          Pemesan, Tipe Kamar, Alokasi Bus) + opsional Tambah Setoran. Identitas
          peserta TETAP di Edit Booking per-peserta ("Aksi Lainnya"). */}
      {showGroupEditModal && groupEditTarget && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowGroupEditModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              {canManageBookings ? (<><Edit className="w-5 h-5 text-emerald-500" /> Edit Booking Grup</>) : (<><UserPlus className="w-5 h-5 text-emerald-500" /> Tambah Peserta ke Grup</>)}
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Kode: <span className="font-mono text-emerald-500">{groupEditTarget.code}</span> • {groupEditTarget.paxCount} Pax
            </p>
            {canManageBookings ? (
              <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem] mb-4`}>
                Perubahan di sini berlaku ke SEMUA peserta yang statusnya masih aktif di grup ini. Identitas peserta (nama/jamaah) nggak diubah dari sini — pakai Edit Booking per-peserta kalau cuma 1 orang yang perlu diganti datanya.
              </div>
            ) : (
              <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem] mb-4`}>
                Sebagai TC/Sales, dari sini kamu cuma bisa <strong>menambah peserta baru</strong> ke grup ini. Ganti paket, harga, biaya tambahan/diskon, atau data setoran tetap harus lewat Finance/Super Admin.
              </div>
            )}

            {/* TAMBAH PESERTA BARU — buat peserta yang nyusul belakangan, biar
                nggak perlu bikin kode booking baru terpisah. Tetap bisa dipakai
                meski grup ini udah ada riwayat setoran, karena ini aksi
                independen (nambah 1 pax baru), bukan bagian dari form edit di
                bawah yang cuma ngubah data shared pax yang sudah ada. */}
            <div className={`${styles.innerBg} p-3 rounded-xl border space-y-2.5 mb-4`}>
              <p className={`text-[0.6875rem] font-bold text-emerald-500 uppercase tracking-wider flex items-center gap-1.5`}>
                <UserPlus className="w-3.5 h-3.5" /> Tambah Peserta Baru (Nyusul)
              </p>
              <SearchableSelect
                isDark={isDark}
                inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                placeholder="-- Pilih Data Master Jamaah --"
                value={addPaxForm.jamaahId}
                onChange={(val) => setAddPaxForm({ ...addPaxForm, jamaahId: val })}
                pinnedOptions={[{ value: '__new__', label: '➕ Tambah Jamaah Baru (Belum Terdaftar)' }]}
                options={jamaahList.map(j => ({
                  value: j.id,
                  label: j.fullName,
                  sublabel: `${j.customerCode || 'CST'} - Paspor: ${j.passportNumber || 'Belum Ada'}`,
                }))}
              />

              {addPaxForm.jamaahId === '__new__' && (
                <div className="space-y-2.5">
                  <input
                    type="text"
                    placeholder="Nama Lengkap (wajib)"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={addPaxForm.newJamaah.fullName}
                    onChange={e => setAddPaxForm({ ...addPaxForm, newJamaah: { ...addPaxForm.newJamaah, fullName: e.target.value } })}
                  />
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      placeholder="No. HP / WhatsApp"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={addPaxForm.newJamaah.phone}
                      onChange={e => setAddPaxForm({ ...addPaxForm, newJamaah: { ...addPaxForm.newJamaah, phone: e.target.value } })}
                    />
                    <input
                      type="text"
                      placeholder="NIK"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={addPaxForm.newJamaah.nik}
                      onChange={e => {
                        const nik = e.target.value;
                        const nikInfo = deriveBirthInfoFromNik(nik);
                        setAddPaxForm(prev => ({
                          ...prev,
                          newJamaah: {
                            ...prev.newJamaah, nik,
                            birthDate: prev.newJamaah.birthDate || nikInfo?.birthDate || prev.newJamaah.birthDate
                          }
                        }));
                      }}
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="No. Paspor (opsional)"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={addPaxForm.newJamaah.passportNumber}
                    onChange={e => setAddPaxForm({ ...addPaxForm, newJamaah: { ...addPaxForm.newJamaah, passportNumber: e.target.value } })}
                  />
                  <div>
                    <label className="text-[0.6875rem] opacity-70 block mb-1">Tanggal Lahir (wajib — dipakai buat login Portal Jamaah)</label>
                    <DateFieldID
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={addPaxForm.newJamaah.birthDate}
                      onChange={(val) => setAddPaxForm({ ...addPaxForm, newJamaah: { ...addPaxForm.newJamaah, birthDate: val } })}
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block mb-1 font-medium">Tipe Kamar Peserta Ini</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={addPaxForm.roomType}
                  onChange={e => setAddPaxForm({ ...addPaxForm, roomType: e.target.value })}
                >
                  {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => <option key={rt} value={rt}>{rt} ({cap} Orang)</option>)}
                </select>
              </div>

              <p className="text-[0.6875rem] opacity-70">
                Paket, tanggal keberangkatan & Pemesan otomatis ikut grup ini. Setelah ditambahkan, setoran peserta ini bisa dicatat lewat "Catat Setoran Grup" atau riwayat pembayaran per-peserta.
              </p>

              <button
                type="button"
                onClick={handleAddPaxToGroup}
                className="w-full flex items-center justify-center gap-1.5 px-3 py-2 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium transition-colors"
              >
                <UserPlus className="w-3.5 h-3.5" /> Tambah Peserta Ini ke Grup
              </button>
            </div>

            {/* Form data bersama grup (paket/pemesan/kamar/bus/biaya tambahan/
                setoran) — eksklusif Finance & Super Admin. TC/Sales cuma
                lihat bagian "Tambah Peserta" di atas, form ini disembunyikan
                buat mereka sepenuhnya (bukan cuma disabled), biar nggak
                menyesatkan seolah-olah bisa mereka isi. */}
            {canManageBookings && (
            <form onSubmit={handleGroupEditSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Pilih Paket Travel</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5 opacity-60 cursor-not-allowed`}
                  placeholder="-- Pilih Program Keberangkatan --"
                  disabled
                  value={groupEditForm.packageId}
                  onChange={(val) => setGroupEditForm({ ...groupEditForm, packageId: val })}
                  options={packagesList.map(p => ({
                    value: p.id,
                    label: `${p.name} (${p.code})`,
                    sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)} • Sisa Seat: ${p.quotaRemaining ?? p.quotaTotal}`,
                  }))}
                />
                <p className="text-[0.6875rem] mt-1 text-amber-500">
                  Paket nggak bisa diganti lewat Edit Grup (biar kuota paket lama/baru selalu ke-update bener & tetap dijaga cuma Finance/Super Admin). Kalau grup ini mau pindah ke paket keberangkatan lain, pakai tombol "Reschedule Grup" (Finance/Super Admin).
                </p>
              </div>

              <div>
                <label className="block mb-1 font-medium">Pemesan (Yang Melakukan Pemesanan)</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Data Master Jamaah --"
                  value={groupEditForm.ordererId}
                  onChange={(val) => setGroupEditForm({ ...groupEditForm, ordererId: val })}
                  pinnedOptions={[{ value: '__new__', label: '➕ Tambah Pemesan Baru (Belum Terdaftar)' }]}
                  options={jamaahList.map(j => ({
                    value: j.id,
                    label: j.fullName,
                    sublabel: `${j.customerCode || 'CST'} - Paspor: ${j.passportNumber || 'Belum Ada'}`,
                  }))}
                />
              </div>

              {groupEditForm.ordererId === '__new__' && (
                <div className={`${styles.innerBg} p-3 rounded-xl border space-y-2.5`}>
                  <p className="text-[0.6875rem] font-bold text-emerald-500 uppercase tracking-wider">Data Pemesan Baru</p>
                  <input
                    type="text" required
                    placeholder="Nama Lengkap (wajib)"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditNewOrdererForm.fullName}
                    onChange={e => setGroupEditNewOrdererForm({ ...groupEditNewOrdererForm, fullName: e.target.value })}
                  />
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      placeholder="No. HP / WhatsApp"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditNewOrdererForm.phone}
                      onChange={e => setGroupEditNewOrdererForm({ ...groupEditNewOrdererForm, phone: e.target.value })}
                    />
                    <input
                      type="text"
                      placeholder="NIK"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditNewOrdererForm.nik}
                      onChange={e => {
                        const nik = e.target.value;
                        const nikInfo = deriveBirthInfoFromNik(nik);
                        setGroupEditNewOrdererForm(prev => ({
                          ...prev, nik,
                          birthDate: prev.birthDate || nikInfo?.birthDate || prev.birthDate
                        }));
                      }}
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="No. Paspor (opsional)"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditNewOrdererForm.passportNumber}
                    onChange={e => setGroupEditNewOrdererForm({ ...groupEditNewOrdererForm, passportNumber: e.target.value })}
                  />
                  <div>
                    <label className="text-[0.6875rem] opacity-70 block mb-1">Tanggal Lahir (wajib — dipakai buat login Portal Jamaah)</label>
                    <DateFieldID
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditNewOrdererForm.birthDate}
                      onChange={(val) => setGroupEditNewOrdererForm({ ...groupEditNewOrdererForm, birthDate: val })}
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tipe Kamar</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditForm.roomType}
                    onChange={e => setGroupEditForm({ ...groupEditForm, roomType: e.target.value })}
                  >
                    {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => <option key={rt} value={rt}>{rt} ({cap} Orang)</option>)}
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Alokasi Bus</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditForm.busGroup}
                    onChange={e => setGroupEditForm({ ...groupEditForm, busGroup: e.target.value })}
                  >
                    <option value="Bus 1">Bus 1</option>
                    <option value="Bus 2">Bus 2</option>
                    <option value="Bus 3">Bus 3</option>
                  </select>
                </div>
              </div>

              <div className={`${styles.innerBg} p-4 rounded-xl border space-y-3`}>
                <p className="text-[0.6875rem] font-bold text-amber-500 uppercase tracking-wider flex items-center gap-1.5">
                  <Wallet className="w-3.5 h-3.5" /> Biaya Tambahan
                </p>
                <p className="text-[0.6875rem] opacity-70 -mt-2">Tiap nominal dianggap total keseluruhan grup ini, otomatis dibagi rata ke seluruh peserta aktif.</p>
                {(groupEditForm.extraCharges || []).length > 0 && (
                  <>
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-[0.6875rem]">
                      <thead>
                        <tr className="opacity-70 text-left">
                          <th className="pb-1 pr-2 w-6">No</th>
                          <th className="pb-1 pr-2">Nama Biaya</th>
                          <th className="pb-1 pr-2">Jumlah</th>
                          <th className="pb-1 pr-2">Keterangan</th>
                          <th className="pb-1 w-14">Opsi</th>
                        </tr>
                      </thead>
                      <tbody>
                        {groupEditForm.extraCharges.map((c, idx) => (
                          <tr key={c.id} className="border-t border-white/10">
                            <td className="py-1.5 pr-2">{idx + 1}</td>
                            <td className="py-1.5 pr-2">{c.name}</td>
                            <td className="py-1.5 pr-2 whitespace-nowrap">Rp {Number(c.amount || 0).toLocaleString('id-ID')}</td>
                            <td className="py-1.5 pr-2 opacity-70">{c.notes || '-'}</td>
                            <td className="py-1.5">
                              <div className="flex items-center gap-2">
                                <button type="button" onClick={() => handleEditGroupChargeRow(c)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                                <button type="button" onClick={() => handleDeleteGroupChargeRow(c.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="md:hidden space-y-2">
                    {groupEditForm.extraCharges.map((c, idx) => (
                      <div key={c.id} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-2.5 text-[0.6875rem]`}>
                        <p className="font-bold">{idx + 1}. {c.name}</p>
                        <div className="mt-1 space-y-0.5 opacity-80">
                          <p>Jumlah: Rp {Number(c.amount || 0).toLocaleString('id-ID')}</p>
                          <p>Keterangan: {c.notes || '-'}</p>
                        </div>
                        <div className="flex items-center gap-2 mt-1.5">
                          <button type="button" onClick={() => handleEditGroupChargeRow(c)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                          <button type="button" onClick={() => handleDeleteGroupChargeRow(c.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                  </>
                )}
                <div className="grid grid-cols-3 gap-2 items-end">
                  <div>
                    <label className="block mb-1 font-medium">Nama Biaya</label>
                    <input
                      type="text" placeholder="Contoh: Visa, Tipping, Asuransi"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupChargeDraft.name}
                      onChange={e => setGroupChargeDraft({ ...groupChargeDraft, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Jumlah (Rp)</label>
                    <input
                      type="number" placeholder="0"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupChargeDraft.amount}
                      onChange={e => setGroupChargeDraft({ ...groupChargeDraft, amount: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Keterangan</label>
                    <input
                      type="text" placeholder="Opsional"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupChargeDraft.notes}
                      onChange={e => setGroupChargeDraft({ ...groupChargeDraft, notes: e.target.value })}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={handleSaveGroupChargeRow} className="flex items-center gap-1 px-3 py-2 rounded-lg bg-amber-500 text-white text-[0.6875rem] font-medium hover:bg-amber-600">
                    <Plus className="w-3.5 h-3.5" /> {editingGroupChargeId ? 'Simpan Perubahan' : 'Tambah Biaya'}
                  </button>
                  {editingGroupChargeId && (
                    <button type="button" onClick={handleCancelGroupChargeEdit} className="px-3 py-2 rounded-lg text-[0.6875rem] font-medium opacity-70 hover:opacity-100">Batal</button>
                  )}
                </div>
              </div>

              <div className={`${styles.innerBg} p-4 rounded-xl border space-y-3`}>
                <p className="text-[0.6875rem] font-bold text-orange-500 uppercase tracking-wider flex items-center gap-1.5">
                  <Wallet className="w-3.5 h-3.5" /> Potongan Harga
                </p>
                <p className="text-[0.6875rem] opacity-70 -mt-2">Tiap nominal dianggap total keseluruhan grup ini, otomatis dibagi rata ke seluruh peserta aktif.</p>
                {(groupEditForm.extraDiscounts || []).length > 0 && (
                  <>
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-[0.6875rem]">
                      <thead>
                        <tr className="opacity-70 text-left">
                          <th className="pb-1 pr-2 w-6">No</th>
                          <th className="pb-1 pr-2">Nama Diskon</th>
                          <th className="pb-1 pr-2">Jumlah</th>
                          <th className="pb-1 pr-2">Keterangan</th>
                          <th className="pb-1 w-14">Opsi</th>
                        </tr>
                      </thead>
                      <tbody>
                        {groupEditForm.extraDiscounts.map((d, idx) => (
                          <tr key={d.id} className="border-t border-white/10">
                            <td className="py-1.5 pr-2">{idx + 1}</td>
                            <td className="py-1.5 pr-2">{d.name}</td>
                            <td className="py-1.5 pr-2 whitespace-nowrap text-orange-500">- Rp {Number(d.amount || 0).toLocaleString('id-ID')}</td>
                            <td className="py-1.5 pr-2 opacity-70">{d.notes || '-'}</td>
                            <td className="py-1.5">
                              <div className="flex items-center gap-2">
                                <button type="button" onClick={() => handleEditGroupDiscountRow(d)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                                <button type="button" onClick={() => handleDeleteGroupDiscountRow(d.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="md:hidden space-y-2">
                    {groupEditForm.extraDiscounts.map((d, idx) => (
                      <div key={d.id} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-2.5 text-[0.6875rem]`}>
                        <p className="font-bold">{idx + 1}. {d.name}</p>
                        <div className="mt-1 space-y-0.5 opacity-80">
                          <p className="text-orange-500">Jumlah: - Rp {Number(d.amount || 0).toLocaleString('id-ID')}</p>
                          <p>Keterangan: {d.notes || '-'}</p>
                        </div>
                        <div className="flex items-center gap-2 mt-1.5">
                          <button type="button" onClick={() => handleEditGroupDiscountRow(d)} className="text-blue-400 hover:text-blue-300"><Edit className="w-3.5 h-3.5" /></button>
                          <button type="button" onClick={() => handleDeleteGroupDiscountRow(d.id)} className="text-red-400 hover:text-red-300"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                  </>
                )}
                <div className="grid grid-cols-3 gap-2 items-end">
                  <div>
                    <label className="block mb-1 font-medium">Nama Diskon</label>
                    <input
                      type="text" placeholder="Contoh: Diskon Early Bird"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupDiscountDraft.name}
                      onChange={e => setGroupDiscountDraft({ ...groupDiscountDraft, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Jumlah (Rp)</label>
                    <input
                      type="number" placeholder="0"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupDiscountDraft.amount}
                      onChange={e => setGroupDiscountDraft({ ...groupDiscountDraft, amount: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Keterangan</label>
                    <input
                      type="text" placeholder="Opsional"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupDiscountDraft.notes}
                      onChange={e => setGroupDiscountDraft({ ...groupDiscountDraft, notes: e.target.value })}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={handleSaveGroupDiscountRow} className="flex items-center gap-1 px-3 py-2 rounded-lg bg-orange-500 text-white text-[0.6875rem] font-medium hover:bg-orange-600">
                    <Plus className="w-3.5 h-3.5" /> {editingGroupDiscountId ? 'Simpan Perubahan' : 'Tambah Diskon'}
                  </button>
                  {editingGroupDiscountId && (
                    <button type="button" onClick={handleCancelGroupDiscountEdit} className="px-3 py-2 rounded-lg text-[0.6875rem] font-medium opacity-70 hover:opacity-100">Batal</button>
                  )}
                </div>
              </div>

              <div className={`${styles.innerBg} p-4 rounded-xl border space-y-3`}>
                <p className="text-[0.6875rem] font-bold text-emerald-500 uppercase tracking-wider flex items-center gap-1.5">
                  <Wallet className="w-3.5 h-3.5" /> Tambah Setoran (Opsional)
                </p>
                <p className="text-[0.6875rem] opacity-70 -mt-2">Kalau diisi, nominal di bawah dibagi rata otomatis ke seluruh peserta aktif di grup ini.</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block mb-1 font-medium">Nominal Setoran (Rp)</label>
                    <input
                      type="number" placeholder="5000000 (Kosongkan jika 0)"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditForm.addPaymentAmount}
                      onChange={e => setGroupEditForm({ ...groupEditForm, addPaymentAmount: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Metode Bayar</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditForm.addPaymentMethod}
                      onChange={e => {
                        const val = e.target.value;
                        const edcMatch = edcMethods.find(m => m.name === val);
                        setGroupEditForm({ ...groupEditForm, addPaymentMethod: val, addAccountId: (edcMatch && edcMatch.accountId) ? edcMatch.accountId : groupEditForm.addAccountId });
                      }}
                    >
                      <option value="Transfer Bank">Transfer Bank</option>
                      <option value="Cash / Tunai">Cash / Tunai</option>
                      {edcMethods.length > 0 ? (
                        <optgroup label="EDC / Kartu (MDR Otomatis)">
                          {edcMethods.map(m => (
                            <option key={m.id} value={m.name}>{m.name} (MDR {m.mdrPercent}%)</option>
                          ))}
                        </optgroup>
                      ) : (
                        <option value="EDC / Kartu">EDC / Kartu</option>
                      )}
                      <option value="Saldo Deposit">Saldo Deposit</option>
                    </select>
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Tahap Pembayaran</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditForm.addPaymentStage}
                      onChange={e => setGroupEditForm({ ...groupEditForm, addPaymentStage: e.target.value })}
                    >
                      {PAYMENT_STAGES.map(st => <option key={st} value={st}>{st}</option>)}
                    </select>
                  </div>
                </div>
                {groupEditForm.addPaymentMethod !== 'Saldo Deposit' && (
                  <div>
                    <label className="block mb-1 font-medium">Masuk ke Akun Kas/Bank</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={groupEditForm.addAccountId}
                      onChange={e => setGroupEditForm({ ...groupEditForm, addAccountId: e.target.value })}
                    >
                      <option value="">-- Pilih Akun --</option>
                      {groupAccountsByEntity(financialAccounts).map(g => (
                        <optgroup key={g.entity} label={g.label}>
                          {g.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                        </optgroup>
                      ))}
                    </select>
                    {(() => {
                      const edcMatch = findEdcMethod(groupEditForm.addPaymentMethod);
                      if (!edcMatch) return null;
                      const mdr = computeEdcMdrAmount(groupEditForm.addPaymentAmount, edcMatch.mdrPercent);
                      return (
                        <p className="text-[0.6875rem] mt-1 text-amber-500">
                          Metode EDC: statusnya "Menunggu Settlement" (belum masuk rekening sampai Finance catat settlement). Estimasi potongan MDR {edcMatch.mdrPercent}%: Rp {mdr.toLocaleString('id-ID')}
                        </p>
                      );
                    })()}
                  </div>
                )}
                {groupEditForm.addPaymentMethod === 'Saldo Deposit' && (() => {
                  const ordererData = jamaahList.find(j => j.id === groupEditForm.ordererId);
                  const balance = Number(ordererData?.depositBalance || 0);
                  return (
                    <p className={`text-[0.6875rem] p-2 rounded-lg ${balance > 0 ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500'}`}>
                      Saldo Deposit {ordererData ? ordererData.fullName : 'Pemesan'} saat ini: Rp {balance.toLocaleString('id-ID')}
                    </p>
                  );
                })()}
                <div>
                  <label className="block mb-1 font-medium">Tanggal Setoran</label>
                  <DateFieldID
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditForm.addPaymentDate}
                    onChange={(val) => setGroupEditForm({ ...groupEditForm, addPaymentDate: val })}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">Catatan Pembayaran</label>
                  <input
                    type="text" placeholder="Catatan setoran..."
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupEditForm.addPaymentNotes}
                    onChange={e => setGroupEditForm({ ...groupEditForm, addPaymentNotes: e.target.value })}
                  />
                </div>
              </div>

              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowGroupEditModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={isSavingGroupEdit} className="px-4 py-2 bg-brand-600 hover:bg-brand-500 text-white rounded-lg font-medium disabled:opacity-60 disabled:cursor-not-allowed">
                  {isSavingGroupEdit ? 'Menyimpan...' : 'Simpan Perubahan Grup'}
                </button>
              </div>
            </form>
            )}

            {!canManageBookings && (
              <div className={`pt-3 flex justify-end border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowGroupEditModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg text-xs`}>
                  Tutup
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL RESCHEDULE GRUP */}
      {showGroupRescheduleModal && groupRescheduleTarget && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowGroupRescheduleModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <RotateCcw className="w-5 h-5 text-blue-500" /> Reschedule Grup ke Paket Lain
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Kode: <span className="font-mono text-emerald-500">{groupRescheduleTarget.code}</span>
            </p>

            <form onSubmit={handleGroupRescheduleSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem]`}>
                Setoran yang udah dibayar masing-masing peserta akan otomatis dipindah (carry-over) apa adanya ke booking barunya masing-masing — nggak dibagi rata ulang.
              </div>
              <div>
                <label className="block mb-1 font-medium">Paket / Keberangkatan Tujuan</label>
                <SearchableSelect
                  isDark={isDark}
                  inputClassName={`${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="-- Pilih Program Keberangkatan Baru --"
                  value={groupRescheduleForm.newPackageId}
                  onChange={(val) => setGroupRescheduleForm({ ...groupRescheduleForm, newPackageId: val })}
                  options={packagesList
                    .filter(p => p.id !== groupRescheduleTarget.primary?.packageId)
                    .map(p => ({
                      value: p.id,
                      label: `${p.name} (${p.code})`,
                      sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)} • Sisa Seat: ${p.quotaRemaining ?? p.quotaTotal}`,
                    }))}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Tipe Kamar</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupRescheduleForm.roomType}
                    onChange={e => setGroupRescheduleForm({ ...groupRescheduleForm, roomType: e.target.value })}
                  >
                    {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => <option key={rt} value={rt}>{rt} ({cap} Orang)</option>)}
                  </select>
                </div>
                <div>
                  <label className="block mb-1 font-medium">Alokasi Bus</label>
                  <select
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupRescheduleForm.busGroup}
                    onChange={e => setGroupRescheduleForm({ ...groupRescheduleForm, busGroup: e.target.value })}
                  >
                    <option value="Bus 1">Bus 1</option>
                    <option value="Bus 2">Bus 2</option>
                    <option value="Bus 3">Bus 3</option>
                  </select>
                </div>
              </div>
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowGroupRescheduleModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-medium">
                  Proses Reschedule Grup
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL BATALKAN / REFUND GRUP */}
      {showGroupCancelModal && groupCancelTarget && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowGroupCancelModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Ban className="w-5 h-5 text-rose-500" /> Batalkan Grup & Refund
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>
              Kode: <span className="font-mono text-emerald-500">{groupCancelTarget.code}</span>
            </p>

            <form onSubmit={handleGroupCancelSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div className={`${styles.innerBg} p-3 rounded-lg border text-[0.6875rem]`}>
                Total sudah disetor (seluruh peserta aktif): <strong className={styles.textTitle}>Rp {groupCancelTarget.items.filter(b => (b.status || 'active') === 'active').reduce((acc, b) => acc + Number(b.totalPaid || 0), 0).toLocaleString('id-ID')}</strong>
              </div>
              <div>
                <label className="block mb-1 font-medium">Nominal Refund Total (Rp)</label>
                <input
                  type="number" required
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  disabled={groupCancelForm.refundMethod === 'No Refund'}
                  value={groupCancelForm.refundMethod === 'No Refund' ? 0 : groupCancelForm.refundAmount}
                  onChange={e => setGroupCancelForm({ ...groupCancelForm, refundAmount: e.target.value })}
                />
                <p className="text-[0.6875rem] mt-1 opacity-70">Nominal total ini akan dibagi rata otomatis ke seluruh peserta aktif di grup ini. Boleh kurang dari total setoran kalau ada potongan/biaya pembatalan.</p>
              </div>
              {groupCancelForm.refundMethod !== 'No Refund' && (() => {
                const activePaidTotal = groupCancelTarget.items.filter(b => (b.status || 'active') === 'active').reduce((acc, b) => acc + Number(b.totalPaid || 0), 0);
                const activeCount = groupCancelTarget.items.filter(b => (b.status || 'active') === 'active').length || 1;
                const hangus = Math.max(0, activePaidTotal - Number(groupCancelForm.refundAmount || 0));
                return (
                  <div>
                    <label className="block mb-1 font-medium">Nominal Hangus / Dipotong Total (Rp)</label>
                    <input
                      type="number" min="0"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={hangus}
                      onChange={e => {
                        const h = Math.min(activePaidTotal, Math.max(0, Number(e.target.value || 0)));
                        setGroupCancelForm({ ...groupCancelForm, refundAmount: activePaidTotal - h });
                      }}
                    />
                    <p className="text-[0.6875rem] mt-1 opacity-70">Total untuk seluruh grup ({activeCount} peserta). Contoh DP hangus 3 juta/pax x {activeCount} pax = {(3000000 * activeCount).toLocaleString('id-ID')}, sisanya otomatis jadi nominal refund.</p>
                  </div>
                );
              })()}
              <div>
                <label className="block mb-1 font-medium">Metode Refund</label>
                <select
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={groupCancelForm.refundMethod}
                  onChange={e => {
                    const m = e.target.value;
                    const activePaid = groupCancelTarget.items.filter(b => (b.status || 'active') === 'active').reduce((acc, b) => acc + Number(b.totalPaid || 0), 0);
                    setGroupCancelForm({
                      ...groupCancelForm,
                      refundMethod: m,
                      refundAmount: m === 'No Refund' ? 0 : (groupCancelForm.refundMethod === 'No Refund' ? activePaid : groupCancelForm.refundAmount),
                      refundAccountId: m === 'No Refund' ? '' : groupCancelForm.refundAccountId
                    });
                  }}
                >
                  <option value="Transfer Bank">Transfer Bank</option>
                  <option value="Cash / Tunai">Cash / Tunai</option>
                  <option value="Deposit / Saldo Akun">Deposit / Saldo Akun</option>
                  <option value="No Refund">No Refund (setoran hangus)</option>
                </select>
                {groupCancelForm.refundMethod === 'No Refund' && (
                  <p className="text-[0.6875rem] mt-1.5 text-amber-500">Seluruh setoran peserta aktif grup ini nggak dikembalikan. Nggak ada mutasi Kas/Bank, dan nominalnya otomatis jadi pendapatan perusahaan (lewat Pendapatan Diterima Dimuka sampai paketnya diakui).</p>
                )}
              </div>
              {groupCancelForm.refundMethod !== 'Deposit / Saldo Akun' && groupCancelForm.refundMethod !== 'No Refund' && (
                <div>
                  <label className="block mb-1 font-medium">Akun Kas/Bank Sumber Dana Refund</label>
                  <select
                    required
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                    value={groupCancelForm.refundAccountId}
                    onChange={e => setGroupCancelForm({ ...groupCancelForm, refundAccountId: e.target.value })}
                  >
                    <option value="">-- Pilih Akun --</option>
                    {financialAccounts.map(a => (
                      <option key={a.id} value={a.id}>{a.name} · {entityOfAccount(a)} (Rp {Number(a.balance || 0).toLocaleString('id-ID')})</option>
                    ))}
                  </select>
                  <p className="text-[0.6875rem] mt-1 opacity-70">Saldo akun ini akan berkurang & tercatat di Riwayat Mutasi, biar bisa direkonsiliasi.</p>
                </div>
              )}
              <div>
                <label className="block mb-1 font-medium">Alasan Pembatalan</label>
                <textarea
                  required rows={3}
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  placeholder="Contoh: Sakit, kendala visa, ganti jadwal keluarga, dll."
                  value={groupCancelForm.reason}
                  onChange={e => setGroupCancelForm({ ...groupCancelForm, reason: e.target.value })}
                />
              </div>
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowGroupCancelModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-lg font-medium">
                  Proses Pembatalan & Refund Grup
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL ROOMING LIST */}
      {showRoomingModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full ${roomingTab === 'manifest' ? 'max-w-7xl' : 'max-w-3xl'} p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowRoomingModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <DoorOpen className="w-5 h-5 text-emerald-500" /> Rooming List & Manifest
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>Kelompokkan jamaah ke dalam kamar dan siapkan manifest per program keberangkatan.</p>

            <div className="flex gap-1 mb-4">
              {[['rooming', 'Rooming List'], ['manifest', 'Manifest']].map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setRoomingTab(k)}
                  className={`px-4 py-1.5 rounded-lg text-xs font-medium ${roomingTab === k ? 'bg-emerald-600 text-white' : (isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200')}`}
                >{label}</button>
              ))}
            </div>

            <div className="mb-4">
              <label className="block mb-1 text-xs font-medium">Pilih Program Keberangkatan</label>
              <SearchableSelect
                isDark={isDark}
                inputClassName={`${styles.inputBg} rounded-lg p-2.5 text-xs`}
                placeholder="-- Pilih Paket --"
                value={roomingPackageId}
                onChange={(val) => setRoomingPackageId(val)}
                options={packagesList.map(p => ({
                  value: p.id,
                  label: `${p.name} (${p.code})`,
                  sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)}`,
                }))}
              />
            </div>

            {roomingPackageId && roomingTab === 'rooming' && (
              <>
                <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                  <div className="text-[0.6875rem] flex flex-wrap gap-2">
                    {Object.entries(ROOM_CAPACITY).map(([rt, cap]) => {
                      const count = roomingBookingsForPackage.filter(b => b.roomType === rt).length;
                      if (count === 0) return null;
                      return (
                        <span key={rt} className={`px-2.5 py-1 rounded-full ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'}`}>
                          {rt}: {count} orang ({Math.ceil(count / cap)} kamar)
                        </span>
                      );
                    })}
                    {(() => {
                      const unset = roomingBookingsForPackage.filter(b => !ROOM_CAPACITY[b.roomType]).length;
                      return unset > 0 ? (
                        <span className="px-2.5 py-1 rounded-full bg-amber-500/10 text-amber-500 border border-amber-500/20">
                          Belum diatur: {unset} orang
                        </span>
                      ) : null;
                    })()}
                  </div>
                  <div className="flex gap-2">
                    {canManageRoomTypes && (
                      <button
                        onClick={() => setShowRoomTypeManager(true)}
                        className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium`}
                      >
                        <Edit className="w-3.5 h-3.5" /> Kelola Tipe Kamar
                      </button>
                    )}
                    <button
                      onClick={() => handleAutoAssignRooms(roomingBookingsForPackage)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium"
                    >
                      <Wand2 className="w-3.5 h-3.5" /> Auto-Isi Kamar
                    </button>
                    <button
                      onClick={() => handlePrintRoomingList(roomingBookingsForPackage, roomingPackage)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium`}
                    >
                      <Printer className="w-3.5 h-3.5" /> Cetak
                    </button>
                  </div>
                </div>

                <div className={`hidden md:block border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg overflow-hidden`}>
                  <table className="w-full text-left text-xs">
                    <thead className={`${styles.tableHeaderBg} uppercase`}>
                      <tr>
                        <th className="p-3">Kode Booking</th>
                        <th className="p-3">Jamaah</th>
                        <th className="p-3">Tipe Kamar</th>
                        <th className="p-3">No. Kamar</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {roomingBookingsForPackage.length === 0 ? (
                        <tr><td colSpan="4" className={`p-6 text-center ${styles.textSub}`}>Belum ada jamaah aktif di paket ini.</td></tr>
                      ) : (
                        roomingBookingsForPackage.map(b => (
                          <tr key={b.id}>
                            <td className={`p-3 font-mono text-[0.6875rem] ${styles.textSub}`}>{b.groupBookingCode || b.bookingCode || '-'}</td>
                            <td className={`p-3 font-medium ${styles.textTitle}`}>{b.jamaahName}</td>
                            <td className="p-3">
                              <select
                                value={ROOM_CAPACITY[b.roomType] ? b.roomType : ''}
                                onChange={(e) => handleSaveRoomType(b.id, e.target.value)}
                                className={`${styles.inputBg} rounded-lg p-1.5 text-xs`}
                              >
                                <option value="">Belum diatur</option>
                                {Object.keys(ROOM_CAPACITY).map(rt => <option key={rt} value={rt}>{rt}</option>)}
                              </select>
                            </td>
                            <td className="p-3">
                              <input
                                type="text"
                                defaultValue={b.roomLabel || ''}
                                placeholder="Cth: Q1"
                                onBlur={(e) => handleSaveRoomLabel(b.id, e.target.value)}
                                className={`w-24 ${styles.inputBg} rounded-lg p-1.5 text-xs`}
                              />
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="md:hidden space-y-3">
                  {roomingBookingsForPackage.length === 0 ? (
                    <p className={`p-6 text-center text-xs ${styles.textSub}`}>Belum ada jamaah aktif di paket ini.</p>
                  ) : (
                    roomingBookingsForPackage.map(b => (
                      <div key={b.id} className={`${styles.innerBg} border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-3 text-xs`}>
                        <p className={`font-bold ${styles.textTitle}`}>{b.jamaahName}</p>
                        <p className={`font-mono text-[0.6875rem] ${styles.textSub}`}>Kode: {b.groupBookingCode || b.bookingCode || '-'}</p>
                        <div className="mt-2">
                          <label className="block mb-1 font-medium">Tipe Kamar</label>
                          <select
                                value={ROOM_CAPACITY[b.roomType] ? b.roomType : ''}
                                onChange={(e) => handleSaveRoomType(b.id, e.target.value)}
                                className={`${styles.inputBg} rounded-lg p-1.5 text-xs`}
                              >
                                <option value="">Belum diatur</option>
                                {Object.keys(ROOM_CAPACITY).map(rt => <option key={rt} value={rt}>{rt}</option>)}
                              </select>
                        </div>
                        <div className="mt-2">
                          <label className="block mb-1 font-medium">No. Kamar</label>
                          <input
                            type="text"
                            defaultValue={b.roomLabel || ''}
                            placeholder="Cth: Q1"
                            onBlur={(e) => handleSaveRoomLabel(b.id, e.target.value)}
                            className={`w-24 ${styles.inputBg} rounded-lg p-1.5 text-xs`}
                          />
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {roomingPackageId && roomingTab === 'manifest' && (
              <>
                <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                  <p className={`text-[0.6875rem] ${styles.textSub}`}>
                    {roomingBookingsForPackage.length} jamaah aktif{(roomingPackage?.tourLeaders || []).length > 0 ? ` + ${(roomingPackage.tourLeaders).length} Tour Leader` : ''}. Klik nama jamaah buat edit lengkap di Data Master Jamaah, atau isi cepat langsung di tabel, lalu export ke Excel.
                  </p>
                  {canManageRoomTypes && (
                    <button
                      onClick={() => setShowTlPicker(true)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium`}
                    >
                      <UserPlus className="w-3.5 h-3.5" /> Tambah Tour Leader
                    </button>
                  )}
                  {canManageRoomTypes && (
                    <button
                      onClick={() => setShowManifestImport(true)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} rounded-lg text-[0.6875rem] font-medium`}
                    >
                      <Upload className="w-3.5 h-3.5" /> Import dari File
                    </button>
                  )}
                  <button
                    onClick={() => handleExportManifest(manifestRows, roomingPackage)}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[0.6875rem] font-medium"
                  >
                    <Printer className="w-3.5 h-3.5" /> Export Excel
                  </button>
                </div>
                <div className={`border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg overflow-x-auto`}>
                  <table className="w-full text-left text-xs min-w-[1250px]">
                    <thead className={`${styles.tableHeaderBg} uppercase`}>
                      <tr>
                        <th className="p-2 whitespace-nowrap">No</th>
                        <th className="p-2 whitespace-nowrap">Kode</th>
                        <th className="p-2 whitespace-nowrap">TC</th>
                        <th className="p-2 whitespace-nowrap text-center" title="Centang kalau data orang ini sudah dicek">
                          Cek ({manifestRows.filter(r => r.manifestChecked).length}/{manifestRows.length})
                        </th>
                        <th className="p-2 whitespace-nowrap">Name</th>
                        <th className="p-2 whitespace-nowrap">Paspor No.</th>
                        <th className="p-2 whitespace-nowrap">F/M</th>
                        <th className="p-2 whitespace-nowrap">Place of Birth</th>
                        <th className="p-2 whitespace-nowrap">Date of Birth</th>
                        <th className="p-2 whitespace-nowrap">Age</th>
                        <th className="p-2 whitespace-nowrap">Date of Issue</th>
                        <th className="p-2 whitespace-nowrap">Date of Expiry</th>
                        <th className="p-2 whitespace-nowrap">Issuing Office</th>
                        <th className="p-2 whitespace-nowrap">Room</th>
                        <th className="p-2 whitespace-nowrap">Number</th>
                        <th className="p-2 whitespace-nowrap">Note</th>
                            <th className="p-2 whitespace-nowrap">Note 2</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${styles.tableRowBorder}`}>
                      {manifestRows.length === 0 ? (
                        <tr><td colSpan="15" className={`p-6 text-center ${styles.textSub}`}>Belum ada jamaah aktif di paket ini.</td></tr>
                      ) : (
                        manifestRows.map((b, i) => {
                          const j = jamaahList.find(x => x.id === b.jamaahId) || jamaahList.find(x => x.fullName === b.jamaahName) || {};
                          const cell = `w-full ${styles.inputBg} rounded p-1 text-[0.6875rem]`;
                          const txt = (field, w = '') => (
                            <input
                              type="text"
                              key={`${j.id}-${field}-${j[field] || ''}`}
                              defaultValue={j[field] || ''}
                              onBlur={(e) => { if (e.target.value !== (j[field] || '')) handleSaveJamaahField(j.id, field, e.target.value.trim()); }}
                              className={`${cell} ${w}`}
                            />
                          );
                          const dt = (field) => (
                            <DateFieldID
                              value={j[field] || ''}
                              onChange={(v) => { if (v !== (j[field] || '')) handleSaveJamaahField(j.id, field, v); }}
                              className={`${cell} min-w-[110px]`}
                            />
                          );
                          return (
                            <tr key={b.id}>
                              <td className="p-2">{i + 1}</td>
                              <td className={`p-2 font-mono text-[0.6875rem] ${styles.textSub}`}>
                                {b.isTL ? (
                                  <span className="inline-flex items-center gap-1">
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/20 font-sans font-semibold">TL</span>
                                    {canManageRoomTypes && (
                                      <button type="button" title="Hapus Tour Leader" onClick={() => handleRemoveTourLeader(b.jamaahId)} className="text-rose-500 hover:bg-rose-500/10 rounded p-0.5"><Trash2 className="w-3 h-3" /></button>
                                    )}
                                  </span>
                                ) : (b.groupBookingCode || b.bookingCode || '-')}
                              </td>
                              <td className="p-2 whitespace-nowrap">{manifestTcName(b) || '-'}</td>
                              <td className="p-2 text-center">
                                <input
                                  type="checkbox"
                                  className="w-4 h-4 accent-emerald-500 cursor-pointer align-middle"
                                  checked={b.manifestChecked === true}
                                  onChange={(e) => handleToggleManifestCheck(b, e.target.checked)}
                                  title={b.manifestChecked
                                    ? `Dicek${b.manifestCheckedBy ? ' oleh ' + b.manifestCheckedBy : ''}${b.manifestCheckedAt ? ' · ' + new Date(b.manifestCheckedAt).toLocaleString('id-ID') : ''}`
                                    : 'Tandai sudah dicek'}
                                />
                              </td>
                              <td className={`p-2 font-medium whitespace-nowrap ${styles.textTitle}`}>
                                {j.id ? (
                                  <a
                                    href={`/dashboard?jamaah=${encodeURIComponent(j.id)}#jamaah`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title="Buka & edit di Data Master Jamaah (tab baru)"
                                    className="text-emerald-500 hover:underline text-left"
                                  >{b.jamaahName}</a>
                                ) : b.jamaahName}
                              </td>
                              <td className="p-2">{txt('passportNumber', 'w-28')}</td>
                              <td className="p-2">{j.gender === 'P' ? 'F' : j.gender === 'L' ? 'M' : '-'}</td>
                              <td className="p-2">{txt('birthPlace', 'w-28')}</td>
                              <td className="p-2">{dt('birthDate')}</td>
                              <td className="p-2">{calcAge(j.birthDate)}</td>
                              <td className="p-2">{dt('passportIssueDate')}</td>
                              <td className="p-2">{dt('passportExpiry')}</td>
                              <td className="p-2">{txt('passportIssuingOffice', 'w-28')}</td>
                              <td className="p-2 uppercase">{b.isTL ? 'TL' : (ROOM_CAPACITY[b.roomType] ? b.roomType : '-')}</td>
                              <td className="p-2">
                                {b.isTL && canManageRoomTypes ? (
                                  <input
                                    type="text"
                                    defaultValue={b.roomLabel || ''}
                                    placeholder="-"
                                    onBlur={(e) => { if (e.target.value !== (b.roomLabel || '')) handleSaveTlRoomLabel(b.jamaahId, e.target.value.trim()); }}
                                    className={`w-16 ${styles.inputBg} rounded p-1 text-[0.6875rem]`}
                                  />
                                ) : (b.roomLabel || '-')}
                              </td>
                              <td className="p-2">
                                <input
                                  type="text"
                                  key={`${b.id}-note-${(b.isTL ? b.note : b.manifestNote) || ''}`}
                                  defaultValue={(b.isTL ? b.note : b.manifestNote) || ''}
                                  placeholder="Catatan..."
                                  onBlur={(e) => { if (e.target.value !== ((b.isTL ? b.note : b.manifestNote) || '')) handleSaveManifestNote(b, e.target.value.trim()); }}
                                  className={`w-40 ${styles.inputBg} rounded p-1 text-[0.6875rem]`}
                                />
                              </td>
                              <td className="p-2">
                                <input
                                  type="text"
                                  key={`${b.id}-note2-${(b.isTL ? b.note2 : b.manifestNote2) || ''}`}
                                  defaultValue={(b.isTL ? b.note2 : b.manifestNote2) || ''}
                                  placeholder="Catatan 2..."
                                  onBlur={(e) => { if (e.target.value !== ((b.isTL ? b.note2 : b.manifestNote2) || '')) handleSaveManifestNote(b, e.target.value.trim(), 2); }}
                                  className={`w-40 ${styles.inputBg} rounded p-1 text-[0.6875rem]`}
                                />
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* MODAL IMPORT MANIFEST DARI FILE LAMA (Google Sheet / Excel / CSV) */}
      {showManifestImport && roomingPackage && (
        <ManifestImportModal
          isDark={isDark}
          styles={styles}
          pkg={roomingPackage}
          bookings={roomingBookingsForPackage}
          jamaahList={jamaahList}
          roomTypeNames={Object.keys(ROOM_CAPACITY)}
          currentUser={currentUser}
          onClose={() => setShowManifestImport(false)}
          onDone={refreshRoomingData}
        />
      )}

      {/* MODAL TAMBAH TOUR LEADER */}
      {showTlPicker && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-[60]">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative`}>
            <button onClick={() => setShowTlPicker(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
            <h3 className="text-lg font-bold mb-1">Tambah Tour Leader</h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>Pilih dari Data Master Jamaah. Kalau belum ada, daftarkan dulu di menu Data Master Jamaah (data paspor ikut sinkron ke manifest).</p>
            <label className="block mb-1 text-xs font-medium">Nama</label>
            <SearchableSelect
              isDark={isDark}
              inputClassName={`${styles.inputBg} rounded-lg p-2.5 text-xs`}
              placeholder="-- Cari nama / kode --"
              value={tlPickId}
              onChange={(val) => setTlPickId(val)}
              options={jamaahList
                .filter(j => !(roomingPackage?.tourLeaders || []).some(t => t.jamaahId === j.id))
                .map(j => ({ value: j.id, label: j.fullName || '-', sublabel: j.customerCode || '' }))}
            />
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setShowTlPicker(false)} className={`px-4 py-2 rounded-lg text-xs ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'}`}>Batal</button>
              <button onClick={handleAddTourLeader} disabled={savingTl || !tlPickId} className="px-4 py-2 bg-brand-600 hover:bg-brand-500 disabled:opacity-50 text-white rounded-lg text-xs font-medium">{savingTl ? 'Menyimpan...' : 'Tambahkan'}</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL KELOLA TIPE KAMAR */}
      {showRoomTypeManager && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-[60]">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowRoomTypeManager(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
            <h3 className="text-lg font-bold mb-1">Kelola Tipe Kamar</h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>Atur kategori kamar dan kapasitasnya. Ini yang muncul di dropdown Rooming List.</p>
            <div className="space-y-2 mb-4">
              {Object.entries(ROOM_CAPACITY).map(([name, cap]) => {
                const rt = roomTypeDocs.find(r => r.name === name) || { id: name.toLowerCase(), name, capacity: cap };
                return (
                  <div key={name} className={`flex items-center gap-2 border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg p-2`}>
                    <span className={`flex-1 text-xs font-medium ${styles.textTitle}`}>{name}</span>
                    <input
                      type="number" min="1" max="20"
                      defaultValue={cap}
                      key={`${name}-${cap}`}
                      onBlur={(e) => { if (Number(e.target.value) !== cap) handleUpdateRoomTypeCapacity(rt, e.target.value); }}
                      className={`w-16 ${styles.inputBg} rounded-lg p-1.5 text-xs`}
                    />
                    <span className={`text-[0.6875rem] ${styles.textSub}`}>orang</span>
                    <button onClick={() => handleDeleteRoomType(rt)} className="p-1.5 text-rose-500 hover:bg-rose-500/10 rounded-lg" title="Hapus"><Trash2 className="w-3.5 h-3.5" /></button>
                  </div>
                );
              })}
            </div>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <label className="block mb-1 text-xs font-medium">Tipe Baru</label>
                <input type="text" value={newRoomType.name} onChange={(e) => setNewRoomType({ ...newRoomType, name: e.target.value })} placeholder="Cth: Single" className={`w-full ${styles.inputBg} rounded-lg p-2 text-xs`} />
              </div>
              <div className="w-20">
                <label className="block mb-1 text-xs font-medium">Kapasitas</label>
                <input type="number" min="1" max="20" value={newRoomType.capacity} onChange={(e) => setNewRoomType({ ...newRoomType, capacity: e.target.value })} placeholder="1" className={`w-full ${styles.inputBg} rounded-lg p-2 text-xs`} />
              </div>
              <button onClick={handleAddRoomType} disabled={savingRoomType} className="px-3 py-2 bg-brand-600 hover:bg-brand-500 disabled:opacity-50 text-white rounded-lg text-xs font-medium">
                {savingRoomType ? '...' : 'Tambah'}
              </button>
            </div>
            <p className={`text-[0.6875rem] ${styles.textSub} mt-3`}>Tipe yang masih dipakai jamaah aktif nggak bisa dihapus. Mengubah tipe di sini nggak mengubah harga booking.</p>
          </div>
        </div>
      )}

      {/* MODAL KIRIM FEEDBACK MASSAL */}
      {showBulkFeedbackModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowBulkFeedbackModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>

            <h3 className={`text-lg font-bold ${styles.textTitle} mb-1 flex items-center gap-2`}>
              <Star className="w-5 h-5 text-amber-500" /> Kirim Feedback Massal
            </h3>
            <p className={`text-xs ${styles.textSub} mb-4`}>Pilih program keberangkatan yang udah pulang, terus kirim link review ke tiap jamaah satu-satu dari daftar ini.</p>

            <div className="mb-4">
              <label className="block mb-1 text-xs font-medium">Pilih Program Keberangkatan</label>
              <SearchableSelect
                isDark={isDark}
                inputClassName={`${styles.inputBg} rounded-lg p-2.5 text-xs`}
                placeholder="-- Pilih Paket --"
                value={bulkFeedbackPackageId}
                onChange={(val) => { setBulkFeedbackPackageId(val); setSentFeedbackIds([]); }}
                options={packagesList.map(p => ({
                  value: p.id,
                  label: `${p.name} (${p.code})`,
                  sublabel: `Berangkat: ${formatDateDDMMYYYY(p.departureDate)}`,
                }))}
              />
            </div>

            {bulkFeedbackPackageId && (
              <>
                <div className="flex items-center justify-between mb-2 text-[0.6875rem]">
                  <span className={styles.textSub}>{bulkFeedbackBookings.length} jamaah di paket ini</span>
                  <span className="text-emerald-500 font-semibold">{sentFeedbackIds.length} sudah dikirim</span>
                </div>

                <div className={`border ${isDark ? 'border-slate-800' : 'border-slate-200'} rounded-lg divide-y ${styles.tableRowBorder} overflow-hidden`}>
                  {bulkFeedbackBookings.length === 0 ? (
                    <div className={`p-6 text-center ${styles.textSub} text-xs`}>Belum ada jamaah aktif di paket ini.</div>
                  ) : (
                    bulkFeedbackBookings.map(b => {
                      const jamaahData = (jamaahList.find(j => j.id === b.jamaahId) || jamaahList.find(j => j.fullName === b.jamaahName));
                      const hasPhone = !!jamaahData?.phone;
                      const isSent = sentFeedbackIds.includes(b.id);
                      return (
                        <div key={b.id} className="flex items-center justify-between p-3 text-xs">
                          <div>
                            <p className={`font-medium ${styles.textTitle}`}>{b.jamaahName}</p>
                            <p className={styles.textSub}>{hasPhone ? jamaahData.phone : 'No. HP belum diisi'}</p>
                          </div>
                          <button
                            onClick={() => {
                              handleShareFeedbackLink(b);
                              setSentFeedbackIds(prev => prev.includes(b.id) ? prev : [...prev, b.id]);
                            }}
                            disabled={!hasPhone}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.6875rem] font-medium transition-colors ${
                              isSent
                                ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                                : hasPhone
                                  ? 'bg-amber-500 hover:bg-amber-400 text-white'
                                  : `${isDark ? 'bg-slate-800 text-slate-600' : 'bg-slate-100 text-slate-400'} cursor-not-allowed`
                            }`}
                          >
                            {isSent ? <><Check className="w-3.5 h-3.5" /> Terkirim</> : <><Star className="w-3.5 h-3.5" /> Kirim</>}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
