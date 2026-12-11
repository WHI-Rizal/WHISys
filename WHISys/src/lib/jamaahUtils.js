// Fungsi murni (tanpa React/Firestore) untuk modul Data Jamaah: format, validasi, deteksi duplikat, diff.
// Dipisah supaya bisa diuji sendiri dan dipakai ulang oleh form maupun tabel.
import { parseNikBirthInfo } from './nik';

export const FIELD_LABELS = {
  customerCode: 'kode',
  fullName: 'nama',
  nik: 'NIK',
  gender: 'jenis kelamin',
  phone: 'telepon',
  passportNumber: 'no. paspor',
  passportIssueDate: 'tgl terbit paspor',
  passportExpiry: 'tgl expired paspor',
  passportIssuingOffice: 'kantor imigrasi',
  birthPlace: 'tempat lahir',
  birthDate: 'tgl lahir',
  address: 'alamat',
};

export const EMPTY_FORM = {
  customerCode: '',
  fullName: '',
  nik: '',
  gender: '',
  phone: '',
  passportNumber: '',
  passportExpiry: '',
  passportIssueDate: '',
  passportIssuingOffice: '',
  birthPlace: '',
  address: '',
  birthDate: '',
};

const FORM_KEYS = Object.keys(EMPTY_FORM);

