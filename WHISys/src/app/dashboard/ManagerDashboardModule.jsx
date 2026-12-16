'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Download, Search, TrendingUp, TrendingDown, Minus, AlertTriangle, CheckCircle2, ChevronUp, ChevronDown, BarChart3 } from 'lucide-react';
import { auth } from '@/lib/firebase';

// Dashboard Manager (hanya baca). Data dari /api/staff/manager-dashboard (Admin SDK, hanya Super Admin / admin / Finance).
// Semua angka uang berasal dari WHISys (tagihan = totalAmount, terbayar = totalPaid, cocok dengan jumlah setoran).
// Filter bekerja di browser atas data pemesanan (satu pemesanan = satu kode grup), jadi semua tab konsisten satu sama lain.

const authFetch = async (url) => {
  const user = auth.currentUser;
  if (!user) throw new Error('Belum login.');
  const token = await user.getIdToken();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Gagal (${res.status})`);
  return json;
};

const nf = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });
const rp = (n) => `Rp ${nf.format(Math.round(n || 0))}`;
const rpShort = (n) => {
  const v = Math.round(n || 0), a = Math.abs(v);
  if (a >= 1e9) return `Rp ${(v / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
  if (a >= 1e6) return `Rp ${(v / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  return rp(v);
};
const fp = (n) => n.toLocaleString('id-ID', { maximumFractionDigits: 1 });
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const fmtDate = (ymd) => (/^\d{4}-\d{2}-\d{2}/.test(ymd || '') ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : '-');
const daysFromToday = (todayYmd, ymd) => { if (!todayYmd || !/^\d{4}-\d{2}-\d{2}/.test(ymd || '')) return null; return Math.round((Date.parse(`${ymd.slice(0, 10)}T00:00:00Z`) - Date.parse(`${todayYmd}T00:00:00Z`)) / 86400000); };
const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const monthLabel = (ym) => (/^\d{4}-\d{2}$/.test(ym || '') ? `${BULAN[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}` : '-');
const prevMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
const STATE_LABEL = { LUNAS: 'Lunas', DP: 'Belum lunas', BELUM: 'Belum bayar' };

const sumBy = (arr, k) => arr.reduce((s, x) => s + (Number(x[k]) || 0), 0);
const groupAgg = (rows, keyFn) => {
  const m = new Map();
  for (const g of rows) {
    const k = keyFn(g); const a = m.get(k) || { key: k, count: 0, pax: 0, total: 0, paid: 0, outstanding: 0, lunas: 0 };
    a.count += 1; a.pax += g.pax; a.total += g.total; a.paid += g.paid; a.outstanding += g.outstanding; a.lunas += g.state === 'LUNAS' ? 1 : 0; m.set(k, a);
  }
  return [...m.values()].sort((x, y) => y.paid - x.paid);
};

// CSV aman: BOM untuk Excel, tanda kutip digandakan, sel berawalan = + - @ diberi apostrof (cegah formula injection).
const csvCell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
const downloadCsv = (name, header, rows) => {
  const body = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿', body], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

function useStyles(isDark) {
  return {
    card: isDark ? 'border-slate-800 bg-slate-900' : 'border-slate-200 bg-white shadow-sm',
    muted: isDark ? 'text-slate-400' : 'text-slate-500',
    head: isDark ? 'text-white' : 'text-slate-900',
    th: isDark ? 'bg-white/5 text-slate-400' : 'bg-slate-100 text-slate-500',
    row: isDark ? 'hover:bg-white/5 divide-white/5' : 'hover:bg-slate-50 divide-slate-200',
    input: isDark ? 'bg-slate-950 text-slate-200 border-slate-700' : 'bg-white text-slate-800 border-slate-300',
    chip: isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200',
    track: isDark ? 'bg-slate-800' : 'bg-slate-200',
    divide: isDark ? 'divide-white/5' : 'divide-slate-200',
  };
}

const Tone = { good: 'text-emerald-500', warn: 'text-amber-500', bad: 'text-rose-500', base: '' };

// Status seat: Sold out = kuota > 0 dan sisa <= 0 (aturan yang sama dengan katalog publik); Menipis = sisa 1-10.
// Perpindahan saldo internal (bukan uang baru dari pelanggan) tidak dihitung pada kartu "Closing Hari Ini".
const INTERNAL_METHODS = ['Saldo Deposit', 'Pindah ke Deposit', 'Carry-Over Reschedule'];
const isInternalPay = (p) => !!p.internal || INTERNAL_METHODS.includes(p.method);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const SEAT_LOW = 10;
const seatStatus = (p) => (p.quota <= 0 ? 'none' : p.seatLeft <= 0 ? 'sold' : p.seatLeft <= SEAT_LOW ? 'low' : 'open');
const SEAT_LABEL = { sold: 'Sold out', low: 'Menipis', open: 'Tersedia', none: 'Tanpa kuota' };
const SEAT_CLS = { sold: 'bg-rose-500/15 text-rose-500', low: 'bg-amber-500/15 text-amber-500', open: 'bg-emerald-500/15 text-emerald-500', none: 'bg-slate-500/15 text-slate-400' };

function Kpi({ s, label, value, sub, tone = 'base', testid }) {
  return (
    <div className={`rounded-xl border p-4 ${s.card}`} data-testid={testid}>
      <p className={`text-xs font-medium ${s.muted}`}>{label}</p>
      <p className={`mt-1 text-xl font-bold ${Tone[tone] || ''} ${tone === 'base' ? s.head : ''}`}>{value}</p>
      {sub != null && <p className={`mt-0.5 text-[11px] ${s.muted}`}>{sub}</p>}
    </div>
  );
}

function Delta({ cur, prev, cmp }) {
  const lbl = cmp ? `tgl 1–${cmp.day} ${BULAN[Number(cmp.prev.slice(5)) - 1]}` : 'bulan lalu';
  if (!prev) return <span className="text-[11px] text-slate-400">{lbl}: 0</span>;
  const d = Math.round(((cur - prev) / prev) * 100);
  const Icon = d > 0 ? TrendingUp : d < 0 ? TrendingDown : Minus;
  return <span className={`inline-flex items-center gap-1 text-[11px] font-semibold ${d > 0 ? 'text-emerald-500' : d < 0 ? 'text-rose-500' : 'text-slate-400'}`}><Icon className="h-3 w-3" />{d > 0 ? '+' : ''}{d}% vs {lbl}</span>;
}

function Card({ s, title, note, right, children, testid }) {
  return (
    <section className={`rounded-xl border p-5 ${s.card}`} data-testid={testid}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div><h3 className={`text-sm font-bold ${s.head}`}>{title}</h3>{note && <p className={`mt-0.5 text-[11px] ${s.muted}`}>{note}</p>}</div>
        {right}
      </div>
      {children}
    </section>
  );
}

// Tabel dengan urut-klik & halaman. columns: {key,label,align,render(row),value(row),sortable=true,className}
function DataTable({ s, columns, rows, defaultSort, pageSize = 0, footer, empty = 'Tidak ada data.', rowClass, testid }) {
  const [sort, setSort] = useState(defaultSort || null);
  const [page, setPage] = useState(0);
  const val = (c, r) => (c.value ? c.value(r) : r[c.key]);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const c = columns.find((x) => x.key === sort.key); if (!c) return rows;
    const f = (r) => { const v = val(c, r); return v == null ? '' : v; };
    return [...rows].sort((a, b) => { const x = f(a), y = f(b); const r = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'id'); return sort.dir === 'asc' ? r : -r; });
  }, [rows, sort, columns]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPage(0); }, [rows]);
  const pages = pageSize ? Math.max(1, Math.ceil(sorted.length / pageSize)) : 1;
  const shown = pageSize ? sorted.slice(page * pageSize, page * pageSize + pageSize) : sorted;
  if (!rows.length) return <div className={`rounded-lg border border-dashed px-4 py-8 text-center text-xs ${s.muted}`}>{empty}</div>;
  return (
    <div data-testid={testid}>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className={`${s.th} uppercase`}>
            <tr>{columns.map((c) => (
              <th key={c.key} className={`whitespace-nowrap p-2.5 ${c.align === 'right' ? 'text-right' : ''}`}>
                {c.sortable === false ? c.label : (
                  <button type="button" className="inline-flex items-center gap-0.5 font-semibold uppercase" onClick={() => setSort((p) => (p && p.key === c.key ? { key: c.key, dir: p.dir === 'asc' ? 'desc' : 'asc' } : { key: c.key, dir: c.align === 'right' ? 'desc' : 'asc' }))}>
                    {c.label}{sort && sort.key === c.key && (sort.dir === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                  </button>
                )}
              </th>))}</tr>
          </thead>
          <tbody className={`divide-y ${s.divide}`}>
            {shown.map((r, i) => (
              <tr key={`${r.code || r.key || r.id || ''}#${i}`} className={`${s.row} ${rowClass ? rowClass(r) : ''}`}>
                {columns.map((c) => <td key={c.key} className={`p-2.5 align-top ${c.align === 'right' ? 'whitespace-nowrap text-right tabular-nums' : ''} ${c.key === 'code' ? 'whitespace-nowrap' : ''} ${c.className || ''}`}>{c.render ? c.render(r) : val(c, r)}</td>)}
              </tr>))}
          </tbody>
          {footer && (
            <tfoot className={`${s.th} font-semibold`}><tr>{columns.map((c, i) => <td key={c.key} className={`p-2.5 ${c.align === 'right' ? 'whitespace-nowrap text-right tabular-nums' : ''}`}>{footer[c.key] ?? (i === 0 ? 'Total' : '')}</td>)}</tr></tfoot>
          )}
        </table>
      </div>
      {pageSize > 0 && pages > 1 && (
        <div className={`mt-3 flex items-center justify-between text-xs ${s.muted}`}>
          <span>{page * pageSize + 1}–{Math.min(sorted.length, (page + 1) * pageSize)} dari {sorted.length}</span>
          <div className="flex gap-1">
            <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className={`rounded px-3 py-1 disabled:opacity-40 ${s.chip}`}>‹ Sebelumnya</button>
            <button type="button" disabled={page >= pages - 1} onClick={() => setPage(page + 1)} className={`rounded px-3 py-1 disabled:opacity-40 ${s.chip}`}>Berikutnya ›</button>
          </div>
        </div>
      )}
    </div>
  );
}

