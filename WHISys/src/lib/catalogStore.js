// =====================================================================
// PENJAGA KUOTA (sisi server): salinan katalog di memori yang DIJAGA oleh listener Firestore (onSnapshot).
// Listener hanya menagih (a) pembacaan awal sekali per proses, (b) 1 baca per dokumen yang BERUBAH —
// bukan membaca ulang seluruh `public_catalog` + `packages` setiap 30 detik / 5 menit seperti sebelumnya.
// Sisa seat tetap hidup (perubahan quotaRemaining masuk dalam hitungan detik).
// Pengaman: listener dibangun ulang tiap 3 jam (jaga-jaga diam-diam mati) dan saat error (jeda 30 dtk);
// bila salinan belum siap, pemanggil memakai jalur lama (baca langsung) — perilaku tidak berubah.
// =====================================================================
import { getAdminDb } from '@/lib/firebaseAdmin';
import { addReads } from '@/lib/readBudget';

const REBUILD_MS = 3 * 3600 * 1000;
const g = globalThis;
if (!g.__whisysCatalogStore) {
  g.__whisysCatalogStore = { mirror: new Map(), live: new Map(), readyM: false, readyL: false, unsubs: [], startedAt: 0, lastEvent: 0, starting: null, retryAt: 0 };
}
const S = g.__whisysCatalogStore;

const LIVE_FIELDS = ['quotaRemaining', 'quotaTotal', 'isActive'];
const pick = (d) => { const o = {}; for (const f of LIVE_FIELDS) if (d[f] !== undefined) o[f] = d[f]; return o; };

function stop() { for (const u of S.unsubs) { try { u(); } catch { /* abaikan */ } } S.unsubs = []; S.readyM = false; S.readyL = false; S.mirror = new Map(); S.live = new Map(); }

function start() {
  stop();
  S.startedAt = Date.now(); S.lastEvent = Date.now();
  let adb;
  try { adb = getAdminDb(); } catch { return; }
  const fail = (label) => (err) => {
    console.error('[catalogStore]', label, 'listener error:', err && err.message);
    S.readyM = false; S.readyL = false; S.retryAt = Date.now() + 30000;
  };
  S.unsubs.push(adb.collection('public_catalog').onSnapshot((snap) => {
    let n = 0;
    snap.docChanges().forEach((c) => { n++; if (c.type === 'removed') S.mirror.delete(c.doc.id); else S.mirror.set(c.doc.id, { id: c.doc.id, ...c.doc.data() }); });
    S.readyM = true; S.lastEvent = Date.now(); addReads('server:public_catalog', n);
  }, fail('public_catalog')));
  S.unsubs.push(adb.collection('packages').onSnapshot((snap) => {
    let n = 0;
    snap.docChanges().forEach((c) => { n++; if (c.type === 'removed') S.live.delete(c.doc.id); else S.live.set(c.doc.id, pick(c.doc.data())); });
    S.readyL = true; S.lastEvent = Date.now(); addReads('server:packages', n);
  }, fail('packages')));
}

/** Kembalikan { mirror: Map, live: Map } bila salinan siap, atau null (pemanggil pakai jalur baca langsung). */
export async function getCatalogStore() {
  if (process.env.WHISYS_CATALOG_STORE === '0') return null; // saklar darurat -> jalur baca langsung (perilaku lama)
  const now = Date.now();
  const stale = S.startedAt && now - S.startedAt > REBUILD_MS;
  if (!S.startedAt || stale || (!(S.readyM && S.readyL) && S.retryAt && now > S.retryAt)) { S.retryAt = 0; start(); }
  // Tidak menunggu: selama listener masih memuat (bisa belasan detik karena dokumen paket besar), pemanggil
  // memakai jalur baca langsung yang cepat. Setelah siap, permintaan berikutnya memakai salinan memori.
  if (!(S.readyM && S.readyL)) return null;
  if (S.mirror.size > 0 && S.live.size === 0) return null; // tak masuk akal -> pakai jalur baca langsung
  return { mirror: S.mirror, live: S.live };
}

export function catalogStoreInfo() {
  return { readyM: S.readyM, readyL: S.readyL, mirror: S.mirror.size, live: S.live.size, ageS: S.startedAt ? Math.round((Date.now() - S.startedAt) / 1000) : null, lastEventS: S.lastEvent ? Math.round((Date.now() - S.lastEvent) / 1000) : null };
}
