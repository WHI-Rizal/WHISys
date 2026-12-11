'use client';

import React, { useState, useRef, useEffect } from 'react';
import { AlertCircle, CheckCircle2, Info, User, Phone, BookUser, ExternalLink, Sparkles } from 'lucide-react';
import DateFieldID from '@/components/DateFieldID';
import { formatDateID, genderLabel, isPassportExpired, isPassportExpiringSoon, todayISO } from '@/lib/jamaahUtils';

// Form registrasi / edit jamaah (murni tampilan, semua state ada di JamaahModule).
// Satu kolom, tiga bagian: Identitas, Kontak, Paspor. Pesan error baru muncul setelah isian disentuh
// atau setelah user menekan Simpan, supaya form kosong tidak langsung "merah semua".

function monthsUntil(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  const now = new Date();
  return (Number(m[1]) - now.getFullYear()) * 12 + (Number(m[2]) - 1 - now.getMonth());
}

export default function JamaahForm({
  formId, form, onChange, onNikChange, errors, warnings, duplicates, nikSuggestion, onApplyNikSuggestion,
  showAllErrors, isEdit, customerCode, isDark, submitError, onSubmit, onOpenExisting,
}) {
  const [touched, setTouched] = useState({});
  // Pesan error dimunculkan saat kolom kehilangan fokus (blur). Blur terjadi DI TENGAH klik (setelah tombol mouse
  // ditekan, sebelum dilepas); kalau pesan langsung muncul, semua kolom di bawahnya bergeser dan klik jadi meleset
  // (kalender tanggal tidak terbuka, tombol gender tidak terpilih). Jadi selama tombol masih ditekan, blur hanya
  // dicatat, lalu pesannya dimunculkan sesaat setelah klik selesai.
  const pressing = useRef(false);
  const pending = useRef(new Set());
  const markTouched = (keys) => setTouched((t) => {
    if (keys.every((k) => t[k])) return t;
    const n = { ...t }; keys.forEach((k) => { n[k] = true; }); return n;
  });
  useEffect(() => {
    let timer;
    const down = () => { pressing.current = true; };
    const up = () => {
      pressing.current = false;
      if (pending.current.size === 0) return;
      const keys = [...pending.current]; pending.current.clear();
      clearTimeout(timer); timer = setTimeout(() => markTouched(keys), 80);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    return () => { clearTimeout(timer); document.removeEventListener('pointerdown', down, true); document.removeEventListener('pointerup', up, true); document.removeEventListener('pointercancel', up, true); };
  }, []);
  const touch = (k) => () => {
    if (pressing.current) { pending.current.add(k); return; }
    markTouched([k]);
  };
  const showErr = (k) => (showAllErrors || touched[k]) && errors[k];
  // Peringatan (kuning) tampil langsung saat mengedit data lama; pada registrasi baru baru muncul setelah disentuh / Simpan.
  const showWarn = (k) => !!warnings[k] && k !== 'birthDate' && (isEdit || showAllErrors || touched[k]);

  const field = isDark
    ? 'bg-slate-950 border-slate-700 text-slate-100 placeholder:text-slate-600'
    : 'bg-white border-slate-300 text-slate-900 placeholder:text-slate-400';
  const base = 'w-full rounded-lg border px-3 py-2.5 text-sm outline-none transition-colors focus:ring-2 focus:border-brand-500 focus:ring-brand-500/30';
  const inputCls = (k) => `${base} ${field} ${showErr(k) ? '!border-rose-500 focus:!ring-rose-500/30' : ''}`;
  const labelCls = `mb-1.5 block text-xs font-medium ${isDark ? 'text-slate-300' : 'text-slate-700'}`;
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const section = `flex items-center gap-2 text-[0.6875rem] font-semibold uppercase tracking-wider ${isDark ? 'text-brand-300' : 'text-brand-700'}`;
  const nativeScheme = isDark ? '[color-scheme:dark]' : '[color-scheme:light]';

  const Hint = ({ k }) => {
    if (showErr(k)) return <p id={`${formId}-${k}-err`} className="mt-1.5 flex items-start gap-1 text-xs text-rose-500" role="alert"><AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" />{errors[k]}</p>;
    if (showWarn(k)) return <p className="mt-1.5 flex items-start gap-1 text-xs text-amber-500"><Info className="mt-px h-3.5 w-3.5 shrink-0" />{warnings[k]}</p>;
    return null;
  };

  const DupBox = ({ items, tone, text }) => {
    if (!items || items.length === 0) return null;
    const cls = tone === 'block'
      ? (isDark ? 'border-rose-500/40 bg-rose-500/10 text-rose-300' : 'border-rose-300 bg-rose-50 text-rose-700')
      : (isDark ? 'border-amber-500/30 bg-amber-500/10 text-amber-300' : 'border-amber-300 bg-amber-50 text-amber-800');
    return (
      <div className={`mt-2 rounded-lg border px-3 py-2 text-xs ${cls}`}>
        <p className="font-medium">{text}</p>
        <ul className="mt-1 space-y-1">
          {items.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">{d.fullName} <span className="font-mono opacity-80">{d.customerCode}</span></span>
              {onOpenExisting && (
                <button type="button" onClick={() => onOpenExisting(d.id)} className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium underline-offset-2 hover:underline">
                  Buka data <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  };

  const nikLen = String(form.nik || '').replace(/\D/g, '').length;
  const expMonths = monthsUntil(form.passportExpiry);
  const expired = form.passportExpiry && isPassportExpired(form.passportExpiry);
  const soon = form.passportExpiry && !expired && isPassportExpiringSoon(form.passportExpiry);

  return (
    <form id={formId} onSubmit={onSubmit} noValidate onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); onSubmit(e); } }} className="space-y-7 px-5 py-5">
      {submitError && (
        <div role="alert" className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 text-xs ${isDark ? 'border-rose-500/40 bg-rose-500/10 text-rose-300' : 'border-rose-300 bg-rose-50 text-rose-700'}`}>
          <AlertCircle className="mt-px h-4 w-4 shrink-0" /><span>{submitError}</span>
        </div>
      )}

      {/* ===== Identitas ===== */}
      <section className="space-y-4" aria-labelledby={`${formId}-s1`}>
        <h3 id={`${formId}-s1`} className={section}><User className="h-3.5 w-3.5" /> Identitas</h3>

        <div>
          <label htmlFor={`${formId}-fullName`} className={labelCls}>Nama lengkap <span className="text-rose-500">*</span> <span className={`font-normal ${muted}`}>(sesuai KTP / paspor)</span></label>
          <input
            id={`${formId}-fullName`} {...(isEdit ? {} : { 'data-autofocus': true })} type="text" autoComplete="off" placeholder="Contoh: Ibrahim Khalil"
            className={inputCls('fullName')} value={form.fullName} onChange={(e) => onChange('fullName', e.target.value)} onBlur={touch('fullName')}
            aria-invalid={!!showErr('fullName')} aria-describedby={showErr('fullName') ? `${formId}-fullName-err` : undefined}
          />
          <Hint k="fullName" />
          <DupBox items={duplicates.fullName} tone="warn" text="Sudah ada jamaah dengan nama yang sama. Pastikan ini bukan data ganda:" />
        </div>

        <div>
          <div className="mb-1.5 flex items-end justify-between">
            <label htmlFor={`${formId}-nik`} className="text-xs font-medium">NIK (KTP)</label>
            <span className={`font-mono text-[0.6875rem] ${nikLen === 16 ? 'text-emerald-500' : muted}`}>{nikLen}/16</span>
          </div>
          <input
            id={`${formId}-nik`} type="text" inputMode="numeric" autoComplete="off" maxLength={20} placeholder="16 digit angka"
            className={`${inputCls('nik')} font-mono tracking-wide`} value={form.nik}
            onChange={(e) => onNikChange(e.target.value.replace(/\D/g, '').slice(0, 16))} onBlur={touch('nik')}
            aria-invalid={!!showErr('nik')} aria-describedby={showErr('nik') ? `${formId}-nik-err` : undefined}
          />
          <Hint k="nik" />
          <DupBox items={duplicates.nik} tone="block" text="NIK ini sudah terdaftar. Gunakan data yang ada agar tidak ganda:" />
          {nikSuggestion && (
            <div className={`mt-2 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${isDark ? 'border-brand-500/30 bg-brand-500/10 text-brand-200' : 'border-brand-200 bg-brand-50 text-brand-800'}`}>
              <span className="flex min-w-0 items-center gap-1.5"><Sparkles className="h-3.5 w-3.5 shrink-0" /><span className="truncate">Dari NIK: {genderLabel(nikSuggestion.gender)}, lahir {formatDateID(nikSuggestion.birthDate)}</span></span>
              <button type="button" onClick={onApplyNikSuggestion} className="shrink-0 rounded-md bg-brand-600 px-2 py-1 font-medium text-white hover:bg-brand-700">Terapkan</button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <span id={`${formId}-gender-l`} className={labelCls}>Jenis kelamin <span className="text-rose-500">*</span></span>
            <div role="radiogroup" aria-labelledby={`${formId}-gender-l`} className={`grid grid-cols-2 gap-1 rounded-lg border p-1 ${showErr('gender') ? 'border-rose-500' : isDark ? 'border-slate-700 bg-slate-950' : 'border-slate-300 bg-slate-100'}`}>
              {[['L', 'Laki-laki'], ['P', 'Perempuan']].map(([v, label]) => {
                const on = form.gender === v;
                return (
                  <button
                    key={v} type="button" role="radio" aria-checked={on}
                    onClick={() => { onChange('gender', v); touch('gender')(); }}
                    className={`rounded-md px-2 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${on ? 'bg-brand-600 text-white shadow' : isDark ? 'text-slate-400 hover:text-white' : 'text-slate-600 hover:text-slate-900'}`}
                  >{label}</button>
                );
              })}
            </div>
            <Hint k="gender" />
          </div>
          <div>
            <label className={labelCls}>Tanggal lahir</label>
            <div className="rounded-lg focus-within:ring-2 focus-within:ring-brand-500/30">
              <DateFieldID className={`${base} ${field} ${showErr('birthDate') ? '!border-rose-500' : ''}`} nativeClassName={nativeScheme} value={form.birthDate} max={todayISO()} onChange={(v) => { onChange('birthDate', v); touch('birthDate')(); }} />
            </div>
            <Hint k="birthDate" />
            {!form.birthDate && !showErr('birthDate') && <p className={`mt-1.5 text-[0.6875rem] ${muted}`}>Dipakai sebagai kunci login Portal Jamaah.</p>}
          </div>
        </div>

        <div>
          <label htmlFor={`${formId}-birthPlace`} className={labelCls}>Tempat lahir</label>
          <input id={`${formId}-birthPlace`} type="text" autoComplete="off" placeholder="Contoh: Bekasi" className={inputCls('birthPlace')} value={form.birthPlace} onChange={(e) => onChange('birthPlace', e.target.value)} />
        </div>
      </section>

      {/* ===== Kontak ===== */}
      <section className="space-y-4" aria-labelledby={`${formId}-s2`}>
        <h3 id={`${formId}-s2`} className={section}><Phone className="h-3.5 w-3.5" /> Kontak</h3>
        <div>
          <label htmlFor={`${formId}-phone`} className={labelCls}>No. WhatsApp <span className="text-rose-500">*</span></label>
          <input
            id={`${formId}-phone`} type="tel" inputMode="tel" autoComplete="off" placeholder="0812 3456 7890"
            className={inputCls('phone')} value={form.phone} onChange={(e) => onChange('phone', e.target.value)} onBlur={touch('phone')}
            aria-invalid={!!showErr('phone')} aria-describedby={showErr('phone') ? `${formId}-phone-err` : undefined}
          />
          <Hint k="phone" />
          {!showErr('phone') && !warnings.phone && <p className={`mt-1.5 text-[0.6875rem] ${muted}`}>Boleh +62 atau 08… (dirapikan otomatis saat disimpan).</p>}
          <DupBox items={duplicates.phone} tone="warn" text="Nomor ini juga dipakai jamaah lain (mungkin keluarga):" />
        </div>
        <div>
          <label htmlFor={`${formId}-address`} className={labelCls}>Alamat tempat tinggal</label>
          <textarea id={`${formId}-address`} rows={3} placeholder="Jalan, RT/RW, kelurahan, kota" className={`${inputCls('address')} resize-y`} value={form.address} onChange={(e) => onChange('address', e.target.value)} />
        </div>
      </section>

      {/* ===== Paspor ===== */}
      <section className="space-y-4" aria-labelledby={`${formId}-s3`}>
        <h3 id={`${formId}-s3`} className={section}><BookUser className="h-3.5 w-3.5" /> Paspor <span className={`font-normal normal-case tracking-normal ${muted}`}>(boleh diisi nanti)</span></h3>
        <div>
          <label htmlFor={`${formId}-passportNumber`} className={labelCls}>Nomor paspor</label>
          <input
            id={`${formId}-passportNumber`} type="text" autoComplete="off" placeholder="X1234567" maxLength={14}
            className={`${inputCls('passportNumber')} font-mono uppercase tracking-wide`} value={form.passportNumber}
            onChange={(e) => onChange('passportNumber', e.target.value.toUpperCase())} onBlur={touch('passportNumber')}
            aria-invalid={!!showErr('passportNumber')} aria-describedby={showErr('passportNumber') ? `${formId}-passportNumber-err` : undefined}
          />
          <Hint k="passportNumber" />
          <DupBox items={duplicates.passportNumber} tone="block" text="Nomor paspor ini sudah terdaftar:" />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className={labelCls}>Tanggal terbit</label>
            <div className="rounded-lg focus-within:ring-2 focus-within:ring-brand-500/30">
              <DateFieldID className={`${base} ${field}`} nativeClassName={nativeScheme} value={form.passportIssueDate} max={todayISO()} onChange={(v) => onChange('passportIssueDate', v)} />
            </div>
          </div>
          <div>
            <label className={labelCls}>Tanggal expired</label>
            <div className="rounded-lg focus-within:ring-2 focus-within:ring-brand-500/30">
              <DateFieldID className={`${base} ${field} ${showErr('passportExpiry') ? '!border-rose-500' : ''}`} nativeClassName={nativeScheme} value={form.passportExpiry} onChange={(v) => { onChange('passportExpiry', v); touch('passportExpiry')(); }} />
            </div>
            <Hint k="passportExpiry" />
            {form.passportExpiry && !errors.passportExpiry && (
              <p className={`mt-1.5 flex items-center gap-1 text-xs font-medium ${expired ? 'text-rose-500' : soon ? 'text-amber-500' : 'text-emerald-500'}`}>
                {expired ? <AlertCircle className="h-3.5 w-3.5" /> : soon ? <AlertCircle className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                {expired ? 'Sudah expired' : soon ? `Kurang dari 6 bulan lagi (${Math.max(expMonths ?? 0, 0)} bln), perlu diperpanjang` : `Berlaku ±${expMonths} bulan lagi`}
              </p>
            )}
          </div>
        </div>
        <div>
          <label htmlFor={`${formId}-passportIssuingOffice`} className={labelCls}>Kantor imigrasi penerbit</label>
          <input id={`${formId}-passportIssuingOffice`} type="text" autoComplete="off" placeholder="Contoh: Jakarta Selatan" className={inputCls('passportIssuingOffice')} value={form.passportIssuingOffice} onChange={(e) => onChange('passportIssuingOffice', e.target.value)} />
        </div>
      </section>
      {customerCode ? <p className="sr-only">Kode jamaah {customerCode}</p> : null}
    </form>
  );
}
