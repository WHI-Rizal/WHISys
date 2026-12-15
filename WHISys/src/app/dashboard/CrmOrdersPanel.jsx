'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Inbox, RefreshCw, Users, CalendarDays, BedDouble, MessageSquareText, Check, XCircle, Wallet, Paperclip, UserCheck, Tag } from 'lucide-react';
import Drawer from '@/components/Drawer';
import { auth } from '@/lib/firebase';

// Antrean dari CRM WHI untuk staf WHISys. Dua tab:
//  - "Order": permintaan order baru. Staf menekan "Proses" -> form Registrasi Booking terbuka dengan SEMUA isian dari CRM
//    (paket, kamar, peserta + NIK/paspor/lahir, sumber lead, TC closing, setoran, biaya/potongan) — tinggal periksa & simpan.
//  - "Setoran": pengajuan setoran cicilan/pelunasan. "Proses" -> modal Catat Setoran terbuka dengan nominal/metode/tahap/tanggal
//    terisi + bukti transfer dari CRM. Semua aturan (PPN, kas/bank, jurnal, seat, kode) tetap dikerjakan form yang sudah ada.
// Data lewat /api/staff/crm-orders (Firebase ID token), jadi tidak butuh perubahan Firestore Rules.

const authFetch = async (url, opts = {}) => {
  const user = auth.currentUser;
  if (!user) throw new Error('Belum login.');
  const token = await user.getIdToken();
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Gagal (${res.status})`);
  return json;
};

// Buka bukti transfer (disimpan di WHISys, butuh login staf, jadi diambil lewat fetch berotorisasi lalu ditampilkan dari blob).
export const openCrmProof = async (fileId) => {
  const user = auth.currentUser;
  if (!user) throw new Error('Belum login.');
  const win = window.open('', '_blank'); // dibuka dulu (sinkron) supaya tidak diblokir pop-up blocker
  try {
    const token = await user.getIdToken();
    const res = await fetch(`/api/staff/crm-files/${encodeURIComponent(fileId)}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `Bukti tidak dapat dibuka (${res.status})`); }
    const url = URL.createObjectURL(await res.blob());
    if (win) { win.location.href = url; setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000); } else { window.location.href = url; }
  } catch (e) { if (win) win.close(); throw e; }
};

const fmtDate = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso.length <= 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
};
const rp = (n) => `Rp ${(Number(n) || 0).toLocaleString('id-ID')}`;
const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (!Number.isFinite(m)) return '';
  if (m < 60) return `${m} mnt lalu`;
  if (m < 1440) return `${Math.round(m / 60)} jam lalu`;
  return `${Math.round(m / 1440)} hari lalu`;
};
const STATUS_LABEL = { PENDING: 'Menunggu', PROCESSED: 'Sudah diproses', REJECTED: 'Ditolak', CANCELLED: 'Dibatalkan CRM' };

