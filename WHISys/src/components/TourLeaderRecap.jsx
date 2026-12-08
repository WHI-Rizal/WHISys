'use client';

// Rekap Tour Leader (8 Des 2026) — dipakai di 2 tempat:
//  - modul Paket  -> mode="package" (per paket keberangkatan)
//  - modul Jamaah -> mode="person"  (per orang)
// Baca saja: penugasan TL tetap diatur dari Booking -> Rooming List -> tab
// Manifest -> "Tambah Tour Leader". Logika rekapnya di src/lib/tourLeaderRecap.js.

import React, { useEffect, useMemo, useState } from 'react';
import { db } from '@/lib/firebase';
import { collection, getDocs, query, where, documentId } from 'firebase/firestore';
import { UserCheck, AlertCircle, RefreshCw, ExternalLink, ChevronDown, ChevronRight, Search } from 'lucide-react';
import { buildPackageView, buildPersonView, PASSPORT_STATUS_LABEL } from '@/lib/tourLeaderRecap';

const fmtDate = (v) => {
  if (!v) return '-';
  const s = String(v).slice(0, 10);
  const [y, m, d] = s.split('-');
  return y && m && d ? `${d}/${m}/${y}` : s;
};

const PASSPORT_CLS = {
  ok: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20',
  lt6m: 'bg-amber-500/10 text-amber-500 border-amber-500/20',
  expired: 'bg-rose-500/10 text-rose-500 border-rose-500/20',
  missing: 'bg-rose-500/10 text-rose-500 border-rose-500/20',
};

