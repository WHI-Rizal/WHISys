// =====================================================================
// Pembatalan 1 peserta grup dengan opsi "Alihkan ke peserta lain di grup"
// + Cancellation Fee (9 Des 2026, masukan Finance). Murni (tanpa Firebase)
// biar gampang dites; dipakai BookingsModule.jsx (simpan & pratinjau form).
//
// Aturan:
//  - Cancellation Fee dibagi rata ke peserta AKTIF yang tersisa (sisa
//    pembulatan ke peserta pertama), masuk sebagai Biaya Tambahan → ikut
//    jadi DPP, PPN dihitung dari total tagihan (bukan PPN terpisah).
//  - Setoran peserta yang batal dibagi rata ke peserta tersisa, TAPI nggak
//    boleh melebihi sisa tagihan masing-masing; kelebihannya dilempar ke
//    peserta lain yang masih punya sisa tagihan. Kalau semua udah lunas,
//    sisanya tertahan di Saldo Deposit pemesan.
// =====================================================================

export const TRANSFER_TO_GROUP_METHOD = 'Alihkan ke Peserta Grup';

const PPN_RATE = 0.011; // = src/lib/ppn.js
const addPPNTotal = (dpp) => { const b = Number(dpp) || 0; return b + Math.round(b * PPN_RATE); };

export const splitEven = (amount, count) => {
  const amt = Math.round(Number(amount) || 0);
  if (!count || count <= 0) return [];
  const base = Math.floor(amt / count);
  const rem = amt - base * count;
  return Array.from({ length: count }, (_, i) => base + (i === 0 ? rem : 0));
};

// DPP (sebelum PPN) dari totalAmount yang dibentuk addPPN(). null kalau
// total-nya bukan hasil addPPN (booking lama skema PPN lain).
export const dppFromTotal = (total) => {
  const t = Math.round(Number(total) || 0);
  const d0 = Math.round(t / (1 + PPN_RATE));
  for (const d of [d0, d0 - 1, d0 + 1, d0 - 2, d0 + 2]) {
    if (addPPNTotal(d) === t) return d;
  }
  return null;
};

// Total baru setelah ditambah biaya (masuk DPP, PPN dihitung ulang dari total).
// exempt = booking Umroh Reguler / Haji (tanpa PPN): biaya langsung ditambahkan.
export const totalWithExtraCharge = (oldTotal, charge, exempt = false) => {
  const c = Math.round(Number(charge) || 0);
  if (c === 0) return Math.round(Number(oldTotal) || 0);
  if (exempt) return Math.round(Number(oldTotal) || 0) + c;
  const dpp = dppFromTotal(oldTotal);
  return dpp != null ? addPPNTotal(dpp + c) : Math.round(Number(oldTotal) || 0) + addPPNTotal(c);
};

// Bagi rata `amount` ke beberapa penerima dengan batas `caps[i]`.
export const allocateEvenlyWithCap = (amount, caps) => {
  const alloc = caps.map(() => 0);
  let left = Math.round(Number(amount) || 0);
  let guard = 0;
  while (left > 0 && guard++ < 50) {
    const open = caps.map((c, i) => i).filter(i => caps[i] - alloc[i] > 0);
    if (open.length === 0) break;
    const shares = splitEven(left, open.length);
    let given = 0;
    open.forEach((i, k) => {
      const g = Math.min(shares[k], caps[i] - alloc[i]);
      alloc[i] += g;
      given += g;
    });
    left -= given;
    if (given === 0) break;
  }
  return { alloc, leftover: left };
};

