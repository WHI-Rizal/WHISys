// Data khusus jamaah umroh & haji (Tahap 2, Des 2026).
// Disimpan per booking (1 booking = 1 jamaah) di field `umrohInfo`:
//   mahramName, mahramRelation, mahramBookingId,
//   meningitisDate, meningitisValidUntil, meningitisCertNo, meningitisPlace,
//   hajiPorsiNumber, hajiBpih, hajiBpihCurrency, hajiNotes,
//   uniformSize, notes, updatedAt, updatedBy
// Fungsi di file ini murni (tanpa React/Firestore) supaya bisa diuji sendiri.

export const isUmrohHajiType = (typeOrPkg) => {
  const t = typeof typeOrPkg === 'string' ? typeOrPkg : typeOrPkg?.type;
  return /^(umroh|haji)/i.test(String(t || '').trim());
};

export const isHajiType = (typeOrPkg) => {
  const t = typeof typeOrPkg === 'string' ? typeOrPkg : typeOrPkg?.type;
  return /^haji/i.test(String(t || '').trim());
};

export const MAHRAM_RELATIONS = [
  'Suami', 'Ayah', 'Anak Laki-laki', 'Saudara Laki-laki', 'Kakek', 'Cucu Laki-laki',
  'Paman', 'Keponakan Laki-laki', 'Mertua Laki-laki', 'Menantu Laki-laki', 'Lainnya',
];

export const UNIFORM_SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL', '4XL', '5XL'];

export const BPIH_CURRENCIES = ['IDR', 'USD'];

export const EMPTY_UMROH_INFO = {
  mahramName: '',
  mahramRelation: '',
  mahramBookingId: '',
  meningitisDate: '',
  meningitisValidUntil: '',
  meningitisCertNo: '',
  meningitisPlace: '',
  hajiPorsiNumber: '',
  hajiBpih: '',
  hajiBpihCurrency: 'USD',
  hajiNotes: '',
  uniformSize: '',
  notes: '',
};

export const umrohInfoFromBooking = (booking) => ({ ...EMPTY_UMROH_INFO, ...(booking?.umrohInfo || {}) });

// 'YYYY-MM-DD' -> Date lokal tengah malam (hindari geser sehari karena UTC).
const parseISO = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(d.getTime()) ? null : d;
};

const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const DAY = 24 * 60 * 60 * 1000;

// durationDays paket disimpan sebagai teks ("9 Hari", "12 hari", "9").
export const packageDurationDays = (pkg) => {
  const m = /(\d+)/.exec(String(pkg?.durationDays || ''));
  return m ? Number(m[1]) : 0;
};

// Perkiraan tanggal pulang = tgl berangkat + (durasi - 1) hari. null kalau tidak diketahui.
export const estimateReturnDate = (departureDate, pkg) => {
  const dep = parseISO(departureDate);
  if (!dep) return null;
  const n = packageDurationDays(pkg);
  return n > 0 ? addDays(dep, n - 1) : dep;
};

// Cek kelengkapan & peringatan data umroh/haji untuk 1 booking.
// gender: 'L' | 'P' | '' (dari data master jamaah).
// Hasil: { filled, total, warnings: [string], complete }
export const umrohInfoStatus = (booking, pkg, gender = '') => {
  const info = umrohInfoFromBooking(booking);
  const haji = isHajiType(pkg || booking?.packageType || '');
  const warnings = [];
  const checks = [];

  // 1. Vaksin meningitis (wajib untuk umroh & haji).
  const vacDate = parseISO(info.meningitisDate);
  const vacUntil = parseISO(info.meningitisValidUntil);
  checks.push(Boolean(vacDate && vacUntil));
  const dep = parseISO(booking?.departureDate || pkg?.departureDate);
  if (!vacDate) {
    warnings.push('Vaksin meningitis belum diisi');
  } else {
    if (dep && (dep - vacDate) / DAY < 10) warnings.push('Vaksin meningitis kurang dari 10 hari sebelum berangkat');
    const ret = estimateReturnDate(booking?.departureDate || pkg?.departureDate, pkg);
    if (vacUntil && ret && vacUntil < ret) warnings.push('Masa berlaku vaksin meningitis habis sebelum pulang');
    if (!vacUntil) warnings.push('Masa berlaku vaksin meningitis belum diisi');
  }

  // 2. Ukuran seragam (buat perlengkapan).
  checks.push(Boolean(info.uniformSize));
  if (!info.uniformSize) warnings.push('Ukuran seragam belum diisi');

  // 3. Mahram: cuma dicatat buat jamaah wanita. Tidak memblokir (Arab Saudi
  //    sudah tidak mewajibkan mahram untuk wanita dewasa dalam rombongan),
  //    tapi diingatkan supaya tim operasional sadar.
  if (gender === 'P') {
    checks.push(Boolean(info.mahramName || info.mahramBookingId));
    if (!info.mahramName && !info.mahramBookingId) warnings.push('Jamaah wanita: mahram belum dicatat');
  }

  // 4. Data haji.
  if (haji) {
    checks.push(Boolean(String(info.hajiPorsiNumber || '').trim()));
    if (!String(info.hajiPorsiNumber || '').trim()) warnings.push('Nomor porsi haji belum diisi');
    checks.push(Number(info.hajiBpih) > 0);
    if (!(Number(info.hajiBpih) > 0)) warnings.push('BPIH belum diisi');
  }

  const filled = checks.filter(Boolean).length;
  return { filled, total: checks.length, warnings, complete: filled === checks.length && warnings.length === 0 };
};

// Bersihkan isian form sebelum disimpan ke Firestore.
export const normalizeUmrohInfo = (form, haji = false) => {
  const s = (v) => String(v ?? '').trim();
  const out = {
    mahramName: s(form.mahramName),
    mahramRelation: s(form.mahramRelation),
    mahramBookingId: s(form.mahramBookingId),
    meningitisDate: s(form.meningitisDate),
    meningitisValidUntil: s(form.meningitisValidUntil),
    meningitisCertNo: s(form.meningitisCertNo).toUpperCase(),
    meningitisPlace: s(form.meningitisPlace),
    uniformSize: s(form.uniformSize),
    notes: s(form.notes),
  };
  if (haji) {
    out.hajiPorsiNumber = s(form.hajiPorsiNumber).replace(/\s+/g, '');
    out.hajiBpih = Number(String(form.hajiBpih ?? '').replace(/\D/g, '')) || 0;
    out.hajiBpihCurrency = BPIH_CURRENCIES.includes(form.hajiBpihCurrency) ? form.hajiBpihCurrency : 'USD';
    out.hajiNotes = s(form.hajiNotes);
  }
  return out;
};

export const validateUmrohInfo = (form) => {
  const errors = [];
  const vac = parseISO(form.meningitisDate);
  const until = parseISO(form.meningitisValidUntil);
  if (form.meningitisDate && !vac) errors.push('Tanggal vaksin meningitis tidak valid.');
  if (form.meningitisValidUntil && !until) errors.push('Tanggal berlaku vaksin tidak valid.');
  if (vac && until && until <= vac) errors.push('Masa berlaku vaksin harus setelah tanggal vaksin.');
  if (vac && vac > new Date()) errors.push('Tanggal vaksin tidak boleh di masa depan.');
  return errors;
};
