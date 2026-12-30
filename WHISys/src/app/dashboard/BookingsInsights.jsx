'use client';
// Filter lanjutan (paket + dokumen) dan panel statistik untuk tab Booking.
// Semua angka dihitung dari data yang SUDAH dimuat BookingsModule (booking, paket, jamaah):
// fitur ini tidak menambah pembacaan Firestore sama sekali.
import React, { useMemo, useState } from 'react';
import { BarChart3, ChevronDown, ChevronUp, FileCheck, Filter, Package, RotateCcw, Table2, TriangleAlert } from 'lucide-react';

// Sama dengan REQUIRED_DOCUMENTS di BookingsModule (urutan = urutan proses dokumen).
export const DOC_ITEMS = [
  { key: 'passport', label: 'Paspor', long: 'Paspor Asli (min. 6 bulan)' },
  { key: 'ktp_foto', label: 'KTP & pasfoto', long: 'Fotocopy KTP & Pasfoto 4x6' },
  { key: 'family_cert', label: 'Buku nikah / Akta / KK', long: 'Buku Nikah / Akta Lahir / KK' },
  { key: 'sponsor_letter', label: 'Surat sponsor', long: 'Surat Sponsor' },
  { key: 'bank_statement', label: 'Rekening koran', long: 'Rekening Koran / Referensi Bank' },
  { key: 'vaccine_cert', label: 'Vaksin meningitis', long: 'Sertifikat Vaksin Meningitis' },
  { key: 'visa', label: 'Visa', long: 'Visa Umrah / Tour Issued' },
  { key: 'ticket', label: 'Tiket pesawat', long: 'Tiket Pesawat (Issued)' },
];
export const CORE_DOC_KEYS = ['passport', 'ktp_foto'];

// Dokumen dianggap SUDAH bila staf mencentang di checklist ATAU ada berkas yang diunggah (staf/portal).
export const isDocDone = (b, key) => !!(b && b.documents && b.documents[key]) || !!(b && b.documentFiles && b.documentFiles[key] && b.documentFiles[key].url);

// docKey: 'all' | 'core' (paspor + KTP) | 'full' (semua 8) | salah satu key dokumen.  docState: 'done' | 'missing'.
export function docMatches(b, docKey, docState) {
  if (!docKey || docKey === 'all') return true;
  const wantDone = docState === 'done';
  if (docKey === 'core' || docKey === 'full') {
    const keys = docKey === 'core' ? CORE_DOC_KEYS : DOC_ITEMS.map((d) => d.key);
    const allDone = keys.every((k) => isDocDone(b, k));
    return wantDone ? allDone : !allDone;
  }
  return wantDone ? isDocDone(b, docKey) : !isDocDone(b, docKey);
}

export const isActiveBk = (b) => (b.status || 'active') === 'active';

// Ringkas kelengkapan paspor & KTP untuk satu grup booking (dipakai di baris daftar).
export function groupDocCounts(items) {
  const act = (items || []).filter(isActiveBk);
  return { n: act.length, passport: act.filter((b) => isDocDone(b, 'passport')).length, ktp: act.filter((b) => isDocDone(b, 'ktp_foto')).length };
}

