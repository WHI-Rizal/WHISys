'use client';

// Tab "Pajak (PPN)" di Laporan Keuangan (9 Des 2026).
// - Rekap PPN Keluaran per Masa Pajak dari jurnal akun 2401.
// - Catat Setor PPN: Debit 2401 PPN Keluaran, Kredit 1101 Kas & Bank
//   (rekening yang dipilih) + kurangi saldo rekening & catat Riwayat Mutasi.
// - Hapus setoran (koreksi salah input): semua di atas dibalik.
// Logika rekap: src/lib/ppnLedger.js.

import React, { useMemo, useState } from 'react';
import { db } from '@/lib/firebase';
import { collection, doc, getDocs, query, where, writeBatch, increment } from 'firebase/firestore';
import { Receipt, Plus, Trash2, X, AlertTriangle } from 'lucide-react';
import DateFieldID from '@/components/DateFieldID';
import { postJournalEntry, ACC, deleteJournalEntryById } from '../../lib/journal';
import { buildPpnRecap, PPN_ACCOUNT_CODE, PPN_PAYMENT_SOURCE, masaOfPayment } from '../../lib/ppnLedger';
import { logActivity } from '../../lib/activityLog';

const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const masaLabel = (m) => { const [y, mm] = String(m || '').split('-'); return y && mm ? `${BULAN[Number(mm) - 1]} ${y}` : (m || '-'); };
const formatRp = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;
const fmtDate = (v) => { const s = String(v || '').slice(0, 10); const [y, m, d] = s.split('-'); return y && m && d ? `${d}/${m}/${y}` : '-'; };
const todayISO = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
const prevMonth = () => { const d = new Date(Date.now() + 7 * 3600 * 1000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };

export default function TaxPpnTab({ styles, isDark, currentUser, journalEntries = [], financialAccounts = [], onRefresh }) {
  const roleLower = (currentUser?.role || '').toLowerCase();
  const canManage = roleLower.includes('super') || roleLower === 'finance';
  const { rows, total } = useMemo(() => buildPpnRecap(journalEntries), [journalEntries]);

  const emptyForm = { masa: prevMonth(), date: todayISO(), amount: '', accountId: '', ntpn: '', notes: '' };
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);

  const openForm = (masa) => {
    const r = rows.find(x => x.masa === masa);
    setForm({ ...emptyForm, masa: masa || emptyForm.masa, amount: r && r.sisa > 0 ? String(Math.round(r.sisa)) : '' });
    setShowForm(true);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!canManage || saving) return;
    const amt = Math.round(Number(form.amount) || 0);
    const acc = financialAccounts.find(a => a.id === form.accountId);
    if (!/^\d{4}-\d{2}$/.test(form.masa)) { alert('Pilih Masa Pajak.'); return; }
    if (amt <= 0) { alert('Isi nominal setoran yang valid.'); return; }
    if (!acc) { alert('Pilih rekening Kas/Bank sumber pembayaran.'); return; }
    if (!form.ntpn.trim() && !confirm('NTPN (Nomor Transaksi Penerimaan Negara) belum diisi. NTPN dipakai sebagai bukti setor saat lapor SPT. Tetap simpan tanpa NTPN?')) return;
    setSaving(true);
    try {
      const id = `ppn_${form.masa}_${Date.now()}`;
      const createdAt = new Date(`${form.date || todayISO()}T12:00:00+07:00`).toISOString();
      const desc = `Setor PPN Masa ${masaLabel(form.masa)}${form.ntpn.trim() ? ` - NTPN ${form.ntpn.trim()}` : ''}`;
      const batch = writeBatch(db);
      batch.update(doc(db, 'financial_accounts', acc.id), { balance: increment(-amt) });
      batch.set(doc(collection(db, 'account_mutations')), {
        accountId: acc.id, accountName: acc.name, type: 'out', amount: amt,
        description: desc, reference: form.ntpn.trim() || `PPN ${form.masa}`,
        source: PPN_PAYMENT_SOURCE, sourceDocId: id, createdAt,
      });
      await batch.commit();
      try {
        await postJournalEntry({
          date: createdAt, description: desc + (form.notes.trim() ? ` (${form.notes.trim()})` : ''),
          source: PPN_PAYMENT_SOURCE, sourceDocId: id, reference: form.ntpn.trim(),
          lines: [
            { accountCode: PPN_ACCOUNT_CODE, accountName: 'PPN Keluaran', debit: amt, credit: 0 },
            { accountCode: ACC.KAS_BANK, accountName: 'Kas & Bank', debit: 0, credit: amt, accountId: acc.id, financialAccountName: acc.name },
          ],
          createdByUid: currentUser?.uid, createdByName: currentUser?.fullName || currentUser?.email,
        });
      } catch (jErr) {
        console.error('Gagal posting jurnal setor PPN:', jErr);
        alert(`Setoran tersimpan & saldo rekening sudah berkurang, TAPI jurnalnya GAGAL diposting (${jErr.message}). Hapus setoran ini lalu catat ulang, atau lapor ke tim IT.`);
      }
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'create', module: 'Pajak', targetLabel: `PPN ${masaLabel(form.masa)}`,
        details: `Mencatat setoran PPN Masa ${masaLabel(form.masa)} ${formatRp(amt)} dari ${acc.name}${form.ntpn.trim() ? `, NTPN ${form.ntpn.trim()}` : ''}`,
      });
      setShowForm(false);
      setForm(emptyForm);
      onRefresh && onRefresh();
    } catch (err) {
      alert('Gagal menyimpan setoran PPN: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (entry) => {
    if (!canManage) return;
    const amt = (entry.lines || []).filter(l => l.accountCode === PPN_ACCOUNT_CODE).reduce((a, l) => a + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
    const kasLine = (entry.lines || []).find(l => l.accountCode === ACC.KAS_BANK);
    if (!confirm(`Hapus catatan "${entry.description}" senilai ${formatRp(amt)}?\n\nSaldo ${kasLine?.financialAccountName || 'rekening'} akan dikembalikan dan jurnalnya dihapus.`)) return;
    try {
      const mutSnap = await getDocs(query(collection(db, 'account_mutations'), where('sourceDocId', '==', entry.sourceDocId)));
      const mutIds = mutSnap.docs.map(d => d.id);
      if (mutIds.length > 0) {
        const bsl = await getDocs(query(collection(db, 'bank_statement_lines'), where('matchedMutationId', 'in', mutIds.slice(0, 10)), where('matchStatus', '==', 'matched')));
        if (!bsl.empty) { alert('Mutasi setoran ini sudah dicocokkan di Rekonsiliasi Bank. Batalkan dulu kecocokannya di tab Rekonsiliasi Bank, baru hapus.'); return; }
      }
      const batch = writeBatch(db);
      mutSnap.docs.forEach(d => batch.delete(d.ref));
      if (kasLine?.accountId) batch.update(doc(db, 'financial_accounts', kasLine.accountId), { balance: increment(Number(kasLine.credit) || 0) });
      await batch.commit();
      await deleteJournalEntryById(entry.id);
      logActivity({
        userId: currentUser?.uid, userName: currentUser?.fullName || currentUser?.email, userRole: currentUser?.role,
        action: 'delete', module: 'Pajak', targetLabel: entry.description,
        details: `Menghapus catatan ${entry.description} senilai ${formatRp(amt)}`,
      });
      onRefresh && onRefresh();
    } catch (err) {
      alert('Gagal menghapus setoran PPN: ' + err.message);
    }
  };

  const allPayments = rows.flatMap(r => r.payments).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} border rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-3`}>
        <div>
          <h3 className={`text-lg font-bold ${styles.textTitle} flex items-center gap-2`}><Receipt className="w-5 h-5 text-emerald-500" /> PPN Keluaran per Masa Pajak</h3>
          <p className={`text-xs ${styles.textSub} mt-1 max-w-3xl`}>
            PPN terutang diambil dari jurnal akun 2401 (terbentuk saat <b>Akui Pendapatan</b> paket), dikelompokkan per bulan tanggal pengakuannya.
            Catat setiap setoran PPN ke kas negara di sini supaya utang PPN di Neraca berkurang — jangan dicatat sebagai biaya operasional.
          </p>
        </div>
        {canManage && (
          <button onClick={() => openForm('')} className="self-start flex items-center gap-1.5 px-3 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-medium whitespace-nowrap">
            <Plus className="w-3.5 h-3.5" /> Catat Setor PPN
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[['Total PPN terutang', total.terutang, styles.textTitle], ['Total sudah disetor', total.disetor, 'text-emerald-500'], ['Sisa belum disetor (saldo 2401)', total.sisa, total.sisa > 1 ? 'text-amber-500' : styles.textTitle]].map(([label, val, cls]) => (
          <div key={label} className={`${styles.cardBg} border rounded-xl p-4`}>
            <p className={`text-[0.6875rem] ${styles.textSub}`}>{label}</p>
            <p className={`text-xl font-bold ${cls}`}>{formatRp(val)}</p>
          </div>
        ))}
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
        <table className="w-full text-left text-xs">
          <thead className={`${styles.tableHeaderBg} uppercase border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
            <tr>
              <th className="p-3">Masa Pajak</th>
              <th className="p-3 text-right">PPN Terutang</th>
              <th className="p-3 text-right">Sudah Disetor</th>
              <th className="p-3 text-right">Sisa</th>
              <th className="p-3 text-center">Status</th>
              {canManage && <th className="p-3 text-center">Aksi</th>}
            </tr>
          </thead>
          <tbody className={`divide-y ${styles.tableRowBorder}`}>
            {rows.length === 0 ? (
              <tr><td colSpan={canManage ? 6 : 5} className={`p-8 text-center ${styles.textSub}`}>Belum ada PPN Keluaran. PPN baru terbentuk setelah paket di-"Akui Pendapatan".</td></tr>
            ) : rows.map(r => {
              const lunas = r.sisa <= 1 && r.terutang > 0;
              const lebih = r.sisa < -1;
              return (
                <tr key={r.masa} className={isDark ? 'hover:bg-slate-800/30' : 'hover:bg-slate-50'}>
                  <td className={`p-3 font-semibold ${styles.textTitle}`}>{masaLabel(r.masa)}</td>
                  <td className="p-3 text-right">{formatRp(r.terutang)}</td>
                  <td className="p-3 text-right text-emerald-500">{formatRp(r.disetor)}</td>
                  <td className={`p-3 text-right font-bold ${r.sisa > 1 ? 'text-amber-500' : styles.textTitle}`}>{formatRp(r.sisa)}</td>
                  <td className="p-3 text-center">
                    <span className={`px-2 py-0.5 rounded-full border text-[0.6875rem] font-semibold ${lebih ? 'bg-blue-500/10 text-blue-500 border-blue-500/20' : lunas ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20' : 'bg-amber-500/10 text-amber-500 border-amber-500/20'}`}>
                      {lebih ? 'Lebih Setor' : lunas ? 'Lunas' : 'Belum Disetor'}
                    </span>
                  </td>
                  {canManage && (
                    <td className="p-3 text-center">
                      {r.sisa > 1 && (
                        <button onClick={() => openForm(r.masa)} className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[0.6875rem] font-semibold">Setor</button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className={`${styles.cardBg} border rounded-xl overflow-x-auto`}>
        <div className={`p-3 text-xs font-bold ${styles.textTitle} border-b ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>Riwayat Setoran PPN</div>
        <table className="w-full text-left text-xs">
          <thead className={`${styles.tableHeaderBg} uppercase`}>
            <tr>
              <th className="p-3">Tgl Setor</th><th className="p-3">Masa</th><th className="p-3">Rekening</th><th className="p-3">NTPN / Keterangan</th><th className="p-3 text-right">Nominal</th>
              {canManage && <th className="p-3 text-center">Aksi</th>}
            </tr>
          </thead>
          <tbody className={`divide-y ${styles.tableRowBorder}`}>
            {allPayments.length === 0 ? (
              <tr><td colSpan={canManage ? 6 : 5} className={`p-6 text-center ${styles.textSub}`}>Belum ada setoran PPN tercatat.</td></tr>
            ) : allPayments.map(p => {
              const kas = (p.lines || []).find(l => l.accountCode === ACC.KAS_BANK);
              const amt = (p.lines || []).filter(l => l.accountCode === PPN_ACCOUNT_CODE).reduce((a, l) => a + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
              return (
                <tr key={p.id}>
                  <td className="p-3">{fmtDate(p.date)}</td>
                  <td className="p-3">{masaLabel(masaOfPayment(p))}</td>
                  <td className="p-3">{kas?.financialAccountName || '-'}</td>
                  <td className={`p-3 ${styles.textSub}`}>{p.reference ? <span className={`font-mono ${styles.textTitle}`}>{p.reference}</span> : <span className="text-amber-500">NTPN belum diisi</span>}<span className="block text-[0.6875rem]">{p.description}</span></td>
                  <td className="p-3 text-right font-bold">{formatRp(amt)}</td>
                  {canManage && (
                    <td className="p-3 text-center">
                      <button onClick={() => handleDelete(p)} title="Hapus setoran (salah input)" className="text-rose-500 hover:text-rose-400"><Trash2 className="w-4 h-4 inline" /></button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className={`text-[0.6875rem] ${styles.textSub} flex gap-1.5`}>
        <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
        <span>Masa PPN di sini mengikuti tanggal <b>Akui Pendapatan</b> paket. Kalau konsultan pajak menetapkan saat terutang yang berbeda (misalnya saat pembayaran diterima), angka per masa perlu disesuaikan — totalnya tetap sama.</span>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-[60]">
          <form onSubmit={handleSave} className={`${styles.cardBg} border rounded-2xl w-full max-w-md p-6 relative space-y-3 text-xs`}>
            <button type="button" onClick={() => setShowForm(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
            <h3 className={`text-lg font-bold ${styles.textTitle}`}>Catat Setor PPN</h3>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block mb-1 font-medium">Masa Pajak</label>
                <input type="month" value={form.masa} onChange={e => {
                  const r = rows.find(x => x.masa === e.target.value);
                  setForm({ ...form, masa: e.target.value, amount: r && r.sisa > 0 ? String(Math.round(r.sisa)) : form.amount });
                }} className={`w-full ${styles.inputBg} border rounded-lg p-2`} required />
              </div>
              <div>
                <label className="block mb-1 font-medium">Tanggal Setor</label>
                <DateFieldID className={`w-full ${styles.inputBg} border rounded-lg p-2`} value={form.date} onChange={(val) => setForm({ ...form, date: val })} />
              </div>
            </div>
            <div>
              <label className="block mb-1 font-medium">Nominal (Rp)</label>
              <input type="number" min="1" value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} className={`w-full ${styles.inputBg} border rounded-lg p-2`} required />
              {(() => { const r = rows.find(x => x.masa === form.masa); return r ? <p className={`mt-1 ${styles.textSub}`}>Sisa terutang masa ini: {formatRp(r.sisa)}</p> : null; })()}
            </div>
            <div>
              <label className="block mb-1 font-medium">Dibayar dari Rekening</label>
              <select value={form.accountId} onChange={e => setForm({ ...form, accountId: e.target.value })} className={`w-full ${styles.inputBg} border rounded-lg p-2`} required>
                <option value="">-- Pilih rekening Kas/Bank --</option>
                {financialAccounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.accountNumber ? ` (${a.accountNumber})` : ''}</option>)}
              </select>
            </div>
            <div>
              <label className="block mb-1 font-medium">NTPN</label>
              <input type="text" value={form.ntpn} onChange={e => setForm({ ...form, ntpn: e.target.value })} placeholder="16 karakter dari bukti penerimaan negara" className={`w-full ${styles.inputBg} border rounded-lg p-2 font-mono`} />
            </div>
            <div>
              <label className="block mb-1 font-medium">Catatan</label>
              <input type="text" value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} className={`w-full ${styles.inputBg} border rounded-lg p-2`} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowForm(false)} className={`px-4 py-2 rounded-lg ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-700'}`}>Batal</button>
              <button type="submit" disabled={saving} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg font-medium">{saving ? 'Menyimpan...' : 'Simpan Setoran'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
