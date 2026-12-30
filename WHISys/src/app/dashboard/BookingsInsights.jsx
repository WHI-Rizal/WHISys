'use client';
// Tab Booking: filter lanjutan (paket + dokumen), panel statistik bergaya "Laporan" dan paginasi daftar.
// Semua angka dihitung dari data yang SUDAH dimuat BookingsModule (booking, paket, jamaah):
// fitur ini tidak menambah pembacaan Firestore sama sekali. Grafik = SVG/CSS murni (tanpa pustaka).
import React, { useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  BarChart3, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, ChevronUp, CreditCard, FileCheck, Info,
  LayoutGrid, Package, RotateCcw, Search, X, Sparkles, Table2, TriangleAlert,
} from 'lucide-react';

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

// ───────────────────────── util ─────────────────────────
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
const niceMax = (v) => { if (v <= 4) return 4; const p = Math.pow(10, Math.floor(Math.log10(v))); const f = v / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };

// Palet mengikuti Laporan CRM WHI: oranye merek untuk volume, hijau untuk "sudah/lengkap", status semantik untuk pembayaran.
const palette = (dark) => ({
  brand: '#ea580c', good: dark ? '#10b981' : '#059669', warn: '#f59e0b', crit: dark ? '#f43f5e' : '#e11d48',
  track: dark ? '#243044' : '#e8ecf2', grid: dark ? '#243044' : '#e8ecf2', axis: dark ? '#8b98ab' : '#8592a6',
});

// ───────────────────────── perhitungan ─────────────────────────
export function computeInsights(bookings, packagesList, jamaahList) {
  const act = bookings.filter(isActiveBk);
  const jm = new Map(); jamaahList.forEach((j) => jm.set(j.id, j));
  const n = act.length;
  const groups = new Set(act.map((b) => b.groupBookingCode || b.bookingCode));

  const docs = DOC_ITEMS.map((d) => ({ ...d, done: act.filter((b) => isDocDone(b, d.key)).length, total: n }));
  const coreDone = act.filter((b) => CORE_DOC_KEYS.every((k) => isDocDone(b, k))).length;
  const anyDocRecorded = docs.some((d) => d.done > 0);
  const nDocsHist = Array.from({ length: DOC_ITEMS.length + 1 }, () => 0);
  act.forEach((b) => { nDocsHist[DOC_ITEMS.filter((d) => isDocDone(b, d.key)).length]++; });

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
  act.forEach((b) => {
    const k = b.packageId || b.packageName || '?';
    const o = byPkg.get(k) || { id: b.packageId, name: b.packageName || '(tanpa paket)', pax: 0, lunas: 0, dp: 0, belum: 0 };
    o.pax++; if (b.paymentStatus === 'Full Payment') o.lunas++; else if (b.paymentStatus === 'DP Paid') o.dp++; else o.belum++;
    byPkg.set(k, o);
  });
  const pkgs = [...byPkg.values()].map((o) => {
    const p = packagesList.find((x) => x.id === o.id) || {};
    return { ...o, quota: Number(p.quotaTotal) || 0, dep: p.departureDate || (act.find((b) => b.packageId === o.id) || {}).departureDate || '' };
  }).sort((a, b) => b.pax - a.pax);

  const byMonth = new Map();
  act.forEach((b) => {
    if (!b.createdAt) return; const t = new Date(b.createdAt); if (isNaN(t)) return;
    const w = new Date(t.getTime() + 7 * 3600000); const key = `${w.getUTCFullYear()}-${String(w.getUTCMonth() + 1).padStart(2, '0')}`;
    byMonth.set(key, (byMonth.get(key) || 0) + 1);
  });
  const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-9).map(([k, v]) => ({ key: k, label: `${MONTHS[+k.slice(5) - 1]} ${k.slice(2, 4)}`, pax: v }));

  return { n, groupCount: groups.size, docs, coreDone, anyDocRecorded, nDocsHist, ident, allId, passShort, passExpired, passChecked, pay, totalAmount, totalPaid, pkgs, months };
}

// Kalimat "Yang perlu Anda ketahui" — dibuat otomatis dari angka di atas.
export function buildNotes(I) {
  const notes = [];
  if (!I.anyDocRecorded) notes.push({ tone: 'warn', text: 'Belum ada dokumen yang tercatat untuk booking ini, jadi semua tampil "belum". Dokumen tercatat saat staf mencentang Checklist Dokumen di detail booking, atau saat jamaah/staf mengunggah berkas lewat Portal.' });
  else notes.push({ tone: pct(I.coreDone, I.n) >= 80 ? 'ok' : 'warn', text: `Paspor & KTP baru lengkap untuk ${nf(I.coreDone)} dari ${nf(I.n)} pax (${pct(I.coreDone, I.n)}%).` });
  const pc = I.passShort + I.passExpired;
  if (pc > 0) notes.push({ tone: 'warn', text: `${nf(pc)} paspor berlaku kurang dari 6 bulan saat berangkat${I.passExpired ? ` (${nf(I.passExpired)} sudah kedaluwarsa)` : ''}. Perlu diperpanjang sebelum pengurusan visa.` });
  else if (I.passChecked > 0) notes.push({ tone: 'ok', text: `Semua ${nf(I.passChecked)} paspor yang terisi masih berlaku lebih dari 6 bulan saat berangkat.` });
  if (I.pay.belum > 0) notes.push({ tone: 'warn', text: `${nf(I.pay.belum)} pax (${pct(I.pay.belum, I.n)}%) belum membayar sama sekali.` });
  else notes.push({ tone: 'ok', text: `Semua pax sudah membayar minimal DP; ${pct(I.pay.lunas, I.n)}% sudah lunas.` });
  const now = Date.now();
  const full = I.pkgs.filter((p) => p.quota > 0 && p.pax / p.quota >= 0.9);
  if (full.length) notes.push({ tone: 'info', text: `${full.length === 1 ? 'Paket' : `${full.length} paket`} hampir penuh: ${full.slice(0, 2).map((p) => `${p.name} (${nf(p.pax)}/${nf(p.quota)})`).join('; ')}${full.length > 2 ? ' dan lainnya' : ''}.` });
  const slow = I.pkgs.filter((p) => { const d = parseDay(p.dep); return p.quota > 0 && d != null && d > now && d - now < 60 * 86400000 && p.pax / p.quota < 0.5; });
  if (slow.length) notes.push({ tone: 'warn', text: `Berangkat kurang dari 60 hari tetapi baru terisi di bawah 50%: ${slow.slice(0, 2).map((p) => `${p.name} (${nf(p.pax)}/${nf(p.quota)})`).join('; ')}${slow.length > 2 ? ' dan lainnya' : ''}.` });
  const nikRow = I.ident[0]; if (nikRow.total > 0 && pct(nikRow.done, nikRow.total) < 50) notes.push({ tone: 'info', text: `NIK baru terisi ${pct(nikRow.done, nikRow.total)}% di profil jamaah. NIK diperlukan untuk manifest dan visa.` });
  return notes;
}