const parseDay = (v) => {
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  return null;
};
const filled = (v) => v != null && String(v).trim() !== '' && String(v).trim() !== '-';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const nf = (n) => Number(n || 0).toLocaleString('id-ID');
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const rpShort = (n) => {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e9) return `Rp ${(v / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
  if (Math.abs(v) >= 1e6) return `Rp ${(v / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  return `Rp ${v.toLocaleString('id-ID')}`;
};
const fmtDay = (v) => {
  const t = parseDay(v); if (t == null) return '';
  const d = new Date(t); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
};

// ───────────────────────── Filter lanjutan ─────────────────────────
export function BookingsFilterBar({ isDark, styles, bookings, packagesList, packageFilter, setPackageFilter, docKey, setDocKey, docState, setDocState, statsOpen, setStatsOpen, resultPax, totalPax }) {
  const options = useMemo(() => {
    const cnt = new Map();
    bookings.forEach((b) => { if (b.packageId && isActiveBk(b)) cnt.set(b.packageId, (cnt.get(b.packageId) || 0) + 1); });
    const today = new Date().toISOString().slice(0, 10);
    const list = [];
    cnt.forEach((n, id) => {
      const p = packagesList.find((x) => x.id === id);
      const sample = bookings.find((b) => b.packageId === id);
      const name = (p && p.name) || (sample && sample.packageName) || id;
      const dep = (p && p.departureDate) || (sample && sample.departureDate) || '';
      list.push({ id, name, dep, n });
    });
    const up = list.filter((x) => !x.dep || String(x.dep) >= today).sort((a, b) => String(a.dep || '9').localeCompare(String(b.dep || '9')));
    const past = list.filter((x) => x.dep && String(x.dep) < today).sort((a, b) => String(b.dep).localeCompare(String(a.dep)));
    return { up, past };
  }, [bookings, packagesList]);

  const active = packageFilter !== 'all' || docKey !== 'all';
  const selCls = `${styles.inputBg} px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold focus:outline-none border`;
  const pill = (on) => `px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold transition-colors ${on ? 'bg-brand-600 text-white' : (isDark ? 'bg-slate-800 text-slate-400 hover:bg-slate-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200')}`;
  const opt = (x) => <option key={x.id} value={x.id}>{`${x.name}${x.dep ? ` · ${fmtDay(x.dep)}` : ''} · ${x.n} pax`}</option>;

  return (
    <div className={`${styles.cardBg} p-4 rounded-xl border flex flex-col lg:flex-row lg:flex-wrap lg:items-center gap-3`} data-testid="bk-adv-filters">
      <div className="flex items-center gap-1.5 min-w-0">
        <Package className={`w-3.5 h-3.5 shrink-0 ${styles.textSub}`} />
        <select aria-label="Filter paket" data-testid="bk-package-filter" value={packageFilter} onChange={(e) => setPackageFilter(e.target.value)} className={`${selCls} w-full lg:w-72 truncate`}>
          <option value="all">Semua paket</option>
          {options.up.length > 0 && <optgroup label="Belum berangkat">{options.up.map(opt)}</optgroup>}
          {options.past.length > 0 && <optgroup label="Sudah berangkat">{options.past.map(opt)}</optgroup>}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <FileCheck className={`w-3.5 h-3.5 shrink-0 ${styles.textSub}`} />
        <select aria-label="Filter dokumen" data-testid="bk-doc-filter" value={docKey} onChange={(e) => setDocKey(e.target.value)} className={`${selCls} w-44`}>
          <option value="all">Semua dokumen</option>
          <option value="core">Paspor + KTP</option>
          <option value="full">Kelengkapan penuh (8 dokumen)</option>
          <optgroup label="Per dokumen">{DOC_ITEMS.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}</optgroup>
        </select>
        {docKey !== 'all' && (
          <>
            <button type="button" data-testid="bk-doc-missing" aria-pressed={docState === 'missing'} onClick={() => setDocState('missing')} className={pill(docState === 'missing')}>Belum</button>
            <button type="button" data-testid="bk-doc-done" aria-pressed={docState === 'done'} onClick={() => setDocState('done')} className={pill(docState === 'done')}>Sudah</button>
          </>
        )}
      </div>
      {active && (
        <button type="button" data-testid="bk-reset-adv" onClick={() => { setPackageFilter('all'); setDocKey('all'); setDocState('missing'); }} className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold ${isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:bg-slate-100'}`}>
          <RotateCcw className="w-3 h-3" /> Reset
        </button>
      )}
      <div className="flex items-center gap-3 lg:ml-auto">
        {active && <span className={`text-[0.6875rem] ${styles.textSub}`} data-testid="bk-adv-count">{nf(resultPax)} dari {nf(totalPax)} pax cocok</span>}
        <button type="button" data-testid="bk-stats-toggle" aria-expanded={statsOpen} onClick={() => setStatsOpen(!statsOpen)} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.6875rem] font-semibold ${statsOpen ? 'bg-brand-600 text-white' : (isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200')}`}>
          <BarChart3 className="w-3.5 h-3.5" /> Statistik {statsOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────── Perhitungan statistik ─────────────────────────
export function computeInsights(bookings, packagesList, jamaahList) {
  const act = bookings.filter(isActiveBk);
  const jm = new Map(); jamaahList.forEach((j) => jm.set(j.id, j));
  const n = act.length;
  const groups = new Set(act.map((b) => b.groupBookingCode || b.bookingCode));

  const docs = DOC_ITEMS.map((d) => ({ ...d, done: act.filter((b) => isDocDone(b, d.key)).length, total: n }));
  const coreDone = act.filter((b) => CORE_DOC_KEYS.every((k) => isDocDone(b, k))).length;
  const anyDocRecorded = docs.some((d) => d.done > 0);

  let nik = 0, pno = 0, pexp = 0, birth = 0, allId = 0, passShort = 0, passExpired = 0, passChecked = 0;
  act.forEach((b) => {
    const j = jm.get(b.jamaahId) || {};
    const okNik = /^\d{16}$/.test(String(j.nik || '').replace(/\D/g, ''));
    const okNo = filled(j.passportNumber) || filled(b.passportNumber);
    const exp = parseDay(j.passportExpiry);
    const okBirth = parseDay(j.birthDate) != null;
    if (okNik) nik++; if (okNo) pno++; if (exp != null) pexp++; if (okBirth) birth++;
    if (okNik && okNo && exp != null && okBirth) allId++;
    const dep = parseDay(b.departureDate);
    if (exp != null && dep != null) {
      passChecked++;
      if (exp < dep) passExpired++;
      else if (exp - dep < 183 * 86400000) passShort++;
    }
  });
  const ident = [
    { key: 'nik', label: 'NIK (16 digit)', done: nik, total: n },
    { key: 'pno', label: 'Nomor paspor', done: pno, total: n },
    { key: 'pexp', label: 'Masa berlaku paspor', done: pexp, total: n },
    { key: 'birth', label: 'Tanggal lahir', done: birth, total: n },
  ];

  const pay = { lunas: 0, dp: 0, belum: 0 };
  act.forEach((b) => { if (b.paymentStatus === 'Full Payment') pay.lunas++; else if (b.paymentStatus === 'DP Paid') pay.dp++; else pay.belum++; });
  const totalAmount = act.reduce((a, b) => a + (Number(b.totalAmount) || 0), 0);
  const totalPaid = act.reduce((a, b) => a + (Number(b.totalPaid) || 0), 0);

  const byPkg = new Map();
  act.forEach((b) => { const k = b.packageId || b.packageName || '?'; const o = byPkg.get(k) || { id: b.packageId, name: b.packageName || '(tanpa paket)', pax: 0 }; o.pax++; byPkg.set(k, o); });
  const pkgs = [...byPkg.values()].map((o) => {
    const p = packagesList.find((x) => x.id === o.id) || {};
    const quota = Number(p.quotaTotal) || 0;
    return { ...o, quota, dep: p.departureDate || (act.find((b) => b.packageId === o.id) || {}).departureDate || '' };
  }).sort((a, b) => b.pax - a.pax);

  const byMonth = new Map();
  act.forEach((b) => {
    if (!b.createdAt) return; const t = new Date(b.createdAt); if (isNaN(t)) return;
    const w = new Date(t.getTime() + 7 * 3600000); const key = `${w.getUTCFullYear()}-${String(w.getUTCMonth() + 1).padStart(2, '0')}`;
    byMonth.set(key, (byMonth.get(key) || 0) + 1);
  });
  const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-9).map(([k, v]) => ({ key: k, label: `${MONTHS[+k.slice(5) - 1]} ${k.slice(2, 4)}`, pax: v }));

  return { n, groupCount: groups.size, docs, coreDone, anyDocRecorded, ident, allId, passShort, passExpired, passChecked, pay, totalAmount, totalPaid, pkgs, months };
}

// ───────────────────────── Elemen grafik ─────────────────────────
const VARS = (dark) => (dark
  ? { '--v-blue': '#338ced', '--v-good': '#0aac23', '--v-warn': '#fbb315', '--v-crit': '#dc3c3d', '--v-track': '#303030', '--v-grid': '#303030' }
  : { '--v-blue': '#257de0', '--v-good': '#0aac23', '--v-warn': '#fbb315', '--v-crit': '#dc3c3d', '--v-track': '#e7e7e7', '--v-grid': '#e7e7e7' });

function BarRow({ label, sub, value, total, valueText, color = 'var(--v-blue)', onClick, title, styles, testId, wide = false }) {
  const w = total > 0 ? Math.max(value > 0 ? 2 : 0, Math.min(100, (value / total) * 100)) : 0;
  const inner = (
    <>
      <span className={`${wide ? 'w-40 sm:w-72 line-clamp-2 leading-tight' : 'w-36 sm:w-44 truncate'} shrink-0 text-left text-xs ${styles.textTitle}`} title={title || label}>{label}{sub ? <span className={`ml-1 ${styles.textSub}`}>{sub}</span> : null}</span>
      <span className="relative h-2.5 flex-1 rounded-full" style={{ background: 'var(--v-track)' }} aria-hidden="true">
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${w}%`, background: color }} />
      </span>
      <span className={`w-24 shrink-0 text-right text-xs font-semibold tabular-nums ${styles.textTitle}`}>{valueText}</span>
    </>
  );
  const base = 'flex items-center gap-3 w-full py-1.5';
  return onClick
    ? <button type="button" data-testid={testId} onClick={onClick} title={title || label} className={`${base} rounded-md text-left hover:bg-brand-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500`}>{inner}</button>
    : <div data-testid={testId} className={base} title={title || label}>{inner}</div>;
}

function Card({ title, note, children, styles, testId, className = '' }) {
  return (
    <section data-testid={testId} className={`${styles.innerBg} border rounded-xl p-4 ${className}`}>
      <h4 className={`text-sm font-bold ${styles.textTitle}`}>{title}</h4>
      {note && <p className={`mt-0.5 mb-2 text-[0.6875rem] ${styles.textSub}`}>{note}</p>}
      <div className={note ? '' : 'mt-2'}>{children}</div>
    </section>
  );
}

function DataTable({ head, rows, styles }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr className={styles.textSub}>{head.map((h, i) => <th key={i} className={`py-1 pr-3 font-semibold ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className={`border-t ${styles.textTitle}`} style={{ borderColor: 'var(--v-grid)' }}>{r.map((c, j) => <td key={j} className={`py-1 pr-3 tabular-nums ${j ? 'text-right' : 'text-left'}`}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function Kpi({ label, value, sub, tone, onClick, styles, isDark, testId }) {
  const tones = { good: 'text-emerald-500', warn: 'text-amber-500', crit: 'text-rose-500', base: isDark ? 'text-white' : 'text-slate-900' };
  const cls = `text-left rounded-xl border px-4 py-3 ${styles.innerBg} ${onClick ? 'hover:border-brand-500 transition-colors' : ''}`;
  const body = (<><p className={`text-[0.6875rem] font-medium ${styles.textSub}`}>{label}</p><p className={`mt-0.5 text-xl font-bold tabular-nums ${tones[tone || 'base']}`}>{value}</p><p className={`mt-0.5 text-[0.6875rem] ${styles.textSub}`}>{sub}</p></>);
  return onClick ? <button type="button" data-testid={testId} onClick={onClick} className={cls}>{body}</button> : <div data-testid={testId} className={cls}>{body}</div>;
}

// ───────────────────────── Panel statistik ─────────────────────────
export function BookingsInsightsPanel({ isDark, styles, bookings, packagesList, jamaahList, onPickPackage, onPickDoc }) {
  const [asTable, setAsTable] = useState(false);
  const I = useMemo(() => computeInsights(bookings, packagesList, jamaahList), [bookings, packagesList, jamaahList]);
  const vars = VARS(isDark);
  const maxMonth = Math.max(1, ...I.months.map((m) => m.pax));
  const topPkgs = I.pkgs.slice(0, 8);
  const payTotal = I.pay.lunas + I.pay.dp + I.pay.belum;
  const seg = (v, c, k) => v > 0 && <div key={k} style={{ width: `${(v / payTotal) * 100}%`, background: c }} className="h-full first:rounded-l-full last:rounded-r-full" />;

  if (I.n === 0) {
    return <div style={vars} data-testid="bk-insights" className={`${styles.cardBg} border rounded-xl p-6 text-center text-xs ${styles.textSub}`}>Tidak ada booking aktif pada filter ini, jadi belum ada yang bisa dihitung.</div>;
  }

  return (
    <div style={vars} data-testid="bk-insights" className={`${styles.cardBg} border rounded-xl p-4 sm:p-5 space-y-4`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className={`text-base font-bold ${styles.textTitle}`}>Statistik booking</h3>
          <p className={`text-[0.6875rem] ${styles.textSub}`} data-testid="bk-insights-scope">{nf(I.n)} pax aktif dalam {nf(I.groupCount)} booking · mengikuti filter di atas · klik batang untuk menyaring daftar</p>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Bentuk tampilan">
          {[{ k: false, l: 'Grafik', I: BarChart3 }, { k: true, l: 'Tabel', I: Table2 }].map((t) => (
            <button key={t.l} type="button" data-testid={t.k ? 'bk-view-table' : 'bk-view-chart'} aria-pressed={asTable === t.k} onClick={() => setAsTable(t.k)} className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[0.6875rem] font-semibold ${asTable === t.k ? 'bg-brand-600 text-white' : (isDark ? 'bg-slate-800 text-slate-400 hover:bg-slate-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200')}`}><t.I className="w-3 h-3" /> {t.l}</button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Kpi testId="bk-kpi-core" label="Paspor & KTP lengkap" value={`${nf(I.coreDone)} / ${nf(I.n)}`} sub={`${pct(I.coreDone, I.n)}% pax · klik untuk lihat yang belum`} tone={pct(I.coreDone, I.n) >= 80 ? 'good' : pct(I.coreDone, I.n) >= 40 ? 'warn' : 'crit'} onClick={() => onPickDoc('core', 'missing')} styles={styles} isDark={isDark} />
        <Kpi testId="bk-kpi-ident" label="Data identitas lengkap" value={`${nf(I.allId)} / ${nf(I.n)}`} sub="NIK, nomor & masa berlaku paspor, tanggal lahir" tone={pct(I.allId, I.n) >= 80 ? 'good' : pct(I.allId, I.n) >= 40 ? 'warn' : 'crit'} styles={styles} isDark={isDark} />
        <Kpi testId="bk-kpi-passport" label="Paspor perlu dicek" value={nf(I.passShort + I.passExpired)} sub={I.passChecked > 0 ? `kurang dari 6 bulan saat berangkat (${nf(I.passExpired)} sudah kedaluwarsa) · dari ${nf(I.passChecked)} paspor terisi` : 'belum ada masa berlaku paspor yang terisi'} tone={I.passShort + I.passExpired > 0 ? 'warn' : 'good'} styles={styles} isDark={isDark} />
      </div>

      {!I.anyDocRecorded && (
        <div role="note" data-testid="bk-docs-empty" className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${isDark ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-amber-300 bg-amber-50 text-amber-800'}`}>
          <TriangleAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>Belum ada dokumen yang tercatat sama sekali untuk booking ini, jadi semua tampil "belum". Dokumen tercatat saat staf mencentang Checklist Dokumen di detail booking, atau saat jamaah/staf mengunggah berkas lewat Portal.</span>
        </div>
      )}

      {asTable ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4" data-testid="bk-insights-tables">
          <Card styles={styles} title="Dokumen persyaratan"><DataTable styles={styles} head={['Dokumen', 'Sudah', 'Belum', '%']} rows={I.docs.map((d) => [d.label, nf(d.done), nf(d.total - d.done), `${pct(d.done, d.total)}%`])} /></Card>
          <Card styles={styles} title="Kelengkapan data jamaah"><DataTable styles={styles} head={['Data', 'Terisi', 'Kosong', '%']} rows={I.ident.map((d) => [d.label, nf(d.done), nf(d.total - d.done), `${pct(d.done, d.total)}%`])} /></Card>
          <Card styles={styles} title="Status pembayaran"><DataTable styles={styles} head={['Status', 'Pax', '%']} rows={[['Lunas', nf(I.pay.lunas), `${pct(I.pay.lunas, payTotal)}%`], ['DP dibayar', nf(I.pay.dp), `${pct(I.pay.dp, payTotal)}%`], ['Belum bayar', nf(I.pay.belum), `${pct(I.pay.belum, payTotal)}%`]]} /></Card>
          <Card styles={styles} title="Pax per paket"><DataTable styles={styles} head={['Paket', 'Pax', 'Kuota']} rows={topPkgs.map((p) => [p.name, nf(p.pax), p.quota ? nf(p.quota) : '-'])} /></Card>
          <Card styles={styles} title="Booking masuk per bulan" className="lg:col-span-2"><DataTable styles={styles} head={['Bulan', 'Pax']} rows={I.months.map((m) => [m.label, nf(m.pax)])} /></Card>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card styles={styles} testId="bk-chart-docs" title="Dokumen persyaratan" note="Berapa pax yang dokumennya sudah masuk. Klik baris untuk melihat siapa yang belum.">
            {I.docs.map((d) => (
              <BarRow key={d.key} testId={`bk-doc-row-${d.key}`} styles={styles} label={d.label} value={d.done} total={d.total} color="var(--v-good)" valueText={`${nf(d.done)} / ${nf(d.total)} · ${pct(d.done, d.total)}%`} title={`${d.long}: ${nf(d.done)} sudah, ${nf(d.total - d.done)} belum`} onClick={() => onPickDoc(d.key, 'missing')} />
            ))}
          </Card>
          <Card styles={styles} testId="bk-chart-ident" title="Kelengkapan data jamaah" note="Data identitas yang sudah diisi di profil jamaah.">
            {I.ident.map((d) => (
              <BarRow key={d.key} testId={`bk-ident-row-${d.key}`} styles={styles} label={d.label} value={d.done} total={d.total} color="var(--v-blue)" valueText={`${nf(d.done)} / ${nf(d.total)} · ${pct(d.done, d.total)}%`} title={`${d.label}: ${nf(d.done)} terisi, ${nf(d.total - d.done)} kosong`} />
            ))}
          </Card>
          <Card styles={styles} testId="bk-chart-pay" title="Status pembayaran" note={`Terbayar ${rpShort(I.totalPaid)} dari tagihan ${rpShort(I.totalAmount)} (${pct(I.totalPaid, I.totalAmount)}%).`}>
            <div className="flex h-3.5 w-full gap-0.5 overflow-hidden rounded-full" style={{ background: 'var(--v-track)' }} role="img" aria-label={`Lunas ${I.pay.lunas}, DP dibayar ${I.pay.dp}, belum bayar ${I.pay.belum}`}>
              {seg(I.pay.lunas, 'var(--v-good)', 'l')}{seg(I.pay.dp, 'var(--v-warn)', 'd')}{seg(I.pay.belum, 'var(--v-crit)', 'b')}
            </div>
            <ul className="mt-3 space-y-1.5">
              {[{ l: 'Lunas', v: I.pay.lunas, c: 'var(--v-good)' }, { l: 'DP dibayar', v: I.pay.dp, c: 'var(--v-warn)' }, { l: 'Belum bayar', v: I.pay.belum, c: 'var(--v-crit)' }].map((x) => (
                <li key={x.l} className="flex items-center gap-2 text-xs">
                  <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: x.c }} aria-hidden="true" />
                  <span className={styles.textTitle}>{x.l}</span>
                  <span className={`ml-auto font-semibold tabular-nums ${styles.textTitle}`}>{nf(x.v)} pax · {pct(x.v, payTotal)}%</span>
                </li>
              ))}
            </ul>
          </Card>
          <Card styles={styles} testId="bk-chart-pkg" title="Pax per paket" note={`Batang abu-abu = kuota paket. ${I.pkgs.length > 8 ? `Menampilkan 8 teratas dari ${I.pkgs.length} paket.` : 'Klik batang untuk menyaring paket.'}`}>
            {topPkgs.map((p) => (
              <BarRow key={p.id || p.name} wide testId={`bk-pkg-row`} styles={styles} label={p.name} value={p.pax} total={p.quota || Math.max(...topPkgs.map((x) => x.pax))} color="var(--v-blue)" valueText={p.quota ? `${nf(p.pax)} / ${nf(p.quota)}` : `${nf(p.pax)} pax`} title={`${p.name}${p.dep ? ` · berangkat ${fmtDay(p.dep)}` : ''}: ${nf(p.pax)} pax${p.quota ? ` dari kuota ${nf(p.quota)}` : ''}`} onClick={p.id ? () => onPickPackage(p.id) : undefined} />
            ))}
          </Card>
          <Card styles={styles} testId="bk-chart-month" title="Booking masuk per bulan" note="Jumlah pax menurut bulan booking dibuat." className="lg:col-span-2">
            <div className="flex items-end gap-2 sm:gap-4 h-40 border-b" style={{ borderColor: 'var(--v-grid)' }} role="img" aria-label={`Booking masuk per bulan: ${I.months.map((m) => `${m.label} ${m.pax}`).join(', ')}`}>
              {I.months.map((m) => (
                <div key={m.key} className="flex-1 flex flex-col items-center justify-end h-full min-w-0" title={`${m.label}: ${nf(m.pax)} pax`}>
                  <span className={`mb-1 text-[0.6875rem] font-semibold tabular-nums ${styles.textTitle}`}>{nf(m.pax)}</span>
                  <div className="w-full max-w-[24px] rounded-t" style={{ height: `${Math.max(2, (m.pax / maxMonth) * 100)}%`, maxHeight: 'calc(100% - 22px)', background: 'var(--v-blue)' }} />
                </div>
              ))}
            </div>
            <div className="flex gap-2 sm:gap-4 mt-1.5">{I.months.map((m) => <span key={m.key} className={`flex-1 text-center text-[0.6875rem] ${styles.textSub}`}>{m.label}</span>)}</div>
          </Card>
        </div>
      )}
    </div>
  );
}
