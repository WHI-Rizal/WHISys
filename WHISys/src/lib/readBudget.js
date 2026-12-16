// Pencatat perkiraan pembacaan Firestore harian (dari laporan browser + pembacaan server yang kita catat sendiri).
// Hari kuota Spark = tengah malam Pasifik = 08:00 UTC (musim dingin) / 07:00 UTC (musim panas); dipakai 08:00 UTC.
// Hanya PERKIRAAN: cadangan harian & pembacaan tak tercatat dimasukkan lewat WHISYS_READ_OVERHEAD.
import fs from 'fs';

const BUDGET = Number(process.env.WHISYS_READ_BUDGET) || 35000;          // sisa headroom dari 50.000 (Spark)
const OVERHEAD = Number(process.env.WHISYS_READ_OVERHEAD) || 12000;      // cadangan Firestore harian + tak tercatat
const FILE = process.env.WHISYS_USAGE_FILE || '/tmp/whisys-reads.json';

const g = globalThis;
if (!g.__whisysReads) g.__whisysReads = { day: null, total: 0, saved: 0, by: {}, loaded: false };
const S = g.__whisysReads;

const dayKey = () => new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);

function load() {
  if (S.loaded) return; S.loaded = true;
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (j && j.day === dayKey()) Object.assign(S, j, { loaded: true }); } catch { /* belum ada */ }
}
let lastSave = 0;
function save() {
  const now = Date.now(); if (now - lastSave < 30000) return; lastSave = now;
  try { fs.writeFileSync(FILE, JSON.stringify({ day: S.day, total: S.total, saved: S.saved, by: S.by })); } catch { /* tak apa */ }
}
function roll() {
  load();
  const d = dayKey();
  if (S.day !== d) { S.day = d; S.total = 0; S.saved = 0; S.by = {}; }
}

export function addReads(label, reads, saved = 0) {
  roll();
  const r = Math.max(0, Math.min(Number(reads) || 0, 500000)); const s = Math.max(0, Math.min(Number(saved) || 0, 5000000));
  S.total += r; S.saved += s; S.by[label] = (S.by[label] || 0) + r; save();
}

export function readStatus() {
  roll();
  const est = S.total + OVERHEAD;
  const mode = est >= BUDGET ? 'ketat' : est >= BUDGET * 0.6 ? 'hemat' : 'normal';
  return { mode, estimasiHariIni: est, tercatat: S.total, dihemat: S.saved, batas: BUDGET, hari: S.day };
}
export function readDetail() { roll(); return { ...readStatus(), perKoleksi: S.by }; }
