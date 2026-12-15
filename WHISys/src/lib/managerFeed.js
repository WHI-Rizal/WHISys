// Umpan data CRM -> WHISys untuk Dashboard Manager (server saja).
//  - CRM mendorong ringkasan + daftar "orang" (satu nomor HP = satu orang) lewat POST /api/crm/manager-feed (token CRM).
//  - Nomor HP TIDAK dikirim/disimpan: yang dikirim hanya HMAC-SHA256 (kunci = token CRM) yang dipotong 16 hex.
//    WHISys menghitung HMAC yang sama dari nomor jamaahnya sendiri untuk mencocokkan.
//  - Data dikirim per potongan (chunk) lalu "dialihkan" secara atomik lewat dokumen crm_feed/latest, jadi dashboard
//    tidak pernah membaca data setengah jadi. Potongan lama dibersihkan.
//  - Hanya MEMBACA data booking; satu-satunya tulisan: koleksi crm_feed & crm_feed_chunks.
import crypto from 'crypto';
import { CrmError } from './crmConst';

export const FEED_COL = 'crm_feed';
export const CHUNK_COL = 'crm_feed_chunks';
export const MAX_PERSONS_PER_CHUNK = 1500;
export const MAX_CHUNKS = 60;

const SYNC_RE = /^[A-Za-z0-9_-]{8,48}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HASH_RE = /^[0-9a-f]{16}$/;
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const int = (v, lo = 0, hi = 1e9) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
const date = (v) => (DATE_RE.test(String(v || '')) ? String(v) : '');

export const personHash = (secret, normPhone) => crypto.createHmac('sha256', String(secret)).update(String(normPhone)).digest('hex').slice(0, 16);

// Satu "orang" dari CRM (sudah digabung per nomor di sisi CRM).
export const cleanPerson = (p) => {
  const h = String(p?.h || '');
  return {
    h: HASH_RE.test(h) ? h : '',
    c: date(p?.c), u: date(p?.u), z: date(p?.z),
    s: clean(p?.s, 40), a: clean(p?.a, 60), st: clean(p?.st, 60), ch: clean(p?.ch, 20),
    jc: p?.jc ? 1 : 0, jf: p?.jf ? 1 : 0,
    fr: p?.fr == null ? null : int(p.fr, 0, 100000),
    n: clean(p?.n, 60), l4: /^\d{4}$/.test(String(p?.l4 || '')) ? String(p.l4) : '',
  };
};
const cleanCounts = (o, maxKeys = 40) => { const out = {}; for (const [k, v] of Object.entries(o || {}).slice(0, maxKeys)) out[clean(k, 60)] = int(v); return out; };
export const cleanSummary = (s = {}) => ({
  gen: clean(s.gen, 40), persons: int(s.persons), rows: int(s.rows), noPhone: int(s.noPhone), unassigned: int(s.unassigned), new7: int(s.new7), new30: int(s.new30),
  byMonth: (Array.isArray(s.byMonth) ? s.byMonth : []).slice(0, 60).map((r) => ({ m: clean(r?.m, 7), leads: int(r?.leads), closed: int(r?.closed) })),
  byChannel: cleanCounts(s.byChannel, 10), byStatus: cleanCounts(s.byStatus, 30),
  closeDefs: { closedAt: int(s?.closeDefs?.closedAt), statusDeal: int(s?.closeDefs?.statusDeal), stageDeal: int(s?.closeDefs?.stageDeal), journalClosing: int(s?.closeDefs?.journalClosing), any: int(s?.closeDefs?.any) },
  stageSales: (Array.isArray(s.stageSales) ? s.stageSales : []).slice(0, 30).map((r) => ({ name: clean(r?.name, 40), count: int(r?.count) })),
  agents: (Array.isArray(s.agents) ? s.agents : []).slice(0, 40).map((r) => ({ name: clean(r?.name, 60), assigned: int(r?.assigned), closed: int(r?.closed), failed: int(r?.failed), frtAvg: r?.frtAvg == null ? null : int(r.frtAvg, 0, 100000), frtN: int(r?.frtN) })),
  journals: (Array.isArray(s.journals) ? s.journals : []).slice(0, 40).map((r) => ({ name: clean(r?.name, 60), leadBaru: int(r?.leadBaru), followUp: int(r?.followUp), closing: int(r?.closing), gagal: int(r?.gagal), total: int(r?.total) })),
});

