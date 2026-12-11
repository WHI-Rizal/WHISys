'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { db } from '@/lib/firebase';
import { collection, addDoc, getDocs, doc, updateDoc, deleteDoc, query, where, writeBatch } from 'firebase/firestore';
import { Users, Plus, Search, Edit, Trash2, X, AlertCircle, UserCheck, Plane, UserPlus, Loader2, RotateCcw, SearchX, CheckCircle2, ChevronDown } from 'lucide-react';
import TourLeaderRecap from '@/components/TourLeaderRecap';
import Drawer from '@/components/Drawer';
import JamaahForm from '@/components/jamaah/JamaahForm';
import JamaahTable from '@/components/jamaah/JamaahTable';
import { logActivity } from '../../lib/activityLog';
import { getNextCustomerCode as getNextCustomerCodeAtomic } from '../../lib/customerCode';
import { parseNikBirthInfo } from '../../lib/nik';
import {
  EMPTY_FORM, FIELD_LABELS, formFromItem, normalizeForm, changedFields, validateJamaah, findDuplicates,
  matchesSearch, cleanPhone, digitsOnly, cleanPassportNumber, isPassportExpiringSoon,
} from '../../lib/jamaahUtils';

// Paspor dianggap "bermasalah" kalau expired-nya kurang dari 6 bulan dari hari ini (termasuk yang udah
// lewat). Logikanya (di lib/jamaahUtils.js) SAMA PERSIS dengan kartu "Paspor < 6 Bulan Expired" di
// Dashboard Utama (page.js), biar angka di kartu & jumlah baris hasil filter di sini selalu cocok.

const FORM_ID = 'jamaah-form';
const PAGE_SIZE = 60;

// Kartu ringkasan sekaligus tombol filter. Didefinisikan di luar komponen supaya tidak di-mount ulang tiap render.
function StatTile({ label, value, hint, tone = 'slate', active = false, onClick, isDark, disabled = false }) {
  const tones = {
    slate: isDark ? 'text-slate-200' : 'text-slate-800',
    amber: 'text-amber-500',
    rose: 'text-rose-500',
  };
  return (
    <button
      type="button" onClick={onClick} disabled={disabled} aria-pressed={active}
      className={`rounded-2xl border p-4 text-left transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${active ? 'border-brand-500 ring-1 ring-brand-500/40 ' : ''}${isDark ? 'border-slate-800 bg-slate-900 hover:bg-slate-800/60' : 'border-slate-200 bg-white shadow-sm hover:border-slate-300'} ${disabled ? 'cursor-default' : ''}`}
    >
      <span className={`block text-[0.6875rem] font-medium uppercase tracking-wider ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>{label}</span>
      <span className={`mt-1 block text-2xl font-bold tabular-nums ${tones[tone]}`}>{value}</span>
      {hint && <span className={`mt-0.5 block text-[0.6875rem] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>{hint}</span>}
    </button>
  );
}

