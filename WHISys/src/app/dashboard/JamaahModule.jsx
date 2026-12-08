'use client';

import React, { useState, useEffect } from 'react';
import { db } from '@/lib/firebase';
import { collection, addDoc, getDocs, doc, updateDoc, deleteDoc, query, where, writeBatch } from 'firebase/firestore';
import { Users, Plus, Search, Edit, Trash2, X, AlertCircle, UserCheck, Plane } from 'lucide-react';
import DateFieldID from '@/components/DateFieldID';
import TourLeaderRecap from '@/components/TourLeaderRecap';
import { logActivity } from '../../lib/activityLog';
import { getNextCustomerCode as getNextCustomerCodeAtomic } from '../../lib/customerCode';
import { parseNikBirthInfo } from '../../lib/nik';

// Paspor dianggap "bermasalah" kalau expired-nya kurang dari 6 bulan dari
// hari ini (termasuk yang udah lewat). Logikanya SAMA PERSIS dengan hitungan
// kartu "Paspor < 6 Bulan Expired" di Dashboard Utama (page.js), biar angka
// di kartu & jumlah baris hasil filter di sini selalu cocok.
const isPassportExpiringSoon = (expiry) => {
  if (!expiry) return false;
  const d = new Date(expiry);
  if (isNaN(d.getTime())) return false;
  const limit = new Date();
  limit.setMonth(limit.getMonth() + 6);
  return d < limit;
};
const isPassportExpired = (expiry) => {
  if (!expiry) return false;
  const d = new Date(expiry);
  if (isNaN(d.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d < today;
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
  const [showModal, setShowModal] = useState(false);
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

  const [formData, setFormData] = useState({
    customerCode: '',
    fullName: '',
    nik: '',
    gender: 'L',
    phone: '',
    passportNumber: '',
    passportExpiry: '',
    passportIssueDate: '',
    passportIssuingOffice: '',
    birthPlace: '',
    address: '',
    birthDate: '',
  });

  // Dipanggil tiap NIK diubah — kalau NIK-nya 16 digit valid, tanggal lahir
  // langsung "dibaca" dari situ (lihat lib/nik.js), gratis dan instan tanpa
  // OCR/API luar. Cuma di-autofill kalau field Tanggal Lahir masih kosong,
  // biar nggak nimpa input manual yang udah dikoreksi staf (misal buat kasus
  // NIK lama/nggak standar yang datanya nggak akurat). Gender SENGAJA nggak
  // ikut di-autofill di sini — biar tetap sepenuhnya kendali staf lewat
  // dropdown yang sudah ada, nggak diam-diam ke-flip pas staf lagi ngetik NIK.
  const handleNikChange = (nikValue) => {
    setFormData((prev) => {
      if (prev.birthDate) return { ...prev, nik: nikValue };
      const parsed = parseNikBirthInfo(nikValue);
      if (!parsed) return { ...prev, nik: nikValue };
      return { ...prev, nik: nikValue, birthDate: parsed.birthDate };
    });
  };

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

  const fetchJamaah = async () => {
    setLoading(true);
    try {
      const snap = await getDocs(collection(db, 'jamaah'));
      setJamaahList(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    } catch (err) {
      console.error('Gagal mengambil data jamaah:', err);
    }
    setLoading(false);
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

  // Kode unik customer (CSTxxxxxx) sekarang dijamin unik & atomik lewat
  // helper terpusat di lib/customerCode.js (transaksi Firestore atas
  // counters/jamaah_customer_code) — nggak lagi dihitung dari state lokal
  // jamaahList (rawan dobel kalau ada 2 registrasi bersamaan). Preview di
  // form registrasi baru sengaja dikosongkan dan cuma diisi beneran pas
  // handleSubmit, biar nggak ada "preview basi" yang keburu diambil orang
  // lain sebelum sempat disimpan.
  const handleOpenAdd = () => {
    setEditingId(null);
    setFormData({
      customerCode: '',
      fullName: '',
      nik: '',
      gender: 'L',
      phone: '',
      passportNumber: '',
      passportExpiry: '',
      passportIssueDate: '',
      passportIssuingOffice: '',
      birthPlace: '',
      address: '',
      birthDate: '',
    });
    setShowModal(true);
  };

  const handleOpenEdit = async (item) => {
    setEditingId(item.id);
    const customerCode = item.customerCode || (await getNextCustomerCodeAtomic());
    const existingNik = item.nik || '';
    // Buat jamaah lama yang NIK-nya udah tersimpan tapi belum ada Tanggal
    // Lahir (kolom ini baru ditambahin belakangan) — coba parse dari NIK yang
    // udah ada begitu modal Edit dibuka, tanpa nunggu staf ngetik ulang NIK-nya.
    const parsedFromExistingNik = !item.birthDate ? parseNikBirthInfo(existingNik) : null;
    setFormData({
      customerCode,
      fullName: item.fullName || '',
      nik: existingNik,
      gender: item.gender || 'L',
      phone: item.phone || '',
      passportNumber: item.passportNumber || '',
      passportExpiry: item.passportExpiry || '',
      passportIssueDate: item.passportIssueDate || '',
      passportIssuingOffice: item.passportIssuingOffice || '',
      birthPlace: item.birthPlace || '',
      address: item.address || '',
      birthDate: item.birthDate || parsedFromExistingNik?.birthDate || '',
    });
    setShowModal(true);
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
      fetchJamaah();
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
    byOldNameSnap.docs.forEach((d) => {
      if (!updates.has(d.id)) setField(d, 'jamaahName');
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

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSavingJamaah) return;
    setIsSavingJamaah(true);
    try {
      if (editingId) {
        const oldName = jamaahList.find((j) => j.id === editingId)?.fullName || '';
        await updateDoc(doc(db, 'jamaah', editingId), {
          ...formData,
          updatedAt: new Date().toISOString(),
        });

        let syncedCount = 0;
        try {
          syncedCount = await syncNameToExistingBookings(editingId, oldName, formData.fullName);
        } catch (syncErr) {
          console.error('Gagal menyinkronkan nama ke booking terkait:', syncErr);
          alert(`Data jamaah tersimpan, TAPI nama di booking (SO) yang sudah ada GAGAL ikut disinkronkan (${syncErr.message}). Nama di booking lama mungkin masih yang lama — coba ulangi edit ini, atau lapor ke tim IT kalau terus gagal.`);
        }

        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'update',
          module: 'Data Master Jamaah',
          targetLabel: formData.fullName,
          details: syncedCount > 0
            ? `Mengubah data jamaah, nama disinkronkan ke ${syncedCount} booking terkait.`
            : 'Mengubah data jamaah',
        });
      } else {
        // Selalu generate kode customer yang fresh & atomik pas beneran
        // nyimpen — nggak boleh percaya nilai formData.customerCode (kosong
        // atau hasil preview lama) supaya race condition dobel kode kecegah.
        const customerCode = await getNextCustomerCodeAtomic();
        await addDoc(collection(db, 'jamaah'), {
          ...formData,
          customerCode,
          createdAt: new Date().toISOString(),
        });
        logActivity({
          userId: currentUser?.uid,
          userName: currentUser?.fullName || currentUser?.email,
          userRole: currentUser?.role,
          action: 'create',
          module: 'Data Master Jamaah',
          targetLabel: formData.fullName,
          details: 'Registrasi jamaah baru',
        });
      }
      setShowModal(false);
      fetchJamaah();
    } catch (err) {
      alert('Gagal menyimpan jamaah: ' + err.message);
    } finally {
      setIsSavingJamaah(false);
    }
  };

  const passportProblemCount = jamaahList.filter((j) => isPassportExpiringSoon(j.passportExpiry)).length;

  const filteredList = jamaahList.filter((j) => !passportFilter || isPassportExpiringSoon(j.passportExpiry)).filter(
    (j) =>
      (j.customerCode && j.customerCode.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (j.fullName && j.fullName.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (j.nik && j.nik.includes(searchTerm)) ||
      (j.passportNumber && j.passportNumber.toLowerCase().includes(searchTerm.toLowerCase()))
  );

  const sortedList = [...filteredList].sort((a, b) => {
    const valA = (a[sortField] || '').toString();
    const valB = (b[sortField] || '').toString();
    // numeric: true biar "CST002" ke "CST010" keurut bener secara angka,
    // bukan keurut per-karakter kayak string biasa (yang bakal naro
    // "CST010" sebelum "CST002" gara-gara karakter '1' < '2' itu keliru).
    const cmp = valA.localeCompare(valB, 'id', { numeric: true, sensitivity: 'base' });
    return sortDir === 'asc' ? cmp : -cmp;
  });

  const SortIcon = ({ field }) => {
    if (sortField !== field) return <span className="inline-block w-3 opacity-30">↕</span>;
    return <span className="inline-block w-3 text-emerald-500">{sortDir === 'asc' ? '↑' : '↓'}</span>;
  };

  return (
    <div className="space-y-6">
      <div className={`flex gap-2 ${styles.cardBg} p-2 rounded-xl border w-fit`}>
        <button
          onClick={() => setActiveTab('jamaah')}
          className={`px-4 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 ${activeTab === 'jamaah' ? styles.tabActive || 'bg-emerald-600 text-white' : styles.textSub}`}
        >
          <Users className="w-3.5 h-3.5" /> Data Jamaah
        </button>
        <button
          onClick={() => setActiveTab('tc')}
          className={`px-4 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 ${activeTab === 'tc' ? styles.tabActive || 'bg-emerald-600 text-white' : styles.textSub}`}
        >
          <UserCheck className="w-3.5 h-3.5" /> TC / Sales
        </button>
        <button
          onClick={() => setActiveTab('tourleader')}
          className={`px-4 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 ${activeTab === 'tourleader' ? styles.tabActive || 'bg-emerald-600 text-white' : styles.textSub}`}
        >
          <Plane className="w-3.5 h-3.5" /> Tour Leader
        </button>
      </div>

      {activeTab === 'jamaah' && (
      <>
      <div className={`flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 ${styles.cardBg} p-6 rounded-xl border`}>
        <div>
          <h3 className={`text-xl font-bold ${styles.textTitle} flex items-center gap-2`}>
            <Users className="w-5 h-5 text-emerald-500" /> Data Master Jamaah
          </h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>Database identitas KTP, kode unik customer, kontak, dan dokumen paspor jamaah.</p>
        </div>
        <button
          onClick={handleOpenAdd}
          className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 rounded-lg text-sm font-medium transition-all shadow-lg"
        >
          <Plus className="w-4 h-4" /> Registrasi Jamaah Baru
        </button>
      </div>

      <div className={`${styles.cardBg} p-4 rounded-xl border flex flex-col sm:flex-row items-stretch sm:items-center gap-3`}>
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
          <input
            type="text"
            placeholder="Cari Kode (CST), Nama Jamaah, NIK, atau Nomor Paspor..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className={`w-full ${styles.inputBg} pl-9 pr-4 py-2 rounded-lg text-xs focus:outline-none focus:border-emerald-500`}
          />
        </div>
        {/* Sort dropdown — sama fungsinya kayak klik header kolom di tabel
            desktop, tapi ini tetap keliatan/kepake di layar kecil (mobile)
            yang nggak nampilin header tabel. Berguna banget buat nyari Kode
            Jamaah kembar: urutin per Kode CST, data yang kodenya sama bakal
            langsung nempel bersebelahan. */}
        <div className="flex items-center gap-2 shrink-0">
          <select
            value={sortField}
            onChange={(e) => setSortField(e.target.value)}
            className={`${styles.inputBg} px-3 py-2 rounded-lg text-xs focus:outline-none focus:border-emerald-500`}
          >
            <option value="customerCode">Urutkan: Kode CST</option>
            <option value="fullName">Urutkan: Nama Jamaah</option>
            <option value="passportExpiry">Urutkan: Tgl Expired Paspor</option>
          </select>
          <button
            type="button"
            onClick={() => setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
            className={`${styles.inputBg} px-3 py-2 rounded-lg text-xs hover:text-emerald-500 transition-colors`}
            title={sortDir === 'asc' ? 'A ke Z / kecil ke besar' : 'Z ke A / besar ke kecil'}
          >
            {sortDir === 'asc' ? '↑ A-Z' : '↓ Z-A'}
          </button>
          <button
            type="button"
            onClick={() => setPassportFilter((prev) => !prev)}
            className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${passportFilter ? 'bg-amber-500 text-white' : `${styles.inputBg} text-amber-500 hover:bg-amber-500/10`}`}
            title="Tampilkan cuma jamaah yang paspornya expired atau kurang dari 6 bulan lagi expired"
          >
            <AlertCircle className="w-3.5 h-3.5" /> Paspor &lt; 6 Bln ({passportProblemCount})
          </button>
        </div>
      </div>

      {passportFilter && (
        <div className="bg-amber-500/10 border border-amber-500/30 text-amber-500 p-3 rounded-xl text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 font-medium">
            <AlertCircle className="w-4 h-4 shrink-0" />
            Menampilkan {filteredList.length} jamaah dengan paspor expired / kurang dari 6 bulan lagi expired. Merah = sudah expired.
          </span>
          <button
            type="button"
            onClick={() => setPassportFilter(false)}
            className="self-start sm:self-auto px-3 py-1.5 rounded-lg bg-amber-500 text-white font-medium hover:bg-amber-600 transition-colors"
          >
            Tampilkan Semua Jamaah
          </button>
        </div>
      )}

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`${styles.tableHeaderBg} uppercase tracking-wider border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <tr>
                <th className="p-4">
                  <button
                    type="button"
                    onClick={() => handleSort('customerCode')}
                    className="flex items-center gap-1 hover:text-emerald-500 transition-colors"
                  >
                    Kode CST <SortIcon field="customerCode" />
                  </button>
                </th>
                <th className="p-4">
                  <button
                    type="button"
                    onClick={() => handleSort('fullName')}
                    className="flex items-center gap-1 hover:text-emerald-500 transition-colors"
                  >
                    Nama Lengkap & NIK <SortIcon field="fullName" />
                  </button>
                </th>
                <th className="p-4">Gender & Kontak</th>
                <th className="p-4">Paspor & Expiry</th>
                <th className="p-4">Alamat</th>
                <th className="p-4 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {loading ? (
                <tr>
                  <td colSpan="6" className={`p-8 text-center ${styles.textSub}`}>Memuat data jamaah...</td>
                </tr>
              ) : sortedList.length === 0 ? (
                <tr>
                  <td colSpan="6" className={`p-8 text-center ${styles.textSub}`}>{passportFilter ? 'Tidak ada jamaah dengan paspor expired / kurang dari 6 bulan.' : 'Belum ada data jamaah.'}</td>
                </tr>
              ) : (
                sortedList.map((item) => {
                  const isExpiringSoon = isPassportExpiringSoon(item.passportExpiry);
                  const isExpired = isPassportExpired(item.passportExpiry);
                  return (
                    <tr key={item.id} className={`${isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'} transition-colors`}>
                      <td className="p-4 font-mono font-bold text-emerald-500">
                        {item.customerCode || 'CST002001'}
                      </td>
                      <td className={`p-4 font-semibold ${styles.textTitle}`}>
                        {item.fullName}
                        <span className={`block text-[0.6875rem] ${styles.textSub} font-mono`}>NIK: {item.nik || '-'}</span>
                      </td>
                      <td className="p-4">
                        <span className={`inline-block ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem] mr-2 font-bold`}>
                          {item.gender === 'L' ? 'Laki-Laki' : 'Perempuan'}
                        </span>
                        <span className={styles.textSub}>{item.phone || '-'}</span>
                        <span className={`block text-[0.6875rem] ${styles.textSub} mt-0.5`}>
                          Lahir: {item.birthDate ? formatDateDDMMYYYY(item.birthDate) : '-'}
                        </span>
                      </td>
                      <td className="p-4">
                        <span className="font-semibold text-emerald-500 font-mono block">{item.passportNumber || 'Belum Ada'}</span>
                        {item.passportExpiry && (
                          <span className={`text-[0.6875rem] flex items-center gap-1 ${isExpired ? 'text-red-500 font-bold' : isExpiringSoon ? 'text-amber-500 font-bold' : styles.textSub}`}>
                            {isExpiringSoon && <AlertCircle className="w-3 h-3" />}
                            Exp: {formatDateDDMMYYYY(item.passportExpiry)}{isExpired && ' (sudah expired)'}
                          </span>
                        )}
                      </td>
                      <td className={`p-4 ${styles.textSub}`}>{item.address || '-'}</td>
                      <td className="p-4 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <button
                            onClick={() => handleOpenEdit(item)}
                            className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                            title="Edit Data Jamaah"
                          >
                            <Edit className="w-4 h-4" />
                          </button>
                          {canDeleteJamaah && (
                            <button
                              onClick={() => handleDelete(item)}
                              className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                              title="Hapus Jamaah"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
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

        <div className="md:hidden space-y-3 p-3">
          {loading ? (
            <div className={`p-8 text-center ${styles.textSub}`}>Memuat data jamaah...</div>
          ) : sortedList.length === 0 ? (
            <div className={`p-8 text-center ${styles.textSub}`}>{passportFilter ? 'Tidak ada jamaah dengan paspor expired / kurang dari 6 bulan.' : 'Belum ada data jamaah.'}</div>
          ) : (
            sortedList.map((item) => {
              const isExpiringSoon = isPassportExpiringSoon(item.passportExpiry);
                  const isExpired = isPassportExpired(item.passportExpiry);
              return (
                <div key={item.id} className={`${styles.innerBg} border rounded-xl p-4 space-y-2`}>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className={`font-semibold ${styles.textTitle}`}>{item.fullName}</p>
                      <p className="font-mono font-bold text-emerald-500 text-[0.6875rem]">{item.customerCode || 'CST002001'}</p>
                    </div>
                  </div>
                  <div className={`text-[0.6875rem] ${styles.textSub} space-y-1`}>
                    <div>NIK: <span className="font-mono">{item.nik || '-'}</span></div>
                    <div>
                      Gender:{' '}
                      <span className={`inline-block ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} px-2 py-0.5 rounded text-[0.6875rem] font-bold`}>
                        {item.gender === 'L' ? 'Laki-Laki' : 'Perempuan'}
                      </span>
                    </div>
                    <div>Kontak: {item.phone || '-'}</div>
                    <div>Tanggal Lahir: {item.birthDate ? formatDateDDMMYYYY(item.birthDate) : '-'}</div>
                    <div>
                      Paspor: <span className="font-semibold text-emerald-500 font-mono">{item.passportNumber || 'Belum Ada'}</span>
                    </div>
                    {item.passportExpiry && (
                      <div className={`flex items-center gap-1 ${isExpired ? 'text-red-500 font-bold' : isExpiringSoon ? 'text-amber-500 font-bold' : ''}`}>
                        {isExpiringSoon && <AlertCircle className="w-3 h-3" />}
                        Exp: {formatDateDDMMYYYY(item.passportExpiry)}{isExpired && ' (sudah expired)'}
                      </div>
                    )}
                    <div>Alamat: {item.address || '-'}</div>
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      onClick={() => handleOpenEdit(item)}
                      className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-emerald-500 rounded-lg transition-colors`}
                      title="Edit Data Jamaah"
                    >
                      <Edit className="w-4 h-4" />
                    </button>
                    {canDeleteJamaah && (
                      <button
                        onClick={() => handleDelete(item)}
                        className={`p-1.5 ${isDark ? 'bg-slate-800 hover:bg-slate-700' : 'bg-slate-100 hover:bg-slate-200'} text-rose-500 rounded-lg transition-colors`}
                        title="Hapus Jamaah"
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
      </div>

      {showModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className={`${styles.cardBg} border rounded-2xl w-full max-w-lg p-6 relative max-h-[90vh] overflow-y-auto`}>
            <button onClick={() => setShowModal(false)} className={`absolute right-4 top-4 ${styles.textSub} hover:${styles.textTitle}`}>
              <X className="w-5 h-5" />
            </button>
            <h3 className={`text-lg font-bold ${styles.textTitle} mb-4 flex items-center gap-2`}>
              <Users className="w-5 h-5 text-emerald-500" /> {editingId ? 'Edit Data Jamaah' : 'Registrasi Jamaah Baru'}
            </h3>

            <form onSubmit={handleSubmit} className={`space-y-4 text-xs ${styles.textSub}`}>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1 font-medium">Kode Unik Customer</label>
                  <input
                    type="text" readOnly
                    placeholder="(otomatis saat disimpan)"
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5 font-mono font-bold text-emerald-500 opacity-80 cursor-not-allowed`}
                    value={formData.customerCode}
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">NIK (KTP)</label>
                  <input
                    type="text"
                    placeholder="32010..."
                    className={`w-full ${styles.inputBg} rounded-lg p-2.5 font-mono`}
                    value={formData.nik}
                    onChange={(e) => handleNikChange(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label className="block mb-1 font-medium">Nama Lengkap (sesuai KTP/Paspor)</label>
                <input
                  type="text" required placeholder="Contoh: Ibrahim Khalil"
                  className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                  value={formData.fullName}
                  onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
                />
              </div>

              {/* Dua kolom: kiri = identitas diri (gender, tanggal & tempat lahir, alamat),
                  kanan = kontak + semua info paspor ditumpuk di bawah No. WhatsApp. */}
              <div className="grid grid-cols-2 gap-4 items-start">
                <div className="space-y-4">
                  <div>
                    <label className="block mb-1 font-medium">Jenis Kelamin</label>
                    <select
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={formData.gender}
                      onChange={(e) => setFormData({ ...formData, gender: e.target.value })}
                    >
                      <option value="L">Laki-Laki</option>
                      <option value="P">Perempuan</option>
                    </select>
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Tanggal Lahir</label>
                    {/* Otomatis kesisi begitu NIK 16 digit yang valid diketik (lihat
                        handleNikChange) — tapi tetap bisa diedit manual di sini,
                        misalnya buat jamaah yang NIK-nya belum diisi atau nggak
                        standar. Dipakai sebagai salah satu kunci login Portal
                        Customer (Kode Jamaah + Tanggal Lahir), jadi sebisa mungkin
                        diisi buat tiap jamaah. */}
                    <DateFieldID
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      nativeClassName={`[color-scheme:${theme}]`}
                      value={formData.birthDate}
                      onChange={(val) => setFormData({ ...formData, birthDate: val })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Tempat Lahir</label>
                    <input
                      type="text" placeholder="Cth: BEKASI"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={formData.birthPlace}
                      onChange={(e) => setFormData({ ...formData, birthPlace: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Alamat Tempat Tinggal</label>
                    <textarea
                      rows="3" placeholder="Jl. Raya Utama No. 12..."
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={formData.address}
                      onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                    ></textarea>
                  </div>
                </div>
                <div className="space-y-4">
                  <div>
                    <label className="block mb-1 font-medium">No. Telepon / WhatsApp</label>
                    <input
                      type="text" required placeholder="08123456789"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={formData.phone}
                      onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Nomor Paspor</label>
                    <input
                      type="text" placeholder="X1234567"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5 font-mono`}
                      value={formData.passportNumber}
                      onChange={(e) => setFormData({ ...formData, passportNumber: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Tanggal Terbit Paspor</label>
                    <DateFieldID
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      nativeClassName={`[color-scheme:${theme}]`}
                      value={formData.passportIssueDate}
                      onChange={(val) => setFormData({ ...formData, passportIssueDate: val })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Tanggal Expired Paspor</label>
                    <DateFieldID
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      nativeClassName={`[color-scheme:${theme}]`}
                      value={formData.passportExpiry}
                      onChange={(val) => setFormData({ ...formData, passportExpiry: val })}
                    />
                  </div>
                  <div>
                    <label className="block mb-1 font-medium">Kantor Imigrasi Penerbit</label>
                    <input
                      type="text" placeholder="Cth: DEPOK"
                      className={`w-full ${styles.inputBg} rounded-lg p-2.5`}
                      value={formData.passportIssuingOffice}
                      onChange={(e) => setFormData({ ...formData, passportIssuingOffice: e.target.value })}
                    />
                  </div>
                </div>
              </div>

              <div className={`pt-4 flex justify-end gap-3 border-t ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                <button type="button" onClick={() => setShowModal(false)} className={`px-4 py-2 ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'} rounded-lg`}>
                  Batal
                </button>
                <button type="submit" disabled={isSavingJamaah} className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium disabled:opacity-60 disabled:cursor-not-allowed">
                  {isSavingJamaah ? 'Menyimpan...' : (editingId ? 'Simpan Perubahan' : 'Simpan Jamaah')}
                </button>
              </div>
            </form>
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
          className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 rounded-lg text-sm font-medium transition-all shadow-lg"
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
