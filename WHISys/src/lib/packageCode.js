import { db } from './firebase';
import { doc, runTransaction, collection, getDocs, query, where, limit } from 'firebase/firestore';

// ============================================================================
// Generator Kode Paket (PKG-xxxxxx) yang AMAN dari kode kembar.
// ============================================================================
// Dulu kode paket berikutnya dihitung dari daftar paket yang lagi ada di layar
// (nomor PKG tertinggi + 1), tanpa koordinasi ke database. Akibatnya kode bisa
// kembar kalau: dua orang buka form baru bersamaan, daftar di layar belum
// terbarui (apalagi pakai "Duplikat"), atau tombol diklik saat daftar masih
// kosong (hasilnya selalu PKG-000001).
//
// Pola yang sama dengan Kode Customer (src/lib/customerCode.js):
// 1. Nomor diambil dari SATU dokumen counter (`counters/package_code`) lewat
//    Firestore Transaction, jadi dua proses bersamaan pasti dapat nomor beda.
//    Aturan Firestore untuk `counters` sudah ada (boleh maju +1), jadi nggak
//    perlu publish rules baru.
// 2. Sebelum dipakai, dicek ke collection `packages`: kalau kode itu ternyata
//    sudah ada (data lama/manual), otomatis loncat ke nomor berikutnya.
// ============================================================================

const COUNTER_COLLECTION = 'counters';
const COUNTER_DOC_ID = 'package_code';
const MAX_GENERATE_ATTEMPTS = 30;

export const parsePackageNumber = (code) => {
  const m = String(code || '').match(/^PKG-(\d+)$/);
  return m ? parseInt(m[1], 10) : NaN;
};

// Cuma dipakai kalau dokumen counter belum pernah dibuat: cari nomor PKG
// tertinggi yang sudah ada supaya counter baru nggak mulai dari angka yang
// sudah terpakai.
async function computeFallbackBaseline() {
  let maxNum = 0;
  try {
    const snap = await getDocs(collection(db, 'packages'));
    snap.forEach((d) => {
      const n = parsePackageNumber(d.data()?.code);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    });
  } catch (err) {
    console.error('Gagal menghitung baseline kode paket:', err);
  }
  return maxNum;
}

async function advanceCounter(counterRef, fallbackBaseline) {
  return runTransaction(db, async (transaction) => {
    const counterSnap = await transaction.get(counterRef);
    const last = counterSnap.exists()
      ? (Number(counterSnap.data().lastNumber) || fallbackBaseline)
      : fallbackBaseline;
    const next = last + 1;
    transaction.set(
      counterRef,
      { lastNumber: next, updatedAt: new Date().toISOString() },
      { merge: true }
    );
    return next;
  });
}

async function isPackageCodeTaken(code) {
  const q = query(collection(db, 'packages'), where('code', '==', code), limit(1));
  const snap = await getDocs(q);
  return !snap.empty;
}

/**
 * Ambil SATU kode paket baru, dijamin unik walau dipanggil bersamaan dari
 * banyak tempat/device. Selalu di-`await`.
 * @returns {Promise<string>} contoh: "PKG-000839"
 */
export async function reserveNextPackageCode() {
  const counterRef = doc(db, COUNTER_COLLECTION, COUNTER_DOC_ID);
  let baseline = 0;
  // Baseline cuma dihitung kalau counter belum ada (hemat baca database).
  try {
    const first = await runTransaction(db, async (t) => (await t.get(counterRef)).exists());
    if (!first) baseline = await computeFallbackBaseline();
  } catch (err) {
    baseline = await computeFallbackBaseline();
  }

  for (let attempt = 0; attempt < MAX_GENERATE_ATTEMPTS; attempt++) {
    // eslint-disable-next-line no-await-in-loop
    const nextNumber = await advanceCounter(counterRef, baseline);
    const code = `PKG-${String(nextNumber).padStart(6, '0')}`;
    // eslint-disable-next-line no-await-in-loop
    const taken = await isPackageCodeTaken(code);
    if (!taken) return code;
    console.warn(`[packageCode] ${code} ternyata sudah dipakai, loncat ke nomor berikutnya.`);
  }
  throw new Error('Gagal membuat Kode Paket yang unik setelah beberapa kali percobaan. Coba lagi sebentar lagi, atau hubungi admin sistem.');
}