// POST chunk. body: {syncId, index, total, persons:[...], summary? (wajib pada chunk terakhir)}
export const storeFeedChunk = async (db, body) => {
  const syncId = String(body?.syncId || '');
  if (!SYNC_RE.test(syncId)) throw new CrmError('BAD_SYNC', 'syncId tidak valid.', 400);
  const index = Number(body?.index), total = Number(body?.total);
  if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS) throw new CrmError('BAD_TOTAL', 'total potongan tidak valid.', 400);
  if (!Number.isInteger(index) || index < 0 || index >= total) throw new CrmError('BAD_INDEX', 'index potongan tidak valid.', 400);
  if (!Array.isArray(body?.persons) || body.persons.length > MAX_PERSONS_PER_CHUNK) throw new CrmError('BAD_PERSONS', `persons harus array maksimal ${MAX_PERSONS_PER_CHUNK}.`, 400);
  const persons = body.persons.map(cleanPerson);
  await db.collection(CHUNK_COL).doc(`${syncId}_${index}`).set({ syncId, index, total, count: persons.length, persons, receivedAt: new Date().toISOString() });
  if (index !== total - 1) return { ok: true, stored: persons.length, final: false };

  // Potongan terakhir: pastikan semua potongan ada & jumlahnya sama dengan ringkasan, baru alihkan.
  if (!body.summary || typeof body.summary !== 'object') throw new CrmError('NO_SUMMARY', 'Potongan terakhir wajib membawa summary.', 400);
  const summary = cleanSummary(body.summary);
  const refs = Array.from({ length: total }, (_, i) => db.collection(CHUNK_COL).doc(`${syncId}_${i}`));
  const docs = await db.getAll(...refs);
  const missing = docs.map((d, i) => (d.exists ? -1 : i)).filter((i) => i >= 0);
  if (missing.length) throw new CrmError('INCOMPLETE', `Potongan belum lengkap: ${missing.join(',')}`, 409, { missing });
  const sum = docs.reduce((s, d) => s + (d.data().count || 0), 0);
  if (sum !== summary.persons) throw new CrmError('COUNT_MISMATCH', `Jumlah orang (${sum}) tidak sama dengan ringkasan (${summary.persons}).`, 409);
  const prev = await db.collection(FEED_COL).doc('latest').get();
  const prevSync = prev.exists ? prev.data().syncId : '';
  await db.collection(FEED_COL).doc('latest').set({ syncId, total, persons: sum, summary, receivedAt: new Date().toISOString(), prevSyncId: prevSync || '' });
  // bersihkan potongan selain sync ini dan sync sebelumnya
  const all = await db.collection(CHUNK_COL).select('syncId').get();
  const stale = all.docs.filter((d) => d.get('syncId') !== syncId && d.get('syncId') !== prevSync);
  for (let i = 0; i < stale.length; i += 400) { const b = db.batch(); stale.slice(i, i + 400).forEach((d) => b.delete(d.ref)); await b.commit(); }
  return { ok: true, stored: persons.length, final: true, persons: sum, switched: true, cleaned: stale.length };
};

// Baca umpan terbaru. null kalau belum pernah ada.
export const loadFeed = async (db) => {
  const meta = await db.collection(FEED_COL).doc('latest').get();
  if (!meta.exists) return null;
  const m = meta.data();
  const docs = await db.getAll(...Array.from({ length: m.total }, (_, i) => db.collection(CHUNK_COL).doc(`${m.syncId}_${i}`)));
  if (docs.some((d) => !d.exists)) return { meta: m, persons: [], broken: true };
  return { meta: m, persons: docs.flatMap((d) => d.data().persons || []), broken: false };
};

const dayDiff = (a, b) => { const x = Date.parse(`${a}T00:00:00Z`), y = Date.parse(`${b}T00:00:00Z`); return isNaN(x) || isNaN(y) ? null : Math.round((y - x) / 86400000); };
const hasCloseFlag = (p) => !!(p.z || p.s === 'Deal/Closing' || /^deal$/i.test(p.st) || p.jc);
const monthOf = (ymd) => String(ymd || '').slice(0, 7);

