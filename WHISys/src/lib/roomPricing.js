// =====================================================================
// HARGA PAKET PER TIPE KAMAR (28 Des 2026)
//
// Paket Umroh/Haji punya harga berbeda per tipe kamar: Quint (5 orang),
// Quad (4), Triple (3), Double (2). Paket wisata biasanya cuma pakai
// Harga Utama (= Quad). Semua tempat yang menghitung harga booking
// (booking baru, edit, tambah peserta, edit grup, reschedule, order CRM)
// memakai basePriceForRoom() supaya aturannya sama.
//
// Harga Utama paket disimpan di priceMain & priceQuad (nilainya sama).
// Tipe kamar yang harganya kosong / 0 -> pakai Harga Utama.
// Tipe kamar lain (dibuat sendiri di Kelola Tipe Kamar) -> Harga Utama.
// =====================================================================

export const ROOM_PRICE_FIELDS = {
  Quint: 'priceQuint',
  Quad: 'priceQuad',
  Triple: 'priceTriple',
  Double: 'priceDouble',
};

// Urutan tampil di form paket (kamar paling ramai -> paling privat)
export const ROOM_PRICE_ORDER = ['Quint', 'Quad', 'Triple', 'Double'];

export const mainPrice = (pkg) => Number(pkg?.priceQuad || pkg?.priceMain || 0);

export const basePriceForRoom = (pkg, roomType) => {
  const main = mainPrice(pkg);
  const key = Object.keys(ROOM_PRICE_FIELDS).find((k) => k.toLowerCase() === String(roomType || '').trim().toLowerCase());
  if (!key || key === 'Quad') return main;
  const v = Number(pkg?.[ROOM_PRICE_FIELDS[key]]);
  return v > 0 ? v : main;
};
