// Autentikasi STAF untuk endpoint dashboard yang memakai Admin SDK (bukan token CRM).
// Login staf = Firebase ID token (Authorization: Bearer ...), role diambil dari dokumen users/{uid}.
// Dipisah ke berkas sendiri supaya mudah diuji (uji E2E lokal menggantinya dengan versi uji).
import { NextResponse } from 'next/server';
import { getAdminAuth, getAdminDb } from '@/lib/firebaseAdmin';

export const STAFF_ROLES = ['Super Admin', 'Finance', 'Operational', 'Sales', 'admin'];
export const staffJson = (data, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

// Return { uid, name, role } atau { error: NextResponse }.
export const authStaff = async (req) => {
  const h = req.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return { error: staffJson({ error: 'Belum login.' }, 401) };
  let decoded;
  try { decoded = await getAdminAuth().verifyIdToken(token); } catch { return { error: staffJson({ error: 'Sesi login tidak valid, login ulang.' }, 401) }; }
  const snap = await getAdminDb().collection('users').doc(decoded.uid).get();
  const profile = snap.exists ? snap.data() : null;
  if (!profile || !STAFF_ROLES.includes(profile.role)) return { error: staffJson({ error: 'Akun ini belum punya akses ke antrean order.' }, 403) };
  return { uid: decoded.uid, name: profile.fullName || decoded.email || 'Staf', role: profile.role };
};
