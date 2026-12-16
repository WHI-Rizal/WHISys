import { NextResponse } from 'next/server';
import { addReads, readStatus } from '@/lib/readBudget';

export const dynamic = 'force-dynamic';

// Laporan pemakaian baca dari browser staf (lihat src/lib/fsShim.js). Hanya angka; dicatat ke log server
// dan dijumlahkan untuk "mode hemat". Balasan: { mode } agar browser memperpanjang cache bila kuota menipis.
const hits = new Map(); // ip -> { n, at }
function limited(ip) {
  const now = Date.now(); const h = hits.get(ip);
  if (!h || now - h.at > 60000) { hits.set(ip, { n: 1, at: now }); if (hits.size > 500) hits.clear(); return false; }
  h.n++; return h.n > 20;
}

export async function POST(request) {
  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (origin && host && !origin.includes(String(host).split(',')[0].trim())) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'x';
  if (limited(ip)) return NextResponse.json(readStatus(), { status: 429 });
  let body = null;
  try { body = JSON.parse(await request.text()); } catch { /* abaikan */ }
  const c = body && typeof body.c === 'object' && body.c ? body.c : {};
  const out = {}; let reads = 0; let saved = 0; let k = 0;
  for (const [path, x] of Object.entries(c)) {
    if (++k > 60) break;
    const label = String(path).replace(/[^a-zA-Z0-9_/\-]/g, '').slice(0, 60) || '?';
    const r = Math.max(0, Math.min(Number(x && x.reads) || 0, 200000)); const s = Math.max(0, Math.min(Number(x && x.saved) || 0, 2000000));
    reads += r; saved += s; out[label] = { r, s, h: Math.min(Number(x && x.hits) || 0, 100000) };
    addReads('client:' + label, r, s);
  }
  if (reads || saved) console.log('[reads]', JSON.stringify({ reads, saved, c: out }));
  return NextResponse.json(readStatus(), { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET() {
  return NextResponse.json(readStatus(), { headers: { 'Cache-Control': 'no-store' } });
}
