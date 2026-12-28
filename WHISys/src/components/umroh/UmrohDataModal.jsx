'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { db } from '@/lib/firebase';
import { doc, updateDoc } from 'firebase/firestore';
import { X, Loader2, AlertTriangle, CheckCircle2, Syringe, Users, Landmark, Shirt } from 'lucide-react';
import DateFieldID from '@/components/DateFieldID';
import { logActivity } from '@/lib/activityLog';
import {
  MAHRAM_RELATIONS, UNIFORM_SIZES, BPIH_CURRENCIES, isHajiType,
  umrohInfoFromBooking, umrohInfoStatus, normalizeUmrohInfo, validateUmrohInfo, estimateReturnDate,
} from '@/lib/umrohInfo';

const fmtDate = (d) => {
  if (!d) return '-';
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

// Didefinisikan di luar komponen supaya input di dalamnya tidak kehilangan
// fokus tiap ketikan (komponen yang dibuat ulang tiap render = di-mount ulang).
function Section({ icon: Icon, title, children, tone = 'text-emerald-500', innerCls, titleCls }) {
  return (
    <div className={`${innerCls} border rounded-xl p-3.5 space-y-3`}>
      <p className={`text-xs font-bold ${titleCls} flex items-center gap-1.5`}><Icon className={`w-4 h-4 ${tone}`} /> {title}</p>
      {children}
    </div>
  );
}

// Modal "Data Umroh / Haji" per jamaah (1 booking). Data disimpan di
// bookings/{id}.umrohInfo. Muncul cuma buat paket berjenis Umroh*/Haji*.
//   booking     : dokumen booking yang dibuka
//   pkg         : paket booking ini (buat jenis paket & durasi)
//   gender      : 'L' | 'P' | '' dari data master jamaah
//   candidates  : booking lain (aktif) di paket yang sama — pilihan mahram
export default function UmrohDataModal({ booking, pkg, gender = '', candidates = [], theme = 'dark', currentUser = null, onClose, onSaved }) {
  const isDark = theme === 'dark';
  const haji = isHajiType(pkg || '');
  const [form, setForm] = useState(() => umrohInfoFromBooking(booking));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { setForm(umrohInfoFromBooking(booking)); setError(''); }, [booking?.id]);

  const setField = (k, v) => setForm((p) => ({ ...p, [k]: v }));

  const s = {
    card: isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm',
    inner: isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200',
    title: isDark ? 'text-white' : 'text-slate-900',
    sub: isDark ? 'text-slate-400' : 'text-slate-500',
    input: `w-full rounded-lg border px-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-brand-500 ${isDark ? 'bg-slate-950 text-slate-200 border-slate-800' : 'bg-white text-slate-800 border-slate-300'}`,
    label: `block text-[0.6875rem] font-medium mb-1 ${isDark ? 'text-slate-400' : 'text-slate-500'}`,
  };

  // Status dihitung dari isian form yang sedang diedit (preview langsung).
  const status = useMemo(() => umrohInfoStatus({ ...booking, umrohInfo: form }, pkg, gender), [booking, form, pkg, gender]);
  const returnDate = estimateReturnDate(booking?.departureDate || pkg?.departureDate, pkg);

  const mahramOptions = candidates.filter((c) => c.id !== booking?.id);

  const handlePickMahramBooking = (id) => {
    const c = mahramOptions.find((x) => x.id === id);
    setForm((p) => ({ ...p, mahramBookingId: id, mahramName: c ? (c.jamaahName || p.mahramName) : p.mahramName }));
  };

  const handleSave = async () => {
    const errs = validateUmrohInfo(form);
    if (errs.length) { setError(errs.join(' ')); return; }
    setSaving(true);
    setError('');
    try {
      const payload = {
        ...normalizeUmrohInfo(form, haji),
        updatedAt: new Date().toISOString(),
        updatedBy: currentUser?.fullName || currentUser?.email || '',
      };
      await updateDoc(doc(db, 'bookings', booking.id), { umrohInfo: payload, updatedAt: payload.updatedAt });
      logActivity({
        userId: currentUser?.uid,
        userName: currentUser?.fullName || currentUser?.email,
        userRole: currentUser?.role,
        action: 'update',
        module: 'Booking & Manifest',
        targetLabel: booking.jamaahName || booking.bookingCode,
        details: `Mengubah data umroh/haji booking ${booking.bookingCode || '-'}.`,
      });
      onSaved?.(payload);
    } catch (err) {
      setError('Gagal menyimpan: ' + err.message);
    }
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
      <div className={`${s.card} border rounded-2xl w-full max-w-xl p-6 relative max-h-[90vh] overflow-y-auto`}>
        <button onClick={onClose} className={`absolute right-4 top-4 ${s.sub}`} aria-label="Tutup"><X className="w-5 h-5" /></button>

        <h3 className={`text-lg font-bold ${s.title} mb-1`}>🕋 Data {haji ? 'Haji' : 'Umroh'} Jamaah</h3>
        <p className={`text-xs ${s.sub} mb-4`}>
          Jamaah: <strong className={s.title}>{booking.jamaahName}</strong>
          {gender && <> ({gender === 'P' ? 'Wanita' : 'Pria'})</>} • Kode: <span className="font-mono text-emerald-500">{booking.bookingCode}</span>
          <br />Paket: {booking.packageName || pkg?.name || '-'} • Berangkat {fmtDate(estimateReturnDate(booking.departureDate || pkg?.departureDate, { durationDays: '1' }))}
          {returnDate && <> • perkiraan pulang {fmtDate(returnDate)}</>}
        </p>

        {status.warnings.length > 0 ? (
          <div className="mb-4 p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-500 text-[0.6875rem] space-y-0.5">
            {status.warnings.map((w) => <div key={w} className="flex items-start gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" /> {w}</div>)}
          </div>
        ) : (
          <div className="mb-4 p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-500 text-[0.6875rem] flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5" /> Data {haji ? 'haji' : 'umroh'} lengkap.
          </div>
        )}

        <div className="space-y-3">
          <Section innerCls={s.inner} titleCls={s.title} icon={Syringe} title="Vaksin Meningitis (ICV)" tone="text-rose-500">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={s.label}>Tanggal Vaksin</label>
                <DateFieldID value={form.meningitisDate} onChange={(v) => setField('meningitisDate', v)} className={s.input} />
              </div>
              <div>
                <label className={s.label}>Berlaku Sampai</label>
                <DateFieldID value={form.meningitisValidUntil} onChange={(v) => setField('meningitisValidUntil', v)} className={s.input} />
              </div>
              <div>
                <label className={s.label}>No. Sertifikat ICV</label>
                <input className={s.input} value={form.meningitisCertNo} onChange={(e) => setField('meningitisCertNo', e.target.value)} placeholder="opsional" />
              </div>
              <div>
                <label className={s.label}>Tempat Vaksin</label>
                <input className={s.input} value={form.meningitisPlace} onChange={(e) => setField('meningitisPlace', e.target.value)} placeholder="mis. KKP Soekarno-Hatta" />
              </div>
            </div>
            <p className={`text-[0.6875rem] ${s.sub}`}>Isi "Berlaku Sampai" sesuai yang tertulis di buku kuning (ICV). File scan tetap diupload lewat Checklist Dokumen → Sertifikat Vaksin Meningitis.</p>
          </Section>

          <Section innerCls={s.inner} titleCls={s.title} icon={Users} title={`Mahram${gender === 'P' ? '' : ' (opsional)'}`} tone="text-purple-500">
            {mahramOptions.length > 0 && (
              <div>
                <label className={s.label}>Pilih dari peserta paket yang sama</label>
                <select className={s.input} value={form.mahramBookingId} onChange={(e) => handlePickMahramBooking(e.target.value)}>
                  <option value="">— bukan peserta paket ini / ketik manual —</option>
                  {mahramOptions.map((c) => (
                    <option key={c.id} value={c.id}>{c.jamaahName} ({c.groupBookingCode || c.bookingCode})</option>
                  ))}
                </select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={s.label}>Nama Mahram</label>
                <input className={s.input} value={form.mahramName} onChange={(e) => setForm((p) => ({ ...p, mahramName: e.target.value, mahramBookingId: '' }))} />
              </div>
              <div>
                <label className={s.label}>Hubungan</label>
                <select className={s.input} value={form.mahramRelation} onChange={(e) => setField('mahramRelation', e.target.value)}>
                  <option value="">— pilih —</option>
                  {MAHRAM_RELATIONS.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </div>
            </div>
          </Section>

          {haji && (
            <Section innerCls={s.inner} titleCls={s.title} icon={Landmark} title="Data Haji" tone="text-amber-500">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <label className={s.label}>Nomor Porsi</label>
                  <input className={`${s.input} font-mono`} value={form.hajiPorsiNumber} onChange={(e) => setField('hajiPorsiNumber', e.target.value)} placeholder="nomor porsi dari Kemenag / SISKOPATUH" />
                </div>
                <div>
                  <label className={s.label}>BPIH</label>
                  <input className={s.input} inputMode="decimal" value={form.hajiBpih} onChange={(e) => setField('hajiBpih', e.target.value)} placeholder="0" />
                </div>
                <div>
                  <label className={s.label}>Mata Uang</label>
                  <select className={s.input} value={form.hajiBpihCurrency} onChange={(e) => setField('hajiBpihCurrency', e.target.value)}>
                    {BPIH_CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div className="col-span-2">
                  <label className={s.label}>Catatan Haji</label>
                  <input className={s.input} value={form.hajiNotes} onChange={(e) => setField('hajiNotes', e.target.value)} placeholder="mis. setoran awal, estimasi tahun berangkat" />
                </div>
              </div>
              <p className={`text-[0.6875rem] ${s.sub}`}>BPIH di sini catatan saja — tidak mengubah tagihan atau jurnal.</p>
            </Section>
          )}

          <Section innerCls={s.inner} titleCls={s.title} icon={Shirt} title="Perlengkapan" tone="text-blue-500">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={s.label}>Ukuran Seragam</label>
                <select className={s.input} value={form.uniformSize} onChange={(e) => setField('uniformSize', e.target.value)}>
                  <option value="">— pilih —</option>
                  {UNIFORM_SIZES.map((z) => <option key={z} value={z}>{z}</option>)}
                </select>
              </div>
              <div>
                <label className={s.label}>Catatan</label>
                <input className={s.input} value={form.notes} onChange={(e) => setField('notes', e.target.value)} placeholder="mis. kursi roda, diet khusus" />
              </div>
            </div>
          </Section>
        </div>

        {error && <div className="mt-3 p-2.5 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-[0.6875rem]">{error}</div>}

        <div className="flex justify-end gap-2 mt-5">
          <button onClick={onClose} className={`px-4 py-2 rounded-lg text-xs ${s.sub}`}>Batal</button>
          <button onClick={handleSave} disabled={saving} className="px-4 py-2 rounded-lg text-xs font-medium bg-brand-600 hover:bg-brand-500 text-white disabled:opacity-60 flex items-center gap-1.5">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Simpan
          </button>
        </div>
      </div>
    </div>
  );
}
