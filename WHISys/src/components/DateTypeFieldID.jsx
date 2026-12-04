'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Calendar } from 'lucide-react';

// ============================================================================
// DateTypeFieldID — field tanggal yang BISA DIKETIK (dd/mm/yyyy) dan tetap bisa
// dipilih lewat kalender. Dipakai di modul Keuangan (permintaan user Finance),
// biar input tanggal pembayaran nggak perlu scroll-scroll kalender.
//
// Beda dari DateFieldID (yang input aslinya transparan di bawah teks):
// - Ini kolom ketik biasa dengan masking. Ketik 04122026 otomatis jadi
//   04/12/2026. Urutan SELALU hari/bulan/tahun, nggak ikut bahasa browser.
// - Ikon kalender = tombol terpisah yang membuka kalender bawaan browser.
// - Nilai yang disimpan ke form tetap ISO (yyyy-mm-dd), props sama persis
//   dengan DateFieldID (value, onChange(iso), required, min, max, className).
// - Selama tanggal belum lengkap/nggak valid, nilai form dikosongin dan
//   tombol simpan ditahan lewat validasi form bawaan browser (pesan di bawah).
// ============================================================================

const pad = (n) => String(n).padStart(2, '0');

// ISO yyyy-mm-dd -> "dd/mm/yyyy" ('' kalau bukan ISO valid)
export function isoToDisplay(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

// Ambil angka saja lalu sisipkan "/" otomatis (maksimal 8 digit).
export function maskDigits(digits) {
  const d = String(digits || '').replace(/\D/g, '').slice(0, 8);
  if (d.length <= 2) return d;
  if (d.length <= 4) return `${d.slice(0, 2)}/${d.slice(2)}`;
  return `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}`;
}

// Hasil ketikan baru. Kalau user menghapus karakter "/" (digit sama persis dengan
// sebelumnya), anggap dia mau menghapus digit terakhir sebelum "/" itu.
export function nextText(prevText, rawNew) {
  const digits = String(rawNew || '').replace(/\D/g, '').slice(0, 8);
  const prevDigits = String(prevText || '').replace(/\D/g, '');
  if (rawNew.length < prevText.length && digits === prevDigits) {
    return maskDigits(digits.slice(0, -1));
  }
  return maskDigits(digits);
}

// "dd/mm/yyyy" -> { iso } kalau valid, { error } kalau tidak, { empty:true } kalau kosong.
export function parseDisplay(text) {
  const t = String(text || '');
  if (!t) return { empty: true };
  const m = t.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return { error: 'Tanggal belum lengkap. Format dd/mm/yyyy.' };
  const d = Number(m[1]); const mo = Number(m[2]); const y = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (y < 1900 || y > 2100 || dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    return { error: 'Tanggal nggak valid.' };
  }
  return { iso: `${y}-${pad(mo)}-${pad(d)}` };
}

export default function DateTypeFieldID({
  value,
  onChange,
  required = false,
  className = '',
  name,
  placeholder = 'dd/mm/yyyy',
  min,
  max,
}) {
  const [text, setText] = useState(isoToDisplay(value));
  const inputRef = useRef(null);
  const nativeRef = useRef(null);

  // Sinkron kalau nilai dari luar berubah (reset form, buka modal edit, dst).
  // Jangan timpa ketikan yang sedang berlangsung kalau hasilnya sama.
  useEffect(() => {
    const parsed = parseDisplay(text);
    if ((parsed.iso || '') !== (value || '')) setText(isoToDisplay(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  // Validasi bawaan browser: tahan submit kalau tanggal belum lengkap / di luar min-max.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const parsed = parseDisplay(text);
    let msg = '';
    if (parsed.error) msg = parsed.error;
    else if (parsed.empty && required) msg = 'Tanggal wajib diisi.';
    else if (parsed.iso && min && parsed.iso < min) msg = `Tanggal minimal ${isoToDisplay(min)}.`;
    else if (parsed.iso && max && parsed.iso > max) msg = `Tanggal maksimal ${isoToDisplay(max)}.`;
    el.setCustomValidity(msg);
  }, [text, required, min, max]);

  const handleType = (e) => {
    const next = nextText(text, e.target.value);
    setText(next);
    const parsed = parseDisplay(next);
    onChange(parsed.iso || '');
  };

  const openPicker = () => {
    const el = nativeRef.current;
    if (!el) return;
    try {
      if (typeof el.showPicker === 'function') el.showPicker();
      else { el.focus(); el.click(); }
    } catch (err) {
      el.focus();
    }
  };

  return (
    <div className="relative">
      <div className={`${className} flex items-center justify-between gap-2 focus-within:ring-1 focus-within:ring-emerald-500`}>
        <input
          ref={inputRef}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          name={name}
          value={text}
          onChange={handleType}
          placeholder={placeholder}
          maxLength={10}
          className="bg-transparent outline-none w-full min-w-0 placeholder:opacity-40"
        />
        <button
          type="button"
          tabIndex={-1}
          onClick={openPicker}
          title="Pilih dari kalender"
          className="shrink-0 opacity-50 hover:opacity-100"
        >
          <Calendar className="w-4 h-4" />
        </button>
      </div>
      {/* Kalender bawaan browser, disembunyikan. Cuma dibuka lewat tombol ikon. */}
      <input
        ref={nativeRef}
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        min={min}
        max={max}
        value={value || ''}
        onChange={(e) => { setText(isoToDisplay(e.target.value)); onChange(e.target.value); }}
        className="absolute right-0 bottom-0 w-0 h-0 opacity-0 pointer-events-none"
      />
    </div>
  );
}
