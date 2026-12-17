// =====================================================================
// LABEL HARI & TANGGAL ITINERARY (17 Des 2026)
// Dipakai bersama oleh: halaman katalog publik (/katalog/[id]), cetakan
// itinerary (itineraryPrintDoc.js), teks WhatsApp & editor itinerary di
// PackagesModule.
//
// Data itinerary per hari cuma punya title/description/meals/hotel — TIDAK
// ada tanggal. Tanggal tiap hari dihitung otomatis dari tanggal berangkat
// paket + urutan hari, jadi selalu benar walau paketnya diduplikat ke
// tanggal keberangkatan lain.
//
// Beberapa paket punya tanggal yang diketik MANUAL di baris pertama
// deskripsi (mis. "Kamis, 11/03/2027") dan judul yang diawali nomor hari
// ("D1:", "DAY 1", "Hari ke-1, Rute / Lokasi :"). Waktu DITAMPILKAN, baris
// tanggal manual & awalan nomor hari itu disembunyikan supaya tidak dobel
// dengan label otomatis. Data aslinya di Firestore TIDAK diubah.
// =====================================================================

const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

// Ambil Y-M-D dari 'YYYY-MM-DD', ISO lengkap, atau 'DD/MM/YYYY' tanpa
// tergantung zona waktu browser/server (dihitung di UTC).
function parseYmd(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Tanggal hari ke-(idx+1) dalam bentuk "Kamis, 11 Maret 2027", atau '' kalau tanggal berangkat kosong. */
export function itineraryDayDate(departureDate, idx) {
  const base = parseYmd(departureDate);
  if (base == null) return '';
  const d = new Date(base + idx * 86400000);
  return `${HARI[d.getUTCDay()]}, ${String(d.getUTCDate()).padStart(2, '0')} ${BULAN[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "Hari ke-1 · Kamis, 11 Maret 2027" (atau "Hari ke-1" kalau tanggal berangkat belum diisi). */
export function itineraryDayLabel(departureDate, idx) {
  const date = itineraryDayDate(departureDate, idx);
  return `Hari ke-${idx + 1}${date ? ` · ${date}` : ''}`;
}

/** Judul hari tanpa awalan nomor hari ("D1:", "DAY 1", "Hari ke-1, Rute / Lokasi :") — hanya kalau nomornya sama dengan urutan hari. */
export function cleanItineraryDayTitle(title, idx) {
  const t = String(title || '').trim();
  const m = t.match(/^(?:hari\s*ke\s*-?\s*|day\s*|d\s*)(\d{1,2})(?!\d)\s*(?:[:,.\-–—)]\s*)?(?:rute\s*\/\s*lokasi\s*:?\s*)?/i);
  if (!m || Number(m[1]) !== idx + 1) return t;
  return t.slice(m[0].length).trim();
}

const DAY_RE = "(?:senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const MONTH_RE = '(?:jan(?:uari|uary)?|feb(?:ruari|ruary)?|mar(?:et|ch)?|apr(?:il)?|mei|may|jun[ei]?|jul[iy]?|agu(?:stus)?|aug(?:ust)?|sep(?:t(?:ember)?)?|okt(?:ober)?|oct(?:ober)?|nov(?:ember)?|des(?:ember)?|dec(?:ember)?)';
const DATE_LINE = new RegExp(
  `^(?:${DAY_RE}\\s*,?\\s*)?(?:\\d{1,2}\\s*[\\/.-]\\s*\\d{1,2}\\s*[\\/.-]\\s*\\d{2,4}|\\d{1,2}\\s+${MONTH_RE}\\.?\\s+\\d{4})\\s*$` +
  `|^${DAY_RE}\\s*$`, 'i');

/** Deskripsi tanpa baris tanggal manual di paling atas (mis. "Kamis, 11/03/2027"). */
export function stripLeadingDateLine(description) {
  const s = String(description || '');
  const lines = s.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first === -1 || !DATE_LINE.test(lines[first].trim())) return s;
  return lines.slice(first + 1).join('\n').replace(/^\s*\n/, '');
}