// Gabungkan umpan CRM dengan pemesanan WHISys. groups[i].hs = daftar hash nomor, URUTAN: pemesan dulu lalu peserta. Tidak mengubah groups.
export const buildCrmSection = ({ groups, feed, now = new Date(), staleMinutes = 120 }) => {
  if (!feed) return { available: false };
  const meta = feed.meta, summary = meta.summary || {};
  const ageMin = Math.max(0, Math.round((now.getTime() - Date.parse(meta.receivedAt)) / 60000));
  const base = { available: true, broken: !!feed.broken, syncedAt: meta.receivedAt, genAt: summary.gen || '', ageMinutes: ageMin, stale: ageMin > staleMinutes, persons: meta.persons, summary };
  if (feed.broken) return base;

  const byHash = new Map();
  for (const p of feed.persons) if (p.h) byHash.set(p.h, p);
  const personGroups = new Map(); // p -> [group]
  const matched = [], noPhone = [], phoneNotInCrm = [];
  for (const g of groups) {
    if (!g.hs.length) { noPhone.push(g); continue; }
    const ps = [...new Set(g.hs.map((h) => byHash.get(h)).filter(Boolean))];
    if (!ps.length) { phoneNotInCrm.push(g); continue; }
    // Yang dikreditkan = pemesan (hash pertama dalam g.hs = nomor pemesan), bukan yang kebetulan paling dulu masuk CRM.
    const primary = ps[0];
    if (!personGroups.has(primary)) personGroups.set(primary, []);
    personGroups.get(primary).push(g);
    matched.push({ g, primary, persons: ps });
  }
  const sumK = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);
  const paidAll = sumK(groups, 'paid'), paidMatched = sumK(matched.map((m) => m.g), 'paid');

  // Kohort bulan lead -> berapa yang jadi booking & berapa uangnya
  const coh = new Map();
  const at = (m) => { if (!coh.has(m)) coh.set(m, { m, leads: 0, booked: 0, groups: 0, paid: 0, total: 0, lunas: 0, days: [] }); return coh.get(m); };
  for (const p of feed.persons) { if (p.c) at(monthOf(p.c)).leads += 1; }
  for (const [p, gs] of personGroups) {
    if (!p.c) continue; const r = at(monthOf(p.c)); r.booked += 1; r.groups += gs.length;
    gs.forEach((g) => { r.paid += g.paid; r.total += g.total; if (g.state === 'LUNAS') r.lunas += 1; const d = dayDiff(p.c, g.created); if (d != null && d >= 0) r.days.push(d); });
  }
  const monthly = [...coh.values()].filter((r) => r.m >= '2026-01').sort((a, b) => a.m.localeCompare(b.m)).map((r) => ({ m: r.m, leads: r.leads, booked: r.booked, groups: r.groups, paid: r.paid, total: r.total, lunas: r.lunas, avgDays: r.days.length ? Math.round(r.days.reduce((s, x) => s + x, 0) / r.days.length) : null }));

  // Per agent CRM
  const ag = new Map(); const A = (n) => { const k = n || '(belum ditugaskan)'; if (!ag.has(k)) ag.set(k, { name: k, persons: 0, booked: 0, groups: 0, paid: 0, total: 0, lunas: 0 }); return ag.get(k); };
  for (const p of feed.persons) A(p.a).persons += 1;
  for (const [p, gs] of personGroups) { const r = A(p.a); r.booked += 1; r.groups += gs.length; gs.forEach((g) => { r.paid += g.paid; r.total += g.total; if (g.state === 'LUNAS') r.lunas += 1; }); }
  const sAg = new Map((summary.agents || []).map((x) => [x.name, x]));
  const agents = [...ag.values()].map((r) => { const s = sAg.get(r.name) || {}; return { ...r, closedCrm: s.closed || 0, failed: s.failed || 0, frtAvg: s.frtAvg ?? null, frtN: s.frtN || 0 }; }).sort((a, b) => b.paid - a.paid || b.persons - a.persons);

  // Rekonsiliasi
  const crmNoBooking = feed.persons.filter((p) => hasCloseFlag(p) && !personGroups.has(p) && !matched.some((m) => m.persons.includes(p)))
    .map((p) => ({ name: p.n || '(tanpa nama)', l4: p.l4, agent: p.a, status: p.s, flags: [p.z && 'closedAt', p.s === 'Deal/Closing' && 'status Deal', /^deal$/i.test(p.st) && 'tahap Deal', p.jc && 'jurnal Closing'].filter(Boolean), created: p.c, closed: p.z }))
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const bookingNoMark = matched.filter((m) => !m.persons.some(hasCloseFlag)).map((m) => ({ code: m.g.code, orderer: m.g.orderer, packageName: m.g.packageName, paid: m.g.paid, state: m.g.state, agent: m.primary.a, status: m.primary.s, created: m.g.created }))
    .sort((a, b) => b.paid - a.paid);

  const unmatchedSrc = new Map();
  [...noPhone, ...phoneNotInCrm].forEach((g) => { const r = unmatchedSrc.get(g.source) || { source: g.source, groups: 0, paid: 0 }; r.groups += 1; r.paid += g.paid; unmatchedSrc.set(g.source, r); });
  const lags = [...personGroups].flatMap(([p, gs]) => gs.map((g) => dayDiff(p.c, g.created)).filter((d) => d != null && d >= 0));

  return {
    ...base,
    coverage: { groups: groups.length, matched: matched.length, noPhone: noPhone.length, phoneNotInCrm: phoneNotInCrm.length, paidAll, paidMatched, matchedPersons: personGroups.size },
    lagDays: lags.length ? { avg: Math.round(lags.reduce((s, x) => s + x, 0) / lags.length), median: lags.sort((a, b) => a - b)[Math.floor(lags.length / 2)], n: lags.length } : null,
    monthly, agents, reconcile: { crmNoBooking, bookingNoMark },
    unmatchedBySource: [...unmatchedSrc.values()].sort((a, b) => b.paid - a.paid),
    unmatchedPaid: paidAll - paidMatched,
  };
};
