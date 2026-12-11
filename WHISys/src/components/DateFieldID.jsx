'use client';

import React from 'react';
import { Calendar } from 'lucide-react';

// Browser native <input type="date"> selalu menyimpan value dalam format ISO
// (yyyy-mm-dd), tapi TAMPILANNYA (waktu nggak lagi fokus/diedit) ngikutin locale
// browser/OS si user — jadi bisa keluar sebagai mm/dd/yyyy di komputer yang locale-nya
// English (US), padahal kita mau selalu dd/mm/yyyy di seluruh sistem WHISys.
//
// Komponen ini nge-render teks tampilannya sendiri (selalu dd/mm/yyyy), sementara
// <input type="date"> aslinya tetap ada tapi disembunyikan (opacity-0) dan
// ditumpuk pas di atasnya — jadi begitu diklik, kalender picker bawaan browser tetap
// kebuka & value yang tersimpan tetap format ISO seperti biasa (kompatibel sama kode
// yang udah ada, nggak perlu ubah cara nyimpen ke Firestore).
export default function DateFieldID({
  value,
  onChange,
  required = false,
  className = '',
  nativeClassName = '',
  name,
  placeholder = 'dd/mm/yyyy',
  min,
  max
}) {
  const displayValue = formatDDMMYYYY(value);

  return (
    <div className="relative">
      <div className={`${className} flex items-center justify-between gap-2 pointer-events-none select-none`}>
        {displayValue ? <span>{displayValue}</span> : <span className="opacity-40">{placeholder}</span>}
        <Calendar className="w-4 h-4 opacity-50 shrink-0" />
      </div>
      <input
        type="date"
        name={name}
        required={required}
        min={min}
        max={max}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        // Chrome/Edge hanya membuka kalender bila yang diklik ikon kecil di tepi kanan input asli; klik di
        // bagian lain cuma memfokuskan segmen tanggal yang transparan, jadi kolom terasa "mati". Buka paksa
        // kalendernya di klik mana pun (showPicker didukung Chrome 99+, Safari 16+, Firefox 101+; yang belum
        // mendukung tetap memakai perilaku bawaan browser).
        onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch { /* picker sudah terbuka / tidak didukung */ } }}
        className={`absolute inset-0 w-full h-full opacity-0 cursor-pointer ${nativeClassName}`}
      />
    </div>
  );
}

export function formatDDMMYYYY(isoDate) {
  if (!isoDate) return '';
  const d = new Date(isoDate);
  if (isNaN(d.getTime())) return '';
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}
