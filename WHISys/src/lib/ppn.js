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

// ---------------------------------------------------------------------------
// PAKET BEBAS PPN (28 Des 2026, keputusan WHI): Umroh Reguler & Haji tidak
// dikenai PPN — tagihan = harga paket (DPP = total, PPN = 0). Umroh Plus
// (ada tour tambahan) TETAP kena PPN 1,1% seperti paket wisata.
// Semua fungsi di bawah menerima argumen `exempt` (default false). Penentu
// exempt untuk sebuah booking: isBookingPpnExempt(booking, paket).
// ---------------------------------------------------------------------------
export const PPN_EXEMPT_TYPES = ['Umroh Regular', 'Haji Khusus / Furoda'];
export const isPpnExemptType = (typeOrPkg) => {
  const t = typeof typeOrPkg === 'string' ? typeOrPkg : typeOrPkg?.type;
  return PPN_EXEMPT_TYPES.includes(String(t || '').trim());
};
// Booking menyimpan flag `ppnExempt` saat dibuat/dihitung ulang. Booking lama
// (tanpa flag) mengikuti jenis paketnya.
export const isBookingPpnExempt = (booking, pkg) => {
  if (booking && typeof booking.ppnExempt === 'boolean') return booking.ppnExempt;
  return isPpnExemptType(pkg);
};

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
export const addPPN = (dpp, exempt = false) => {
  const base = Number(dpp) || 0;
  const ppn = exempt ? 0 : Math.round(base * PPN_RATE);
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
export const calculatePPN = (total, exempt = false) => {
  const finalTotal = Number(total) || 0;
  const dpp = exempt ? finalTotal : Math.round(finalTotal / (1 + PPN_RATE));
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
export const splitGroupPPN = (dppList, exempt = false) => {
  const list = (dppList || []).map(v => Number(v) || 0);
  if (list.length === 0) return [];
  if (exempt) return list.map(() => 0);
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

/**
 * Kebalikan dari splitGroupPPN — dipakai INVOICE GRUP untuk menguraikan
 * total tagihan tiap pax (yang tersimpan sudah + PPN) kembali menjadi DPP
 * dan PPN per pax, TANPA selisih Rp1.
 *
 * Kenapa perlu: dokumen booking cuma menyimpan totalAmount. Kalau DPP tiap
 * pax dihitung mundur sendiri-sendiri (total / 1,011), hasilnya bisa meleset
 * Rp1 karena porsi PPN tiap pax dibulatkan berbeda (lihat splitGroupPPN),
 * sehingga "Harga Paket per pax" di invoice tampil 23.899.999 padahal
 * harganya 23.900.000.
 *
 * Booking lama (dibuat sebelum 16 Des 2026) PPN-nya dibulatkan per pax
 * (addPPN per pax), booking baru pakai splitGroupPPN. Dua cara penguraian
 * dicoba; yang dipakai adalah yang TEPAT menghasilkan kembali semua total
 * per pax, dan kalau dua-duanya cocok dipilih yang harga paket per pax-nya
 * paling seragam (adjList = biaya tambahan - potongan per pax).
 *
 * @param {number[]} totals  - totalAmount tiap pax (sudah + PPN)
 * @param {number[]} adjList - (biaya tambahan - potongan) tiap pax
 * @returns {{ dppList: number[], ppnList: number[] }}
 */
export const deriveGroupDppList = (totals, adjList = [], exempt = false) => {
  const T = (totals || []).map(v => Math.round(Number(v) || 0));
  const n = T.length;
  if (n === 0) return { dppList: [], ppnList: [] };
  if (exempt) return { dppList: [...T], ppnList: T.map(() => 0) };
  const adj = T.map((_, i) => Number(adjList[i]) || 0);
  // A: cara lama — DPP per pax dihitung mundur sendiri-sendiri
  const dppA = T.map(t => calculatePPN(t).dpp);
  const okA = dppA.every((d, i) => d + Math.round(d * PPN_RATE) === T[i]);
  // B: cara baru — DPP grup dihitung mundur dari total grup, dibagi ke pax
  // (pecahan terbesar dapat sisa rupiahnya), lalu dicek dengan splitGroupPPN
  const groupDpp = calculatePPN(T.reduce((a, b) => a + b, 0)).dpp;
  const exact = T.map(t => t / (1 + PPN_RATE));
  const dppB = exact.map(v => Math.floor(v));
  let rest = groupDpp - dppB.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, f: v - Math.floor(v) })).sort((a, b) => (b.f - a.f) || (a.i - b.i));
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) dppB[order[k].i] += 1;
  for (let k = order.length - 1; rest < 0 && k >= 0; k--, rest++) dppB[order[k].i] -= 1;
  const shareB = splitGroupPPN(dppB);
  const okB = rest === 0 && dppB.every((d, i) => d + shareB[i] === T[i]);
  const distinct = (dpp) => new Set(dpp.map((d, i) => d - adj[i])).size;
  let dppList;
  if (okA && okB) dppList = distinct(dppB) <= distinct(dppA) ? dppB : dppA;
  else if (okB) dppList = dppB;
  else dppList = dppA; // fallback: perilaku lama
  return { dppList, ppnList: dppList.map((d, i) => T[i] - d) };
};