// ---------- Tanggal ----------
// Tanggal tersimpan sebagai 'YYYY-MM-DD'. new Date('2026-12-10') dibaca sebagai UTC sehingga di
// zona waktu sebelah barat UTC tampil mundur sehari; kita ambil bagian angkanya langsung.
export function formatDateID(value) {
  if (!value || value === '-') return '-';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(value);
  if (isNaN(d.getTime())) return String(value);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

// Logika SAMA PERSIS dengan kartu "Paspor < 6 Bulan Expired" di Dashboard Utama (page.js)
// supaya angka di kartu dan jumlah baris hasil filter selalu cocok.
export function isPassportExpiringSoon(expiry) {
  if (!expiry) return false;
  const d = new Date(expiry);
  if (isNaN(d.getTime())) return false;
  const limit = new Date();
  limit.setMonth(limit.getMonth() + 6);
  return d < limit;
}

export function isPassportExpired(expiry) {
  if (!expiry) return false;
  const d = new Date(expiry);
  if (isNaN(d.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d < today;
}

// 'none' | 'expired' | 'soon' | 'ok'
export function passportStatus(item) {
  if (!item?.passportExpiry) return item?.passportNumber ? 'noexpiry' : 'none';
  if (isPassportExpired(item.passportExpiry)) return 'expired';
  if (isPassportExpiringSoon(item.passportExpiry)) return 'soon';
  return 'ok';
}

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function ageFromBirthDate(birthDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birthDate || ''));
  if (!m) return null;
  const now = new Date();
  let age = now.getFullYear() - Number(m[1]);
  if (now.getMonth() + 1 < Number(m[2]) || (now.getMonth() + 1 === Number(m[2]) && now.getDate() < Number(m[3]))) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}

// ---------- Teks ----------
export const genderLabel = (g) => (g === 'L' ? 'Laki-laki' : g === 'P' ? 'Perempuan' : 'Belum diisi');

export function initialsOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0][0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// ---------- Telepon ----------
// Bentuk simpan: nomor Indonesia -> '08xxxxxxxxxx' (sama artinya dengan +62 8xx; kode WhatsApp yang ada
// membersihkan non-angka & mengganti 0 depan jadi 62). Nomor luar negeri -> '+<angka>'. Kosong / '-' -> ''.
export function cleanPhone(raw) {
  let s = String(raw ?? '').trim();
  if (!s || /^[-–—.\s]+$/.test(s)) return '';
  const plus = s.startsWith('+');
  s = s.replace(/[^\d]/g, '');
  if (!s) return '';
  if (plus) return s.startsWith('62') ? `0${s.slice(2)}` : `+${s}`;
  if (s.startsWith('62') && s.length >= 11) return `0${s.slice(2)}`;
  if (s.startsWith('8') && s.length >= 9) return `0${s}`;
  return s;
}

export function phoneDigitsKey(raw) {
  const c = cleanPhone(raw);
  return c.replace(/\D/g, '').replace(/^62/, '0');
}

export function formatPhoneDisplay(raw) {
  const c = cleanPhone(raw);
  if (!c) return '';
  if (c.startsWith('+')) return c;
  const body = c.replace(/\D/g, '');
  if (body.length <= 4) return body;
  const a = body.slice(0, 4);
  const rest = body.slice(4);
  const mid = rest.length > 4 ? rest.slice(0, 4) : rest;
  const tail = rest.length > 4 ? rest.slice(4) : '';
  return tail ? `${a}-${mid}-${tail}` : `${a}-${mid}`;
}

export function waLink(raw) {
  const c = cleanPhone(raw);
  if (!c) return null;
  const digits = c.startsWith('+') ? c.slice(1) : c.startsWith('0') ? `62${c.slice(1)}` : c;
  return digits.length >= 9 ? `https://wa.me/${digits}` : null;
}

// ---------- Paspor ----------
export const cleanPassportNumber = (raw) => String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');

// ---------- NIK ----------
export const digitsOnly = (s) => String(s ?? '').replace(/\D/g, '');
export const nikHint = (nik) => parseNikBirthInfo(nik); // { birthDate, gender } | null

// ---------- Form ----------
export function formFromItem(item) {
  const base = { ...EMPTY_FORM };
  if (!item) return base;
  for (const k of FORM_KEYS) base[k] = item[k] ?? base[k];
  // Data lama sering berisi "-" sebagai pengganti "kosong". Di form tampil kosong; kalau tidak diubah user,
  // nilai di database dibiarkan apa adanya (perbandingan perubahan memakai nilai yang sudah dibersihkan ini).
  if (!cleanPhone(base.phone)) base.phone = '';
  return base;
}

// Versi bersih yang benar-benar disimpan (spasi dirapikan, nomor/paspor dinormalkan).
// `original` dipakai supaya field yang tidak diubah user tidak ikut "dirapikan" (data lama tetap utuh).
export function normalizeForm(form, original = null) {
  const out = { ...form };
  const touched = (k) => !original || String(form[k] ?? '') !== String(original[k] ?? '');
  out.fullName = String(form.fullName ?? '').replace(/\s+/g, ' ').trim();
  for (const k of ['birthPlace', 'passportIssuingOffice', 'address']) out[k] = String(form[k] ?? '').trim();
  if (touched('nik')) out.nik = digitsOnly(form.nik);
  if (touched('phone')) out.phone = cleanPhone(form.phone);
  if (touched('passportNumber')) out.passportNumber = cleanPassportNumber(form.passportNumber);
  return out;
}

// Daftar field yang berubah dibanding aslinya (setelah dinormalkan).
export function changedFields(original, next) {
  return FORM_KEYS.filter((k) => String(original?.[k] ?? '') !== String(next?.[k] ?? ''));
}

// ---------- Validasi ----------
// original = null untuk registrasi baru. Pada edit, field lama yang tidak diubah user TIDAK diblokir
// (data lama banyak yang belum lengkap, jangan sampai memblokir perbaikan hal lain).
export function validateJamaah(form, original = null) {
  const errors = {};
  const warnings = {};
  const isEdit = !!original;
  const changed = (k) => !isEdit || String(form[k] ?? '').trim() !== String(original[k] ?? '').trim();

  const name = String(form.fullName ?? '').replace(/\s+/g, ' ').trim();
  if (!name) errors.fullName = 'Nama lengkap wajib diisi.';
  else if (name.length < 3) errors.fullName = 'Nama terlalu pendek.';

  if (!form.gender) {
    if (!isEdit) errors.gender = 'Pilih jenis kelamin.';
    else if (original.gender) errors.gender = 'Pilih jenis kelamin.';
    else warnings.gender = 'Jenis kelamin belum diisi.';
  }

  const nik = digitsOnly(form.nik);
  if (nik && changed('nik')) {
    if (nik.length !== 16) errors.nik = `NIK harus 16 digit (sekarang ${nik.length}).`;
  }

  const phoneClean = cleanPhone(form.phone);
  const phoneBefore = original ? cleanPhone(original.phone) : '';
  if (!phoneClean) {
    if (!isEdit) errors.phone = 'No. WhatsApp wajib diisi.';
    else if (phoneBefore) errors.phone = 'No. WhatsApp tidak boleh dikosongkan.';
    else warnings.phone = 'Belum ada nomor WhatsApp, pengingat tidak bisa dikirim.';
  } else if (changed('phone')) {
    const digits = phoneClean.replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) errors.phone = 'Nomor tidak valid (9-15 digit).';
    else if (!phoneClean.startsWith('+') && !phoneClean.startsWith('0')) errors.phone = 'Awali dengan 08… atau +62…';
  }

  if (form.birthDate && changed('birthDate')) {
    if (form.birthDate > todayISO()) errors.birthDate = 'Tanggal lahir tidak boleh di masa depan.';
    else if (form.birthDate < '1900-01-01') errors.birthDate = 'Tanggal lahir tidak masuk akal.';
  }
  if (!form.birthDate) warnings.birthDate = 'Tanggal lahir dipakai sebagai kunci login Portal Jamaah.';

  const pn = cleanPassportNumber(form.passportNumber);
  if (pn && changed('passportNumber')) {
    if (!/^[A-Z0-9]{5,12}$/.test(pn)) errors.passportNumber = 'Hanya huruf dan angka, 5-12 karakter.';
  }
  if (form.passportIssueDate && form.passportExpiry && form.passportExpiry <= form.passportIssueDate) {
    errors.passportExpiry = 'Tanggal expired harus setelah tanggal terbit.';
  }
  if (pn && !form.passportExpiry) warnings.passportExpiry = 'Isi tanggal expired agar pengingat paspor berfungsi.';

  return { errors, warnings };
}

