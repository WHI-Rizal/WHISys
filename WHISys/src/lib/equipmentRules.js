// Aturan "barang perlengkapan ini berlaku buat siapa" (Tahap 2 umroh, Des 2026).
// Field di equipment_items:
//   forPackage: 'all' | 'umroh' (Umroh*/Haji*) | 'non_umroh' (wisata, LA, dst)
//   forGender : 'all' | 'L' | 'P'
// Barang lama yang belum punya field ini dianggap 'all' (perilaku lama tetap).
import { isUmrohHajiType } from './umrohInfo';

export const ITEM_PACKAGE_LABEL = { all: 'Semua paket', umroh: 'Umroh & Haji saja', non_umroh: 'Selain umroh/haji' };
export const ITEM_GENDER_LABEL = { all: 'Semua jamaah', L: 'Pria saja', P: 'Wanita saja' };

export const itemAppliesToPackage = (item, pkg) => {
  const fp = item?.forPackage || 'all';
  if (fp === 'all' || !pkg) return true;
  const umroh = isUmrohHajiType(pkg);
  return fp === 'umroh' ? umroh : !umroh;
};

// gender kosong (data jamaah belum diisi) -> dianggap berlaku, biar tidak ada
// jamaah yang kelewat dapat barang cuma karena datanya belum lengkap.
export const itemAppliesToBooking = (item, pkg, gender = '') => {
  if (!itemAppliesToPackage(item, pkg)) return false;
  const fg = item?.forGender || 'all';
  if (fg === 'all' || !gender) return true;
  return fg === gender;
};

export const UMROH_STANDARD_ITEMS = [
  { name: 'Koper Bagasi', unit: 'pcs', forPackage: 'umroh', forGender: 'all', notes: '' },
  { name: 'Koper Kabin', unit: 'pcs', forPackage: 'umroh', forGender: 'all', notes: '' },
  { name: 'Tas Paspor', unit: 'pcs', forPackage: 'umroh', forGender: 'all', notes: '' },
  { name: 'Kain Ihram', unit: 'set', forPackage: 'umroh', forGender: 'L', notes: '2 lembar + sabuk' },
  { name: 'Mukena', unit: 'pcs', forPackage: 'umroh', forGender: 'P', notes: '' },
  { name: 'Kerudung / Bergo', unit: 'pcs', forPackage: 'umroh', forGender: 'P', notes: '' },
  { name: 'Seragam Batik', unit: 'pcs', forPackage: 'umroh', forGender: 'all', notes: 'ukuran dari Data Umroh jamaah' },
  { name: 'Buku Doa & Manasik', unit: 'buah', forPackage: 'umroh', forGender: 'all', notes: '' },
  { name: 'ID Card & Lanyard', unit: 'set', forPackage: 'umroh', forGender: 'all', notes: '' },
];

export const countUniformSizes = (bookings) => {
  const bySize = {};
  let unknown = 0;
  (bookings || []).forEach(b => {
    const z = b?.umrohInfo?.uniformSize;
    if (z) bySize[z] = (bySize[z] || 0) + 1; else unknown++;
  });
  return { bySize, unknown };
};
