import { NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { authStaff, staffJson } from '@/lib/crmStaffAuth';
import { readProof } from '@/lib/crmFiles';
import { CrmError } from '@/lib/crmConst';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/staff/crm-files/<id> (login staf) -> isi bukti setoran. Dibuka dari dashboard lewat fetch berotorisasi.
export async function GET(req, { params }) {
  const a = await authStaff(req); if (a.error) return a.error;
  try {
    const f = await readProof(getAdminDb(), params.id);
    return new NextResponse(f.buf, { status: 200, headers: { 'Content-Type': f.mimeType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' } });
  } catch (err) {
    if (err instanceof CrmError) return staffJson({ error: err.message, code: err.code }, err.status);
    console.error('[staff/crm-files] gagal:', err); return staffJson({ error: 'Terjadi kesalahan di server.' }, 500);
  }
}
