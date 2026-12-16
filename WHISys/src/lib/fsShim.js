// =====================================================================
// PENJAGA KUOTA FIRESTORE (sisi browser) — dipasang lewat next.config.js
// (alias 'firebase/firestore' -> berkas ini, HANYA untuk bundel browser).
// Tidak ada modul dashboard yang perlu diubah; semua `import ... from 'firebase/firestore'`
// otomatis lewat sini.
//
// Yang dilakukan:
// 1) getDocs() untuk pembacaan SELURUH koleksi (tanpa where/limit/startAt) disimpan di memori tab
//    selama beberapa menit; pembukaan modul berulang / beberapa komponen yang membaca koleksi yang
//    sama tidak lagi menagih ulang ribuan dokumen. Permintaan kembar yang sedang berjalan digabung.
// 2) Setiap penulisan (setDoc/addDoc/updateDoc/deleteDoc/writeBatch/runTransaction) di tab ini
//    langsung membuang cache koleksi yang ditulis -> data milik sendiri selalu segar.
// 3) Query bersyarat (where/limit/startAt, collectionGroup), getDoc, transaksi: TIDAK di-cache
//    (dipakai untuk cek-sebelum-simpan, nomor urut, dll — harus selalu segar).
// 4) Tombol "refresh" (ikon RefreshCw / teks "Muat ulang") membuang seluruh cache sebelum aksinya jalan.
// 5) Pencatat: jumlah dokumen yang benar-benar dibaca vs yang dihemat dikirim ke /api/usage/reads
//    (log server) tiap beberapa menit; server membalas mode "normal" | "hemat" | "ketat" menurut
//    perkiraan pemakaian harian seluruh pengguna -> TTL cache diperpanjang otomatis.
// Saklar darurat: localStorage.whisys_nocache = '1' (atau NEXT_PUBLIC_READ_CACHE=0 saat build) mematikan cache.
// =====================================================================
import * as raw from '@firebase/firestore';
export * from '@firebase/firestore';

const BASE_TTL_MS = 90 * 1000;                 // koleksi biasa
const STATIC_TTL_MS = 10 * 60 * 1000;          // data referensi yang jarang berubah
const STATIC = new Set(['financial_accounts', 'edc_methods', 'vendors', 'partners', 'room_types', 'equipment_items', 'settings']);
const MODE_MULT = { normal: 1, hemat: 4, ketat: 10 };
const MAX_ENTRIES = 40;
const FLUSH_MS = 3 * 60 * 1000;

const isBrowser = typeof window !== 'undefined';
const disabled = () => {
  if (!isBrowser) return true;
  if (process.env.NEXT_PUBLIC_READ_CACHE === '0') return true;
  try { return window.localStorage.getItem('whisys_nocache') === '1'; } catch { return false; }
};

const cache = new Map();      // key -> { at, ttl, snap, path, n }
const inflight = new Map();   // key -> Promise
const versions = new Map();   // path -> angka; naik tiap ada penulisan
let globalVersion = 0;
let mode = 'normal';
const meter = new Map();      // path -> { reads, hits, saved }

const bump = (path) => { if (path) versions.set(path, (versions.get(path) || 0) + 1); else globalVersion++; };
const ver = (path) => globalVersion * 1e6 + (versions.get(path) || 0);

export function clearReadCache() { cache.clear(); globalVersion++; }

function info(q) {
  try {
    const iq = q && q._query;
    if (!iq || iq.collectionGroup) return null;
    if ((iq.filters && iq.filters.length) || iq.limit != null || iq.startAt || iq.endAt) return null;
    const path = iq.path.canonicalString();
    if (!path || path.split('/').length % 2 === 0) return null; // bukan koleksi
    const order = (iq.explicitOrderBy || []).map((o) => o.field.canonicalString() + ':' + o.dir).join(',');
    return { path, key: path + '|' + order };
  } catch { return null; }
}

const pathOfRef = (r) => { try { return r && r.parent ? r.parent.path : r && r.path ? r.path : null; } catch { return null; } };
const m = (path) => { let x = meter.get(path); if (!x) { x = { reads: 0, hits: 0, saved: 0 }; meter.set(path, x); } return x; };
const ttlFor = (path) => {
  let o = 0; try { o = Number(window.localStorage.getItem('whisys_ttl_ms')) || 0; } catch { /* abaikan */ }
  return (o || (STATIC.has(path) ? STATIC_TTL_MS : BASE_TTL_MS)) * (MODE_MULT[mode] || 1);
};

export function getDocs(q) {
  const i = disabled() ? null : info(q);
  if (!i) {
    const p = raw.getDocs(q);
    if (isBrowser) p.then((s) => { const pp = (q && q._query && q._query.path && q._query.path.canonicalString()) || '?'; m(pp).reads += s.size; }).catch(() => {});
    return p;
  }
  const hit = cache.get(i.key);
  if (hit && Date.now() - hit.at < hit.ttl) { const x = m(i.path); x.hits++; x.saved += hit.n; return Promise.resolve(hit.snap); }
  if (inflight.has(i.key)) { m(i.path).hits++; return inflight.get(i.key); }
  const v0 = ver(i.path);
  const p = raw.getDocs(q).then((snap) => {
    m(i.path).reads += snap.size;
    if (ver(i.path) === v0) {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(i.key, { at: Date.now(), ttl: ttlFor(i.path), snap, path: i.path, n: snap.size });
    }
    return snap;
  }).finally(() => { inflight.delete(i.key); });
  inflight.set(i.key, p);
  return p;
}

