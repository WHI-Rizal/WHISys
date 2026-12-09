'use client';

// Tab "Neraca Saldo" (trial balance) di Laporan Keuangan (9 Des 2026).
// Per akun: saldo awal (sebelum "Dari Tanggal"), mutasi debit/kredit dalam
// periode, dan saldo akhir di kolom Debit/Kredit. Total kolom saldo akhir
// harus sama — kalau beda, ada jurnal yang nggak balance (dicantumkan di bawah).
// Logika: buildTrialBalance di src/lib/ppnLedger.js.

import React, { useMemo, useState } from 'react';
import { Scale, CheckCircle2, AlertTriangle, Download } from 'lucide-react';
import DateFieldID from '@/components/DateFieldID';
import { buildTrialBalance } from '../../lib/ppnLedger';

const fmt = (n) => (Math.abs(Math.round(Number(n) || 0)) < 1 ? '-' : Math.round(Number(n)).toLocaleString('id-ID'));
const todayISO = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

export default function TrialBalanceTab({ styles, isDark, journalEntries = [], chartOfAccounts = [] }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(todayISO());
  const [hideZero, setHideZero] = useState(true);
  const tb = useMemo(() => buildTrialBalance(journalEntries, chartOfAccounts, { from, to }), [journalEntries, chartOfAccounts, from, to]);
  const rows = tb.rows.filter(r => !hideZero || r.unknown || Math.abs(r.opening) >= 1 || Math.abs(r.debit) >= 1 || Math.abs(r.credit) >= 1 || Math.abs(r.closing) >= 1);

  const exportCsv = () => {
    const head = ['Kode', 'Nama Akun', 'Tipe', 'Saldo Awal', 'Mutasi Debit', 'Mutasi Kredit', 'Saldo Akhir Debit', 'Saldo Akhir Kredit'];
    const lines = [head, ...rows.map(r => [r.code, r.name, r.type, Math.round(r.opening), Math.round(r.debit), Math.round(r.credit), Math.round(r.closingDebit), Math.round(r.closingCredit)]),
      ['', 'TOTAL', '', '', Math.round(tb.totals.debit), Math.round(tb.totals.credit), Math.round(tb.totals.closingDebit), Math.round(tb.totals.closingCredit)]];
    const csv = lines.map(l => l.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Neraca_Saldo_${from || 'awal'}_sd_${to || 'sekarang'}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} border rounded-xl p-5 flex flex-col lg:flex-row lg:items-end justify-between gap-3`}>
        <div>
          <h3 className={`text-lg font-bold ${styles.textTitle} flex items-center gap-2`}><Scale className="w-5 h-5 text-emerald-500" /> Neraca Saldo</h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>Saldo semua akun dari Jurnal Umum. Total saldo Debit dan Kredit harus sama sebelum Neraca & Laba Rugi dipakai.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Dari Tanggal (opsional)</label>
            <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[120px]`} value={from} onChange={setFrom} />
          </div>
          <div>
            <label className={`block mb-1 text-[0.6562rem] font-medium ${styles.textSub}`}>Sampai Tanggal</label>
            <DateFieldID className={`${styles.inputBg} rounded-lg p-2 text-xs border w-[120px]`} value={to} onChange={setTo} />
          </div>
          <label className={`flex items-center gap-1.5 pb-2 ${styles.textSub}`}>
            <input type="checkbox" checked={hideZero} onChange={e => setHideZero(e.target.checked)} /> Sembunyikan akun kosong
          </label>
          <button onClick={exportCsv} className={`flex items-center gap-1.5 px-3 py-2 rounded-lg border ${isDark ? 'border-slate-700 text-slate-300 hover:bg-slate-800' : 'border-slate-200 text-slate-600 hover:bg-slate-100'}`}>
            <Download className="w-3.5 h-3.5" /> Excel (CSV)
          </button>
        </div>
      </div>

      <div className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${tb.isBalanced ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500' : 'bg-rose-500/10 border-rose-500/30 text-rose-500'}`}>
        {tb.isBalanced ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
        {tb.isBalanced
          ? 'Seimbang — total saldo Debit sama dengan total saldo Kredit.'
          : `TIDAK seimbang — selisih Rp ${Math.round(tb.totals.closingDebit - tb.totals.closingCredit).toLocaleString('id-ID')}${tb.unbalanced.length ? `, ada ${tb.unbalanced.length} jurnal yang debit/kreditnya beda (lihat daftar di bawah)` : ''}.`}
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
        <table className="w-full text-left text-xs">
          <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <tr>
              <th className="p-3">Kode</th>
              <th className="p-3">Nama Akun</th>
              <th className="p-3">Tipe</th>
              {from && <th className="p-3 text-right">Saldo Awal</th>}
              <th className="p-3 text-right">Mutasi Debit</th>
              <th className="p-3 text-right">Mutasi Kredit</th>
              <th className="p-3 text-right">Saldo Akhir Debit</th>
              <th className="p-3 text-right">Saldo Akhir Kredit</th>
            </tr>
          </thead>
          <tbody className={`divide-y ${styles.tableRowBorder}`}>
            {rows.map(r => (
              <tr key={r.code} className={r.unknown ? 'bg-rose-500/5' : (isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50')}>
                <td className="p-3 font-mono">{r.code}</td>
                <td className={`p-3 font-medium ${r.unknown ? 'text-rose-500' : styles.textTitle}`}>{r.name}</td>
                <td className={`p-3 ${styles.textSub}`}>{r.type}</td>
                {from && <td className="p-3 text-right">{fmt(r.opening)}</td>}
                <td className="p-3 text-right">{fmt(r.debit)}</td>
                <td className="p-3 text-right">{fmt(r.credit)}</td>
                <td className={`p-3 text-right font-semibold ${r.normalBalance === 'credit' && r.closingDebit >= 1 ? 'text-amber-500' : ''}`}>{fmt(r.closingDebit)}</td>
                <td className={`p-3 text-right font-semibold ${r.normalBalance === 'debit' && r.closingCredit >= 1 ? 'text-amber-500' : ''}`}>{fmt(r.closingCredit)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className={`font-bold border-t ${isDark ? 'border-slate-700' : 'border-slate-300'}`}>
            <tr>
              <td className="p-3" colSpan={from ? 4 : 3}>TOTAL</td>
              <td className="p-3 text-right">{fmt(tb.totals.debit)}</td>
              <td className="p-3 text-right">{fmt(tb.totals.credit)}</td>
              <td className="p-3 text-right">{fmt(tb.totals.closingDebit)}</td>
              <td className="p-3 text-right">{fmt(tb.totals.closingCredit)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className={`text-[0.6875rem] ${styles.textSub}`}>Angka kuning = saldo di sisi yang tidak lazim untuk akun itu (mis. Kas bersaldo kredit / minus) — biasanya tanda ada transaksi yang terlewat atau salah akun.</p>

      {tb.unbalanced.length > 0 && (
        <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
          <div className="p-3 text-xs font-bold text-rose-500">Jurnal yang tidak balance</div>
          <table className="w-full text-left text-xs">
            <thead className={styles.tableHeaderBg}><tr><th className="p-2">Tanggal</th><th className="p-2">Keterangan</th><th className="p-2 text-right">Debit</th><th className="p-2 text-right">Kredit</th></tr></thead>
            <tbody className={`divide-y ${styles.tableRowBorder}`}>
              {tb.unbalanced.map(u => (
                <tr key={u.id}><td className="p-2">{u.date}</td><td className="p-2">{u.description}</td><td className="p-2 text-right">{fmt(u.debit)}</td><td className="p-2 text-right">{fmt(u.credit)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