export default function JamaahModule({ theme = 'dark', currentUser = null, userRole = '', targetJamaahId = null, onTargetHandled = null, initialPassportFilter = false, onPassportFilterHandled = null, onOpenManifest = null }) {
  // Audit 2 Des 2026: hapus data jamaah cuma Finance & Super Admin
  // (sinkron dengan firestore.rules match /jamaah — allow delete).
  const roleLc = String(userRole || currentUser?.role || '').toLowerCase();
  const canDeleteJamaah = roleLc.includes('super') || roleLc === 'admin' || roleLc === 'finance';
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

  // 3 tab dalam 1 halaman — biar nggak nambah menu baru di sidebar: Data
  // Jamaah (customer), TC/Sales (Data Master), Komisi TC/Sales (tracking +
  // pembayaran, dihitung dari field closingSourceType/closingCommissionAmount
  // yang diisi pas registrasi booking di modul Booking & Manifest).
  const [activeTab, setActiveTab] = useState('jamaah');

  const [jamaahList, setJamaahList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  // Filter "cuma paspor < 6 bulan expired" — bisa dinyalain dari kartu di
  // Dashboard Utama (initialPassportFilter) atau tombol di toolbar modul ini.
  const [passportFilter, setPassportFilter] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [isSavingJamaah, setIsSavingJamaah] = useState(false);

  // Sort tabel Data Master Jamaah — klik header "Kode CST" atau "Nama
  // Lengkap" buat urutin (klik lagi buat kebalik arahnya). Ini yang bikin
  // gampang nyari Kode Jamaah kembar: kalau diurutin per kode, dua data yang
  // kodenya sama bakal langsung nempel bersebelahan di tabel, gampang keliatan.
  const [sortField, setSortField] = useState('customerCode');
  const [sortDir, setSortDir] = useState('asc');

  const handleSort = (field) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('asc');
    }
  };

  const [formData, setFormData] = useState({ ...EMPTY_FORM });
  const [initialForm, setInitialForm] = useState({ ...EMPTY_FORM });
  const [formKey, setFormKey] = useState(0);
  const [showAllErrors, setShowAllErrors] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [toast, setToast] = useState(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [missingBirthFilter, setMissingBirthFilter] = useState(false);
  const [missingPhoneFilter, setMissingPhoneFilter] = useState(false);

  const setField = (key, value) => setFormData((prev) => ({ ...prev, [key]: value }));

  // Dipanggil tiap NIK diubah. Kalau NIK 16 digit valid, Tanggal Lahir diisi dari situ HANYA kalau masih
  // kosong, dan Jenis Kelamin diisi HANYA kalau belum dipilih (isian yang sudah diketik/dipilih staf tidak
  // pernah ditimpa; kalau beda dengan NIK, form cuma menampilkan saran "Terapkan").
  const handleNikChange = (nikValue) => {
    setFormData((prev) => {
      const next = { ...prev, nik: nikValue };
      const info = parseNikBirthInfo(nikValue);
      if (info) {
        if (!prev.birthDate) next.birthDate = info.birthDate;
        if (!prev.gender) next.gender = info.gender;
      }
      return next;
    });
  };

  const showToast = (msg, action = null) => setToast({ msg, action, id: Date.now() });
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), toast.action ? 8000 : 4500);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- Turunan form (validasi, duplikat, perubahan belum disimpan) ----
  const isEdit = !!editingId;
  const { errors: baseErrors, warnings } = useMemo(
    () => validateJamaah(formData, isEdit ? initialForm : null),
    [formData, initialForm, isEdit]
  );
  const duplicates = useMemo(
    () => (drawerOpen ? findDuplicates(formData, jamaahList, editingId) : { nik: [], passportNumber: [], phone: [], fullName: [] }),
    [drawerOpen, formData, jamaahList, editingId]
  );
  const errors = { ...baseErrors };
  // NIK / paspor ganda diblokir (kecuali data lama yang nilainya tidak diubah).
  if (duplicates.nik.length && (!isEdit || digitsOnly(formData.nik) !== digitsOnly(initialForm.nik))) {
    errors.nik = errors.nik || 'NIK ini sudah terdaftar atas jamaah lain.';
  }
  if (duplicates.passportNumber.length && (!isEdit || cleanPassportNumber(formData.passportNumber) !== cleanPassportNumber(initialForm.passportNumber))) {
    errors.passportNumber = errors.passportNumber || 'Nomor paspor ini sudah terdaftar atas jamaah lain.';
  }
  const isDirty = useMemo(() => JSON.stringify(formData) !== JSON.stringify(initialForm), [formData, initialForm]);
  const nikSuggestion = useMemo(() => {
    const info = parseNikBirthInfo(formData.nik);
    if (!info) return null;
    return formData.gender === info.gender && formData.birthDate === info.birthDate ? null : info;
  }, [formData.nik, formData.gender, formData.birthDate]);

  // ============ DATA MASTER TC / SALES ============
  // Perhitungan & pembayaran komisi TC/Sales SENGAJA ditiadakan di sistem
  // (nominal komisi TC bersifat rahasia) — modul ini cuma nyimpen identitas
  // TC/Sales, dipakai buat catetan "Sumber Closing" pas registrasi booking.
  const [tcList, setTcList] = useState([]);
  const [bookingsList, setBookingsList] = useState([]);
  const [tcLoading, setTcLoading] = useState(true);

  const [showTcModal, setShowTcModal] = useState(false);
  const [editingTcId, setEditingTcId] = useState(null);
  const [tcForm, setTcForm] = useState({ name: '', phone: '', notes: '', active: true });

  const fetchTcData = async () => {
    setTcLoading(true);
    try {
      const tcSnap = await getDocs(collection(db, 'tc_sales'));
      setTcList(tcSnap.docs.map(d => ({ id: d.id, ...d.data() })));

      const bkSnap = await getDocs(collection(db, 'bookings'));
      setBookingsList(bkSnap.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (err) {
      console.error('Gagal mengambil data TC/Sales:', err);
    }
    setTcLoading(false);
  };

  useEffect(() => {
    if (activeTab === 'tc') fetchTcData();
  }, [activeTab]);

  const handleOpenAddTc = () => {
    setEditingTcId(null);
    setTcForm({ name: '', phone: '', notes: '', active: true });
    setShowTcModal(true);
  };
  const handleOpenEditTc = (item) => {
    setEditingTcId(item.id);
    setTcForm({ name: item.name || '', phone: item.phone || '', notes: item.notes || '', active: item.active !== false });
    setShowTcModal(true);
  };
  const handleTcSubmit = async (e) => {
    e.preventDefault();
    if (!tcForm.name.trim()) { alert('Isi nama TC/Sales dulu.'); return; }
    try {
      const payload = { name: tcForm.name.trim(), phone: tcForm.phone || '', notes: tcForm.notes || '', active: !!tcForm.active };
      if (editingTcId) {
        await updateDoc(doc(db, 'tc_sales', editingTcId), payload);
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Data Master Jamaah',
          targetLabel: payload.name,
          details: 'Mengubah data TC/Sales',
        });
      } else {
        await addDoc(collection(db, 'tc_sales'), { ...payload, createdAt: new Date().toISOString() });
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'create',
          module: 'Data Master Jamaah',
          targetLabel: payload.name,
          details: 'Menambahkan TC/Sales baru',
        });
      }
      setShowTcModal(false);
      fetchTcData();
    } catch (err) {
      alert('Gagal menyimpan data TC/Sales: ' + err.message);
    }
  };
  const handleDeleteTc = async (tc) => {
    const hasHistory = bookingsList.some(b => b.closingSourceType === 'tc' && b.closingSourceId === tc.id);
    const msg = hasHistory
      ? `Data TC/Sales "${tc.name}" masih tercatat sebagai Sumber Closing di beberapa pemesanan. Menghapusnya cuma menghilangkan datanya dari daftar (catatan closing lama tetap ada di booking-nya). Lanjutkan?`
      : `Hapus data TC/Sales "${tc.name}"?`;
    if (!confirm(msg)) return;
    try {
      await deleteDoc(doc(db, 'tc_sales', tc.id));
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Data Master Jamaah',
        targetLabel: tc.name,
        details: 'Menghapus data TC/Sales',
      });
      fetchTcData();
    } catch (err) {
      alert('Gagal menghapus data TC/Sales: ' + err.message);
    }
  };

  const fetchJamaah = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const snap = await getDocs(collection(db, 'jamaah'));
      setJamaahList(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    } catch (err) {
      console.error('Gagal mengambil data jamaah:', err);
    }
    if (!silent) setLoading(false);
  };

  useEffect(() => {
    fetchJamaah();
  }, []);

  // Dibuka dari Manifest (klik nama jamaah): begitu data kebaca, langsung buka form edit jamaah itu.
  useEffect(() => {
    if (!targetJamaahId || jamaahList.length === 0) return;
    const found = jamaahList.find((j) => j.id === targetJamaahId);
    if (found) handleOpenEdit(found);
    if (onTargetHandled) onTargetHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetJamaahId, jamaahList]);

  // Dibuka dari kartu "Paspor < 6 Bulan Expired" di Dashboard Utama:
  // langsung tampilkan jamaah yang paspornya bermasalah, urut dari yang
  // paling cepat/paling lama expired.
  useEffect(() => {
    if (!initialPassportFilter) return;
    setActiveTab('jamaah');
    setPassportFilter(true);
    setSortField('passportExpiry');
    setSortDir('asc');
    if (onPassportFilterHandled) onPassportFilterHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPassportFilter]);

  // Kode unik customer (CSTxxxxxx) dijamin unik & atomik lewat lib/customerCode.js (transaksi Firestore
  // atas counters/jamaah_customer_code). Kode HANYA diambil saat benar-benar menyimpan: membuka form
  // registrasi atau edit tidak lagi menghabiskan nomor (dulu, membuka edit jamaah tanpa kode lalu
  // membatalkan membuat nomor CST "bolong").
  const openDrawerWith = (id, form) => {
    setEditingId(id);
    setFormData(form);
    setInitialForm(form);
    setShowAllErrors(false);
    setSubmitError('');
    setConfirmDiscard(false);
    setFormKey((k) => k + 1);
    setDrawerOpen(true);
  };
  const handleOpenAdd = () => openDrawerWith(null, { ...EMPTY_FORM });
  const handleOpenEdit = (item) => openDrawerWith(item.id, formFromItem(item));
  const closeDrawer = () => {
    setDrawerOpen(false);
    setConfirmDiscard(false);
    setSubmitError('');
  };
  const requestClose = () => {
    if (isSavingJamaah) return;
    if (isDirty) { setConfirmDiscard(true); return; }
    closeDrawer();
  };
  const handleOpenExisting = (id) => {
    const found = jamaahList.find((j) => j.id === id);
    if (!found) return;
    if (isDirty && !window.confirm('Isian yang belum disimpan akan dibuang. Buka data yang sudah ada?')) return;
    handleOpenEdit(found);
  };

  const handleDelete = async (item) => {
    const id = item.id;
    const name = item.fullName;
    try {
      // Jaga-jaga 1: saldo deposit yang belum nol nggak boleh ikut kehapus
      // gitu aja — itu duit customer yang masih "dititipin" di sistem
      // (dicatat via +Tambah Deposit di modul Keuangan). Kalau langsung
      // dihapus, saldonya ilang dari data padahal kewajiban ke customer-nya
      // masih ada.
      if (Number(item.depositBalance || 0) !== 0) {
        const bal = Number(item.depositBalance || 0);
        alert(`Data jamaah "${name || ''}" masih punya saldo deposit ${bal > 0 ? 'sebesar' : 'minus'} Rp ${Math.abs(bal).toLocaleString('id-ID')}.\n\nBeresin dulu saldo depositnya (tarik/pindahkan) lewat menu Keuangan sebelum data jamaah ini dihapus.`);
        return;
      }

      // Cek dobel: berdasarkan jamaahId (cara normal, dia jadi PESERTA
      // booking) DAN berdasarkan nama (jaga-jaga buat data booking lama yang
      // jamaahId-nya sempat nggak sinkron — sama kayak logika fallback yang
      // sudah dipakai di modul Booking buat mencocokkan data jamaah). Dicek
      // juga sebagai ordererId — orang ini bisa aja berperan sebagai
      // "Pemesan" suatu booking/grup tanpa pernah jadi peserta (jamaahId)-nya
      // sendiri, dan booking manapun nyimpen ordererId/ordererName buat
      // atribusi setoran & refund — kalau nggak dicek, booking2 itu bakal
      // nyisa nunjuk ke jamaah yang udah nggak ada.
      const qById = query(collection(db, 'bookings'), where('jamaahId', '==', id));
      const qByOrdererId = query(collection(db, 'bookings'), where('ordererId', '==', id));
      const [byIdSnap, byOrdererIdSnap] = await Promise.all([getDocs(qById), getDocs(qByOrdererId)]);

      let byNameSnap = { empty: true, size: 0, docs: [] };
      if (name) {
        const qByName = query(collection(db, 'bookings'), where('jamaahName', '==', name));
        byNameSnap = await getDocs(qByName);
      }

      const relatedIds = new Set([
        ...byIdSnap.docs.map(d => d.id),
        ...byOrdererIdSnap.docs.map(d => d.id),
        ...byNameSnap.docs.map(d => d.id)
      ]);

      if (relatedIds.size > 0) {
        alert(`Data jamaah "${name || ''}" tidak dapat dihapus karena masih memiliki ${relatedIds.size} data booking di sistem (sebagai peserta dan/atau Pemesan).\n\nSilakan hapus/selesaikan dulu booking-nya di menu Booking & Manifest sebelum menghapus data jamaah ini.`);
        return;
      }

      if (!confirm('Apakah Anda yakin ingin menghapus data jamaah ini?')) return;

      await deleteDoc(doc(db, 'jamaah', id));
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'delete',
        module: 'Data Master Jamaah',
        targetLabel: name,
        details: 'Menghapus data jamaah',
      });
      setJamaahList((prev) => prev.filter((j) => j.id !== id));
      if (editingId === id) closeDrawer();
      showToast(`${name || 'Jamaah'} dihapus.`);
      fetchJamaah(true);
    } catch (err) {
      alert('Gagal menghapus jamaah: ' + err.message);
    }
  };

  // Booking (SO) nyimpen SALINAN nama jamaah pas dibuat (field jamaahName /
  // ordererName), bukan sekadar nunjuk balik ke data master lewat jamaahId/
  // ordererId — makanya kalau nama di Data Master Jamaah direvisi, booking
  // yang UDAH ADA nggak ikut berubah otomatis (itu 2 field yang beda,
  // salinannya "beku" dari waktu booking dibuat). Fungsi ini nyamain lagi
  // salinan nama itu di semua booking terkait begitu nama master direvisi —
  // dicari lewat jamaahId (peserta) & ordererId (pemesan), pola query-nya
  // sama kayak pengecekan "masih ada booking terkait" di handleDelete di
  // atas. Ditambah fallback cari-by-nama-lama (jamaahName == oldName) buat
  // jaring booking lawas yang jamaahId-nya sempat nggak kesimpen/nggak sinkron.
  const syncNameToExistingBookings = async (jamaahId, oldName, newName) => {
    if (!oldName || !newName || oldName === newName) return 0;

    const [byJamaahIdSnap, byOrdererIdSnap, byOldNameSnap] = await Promise.all([
      getDocs(query(collection(db, 'bookings'), where('jamaahId', '==', jamaahId))),
      getDocs(query(collection(db, 'bookings'), where('ordererId', '==', jamaahId))),
      getDocs(query(collection(db, 'bookings'), where('jamaahName', '==', oldName))),
    ]);

    // Kumpulin per-dokumen field apa aja yang perlu diupdate (bisa jadi 1
    // booking butuh jamaahName DAN ordererName diupdate sekaligus, misal
    // pemesan grup yang juga jadi salah satu peserta).
    const updates = new Map(); // docId -> { ref, data }
    const setField = (docSnap, field) => {
      const existing = updates.get(docSnap.id) || { ref: docSnap.ref, data: {} };
      existing.data[field] = newName;
      updates.set(docSnap.id, existing);
    };
    byJamaahIdSnap.docs.forEach((d) => setField(d, 'jamaahName'));
    byOrdererIdSnap.docs.forEach((d) => setField(d, 'ordererName'));
    // Fallback nama lama: cuma isi jamaahName-nya KALAU booking itu belum
    // kejaring lewat jamaahId (jaga-jaga data lawas yang jamaahId-nya kosong).
    // PENTING: booking yang jamaahId-nya menunjuk jamaah LAIN (mis. orang berbeda yang kebetulan bernama
    // sama persis) tidak boleh ikut diubah; fallback ini hanya untuk booking yang jamaahId-nya kosong.
    byOldNameSnap.docs.forEach((d) => {
      if (!updates.has(d.id) && !d.data().jamaahId) setField(d, 'jamaahName');
    });

    if (updates.size === 0) return 0;

    // Batch Firestore dibatasi 500 write/batch — dipecah per 400 biar aman
    // (sama pola chunk yang udah dipakai di modul Booking buat kasus serupa).
    const entries = Array.from(updates.values());
    for (let i = 0; i < entries.length; i += 400) {
      const batch = writeBatch(db);
      entries.slice(i, i + 400).forEach(({ ref, data }) => batch.update(ref, data));
      await batch.commit();
    }
    return updates.size;
  };

  const focusFirstError = (errs) => {
    const order = ['fullName', 'nik', 'gender', 'birthDate', 'phone', 'passportNumber', 'passportExpiry'];
    const key = order.find((k) => errs[k]);
    if (!key) return;
    setTimeout(() => {
      const el = document.getElementById(`${FORM_ID}-${key}`);
      if (el) el.focus();
      else document.getElementById(`${FORM_ID}-${key}-err`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 30);
  };

  const clearFilters = () => {
    setPassportFilter(false);
    setMissingBirthFilter(false);
    setMissingPhoneFilter(false);
  };

  const handleSubmit = async (e, opts = {}) => {
    if (e && e.preventDefault) e.preventDefault();
    if (isSavingJamaah) return;
    setShowAllErrors(true);
    setSubmitError('');
    if (Object.keys(errors).length > 0) { focusFirstError(errors); return; }

    const clean = normalizeForm(formData, isEdit ? initialForm : null);
    setIsSavingJamaah(true);
    try {
      const nowIso = new Date().toISOString();
      if (isEdit) {
        // Hanya field yang benar-benar berubah yang dikirim, jadi edit bersamaan oleh 2 staf tidak saling menimpa
        // field lain, dan simpan tanpa perubahan tidak menulis apa pun.
        const changes = changedFields(initialForm, clean);
        if (changes.length === 0) { closeDrawer(); showToast('Tidak ada perubahan untuk disimpan.'); return; }
        const patch = {};
        changes.forEach((k) => { patch[k] = clean[k]; });
        const oldName = jamaahList.find((j) => j.id === editingId)?.fullName || initialForm.fullName || '';
        await updateDoc(doc(db, 'jamaah', editingId), { ...patch, updatedAt: nowIso });
        setJamaahList((prev) => prev.map((j) => (j.id === editingId ? { ...j, ...patch, updatedAt: nowIso } : j)));

        let syncedCount = 0;
        if (patch.fullName !== undefined) {
          try {
            syncedCount = await syncNameToExistingBookings(editingId, oldName, clean.fullName);
          } catch (syncErr) {
            console.error('Gagal menyinkronkan nama ke booking terkait:', syncErr);
            alert(`Data jamaah tersimpan, TAPI nama di booking (SO) yang sudah ada GAGAL ikut disinkronkan (${syncErr.message}). Nama di booking lama mungkin masih yang lama — coba ulangi edit ini, atau lapor ke tim IT kalau terus gagal.`);
          }
        }

        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Data Master Jamaah',
          targetLabel: clean.fullName,
          details: `Mengubah data jamaah (${changes.map((k) => FIELD_LABELS[k] || k).join(', ')})${syncedCount > 0 ? `, nama disinkronkan ke ${syncedCount} booking terkait.` : ''}`,
        });
        closeDrawer();
        showToast(`Perubahan ${clean.fullName} tersimpan.`);
      } else {
        // Selalu ambil kode customer yang fresh & atomik pas beneran menyimpan (jangan percaya nilai di form).
        const customerCode = await getNextCustomerCodeAtomic();
        const payload = { ...clean, customerCode, createdAt: nowIso };
        const ref = await addDoc(collection(db, 'jamaah'), payload);
        setJamaahList((prev) => [...prev, { id: ref.id, ...payload }]);
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'create',
          module: 'Data Master Jamaah',
          targetLabel: clean.fullName,
          details: 'Registrasi jamaah baru',
        });
        if (opts.addAnother) {
          openDrawerWith(null, { ...EMPTY_FORM });
          showToast(`${clean.fullName} tersimpan (${customerCode}). Lanjut ke jamaah berikutnya.`);
          setTimeout(() => document.getElementById(`${FORM_ID}-fullName`)?.focus(), 80);
        } else {
          closeDrawer();
          showToast(`${clean.fullName} tersimpan sebagai ${customerCode}.`, { label: 'Lihat di daftar', run: () => { clearFilters(); setSearchTerm(customerCode); } });
        }
      }
      fetchJamaah(true);
    } catch (err) {
      // Error ditampilkan di dalam panel (bukan alert) supaya isian tidak hilang dan bisa langsung dicoba lagi.
      setSubmitError('Gagal menyimpan jamaah: ' + (err?.message || err));
    } finally {
      setIsSavingJamaah(false);
    }
  };

  // ---- Daftar: hitungan ringkasan, filter, urutan ----
  const passportProblemCount = useMemo(() => jamaahList.filter((j) => isPassportExpiringSoon(j.passportExpiry)).length, [jamaahList]);
  const missingBirthCount = useMemo(() => jamaahList.filter((j) => !j.birthDate).length, [jamaahList]);
  const missingPhoneCount = useMemo(() => jamaahList.filter((j) => !cleanPhone(j.phone)).length, [jamaahList]);
  const hasActiveFilter = passportFilter || missingBirthFilter || missingPhoneFilter || searchTerm.trim() !== '';

  const filteredList = useMemo(
    () => jamaahList.filter((j) => (
      (!passportFilter || isPassportExpiringSoon(j.passportExpiry))
      && (!missingBirthFilter || !j.birthDate)
      && (!missingPhoneFilter || !cleanPhone(j.phone))
      && matchesSearch(j, searchTerm)
    )),
    [jamaahList, passportFilter, missingBirthFilter, missingPhoneFilter, searchTerm]
  );

  // numeric: true supaya "CST002" ke "CST010" terurut sebagai angka. Isian kosong selalu di paling bawah.
  const sortedList = useMemo(() => [...filteredList].sort((a, b) => {
    const valA = (a[sortField] || '').toString();
    const valB = (b[sortField] || '').toString();
    if (!valA && !valB) return 0;
    if (!valA) return 1;
    if (!valB) return -1;
    const cmp = valA.localeCompare(valB, 'id', { numeric: true, sensitivity: 'base' });
    return sortDir === 'asc' ? cmp : -cmp;
  }), [filteredList, sortField, sortDir]);

  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [searchTerm, passportFilter, missingBirthFilter, missingPhoneFilter, sortField, sortDir]);
  const visibleList = sortedList.slice(0, visibleCount);

  const resetAll = () => { clearFilters(); setSearchTerm(''); };
  const editingItem = editingId ? jamaahList.find((j) => j.id === editingId) : null;

  const tabCls = (key) => `shrink-0 whitespace-nowrap px-4 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${activeTab === key ? 'bg-brand-600 text-white shadow-sm' : `${styles.textSub} ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'}`}`;
  const btnGhost = isDark ? 'bg-slate-800 text-slate-200 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200';

  const emptyNode = (
    <div className="flex flex-col items-center justify-center gap-4 px-6 py-16 text-center">
      <div className={`flex h-14 w-14 items-center justify-center rounded-2xl ${isDark ? 'bg-slate-800 text-slate-400' : 'bg-slate-100 text-slate-500'}`}>
        {hasActiveFilter ? <SearchX className="h-7 w-7" /> : <Users className="h-7 w-7" />}
      </div>
      <div>
        <p className={`font-semibold ${styles.textTitle}`}>{hasActiveFilter ? 'Tidak ada jamaah yang cocok' : 'Belum ada data jamaah'}</p>
        <p className={`mt-1 text-xs ${styles.textSub}`}>{hasActiveFilter ? 'Coba kata kunci lain, atau reset pencarian dan filter.' : 'Mulai dengan mendaftarkan jamaah pertama.'}</p>
      </div>
      <button type="button" onClick={hasActiveFilter ? resetAll : handleOpenAdd} className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
        {hasActiveFilter ? <><RotateCcw className="h-4 w-4" /> Reset pencarian dan filter</> : <><UserPlus className="h-4 w-4" /> Registrasi Jamaah Baru</>}
      </button>
    </div>
  );

  return (
    <div className="space-y-5">
      <div role="tablist" aria-label="Bagian data jamaah" className={`inline-flex max-w-full gap-1 overflow-x-auto ${styles.cardBg} p-1.5 rounded-xl border`}>
        <button role="tab" aria-selected={activeTab === 'jamaah'} onClick={() => setActiveTab('jamaah')} className={tabCls('jamaah')}>
          <Users className="w-3.5 h-3.5" /> Data Jamaah
        </button>
        <button role="tab" aria-selected={activeTab === 'tc'} onClick={() => setActiveTab('tc')} className={tabCls('tc')}>
          <UserCheck className="w-3.5 h-3.5" /> TC / Sales
        </button>
        <button role="tab" aria-selected={activeTab === 'tourleader'} onClick={() => setActiveTab('tourleader')} className={tabCls('tourleader')}>
          <Plane className="w-3.5 h-3.5" /> Tour Leader
        </button>
      </div>

      {activeTab === 'jamaah' && (
      <>
      <div className={`flex flex-col gap-4 rounded-2xl border p-5 sm:flex-row sm:items-center sm:justify-between ${styles.cardBg}`}>
        <div className="min-w-0">
          <h3 className={`flex items-center gap-2.5 text-xl font-bold ${styles.textTitle}`}>
            <span className={`flex h-9 w-9 items-center justify-center rounded-xl ${isDark ? 'bg-brand-500/15 text-brand-300' : 'bg-brand-50 text-brand-600'}`}><Users className="h-5 w-5" /></span>
            Data Master Jamaah
          </h3>
          <p className={`mt-1.5 text-xs ${styles.textSub}`}>Identitas KTP, kode unik customer, kontak WhatsApp, dan dokumen paspor jamaah.</p>
        </div>
        <button
          type="button" onClick={handleOpenAdd}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-brand-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-brand-600/20 transition-all hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
        >
          <UserPlus className="h-4 w-4" /> Registrasi Jamaah Baru
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile isDark={isDark} label="Total jamaah" value={jamaahList.length} hint={hasActiveFilter ? 'Klik untuk reset filter' : 'Semua data'} active={!hasActiveFilter} onClick={resetAll} />
        <StatTile isDark={isDark} label="Paspor < 6 bulan" value={passportProblemCount} tone={passportProblemCount ? 'amber' : 'slate'} hint="Expired / hampir expired" active={passportFilter} onClick={() => setPassportFilter((v) => !v)} />
        <StatTile isDark={isDark} label="Belum ada tgl lahir" value={missingBirthCount} tone={missingBirthCount ? 'rose' : 'slate'} hint="Tidak bisa login Portal" active={missingBirthFilter} onClick={() => setMissingBirthFilter((v) => !v)} />
        <StatTile isDark={isDark} label="Belum ada WhatsApp" value={missingPhoneCount} tone={missingPhoneCount ? 'amber' : 'slate'} hint="Pengingat tak terkirim" active={missingPhoneFilter} onClick={() => setMissingPhoneFilter((v) => !v)} />
      </div>

      <div className={`${styles.cardBg} overflow-hidden rounded-2xl border`}>
        <div className={`flex flex-col gap-3 border-b p-3 sm:flex-row sm:items-center ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
          <div className="relative flex-1">
            <Search className={`pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 ${styles.textSub}`} />
            <input
              type="search" aria-label="Cari jamaah" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Cari nama, kode, NIK, paspor, WA…"
              className={`w-full rounded-lg border py-2.5 pl-9 pr-9 text-sm outline-none transition-colors focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30 ${styles.inputBg} [&::-webkit-search-cancel-button]:hidden`}
            />
            {searchTerm && (
              <button type="button" onClick={() => setSearchTerm('')} aria-label="Hapus pencarian" className={`absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 ${styles.textSub} hover:text-brand-500`}>
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <select
              aria-label="Urutkan berdasarkan" value={sortField} onChange={(e) => setSortField(e.target.value)}
              className={`rounded-lg border px-3 py-2.5 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30 ${styles.inputBg}`}
            >
              <option value="customerCode">Kode CST</option>
              <option value="fullName">Nama jamaah</option>
              <option value="passportExpiry">Expired paspor</option>
            </select>
            <button
              type="button" onClick={() => setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
              className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors hover:text-brand-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${styles.inputBg}`}
              title={sortDir === 'asc' ? 'Naik (A→Z / kecil→besar)' : 'Turun (Z→A / besar→kecil)'} aria-label={sortDir === 'asc' ? 'Urutan naik' : 'Urutan turun'}
            >
              {sortDir === 'asc' ? '↑ A–Z' : '↓ Z–A'}
            </button>
          </div>
        </div>

        <div className={`flex items-center justify-between gap-3 px-4 py-2 text-xs ${isDark ? 'bg-slate-950/40' : 'bg-slate-50'} ${styles.textSub}`} aria-live="polite">
          <span>
            {loading ? 'Memuat…' : <>Menampilkan <b className={styles.textTitle}>{sortedList.length}</b> dari {jamaahList.length} jamaah{passportFilter ? ' · paspor merah = sudah expired' : ''}</>}
          </span>
          {hasActiveFilter && !loading && (
            <button type="button" onClick={resetAll} className="inline-flex items-center gap-1 font-medium text-brand-500 hover:underline"><RotateCcw className="h-3 w-3" /> Reset</button>
          )}
        </div>

        <JamaahTable
          items={visibleList} loading={loading} isDark={isDark}
          sortField={sortField} sortDir={sortDir} onSort={handleSort}
          onOpen={handleOpenEdit} onDelete={handleDelete} canDelete={canDeleteJamaah} empty={emptyNode}
        />

        {!loading && sortedList.length > visibleCount && (
          <div className={`flex flex-wrap items-center justify-center gap-3 border-t px-4 py-3 text-xs ${isDark ? 'border-slate-800' : 'border-slate-200'} ${styles.textSub}`}>
            <span>{visibleList.length} dari {sortedList.length} ditampilkan</span>
            <button type="button" onClick={() => setVisibleCount((c) => c + PAGE_SIZE)} className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium ${btnGhost}`}><ChevronDown className="h-3.5 w-3.5" /> Tampilkan {Math.min(PAGE_SIZE, sortedList.length - visibleCount)} lagi</button>
            <button type="button" onClick={() => setVisibleCount(sortedList.length)} className="font-medium text-brand-500 hover:underline">Tampilkan semua</button>
          </div>
        )}
      </div>

      <Drawer
        open={drawerOpen} onClose={requestClose} isDark={isDark} width="lg"
        icon={isEdit ? <Users className="h-5 w-5" /> : <UserPlus className="h-5 w-5" />}
        title={isEdit ? (String(initialForm.fullName || '').trim() || 'Edit Data Jamaah') : 'Registrasi Jamaah Baru'}
        subtitle={isEdit ? `${initialForm.customerCode || 'Kode dibuat saat disimpan'} · Edit data jamaah` : 'Kode jamaah (CST) dibuat otomatis saat disimpan'}
        footer={(
          <div className="space-y-2.5">
            {confirmDiscard && (
              <div role="alertdialog" aria-label="Buang perubahan?" className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${isDark ? 'border-amber-500/30 bg-amber-500/10 text-amber-200' : 'border-amber-300 bg-amber-50 text-amber-900'}`}>
                <span className="flex items-center gap-1.5 font-medium"><AlertCircle className="h-4 w-4" /> Ada perubahan yang belum disimpan.</span>
                <span className="flex gap-2">
                  <button type="button" onClick={() => setConfirmDiscard(false)} className={`rounded-md px-2.5 py-1 font-medium ${btnGhost}`}>Lanjut mengedit</button>
                  <button type="button" onClick={closeDrawer} className="rounded-md bg-rose-600 px-2.5 py-1 font-medium text-white hover:bg-rose-700">Buang</button>
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 sm:flex-nowrap">
              {isEdit && canDeleteJamaah && editingItem && (
                <button type="button" onClick={() => handleDelete(editingItem)} disabled={isSavingJamaah} className="mr-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-sm font-medium text-rose-500 transition-colors hover:bg-rose-500/10 disabled:opacity-50">
                  <Trash2 className="h-4 w-4" /> Hapus
                </button>
              )}
              <button type="button" onClick={requestClose} disabled={isSavingJamaah} className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 ${btnGhost}`}>Batal</button>
              {!isEdit && (
                <button type="button" onClick={(e) => handleSubmit(e, { addAnother: true })} disabled={isSavingJamaah} className={`hidden whitespace-nowrap rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 sm:inline-flex ${btnGhost}`}>
                  Simpan &amp; tambah lagi
                </button>
              )}
              <button type="submit" form={FORM_ID} disabled={isSavingJamaah} title="Ctrl + Enter" aria-keyshortcuts="Control+Enter" className="inline-flex min-w-[8.5rem] whitespace-nowrap items-center justify-center gap-2 rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-60">
                {isSavingJamaah ? <><Loader2 className="h-4 w-4 animate-spin" /> Menyimpan…</> : (isEdit ? 'Simpan Perubahan' : 'Simpan Jamaah')}
              </button>
            </div>
          </div>
        )}
      >
        <JamaahForm
          key={formKey} formId={FORM_ID} form={formData} onChange={setField} onNikChange={handleNikChange}
          errors={errors} warnings={warnings} duplicates={duplicates} nikSuggestion={nikSuggestion}
          onApplyNikSuggestion={() => nikSuggestion && setFormData((p) => ({ ...p, gender: nikSuggestion.gender, birthDate: nikSuggestion.birthDate }))}
          showAllErrors={showAllErrors} isEdit={isEdit} customerCode={initialForm.customerCode} isDark={isDark}
          submitError={submitError} onSubmit={handleSubmit} onOpenExisting={handleOpenExisting}
        />
      </Drawer>

      {toast && (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-5 z-[70] flex justify-center px-4">
          <div className={`pointer-events-auto flex max-w-md items-center gap-3 rounded-xl border px-4 py-3 text-sm shadow-xl ${isDark ? 'border-slate-700 bg-slate-800 text-slate-100' : 'border-slate-200 bg-white text-slate-800'}`}>
            <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-500" />
            <span className="min-w-0">{toast.msg}</span>
            {toast.action && <button type="button" onClick={() => { toast.action.run(); setToast(null); }} className="shrink-0 font-semibold text-brand-500 hover:underline">{toast.action.label}</button>}
            <button type="button" onClick={() => setToast(null)} aria-label="Tutup pemberitahuan" className={`shrink-0 ${styles.textSub} hover:text-brand-500`}><X className="h-4 w-4" /></button>
          </div>
        </div>
      )}
      </>
      )}

      {activeTab === 'tourleader' && (
        <TourLeaderRecap
          mode="person"
          isDark={isDark}
          styles={styles}
          onOpenManifest={onOpenManifest}
          onOpenJamaah={(id) => {
            const found = jamaahList.find(j => j.id === id);
            if (!found) { alert('Data jamaah ini tidak ditemukan (mungkin sudah dihapus).'); return; }
            setActiveTab('jamaah');
            handleOpenEdit(found);
          }}
        />
      )}

      {activeTab === 'tc' && (
      <>
      <div className={`flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 ${styles.cardBg} p-6 rounded-xl border`}>
        <div>
          <h3 className={`text-xl font-bold ${styles.textTitle} flex items-center gap-2`}>
            <UserCheck className="w-5 h-5 text-emerald-500" /> Data Master TC / Sales
          </h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>Daftar TC/CS internal yang handel closing customer — dipakai buat catetan "Sumber Closing" pas registrasi booking.</p>
        </div>
        <button
          onClick={handleOpenAddTc}
          className="flex items-center gap-2 bg-brand-600 hover:bg-brand-500 text-white px-4 py-2 rounded-lg text-sm font-medium transition-all shadow-lg"
        >
          <Plus className="w-4 h-4" /> Tambah TC / Sales
        </button>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase tracking-wider border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="p-4">Nama</th>
                <th className="p-4">Kontak</th>
                <th className="p-4">Catatan</th>
                <th className="p-4">Status</th>
                <th className="p-4 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {tcLoading ? (
                <tr><td colSpan="5" className={`p-8 text-center ${styles.textSub}`}>Memuat data TC/Sales...</td></tr>
              ) : tcList.length === 0 ? (
                <tr><td colSpan="5" className={`p-8 text-center ${styles.textSub}`}>Belum ada data TC/Sales.</td></tr>
              ) : (
                tcList.map(tc => (
                  <tr key={tc.id} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                    <td className={`p-4 font-semibold ${styles.textTitle}`}>{tc.name}</td>
                    <td className={`p-4 ${styles.textSub}`}>{tc.phone || '-'}</td>
                    <td className={`p-4 ${styles.textSub}`}>{tc.notes || '-'}</td>
                    <td className="p-4">
                      <span className={`px-2 py-0.5 rounded text-[0.6875rem] font-bold ${tc.active !== false ? 'bg-emerald-500/10 text-emerald-500' : 'bg-slate-500/10 text-slate-400'}`}>
                        {tc.active !== false ? 'Aktif' : 'Nonaktif'}
                      </span>
                    </td>
                    <td className="p-4 text-center">
                      <div className="flex items-center justify-center gap-2">
                        <button onClick={() => handleOpenEditTc(tc)} className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg`} title="Edit">
                          <Edit className="w-4 h-4" />
                        </button>
                        <button onClick={() => handleDeleteTc(tc)} className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg`} title="Hapus">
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
          {tcLoading ? (
            <div className={`p-8 text-center ${styles.textSub}`}>Memuat data TC/Sales...</div>
          ) : tcList.length === 0 ? (
            <div className={`p-8 text-center ${styles.textSub}`}>Belum ada data TC/Sales.</div>
          ) : (
            tcList.map(tc => (
              <div key={tc.id} className={`${styles.innerBg} border rounded-xl p-4 space-y-2`}>
                <p className={`font-semibold ${styles.textTitle}`}>{tc.name}</p>
                <div className={`text-[0.6875rem] ${styles.textSub} space-y-1`}>
                  <div>Kontak: {tc.phone || '-'}</div>
                  <div>Catatan: {tc.notes || '-'}</div>
                  <div>
                    Status:{' '}
                    <span className={`px-2 py-0.5 rounded text-[0.6875rem] font-bold ${tc.active !== false ? 'bg-emerald-500/10 text-emerald-500' : 'bg-slate-500/10 text-slate-400'}`}>
                      {tc.active !== false ? 'Aktif' : 'Nonaktif'}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 pt-1">
                  <button onClick={() => handleOpenEditTc(tc)} className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg`} title="Edit">
                    <Edit className="w-4 h-4" />
                  </button>
                  <button onClick={() => handleDeleteTc(tc)} className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg`} title="Hapus">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {showTcModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowTcModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <UserCheck className="w-5 h-5 text-emerald-500" /> {editingTcId ? 'Edit TC / Sales' : 'Tambah TC / Sales'}
            </h3>
            <form onSubmit={handleTcSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div>
                <label className="block mb-1 font-medium">Nama TC / Sales</label>
                <input
                  type="text" required placeholder="Contoh: Rina"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={tcForm.name}
                  onChange={e => setTcForm({ ...tcForm, name: e.target.value })}
                />
              </div>
              <div>
                <label className="block mb-1 font-medium">No. Telepon / WhatsApp</label>
                <input
                  type="text" placeholder="08123456789"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={tcForm.phone}
                  onChange={e => setTcForm({ ...tcForm, phone: e.target.value })}
                />
              </div>
              <div>
                <label className="block mb-1 font-medium">Catatan</label>
                <input
                  type="text" placeholder="Opsional"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={tcForm.notes}
                  onChange={e => setTcForm({ ...tcForm, notes: e.target.value })}
                />
              </div>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={tcForm.active} onChange={e => setTcForm({ ...tcForm, active: e.target.checked })} />
                Aktif (muncul di dropdown Sumber Closing)
              </label>
              <div className={`pt-3 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowTcModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>Batal</button>
                <button type="submit" className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium">{editingTcId ? 'Simpan Perubahan' : 'Simpan'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      </>
      )}

    </div>
  );
}
