'use client';

// Tab "Sales Report" di Laporan Keuangan (23 Des 2026) — laporan penjualan
// per jamaah untuk pelaporan PPN (permintaan konsultan pajak, persiapan PKP).
// Template: Trip | Tgl Keberangkatan | Nama | NIK | Harga Paket |
// Update 1..N (biaya tambahan opsional) | Diskon | DPP | PPN | Total Tagihan.
// Logika hitung: src/lib/salesReport.js.

import React, { useEffect, useMemo, useState } from 'react';
import { db } from '@/lib/firebase';
import { collection, getDocs, query, where, documentId } from 'firebase/firestore';
import { Download, FileSpreadsheet, AlertTriangle } from 'lucide-react';
import { buildSalesReport, buildCancelReport, buildSalesReportSheet, masaLabel, tglPendek, STAGE_LABEL } from '../../lib/salesReport';
import { logActivity } from '../../lib/activityLog';

const formatRp = (n) => Math.round(Number(n) || 0).toLocaleString('id-ID');
const thisMonth = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);

export default function SalesReportTab({ styles, isDark, bookingsList = [], packagesList = [], paymentsIncome = [], companyProfile, currentUser }) {
  const [masa, setMasa] = useState(thisMonth());
  const [basis, setBasis] = useState('departure');
  const [pkgType, setPkgType] = useState('');
  const [search, setSearch] = useState('');
  const [jamaahById, setJamaahById] = useState({});
  const [loadingNik, setLoadingNik] = useState(false);
  const [exporting, setExporting] = useState(false);

  const pkgTypes = useMemo(() => [...new Set(packagesList.map((p) => p.type).filter(Boolean))].sort(), [packagesList]);
  const pkgOk = useMemo(() => {
    if (!pkgType) return null;
    return new Set(packagesList.filter((p) => p.type === pkgType).map((p) => p.id));
  }, [pkgType, packagesList]);

  const report = useMemo(() => buildSalesReport({
    bookings: pkgOk ? bookingsList.filter((b) => pkgOk.has(b.packageId)) : bookingsList,
    packages: packagesList, jamaahById, masa, basis, payments: paymentsIncome,
  }), [bookingsList, packagesList, jamaahById, masa, basis, pkgOk, paymentsIncome]);

  // Pembatalan dengan DP hangus — selalu masuk masa saat UANG MASUK
  const cancel = useMemo(() => buildCancelReport({
    bookings: pkgOk ? bookingsList.filter((b) => pkgOk.has(b.packageId)) : bookingsList,
    packages: packagesList, jamaahById, payments: paymentsIncome, masa,
  }), [bookingsList, packagesList, jamaahById, paymentsIncome, masa, pkgOk]);

  // NIK diambil dari master jamaah — cuma jamaah yang ada di laporan ini
  // (bukan seluruh koleksi) supaya hemat kuota baca Firestore.
  const neededIds = useMemo(() => {
    const ids = new Set();
    for (const r of [...report.rows, ...cancel.rows]) {
      const b = bookingsList.find((x) => x.id === r.id);
      if (b?.jamaahId && !jamaahById[b.jamaahId]) ids.add(b.jamaahId);
    }
    return [...ids];
  }, [report.rows, cancel.rows, bookingsList, jamaahById]);

  useEffect(() => {
    if (!neededIds.length) return undefined;
    let cancelled = false;
    (async () => {
      setLoadingNik(true);
      try {
        const found = {};
        for (let i = 0; i < neededIds.length; i += 30) {
          const chunk = neededIds.slice(i, i + 30);
          const snap = await getDocs(query(collection(db, 'jamaah'), where(documentId(), 'in', chunk)));
          snap.docs.forEach((d) => { found[d.id] = d.data(); });
          chunk.forEach((id) => { if (!found[id]) found[id] = {}; });
        }
        if (!cancelled) setJamaahById((prev) => ({ ...prev, ...found }));
      } catch (err) {
        console.error('Gagal memuat NIK jamaah:', err);
      } finally {
        if (!cancelled) setLoadingNik(false);
      }
    })();
    return () => { cancelled = true; };
  }, [neededIds]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return report.rows;
    return report.rows.filter((r) => [r.trip, r.nama, r.nik, r.bookingCode].some((v) => String(v || '').toLowerCase().includes(q)));
  }, [report.rows, search]);

  const nUpd = Math.max(1, report.maxUpdates);
  const missingNik = [...report.rows, ...cancel.rows].filter((r) => !r.nik).length;
  const STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];

  const handleExport = async () => {
    if ((!report.rows.length && !cancel.rows.length) || exporting) return;
    setExporting(true);
    try {
      const XLSX = await import('xlsx');
      const ws = buildSalesReportSheet(XLSX, {
        rows: report.rows, maxUpdates: report.maxUpdates, hasKoreksi: report.hasKoreksi, cancelRows: cancel.rows, masa, basis,
        companyName: companyProfile?.name,
      });
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Laporan Penjualan');
      const label = masaLabel(masa).replace(/\s+/g, ' ');
      XLSX.writeFile(wb, `Sales Report ${label}${pkgType ? ` - ${pkgType}` : ''}.xlsx`);
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'export', module: 'Laporan Keuangan', targetLabel: `Sales Report ${label}`,
        details: `Unduh Sales Report masa ${label} (${basis === 'transaction' ? 'tgl transaksi' : 'tgl keberangkatan'}), ${report.rows.length} pax, ${cancel.rows.length} pembatalan DP hangus.`,
      });
    } catch (err) {
      alert('Gagal membuat file Excel: ' + err.message);
    } finally {
      setExporting(false);
    }
  };

  const th = `px-3 py-2 text-[11px] font-semibold uppercase tracking-wide whitespace-nowrap`;
  const td = `px-3 py-2 text-xs whitespace-nowrap`;

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} border rounded-xl p-4 space-y-3`}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h3 className={`text-base font-bold flex items-center gap-2 ${styles.textTitle}`}>
              <FileSpreadsheet className="w-4 h-4 text-emerald-500" /> Sales Report (Laporan Penjualan)
            </h3>
            <p className={`text-xs ${styles.textSub}`}>Per jamaah, untuk pelaporan PPN. Harga Paket, Update dan Diskon adalah nilai sebelum PPN.</p>
          </div>
          <button onClick={handleExport} disabled={(!report.rows.length && !cancel.rows.length) || exporting}
            className="px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1.5 disabled:opacity-40">
            <Download className="w-3.5 h-3.5" /> {exporting ? 'Membuat...' : 'Unduh Excel'}
          </button>
        </div>
        <div className="flex flex-wrap gap-2 items-end">
          <label className={`text-[11px] ${styles.textSub}`}>Masa (bulan)
            <input type="month" value={masa} onChange={(e) => setMasa(e.target.value)} className={`block mt-1 border rounded-lg px-2 py-1.5 text-xs ${styles.inputBg}`} />
          </label>
          <label className={`text-[11px] ${styles.textSub}`}>Dasar periode
            <select value={basis} onChange={(e) => setBasis(e.target.value)} className={`block mt-1 border rounded-lg px-2 py-1.5 text-xs ${styles.inputBg}`}>
              <option value="departure">Tanggal keberangkatan trip</option>
              <option value="transaction">Tanggal transaksi booking</option>
            </select>
          </label>
          <label className={`text-[11px] ${styles.textSub}`}>Jenis paket
            <select value={pkgType} onChange={(e) => setPkgType(e.target.value)} className={`block mt-1 border rounded-lg px-2 py-1.5 text-xs ${styles.inputBg}`}>
              <option value="">Semua</option>
              {pkgTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          <label className={`text-[11px] flex-1 min-w-[180px] ${styles.textSub}`}>Cari
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Trip, nama, NIK, kode booking" className={`block w-full mt-1 border rounded-lg px-2 py-1.5 text-xs ${styles.inputBg}`} />
          </label>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {[
            ['Jumlah pax', report.rows.length.toLocaleString('id-ID')],
            ['DPP', `Rp ${formatRp(report.totals.dpp)}`],
            ['PPN 1,1%', `Rp ${formatRp(report.totals.ppn)}`],
            ['Total Tagihan', `Rp ${formatRp(report.totals.total)}`],
            ['Uang Masuk', `Rp ${formatRp(report.totals.paid)}`],
            ['PPN DP Hangus', `Rp ${formatRp(cancel.totals.ppn)}`],
          ].map(([k, v]) => (
            <div key={k} className={`${styles.innerBg} border rounded-lg px-3 py-2`}>
              <p className={`text-[10px] uppercase ${styles.textSub}`}>{k}</p>
              <p className={`text-sm font-bold ${styles.textTitle}`}>{v}</p>
            </div>
          ))}
        </div>
        {(missingNik > 0 && !loadingNik) && (
          <p className="text-[11px] text-amber-500 flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" /> {missingNik} jamaah belum ada NIK di Master Jamaah.</p>
        )}
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
        <table className="w-full text-left">
          <thead className={styles.tableHeaderBg}>
            <tr>
              <th className={th}>Trip</th><th className={th}>Jenis Paket</th><th className={th}>Tanggal Keberangkatan</th><th className={th}>Nama</th><th className={th}>NIK</th>
              <th className={`${th} text-right`}>Harga Paket</th>
              {Array.from({ length: nUpd }, (_, k) => <th key={k} className={`${th} text-right`}>Update {k + 1}</th>)}
              <th className={`${th} text-right`}>Diskon</th><th className={`${th} text-right`}>DPP</th>
              <th className={`${th} text-right`}>PPN 1,1%</th><th className={`${th} text-right`}>Total Tagihan</th>
              {STAGES.map((st) => <th key={st} className={`${th} text-right`}>{STAGE_LABEL[st]}</th>)}
              <th className={`${th} text-right`}>Total Dibayar</th><th className={`${th} text-right`}>PPN Uang Masuk</th><th className={`${th} text-right`}>Sisa Tagihan</th>
            </tr>
          </thead>
          <tbody className={`divide-y ${styles.tableRowBorder}`}>
            {shown.length === 0 && (
              <tr><td colSpan={16 + nUpd} className={`px-3 py-8 text-center text-xs ${styles.textSub}`}>Tidak ada penjualan di masa {masaLabel(masa)}.</td></tr>
            )}
            {shown.map((r) => (
              <tr key={r.id} className={styles.textTitle}>
                <td className={td}>{r.trip}<span className={`block text-[10px] ${styles.textSub}`}>{r.bookingCode}</span></td>
                <td className={td}>{r.jenis}</td>
                <td className={td}>{r.tanggalTrip}</td>
                <td className={td}>{r.nama}</td>
                <td className={td}>{r.nik || (loadingNik ? '…' : <span className="text-amber-500">-</span>)}</td>
                <td className={`${td} text-right`}>{formatRp(r.hargaPaket)}</td>
                {Array.from({ length: nUpd }, (_, k) => (
                  <td key={k} className={`${td} text-right align-top`}>
                    {r.updates[k] != null && (
                      <>
                        {formatRp(r.updates[k])}
                        <span className={`block text-[10px] leading-tight max-w-[140px] ml-auto whitespace-normal ${styles.textSub}`}>{r.updateNames[k]}</span>
                      </>
                    )}
                  </td>
                ))}
                <td className={`${td} text-right`}>{r.diskon ? formatRp(r.diskon) : ''}</td>
                <td className={`${td} text-right`}>{formatRp(r.dpp)}</td>
                <td className={`${td} text-right`}>{formatRp(r.ppn)}</td>
                <td className={`${td} text-right font-semibold`}>{formatRp(r.total)}</td>
                {STAGES.map((st) => (
                  <td key={st} className={`${td} text-right align-top`}>
                    {r.pay.stages[st].amount ? (
                      <>
                        {formatRp(r.pay.stages[st].amount)}
                        <span className={`block text-[10px] ${styles.textSub}`}>{r.pay.stages[st].dates.map(tglPendek).join(', ')}</span>
                      </>
                    ) : ''}
                  </td>
                ))}
                <td className={`${td} text-right font-semibold`}>{formatRp(r.pay.totalPaid)}{r.pay.koreksi ? <span className={`block text-[10px] ${styles.textSub}`}>koreksi {formatRp(r.pay.koreksi)}</span> : null}</td>
                <td className={`${td} text-right`}>{formatRp(r.pay.ppnPaid)}</td>
                <td className={`${td} text-right ${r.total - r.pay.totalPaid > 0 ? 'text-amber-500' : ''}`}>{formatRp(r.total - r.pay.totalPaid)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
        <div className="px-4 pt-3 pb-2">
          <p className={`text-sm font-bold ${styles.textTitle}`}>Pembatalan — DP Hangus ({cancel.rows.length})</p>
          <p className={`text-[11px] ${styles.textSub}`}>Uang jamaah batal yang tidak direfund diakui sebagai penjualan, kena PPN 1,1%, dan masuk masa saat uang diterima ({masaLabel(masa)}). Bagian hangus diambil dari setoran paling awal.</p>
        </div>
        <table className="w-full text-left">
          <thead className={styles.tableHeaderBg}>
            <tr>
              <th className={th}>Trip</th><th className={th}>Jenis Paket</th><th className={th}>Nama</th><th className={th}>NIK</th><th className={th}>Tgl Uang Masuk</th>
              <th className={`${th} text-right`}>Uang Masuk</th><th className={`${th} text-right`}>Refund</th><th className={th}>Tgl Batal</th>
              <th className={`${th} text-right`}>DP Hangus</th><th className={`${th} text-right`}>DPP</th><th className={`${th} text-right`}>PPN 1,1%</th>
            </tr>
          </thead>
          <tbody className={`divide-y ${styles.tableRowBorder}`}>
            {cancel.rows.length === 0 && (
              <tr><td colSpan={11} className={`px-3 py-6 text-center text-xs ${styles.textSub}`}>Tidak ada pembatalan dengan DP hangus yang uangnya masuk di {masaLabel(masa)}.</td></tr>
            )}
            {cancel.rows.map((r) => (
              <tr key={r.id} className={styles.textTitle}>
                <td className={td}>{r.trip}<span className={`block text-[10px] ${styles.textSub}`}>{r.bookingCode}</span></td>
                <td className={td}>{r.jenis}</td>
                <td className={td}>{r.nama}</td>
                <td className={td}>{r.nik || (loadingNik ? '…' : <span className="text-amber-500">-</span>)}</td>
                <td className={td}>{r.tglMasuk.map(tglPendek).join(', ')}</td>
                <td className={`${td} text-right`}>{formatRp(r.uangMasuk)}</td>
                <td className={`${td} text-right`}>{r.refund ? formatRp(r.refund) : ''}</td>
                <td className={td}>{tglPendek(r.tglBatal)}</td>
                <td className={`${td} text-right font-semibold`}>{formatRp(r.hangus)}</td>
                <td className={`${td} text-right`}>{formatRp(r.dpp)}</td>
                <td className={`${td} text-right`}>{formatRp(r.ppn)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className={`text-[11px] ${styles.textSub}`}>
        Booking reschedule (lama), batal yang setorannya dialihkan ke peserta grup, dan Tour Leader tidak dimasukkan; batal dengan DP hangus ada di tabel Pembatalan. Nama biaya tambahan tampil di bawah nominal tiap Update; di Excel tiap Update punya kolom Keterangan dan Nominal.
      </p>
    </div>
  );
}