// ───────────────────────── tooltip bersama ─────────────────────────
function useTip() {
  const ref = useRef(null); const [tip, setTip] = useState(null);
  const place = (cx, cy, data) => { const el = ref.current; if (!el) return; const o = el.getBoundingClientRect(); setTip({ data, x: cx - o.left, y: cy - o.top, w: o.width }); };
  const bind = (data) => ({
    onPointerEnter: (e) => place(e.clientX, e.clientY, data), onPointerMove: (e) => place(e.clientX, e.clientY, data), onPointerLeave: () => setTip(null),
    onFocus: (e) => { const r = e.currentTarget.getBoundingClientRect(); place(r.left + r.width / 2, r.top + r.height / 2, data); }, onBlur: () => setTip(null),
  });
  return { ref, bind, tip };
}
function TipBox({ tip, dark }) {
  if (!tip) return null;
  const right = tip.x > tip.w * 0.55; const d = tip.data;
  return (
    <div role="status" data-testid="bk-tip" className={`pointer-events-none absolute z-40 w-max min-w-[170px] max-w-[250px] rounded-xl border px-3 py-2.5 text-xs shadow-xl ${dark ? 'border-slate-700 bg-slate-900/95 text-slate-100' : 'border-orange-100 bg-white/95 text-slate-800'}`}
      style={{ left: tip.x, top: Math.max(tip.y, 28), transform: `translate(${right ? 'calc(-100% - 14px)' : '14px'}, -50%)` }}>
      <div className="font-semibold leading-tight">{d.title}</div>
      {d.subtitle && <div className="mt-0.5 text-[0.6875rem] opacity-70">{d.subtitle}</div>}
      {d.rows && <div className="mt-1.5 space-y-1">{d.rows.map((r, i) => (
        <div key={i} className="flex items-baseline justify-between gap-4">
          <span className="inline-flex items-center gap-1.5 opacity-80">{r.color && <span className="inline-block h-2 w-2 rounded-full" style={{ background: r.color }} />}{r.label}</span>
          <span className="font-semibold tabular-nums">{r.value}</span>
        </div>))}</div>}
      {d.foot && <div className="mt-1.5 pt-1.5 text-[0.6875rem] opacity-70" style={{ borderTop: `1px solid ${dark ? '#334155' : '#f1f5f9'}` }}>{d.foot}</div>}
    </div>
  );
}

// ───────────────────────── elemen grafik ─────────────────────────
function Card({ title, note, right, children, styles, isDark, testId, className = '' }) {
  const { ref, bind, tip } = useTip();
  return (
    <section ref={ref} data-testid={testId} className={`relative rounded-2xl border p-4 sm:p-5 ${isDark ? 'bg-slate-900/60 border-slate-800' : 'bg-white border-slate-200 shadow-sm'} ${className}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><h4 className={`text-sm font-bold ${styles.textTitle}`}>{title}</h4>{note && <p className={`mt-0.5 text-[0.6875rem] leading-snug ${styles.textSub}`}>{note}</p>}</div>
        {right}
      </div>
      <div className="mt-3">{typeof children === 'function' ? children({ bind }) : children}</div>
      <TipBox tip={tip} dark={isDark} />
    </section>
  );
}

function Rows({ items, c, styles, bind, wide = false }) {
  return items.map((it) => {
    const w = it.total > 0 ? Math.max(it.value > 0 ? 2 : 0, Math.min(100, (it.value / it.total) * 100)) : 0;
    const inner = (
      <>
        <span className={`${wide ? 'w-40 sm:w-64 line-clamp-2' : 'w-32 sm:w-44 truncate'} shrink-0 text-left text-xs leading-tight ${styles.textTitle}`}>
          {it.label}{it.sub ? <span className={`block text-[0.6875rem] ${styles.textSub}`}>{it.sub}</span> : null}
        </span>
        <span className="relative h-2.5 flex-1 rounded-full" style={{ background: c.track }} aria-hidden="true">
          <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${w}%`, background: it.color || c.brand }} />
        </span>
        <span className={`w-28 shrink-0 text-right text-xs font-semibold tabular-nums ${styles.textTitle}`}>{it.valueText}</span>
      </>
    );
    const base = 'flex items-center gap-3 w-full py-1.5 px-1 rounded-lg';
    const tipData = it.tip ? bind(it.tip) : {};
    return it.onClick
      ? <button key={it.key} type="button" data-testid={it.testId} onClick={it.onClick} {...tipData} className={`${base} text-left hover:bg-orange-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-500`}>{inner}</button>
      : <div key={it.key} data-testid={it.testId} {...tipData} className={base}>{inner}</div>;
  });
}