export function getDoc(ref) {
  const p = raw.getDoc(ref);
  if (isBrowser) p.then(() => { m(pathOfRef(ref) || '?').reads += 1; }).catch(() => {});
  return p;
}

const after = (path, fn) => { bump(path); const done = () => { bump(path); for (const [k, e] of cache) if (e.path === path) cache.delete(k); }; for (const [k, e] of cache) if (e.path === path) cache.delete(k); return fn().then((r) => { done(); return r; }, (e) => { done(); throw e; }); };

export function setDoc(ref, ...a) { return after(pathOfRef(ref), () => raw.setDoc(ref, ...a)); }
export function updateDoc(ref, ...a) { return after(pathOfRef(ref), () => raw.updateDoc(ref, ...a)); }
export function deleteDoc(ref) { return after(pathOfRef(ref), () => raw.deleteDoc(ref)); }
export function addDoc(col, data) { return after(col && col.path, () => raw.addDoc(col, data)); }

export function writeBatch(db) {
  const b = raw.writeBatch(db); const paths = new Set();
  const w = {
    set(r, ...a) { paths.add(pathOfRef(r)); b.set(r, ...a); return w; },
    update(r, ...a) { paths.add(pathOfRef(r)); b.update(r, ...a); return w; },
    delete(r) { paths.add(pathOfRef(r)); b.delete(r); return w; },
    create(r, ...a) { paths.add(pathOfRef(r)); (b.create || b.set).call(b, r, ...a); return w; },
    commit() {
      const ps = [...paths]; ps.forEach(bump);
      const done = () => { ps.forEach(bump); for (const [k, e] of cache) if (ps.includes(e.path)) cache.delete(k); };
      return b.commit().then((r) => { done(); return r; }, (e) => { done(); throw e; });
    },
  };
  return w;
}

export function runTransaction(db, fn, opts) {
  const paths = new Set();
  const run = (tx) => {
    const t = {
      get: (r) => tx.get(r),
      set(r, ...a) { paths.add(pathOfRef(r)); tx.set(r, ...a); return t; },
      update(r, ...a) { paths.add(pathOfRef(r)); tx.update(r, ...a); return t; },
      delete(r) { paths.add(pathOfRef(r)); tx.delete(r); return t; },
    };
    return fn(t);
  };
  const done = () => { paths.forEach(bump); for (const [k, e] of cache) if (paths.has(e.path)) cache.delete(k); };
  return raw.runTransaction(db, run, opts).then((r) => { done(); return r; }, (e) => { done(); throw e; });
}

// ── pencatat + mode hemat ─────────────────────────────────────────────────────────────────
function snapshotMeter() {
  const out = {}; let any = false;
  for (const [p, x] of meter) { if (x.reads || x.hits) { out[p] = x; any = true; } }
  meter.clear(); return any ? out : null;
}
function flush(useBeacon) {
  const body = snapshotMeter();
  if (!body && useBeacon) return;
  const payload = JSON.stringify({ c: body || {} }); // tanpa data pun tetap menelepon: tujuannya juga mengetahui mode hemat
  try {
    if (useBeacon && navigator.sendBeacon) { navigator.sendBeacon('/api/usage/reads', new Blob([payload], { type: 'application/json' })); return; }
    fetch('/api/usage/reads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, keepalive: true })
      .then((r) => r.json()).then(applyMode).catch(() => {});
  } catch { /* abaikan */ }
}
function applyMode(j) {
  if (!j || !MODE_MULT[j.mode]) return;
  mode = j.mode; paintBadge();
}
function paintBadge() {
  if (!isBrowser) return;
  let el = document.getElementById('whisys-hemat-badge');
  if (mode === 'normal') { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div'); el.id = 'whisys-hemat-badge';
    el.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:99999;padding:6px 10px;border-radius:999px;font:600 11px system-ui;background:#92400e;color:#fff;opacity:.92;pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = mode === 'ketat' ? 'Kuota Firestore hampir habis — data dimuat lebih jarang' : 'Mode hemat kuota aktif';
}

if (isBrowser && !window.__whisysFsShim) {
  window.__whisysFsShim = true;
  // tombol refresh membuang seluruh cache lebih dulu (fase capture jalan sebelum handler React)
  document.addEventListener('click', (ev) => {
    const b = ev.target && ev.target.closest && ev.target.closest('button');
    if (!b) return;
    if (b.querySelector('.lucide-refresh-cw') || /muat ulang|segarkan|refresh/i.test(b.textContent || '')) clearReadCache();
  }, true);
  setInterval(() => flush(false), FLUSH_MS);
  window.addEventListener('pagehide', () => flush(true));
  setTimeout(() => flush(false), 3 * 1000);
  window.__whisysFsDebug = () => ({ mode, meter: Object.fromEntries([...meter].map(([k, v]) => [k, { ...v }])), entries: [...cache.entries()].map(([k, e]) => ({ k, n: e.n, ageS: Math.round((Date.now() - e.at) / 1000) })) });
}
