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
export const totalWithExtraCharge = (oldTotal, charge) => {
  const c = Math.round(Number(charge) || 0);
  if (c === 0) return Math.round(Number(oldTotal) || 0);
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

// Rencana lengkap (dipakai buat pratinjau di form & proses simpan).
// mates: booking aktif lain di grup (urut groupPaxIndex).
export const planGroupCancelTransfer = ({ cancelled, mates, cancellationFee = 0 }) => {
  const paid = Math.max(0, Math.round(Number(cancelled?.totalPaid) || 0));
  const fee = Math.max(0, Math.round(Number(cancellationFee) || 0));
  const feeShares = splitEven(fee, mates.length);
  const rows = mates.map((m, i) => {
    const oldTotal = Math.round(Number(m.totalAmount) || 0);
    const newTotal = totalWithExtraCharge(oldTotal, feeShares[i] || 0);
    return { booking: m, feeShare: feeShares[i] || 0, oldTotal, newTotal, paidBefore: Math.round(Number(m.totalPaid) || 0) };
  });
  const caps = rows.map(r => Math.max(0, r.newTotal - r.paidBefore));
  const { alloc, leftover } = allocateEvenlyWithCap(paid, caps);
  rows.forEach((r, i) => { r.transfer = alloc[i]; r.remainingAfter = r.newTotal - r.paidBefore - alloc[i]; });
  return {
    paid, fee, rows, leftover,
    totalIncrease: rows.reduce((a, r) => a + (r.newTotal - r.oldTotal), 0),
  };
};
