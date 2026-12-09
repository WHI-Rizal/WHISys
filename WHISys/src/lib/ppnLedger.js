// =====================================================================
// Rekap PPN Keluaran per Masa Pajak (9 Des 2026) — dipakai tab "Pajak (PPN)"
// di Laporan Keuangan. Murni (tanpa Firebase) biar gampang dites.
//
// Sumber: jurnal akun 2401 PPN Keluaran.
//  - PPN terutang  = kredit 2401 dikurangi debit 2401 dari jurnal SELAIN
//    setoran PPN (Akui Pendapatan & pembaliknya). Masa = bulan TANGGAL jurnal.
//  - PPN disetor   = debit 2401 dari jurnal setoran (source 'ppn_payment').
//    Masa-nya diambil dari sourceDocId `ppn_<YYYY-MM>_<timestamp>` (masa
//    yang DIBAYAR, bukan bulan tanggal setornya — setoran Masa November
//    biasanya dibayar di bulan Desember).
// =====================================================================

export const PPN_ACCOUNT_CODE = '2401';
export const PPN_PAYMENT_SOURCE = 'ppn_payment';

export const masaOfPayment = (entry) => {
  const m = String(entry?.sourceDocId || '').match(/^ppn_(\d{4}-\d{2})_/);
  return m ? m[1] : String(entry?.date || '').slice(0, 7);
};

export const buildPpnRecap = (journalEntries) => {
  const byMasa = new Map();
  const row = (masa) => {
    if (!byMasa.has(masa)) byMasa.set(masa, { masa, terutang: 0, disetor: 0, payments: [] });
    return byMasa.get(masa);
  };
  (journalEntries || []).forEach(e => {
    const lines = (e?.lines || []).filter(l => l.accountCode === PPN_ACCOUNT_CODE);
    if (lines.length === 0) return;
    const debit = lines.reduce((a, l) => a + (Number(l.debit) || 0), 0);
    const credit = lines.reduce((a, l) => a + (Number(l.credit) || 0), 0);
    if (e.source === PPN_PAYMENT_SOURCE) {
      const r = row(masaOfPayment(e));
      r.disetor += debit - credit;
      r.payments.push(e);
    } else {
      const masa = String(e.date || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(masa)) return;
      row(masa).terutang += credit - debit;
    }
  });
  const rows = Array.from(byMasa.values())
    .map(r => ({ ...r, sisa: r.terutang - r.disetor }))
    .sort((a, b) => b.masa.localeCompare(a.masa));
  const total = rows.reduce((a, r) => ({
    terutang: a.terutang + r.terutang, disetor: a.disetor + r.disetor, sisa: a.sisa + r.sisa,
  }), { terutang: 0, disetor: 0, sisa: 0 });
  return { rows, total };
};

// Neraca Saldo (trial balance) per akun s/d tanggal `to`, dengan mutasi
// periode [from, to] (from boleh kosong = dari awal).
export const buildTrialBalance = (journalEntries, chartOfAccounts, { from = '', to = '' } = {}) => {
  const coaByCode = new Map((chartOfAccounts || []).map(a => [a.code, a]));
  const acc = new Map();
  const get = (code) => {
    if (!acc.has(code)) {
      const c = coaByCode.get(code);
      acc.set(code, {
        code, name: c?.name || `(akun tidak dikenal ${code})`, type: c?.type || '-',
        normalBalance: c?.normalBalance || 'debit', unknown: !c,
        openDebit: 0, openCredit: 0, debit: 0, credit: 0,
      });
    }
    return acc.get(code);
  };
  (chartOfAccounts || []).forEach(c => get(c.code));
  const unbalanced = [];
  (journalEntries || []).forEach(e => {
    const day = String(e?.date || '').slice(0, 10);
    if (to && day > to) return;
    const before = !!from && day < from;
    let d = 0; let c = 0;
    (e.lines || []).forEach(l => {
      const a = get(l.accountCode);
      const ld = Number(l.debit) || 0; const lc = Number(l.credit) || 0;
      d += ld; c += lc;
      if (before) { a.openDebit += ld; a.openCredit += lc; } else { a.debit += ld; a.credit += lc; }
    });
    if (Math.abs(d - c) > 1) unbalanced.push({ id: e.id, date: day, description: e.description, debit: d, credit: c });
  });
  const rows = Array.from(acc.values()).map(a => {
    const opening = a.normalBalance === 'debit' ? a.openDebit - a.openCredit : a.openCredit - a.openDebit;
    const net = (a.openDebit + a.debit) - (a.openCredit + a.credit); // + = saldo debit
    return {
      ...a,
      opening,
      closing: a.normalBalance === 'debit' ? net : -net,
      closingDebit: net > 0 ? net : 0,
      closingCredit: net < 0 ? -net : 0,
    };
  }).sort((x, y) => x.code.localeCompare(y.code));
  const totals = rows.reduce((t, r) => ({
    debit: t.debit + r.debit, credit: t.credit + r.credit,
    closingDebit: t.closingDebit + r.closingDebit, closingCredit: t.closingCredit + r.closingCredit,
  }), { debit: 0, credit: 0, closingDebit: 0, closingCredit: 0 });
  return { rows, totals, unbalanced, isBalanced: Math.abs(totals.closingDebit - totals.closingCredit) <= 1 && unbalanced.length === 0 };
};