// Cincin persentase (seperti pada kartu utama Laporan WHI)
function Ring({ value, total, color, size = 150, thickness = 15, label, sub, c, styles }) {
  const r = (size - thickness) / 2; const C = 2 * Math.PI * r; const f = total > 0 ? Math.min(1, value / total) : 0;
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }} role="img" aria-label={`${label}: ${pct(value, total)}%`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={c.track} strokeWidth={thickness} />
        {f > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={thickness} strokeLinecap="round" strokeDasharray={`${f * C} ${C}`} />}
      </svg>
      <div className="absolute text-center leading-tight">
        <div className={`text-3xl font-extrabold tabular-nums ${styles.textTitle}`}>{pct(value, total)}<span className={`text-base font-semibold ${styles.textSub}`}>%</span></div>
        {sub && <div className={`mt-0.5 text-[0.6875rem] ${styles.textSub}`}>{sub}</div>}
      </div>
    </div>
  );
}

// Donat bersegmen (status pembayaran)
function Donut({ parts, total, size = 150, thickness = 18, centerTop, centerSub, c, styles, bind }) {
  const r = (size - thickness) / 2; const C = 2 * Math.PI * r; let acc = 0;
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" role="img" aria-label={parts.map((p) => `${p.label} ${p.n}`).join(', ')}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={c.track} strokeWidth={thickness} />
        {parts.filter((p) => p.n > 0).map((p) => { const len = (p.n / total) * C; const off = acc; acc += len; return (
          <circle key={p.key} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={p.color} strokeWidth={thickness} strokeDasharray={`${Math.max(0, len - 3)} ${C}`} strokeDashoffset={-off} {...bind({ title: p.label, rows: [{ color: p.color, label: 'Pax', value: nf(p.n) }, { label: 'Porsi', value: `${pct(p.n, total)}%` }] })} />
        ); })}
      </svg>
      <div className="pointer-events-none absolute text-center leading-tight">
        <div className={`text-3xl font-extrabold tabular-nums ${styles.textTitle}`}>{centerTop}</div>
        <div className={`text-[0.6875rem] ${styles.textSub}`}>{centerSub}</div>
      </div>
    </div>
  );
}

