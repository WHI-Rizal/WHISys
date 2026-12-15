// =====================================================================
// Pintu masuk khusus untuk CRM WHI ke data WHISys (lookup nomor, daftar paket,
// antrean "Order dari CRM"). HANYA boleh diimpor dari API routes
// (src/app/api/crm/**).
//
// Prinsip keamanan (sengaja ketat, mengikuti jarvisAuth.js):
// 1. CRM TIDAK PERNAH diberi kunci Firebase / Service Account. Dia cuma
//    pegang SATU token (env var CRM_API_TOKEN, minimal 32 karakter) yang
//    cuma bisa memanggil /api/crm/*. Token ini BERBEDA dari JARVIS_API_TOKEN.
// 2. Token dibandingkan pakai timingSafeEqual.
// 3. Rate limit sederhana (in-memory) supaya CRM yang error/looping tidak
//    menghabiskan kuota baca Firestore.
// 4. Endpoint /api/crm/* TIDAK PERNAH mengembalikan NIK, nomor paspor,
//    alamat, tanggal lahir, HPP/margin. Nominal uang hanya kalau CRM minta
//    money=1 (CRM sendiri yang membatasi ke Owner/Superadmin/Finance).
// 5. CRM tidak bisa membuat booking/jamaah/jurnal. Satu-satunya tulisan:
//    dokumen permintaan di koleksi `crm_order_requests`, yang baru jadi
//    booking setelah staf WHISys menekan "Proses" di dashboard (semua aturan
//    PPN, jurnal, seat, dan kode tetap dikerjakan form registrasi yang ada).
//
// SETUP (sekali): di server WHISys tambahkan env var
//   CRM_API_TOKEN=<string acak >= 32 karakter, mis. `openssl rand -hex 32`>
// lalu restart, dan kasih nilai yang SAMA ke CRM WHI (WHISYS_CRM_TOKEN).
// =====================================================================

import crypto from 'crypto';
import { NextResponse } from 'next/server';

const RATE_MAX = 240; // maksimal request
const RATE_WINDOW_MS = 60 * 1000; // per menit (global untuk token ini)
let hits = [];

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

export const crmJson = (data, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

// Return null kalau lolos, atau NextResponse error kalau ditolak.
export function authorizeCrm(req) {
  const secret = process.env.CRM_API_TOKEN;
  if (!secret || secret.length < 32) {
    return crmJson({ error: 'Akses CRM belum aktif di server (CRM_API_TOKEN belum di-set atau kurang dari 32 karakter).' }, 503);
  }
  const header = req.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !crypto.timingSafeEqual(sha(token), sha(secret))) {
    return crmJson({ error: 'Token tidak valid.' }, 401);
  }
  const now = Date.now();
  hits = hits.filter(t => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) {
    return crmJson({ error: `Terlalu banyak permintaan. Maksimal ${RATE_MAX} per menit, coba lagi sebentar.` }, 429);
  }
  hits.push(now);
  return null;
}

// Log ringkas (tanpa data pribadi) supaya kelihatan CRM memanggil apa.
export const logCrm = (route, params) => {
  try { console.log(`[crm] ${route} ${JSON.stringify(params || {})}`); } catch (e) { /* abaikan */ }
};
