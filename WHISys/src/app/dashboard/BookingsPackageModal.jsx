'use client';
// Modal pilih paket untuk filter tab Booking. Berkas terpisah & dimuat malas (next/dynamic) hanya saat dibuka,
// supaya halaman Booking yang sudah berat tidak bertambah JS-nya. Tidak membaca Firestore: memakai data yang sudah dimuat.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Package, Search, X } from 'lucide-react';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const nf = (n) => Number(n || 0).toLocaleString('id-ID');
const fmtDay = (v) => {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); if (!m) return '';
  return `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}`;
};
const isActive = (b) => (b.status || 'active') === 'active';

export default function BookingsPackageModal({ isDark, styles, bookings, packagesList, value, onPick, onClose }) {
  const [q, setQ] = useState('');
  const [scope, setScope] = useState('up'); // up | past | all
  const inputRef = useRef(null);

  const all = useMemo(() => {
    const cnt = new Map();
    bookings.forEach((b) => { if (b.packageId && isActive(b)) cnt.set(b.packageId, (cnt.get(b.packageId) || 0) + 1); });
    const list = [];
    cnt.forEach((n, id) => {
      const p = packagesList.find((x) => x.id === id) || {};
      const sample = bookings.find((b) => b.packageId === id) || {};
      list.push({ id, name: p.name || sample.packageName || id, dep: p.departureDate || sample.departureDate || '', quota: Number(p.quotaTotal) || 0, n });
    });
    return list;
  }, [bookings, packagesList]);

  const today = new Date().toISOString().slice(0, 10);
  const isUp = (x) => !x.dep || String(x.dep) >= today;
  const counts = { up: all.filter(isUp).length, past: all.filter((x) => !isUp(x)).length, all: all.length };

  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    let l = all.filter((x) => scope === 'all' || (scope === 'up' ? isUp(x) : !isUp(x)));
    if (term) l = l.filter((x) => `${x.name} ${fmtDay(x.dep)} ${x.dep}`.toLowerCase().includes(term));
    return l.sort((a, b) => (scope === 'past' ? String(b.dep).localeCompare(String(a.dep)) : String(a.dep || '9').localeCompare(String(b.dep || '9'))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, q, scope]);

  useEffect(() => {
    // buka di tab tempat paket terpilih berada
    const cur = all.find((x) => x.id === value);
    if (cur && !isUp(cur)) setScope('past');
    inputRef.current && inputRef.current.focus();
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', onKey); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pick = (id) => { onPick(id); onClose(); };
  const seg = (on) => `flex-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs sm:px-3 font-semibold transition-colors ${on ? 'bg-orange-600 text-white shadow-sm' : (isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:bg-slate-100')}`;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4" data-testid="bk-pkg-modal" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Pilih paket" className={`flex max-h-[88vh] w-full flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:max-w-xl sm:rounded-2xl ${isDark ? 'border-slate-800 bg-slate-900' : 'border-slate-200 bg-white'}`}>
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-5">
          <div>
            <h3 className={`text-base font-bold ${styles.textTitle}`}>Pilih paket</h3>
            <p className={`mt-0.5 text-[0.6875rem] ${styles.textSub}`}>Daftar booking dan statistik akan menyesuaikan paket yang dipilih.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Tutup" data-testid="bk-pkg-close" className={`rounded-lg p-1.5 ${isDark ? 'text-slate-400 hover:bg-slate-800' : 'text-slate-500 hover:bg-slate-100'}`}><X className="h-4 w-4" /></button>
        </div>

        <div className="space-y-3 px-5 pb-3">
          <div className={`flex items-center gap-2 rounded-xl border px-3 py-2 ${isDark ? 'border-slate-700 bg-slate-950' : 'border-slate-200 bg-slate-50'}`}>
            <Search className={`h-4 w-4 shrink-0 ${styles.textSub}`} />
            <input ref={inputRef} data-testid="bk-pkg-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari nama paket atau tanggal berangkat..."
              onKeyDown={(e) => { if (e.key === 'Enter' && rows.length === 1) pick(rows[0].id); }}
              className={`w-full bg-transparent text-sm focus:outline-none ${isDark ? 'text-slate-100 placeholder:text-slate-500' : 'text-slate-800 placeholder:text-slate-400'}`} />
            {q && <button type="button" onClick={() => setQ('')} aria-label="Hapus pencarian" className={styles.textSub}><X className="h-3.5 w-3.5" /></button>}
          </div>
          <div className={`flex gap-1 rounded-xl p-1 ${isDark ? 'bg-slate-950' : 'bg-slate-100'}`} role="tablist" aria-label="Kelompok paket">
            {[['up', 'Akan datang'], ['past', 'Sudah lewat'], ['all', 'Semua']].map(([k, l]) => (
              <button key={k} type="button" role="tab" aria-selected={scope === k} data-testid={`bk-pkg-scope-${k}`} onClick={() => setScope(k)} className={seg(scope === k)}>{l} <span className="opacity-70">({counts[k]})</span></button>
            ))}
          </div>
        </div>

        <div className="min-h-[12rem] flex-1 overflow-y-auto px-3 pb-3" data-testid="bk-pkg-list">
          <button type="button" data-testid="bk-pkg-opt-all" onClick={() => pick('all')} className={`mb-1 flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left ${value === 'all' ? 'border-orange-500 bg-orange-500/10' : (isDark ? 'border-transparent hover:bg-slate-800' : 'border-transparent hover:bg-slate-50')}`}>
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-500/15 text-orange-600"><Package className="h-4 w-4" /></span>
            <span className={`flex-1 text-sm font-semibold ${styles.textTitle}`}>Semua paket</span>
            {value === 'all' && <Check className="h-4 w-4 text-orange-600" />}
          </button>
          {rows.length === 0 && <p className={`px-3 py-8 text-center text-xs ${styles.textSub}`} data-testid="bk-pkg-none">Tidak ada paket yang cocok{q ? ` dengan "${q}"` : ' di kelompok ini'}.</p>}
          {rows.map((x) => {
            const f = x.quota ? Math.min(1, x.n / x.quota) : 0; const on = value === x.id;
            const bar = !x.quota ? '#ea580c' : x.n / x.quota >= 1 ? '#e11d48' : x.n / x.quota >= 0.9 ? '#f59e0b' : '#ea580c';
            return (
              <button key={x.id} type="button" data-testid={`bk-pkg-opt-${x.id}`} aria-pressed={on} onClick={() => pick(x.id)}
                className={`mb-1 flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${on ? 'border-orange-500 bg-orange-500/10' : (isDark ? 'border-transparent hover:bg-slate-800' : 'border-transparent hover:bg-slate-50')}`}>
                <span className="min-w-0 flex-1">
                  <span className={`block text-sm font-semibold leading-snug ${styles.textTitle}`}>{x.name}</span>
                  <span className={`mt-0.5 block text-[0.6875rem] ${styles.textSub}`}>{x.dep ? `Berangkat ${fmtDay(x.dep)}` : 'Tanggal belum diisi'}</span>
                  {x.quota > 0 && <span className={`mt-1.5 block h-1.5 w-full rounded-full ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} aria-hidden="true"><span className="block h-full rounded-full" style={{ width: `${f * 100}%`, background: bar }} /></span>}
                </span>
                <span className="shrink-0 text-right">
                  <span className={`block text-sm font-bold tabular-nums ${styles.textTitle}`}>{nf(x.n)}{x.quota ? <span className={`text-xs font-medium ${styles.textSub}`}> / {nf(x.quota)}</span> : null}</span>
                  <span className={`block text-[0.6875rem] ${styles.textSub}`}>pax</span>
                </span>
                {on && <Check className="h-4 w-4 shrink-0 text-orange-600" />}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