// Kolom dengan garis bantu + tooltip
function Columns({ items, c, styles, bind, height = 168, color, unit = 'pax' }) {
  const max = niceMax(Math.max(1, ...items.map((i) => i.value))); const ticks = [0, max / 2, max];
  return (
    <div>
      <div className="relative flex" style={{ height }}>
        <div className="relative w-8 shrink-0">{ticks.map((t) => <span key={t} className="absolute right-1 text-[0.625rem] tabular-nums" style={{ bottom: `calc(${(t / max) * 100}% - 6px)`, color: c.axis }}>{nf(Math.round(t))}</span>)}</div>
        <div className="relative flex-1">
          {ticks.map((t) => <div key={t} className="absolute inset-x-0" style={{ bottom: `${(t / max) * 100}%`, borderTop: `1px solid ${c.grid}` }} />)}
          <div className="absolute inset-0 flex items-end justify-around gap-1 px-1 sm:gap-3">
            {items.map((it) => (
              <div key={it.key} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end" {...bind({ title: it.title || it.label, rows: [{ color: it.color || color || c.brand, label: it.rowLabel || 'Jumlah', value: `${nf(it.value)} ${unit}` }], foot: it.foot })}>
                <span className={`mb-0.5 text-[0.6875rem] font-semibold tabular-nums ${styles.textTitle}`}>{nf(it.value)}</span>
                <div className="w-full max-w-[24px] rounded-t-md" style={{ height: `${(it.value / max) * 100}%`, minHeight: it.value > 0 ? 3 : 0, maxHeight: 'calc(100% - 18px)', background: it.color || color || c.brand }} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-1.5 flex pl-8">{items.map((it) => <span key={it.key} className={`flex-1 truncate text-center text-[0.6875rem] ${styles.textSub}`}>{it.label}</span>)}</div>
    </div>
  );
}

function SplitBar({ parts, total, c, bind }) {
  return (
    <div className="flex h-4 w-full gap-0.5 overflow-hidden rounded-full" style={{ background: c.track }} role="img" aria-label={parts.map((p) => `${p.label} ${p.n}`).join(', ')}>
      {parts.filter((p) => p.n > 0).map((p) => <div key={p.key} style={{ width: `${(p.n / total) * 100}%`, background: p.color }} {...bind({ title: p.label, rows: [{ color: p.color, label: 'Jumlah', value: nf(p.n) }, { label: 'Porsi', value: `${pct(p.n, total)}%` }] })} />)}
    </div>
  );
}

function StatTile({ label, value, sub, tone, onClick, styles, isDark, testId }) {
  const tones = { good: 'text-emerald-500', warn: 'text-amber-500', crit: 'text-rose-500', brand: 'text-orange-600', base: isDark ? 'text-white' : 'text-slate-900' };
  const cls = `text-left rounded-xl border px-3.5 py-3 ${isDark ? 'bg-slate-950/50 border-slate-800' : 'bg-slate-50/70 border-slate-200'} ${onClick ? 'hover:border-orange-400 transition-colors' : ''}`;
  const body = (<><p className={`text-[0.6875rem] font-medium ${styles.textSub}`}>{label}</p><p className={`mt-0.5 text-lg font-bold tabular-nums ${tones[tone || 'base']}`}>{value}</p>{sub && <p className={`mt-0.5 text-[0.6875rem] leading-snug ${styles.textSub}`}>{sub}</p>}</>);
  return onClick ? <button type="button" data-testid={testId} onClick={onClick} className={cls}>{body}</button> : <div data-testid={testId} className={cls}>{body}</div>;
}

function DataTable({ head, rows, styles, c }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr className={styles.textSub}>{head.map((h, i) => <th key={i} className={`py-1 pr-3 font-semibold ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className={styles.textTitle} style={{ borderTop: `1px solid ${c.grid}` }}>{r.map((x, j) => <td key={j} className={`py-1 pr-3 tabular-nums ${j ? 'text-right' : 'text-left'}`}>{x}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

// ───────────────────────── Filter lanjutan ─────────────────────────
// Modal pilih paket ada di berkas terpisah dan baru diunduh saat dibuka (atau saat tombol disorot/difokus).
const loadPackageModal = () => import('./BookingsPackageModal');
const BookingsPackageModal = dynamic(loadPackageModal, { ssr: false });
function Seg({ icon: Icon, label, children, isDark }) {
  return (
    <div className={`flex min-w-0 items-stretch overflow-hidden rounded-xl border ${isDark ? 'border-slate-800 bg-slate-950' : 'border-slate-200 bg-white'}`}>
      <span className={`flex shrink-0 items-center gap-1.5 px-2.5 text-[0.6875rem] font-medium ${isDark ? 'bg-slate-900 text-slate-400' : 'bg-slate-50 text-slate-500'}`}><Icon className="h-3.5 w-3.5" />{label}</span>
      <div className="flex min-w-0 items-center gap-1 px-1.5 py-1">{children}</div>
    </div>
  );
}

export function BookingsFilterBar({ isDark, styles, bookings, packagesList, packageFilter, setPackageFilter, docKey, setDocKey, docState, setDocState, statsOpen, setStatsOpen, resultPax, totalPax }) {
  const [pkgOpen, setPkgOpen] = useState(false);
  const pkgLabel = useMemo(() => {
    if (packageFilter === 'all') return null;
    const p = packagesList.find((x) => x.id === packageFilter); const sample = bookings.find((b) => b.packageId === packageFilter);
    return { name: (p && p.name) || (sample && sample.packageName) || packageFilter, dep: (p && p.departureDate) || (sample && sample.departureDate) || '' };
  }, [bookings, packagesList, packageFilter]);

  const active = packageFilter !== 'all' || docKey !== 'all';
  const sel = `min-w-0 bg-transparent px-1.5 py-1 text-xs font-semibold focus:outline-none ${isDark ? 'text-slate-100' : 'text-slate-800'}`;
  const pill = (on) => `rounded-lg px-2.5 py-1 text-[0.6875rem] font-semibold transition-colors ${on ? 'bg-orange-600 text-white' : (isDark ? 'text-slate-400 hover:bg-slate-800' : 'text-slate-500 hover:bg-slate-100')}`;

  return (
    <div className={`${styles.cardBg} rounded-2xl border p-3 sm:p-4`} data-testid="bk-adv-filters">
      <div className="flex flex-col gap-2.5 lg:flex-row lg:flex-wrap lg:items-center">
        <Seg icon={Package} label="Paket" isDark={isDark}>
          <button type="button" data-testid="bk-package-filter" data-value={packageFilter} aria-haspopup="dialog" aria-label="Pilih paket" onClick={() => setPkgOpen(true)} onMouseEnter={loadPackageModal} onFocus={loadPackageModal}
            className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left text-xs font-semibold lg:w-72 ${isDark ? 'text-slate-100 hover:bg-slate-800' : 'text-slate-800 hover:bg-slate-50'}`}>
            <span className="min-w-0 flex-1 truncate">{pkgLabel ? `${pkgLabel.name}${pkgLabel.dep ? ` · ${fmtDay(pkgLabel.dep)}` : ''}` : 'Semua paket'}</span>
            <Search className="h-3.5 w-3.5 shrink-0 opacity-60" />
          </button>
          {pkgLabel && <button type="button" data-testid="bk-package-clear" aria-label="Hapus filter paket" onClick={() => setPackageFilter('all')} className={`rounded-md p-1 ${isDark ? 'text-slate-400 hover:bg-slate-800' : 'text-slate-500 hover:bg-slate-100'}`}><X className="h-3.5 w-3.5" /></button>}
        </Seg>
        <Seg icon={FileCheck} label="Dokumen" isDark={isDark}>
          <select aria-label="Filter dokumen" data-testid="bk-doc-filter" value={docKey} onChange={(e) => setDocKey(e.target.value)} className={`${sel} w-44`}>
            <option value="all">Semua dokumen</option>
            <option value="core">Paspor + KTP</option>
            <option value="full">Kelengkapan penuh (8 dokumen)</option>
            <optgroup label="Per dokumen">{DOC_ITEMS.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}</optgroup>
          </select>
          {docKey !== 'all' && (
            <span className="flex items-center gap-0.5" role="group" aria-label="Status dokumen">
              <button type="button" data-testid="bk-doc-missing" aria-pressed={docState === 'missing'} onClick={() => setDocState('missing')} className={pill(docState === 'missing')}>Belum</button>
              <button type="button" data-testid="bk-doc-done" aria-pressed={docState === 'done'} onClick={() => setDocState('done')} className={pill(docState === 'done')}>Sudah</button>
            </span>
          )}
        </Seg>
        {active && (
          <button type="button" data-testid="bk-reset-adv" onClick={() => { setPackageFilter('all'); setDocKey('all'); setDocState('missing'); }} className={`flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[0.6875rem] font-semibold ${isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:bg-slate-100'}`}>
            <RotateCcw className="h-3 w-3" /> Reset
          </button>
        )}
        <div className="flex items-center gap-3 lg:ml-auto">
          {active && <span className={`text-[0.6875rem] ${styles.textSub}`} data-testid="bk-adv-count">{nf(resultPax)} dari {nf(totalPax)} pax cocok</span>}
          <button type="button" data-testid="bk-stats-toggle" aria-expanded={statsOpen} onClick={() => setStatsOpen(!statsOpen)} className={`flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold shadow-sm ${statsOpen ? 'bg-orange-600 text-white' : (isDark ? 'bg-slate-800 text-slate-200 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200')}`}>
            <BarChart3 className="h-3.5 w-3.5" /> Statistik {statsOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        </div>
      </div>
      {pkgOpen && <BookingsPackageModal isDark={isDark} styles={styles} bookings={bookings} packagesList={packagesList} value={packageFilter} onPick={setPackageFilter} onClose={() => setPkgOpen(false)} />}
    </div>
  );
}

// ───────────────────────── Panel statistik ─────────────────────────
const TABS = [
  { key: 'ringkasan', label: 'Ringkasan', icon: LayoutGrid },
  { key: 'dokumen', label: 'Dokumen', icon: FileCheck },
  { key: 'pembayaran', label: 'Pembayaran', icon: CreditCard },
  { key: 'paket', label: 'Paket', icon: Package },
];

export function BookingsInsightsPanel({ isDark, styles, bookings, packagesList, jamaahList, onPickPackage, onPickDoc }) {
  const [tab, setTab] = useState('ringkasan');
  const [asTable, setAsTable] = useState(false);
  const I = useMemo(() => computeInsights(bookings, packagesList, jamaahList), [bookings, packagesList, jamaahList]);
  const notes = useMemo(() => buildNotes(I), [I]);
  const c = palette(isDark);
  const shell = `${styles.cardBg} border rounded-2xl p-3 sm:p-5 space-y-4`;

  if (I.n === 0) return <div data-testid="bk-insights" className={`${shell} text-center text-xs ${styles.textSub}`}>Tidak ada booking aktif pada filter ini, jadi belum ada yang bisa dihitung.</div>;

  const payTotal = I.pay.lunas + I.pay.dp + I.pay.belum;
  const payParts = [{ key: 'l', label: 'Lunas', n: I.pay.lunas, color: c.good }, { key: 'd', label: 'DP dibayar', n: I.pay.dp, color: c.warn }, { key: 'b', label: 'Belum bayar', n: I.pay.belum, color: c.crit }];
  const tone = (p) => (p >= 80 ? c.good : p >= 40 ? c.warn : c.crit);
  const noteIcon = { ok: <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />, warn: <TriangleAlert className="h-4 w-4 shrink-0 text-amber-500" />, info: <Info className="h-4 w-4 shrink-0 text-sky-500" /> };
  const tabBtn = (t) => (
    <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} data-testid={`bk-tab-${t.key}`} onClick={() => setTab(t.key)}
      className={`flex shrink-0 items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors ${tab === t.key ? (isDark ? 'border-orange-500/40 bg-orange-500/10 text-orange-300' : 'border-orange-200 bg-orange-50 text-orange-700') : `border-transparent ${styles.textSub} ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'}`}`}>
      <t.icon className="h-3.5 w-3.5" /> {t.label}
    </button>
  );

  const docRows = I.docs.map((d) => ({ key: d.key, testId: `bk-doc-row-${d.key}`, label: d.label, value: d.done, total: d.total, color: c.good, valueText: `${nf(d.done)} / ${nf(d.total)} · ${pct(d.done, d.total)}%`, onClick: () => onPickDoc(d.key, 'missing'),
    tip: { title: d.long, rows: [{ color: c.good, label: 'Sudah', value: nf(d.done) }, { label: 'Belum', value: nf(d.total - d.done) }], foot: 'Klik untuk menampilkan yang belum' } }));
  const identRows = I.ident.map((d) => ({ key: d.key, testId: `bk-ident-row-${d.key}`, label: d.label, value: d.done, total: d.total, color: c.good, valueText: `${nf(d.done)} / ${nf(d.total)} · ${pct(d.done, d.total)}%`, tip: { title: d.label, rows: [{ color: c.good, label: 'Terisi', value: nf(d.done) }, { label: 'Kosong', value: nf(d.total - d.done) }] } }));
  const topPkgs = I.pkgs.slice(0, 10);
  const maxPax = Math.max(1, ...topPkgs.map((x) => x.pax));
  const pkgRows = topPkgs.map((p) => { const f = p.quota ? p.pax / p.quota : 0; return ({
    key: p.id || p.name, testId: 'bk-pkg-row', label: p.name, sub: p.dep ? `berangkat ${fmtDay(p.dep)}` : '', value: p.pax, total: p.quota || maxPax, color: f >= 1 ? c.crit : f >= 0.9 ? c.warn : c.brand,
    valueText: p.quota ? `${nf(p.pax)} / ${nf(p.quota)}` : `${nf(p.pax)} pax`, onClick: p.id ? () => onPickPackage(p.id) : undefined,
    tip: { title: p.name, subtitle: p.dep ? `Berangkat ${fmtDay(p.dep)}` : undefined, rows: [{ color: c.brand, label: 'Pax', value: nf(p.pax) }, ...(p.quota ? [{ label: 'Kuota', value: nf(p.quota) }, { label: 'Terisi', value: `${pct(p.pax, p.quota)}%` }] : [])], foot: p.id ? 'Klik untuk menyaring paket ini' : undefined } }); });

  const monthItems = I.months.map((m) => ({ key: m.key, label: m.label, value: m.pax, title: m.label, rowLabel: 'Booking masuk' }));
  const nDocItems = I.nDocsHist.map((v, i) => ({ key: 'n' + i, label: String(i), value: v, title: `${i} dokumen lengkap`, rowLabel: 'Pax', color: i === 0 ? c.crit : i < 3 ? c.warn : c.good }));

  return (
    <div data-testid="bk-insights" className={shell}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className={`text-base font-bold ${styles.textTitle}`}>Statistik booking</h3>
          <p className={`text-[0.6875rem] ${styles.textSub}`} data-testid="bk-insights-scope">{nf(I.n)} pax aktif dalam {nf(I.groupCount)} booking · mengikuti filter di atas · klik batang untuk menyaring daftar</p>
        </div>
        <button type="button" data-testid={asTable ? 'bk-view-chart' : 'bk-view-table'} aria-pressed={asTable} onClick={() => setAsTable(!asTable)} className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[0.6875rem] font-semibold ${isDark ? 'border-slate-700 text-slate-300 hover:bg-slate-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
          {asTable ? <><BarChart3 className="h-3.5 w-3.5" /> Lihat grafik</> : <><Table2 className="h-3.5 w-3.5" /> Lihat tabel</>}
        </button>
      </div>

      {!I.anyDocRecorded && (
        <div role="note" data-testid="bk-docs-empty" className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${isDark ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-amber-300 bg-amber-50 text-amber-800'}`}>
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Belum ada dokumen yang tercatat sama sekali untuk booking ini, jadi semua tampil "belum". Dokumen tercatat saat staf mencentang Checklist Dokumen di detail booking, atau saat jamaah/staf mengunggah berkas lewat Portal.</span>
        </div>
      )}

      {asTable ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="bk-insights-tables">
          <Card isDark={isDark} styles={styles} title="Dokumen persyaratan"><DataTable c={c} styles={styles} head={['Dokumen', 'Sudah', 'Belum', '%']} rows={I.docs.map((d) => [d.label, nf(d.done), nf(d.total - d.done), `${pct(d.done, d.total)}%`])} /></Card>
          <Card isDark={isDark} styles={styles} title="Kelengkapan data jamaah"><DataTable c={c} styles={styles} head={['Data', 'Terisi', 'Kosong', '%']} rows={I.ident.map((d) => [d.label, nf(d.done), nf(d.total - d.done), `${pct(d.done, d.total)}%`])} /></Card>
          <Card isDark={isDark} styles={styles} title="Status pembayaran"><DataTable c={c} styles={styles} head={['Status', 'Pax', '%']} rows={payParts.map((p) => [p.label, nf(p.n), `${pct(p.n, payTotal)}%`])} /></Card>
          <Card isDark={isDark} styles={styles} title="Pax per paket"><DataTable c={c} styles={styles} head={['Paket', 'Pax', 'Kuota']} rows={topPkgs.map((p) => [p.name, nf(p.pax), p.quota ? nf(p.quota) : '-'])} /></Card>
          <Card isDark={isDark} styles={styles} title="Booking masuk per bulan" className="lg:col-span-2"><DataTable c={c} styles={styles} head={['Bulan', 'Pax']} rows={I.months.map((m) => [m.label, nf(m.pax)])} /></Card>
        </div>
      ) : (
        <>
          <div role="tablist" aria-label="Bagian statistik" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">{TABS.map(tabBtn)}</div>

          {tab === 'ringkasan' && (
            <div className="space-y-4" data-testid="bk-panel-ringkasan">
              <div className={`relative overflow-hidden rounded-2xl border ${isDark ? 'border-slate-800 bg-slate-900/60' : 'border-orange-100 bg-gradient-to-br from-orange-50/60 via-white to-white shadow-sm'}`} data-testid="bk-hero">
                <div className="h-0.5 w-full" style={{ background: 'linear-gradient(90deg,#ea580c,#f59e0b,transparent)' }} />
                <div className="grid grid-cols-1 gap-6 p-4 sm:p-6 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.3fr)] lg:items-center">
                  <div>
                    <p className={`text-xs font-medium ${styles.textSub}`}>Total pax aktif</p>
                    <p className="mt-1 text-6xl font-extrabold leading-none tracking-tight tabular-nums text-orange-600" data-testid="bk-hero-n">{nf(I.n)}</p>
                    <p className={`mt-2 text-xs ${styles.textSub}`}>{nf(I.groupCount)} booking · {nf(I.pkgs.length)} paket · tagihan {rpShort(I.totalAmount)}</p>
                    <div className="mt-4 grid grid-cols-3 gap-2">
                      <StatTile testId="bk-kpi-lunas" styles={styles} isDark={isDark} label="Lunas" value={`${pct(I.pay.lunas, payTotal)}%`} sub={`${nf(I.pay.lunas)} pax`} tone="good" />
                      <StatTile testId="bk-kpi-ident" styles={styles} isDark={isDark} label="Identitas lengkap" value={`${nf(I.allId)} / ${nf(I.n)}`} sub="NIK, paspor, lahir" tone={pct(I.allId, I.n) >= 80 ? 'good' : pct(I.allId, I.n) >= 40 ? 'warn' : 'crit'} />
                      <StatTile testId="bk-kpi-passport" styles={styles} isDark={isDark} label="Paspor perlu dicek" value={nf(I.passShort + I.passExpired)} sub={I.passChecked > 0 ? `<6 bln saat berangkat · dari ${nf(I.passChecked)} terisi` : 'belum ada data'} tone={I.passShort + I.passExpired > 0 ? 'warn' : 'good'} />
                    </div>
                  </div>
                  <button type="button" data-testid="bk-kpi-core" onClick={() => onPickDoc('core', 'missing')} className="group mx-auto flex flex-col items-center rounded-2xl p-2 hover:bg-orange-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-500" aria-label={`Paspor dan KTP lengkap ${nf(I.coreDone)} dari ${nf(I.n)} pax. Klik untuk melihat yang belum.`}>
                    <Ring value={I.coreDone} total={I.n} color={tone(pct(I.coreDone, I.n))} label="Paspor & KTP lengkap" sub="paspor & KTP" c={c} styles={styles} />
                    <span className={`mt-2 text-xs font-semibold ${styles.textTitle}`}>{nf(I.coreDone)} / {nf(I.n)} pax lengkap</span>
                    <span className={`text-[0.6875rem] ${styles.textSub} group-hover:text-orange-600`}>klik untuk lihat yang belum</span>
                  </button>
                  <Card isDark={isDark} styles={styles} testId="bk-chart-month" title="Booking masuk per bulan" note="Jumlah pax menurut bulan booking dibuat." className="!border-0 !bg-transparent !p-0 !shadow-none">
                    {({ bind }) => <Columns items={monthItems} c={c} styles={styles} bind={bind} height={150} />}
                  </Card>
                </div>
              </div>

              <div className={`rounded-2xl border border-l-4 p-4 sm:p-5 ${isDark ? 'border-slate-800 bg-slate-900/60' : 'border-slate-200 bg-white shadow-sm'}`} style={{ borderLeftColor: '#ea580c' }} data-testid="bk-notes">
                <h4 className={`flex items-center gap-2 text-sm font-bold ${styles.textTitle}`}><Sparkles className="h-4 w-4 text-orange-500" /> Yang perlu Anda ketahui</h4>
                <ul className="mt-3 grid grid-cols-1 gap-x-8 gap-y-2.5 lg:grid-cols-2">
                  {notes.map((nt, i) => <li key={i} className={`flex items-start gap-2 text-xs leading-relaxed ${styles.textTitle}`}>{noteIcon[nt.tone]}<span>{nt.text}</span></li>)}
                </ul>
              </div>
            </div>
          )}

          {tab === 'dokumen' && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="bk-panel-dokumen">
              <Card isDark={isDark} styles={styles} testId="bk-chart-docs" title="Dokumen persyaratan" note="Berapa pax yang dokumennya sudah masuk. Klik baris untuk melihat siapa yang belum.">
                {({ bind }) => <Rows items={docRows} c={c} styles={styles} bind={bind} />}
              </Card>
              <div className="space-y-4">
                <Card isDark={isDark} styles={styles} testId="bk-chart-ident" title="Kelengkapan data jamaah" note="Data identitas yang sudah diisi di profil jamaah.">
                  {({ bind }) => <Rows items={identRows} c={c} styles={styles} bind={bind} />}
                </Card>
                <Card isDark={isDark} styles={styles} testId="bk-chart-ndocs" title="Pax menurut jumlah dokumen lengkap" note="Dari 0 sampai 8 dokumen. Batang kiri = belum punya dokumen sama sekali.">
                  {({ bind }) => <Columns items={nDocItems} c={c} styles={styles} bind={bind} height={110} />}
                </Card>
              </div>
            </div>
          )}

          {tab === 'pembayaran' && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="bk-panel-pembayaran">
              <Card isDark={isDark} styles={styles} testId="bk-chart-pay" title="Status pembayaran" note={`Terbayar ${rpShort(I.totalPaid)} dari tagihan ${rpShort(I.totalAmount)} (${pct(I.totalPaid, I.totalAmount)}%).`}>
                {({ bind }) => (
                  <div className="flex flex-col items-center gap-5 sm:flex-row sm:justify-around">
                    <Donut parts={payParts} total={payTotal} centerTop={`${pct(I.pay.lunas, payTotal)}%`} centerSub="lunas" c={c} styles={styles} bind={bind} />
                    <ul className="w-full max-w-[16rem] space-y-2">
                      {payParts.map((x) => (
                        <li key={x.key} className="flex items-center gap-2 text-xs"><span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: x.color }} aria-hidden="true" /><span className={styles.textTitle}>{x.label}</span><span className={`ml-auto font-semibold tabular-nums ${styles.textTitle}`}>{nf(x.n)} pax · {pct(x.n, payTotal)}%</span></li>
                      ))}
                    </ul>
                  </div>
                )}
              </Card>
              <Card isDark={isDark} styles={styles} testId="bk-chart-money" title="Uang masuk" note="Total tagihan dibanding yang sudah dibayar jamaah.">
                {({ bind }) => (
                  <div className="space-y-4">
                    <div className="grid grid-cols-3 gap-2">
                      <StatTile styles={styles} isDark={isDark} label="Tagihan" value={rpShort(I.totalAmount)} />
                      <StatTile styles={styles} isDark={isDark} label="Terbayar" value={rpShort(I.totalPaid)} tone="good" />
                      <StatTile styles={styles} isDark={isDark} label="Sisa" value={rpShort(Math.max(0, I.totalAmount - I.totalPaid))} tone="warn" />
                    </div>
                    <SplitBar c={c} bind={bind} total={Math.max(1, I.totalAmount)} parts={[{ key: 'p', label: 'Terbayar', n: I.totalPaid, color: c.good }, { key: 's', label: 'Sisa tagihan', n: Math.max(0, I.totalAmount - I.totalPaid), color: c.track }]} />
                  </div>
                )}
              </Card>
              <Card isDark={isDark} styles={styles} testId="bk-chart-paypkg" title="Status bayar per paket" note="Hijau lunas, kuning DP, merah belum bayar (8 paket teratas)." className="lg:col-span-2">
                {({ bind }) => (
                  <div className="space-y-2.5">
                    {I.pkgs.slice(0, 8).map((p) => (
                      <div key={p.id || p.name} className="grid grid-cols-1 items-center gap-1 sm:grid-cols-[16rem_minmax(0,1fr)_5rem] sm:gap-3">
                        <span className={`line-clamp-2 text-xs leading-tight ${styles.textTitle}`} title={p.name}>{p.name}</span>
                        <SplitBar c={c} bind={bind} total={p.pax} parts={[{ key: 'l', label: `${p.name} · Lunas`, n: p.lunas, color: c.good }, { key: 'd', label: `${p.name} · DP`, n: p.dp, color: c.warn }, { key: 'b', label: `${p.name} · Belum bayar`, n: p.belum, color: c.crit }]} />
                        <span className={`text-right text-xs font-semibold tabular-nums ${styles.textTitle}`}>{nf(p.pax)} pax</span>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </div>
          )}

          {tab === 'paket' && (
            <div data-testid="bk-panel-paket">
              <Card isDark={isDark} styles={styles} testId="bk-chart-pkg" title="Pax per paket" note={`Batang abu-abu = kuota paket (oranye normal, kuning ≥90%, merah penuh). ${I.pkgs.length > 10 ? `Menampilkan 10 teratas dari ${I.pkgs.length} paket. ` : ''}Klik batang untuk menyaring paket.`}>
                {({ bind }) => <Rows items={pkgRows} c={c} styles={styles} bind={bind} wide />}
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ───────────────────────── Paginasi ─────────────────────────
export const PAGE_SIZES = [25, 50, 100];
function pageList(cur, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const s = new Set([1, total, cur - 1, cur, cur + 1]);
  if (cur <= 3) { s.add(2); s.add(3); s.add(4); }
  if (cur >= total - 2) { s.add(total - 1); s.add(total - 2); s.add(total - 3); }
  const arr = [...s].filter((x) => x >= 1 && x <= total).sort((a, b) => a - b);
  const out = []; arr.forEach((x, i) => { if (i && x - arr[i - 1] > 1) out.push('…' + i); out.push(x); }); return out;
}
export function BookingsPager({ isDark, styles, page, pageCount, pageSize, setPageSize, total, onPage, noun = 'booking' }) {
  const [jump, setJump] = useState('');
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1; const to = Math.min(total, page * pageSize);
  const go = () => { const n = parseInt(jump, 10); if (Number.isFinite(n)) { onPage(Math.min(pageCount, Math.max(1, n))); setJump(''); } };
  const nav = `flex h-8 min-w-8 items-center justify-center rounded-lg px-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:bg-slate-100'}`;
  const num = (on) => `flex h-8 min-w-8 items-center justify-center rounded-lg px-2 text-xs font-semibold tabular-nums transition-colors ${on ? 'bg-orange-600 text-white shadow-sm' : (isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:bg-slate-100')}`;
  const field = `${styles.inputBg} rounded-lg border px-2 py-1 text-xs font-semibold focus:outline-none`;
  if (total === 0) return null;
  return (
    <nav aria-label="Navigasi halaman" data-testid="bk-pager" className={`flex flex-col gap-3 border-t px-3 py-3 sm:px-4 lg:flex-row lg:items-center lg:justify-between ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
      <p className={`text-xs ${styles.textSub}`} data-testid="bk-page-info">Menampilkan <b className={styles.textTitle}>{nf(from)}–{nf(to)}</b> dari <b className={styles.textTitle}>{nf(total)}</b> {noun}</p>
      <div className="flex flex-wrap items-center justify-center gap-1">
        <button type="button" data-testid="bk-page-first" className={nav} disabled={page <= 1} onClick={() => onPage(1)} aria-label="Halaman pertama"><ChevronsLeft className="h-4 w-4" /></button>
        <button type="button" data-testid="bk-page-prev" className={nav} disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Halaman sebelumnya"><ChevronLeft className="h-4 w-4" /></button>
        <span className="hidden items-center gap-1 sm:flex">
          {pageList(page, pageCount).map((x) => (typeof x === 'number'
            ? <button key={x} type="button" data-testid={`bk-page-${x}`} aria-current={x === page ? 'page' : undefined} className={num(x === page)} onClick={() => onPage(x)}>{x}</button>
            : <span key={x} className={`px-1 text-xs ${styles.textSub}`} aria-hidden="true">…</span>))}
        </span>
        <span className={`px-2 text-xs font-semibold tabular-nums sm:hidden ${styles.textTitle}`}>Hal {page} / {pageCount}</span>
        <button type="button" data-testid="bk-page-next" className={nav} disabled={page >= pageCount} onClick={() => onPage(page + 1)} aria-label="Halaman berikutnya"><ChevronRight className="h-4 w-4" /></button>
        <button type="button" data-testid="bk-page-last" className={nav} disabled={page >= pageCount} onClick={() => onPage(pageCount)} aria-label="Halaman terakhir"><ChevronsRight className="h-4 w-4" /></button>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3 lg:justify-end">
        <label className={`flex items-center gap-1.5 text-xs ${styles.textSub}`}>Tampilkan
          <select data-testid="bk-page-size" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))} className={field}>{PAGE_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}</select> per halaman
        </label>
        <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); go(); }}>
          <label className={`text-xs ${styles.textSub}`} htmlFor="bk-jump">Ke halaman</label>
          <input id="bk-jump" data-testid="bk-page-jump" inputMode="numeric" value={jump} onChange={(e) => setJump(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder={String(page)} className={`${field} w-14 text-center`} />
          <button type="submit" data-testid="bk-page-go" className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${isDark ? 'bg-slate-800 text-slate-200 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>Buka</button>
        </form>
      </div>
    </nav>
  );
}