// Biaya Tambahan "Cancellation Fee" dari pembatalan SEBELUMNYA yang nempel di
// peserta yang sekarang ikut batal (id diawali `cxl_`). Supaya nilai fee di
// invoice nggak "bergeser"/hilang, porsi ini dipindah ke peserta tersisa
// (id yang sama -> di invoice tetap 1 baris dengan nominal utuh).
export const carriedFeeEntries = (cancelledList) => {
  const map = new Map();
  (cancelledList || []).forEach(b => (b?.extraCharges || []).forEach(c => {
    if (!String(c?.id || '').startsWith('cxl_')) return;
    const amt = Math.round(Number(c.amount) || 0);
    if (amt <= 0) return;
    const prev = map.get(c.id) || { id: c.id, name: c.name, notes: c.notes || '', amount: 0 };
    prev.amount += amt;
    map.set(c.id, prev);
  }));
  return Array.from(map.values());
};

// Rencana lengkap (dipakai buat pratinjau di form & proses simpan).
// cancelledList: peserta yang dibatalkan (1 atau lebih) — boleh juga lewat
// `cancelled` (1 booking) biar kompatibel dengan pemanggil lama.
// mates: booking aktif lain di grup yang TIDAK ikut batal (urut groupPaxIndex).
export const planGroupCancelTransfer = ({ cancelled, cancelledList, mates, cancellationFee = 0 }) => {
  const list = cancelledList && cancelledList.length ? cancelledList : (cancelled ? [cancelled] : []);
  const paidPer = list.map(b => Math.max(0, Math.round(Number(b?.totalPaid) || 0)));
  const paid = paidPer.reduce((a, v) => a + v, 0);
  const fee = Math.max(0, Math.round(Number(cancellationFee) || 0));
  const feeShares = splitEven(fee, mates.length);
  // Fee lama yang kebawa peserta batal -> dibagi rata lagi ke peserta tersisa.
  const carried = carriedFeeEntries(list).map(c => ({ ...c, shares: splitEven(c.amount, mates.length) }));
  const rows = mates.map((m, i) => {
    const oldTotal = Math.round(Number(m.totalAmount) || 0);
    const carriedShare = carried.reduce((a, c) => a + (c.shares[i] || 0), 0);
    const newTotal = totalWithExtraCharge(oldTotal, (feeShares[i] || 0) + carriedShare, m.ppnExempt === true);
    return {
      booking: m, feeShare: feeShares[i] || 0, carriedShare,
      carriedEntries: carried.map(c => ({ id: c.id, name: c.name, notes: c.notes, amount: c.shares[i] || 0 })).filter(c => c.amount > 0),
      oldTotal, newTotal, paidBefore: Math.round(Number(m.totalPaid) || 0),
    };
  });
  const caps = rows.map(r => Math.max(0, r.newTotal - r.paidBefore));
  const { alloc, leftover } = allocateEvenlyWithCap(paid, caps);
  rows.forEach((r, i) => { r.transfer = alloc[i]; r.remainingAfter = r.newTotal - r.paidBefore - alloc[i]; });
  return {
    paid, fee, rows, leftover, cancelled: list, paidPer,
    carriedFee: carried.reduce((a, c) => a + c.amount, 0),
    totalIncrease: rows.reduce((a, r) => a + (r.newTotal - r.oldTotal), 0),
  };
};

// Refund total untuk beberapa peserta batal (metode Transfer/Cash/Deposit):
// dibagi PROPORSIONAL terhadap setoran masing-masing (nggak ada yang melebihi
// setorannya sendiri), sisa pembulatan ke peserta dengan setoran terbesar.
export const splitRefundByPaid = (totalRefund, paidList) => {
  const paid = paidList.map(v => Math.max(0, Math.round(Number(v) || 0)));
  const sum = paid.reduce((a, v) => a + v, 0);
  const refund = Math.min(Math.max(0, Math.round(Number(totalRefund) || 0)), sum);
  if (sum === 0 || refund === 0) return paid.map(() => 0);
  const raw = paid.map(p => (p * refund) / sum);
  const out = raw.map(Math.floor);
  let rest = refund - out.reduce((a, v) => a + v, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0] || paid[b[1]] - paid[a[1]]);
  for (let k = 0; rest > 0 && k < order.length; k++) {
    const i = order[k][1];
    if (out[i] < paid[i]) { out[i] += 1; rest -= 1; }
  }
  return out;
};