export default function CrmOrdersPanel({ isDark = true, onProcess, onProcessPayment, refreshToken = 0 }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('order'); // 'order' | 'payment'
  const [data, setData] = useState({ pending: [], recent: [], payments: { pending: [], recent: [] } });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [rejecting, setRejecting] = useState(null); // {id, kind, reason}
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const json = await authFetch('/api/staff/crm-orders');
      if (mounted.current) { setData({ pending: json.pending || [], recent: json.recent || [], payments: { pending: json.payments?.pending || [], recent: json.payments?.recent || [] } }); setError(''); }
    } catch (e) {
      if (mounted.current && !silent) setError(e.message || 'Gagal memuat antrean.');
    } finally {
      if (mounted.current && !silent) setLoading(false);
    }
  }, []);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Hitung badge: muat saat halaman dibuka lalu tiap 60 detik selama tab terlihat.
  useEffect(() => {
    load(true);
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(true); }, 60000);
    return () => clearInterval(t);
  }, [load, refreshToken]);
  useEffect(() => { if (open) load(false); }, [open, load]);

  const reject = async () => {
    if (!rejecting) return;
    const reason = (rejecting.reason || '').trim();
    if (reason.length < 3) { setError('Isi alasan penolakan (minimal 3 huruf).'); return; }
    setBusy(true);
    try {
      await authFetch('/api/staff/crm-orders', { method: 'POST', body: JSON.stringify({ id: rejecting.id, kind: rejecting.kind === 'payment' ? 'payment' : undefined, action: 'rejected', reason }) });
      setRejecting(null); setError(''); await load(true);
    } catch (e) { setError(e.message); await load(true); } finally { setBusy(false); }
  };
  const viewProof = (fileId) => openCrmProof(fileId).catch((e) => setError(e.message));

  const orderCount = data.pending.length;
  const payCount = data.payments.pending.length;
  const count = orderCount + payCount;
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const card = isDark ? 'border-slate-700 bg-slate-800/60' : 'border-slate-200 bg-white';
  const chip = isDark ? 'bg-slate-700/70 text-slate-200' : 'bg-slate-100 text-slate-700';
  const hover = isDark ? 'hover:bg-slate-700' : 'hover:bg-slate-100';

  const renderReject = (r, kind) => (
    <div className="mt-3 space-y-2">
      <textarea value={rejecting.reason} onChange={(e) => setRejecting({ id: r.id, kind, reason: e.target.value })} rows={2} maxLength={300} placeholder="Alasan penolakan (dilihat tim CRM)" className={`w-full rounded-md border px-2 py-1.5 ${isDark ? 'border-slate-600 bg-slate-900' : 'border-slate-300 bg-white'}`} data-testid="crm-order-reject-reason" />
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={reject} className="rounded-md bg-rose-600 px-3 py-1.5 font-semibold text-white hover:bg-rose-500 disabled:opacity-60" data-testid="crm-order-reject-confirm">Tolak order</button>
        <button type="button" onClick={() => { setRejecting(null); setError(''); }} className={`rounded-md px-3 py-1.5 ${hover}`}>Batal</button>
      </div>
    </div>
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`relative flex items-center gap-2 ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'} px-4 py-2 rounded-lg text-sm font-medium transition-all`}
        data-testid="crm-orders-open"
      >
        <Inbox className="w-4 h-4" /> Order dari CRM
        {count > 0 && <span className="ml-1 rounded-full bg-rose-600 px-2 py-0.5 text-[11px] font-bold text-white" data-testid="crm-orders-badge">{count}</span>}
      </button>
      <Drawer open={open} onClose={() => setOpen(false)} isDark={isDark} width="lg" icon={<Inbox className="h-5 w-5" />} title="Order dari CRM" subtitle="Order dan setoran dari Kotak Masuk CRM WHI. Tekan Proses: form terbuka sudah terisi lengkap, tinggal periksa dan simpan.">
        <div className="space-y-3 px-5 py-5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex gap-1" role="tablist">
              <button type="button" role="tab" aria-selected={tab === 'order'} onClick={() => { setTab('order'); setRejecting(null); setError(''); }} className={`rounded-md px-3 py-1.5 font-semibold ${tab === 'order' ? 'bg-brand-600 text-white' : hover}`} data-testid="crm-tab-order">Order{orderCount > 0 ? ` (${orderCount})` : ''}</button>
              <button type="button" role="tab" aria-selected={tab === 'payment'} onClick={() => { setTab('payment'); setRejecting(null); setError(''); }} className={`rounded-md px-3 py-1.5 font-semibold ${tab === 'payment' ? 'bg-brand-600 text-white' : hover}`} data-testid="crm-tab-payment">Setoran{payCount > 0 ? ` (${payCount})` : ''}</button>
            </div>
            <button type="button" onClick={() => load(false)} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 ${hover}`}><RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Muat ulang</button>
          </div>
          <p className={muted}>{loading ? 'Memuat…' : tab === 'order' ? `${orderCount} order menunggu diproses` : `${payCount} setoran menunggu diproses`}</p>
          {error && <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-500" role="alert" data-testid="crm-orders-error">{error}</div>}

          {tab === 'order' && (
            <>
              {!loading && orderCount === 0 && <div className={`rounded-lg border border-dashed px-4 py-8 text-center ${muted}`}>Belum ada order dari CRM yang menunggu.</div>}
              {data.pending.map((r) => (
                <div key={r.id} className={`rounded-xl border p-3 ${card}`} data-testid="crm-order-card">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold">{r.customerName || r.participants[0]?.fullName || '(tanpa nama)'}</p>
                      <p className={muted}>{r.customerPhone ? `+${r.customerPhone}` : 'Nomor tidak dikirim'} · dari {r.crmUserName || 'CRM'} · {ago(r.createdAt)}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      {r.existingJamaahId && <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-500">Sudah terdaftar</span>}
                      {r.editCount > 0 && <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-500" data-testid="crm-order-edited" title={r.editedAt ? `Diedit ${ago(r.editedAt)}` : ''}>Diedit CRM{r.editedByName ? ` · ${r.editedByName}` : ''}{r.editedAt ? ` · ${ago(r.editedAt)}` : ''}</span>}
                      {r.claimedByName && <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-500" data-testid="crm-order-claimed">Sedang dibuka {r.claimedByName}</span>}
                    </div>
                  </div>
                  <div className="mt-2 grid gap-1">
                    <p className="flex items-center gap-1.5"><CalendarDays className="h-3.5 w-3.5" /> {r.packageName} ({r.packageCode}) · berangkat {fmtDate(r.departureDate)}</p>
                    <p className="flex items-center gap-1.5"><BedDouble className="h-3.5 w-3.5" /> Kamar {r.roomType} · <Users className="h-3.5 w-3.5" /> {r.paxCount} peserta</p>
                    <div className="grid gap-0.5">
                      {r.participants.map((p, i) => (
                        <p key={i} className={muted}>
                          {p.fullName}{p.isOrderer ? ' (pemesan)' : ''}
                          {(p.nik || p.passportNumber || p.birthDate) && <span className="ml-1">· {[p.nik && 'NIK', p.passportNumber && 'paspor', p.birthDate && 'tgl lahir'].filter(Boolean).join(', ')} terisi</span>}
                          {p.existingJamaahId && <span className="ml-1">· data jamaah sudah ada</span>}
                        </p>
                      ))}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${chip}`}><Tag className="h-3 w-3" /> Lead: {r.leadSource === 'Lainnya' && r.leadSourceOther ? r.leadSourceOther : (r.leadSource || '-')}</span>
                      {r.closingTcName && <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${chip}`}><UserCheck className="h-3 w-3" /> Closing: {r.closingTcName}</span>}
                      {r.extraChargesCount > 0 && <span className={`rounded-full px-2 py-0.5 ${chip}`}>{r.extraChargesCount} biaya tambahan</span>}
                      {r.extraDiscountsCount > 0 && <span className={`rounded-full px-2 py-0.5 ${chip}`}>{r.extraDiscountsCount} potongan</span>}
                    </div>
                    {r.payment && (
                      <p className="mt-1 flex flex-wrap items-center gap-1.5 text-emerald-500" data-testid="crm-order-pay">
                        <Wallet className="h-3.5 w-3.5" /> {r.payment.stage}: {rp(r.payment.amount)} · {r.payment.method} · {fmtDate(r.payment.date)}{r.payment.accountName ? ` · ${r.payment.accountName}` : ''}
                        {r.payment.proofFileId && <button type="button" onClick={() => viewProof(r.payment.proofFileId)} className="inline-flex items-center gap-1 underline" data-testid="crm-order-proof"><Paperclip className="h-3 w-3" /> bukti</button>}
                      </p>
                    )}
                    {r.notes && <p className="flex items-start gap-1.5"><MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {r.notes}</p>}
                  </div>
                  {rejecting?.id === r.id ? renderReject(r, 'order') : (
                    <div className="mt-3 flex gap-2">
                      <button type="button" onClick={() => { setOpen(false); onProcess?.(r); }} className="inline-flex items-center gap-1.5 rounded-md bg-brand-600 px-3 py-1.5 font-semibold text-white hover:bg-brand-500" data-testid="crm-order-process"><Check className="h-3.5 w-3.5" /> Proses</button>
                      <button type="button" onClick={() => { setRejecting({ id: r.id, kind: 'order', reason: '' }); setError(''); }} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 ${hover}`}><XCircle className="h-3.5 w-3.5" /> Tolak</button>
                    </div>
                  )}
                </div>
              ))}
              {data.recent.length > 0 && (
                <div className="pt-2">
                  <p className={`mb-1 font-semibold ${muted}`}>Terakhir diproses</p>
                  {data.recent.map((r) => (
                    <p key={r.id} className={`border-t py-1.5 ${isDark ? 'border-slate-800' : 'border-slate-100'}`}>
                      {r.customerName || r.participants[0]?.fullName} · {r.packageCode} · <span className="font-medium">{STATUS_LABEL[r.status] || r.status}</span>{r.bookingCodes?.length ? ` (${r.bookingCodes.join(', ')})` : ''}{r.status === 'REJECTED' && r.rejectReason ? ` — ${r.rejectReason}` : ''}
                    </p>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === 'payment' && (
            <>
              {!loading && payCount === 0 && <div className={`rounded-lg border border-dashed px-4 py-8 text-center ${muted}`}>Belum ada pengajuan setoran dari CRM yang menunggu.</div>}
              {data.payments.pending.map((r) => (
                <div key={r.id} className={`rounded-xl border p-3 ${card}`} data-testid="crm-pay-card">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold">{r.jamaahNames.slice(0, 3).join(', ')}{r.jamaahNames.length > 3 ? ` +${r.jamaahNames.length - 3}` : ''}</p>
                      <p className={muted}>{r.groupCode} · {r.packageName} · dari {r.crmUserName || 'CRM'} · {ago(r.createdAt)}</p>
                    </div>
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-500">{r.payment.stage}</span>
                  </div>
                  <div className="mt-2 grid gap-1">
                    <p className="flex flex-wrap items-center gap-1.5 text-emerald-500"><Wallet className="h-3.5 w-3.5" /> <strong>{rp(r.payment.amount)}</strong> · {r.payment.method} · {fmtDate(r.payment.date)}{r.payment.accountName ? ` · ${r.payment.accountName}` : ''}
                      {r.payment.proofFileId && <button type="button" onClick={() => viewProof(r.payment.proofFileId)} className="inline-flex items-center gap-1 underline" data-testid="crm-pay-proof-link"><Paperclip className="h-3 w-3" /> bukti</button>}
                    </p>
                    {r.remainingAtRequest != null && <p className={muted}>Sisa tagihan saat diajukan: {rp(r.remainingAtRequest)}</p>}
                    {r.payment.notes && <p className="flex items-start gap-1.5"><MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {r.payment.notes}</p>}
                  </div>
                  {rejecting?.id === r.id ? renderReject(r, 'payment') : (
                    <div className="mt-3 flex gap-2">
                      <button type="button" onClick={() => { const ok = onProcessPayment?.(r); if (ok !== false) setOpen(false); }} className="inline-flex items-center gap-1.5 rounded-md bg-brand-600 px-3 py-1.5 font-semibold text-white hover:bg-brand-500" data-testid="crm-pay-process"><Check className="h-3.5 w-3.5" /> Proses</button>
                      <button type="button" onClick={() => { setRejecting({ id: r.id, kind: 'payment', reason: '' }); setError(''); }} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 ${hover}`}><XCircle className="h-3.5 w-3.5" /> Tolak</button>
                    </div>
                  )}
                </div>
              ))}
              {data.payments.recent.length > 0 && (
                <div className="pt-2">
                  <p className={`mb-1 font-semibold ${muted}`}>Terakhir diproses</p>
                  {data.payments.recent.map((r) => (
                    <p key={r.id} className={`border-t py-1.5 ${isDark ? 'border-slate-800' : 'border-slate-100'}`}>
                      {r.jamaahNames[0]} · {r.groupCode} · {rp(r.payment.amount)} · <span className="font-medium">{STATUS_LABEL[r.status] || r.status}</span>{r.status === 'REJECTED' && r.rejectReason ? ` — ${r.rejectReason}` : ''}
                    </p>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </Drawer>
    </>
  );
}