// Grafik batang berkelompok (SVG, tanpa pustaka): tiap bulan 2 batang (tagihan pemesanan baru & kas masuk).
function MonthChart({ s, isDark, data }) {
  const wrap = useRef(null);
  const [cw, setCw] = useState(0);
  useEffect(() => {
    const el = wrap.current; if (!el) return undefined;
    const upd = () => setCw(el.clientWidth);
    upd();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(upd); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  if (!data.length) return <div className={`rounded-lg border border-dashed px-4 py-8 text-center text-xs ${s.muted}`}>Belum ada data bulanan.</div>;
  const H = 220, padL = 6, padB = 40, padT = 14, plotH = H - padB - padT;
  const W = Math.max(cw, data.length * 72, 300);
  const max = Math.max(1, ...data.flatMap((d) => [d.tagihan, d.kas]));
  const colW = (W - padL) / data.length, bw = Math.max(8, Math.min(30, colW / 3.2));
  const txt = isDark ? '#94a3b8' : '#64748b';
  return (
    <div ref={wrap} className="overflow-x-auto">
      <svg width={W} height={H} role="img" aria-label="Grafik bulanan: tagihan pemesanan baru dan kas masuk" data-testid="manager-month-chart" style={{ display: 'block' }}>
        {[0.25, 0.5, 0.75, 1].map((f) => <line key={f} x1={padL} x2={W} y1={padT + plotH * (1 - f)} y2={padT + plotH * (1 - f)} stroke={isDark ? '#1e293b' : '#e2e8f0'} strokeWidth="1" />)}
        {data.map((d, i) => {
          const x0 = padL + i * colW + colW / 2;
          const h1 = (d.tagihan / max) * plotH, h2 = (d.kas / max) * plotH;
          return (
            <g key={d.month}>
              <title>{`${monthLabel(d.month)} — Tagihan baru ${rp(d.tagihan)} (${d.count} pemesanan) • Kas masuk ${rp(d.kas)}`}</title>
              <rect x={x0 - bw - 1} y={padT + plotH - h1} width={bw} height={h1} rx="2" fill="#3b82f6" />
              <rect x={x0 + 1} y={padT + plotH - h2} width={bw} height={h2} rx="2" fill="#10b981" />
              <text x={x0} y={H - 22} textAnchor="middle" fontSize="11" fill={txt}>{monthLabel(d.month)}</text>
              <text x={x0} y={H - 8} textAnchor="middle" fontSize="10" fontWeight="600" fill={txt}>{rpShort(d.kas).replace('Rp ', '')}</text>
            </g>);
        })}
      </svg>
      <div className={`mt-1 flex gap-4 text-[11px] ${s.muted}`}><span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-blue-500" />Tagihan pemesanan baru</span><span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-emerald-500" />Kas masuk (angka di bawah nama bulan)</span></div>
    </div>
  );
}

function Bar({ s, value, max, color = 'bg-brand-600' }) {
  return <div className={`h-1.5 w-full rounded-full ${s.track}`}><div className={`h-1.5 rounded-full ${color}`} style={{ width: `${max > 0 ? Math.min(100, (value / max) * 100) : 0}%` }} /></div>;
}

const TABS = [
  ['ringkasan', 'Ringkasan'], ['hariini', 'Closing Hari Ini'], ['seat', 'Ketersediaan Seat'], ['piutang', 'Piutang'], ['keberangkatan', 'Keberangkatan'], ['tim', 'Sales & Sumber'], ['crm', 'Funnel CRM'],
  ['pembayaran', 'Pembayaran'], ['pembatalan', 'Pembatalan'], ['detail', 'Detail Pemesanan'], ['kualitas', 'Kualitas Data'],
];

export default function ManagerDashboardModule({ theme = 'dark' }) {
  const isDark = theme === 'dark';
  const s = useStyles(isDark);
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('ringkasan');
  const [f, setF] = useState({ from: '', to: '', sales: '', source: '', pkg: '', state: '' });
  const [q, setQ] = useState('');
  const [onlyUpcoming, setOnlyUpcoming] = useState(true);
  const [dayPick, setDayPick] = useState('');
  const [seatF, setSeatF] = useState({ status: '', type: '', q: '', upcoming: true, inactive: false });

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { const j = await authFetch('/api/staff/manager-dashboard'); setReport(j.report); }
    catch (e) { setError(e.message || 'Gagal memuat.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const groups = report?.groups || [];
  const opts = useMemo(() => ({
    months: [...new Set(groups.map((g) => g.created.slice(0, 7)).filter(Boolean))].sort(),
    sales: [...new Set(groups.map((g) => g.sales))].sort((a, b) => a.localeCompare(b, 'id')),
    sources: [...new Set(groups.map((g) => g.source))].sort((a, b) => a.localeCompare(b, 'id')),
    pkgs: [...new Map(groups.map((g) => [g.packageId || g.packageName, g.packageName || g.packageCode])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'id')),
  }), [groups]);
  const filtered = useMemo(() => groups.filter((g) => (!f.from || g.created.slice(0, 7) >= f.from) && (!f.to || g.created.slice(0, 7) <= f.to) && (!f.sales || g.sales === f.sales) && (!f.source || g.source === f.source) && (!f.pkg || (g.packageId || g.packageName) === f.pkg) && (!f.state || g.state === f.state)), [groups, f]);
  const filterOn = !!(f.from || f.to || f.sales || f.source || f.pkg || f.state);
  const codeSet = useMemo(() => new Set(filtered.map((g) => g.code)), [filtered]);
  const pays = useMemo(() => (report?.payments || []).filter((p) => p.act && codeSet.has(p.group)), [report, codeSet]);

  // ---- ringkasan bulan berjalan vs bulan lalu pada RENTANG TANGGAL YANG SAMA (tanpa filter).
  // Contoh: hari ini 15 Des -> 1-15 Des dibanding 1-15 Nov (bukan Nov penuh), supaya persentasenya adil.
  const cmp = useMemo(() => {
    if (!report) return null;
    const cur = report.today.slice(0, 7), prev = prevMonth(cur), day = Number(report.today.slice(8, 10));
    const upTo = (ymd, m) => ymd.slice(0, 7) === m && Number(ymd.slice(8, 10)) <= day;
    const kasAll = (report.payments || []).filter((p) => p.act);
    const inM = (m) => {
      const gs = groups.filter((g) => upTo(g.created, m));
      return { kas: sumBy(kasAll.filter((p) => upTo(p.date, m)), 'amount'), count: gs.length, pax: sumBy(gs, 'pax'), tagihan: sumBy(gs, 'total') };
    };
    return { cur, prev, day, a: inM(cur), b: inM(prev) };
  }, [report, groups]);

  const kpi = useMemo(() => {
    const total = sumBy(filtered, 'total'), paid = sumBy(filtered, 'paid'), pax = sumBy(filtered, 'pax');
    return { count: filtered.length, pax, total, paid, out: sumBy(filtered, 'outstanding'), lunas: filtered.filter((g) => g.state === 'LUNAS').length, rate: pct(paid, total), avg: filtered.length ? total / filtered.length : 0, avgPax: pax ? total / pax : 0 };
  }, [filtered]);

  const monthly = useMemo(() => {
    const m = new Map();
    const at = (k) => { if (!m.has(k)) m.set(k, { month: k, count: 0, pax: 0, tagihan: 0, kas: 0, trx: 0 }); return m.get(k); };
    filtered.forEach((g) => { if (g.created) { const r = at(g.created.slice(0, 7)); r.count += 1; r.pax += g.pax; r.tagihan += g.total; } });
    pays.forEach((p) => { if (p.date) { const r = at(p.date.slice(0, 7)); r.kas += p.amount; r.trx += 1; } });
    return [...m.values()].sort((a, b) => a.month.localeCompare(b.month));
  }, [filtered, pays]);

  const today = report?.today || '';
  const outstandingRows = useMemo(() => filtered.filter((g) => g.outstanding > 0), [filtered]);
  const buckets = useMemo(() => {
    const defs = [['Sudah berangkat, belum lunas', (d) => d < 0, 'bad'], ['Berangkat ≤ 14 hari', (d) => d >= 0 && d <= 14, 'bad'], ['15–30 hari', (d) => d >= 15 && d <= 30, 'warn'], ['31–60 hari', (d) => d >= 31 && d <= 60, 'base'], ['> 60 hari', (d) => d > 60, 'base']];
    return defs.map(([label, test, tone]) => { const rs = outstandingRows.filter((g) => g.daysToDeparture != null && test(g.daysToDeparture)); return { label, tone, count: rs.length, pax: sumBy(rs, 'pax'), out: sumBy(rs, 'outstanding') }; });
  }, [outstandingRows]);

  const salesAgg = useMemo(() => groupAgg(filtered, (g) => g.sales), [filtered]);
  const sourceAgg = useMemo(() => groupAgg(filtered, (g) => g.source), [filtered]);
  const creatorAgg = useMemo(() => groupAgg(filtered, (g) => g.createdBy), [filtered]);
  const roomAgg = useMemo(() => { const m = new Map(); filtered.forEach((g) => Object.entries(g.rooms).forEach(([k, n]) => m.set(k, (m.get(k) || 0) + n))); return [...m.entries()].sort((a, b) => b[1] - a[1]); }, [filtered]);
  const methodAgg = useMemo(() => { const m = new Map(); pays.forEach((p) => { const a = m.get(p.method) || { key: p.method, trx: 0, amount: 0 }; a.trx += 1; a.amount += p.amount; m.set(p.method, a); }); return [...m.values()].sort((a, b) => b.amount - a.amount); }, [pays]);
  const stageAgg = useMemo(() => { const m = new Map(); pays.forEach((p) => { const a = m.get(p.stage) || { key: p.stage, trx: 0, amount: 0 }; a.trx += 1; a.amount += p.amount; m.set(p.stage, a); }); return [...m.values()].sort((a, b) => b.amount - a.amount); }, [pays]);

  const salesMonths = useMemo(() => { const ms = [...new Set(filtered.map((g) => g.created.slice(0, 7)).filter(Boolean))].sort().slice(-4); return ms; }, [filtered]);
  const pkgs = useMemo(() => (report?.packages || []).filter((p) => (!onlyUpcoming || p.departure >= today) && (!f.pkg || p.id === f.pkg || p.name === f.pkg)), [report, onlyUpcoming, today, f.pkg]);

  // ---- closing / order pada satu hari (WIB). Memakai SEMUA pemesanan (tidak terkena filter di atas). Satu pemesanan = satu kode grup.
  const dayView = useMemo(() => {
    if (!report) return null;
    const day = dayPick || report.today;
    const byCode = new Map(groups.map((g) => [g.code, g]));
    const dayGroups = groups.filter((g) => g.created === day);
    const allPays = (report.payments || []).filter((p) => p.act && p.date === day);
    const real = allPays.filter((p) => !isInternalPay(p)), internal = allPays.filter(isInternalPay);
    const trxRows = allPays.map((p) => { const g = byCode.get(p.group); return { ...p, orderer: g?.orderer || '-', packageName: g?.packageName || '-', sales: g?.sales || '-', isInternal: isInternalPay(p) }; });
    const agg = (rows, keyFn) => { const m = new Map(); rows.forEach((g) => { const k = keyFn(g); const a = m.get(k) || { key: k, count: 0, pax: 0, total: 0, paid: 0 }; a.count += 1; a.pax += g.pax; a.total += g.total; a.paid += g.paid; m.set(k, a); }); return [...m.values()].sort((x, y) => y.count - x.count || y.total - x.total); };
    const pkgAgg = (() => { const m = new Map(); dayGroups.forEach((g) => { const k = g.packageId || g.packageName; const a = m.get(k) || { key: k, name: g.packageName || g.packageCode || '(tanpa paket)', code: g.packageCode, departure: g.departure, count: 0, pax: 0, total: 0 }; a.count += 1; a.pax += g.pax; a.total += g.total; m.set(k, a); }); return [...m.values()].sort((x, y) => y.count - x.count || y.total - x.total); })();
    const sum = (rows, k) => rows.reduce((t, x) => t + (Number(x[k]) || 0), 0);
    const prev = addDays(day, -1);
    const prevGroups = groups.filter((g) => g.created === prev);
    const prevReal = (report.payments || []).filter((p) => p.act && p.date === prev && !isInternalPay(p));
    const cancelled = (report.cancelled || []).filter((c) => c.cancelledAt === day);
    const pax = sum(dayGroups, 'pax'), total = sum(dayGroups, 'total'), kas = sum(real, 'amount');
    return {
      day, groups: dayGroups, trxRows, real, internal, cancelled, bySales: agg(dayGroups, (g) => g.sales), pkgAgg, byMethod: (() => { const m = new Map(); real.forEach((p) => { const a = m.get(p.method) || { key: p.method, trx: 0, amount: 0 }; a.trx += 1; a.amount += p.amount; m.set(p.method, a); }); return [...m.values()].sort((x, y) => y.amount - x.amount); })(),
      count: dayGroups.length, pax, total, paid: sum(dayGroups, 'paid'), avgOrder: dayGroups.length ? total / dayGroups.length : 0, avgPax: pax ? total / pax : 0,
      trx: real.length, kas, avgTrx: real.length ? kas / real.length : 0, internalAmount: sum(internal, 'amount'),
      prev: { day: prev, count: prevGroups.length, pax: sum(prevGroups, 'pax'), total: sum(prevGroups, 'total'), trx: prevReal.length, kas: sum(prevReal, 'amount') },
    };
  }, [report, groups, dayPick]);

  // ---- ketersediaan seat (sisa seat RESMI = quotaRemaining paket, sama dengan katalog publik & form Booking)
  const seatBase = useMemo(() => (report?.packages || []).filter((p) => (seatF.inactive || p.isActive) && (!seatF.upcoming || p.departure >= today) && (!seatF.type || p.type === seatF.type)), [report, seatF.inactive, seatF.upcoming, seatF.type, today]);
  const seatRows = useMemo(() => {
    const t = seatF.q.trim().toLowerCase();
    return seatBase.map((p) => ({ ...p, st: seatStatus(p), filled: Math.max(0, p.quota - p.seatLeft), daysTo: daysFromToday(today, p.departure) }))
      .filter((p) => (!seatF.status || p.st === seatF.status) && (!t || [p.name, p.code, p.type].some((x) => String(x || '').toLowerCase().includes(t))));
  }, [seatBase, seatF.status, seatF.q, today]);
  const seatTypes = useMemo(() => [...new Set((report?.packages || []).map((p) => p.type).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'id')), [report]);
  const seatKpi = useMemo(() => {
    const st = seatBase.map(seatStatus);
    const quota = sumBy(seatBase, 'quota'), left = sumBy(seatBase.filter((p) => p.quota > 0), 'seatLeft');
    return { n: seatBase.length, quota, left, filled: Math.max(0, quota - left), sold: st.filter((x) => x === 'sold').length, low: st.filter((x) => x === 'low').length, open: st.filter((x) => x === 'open').length, diff: seatBase.filter((p) => p.seatDiff !== 0).length };
  }, [seatBase]);
  const lowSeatList = useMemo(() => (report?.packages || []).filter((p) => p.isActive && p.departure >= today && seatStatus(p) === 'low').sort((a, b) => a.seatLeft - b.seatLeft || a.departure.localeCompare(b.departure)), [report, today]);

  const searched = useMemo(() => {
    const t = q.trim().toLowerCase(); if (!t) return filtered;
    return filtered.filter((g) => [g.code, g.orderer, g.packageName, g.packageCode, g.sales, g.source, g.createdBy].some((x) => String(x || '').toLowerCase().includes(t)));
  }, [filtered, q]);

  if (loading && !report) return <div className={`rounded-xl border p-10 text-center text-sm ${s.card} ${s.muted}`} data-testid="manager-loading">Memuat dashboard manager…</div>;
  if (error && !report) return (
    <div className={`rounded-xl border p-8 text-center ${s.card}`} role="alert" data-testid="manager-error">
      <p className="text-sm font-semibold text-rose-500">{error}</p>
      <button type="button" onClick={load} className="mt-4 rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-500">Coba lagi</button>
    </div>);
  if (!report) return null;

  const colsGroup = [
    { key: 'code', label: 'Kode', render: (g) => <span className="font-semibold">{g.code}</span> },
    { key: 'orderer', label: 'Pemesan' },
    { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' },
    { key: 'departure', label: 'Berangkat', render: (g) => fmtDate(g.departure) },
    { key: 'pax', label: 'Pax', align: 'right' },
    { key: 'total', label: 'Tagihan', align: 'right', render: (g) => rp(g.total) },
    { key: 'paid', label: 'Terbayar', align: 'right', render: (g) => rp(g.paid) },
    { key: 'outstanding', label: 'Sisa', align: 'right', render: (g) => rp(g.outstanding) },
    { key: 'state', label: 'Status', render: (g) => <span className={g.state === 'LUNAS' ? 'font-semibold text-emerald-500' : g.state === 'DP' ? 'text-amber-500' : 'text-rose-500'}>{STATE_LABEL[g.state]}</span> },
    { key: 'sales', label: 'TC closing' },
    { key: 'source', label: 'Sumber' },
    { key: 'created', label: 'Tgl pesan', render: (g) => fmtDate(g.created) },
  ];
  const aggCols = (nameLabel) => [
    { key: 'key', label: nameLabel }, { key: 'count', label: 'Pemesanan', align: 'right' }, { key: 'pax', label: 'Peserta', align: 'right' },
    { key: 'total', label: 'Tagihan', align: 'right', render: (r) => rp(r.total) }, { key: 'paid', label: 'Terbayar', align: 'right', render: (r) => rp(r.paid) },
    { key: 'outstanding', label: 'Sisa', align: 'right', render: (r) => rp(r.outstanding) },
    { key: 'rate', label: '% terkumpul', align: 'right', value: (r) => pct(r.paid, r.total), render: (r) => `${fp(pct(r.paid, r.total))}%` },
    { key: 'avg', label: 'Rata² / pemesanan', align: 'right', value: (r) => (r.count ? r.total / r.count : 0), render: (r) => rpShort(r.count ? r.total / r.count : 0) },
    { key: 'lunas', label: 'Lunas', align: 'right', render: (r) => `${r.lunas}/${r.count}` },
  ];
  const aggFooter = (rows) => ({ key: 'Total', count: sumBy(rows, 'count'), pax: sumBy(rows, 'pax'), total: rp(sumBy(rows, 'total')), paid: rp(sumBy(rows, 'paid')), outstanding: rp(sumBy(rows, 'outstanding')), rate: `${fp(pct(sumBy(rows, 'paid'), sumBy(rows, 'total')))}%`, avg: '', lunas: `${sumBy(rows, 'lunas')}/${sumBy(rows, 'count')}` });
  const exportGroups = (rows) => downloadCsv(`pemesanan-${today}.csv`, ['Kode', 'Pemesan', 'Paket', 'Kode paket', 'Berangkat', 'Pax', 'Tagihan', 'Terbayar', 'Sisa', 'Status', 'TC closing', 'Dicatat oleh', 'Sumber', 'Tgl pesan', 'Setoran terakhir'], rows.map((g) => [g.code, g.orderer, g.packageName, g.packageCode, g.departure, g.pax, g.total, g.paid, g.outstanding, STATE_LABEL[g.state], g.sales, g.createdBy, g.source, g.created, g.lastPay]));
  const sel = `rounded-lg border px-2 py-1.5 text-xs ${s.input}`;
  const q2 = report.quality;
  const checks = [
    ['Selisih jumlah setoran vs "terbayar" di booking', q2.payMismatch, 'Seharusnya 0. Kalau > 0, ada booking yang totalPaid-nya tidak sama dengan jumlah setoran tercatat.', 'bad'],
    ['Pemesanan kelebihan bayar (terbayar > tagihan)', q2.overpaidGroups, 'Periksa apakah ada setoran ganda atau tagihan yang belum disesuaikan.', 'warn'],
    ['Pemesanan dengan tagihan Rp 0', q2.zeroTotal, 'Tagihan kosong membuat status pembayaran tidak bisa dinilai.', 'warn'],
    ['Booking tanpa TC closing', q2.noSales, 'Tidak bisa dikreditkan ke sales manapun di tab Sales & Sumber.', 'warn'],
    ['Booking tanpa sumber lead', q2.noSource, 'Tidak masuk analisis sumber (Ads, Alumni, dst.).', 'warn'],
    ['Booking tanpa pencatat (dibuat oleh)', q2.noCreatedBy, 'Tidak diketahui siapa yang memasukkan data.', 'warn'],
    ['Pemesanan tanpa tanggal berangkat', q2.noDeparture, 'Tidak masuk perhitungan piutang berdasarkan jarak keberangkatan.', 'bad'],
    ['Booking dengan paket yang sudah tidak ada', q2.packageMissing, 'Paket terhapus tapi booking masih ada.', 'bad'],
    ['Paket melebihi kuota (overbooked)', q2.overbooked, 'Jumlah booking aktif lebih besar dari kuota paket.', 'warn'],
    ['Jamaah tanpa nomor HP di WHISys', q2.jamaahNoPhone || 0, 'Tanpa nomor HP, pemesanan tidak bisa dicocokkan ke lead di CRM (lihat tab Funnel CRM).', 'warn'],
    ['Sinkron CRM tertinggal / belum ada', !report.crm?.available || report.crm.broken || report.crm.stale ? 1 : 0, 'Data CRM diperbarui otomatis tiap 30 menit. Angka 1 berarti sinkron belum pernah jalan, rusak, atau sudah lebih dari 2 jam.', 'bad'],
  ];

  return (
    <div className="space-y-5" data-testid="manager-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className={`flex items-center gap-2 text-xl font-bold ${s.head}`}><BarChart3 className="h-5 w-5 text-brand-500" /> Dashboard Manager</h2>
          <p className={`text-xs ${s.muted}`}>Data langsung dari WHISys • diperbarui {new Date(report.generatedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' })} WIB • hanya baca</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => exportGroups(filtered)} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium ${s.chip}`} data-testid="manager-export"><Download className="h-3.5 w-3.5" /> Unduh CSV</button>
          <button type="button" onClick={load} disabled={loading} className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-xs font-semibold text-white hover:bg-brand-500 disabled:opacity-60" data-testid="manager-refresh"><RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Muat ulang</button>
        </div>
      </div>
      {error && <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-500" role="alert">{error}</div>}

      {/* Bulan ini vs bulan lalu (selalu semua data, tidak terpengaruh filter) */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="manager-month-cmp">
        <Kpi s={s} label={`Kas masuk ${monthLabel(cmp.cur)} (tgl 1–${cmp.day})`} value={rpShort(cmp.a.kas)} sub={<Delta cur={cmp.a.kas} prev={cmp.b.kas} cmp={cmp} />} tone="good" />
        <Kpi s={s} label={`Pemesanan baru ${monthLabel(cmp.cur)} (tgl 1–${cmp.day})`} value={`${cmp.a.count} (${cmp.a.pax} pax)`} sub={<Delta cur={cmp.a.count} prev={cmp.b.count} cmp={cmp} />} />
        <Kpi s={s} label={`Tagihan baru ${monthLabel(cmp.cur)} (tgl 1–${cmp.day})`} value={rpShort(cmp.a.tagihan)} sub={<Delta cur={cmp.a.tagihan} prev={cmp.b.tagihan} cmp={cmp} />} />
        <Kpi s={s} label="Sisa tagihan seluruh pemesanan" value={rpShort(sumBy(groups, 'outstanding'))} sub={`${groups.filter((g) => g.outstanding > 0).length} pemesanan belum lunas`} tone="warn" />
      </div>

      {/* Filter */}
      <div className={`rounded-xl border p-3 ${s.card}`} data-testid="manager-filters">
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <label className="flex flex-col gap-1"><span className={s.muted}>Tgl pesan dari</span><select className={sel} value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} data-testid="manager-f-from"><option value="">Awal</option>{opts.months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className={s.muted}>sampai</span><select className={sel} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} data-testid="manager-f-to"><option value="">Akhir</option>{opts.months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className={s.muted}>TC closing</span><select className={sel} value={f.sales} onChange={(e) => setF({ ...f, sales: e.target.value })} data-testid="manager-f-sales"><option value="">Semua</option>{opts.sales.map((x) => <option key={x}>{x}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className={s.muted}>Sumber lead</span><select className={sel} value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}><option value="">Semua</option>{opts.sources.map((x) => <option key={x}>{x}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className={s.muted}>Paket</span><select className={`${sel} max-w-[16rem]`} value={f.pkg} onChange={(e) => setF({ ...f, pkg: e.target.value })}><option value="">Semua</option>{opts.pkgs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className={s.muted}>Status bayar</span><select className={sel} value={f.state} onChange={(e) => setF({ ...f, state: e.target.value })}><option value="">Semua</option><option value="LUNAS">Lunas</option><option value="DP">Belum lunas</option></select></label>
          {filterOn && <button type="button" onClick={() => setF({ from: '', to: '', sales: '', source: '', pkg: '', state: '' })} className={`rounded-lg px-3 py-1.5 ${s.chip}`} data-testid="manager-f-reset">Hapus filter</button>}
        </div>
        <p className={`mt-2 text-[11px] ${s.muted}`} data-testid="manager-filter-info">{filterOn ? `Menampilkan ${filtered.length} dari ${groups.length} pemesanan sesuai filter.` : `Menampilkan semua ${groups.length} pemesanan aktif.`} Filter berlaku untuk semua tab di bawah (kecuali kartu bulan ini di atas).</p>
      </div>

      <div className="flex flex-wrap gap-1" role="tablist">
        {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)} data-testid={`manager-tab-${k}`} className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${tab === k ? 'bg-brand-600 text-white' : s.chip}`}>{label}</button>)}
      </div>

      {tab === 'ringkasan' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="manager-kpi">
            <Kpi s={s} testid="kpi-count" label="Pemesanan aktif" value={nf.format(kpi.count)} sub={`${nf.format(kpi.pax)} peserta`} />
            <Kpi s={s} testid="kpi-total" label="Total tagihan" value={rpShort(kpi.total)} sub={rp(kpi.total)} />
            <Kpi s={s} testid="kpi-paid" label="Terbayar" value={rpShort(kpi.paid)} sub={`${fp(kpi.rate)}% dari tagihan`} tone="good" />
            <Kpi s={s} testid="kpi-out" label="Sisa tagihan (piutang)" value={rpShort(kpi.out)} sub={rp(kpi.out)} tone="warn" />
            <Kpi s={s} testid="kpi-lunas" label="Pemesanan lunas" value={`${kpi.lunas} / ${kpi.count}`} sub={`${fp(pct(kpi.lunas, kpi.count))}% lunas`} />
            <Kpi s={s} label="Rata-rata per pemesanan" value={rpShort(kpi.avg)} />
            <Kpi s={s} label="Rata-rata per peserta" value={rpShort(kpi.avgPax)} />
            <Kpi s={s} label="Dibatalkan / reschedule" value={`${report.cancelled.length} / ${report.rescheduled}`} sub="seluruh waktu (tidak terkena filter)" tone={report.cancelled.length ? 'warn' : 'base'} />
          </div>
          <Card s={s} title="Tren bulanan" note="Tagihan = pemesanan baru menurut bulan pesan. Kas masuk = setoran menurut bulan tercatat (WIB)." testid="manager-trend">
            <MonthChart s={s} isDark={isDark} data={monthly.slice(-12)} />
            <div className="mt-4">
              <DataTable s={s} columns={[
                { key: 'month', label: 'Bulan', render: (r) => monthLabel(r.month) }, { key: 'count', label: 'Pemesanan baru', align: 'right' }, { key: 'pax', label: 'Peserta', align: 'right' },
                { key: 'tagihan', label: 'Tagihan baru', align: 'right', render: (r) => rp(r.tagihan) }, { key: 'trx', label: 'Transaksi setoran', align: 'right' }, { key: 'kas', label: 'Kas masuk', align: 'right', render: (r) => rp(r.kas) },
              ]} rows={monthly} defaultSort={{ key: 'month', dir: 'desc' }} footer={{ month: 'Total', count: sumBy(monthly, 'count'), pax: sumBy(monthly, 'pax'), tagihan: rp(sumBy(monthly, 'tagihan')), trx: sumBy(monthly, 'trx'), kas: rp(sumBy(monthly, 'kas')) }} testid="manager-monthly-table" />
            </div>
          </Card>
          <div className="grid gap-5 lg:grid-cols-2">
            <Card s={s} title="Perhatian utama" note="Dihitung dari pemesanan sesuai filter.">
              <ul className="space-y-2 text-xs" data-testid="manager-attention">
                <li className="flex justify-between gap-3"><span>Belum lunas &amp; berangkat ≤ 14 hari</span><b className="text-rose-500">{buckets[1].count} pemesanan • {rpShort(buckets[1].out)}</b></li>
                <li className="flex justify-between gap-3"><span>Sudah berangkat tapi masih ada sisa tagihan</span><b className="text-rose-500">{buckets[0].count} pemesanan • {rpShort(buckets[0].out)}</b></li>
                <li className="flex justify-between gap-3"><span>Belum lunas &amp; berangkat 15–30 hari</span><b className="text-amber-500">{buckets[2].count} pemesanan • {rpShort(buckets[2].out)}</b></li>
                <li className="flex justify-between gap-3"><span>Masalah kualitas data</span><b className={q2.payMismatch + q2.noDeparture + q2.packageMissing > 0 ? 'text-rose-500' : 'text-emerald-500'}>{q2.payMismatch + q2.noDeparture + q2.packageMissing > 0 ? `${q2.payMismatch + q2.noDeparture + q2.packageMissing} kritis` : 'tidak ada yang kritis'}</b></li>
              </ul>
            </Card>
            <Card s={s} title="Tipe kamar (peserta)" note="Jumlah peserta per tipe kamar pada pemesanan terfilter.">
              <div className="space-y-2 text-xs" data-testid="manager-rooms">
                {roomAgg.map(([k, n]) => <div key={k}><div className="mb-1 flex justify-between"><span>{k}</span><b>{n} ({fp(pct(n, kpi.pax))}%)</b></div><Bar s={s} value={n} max={Math.max(...roomAgg.map((r) => r[1]))} /></div>)}
                {!roomAgg.length && <p className={s.muted}>Tidak ada data.</p>}
              </div>
            </Card>
          </div>
          <Card s={s} title="Seat menipis (berangkat mendatang)" note={`Paket aktif dengan sisa 1–${SEAT_LOW} seat, paling sedikit di atas. Rincian lengkap ada di tab Ketersediaan Seat.`} testid="manager-low-seat"
            right={<button type="button" onClick={() => setTab('seat')} className={`rounded-lg px-3 py-1.5 text-xs font-medium ${s.chip}`} data-testid="manager-low-seat-more">Lihat semua seat</button>}>
            {lowSeatList.length ? (
              <ul className="space-y-2 text-xs">
                {lowSeatList.slice(0, 8).map((p) => <li key={p.id} className="flex justify-between gap-3"><span><b>{p.name}</b> <span className={s.muted}>• {p.code} • {fmtDate(p.departure)}</span></span><b className="whitespace-nowrap text-amber-500">sisa {p.seatLeft} seat</b></li>)}
                {lowSeatList.length > 8 && <li className={s.muted}>+ {lowSeatList.length - 8} paket lain</li>}
              </ul>
            ) : <p className={`text-xs ${s.muted}`}>Tidak ada paket dengan seat menipis.</p>}
          </Card>
        </div>
      )}

      {tab === 'hariini' && dayView && (
        <div className="space-y-5" data-testid="manager-day">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 className={`text-sm font-bold ${s.head}`}>Closing &amp; transaksi {dayView.day === today ? 'hari ini' : 'tanggal terpilih'} — <span data-testid="day-label">{fmtDate(dayView.day)}</span></h3>
              <p className={`text-[11px] ${s.muted}`}>Satu closing = satu pemesanan (kode grup) yang dibuat pada tanggal itu (WIB). Transaksi = setoran yang tercatat pada tanggal itu. Tab ini memakai semua data dan tidak terkena filter di atas.</p>
            </div>
            <div className="flex flex-wrap items-end gap-2 text-xs">
              <button type="button" onClick={() => setDayPick('')} aria-pressed={dayView.day === today} className={`rounded-full px-3 py-1.5 font-semibold ${dayView.day === today ? 'bg-brand-600 text-white' : s.chip}`} data-testid="day-today">Hari ini</button>
              <button type="button" onClick={() => setDayPick(addDays(today, -1))} aria-pressed={dayView.day === addDays(today, -1)} className={`rounded-full px-3 py-1.5 font-semibold ${dayView.day === addDays(today, -1) ? 'bg-brand-600 text-white' : s.chip}`} data-testid="day-yesterday">Kemarin</button>
              <label className="flex flex-col gap-1"><span className={s.muted}>Pilih tanggal</span><input type="date" className={sel} value={dayView.day} max={today} onChange={(e) => setDayPick(e.target.value && e.target.value < today ? e.target.value : '')} data-testid="day-input" /></label>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3" data-testid="manager-day-kpi">
            <Kpi s={s} testid="day-kpi-count" label="Closing / order" value={nf.format(dayView.count)} sub={<span>{nf.format(dayView.pax)} peserta • kemarin {dayView.prev.count} ({dayView.prev.pax} peserta)</span>} />
            <Kpi s={s} testid="day-kpi-total" label="Nilai tagihan closing" value={rpShort(dayView.total)} sub={`${rp(dayView.total)} • terbayar sejauh ini ${rp(dayView.paid)}`} />
            <Kpi s={s} testid="day-kpi-trx" label="Transaksi (setoran masuk)" value={nf.format(dayView.trx)} sub={`${rp(dayView.kas)} • kemarin ${dayView.prev.trx} trx / ${rpShort(dayView.prev.kas)}`} tone="good" />
            <Kpi s={s} testid="day-kpi-avg-trx" label="Rata-rata per transaksi" value={dayView.trx ? rpShort(dayView.avgTrx) : '-'} sub={dayView.trx ? rp(dayView.avgTrx) : 'belum ada transaksi'} />
            <Kpi s={s} testid="day-kpi-avg-order" label="Rata-rata nilai per closing" value={dayView.count ? rpShort(dayView.avgOrder) : '-'} sub={dayView.count ? rp(dayView.avgOrder) : 'belum ada closing'} />
            <Kpi s={s} testid="day-kpi-avg-pax" label="Rata-rata per peserta" value={dayView.pax ? rpShort(dayView.avgPax) : '-'} sub={dayView.pax ? rp(dayView.avgPax) : 'belum ada peserta'} />
          </div>
          {(dayView.internal.length > 0 || dayView.cancelled.length > 0) && (
            <p className={`text-[11px] ${s.muted}`} data-testid="day-notes">
              {dayView.internal.length > 0 && <span>Tidak termasuk {dayView.internal.length} perpindahan saldo internal ({rp(dayView.internalAmount)}: Saldo Deposit / Pindah ke Deposit / Carry-Over Reschedule). </span>}
              {dayView.cancelled.length > 0 && <span>Pembatalan pada tanggal ini: {dayView.cancelled.length} booking (tidak mengurangi angka closing di atas).</span>}
            </p>
          )}
          <div className="grid gap-5 lg:grid-cols-2">
            <Card s={s} title="Closing per sales (TC closing)" testid="day-by-sales">
              <DataTable s={s} rows={dayView.bySales} defaultSort={{ key: 'count', dir: 'desc' }} empty="Belum ada closing pada tanggal ini." testid="day-by-sales-table"
                columns={[{ key: 'key', label: 'Sales' }, { key: 'count', label: 'Closing', align: 'right' }, { key: 'pax', label: 'Peserta', align: 'right' }, { key: 'total', label: 'Tagihan', align: 'right', render: (r) => rp(r.total) }, { key: 'avg', label: 'Rata-rata', align: 'right', value: (r) => (r.count ? r.total / r.count : 0), render: (r) => rp(r.count ? r.total / r.count : 0) }]}
                footer={{ key: 'Total', count: dayView.count, pax: dayView.pax, total: rp(dayView.total), avg: rp(dayView.avgOrder) }} />
            </Card>
            <Card s={s} title="Closing per paket" testid="day-by-package">
              <DataTable s={s} rows={dayView.pkgAgg} defaultSort={{ key: 'count', dir: 'desc' }} empty="Belum ada closing pada tanggal ini." testid="day-by-package-table"
                columns={[{ key: 'name', label: 'Paket', className: 'min-w-[12rem]', render: (r) => <span><b>{r.name}</b><span className={`block ${s.muted}`}>{r.code}{r.departure ? ` • berangkat ${fmtDate(r.departure)}` : ''}</span></span> }, { key: 'count', label: 'Closing', align: 'right' }, { key: 'pax', label: 'Peserta', align: 'right' }, { key: 'total', label: 'Tagihan', align: 'right', render: (r) => rp(r.total) }]}
                footer={{ name: 'Total', count: dayView.count, pax: dayView.pax, total: rp(dayView.total) }} />
            </Card>
          </div>
          <Card s={s} title="Daftar closing" testid="day-orders"
            right={<button type="button" onClick={() => downloadCsv(`closing-${dayView.day}.csv`, ['Kode', 'Pemesan', 'Paket', 'Kode paket', 'Berangkat', 'Pax', 'Tagihan', 'Terbayar', 'Status', 'TC closing', 'Dicatat oleh', 'Sumber'], dayView.groups.map((g) => [g.code, g.orderer, g.packageName, g.packageCode, g.departure, g.pax, g.total, g.paid, STATE_LABEL[g.state] || g.state, g.sales, g.createdBy, g.source]))} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium ${s.chip}`} data-testid="day-orders-export"><Download className="h-3.5 w-3.5" /> CSV</button>}>
            <DataTable s={s} rows={dayView.groups} defaultSort={{ key: 'total', dir: 'desc' }} empty="Belum ada closing pada tanggal ini." testid="day-orders-table"
              columns={[{ key: 'code', label: 'Kode' }, { key: 'orderer', label: 'Pemesan' }, { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' }, { key: 'pax', label: 'Pax', align: 'right' }, { key: 'total', label: 'Tagihan', align: 'right', render: (g) => rp(g.total) }, { key: 'paid', label: 'Terbayar', align: 'right', render: (g) => rp(g.paid) }, { key: 'state', label: 'Status', render: (g) => STATE_LABEL[g.state] || g.state }, { key: 'sales', label: 'Sales' }, { key: 'source', label: 'Sumber' }]} />
          </Card>
          <Card s={s} title="Transaksi (setoran masuk)" testid="day-trx"
            right={<button type="button" onClick={() => downloadCsv(`transaksi-${dayView.day}.csv`, ['Kode pemesanan', 'Pemesan', 'Paket', 'Sales', 'Metode', 'Tahap', 'Jumlah', 'Internal'], dayView.trxRows.map((p) => [p.group, p.orderer, p.packageName, p.sales, p.method, p.stage, p.amount, p.isInternal ? 'ya' : '']))} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium ${s.chip}`} data-testid="day-trx-export"><Download className="h-3.5 w-3.5" /> CSV</button>}>
            <div className="mb-3 flex flex-wrap gap-2 text-[11px]" data-testid="day-by-method">{dayView.byMethod.map((m) => <span key={m.key} className={`rounded-full px-2.5 py-1 ${s.chip}`}>{m.key}: <b>{m.trx}</b> trx • {rp(m.amount)}</span>)}</div>
            <DataTable s={s} rows={dayView.trxRows} defaultSort={{ key: 'amount', dir: 'desc' }} empty="Belum ada transaksi pada tanggal ini." testid="day-trx-table"
              columns={[{ key: 'group', label: 'Kode pemesanan' }, { key: 'orderer', label: 'Pemesan' }, { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' }, { key: 'sales', label: 'Sales' }, { key: 'method', label: 'Metode', render: (p) => <span>{p.method}{p.isInternal ? <span className={s.muted}>{' (internal)'}</span> : null}</span> }, { key: 'stage', label: 'Tahap' }, { key: 'amount', label: 'Jumlah', align: 'right', render: (p) => rp(p.amount) }]} />
          </Card>
        </div>
      )}

      {tab === 'seat' && (
        <div className="space-y-5" data-testid="manager-seat">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5" data-testid="manager-seat-kpi">
            <Kpi s={s} testid="seat-kpi-paket" label="Paket" value={nf.format(seatKpi.n)} sub={seatF.upcoming ? 'belum berangkat' : 'semua keberangkatan'} />
            <Kpi s={s} testid="seat-kpi-left" label="Total sisa seat" value={nf.format(seatKpi.left)} sub={`dari ${nf.format(seatKpi.quota)} kuota • terisi ${nf.format(seatKpi.filled)} (${fp(pct(seatKpi.filled, seatKpi.quota))}%)`} tone="good" />
            <Kpi s={s} testid="seat-kpi-open" label="Paket tersedia" value={nf.format(seatKpi.open)} sub={`sisa lebih dari ${SEAT_LOW} seat`} />
            <Kpi s={s} testid="seat-kpi-low" label={`Seat menipis (1–${SEAT_LOW})`} value={nf.format(seatKpi.low)} sub="paket perlu didorong" tone={seatKpi.low ? 'warn' : 'base'} />
            <Kpi s={s} testid="seat-kpi-sold" label="Sold out" value={nf.format(seatKpi.sold)} sub="sisa seat 0" tone={seatKpi.sold ? 'bad' : 'base'} />
          </div>
          <Card s={s} title="Ketersediaan seat per paket" note={`Sisa seat = angka resmi di data paket (sama dengan katalog publik dan form Booking). Status: Tersedia > ${SEAT_LOW} seat, Menipis 1–${SEAT_LOW} seat, Sold out = kuota terisi penuh. Tab ini tidak terkena filter di atas.`} testid="manager-seat-card"
            right={<button type="button" onClick={() => downloadCsv(`ketersediaan-seat-${today}.csv`, ['Berangkat', 'Kode', 'Paket', 'Tipe', 'Kuota', 'Terisi', 'Sisa seat', 'Status', 'Booking aktif', 'Selisih vs booking'], seatRows.map((p) => [p.departure, p.code, p.name, p.type, p.quota, p.filled, p.seatLeft, SEAT_LABEL[p.st], p.booked, p.seatDiff]))} className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium ${s.chip}`} data-testid="manager-seat-export"><Download className="h-3.5 w-3.5" /> CSV</button>}>
            <div className="mb-3 flex flex-wrap items-end gap-2 text-xs" data-testid="manager-seat-filters">
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Status seat">
                {[['', 'Semua'], ['open', 'Tersedia'], ['low', 'Menipis'], ['sold', 'Sold out']].map(([k, label]) => <button key={k || 'all'} type="button" aria-pressed={seatF.status === k} onClick={() => setSeatF((v) => ({ ...v, status: k }))} data-testid={`seat-f-${k || 'all'}`} className={`rounded-full px-3 py-1.5 font-semibold ${seatF.status === k ? 'bg-brand-600 text-white' : s.chip}`}>{label}</button>)}
              </div>
              <label className="flex flex-col gap-1"><span className={s.muted}>Tipe</span><select className={sel} value={seatF.type} onChange={(e) => setSeatF((v) => ({ ...v, type: e.target.value }))} data-testid="seat-f-type"><option value="">Semua</option>{seatTypes.map((x) => <option key={x}>{x}</option>)}</select></label>
              <label className="flex flex-col gap-1"><span className={s.muted}>Cari paket</span><span className="relative"><Search className={`pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 ${s.muted}`} /><input className={`${sel} pl-7`} value={seatF.q} onChange={(e) => setSeatF((v) => ({ ...v, q: e.target.value }))} placeholder="nama / kode" data-testid="seat-f-q" /></span></label>
              <label className="flex items-center gap-2 pb-1.5"><input type="checkbox" checked={seatF.upcoming} onChange={(e) => setSeatF((v) => ({ ...v, upcoming: e.target.checked }))} data-testid="seat-f-upcoming" /> Hanya yang belum berangkat</label>
              <label className="flex items-center gap-2 pb-1.5"><input type="checkbox" checked={seatF.inactive} onChange={(e) => setSeatF((v) => ({ ...v, inactive: e.target.checked }))} data-testid="seat-f-inactive" /> Termasuk paket nonaktif</label>
            </div>
            <DataTable s={s} pageSize={25} defaultSort={{ key: 'departure', dir: 'asc' }} rows={seatRows} empty="Tidak ada paket sesuai pilihan." testid="manager-seat-table"
              columns={[
                { key: 'departure', label: 'Berangkat', render: (p) => <span>{fmtDate(p.departure)}{p.daysTo != null && <span className={`block ${s.muted}`}>{p.daysTo < 0 ? 'sudah berangkat' : p.daysTo === 0 ? 'hari ini' : `${p.daysTo} hari lagi`}</span>}</span> },
                { key: 'name', label: 'Paket', className: 'min-w-[14rem]', render: (p) => <span><b>{p.name}</b><span className={`block ${s.muted}`}>{p.code}{p.type ? ` • ${p.type}` : ''}{p.isActive ? '' : ' • nonaktif'}</span></span> },
                { key: 'quota', label: 'Kuota', align: 'right' },
                { key: 'filled', label: 'Terisi', align: 'right' },
                { key: 'seatLeft', label: 'Sisa seat', align: 'right', render: (p) => <b className={`text-sm ${p.st === 'sold' ? 'text-rose-500' : p.st === 'low' ? 'text-amber-500' : ''}`} data-testid="seat-left">{p.seatLeft}</b> },
                { key: 'st', label: 'Status', value: (p) => ['sold', 'low', 'open', 'none'].indexOf(p.st), render: (p) => <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${SEAT_CLS[p.st]}`} data-testid="seat-status">{SEAT_LABEL[p.st]}</span> },
                { key: 'occ', label: 'Okupansi', value: (p) => (p.quota ? p.filled / p.quota : 0), className: 'min-w-[8rem]', render: (p) => <div><div className="mb-1 text-right">{p.quota ? `${fp(pct(p.filled, p.quota))}%` : '-'}</div><Bar s={s} value={p.filled} max={p.quota} color={p.st === 'sold' ? 'bg-rose-500' : p.st === 'low' ? 'bg-amber-500' : 'bg-brand-600'} /></div> },
                { key: 'booked', label: 'Booking aktif', align: 'right', render: (p) => <span title={p.seatDiff !== 0 ? `Sisa seat resmi ${p.seatLeft}, hitungan dari booking aktif ${Math.max(0, p.quota - p.booked)} (selisih ${p.seatDiff > 0 ? '+' : ''}${p.seatDiff})` : ''}>{p.booked}{p.seatDiff !== 0 && <AlertTriangle className="ml-1 inline h-3 w-3 text-amber-500" aria-label="selisih" data-testid="seat-diff" />}</span> },
              ]} footer={{ departure: 'Total', quota: nf.format(sumBy(seatRows, 'quota')), filled: nf.format(sumBy(seatRows, 'filled')), seatLeft: nf.format(sumBy(seatRows.filter((p) => p.quota > 0), 'seatLeft')), booked: nf.format(sumBy(seatRows, 'booked')) }} />
            {seatKpi.diff > 0 && <p className={`mt-3 text-[11px] ${s.muted}`} data-testid="seat-diff-note"><AlertTriangle className="mr-1 inline h-3 w-3 text-amber-500" />{seatKpi.diff} paket punya sisa seat resmi yang berbeda dari kuota dikurangi booking aktif (tanda segitiga pada kolom Booking aktif, arahkan kursor untuk rinciannya). Bisa terjadi karena kuota diubah manual, booking dibatalkan/dipindah, atau data lama; sisa seat resmi tetap yang dipakai katalog dan form Booking.</p>}
          </Card>
        </div>
      )}

      {tab === 'piutang' && (
        <div className="space-y-5">
          <Card s={s} title="Umur piutang menurut jarak keberangkatan" note="Semakin dekat keberangkatan, semakin mendesak penagihan. Hanya pemesanan yang masih punya sisa tagihan." testid="manager-aging">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              {buckets.map((b) => <Kpi key={b.label} s={s} label={b.label} value={rpShort(b.out)} sub={`${b.count} pemesanan • ${b.pax} pax`} tone={b.out > 0 ? b.tone : 'base'} />)}
            </div>
            <p className={`mt-3 text-[11px] ${s.muted}`}>Total piutang terfilter: <b>{rp(kpi.out)}</b> dari {outstandingRows.length} pemesanan. Pemesanan tanpa tanggal berangkat tidak masuk kotak di atas ({outstandingRows.filter((g) => g.daysToDeparture == null).length}).</p>
          </Card>
          <Card s={s} title="Daftar penagihan (berangkat terdekat dulu)" right={<button type="button" onClick={() => exportGroups(outstandingRows)} className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs ${s.chip}`}><Download className="h-3 w-3" /> CSV</button>}>
            <DataTable s={s} testid="manager-piutang-table" pageSize={25} defaultSort={{ key: 'daysToDeparture', dir: 'asc' }} rows={outstandingRows}
              rowClass={(g) => (g.daysToDeparture != null && g.daysToDeparture <= 14 ? (isDark ? 'bg-rose-500/5' : 'bg-rose-50') : '')}
              columns={[
                { key: 'code', label: 'Kode', render: (g) => <span className="font-semibold">{g.code}</span> }, { key: 'orderer', label: 'Pemesan' }, { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' },
                { key: 'departure', label: 'Berangkat', render: (g) => fmtDate(g.departure) },
                { key: 'daysToDeparture', label: 'H-', align: 'right', value: (g) => (g.daysToDeparture == null ? 9999 : g.daysToDeparture), render: (g) => (g.daysToDeparture == null ? '-' : g.daysToDeparture < 0 ? `lewat ${-g.daysToDeparture} hr` : `${g.daysToDeparture} hr`) },
                { key: 'pax', label: 'Pax', align: 'right' }, { key: 'total', label: 'Tagihan', align: 'right', render: (g) => rp(g.total) }, { key: 'paid', label: 'Terbayar', align: 'right', render: (g) => rp(g.paid) },
                { key: 'outstanding', label: 'Sisa', align: 'right', render: (g) => <b>{rp(g.outstanding)}</b> }, { key: 'lastPay', label: 'Setoran terakhir', render: (g) => fmtDate(g.lastPay) }, { key: 'sales', label: 'TC closing' },
              ]} footer={{ code: 'Total', pax: sumBy(outstandingRows, 'pax'), total: rp(sumBy(outstandingRows, 'total')), paid: rp(sumBy(outstandingRows, 'paid')), outstanding: rp(sumBy(outstandingRows, 'outstanding')) }} empty="Tidak ada piutang pada filter ini." />
          </Card>
        </div>
      )}

      {tab === 'keberangkatan' && (
        <Card s={s} title="Keberangkatan & okupansi paket" note="Okupansi = booking aktif ÷ kuota (sama dengan dashboard utama). Tagihan/terbayar dihitung dari booking aktif paket tersebut."
          right={<label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={onlyUpcoming} onChange={(e) => setOnlyUpcoming(e.target.checked)} data-testid="manager-only-upcoming" /> Hanya yang belum berangkat</label>} testid="manager-packages">
          <DataTable s={s} pageSize={25} defaultSort={{ key: 'departure', dir: 'asc' }} rows={pkgs} empty="Tidak ada paket." testid="manager-packages-table"
            columns={[
              { key: 'departure', label: 'Berangkat', render: (p) => fmtDate(p.departure) },
              { key: 'name', label: 'Paket', className: 'min-w-[14rem]', render: (p) => <span><b>{p.name}</b><span className={`block ${s.muted}`}>{p.code}{p.isActive ? '' : ' • nonaktif'}</span></span> },
              { key: 'booked', label: 'Terisi / kuota', value: (p) => (p.quota ? p.booked / p.quota : 0), className: 'min-w-[9rem]', render: (p) => <div><div className="mb-1 flex justify-between"><span>{p.booked} / {p.quota}</span><span className={p.booked > p.quota ? 'font-bold text-rose-500' : s.muted}>{p.quota ? `${fp(pct(p.booked, p.quota))}%` : '-'}</span></div><Bar s={s} value={p.booked} max={p.quota} color={p.booked > p.quota ? 'bg-rose-500' : p.quota && p.booked / p.quota >= 0.9 ? 'bg-emerald-500' : 'bg-brand-600'} /></div> },
              { key: 'remaining', label: 'Sisa seat', align: 'right' }, { key: 'groups', label: 'Pemesanan', align: 'right' },
              { key: 'total', label: 'Tagihan', align: 'right', render: (p) => rp(p.total) }, { key: 'paid', label: 'Terbayar', align: 'right', render: (p) => rp(p.paid) }, { key: 'outstanding', label: 'Sisa tagihan', align: 'right', render: (p) => rp(p.outstanding) },
              { key: 'rate', label: '% terkumpul', align: 'right', value: (p) => pct(p.paid, p.total), render: (p) => (p.total ? `${fp(pct(p.paid, p.total))}%` : '-') },
            ]} footer={{ departure: 'Total', booked: `${sumBy(pkgs, 'booked')} / ${sumBy(pkgs, 'quota')}`, remaining: sumBy(pkgs, 'remaining'), groups: sumBy(pkgs, 'groups'), total: rp(sumBy(pkgs, 'total')), paid: rp(sumBy(pkgs, 'paid')), outstanding: rp(sumBy(pkgs, 'outstanding')) }} />
          <p className={`mt-3 text-[11px] ${s.muted}`}>Catatan: tab ini memakai pilihan Paket pada filter, tetapi tidak terkena filter tanggal pesan, TC closing, sumber, dan status.</p>
        </Card>
      )}

      {tab === 'tim' && (
        <div className="space-y-5">
          <Card s={s} title="Kinerja per TC closing" note="TC closing = orang yang membawa closing (tercatat di booking, diambil dari ID sehingga nama berbeda untuk orang yang sama digabung)." testid="manager-sales">
            <DataTable s={s} columns={aggCols('TC closing')} rows={salesAgg} defaultSort={{ key: 'paid', dir: 'desc' }} footer={aggFooter(salesAgg)} />
          </Card>
          <Card s={s} title="Pemesanan baru per TC closing, 4 bulan terakhir (pada data terfilter)">
            <DataTable s={s} rows={salesAgg.map((a) => ({ key: a.key, ...Object.fromEntries(salesMonths.map((m) => [m, filtered.filter((g) => g.sales === a.key && g.created.slice(0, 7) === m).length])) }))}
              columns={[{ key: 'key', label: 'TC closing' }, ...salesMonths.map((m) => ({ key: m, label: monthLabel(m), align: 'right' }))]} />
          </Card>
          <Card s={s} title="Sumber lead" note="Dari isian 'sumber lead' pada booking di WHISys." testid="manager-sources">
            <DataTable s={s} columns={aggCols('Sumber lead')} rows={sourceAgg} defaultSort={{ key: 'paid', dir: 'desc' }} footer={aggFooter(sourceAgg)} />
          </Card>
          <Card s={s} title="Dicatat oleh (admin yang memasukkan booking)" note="Beda dengan TC closing: ini siapa yang menginput data di WHISys.">
            <DataTable s={s} columns={aggCols('Pencatat')} rows={creatorAgg} defaultSort={{ key: 'count', dir: 'desc' }} />
          </Card>
        </div>
      )}

      {tab === 'crm' && (() => {
        const c = report.crm;
        if (!c || !c.available) return (
          <Card s={s} title="Funnel CRM" testid="manager-crm"><div className={`rounded-lg border border-dashed px-4 py-8 text-center text-xs ${s.muted}`} data-testid="manager-crm-empty">Data CRM belum tersinkron ke WHISys{c?.reason ? ` (${c.reason})` : ''}. Sinkron berjalan otomatis tiap 30 menit setelah CRM diaktifkan.</div></Card>);
        const cv = c.coverage || {}, sm = c.summary || {}, cd = sm.closeDefs || {};
        const ORDER = ['Basic', 'Survey', 'Ready', 'Hot', 'Deal/Closing', 'Gagal Closing', 'Drop', 'Mitra', '(belum ada status)'];
        const statusRows = Object.entries(sm.byStatus || {}).sort((a, b) => (ORDER.indexOf(a[0]) + 1 || 99) - (ORDER.indexOf(b[0]) + 1 || 99));
        const maxStatus = Math.max(1, ...statusRows.map((r) => r[1]));
        const stageMax = Math.max(1, ...(sm.stageSales || []).map((r) => r.count));
        const syncTime = new Date(c.syncedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' });
        const cohort = (c.monthly || []).map((r) => ({ ...r, rate: pct(r.booked, r.leads), key: r.m }));
        return (
          <div className="space-y-5" data-testid="manager-crm">
            <div className={`rounded-xl border px-4 py-3 text-xs ${c.stale || c.broken ? 'border-amber-500/50 bg-amber-500/10 text-amber-600' : `${s.card} ${s.muted}`}`} data-testid="manager-crm-sync">
              {c.broken ? 'Data CRM di WHISys rusak (potongan hilang). Menunggu sinkron berikutnya.' : <>Data CRM terakhir diterima <b>{syncTime} WIB</b> ({c.ageMinutes} menit lalu){c.stale ? ' — SUDAH LEBIH DARI 2 JAM, cek sinkron di server CRM.' : '.'} {fp(c.persons)} orang (satu nomor HP = satu orang).</>}
            </div>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Kpi s={s} testid="crm-kpi-persons" label="Lead di CRM (orang)" value={nf.format(sm.persons || 0)} sub={`${nf.format(sm.rows || 0)} baris chat • ${nf.format(sm.noPhone || 0)} tanpa nomor HP`} />
              <Kpi s={s} label="Lead baru 7 hari / 30 hari" value={`${nf.format(sm.new7 || 0)} / ${nf.format(sm.new30 || 0)}`} />
              <Kpi s={s} label="Belum ditugaskan ke agent" value={nf.format(sm.unassigned || 0)} tone={sm.unassigned ? 'warn' : 'base'} sub={`${fp(pct(sm.unassigned || 0, sm.persons || 0))}% dari lead`} />
              <Kpi s={s} testid="crm-kpi-coverage" label="Pemesanan terlacak ke lead CRM" value={`${cv.matched} / ${cv.groups}`} sub={`${fp(pct(cv.matched, cv.groups))}% • uang terlacak ${fp(pct(cv.paidMatched, cv.paidAll))}%`} tone={pct(cv.matched, cv.groups) < 60 ? 'warn' : 'good'} />
            </div>
            <Card s={s} title="Seberapa lengkap pencocokan CRM ↔ WHISys" note="Pemesanan dicocokkan lewat nomor HP pemesan/peserta. Pemesanan yang tidak cocok tetap masuk semua angka uang di tab lain; hanya jejak lead-nya yang tidak ada." testid="manager-crm-coverage">
              <div className="space-y-2 text-xs">
                <div className="flex justify-between"><span>Terlacak ke lead CRM</span><b>{cv.matched} pemesanan • {rp(cv.paidMatched)}</b></div><Bar s={s} value={cv.matched} max={cv.groups} color="bg-emerald-500" />
                <div className="flex justify-between"><span>Nomor HP ada di WHISys tapi tidak ada di CRM (pelanggan lama / alumni / offline)</span><b>{cv.phoneNotInCrm}</b></div><Bar s={s} value={cv.phoneNotInCrm} max={cv.groups} color="bg-amber-500" />
                <div className="flex justify-between"><span>Tidak punya nomor HP sama sekali di WHISys</span><b>{cv.noPhone}</b></div><Bar s={s} value={cv.noPhone} max={cv.groups} color="bg-rose-500" />
                <p className={`pt-1 ${s.muted}`}>Uang pada pemesanan tanpa jejak CRM: <b>{rp(c.unmatchedPaid)}</b>. Melengkapi nomor HP jamaah di WHISys akan menaikkan angka terlacak.</p>
                {c.lagDays && <p className={s.muted}>Jarak dari lead masuk CRM sampai booking (yang terlacak): rata-rata <b>{c.lagDays.avg} hari</b>, tengah <b>{c.lagDays.median} hari</b> ({c.lagDays.n} pemesanan).</p>}
              </div>
            </Card>
            <div className="grid gap-5 lg:grid-cols-2">
              <Card s={s} title="Status lead di CRM" note="Per orang, status terakhir.">
                <div className="space-y-2 text-xs" data-testid="manager-crm-status">
                  {statusRows.map(([k, n]) => <div key={k}><div className="mb-1 flex justify-between"><span>{k}</span><b>{nf.format(n)}</b></div><Bar s={s} value={n} max={maxStatus} /></div>)}
                </div>
              </Card>
              <Card s={s} title="'Closing' menurut CRM vs WHISys" note="CRM punya beberapa penanda closing yang angkanya berbeda; WHISys (pemesanan berbayar) adalah angka resmi." testid="manager-crm-closedefs">
                <ul className="space-y-2 text-xs">
                  <li className="flex justify-between"><span>Waktu closing tercatat (closedAt)</span><b>{cd.closedAt}</b></li>
                  <li className="flex justify-between"><span>Status lead = Deal/Closing</span><b>{cd.statusDeal}</b></li>
                  <li className="flex justify-between"><span>Tahap pipeline = Deal</span><b>{cd.stageDeal}</b></li>
                  <li className="flex justify-between"><span>Jurnal aktivitas = Closing</span><b>{cd.journalClosing}</b></li>
                  <li className={`flex justify-between border-t pt-2 ${isDark ? 'border-slate-800' : 'border-slate-200'}`}><span>Ditandai closing oleh salah satu penanda</span><b>{cd.any}</b></li>
                  <li className="flex justify-between"><span>Pemesanan berbayar di WHISys (resmi)</span><b className="text-emerald-500">{cv.groups}</b></li>
                  <li className="flex justify-between"><span>… di antaranya terlacak ke lead CRM</span><b>{cv.matchedPersons} orang • {cv.matched} pemesanan</b></li>
                </ul>
              </Card>
            </div>
            <Card s={s} title="Dari lead jadi booking, per bulan lead masuk" note="Konversi dihitung dari pemesanan yang TERLACAK (angka minimum): sebagian booking tidak punya jejak CRM, jadi persentase sebenarnya bisa lebih tinggi." testid="manager-crm-cohort">
              <DataTable s={s} rows={cohort} defaultSort={{ key: 'm', dir: 'desc' }} columns={[
                { key: 'm', label: 'Bulan lead masuk', render: (r) => monthLabel(r.m) }, { key: 'leads', label: 'Lead', align: 'right' }, { key: 'booked', label: 'Jadi booking (terlacak)', align: 'right' },
                { key: 'rate', label: 'Konversi', align: 'right', render: (r) => `${fp(r.rate)}%` }, { key: 'groups', label: 'Pemesanan', align: 'right' },
                { key: 'total', label: 'Tagihan', align: 'right', render: (r) => rp(r.total) }, { key: 'paid', label: 'Terbayar', align: 'right', render: (r) => rp(r.paid) },
                { key: 'lunas', label: 'Lunas', align: 'right' }, { key: 'avgDays', label: 'Rata² hari ke booking', align: 'right', render: (r) => (r.avgDays == null ? '-' : r.avgDays) },
              ]} footer={{ m: 'Total', leads: sumBy(cohort, 'leads'), booked: sumBy(cohort, 'booked'), rate: `${fp(pct(sumBy(cohort, 'booked'), sumBy(cohort, 'leads')))}%`, groups: sumBy(cohort, 'groups'), total: rp(sumBy(cohort, 'total')), paid: rp(sumBy(cohort, 'paid')), lunas: sumBy(cohort, 'lunas') }} />
            </Card>
            <Card s={s} title="Kinerja agent di CRM" note="Agent = penanggung jawab lead di CRM. Terbayar = uang pemesanan yang terlacak ke lead milik agent itu. FRT = rata-rata menit sampai balasan pertama." testid="manager-crm-agents">
              <DataTable s={s} rows={(c.agents || []).map((a) => ({ ...a, key: a.name }))} defaultSort={{ key: 'paid', dir: 'desc' }} columns={[
                { key: 'name', label: 'Agent' }, { key: 'persons', label: 'Lead', align: 'right' }, { key: 'closedCrm', label: 'Closing (CRM)', align: 'right' }, { key: 'failed', label: 'Gagal closing', align: 'right' },
                { key: 'frtAvg', label: 'FRT (menit)', align: 'right', value: (a) => (a.frtAvg == null ? 99999 : a.frtAvg), render: (a) => (a.frtAvg == null ? '-' : a.frtAvg) },
                { key: 'booked', label: 'Booking terlacak', align: 'right' }, { key: 'paid', label: 'Terbayar', align: 'right', render: (a) => rp(a.paid) }, { key: 'outstanding', label: 'Sisa', align: 'right', value: (a) => a.total - a.paid, render: (a) => rp(a.total - a.paid) },
                { key: 'lunas', label: 'Lunas', align: 'right', render: (a) => `${a.lunas}/${a.groups}` },
              ]} />
            </Card>
            <div className="grid gap-5 lg:grid-cols-2">
              <Card s={s} title="Tahap pipeline Sales" note="Tahap tertinggi tiap orang di Pipeline Sales.">
                <div className="space-y-2 text-xs" data-testid="manager-crm-stages">
                  {(sm.stageSales || []).map((r) => <div key={r.name}><div className="mb-1 flex justify-between"><span>{r.name}</span><b>{nf.format(r.count)}</b></div><Bar s={s} value={r.count} max={stageMax} /></div>)}
                  {!(sm.stageSales || []).length && <p className={s.muted}>Belum ada data.</p>}
                </div>
              </Card>
              <Card s={s} title="Aktivitas jurnal 30 hari terakhir" note="Dari Jurnal Sales di CRM, per penulis.">
                <DataTable s={s} rows={(sm.journals || []).map((j) => ({ ...j, key: j.name }))} defaultSort={{ key: 'total', dir: 'desc' }} empty="Belum ada jurnal 30 hari terakhir." columns={[{ key: 'name', label: 'Penulis' }, { key: 'leadBaru', label: 'Lead baru', align: 'right' }, { key: 'followUp', label: 'Follow up', align: 'right' }, { key: 'closing', label: 'Closing', align: 'right' }, { key: 'gagal', label: 'Gagal', align: 'right' }, { key: 'total', label: 'Total', align: 'right' }]} />
              </Card>
            </div>
            <Card s={s} title="Rekonsiliasi: ditandai closing di CRM tapi belum ada booking" note="Perlu dicek tim: booking belum dibuat di WHISys, atau nomor HP di WHISys berbeda dengan di CRM. Nomor ditampilkan 4 digit terakhir saja." testid="manager-crm-rec1">
              <DataTable s={s} pageSize={15} rows={(c.reconcile?.crmNoBooking || []).map((r, i) => ({ ...r, key: `${r.l4}-${i}` }))} defaultSort={{ key: 'created', dir: 'desc' }} empty="Tidak ada selisih. Semua closing di CRM punya booking." columns={[
                { key: 'name', label: 'Nama di CRM' }, { key: 'l4', label: 'Nomor HP', render: (r) => (r.l4 ? `…${r.l4}` : '-') }, { key: 'agent', label: 'Agent', render: (r) => r.agent || '-' }, { key: 'status', label: 'Status lead', render: (r) => r.status || '-' },
                { key: 'flags', label: 'Penanda closing', render: (r) => r.flags.join(', ') }, { key: 'created', label: 'Lead masuk', render: (r) => fmtDate(r.created) }, { key: 'closed', label: 'Closing (CRM)', render: (r) => fmtDate(r.closed) },
              ]} />
            </Card>
            <Card s={s} title="Rekonsiliasi: ada booking berbayar tapi lead belum ditandai closing di CRM" note="Terlacak ke lead CRM lewat nomor HP, namun tidak ada penanda closing sama sekali di CRM." testid="manager-crm-rec2">
              <DataTable s={s} pageSize={15} rows={(c.reconcile?.bookingNoMark || []).map((r) => ({ ...r, key: r.code }))} defaultSort={{ key: 'paid', dir: 'desc' }} empty="Tidak ada selisih." columns={[
                { key: 'code', label: 'Kode' }, { key: 'orderer', label: 'Pemesan' }, { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' }, { key: 'paid', label: 'Terbayar', align: 'right', render: (r) => rp(r.paid) },
                { key: 'state', label: 'Status', render: (r) => STATE_LABEL[r.state] }, { key: 'agent', label: 'Agent CRM', render: (r) => r.agent || '-' }, { key: 'status', label: 'Status lead di CRM', render: (r) => r.status || '-' }, { key: 'created', label: 'Tgl pesan', render: (r) => fmtDate(r.created) },
              ]} />
            </Card>
            <Card s={s} title="Pemesanan tanpa jejak CRM, menurut sumber lead" note="Uang yang sudah masuk tetapi tidak bisa dihubungkan ke lead di CRM." testid="manager-crm-unmatched">
              <DataTable s={s} rows={(c.unmatchedBySource || []).map((r) => ({ ...r, key: r.source }))} defaultSort={{ key: 'paid', dir: 'desc' }} empty="Semua pemesanan terlacak." columns={[{ key: 'source', label: 'Sumber lead' }, { key: 'groups', label: 'Pemesanan', align: 'right' }, { key: 'paid', label: 'Terbayar', align: 'right', render: (r) => rp(r.paid) }]} />
            </Card>
          </div>);
      })()}

      {tab === 'pembayaran' && (
        <div className="space-y-5">
          <div className="grid gap-5 lg:grid-cols-2">
            <Card s={s} title="Kas masuk per metode pembayaran" testid="manager-methods">
              <DataTable s={s} rows={methodAgg} defaultSort={{ key: 'amount', dir: 'desc' }} columns={[{ key: 'key', label: 'Metode' }, { key: 'trx', label: 'Transaksi', align: 'right' }, { key: 'amount', label: 'Jumlah', align: 'right', render: (r) => rp(r.amount) }, { key: 'share', label: '%', align: 'right', value: (r) => pct(r.amount, sumBy(methodAgg, 'amount')), render: (r) => `${fp(pct(r.amount, sumBy(methodAgg, 'amount')))}%` }]} footer={{ key: 'Total', trx: sumBy(methodAgg, 'trx'), amount: rp(sumBy(methodAgg, 'amount')) }} />
            </Card>
            <Card s={s} title="Kas masuk per tahap" testid="manager-stages">
              <DataTable s={s} rows={stageAgg} defaultSort={{ key: 'amount', dir: 'desc' }} columns={[{ key: 'key', label: 'Tahap' }, { key: 'trx', label: 'Transaksi', align: 'right' }, { key: 'amount', label: 'Jumlah', align: 'right', render: (r) => rp(r.amount) }, { key: 'share', label: '%', align: 'right', value: (r) => pct(r.amount, sumBy(stageAgg, 'amount')), render: (r) => `${fp(pct(r.amount, sumBy(stageAgg, 'amount')))}%` }]} footer={{ key: 'Total', trx: sumBy(stageAgg, 'trx'), amount: rp(sumBy(stageAgg, 'amount')) }} />
            </Card>
          </div>
          <p className={`text-[11px] ${s.muted}`}>Setoran bertahap "(tanpa tahap)" adalah setoran lama yang dicatat sebelum kolom tahap ada. Metode seperti "Saldo Deposit", "Pindah ke Deposit", dan "Carry-Over Reschedule" adalah perpindahan saldo internal, bukan uang baru dari pelanggan; setoran ini tetap dihitung agar total sama dengan "terbayar" di booking ({rp(sumBy(pays.filter((p) => p.internal), 'amount'))} berstatus konversi deposit).</p>
        </div>
      )}

      {tab === 'pembatalan' && (() => {
        const canc = report.cancelled;
        const gross = sumBy(canc, 'paid'), ref = sumBy(canc, 'refund'), forf = sumBy(canc, 'forfeited'), fee = sumBy(canc, 'fee');
        const reasons = [...canc.reduce((m, c) => m.set(c.reason, (m.get(c.reason) || 0) + 1), new Map()).entries()].sort((a, b) => b[1] - a[1]);
        return (
          <div className="space-y-5" data-testid="manager-cancel">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              <Kpi s={s} label="Booking dibatalkan" value={canc.length} /><Kpi s={s} label="Reschedule" value={report.rescheduled} />
              <Kpi s={s} label="Setoran dari booking batal" value={rpShort(gross)} sub={rp(gross)} /><Kpi s={s} label="Dikembalikan (refund)" value={rpShort(ref)} tone="warn" sub={rp(ref)} /><Kpi s={s} label="Hangus / biaya batal" value={rpShort(forf + fee)} sub={`hangus ${rpShort(forf)} • biaya ${rpShort(fee)}`} />
            </div>
            <div className="grid gap-5 lg:grid-cols-3">
              <Card s={s} title="Alasan pembatalan"><ul className="space-y-1.5 text-xs">{reasons.map(([r, n]) => <li key={r} className="flex justify-between gap-3"><span>{r}</span><b>{n}</b></li>)}{!reasons.length && <li className={s.muted}>Belum ada pembatalan.</li>}</ul></Card>
              <div className="lg:col-span-2"><Card s={s} title="Daftar pembatalan (seluruh waktu)">
                <DataTable s={s} pageSize={15} rows={canc} defaultSort={{ key: 'cancelledAt', dir: 'desc' }} columns={[{ key: 'code', label: 'Kode' }, { key: 'packageName', label: 'Paket', className: 'min-w-[12rem]' }, { key: 'cancelledAt', label: 'Dibatalkan', render: (c) => fmtDate(c.cancelledAt) }, { key: 'paid', label: 'Setoran', align: 'right', render: (c) => rp(c.paid) }, { key: 'refund', label: 'Refund', align: 'right', render: (c) => rp(c.refund) }, { key: 'forfeited', label: 'Hangus', align: 'right', render: (c) => rp(c.forfeited) }, { key: 'reason', label: 'Alasan' }]} />
              </Card></div>
            </div>
          </div>);
      })()}

      {tab === 'detail' && (
        <Card s={s} title="Detail pemesanan" note="Satu baris = satu pemesanan (kode grup). Klik judul kolom untuk mengurutkan." testid="manager-detail"
          right={<div className="flex items-center gap-2"><div className="relative"><Search className={`pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 ${s.muted}`} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari kode, pemesan, paket, sales…" className={`w-64 rounded-lg border py-1.5 pl-7 pr-2 text-xs ${s.input}`} data-testid="manager-search" /></div><button type="button" onClick={() => exportGroups(searched)} className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs ${s.chip}`}><Download className="h-3 w-3" /> CSV</button></div>}>
          <DataTable s={s} pageSize={25} rows={searched} defaultSort={{ key: 'created', dir: 'desc' }} columns={colsGroup} testid="manager-detail-table"
            footer={{ code: `Total (${searched.length})`, pax: sumBy(searched, 'pax'), total: rp(sumBy(searched, 'total')), paid: rp(sumBy(searched, 'paid')), outstanding: rp(sumBy(searched, 'outstanding')) }} />
        </Card>
      )}

      {tab === 'kualitas' && (
        <div className="space-y-5">
          <Card s={s} title="Pemeriksaan kualitas data" note={`Dari ${q2.bookingsActive} booking aktif (${q2.groups} pemesanan). Dihitung ulang setiap dashboard dimuat; tidak terkena filter.`} testid="manager-quality">
            <ul className={`divide-y text-xs ${s.divide}`}>
              {checks.map(([label, n, hint, sev]) => (
                <li key={label} className="flex items-start gap-3 py-2.5">
                  {n === 0 ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" /> : <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${sev === 'bad' ? 'text-rose-500' : 'text-amber-500'}`} />}
                  <div className="flex-1"><div className="flex justify-between gap-3"><span className="font-medium">{label}</span><b className={n === 0 ? 'text-emerald-500' : sev === 'bad' ? 'text-rose-500' : 'text-amber-500'} data-testid="quality-count">{n}</b></div><p className={s.muted}>{hint}</p></div>
                </li>))}
            </ul>
          </Card>
          <Card s={s} title="Definisi angka di dashboard ini">
            <ul className={`list-disc space-y-1.5 pl-5 text-xs ${s.muted}`}>
              <li><b>Pemesanan</b> = satu kode grup (peserta satu rombongan digabung). Hanya booking berstatus aktif; yang batal dan reschedule dipisahkan.</li>
              <li><b>Tagihan</b> = jumlah total booking. <b>Terbayar</b> = jumlah yang sudah disetor (selalu diverifikasi sama dengan jumlah setoran di Keuangan). <b>Sisa</b> = tagihan − terbayar.</li>
              <li><b>Lunas</b> = terbayar ≥ tagihan. <b>Kas masuk</b> = setoran pada booking aktif, menurut tanggal setoran dicatat (WIB).</li>
              <li><b>TC closing</b> dan <b>sumber lead</b> mengikuti isian di booking. Data yang kosong muncul sebagai "(tanpa …)" dan terhitung di tab Kualitas Data.</li>
              <li>Tab <b>Funnel CRM</b> memakai data lead dari CRM WHI yang dikirim otomatis tiap 30 menit. Nomor HP tidak ikut dikirim: pencocokan memakai kode acak (hash) dari nomor. Pemesanan baru bisa dicocokkan ke lead CRM kalau nomor HP pemesan/peserta di WHISys sama dengan nomor di CRM; yang tidak cocok tetap dihitung di angka uang, hanya tidak punya jejak lead.</li>
              <li>Angka uang resmi tetap dari WHISys. Angka CRM (lead, status, closing menurut CRM) hanya indikator kerja tim dan tidak dijumlahkan ke omzet.</li>
            </ul>
          </Card>
        </div>
      )}
    </div>
  );
}
