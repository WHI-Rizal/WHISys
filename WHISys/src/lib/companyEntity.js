// Dua PT dalam satu sistem (30 Des 2026).
// Mulai 1 Januari 2027 WHI kembali menjadi satu PT: PT Wisata Halal Indonesia
// (WHINDO). Booking yang dibuat SEBELUM tanggal itu tetap milik PT Wisata Halal
// Internasional (WHINTER) sampai selesai, termasuk pelunasannya setelah
// 1 Januari. PT sebuah booking ditentukan dari TANGGAL BOOKING-nya (keputusan
// no. 8, walaupun paketnya sama).
//
// Identitas PT dibaca dari settings/company_profile:
//   company        -> WHINTER (data lama, dipakai sejak awal)
//   companyWhindo  -> WHINDO  (diisi dari menu Pengaturan > Identitas PT)
// Kalau companyWhindo belum diisi, dipakai DEFAULT_WHINDO_PROFILE di bawah
// (data dari NPWP & NIB/SK PPIU/PIHK yang dikirim tim, 30 Des 2026).

export const CUTOVER_DATE = '2027-01-01';
export const ENTITY_WHINTER = 'WHINTER';
export const ENTITY_WHINDO = 'WHINDO';

export const ENTITY_LABEL = {
  WHINTER: 'PT Wisata Halal Internasional (WHINTER)',
  WHINDO: 'PT Wisata Halal Indonesia (WHINDO)',
};

// 'YYYY-MM-DD' menurut jam Jakarta — sama di browser kantor maupun di server
// (VPS berjalan di UTC), supaya booking jam 00:30 WIB tanggal 1 Januari
// tidak terbaca 31 Desember di server.
const JKT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' });
const localDay = (v) => {
  if (!v) return '';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = v instanceof Date ? v : new Date(s);
  if (isNaN(d.getTime())) return s.slice(0, 10);
  return JKT_DAY.format(d);
};

export const entityForDate = (dateLike) => {
  const day = localDay(dateLike);
  return day && day >= CUTOVER_DATE ? ENTITY_WHINDO : ENTITY_WHINTER;
};

// PT pemilik booking: field `entity` kalau sudah diset, kalau belum dari
// tanggal booking dibuat (createdAt). Tanpa tanggal sama sekali = data lama
// = WHINTER.
export const entityOfBooking = (booking) => {
  const e = booking?.entity;
  if (e === ENTITY_WHINDO || e === ENTITY_WHINTER) return e;
  return entityForDate(booking?.createdAt || booking?.bookingDate || '');
};

// PT untuk booking BARU yang sedang dibuat sekarang.
export const entityForNewBooking = (now = new Date()) => entityForDate(now);

export const DEFAULT_WHINDO_PROFILE = {
  name: 'PT. WISATA HALAL INDONESIA',
  tagline: 'Penyelenggara Perjalanan Ibadah Umrah, Haji Khusus & Wisata Halal',
  address: 'Ruko Graha Cireundeu No. 1C, Cireundeu, Ciputat Timur, Kota Tangerang Selatan, Banten 15445',
  phone: '0817181796',
  email: 'wisatahalalindonesia.tour@gmail.com',
  npwp: '93.282.418.8-061.000',
  nib: '9120218033107',
  ppiuNumber: 'Izin PPIU No. 91202180331070004',
  pihkNumber: 'Izin PIHK No. 91202180331070005',
  bankAccounts: [
    { bankName: 'Bank Syariah Indonesia (BSI) - IDR', bankAccount: '8075554443 a.n. PT. Wisata Halal Indonesia' },
    { bankName: 'Bank Central Asia (BCA) - IDR', bankAccount: '6760888778 a.n. PT. Wisata Halal Indonesia' },
    { bankName: 'Bank Muamalat Indonesia - IDR', bankAccount: '3270009432 a.n. PT. Wisata Halal Indonesia' },
    { bankName: 'Bank Muamalat Indonesia - USD', bankAccount: '3270009706 a.n. Wisata Halal Indonesia' },
  ],
};

const WHINTER_FALLBACK = {
  name: 'PT. WISATA HALAL INTERNASIONAL',
  tagline: 'Penyelenggara Perjalanan Wisata Halal',
  address: 'Ruko Graha Cirendeu No.1C Jl. Cirendeu Raya, Tangerang Selatan, Banten, Indonesia, 15445',
  phone: '+62 812-0000-0000',
  email: 'admin@wisatahalalindonesia.id',
};

const hasBanks = (p) => Array.isArray(p?.bankAccounts) && p.bankAccounts.some(a => a && (a.bankName || a.bankAccount));

// settingsDoc = isi dokumen settings/company_profile (boleh null).
// Hasil: profil lengkap { name, tagline, address, phone, email, npwp?, ppiuNumber?, pihkNumber?, bankAccounts[] }.
export const companyProfileFor = (entity, settingsDoc) => {
  if (entity === ENTITY_WHINDO) {
    const saved = settingsDoc?.companyWhindo || {};
    const merged = { ...DEFAULT_WHINDO_PROFILE };
    Object.entries(saved).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') merged[k] = v; });
    if (!hasBanks(saved)) merged.bankAccounts = DEFAULT_WHINDO_PROFILE.bankAccounts;
    return merged;
  }
  const c = settingsDoc?.company || {};
  const bankAccounts = hasBanks(c)
    ? c.bankAccounts
    : [{ bankName: c.bankName || 'Bank Syariah Indonesia (BSI)', bankAccount: c.bankAccount || '788-9900-112 a.n. PT. Wisata Halal Internasional' }];
  return {
    ...WHINTER_FALLBACK,
    ...Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== null && v !== '')),
    tagline: c.tagline || WHINTER_FALLBACK.tagline,
    // Invoice WHINTER sejak awal sengaja tanpa nomor izin PPIU (paket wisata).
    ppiuNumber: '',
    pihkNumber: '',
    bankAccounts,
  };
};

export const companyProfileForBooking = (booking, settingsDoc) => companyProfileFor(entityOfBooking(booking), settingsDoc);

// Baris legal di bawah alamat kop invoice (NPWP / izin), kosong kalau tidak ada.
export const legalLineOf = (profile) => [
  profile?.npwp ? `NPWP: ${profile.npwp}` : '',
  profile?.ppiuNumber || '',
  profile?.pihkNumber || '',
].filter(Boolean).join(' | ');
