// Perhitungan PPN untuk Biro Perjalanan Wisata — mengikuti skema PPN dengan
// Besaran Tertentu (PMK No. 71/2022): DPP Nilai Lain = 10% dari Harga Jual,
// dikalikan tarif PPN 11%, sehingga PPN efektif = 1,1% dari Harga Jual.
//
// SKEMA: EXCLUDE — PPN DITAMBAHKAN DI ATAS HARGA.
// - "Harga Jual" / DPP di sini = harga akhir paket + biaya tambahan (dan
//   dikurangi diskon kalau ada) — nilai dasar SEBELUM pajak, per booking
//   (field yang dulu langsung jadi `totalAmount`).
// - PPN 1,1% dihitung dari DPP itu, lalu DITAMBAHKAN ke atasnya. Total yang
//   BENAR-BENAR ditagih ke jamaah & disimpan sebagai `totalAmount` booking
//   = DPP + PPN. PPN ini ditanggung customer (nambah total tagihan), bukan
//   lagi dianggap sudah nempel di harga jual seperti skema lama.
export const PPN_RATE = 0.011; // 1,1% efektif (11% x 10% Nilai Lain)

/**
 * Dipakai saat BIKIN BOOKING BARU / EDIT booking (recalculate) — dari harga
 * dasar (DPP = harga paket + biaya tambahan - diskon), hitung PPN 1,1% dan
 * tambahkan di atasnya jadi total akhir yang ditagih & disimpan sebagai
 * `totalAmount`.
 * @param {number} dpp - Harga akhir paket + biaya tambahan (DPP), SEBELUM PPN.
 * @returns {{ dpp: number, ppn: number, total: number }}
 *   dpp   = harga dasar sebelum pajak (input apa adanya)
 *   ppn   = PPN terutang (1,1% x dpp), DITAMBAHKAN ke total
 *   total = dpp + ppn — inilah yang ditagih ke jamaah & disimpan sebagai totalAmount
 */
export const addPPN = (dpp) => {
  const base = Number(dpp) || 0;
  const ppn = Math.round(base * PPN_RATE);
  return { dpp: base, ppn, total: base + ppn };
};

/**
 * Dipakai buat TAMPILAN breakdown dari `totalAmount` booking yang SUDAH
 * final/tersimpan (invoice, riwayat pembayaran, laporan Finance) — total di
 * sini sudah termasuk PPN di dalamnya, jadi DPP-nya diambil terbalik:
 * dpp = total / (1 + tarif). Berlaku juga buat booking versi lama (sebelum
 * PPN ditambahkan di atas harga) sebagai breakdown informasi, tanpa
 * mengubah nominal total yang sudah tersimpan.
 * @param {number} total - `totalAmount` booking / nominal transaksi yang sudah final.
 * @returns {{ dpp: number, ppn: number, total: number }}
 *   dpp   = perkiraan harga dasar sebelum pajak, dihitung mundur dari total
 *   ppn   = PPN yang terkandung di dalam total (total - dpp)
 *   total = sama dengan input, tidak berubah
 */
export const calculatePPN = (total) => {
  const finalTotal = Number(total) || 0;
  const dpp = Math.round(finalTotal / (1 + PPN_RATE));
  const ppn = finalTotal - dpp;
  return { dpp, ppn, total: finalTotal };
};
/**
 * PPN untuk BOOKING GRUP (beberapa pax dalam 1 kode rombongan).
 * Kalau PPN dibulatkan per pax lalu dijumlah, totalnya bisa selisih Rp1-2
 * dari PPN yang dihitung atas total grup (contoh: 3 pax DPP 24.733.332 /
 * 24.733.334 / 24.733.334 -> per pax 272.067 x3 = 816.201, padahal atas
 * total 74.200.000 = 816.200). Akibatnya total tagihan grup jadi Rp1 lebih
 * besar dari yang ditransfer jamaah dan muncul "sisa tagihan Rp1".
 * Fungsi ini menghitung PPN SEKALI atas total DPP grup, lalu membaginya ke
 * tiap pax (dibulatkan ke bawah, sisa rupiahnya dibagikan ke pax dengan
 * pecahan terbesar) sehingga jumlah PPN per pax == PPN grup.
 * @param {number[]} dppList - DPP tiap pax (sebelum PPN).
 * @returns {number[]} PPN tiap pax, urutan sama dengan dppList.
 */
export const splitGroupPPN = (dppList) => {
  const list = (dppList || []).map(v => Number(v) || 0);
  if (list.length === 0) return [];
  const groupPpn = Math.round(list.reduce((a, b) => a + b, 0) * PPN_RATE);
  const exact = list.map(v => v * PPN_RATE);
  const shares = exact.map(v => Math.floor(v));
  let rest = groupPpn - shares.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => (b.frac - a.frac) || (a.i - b.i));
  for (let k = 0; rest > 0 && order.length; k = (k + 1) % order.length, rest--) shares[order[k].i] += 1;
  for (let k = order.length - 1; rest < 0 && order.length; k = (k - 1 + order.length) % order.length, rest++) shares[order[k].i] -= 1;
  return shares;
};
