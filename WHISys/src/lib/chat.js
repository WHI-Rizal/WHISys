// =====================================================================
// RUANG OBROLAN WHISys (23 Des 2026) — helper bersama.
//
// Koleksi:
//  - chat_messages/{id}   : pesan ruang obrolan (semua staf)
//      { type: 'user' | 'system', text, uid, name, role,
//        createdAt (serverTimestamp), clientAt (ISO, cadangan urutan),
//        reactions: { '<emoji>': [uid, ...] }, deleted: bool }
//  - chat_presence/{uid}  : penanda online { name, role, lastSeen }
//
// Hemat kuota Firestore: daftar pesan pakai listener terbatas
// (CHAT_PAGE pesan terakhir), penanda online TIDAK pakai listener (dibaca
// sekali saat panel dibuka + tiap 5 menit selama panel terbuka).
// =====================================================================
import { db, auth } from './firebase';
import { doc, getDoc, setDoc, collection, serverTimestamp } from 'firebase/firestore';

export const CHAT_PAGE = 40;            // jumlah pesan terakhir yang dimuat
export const CHAT_MAX_LEN = 1000;       // batas panjang pesan (sama dengan firestore.rules)
export const PRESENCE_EVERY_MS = 5 * 60 * 1000;
export const ONLINE_WITHIN_MS = 11 * 60 * 1000;
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '🎉', '🙏', '🔥'];

const rp = (n) => 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
export const formatRupiahChat = rp;

/**
 * Kirim pesan OTOMATIS dari sistem ke ruang obrolan (closing baru, lunas, dst).
 * Tidak pernah melempar error — kalau gagal (mis. rules belum di-publish),
 * transaksi utamanya tetap jalan normal.
 * @param {string} text  isi pesan (maks 300 karakter, dipotong otomatis)
 * @param {string} [key] id unik peristiwa — kalau diisi, pesan yang sama
 *                       tidak akan dikirim dua kali (mis. 'lunas_GRP-123').
 */
export async function postSystemChat(text, key) {
  try {
    const user = auth.currentUser;
    if (!user || !text) return;
    const ref = key ? doc(db, 'chat_messages', `sys_${String(key).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}`) : doc(collection(db, 'chat_messages'));
    if (key) {
      const ex = await getDoc(ref);
      if (ex.exists()) return;
    }
    await setDoc(ref, {
      type: 'system', text: String(text).slice(0, 300), uid: user.uid, name: 'WHISys', role: 'system',
      createdAt: serverTimestamp(), clientAt: new Date().toISOString(), reactions: {}, deleted: false,
    });
  } catch (err) {
    console.warn('Pesan otomatis ruang obrolan gagal dikirim:', err?.message || err);
  }
}
