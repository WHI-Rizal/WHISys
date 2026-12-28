// Helper format bersama buat halaman publik katalog (`/katalog`) dan detail
// paket (`/katalog/[id]`) — dipisah ke sini biar nggak duplikat logic antar
// 2 halaman itu. Murni fungsi format/parsing, nggak ada fetch/state di sini.

export const BULAN_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

export function parseDeparture(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d;
}

export function formatTanggalPanjang(iso) {
  const d = parseDeparture(iso);
  if (!d) return '-';
  return `${String(d.getDate()).padStart(2, '0')} ${BULAN_ID[d.getMonth()]} ${d.getFullYear()}`;
}

export function monthYearKey(iso) {
  const d = parseDeparture(iso);
  if (!d) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function monthYearLabel(key) {
  const [year, month] = key.split('-');
  return `${BULAN_ID[Number(month) - 1]} ${year}`;
}

export function formatRupiah(n) {
  if (!n || !isFinite(n)) return null;
  return 'Rp ' + Number(n).toLocaleString('id-ID');
}

export function hargaMulai(pkg) {
  const candidates = [pkg.priceQuint, pkg.priceQuad, pkg.priceTriple, pkg.priceDouble, pkg.priceMain]
    .map((v) => Number(v))
    .filter((v) => v > 0);
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

export const WA_NUMBER = '628123456789'; // TODO: ganti ke nomor CS asli

export function waLinkUntukPaket(pkg) {
  const teks = `Assalamu'alaikum, saya tertarik dengan paket "${pkg.name || pkg.code}", boleh minta info detailnya?`;
  return `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(teks)}`;
}

// Tanggal hari ini di WIB (UTC+7), format YYYY-MM-DD.
function todayWIB() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

// Tanggal berangkat sebagai YYYY-MM-DD (kosong kalau nggak terbaca).
function departureDay(iso) {
  if (!iso) return '';
  const s = String(iso);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

// Paket sudah lewat tanggal berangkat (tanggal berangkat sebelum hari ini WIB).
// Paket yang berangkat HARI INI belum dianggap lewat.
export function isDeparted(pkg) {
  const dep = departureDay(pkg?.departureDate);
  return !!dep && dep < todayWIB();
}

// SOLD kalau: (1) seat habis, yaitu paket punya kuota (quotaTotal > 0) dan
// sisanya sudah 0, ATAU (2) tanggal berangkat sudah lewat. Paket tanpa kuota
// (misal akomodasi/LA yang kuotanya 0) nggak dianggap habis karena seat,
// tapi tetap SOLD kalau tanggal berangkatnya sudah lewat.
export function isSoldOut(pkg) {
  if (isDeparted(pkg)) return true;
  return Number(pkg?.quotaTotal) > 0
    && typeof pkg?.quotaRemaining === 'number'
    && pkg.quotaRemaining <= 0;
}

// Urutan katalog: tanggal berangkat terdekat dulu. Paket tanpa tanggal valid ditaruh paling bawah,
// lalu urut nama biar hasilnya stabil. (Sebelumnya diimpor route katalog tapi belum diekspor,
// sehingga .sort(undefined) jalan tanpa mengurutkan berdasarkan tanggal.)
export function compareByDeparture(a, b) {
  const da = parseDeparture(a?.departureDate);
  const db = parseDeparture(b?.departureDate);
  if (da && db) {
    const diff = da.getTime() - db.getTime();
    if (diff !== 0) return diff;
  } else if (da) {
    return -1;
  } else if (db) {
    return 1;
  }
  return String(a?.name || '').localeCompare(String(b?.name || ''), 'id');
}
