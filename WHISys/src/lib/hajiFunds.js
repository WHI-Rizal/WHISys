// Dana titipan haji (BPIH) — 28 Des 2026.
// Untuk paket Haji Khusus/Furoda, jamaah membayar ke rekening WHI lalu WHI
// meneruskan BPIH ke bank BPS-BPIH/Kemenag. BPIH itu TITIPAN, bukan omset WHI:
// saat "Akui Pendapatan", bagian BPIH dikeluarkan dari Pendapatan DAN dari HPP
// (saling hapus dengan Biaya Dibayar Dimuka), jadi omset = fee/biaya layanan
// WHI saja. Setoran BPIH dicatat di Bayar Vendor dengan kategori di bawah.
import { isHajiType } from './umrohInfo';

export const BPIH_VENDOR_CATEGORY = 'Setoran BPIH (Titipan Haji)';

export const isBpihVendorPayment = (vp) => String(vp?.category || '').trim() === BPIH_VENDOR_CATEGORY;

// Daftar kategori vendor (bisa diedit user) + kategori BPIH kalau belum ada.
export const withBpihCategory = (categories) => {
  const list = Array.isArray(categories) ? categories : [];
  return list.includes(BPIH_VENDOR_CATEGORY) ? list : [...list, BPIH_VENDOR_CATEGORY];
};

// Boleh pakai kategori BPIH cuma untuk paket haji.
export const bpihCategoryAllowed = (category, pkg) =>
  String(category || '').trim() !== BPIH_VENDOR_CATEGORY || isHajiType(pkg);

export const sumBpih = (vendorPayments) =>
  (vendorPayments || []).filter(isBpihVendorPayment).reduce((a, vp) => a + (Number(vp.amount) || 0), 0);

// Bagian BPIH yang bisa dikeluarkan dari omset & HPP saat pengakuan:
// tidak boleh melebihi setoran jamaah (incomeTotal) maupun total biaya vendor.
export const bpihOffsetFor = ({ incomeTotal, vendorTotal, bpihTotal }) => {
  const b = Math.max(0, Number(bpihTotal) || 0);
  return Math.max(0, Math.min(b, Math.max(0, Number(incomeTotal) || 0), Math.max(0, Number(vendorTotal) || 0)));
};