// ---------- Duplikat ----------
// Mengembalikan jamaah LAIN (bukan yang sedang diedit) dengan NIK / paspor / telepon / nama yang sama.
export function findDuplicates(form, list, editingId = null) {
  const nik = digitsOnly(form.nik);
  const pn = cleanPassportNumber(form.passportNumber);
  const ph = phoneDigitsKey(form.phone);
  const nm = normName(form.fullName);
  const pick = (fn) => list.filter((j) => j.id !== editingId && fn(j)).slice(0, 3).map((j) => ({ id: j.id, fullName: j.fullName, customerCode: j.customerCode }));
  return {
    nik: nik.length === 16 ? pick((j) => digitsOnly(j.nik) === nik) : [],
    passportNumber: pn.length >= 5 ? pick((j) => cleanPassportNumber(j.passportNumber) === pn) : [],
    phone: ph.length >= 9 ? pick((j) => phoneDigitsKey(j.phone) === ph) : [],
    fullName: nm.length >= 3 ? pick((j) => normName(j.fullName) === nm) : [],
  };
}

// ---------- Pencarian ----------
export function matchesSearch(item, termRaw) {
  const term = String(termRaw ?? '').toLowerCase().trim();
  if (!term) return true;
  const termDigits = term.replace(/\D/g, '');
  const hay = [item.customerCode, item.fullName, item.passportNumber, item.birthPlace].map((x) => String(x ?? '').toLowerCase());
  if (hay.some((h) => h.includes(term))) return true;
  if (termDigits.length >= 3) {
    if (digitsOnly(item.nik).includes(termDigits)) return true;
    const ph = phoneDigitsKey(item.phone);
    const key = termDigits.replace(/^62/, '0');
    if (ph && (ph.includes(key) || ph.includes(termDigits))) return true;
  }
  return false;
}