const Badge = ({ cls, children, title }) => (
  <span title={title} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[0.6875rem] font-semibold whitespace-nowrap ${cls}`}>{children}</span>
);

export default function TourLeaderRecap({ mode = 'package', isDark = true, styles = {}, onOpenManifest = null, onOpenJamaah = null }) {
  const [packages, setPackages] = useState([]);
  const [jamaahById, setJamaahById] = useState(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState(mode === 'package' ? 'upcoming' : 'all');
  const [expanded, setExpanded] = useState({});

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const pkgSnap = await getDocs(collection(db, 'packages'));
      const pkgs = pkgSnap.docs
        .filter(d => d.id !== '_destination_categories_config')
        .map(d => {
          const p = d.data();
          // Cukup field yang dipakai rekap (flyer lama base64 dll nggak ikut disimpan di state).
          return { id: d.id, code: p.code, name: p.name, type: p.type, departureDate: p.departureDate, durationDays: p.durationDays, isActive: p.isActive, tourLeaders: p.tourLeaders || [] };
        });
      const ids = Array.from(new Set(pkgs.flatMap(p => (p.tourLeaders || []).map(t => t.jamaahId)).filter(Boolean)));
      const map = new Map();
      for (let i = 0; i < ids.length; i += 30) {
        const chunk = ids.slice(i, i + 30);
        const snap = await getDocs(query(collection(db, 'jamaah'), where(documentId(), 'in', chunk)));
        snap.docs.forEach(d => map.set(d.id, { id: d.id, ...d.data() }));
      }
      setPackages(pkgs);
      setJamaahById(map);
    } catch (err) {
      console.error('Gagal memuat rekap Tour Leader:', err);
      setError('Gagal memuat data Tour Leader: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const packageView = useMemo(() => buildPackageView(packages, jamaahById), [packages, jamaahById]);
  const personView = useMemo(() => buildPersonView(packages, jamaahById), [packages, jamaahById]);

  const q = search.trim().toLowerCase();
  const matchesPkg = (row) => !q
    || String(row.pkg.name || '').toLowerCase().includes(q)
    || String(row.pkg.code || '').toLowerCase().includes(q)
    || row.leaders.some(l => String(l.jamaah?.fullName || l.name || '').toLowerCase().includes(q));
  const matchesPerson = (row) => !q
    || String(row.name || '').toLowerCase().includes(q)
    || String(row.jamaah?.customerCode || '').toLowerCase().includes(q);

  const pkgRows = packageView.filter(matchesPkg).filter(r => {
    if (filter === 'upcoming') return r.upcoming;
    if (filter === 'noTl') return r.upcoming && r.leaders.length === 0;
    if (filter === 'warning') return r.upcoming && r.hasWarning;
    return true;
  });
  const personRows = personView.filter(matchesPerson).filter(r => {
    if (filter === 'upcoming') return r.upcomingCount > 0;
    if (filter === 'warning') return r.hasWarning;
    return true;
  });

  const upcomingPkgs = packageView.filter(r => r.upcoming);
  const summary = mode === 'package'
    ? [
        { label: 'Paket akan datang', value: upcomingPkgs.length },
        { label: 'Belum ada TL', value: upcomingPkgs.filter(r => r.leaders.length === 0).length, warn: true },
        { label: 'Perlu dicek (paspor/bentrok)', value: upcomingPkgs.filter(r => r.leaders.some(l => l.passportStatus !== 'ok' || l.conflictsWith.length > 0)).length, warn: true },
      ]
    : [
        { label: 'Total Tour Leader', value: personView.length },
        { label: 'Punya jadwal ke depan', value: personView.filter(r => r.upcomingCount > 0).length },
        { label: 'Perlu dicek (paspor/bentrok)', value: personView.filter(r => r.hasWarning).length, warn: true },
      ];

  const filterOptions = mode === 'package'
    ? [['upcoming', 'Akan datang'], ['noTl', 'Belum ada TL'], ['warning', 'Perlu dicek'], ['all', 'Semua paket']]
    : [['all', 'Semua'], ['upcoming', 'Punya jadwal ke depan'], ['warning', 'Perlu dicek']];

  const ManifestLink = ({ pkgId, label = 'Manifest' }) => onOpenManifest ? (
    <button type="button" onClick={() => onOpenManifest(pkgId)} className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-emerald-500 hover:underline">
      <ExternalLink className="w-3 h-3" /> {label}
    </button>
  ) : null;

  const PersonName = ({ jamaahId, name }) => onOpenJamaah ? (
    <button type="button" onClick={() => onOpenJamaah(jamaahId)} className={`font-semibold ${styles.textTitle} hover:text-emerald-500 hover:underline text-left`}>{name}</button>
  ) : <span className={`font-semibold ${styles.textTitle}`}>{name}</span>;

  const PassportBadge = ({ status, jamaah }) => (
    <Badge cls={PASSPORT_CLS[status]} title={PASSPORT_STATUS_LABEL[status]}>
      {status !== 'ok' && <AlertCircle className="w-3 h-3" />}
      {jamaah?.passportNumber ? `${jamaah.passportNumber} · exp ${fmtDate(jamaah.passportExpiry)}` : 'Paspor belum ada'}
    </Badge>
  );

  return (
    <div className="space-y-4">
      <div className={`${styles.cardBg} p-6 rounded-xl border flex flex-col sm:flex-row justify-between gap-3`}>
        <div>
          <h3 className={`text-xl font-bold ${styles.textTitle} flex items-center gap-2`}>
            <UserCheck className="w-5 h-5 text-emerald-500" /> {mode === 'package' ? 'Tour Leader per Paket' : 'Rekap Tour Leader'}
          </h3>
          <p className={`text-xs ${styles.textSub} mt-1`}>
            Rekap baca saja. Tambah/hapus Tour Leader lewat Booking → Rooming List → tab Manifest → "Tambah Tour Leader". Data paspor diambil dari Data Master Jamaah.
          </p>
        </div>
        <button type="button" onClick={load} disabled={loading} className={`self-start flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border ${isDark ? 'border-slate-700 text-slate-300 hover:bg-slate-800' : 'border-slate-200 text-slate-600 hover:bg-slate-100'} disabled:opacity-50`}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Segarkan
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {summary.map(s => (
          <div key={s.label} className={`${styles.cardBg} border rounded-xl p-4`}>
            <p className={`text-[0.6875rem] ${styles.textSub}`}>{s.label}</p>
            <p className={`text-2xl font-bold ${s.warn && s.value > 0 ? 'text-amber-500' : styles.textTitle}`}>{loading ? '…' : s.value}</p>
          </div>
        ))}
      </div>

      <div className={`${styles.cardBg} p-4 rounded-xl border flex flex-col sm:flex-row gap-3 sm:items-center`}>
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text" value={search} onChange={e => setSearch(e.target.value)}
            placeholder={mode === 'package' ? 'Cari kode/nama paket atau nama TL...' : 'Cari nama atau kode CST...'}
            className={`w-full ${styles.inputBg} border pl-9 pr-3 py-2 rounded-lg text-xs focus:outline-none focus:border-emerald-500`}
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {filterOptions.map(([val, label]) => (
            <button key={val} type="button" onClick={() => setFilter(val)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium ${filter === val ? 'bg-emerald-600 text-white' : `${styles.inputBg} border`}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="bg-rose-500/10 border border-rose-500/30 text-rose-500 p-3 rounded-xl text-xs">{error}</div>}

      <div className={`${styles.cardBg} border rounded-xl overflow-hidden`}>
        {loading ? (
          <div className={`p-8 text-center text-xs ${styles.textSub}`}>Memuat data Tour Leader...</div>
        ) : mode === 'package' ? (
          pkgRows.length === 0 ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Tidak ada paket yang cocok dengan filter ini.</div>
          ) : (
            <div className={`divide-y ${isDark ? 'divide-slate-800/60' : 'divide-slate-200'}`}>
              {pkgRows.map(row => (
                <div key={row.pkg.id} className="p-4 flex flex-col md:flex-row md:items-start gap-3">
                  <div className="md:w-72 shrink-0">
                    <p className={`font-semibold text-xs ${styles.textTitle}`}>{row.pkg.name || '-'}</p>
                    <p className="font-mono text-[0.6875rem] text-emerald-500">{row.pkg.code || '-'}</p>
                    <p className={`text-[0.6875rem] ${styles.textSub}`}>
                      Berangkat {fmtDate(row.pkg.departureDate)}{row.range ? ` · ${Math.round((row.range.end - row.range.start) / 86400000) + 1} hari` : ''}
                      {row.pkg.isActive === false ? ' · nonaktif' : ''}
                    </p>
                    <div className="mt-1"><ManifestLink pkgId={row.pkg.id} label="Buka Manifest" /></div>
                  </div>
                  <div className="flex-1 space-y-2">
                    {row.leaders.length === 0 ? (
                      <Badge cls={row.upcoming ? 'bg-amber-500/10 text-amber-500 border-amber-500/20' : 'bg-slate-500/10 text-slate-400 border-slate-500/20'}>
                        {row.upcoming && <AlertCircle className="w-3 h-3" />} Belum ada Tour Leader
                      </Badge>
                    ) : row.leaders.map(l => (
                      <div key={l.jamaahId} className={`${styles.innerBg} border rounded-lg p-2.5 flex flex-wrap items-center gap-2 text-xs`}>
                        <PersonName jamaahId={l.jamaahId} name={l.jamaah?.fullName || l.name || '-'} />
                        {l.jamaah?.customerCode && <span className={`font-mono text-[0.6875rem] ${styles.textSub}`}>{l.jamaah.customerCode}</span>}
                        <PassportBadge status={l.passportStatus} jamaah={l.jamaah} />
                        {l.conflictsWith.map(c => (
                          <Badge key={c.packageId} cls="bg-rose-500/10 text-rose-500 border-rose-500/20" title="Tanggal perjalanan tumpang tindih">
                            <AlertCircle className="w-3 h-3" /> Bentrok: {c.packageCode || c.packageName} ({fmtDate(c.departureDate)})
                          </Badge>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          personRows.length === 0 ? (
            <div className={`p-8 text-center text-xs ${styles.textSub}`}>Belum ada Tour Leader yang cocok dengan filter ini.</div>
          ) : (
            <div className={`divide-y ${isDark ? 'divide-slate-800/60' : 'divide-slate-200'}`}>
              {personRows.map(row => {
                const open = !!expanded[row.jamaahId];
                return (
                  <div key={row.jamaahId} className="p-4 space-y-2">
                    <div className="flex flex-col md:flex-row md:items-center gap-2 md:gap-4">
                      <div className="md:w-60 shrink-0">
                        <PersonName jamaahId={row.jamaahId} name={row.name} />
                        <p className={`font-mono text-[0.6875rem] ${styles.textSub}`}>{row.jamaah?.customerCode || '-'}{row.jamaah?.phone ? ` · ${row.jamaah.phone}` : ''}</p>
                      </div>
                      <div className={`text-xs md:w-40 shrink-0 ${styles.textSub}`}>
                        <span className={`font-bold ${styles.textTitle}`}>{row.totalTrips}×</span> jadi TL
                        {row.upcomingCount > 0 && <span> · {row.upcomingCount} akan datang</span>}
                      </div>
                      <div className="flex-1 text-xs">
                        {row.next ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={styles.textSub}>Berikutnya:</span>
                            <span className={`font-semibold ${styles.textTitle}`}>{row.next.packageName || row.next.packageCode}</span>
                            <span className={styles.textSub}>{fmtDate(row.next.departureDate)}</span>
                            <ManifestLink pkgId={row.next.packageId} />
                          </div>
                        ) : <span className={styles.textSub}>Tidak ada jadwal ke depan</span>}
                      </div>
                      <div className="flex flex-wrap gap-1.5 items-center">
                        {row.next
                          ? <PassportBadge status={row.passportStatus} jamaah={row.jamaah} />
                          : row.jamaah?.passportNumber && <Badge cls="bg-slate-500/10 text-slate-400 border-slate-500/20">{row.jamaah.passportNumber} · exp {fmtDate(row.jamaah.passportExpiry)}</Badge>}
                        {row.hasConflict && <Badge cls="bg-rose-500/10 text-rose-500 border-rose-500/20"><AlertCircle className="w-3 h-3" /> Jadwal bentrok</Badge>}
                      </div>
                    </div>
                    <button type="button" onClick={() => setExpanded(prev => ({ ...prev, [row.jamaahId]: !open }))}
                      className={`flex items-center gap-1 text-[0.6875rem] font-medium ${styles.textSub} hover:text-emerald-500`}>
                      {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />} Riwayat keberangkatan ({row.totalTrips})
                    </button>
                    {open && (
                      <div className={`${styles.innerBg} border rounded-lg divide-y ${isDark ? 'divide-slate-800/60' : 'divide-slate-200'}`}>
                        {row.trips.map(t => (
                          <div key={t.packageId} className="p-2.5 flex flex-wrap items-center gap-2 text-xs">
                            <span className={`font-mono w-24 ${styles.textSub}`}>{fmtDate(t.departureDate)}</span>
                            <span className={`font-semibold ${styles.textTitle}`}>{t.packageName || '-'}</span>
                            <span className="font-mono text-[0.6875rem] text-emerald-500">{t.packageCode}</span>
                            <span className={styles.textSub}>{t.durationDays} hari</span>
                            {t.conflictsWith.map(c => (
                              <Badge key={c.packageId} cls="bg-rose-500/10 text-rose-500 border-rose-500/20">Bentrok: {c.packageCode || c.packageName}</Badge>
                            ))}
                            <ManifestLink pkgId={t.packageId} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>
    </div>
  );
}
