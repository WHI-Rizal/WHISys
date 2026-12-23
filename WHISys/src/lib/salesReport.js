// =====================================================================
// SALES REPORT (Laporan Penjualan) untuk pelaporan PPN — 23 Des 2026
// Format mengikuti template konsultan pajak (Bahasan Meeting 11.12.2026):
//   Trip | Tanggal Keberangkatan | Nama | NIK | Harga Paket |
//   Update 1..N (biaya tambahan opsional) | Diskon | DPP | PPN 1,1% | Total Tagihan
//
// Satu baris = satu jamaah (booking per pax). Semua nominal "Harga Paket",
// "Update" dan "Diskon" adalah nilai SEBELUM PPN (skema exclude, sama dengan
// invoice). DPP & PPN per pax diurai persis seperti invoice grup
// (deriveGroupDppList), jadi angkanya sama dengan yang tercetak di invoice.
// =====================================================================
import { deriveGroupDppList } from './ppn';

export const BULAN_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
export const masaLabel = (m) => { const [y, mm] = String(m || '').split('-'); return y && mm ? `${BULAN_ID[Number(mm) - 1]} ${y}` : (m || '-'); };

const sumAmt = (list) => (list || []).reduce((a, c) => a + (Number(c?.amount) || 0), 0);

// "2026-12-01" -> "1 Desember 2026"
export const tglPanjang = (iso) => {
  const s = String(iso || '').slice(0, 10);
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return '';
  return `${d} ${BULAN_ID[m - 1]} ${y}`;
};

// Tanggal pulang = berangkat + (durasi hari - 1). Durasi dari "9 Hari" / "9H7M" / 9.
export const tanggalPulang = (departureDate, durationDays) => {
  const s = String(departureDate || '').slice(0, 10);
  const n = parseInt(String(durationDays || '').match(/\d+/)?.[0] || '', 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !n || n < 1) return '';
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n - 1);
  return d.toISOString().slice(0, 10);
};

export const rentangTrip = (pkg) => {
  const dep = String(pkg?.departureDate || '').slice(0, 10);
  if (!dep) return '-';
  const ret = tanggalPulang(dep, pkg?.durationDays);
  return ret && ret !== dep ? `${tglPanjang(dep)} s.d ${tglPanjang(ret)}` : tglPanjang(dep);
};

// Tanggal transaksi booking (WIB) -> 'YYYY-MM-DD'
const wibDate = (v) => {
  if (!v) return '';
  const raw = typeof v === 'string' ? v : (v.toDate ? v.toDate().toISOString() : String(v));
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? raw.slice(0, 10) : new Date(t + 7 * 3600 * 1000).toISOString().slice(0, 10);
};

/**
 * @param {object} p
 * @param {object[]} p.bookings  semua booking
 * @param {object[]} p.packages  semua paket
 * @param {object}   p.jamaahById  { [jamaahId]: jamaahDoc } (untuk NIK)
 * @param {string}   p.masa  'YYYY-MM'
 * @param {'departure'|'transaction'} p.basis  dasar periode
 * @returns {{ rows, maxUpdates, totals }}
 */
export function buildSalesReport({ bookings = [], packages = [], jamaahById = {}, masa, basis = 'departure' }) {
  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const active = bookings.filter((b) => (b.status || 'active') === 'active' && !b.isTL);

  // DPP & PPN per pax — grup diurai bersama (sama seperti invoice grup)
  const dppOf = new Map();
  const groups = new Map();
  for (const b of active) {
    const key = b.groupBookingCode ? `g:${b.groupBookingCode}` : `s:${b.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  for (const items of groups.values()) {
    const { dppList, ppnList } = deriveGroupDppList(
      items.map((b) => Number(b.totalAmount) || 0),
      items.map((b) => sumAmt(b.extraCharges) - sumAmt(b.extraDiscounts)),
    );
    items.forEach((b, i) => dppOf.set(b.id, { dpp: dppList[i], ppn: ppnList[i] }));
  }

  const rows = [];
  for (const b of active) {
    const pkg = pkgById.get(b.packageId) || null;
    const dep = String(pkg?.departureDate || b.departureDate || '').slice(0, 10);
    const trx = wibDate(b.createdAt);
    const periodDate = basis === 'transaction' ? trx : dep;
    if (!masa || String(periodDate).slice(0, 7) !== masa) continue;

    const { dpp, ppn } = dppOf.get(b.id) || { dpp: 0, ppn: 0 };
    const charges = (b.extraCharges || []).filter((c) => Number(c?.amount));
    const discount = sumAmt(b.extraDiscounts);
    const updates = charges.map((c) => Math.round(Number(c.amount) || 0));
    const hargaPaket = dpp - sumAmt(charges) + discount;
    const j = jamaahById[b.jamaahId] || {};
    rows.push({
      id: b.id,
      bookingCode: b.groupBookingCode || b.bookingCode || '',
      trip: b.packageName || pkg?.name || '-',
      departureDate: dep,
      tanggalTrip: pkg ? rentangTrip(pkg) : (dep ? tglPanjang(dep) : '-'),
      transactionDate: trx,
      nama: String(b.jamaahName || j.fullName || '-').trim(),
      nik: String(j.nik || b.nik || '').replace(/\s/g, ''),
      hargaPaket,
      updates,
      updateNames: charges.map((c) => [c.name || 'Biaya Tambahan', c.notes].filter(Boolean).join(' - ')),
      diskon: discount,
      dpp,
      ppn,
      total: Math.round(Number(b.totalAmount) || 0),
    });
  }
  rows.sort((a, b) => (a.departureDate || '').localeCompare(b.departureDate || '')
    || a.trip.localeCompare(b.trip) || a.bookingCode.localeCompare(b.bookingCode) || a.nama.localeCompare(b.nama));

  const maxUpdates = rows.reduce((m, r) => Math.max(m, r.updates.length), 0);
  const totals = rows.reduce((t, r) => ({
    hargaPaket: t.hargaPaket + r.hargaPaket,
    updates: t.updates + r.updates.reduce((a, x) => a + x, 0),
    diskon: t.diskon + r.diskon,
    dpp: t.dpp + r.dpp, ppn: t.ppn + r.ppn, total: t.total + r.total,
  }), { hargaPaket: 0, updates: 0, diskon: 0, dpp: 0, ppn: 0, total: 0 });
  return { rows, maxUpdates, totals };
}

/**
 * Bangun worksheet SheetJS sesuai template konsultan. DPP dan Total Tagihan
 * berupa RUMUS Excel (=SUM...) supaya konsultan bisa menelusuri hitungannya.
 * Tiap "Update N" (biaya tambahan opsional) dapat 2 kolom: Keterangan (nama
 * biayanya, mis. "Single Supplement") dan Nominal. SUM di Excel mengabaikan
 * sel teks, jadi rumus DPP tetap benar walau kolom keterangan ikut di range.
 */
export function buildSalesReportSheet(XLSX, { rows, maxUpdates, masa, basis, companyName }) {
  const nUpd = Math.max(1, maxUpdates);
  const col = (i) => XLSX.utils.encode_col(i);
  // indeks kolom
  const C = { trip: 0, tgl: 1, nama: 2, nik: 3, harga: 4 };
  const updStart = 5;
  const cUpdName = (k) => updStart + 2 * k;
  const cUpdAmt = (k) => updStart + 2 * k + 1;
  const cDiskon = updStart + 2 * nUpd;
  const cDpp = cDiskon + 1;
  const cPpn = cDpp + 1;
  const cTotal = cPpn + 1;
  const cKode = cTotal + 1;
  const lastCol = cKode;
  const isNameCol = (c) => c >= updStart && c < cDiskon && (c - updStart) % 2 === 0;

  const aoa = [];
  aoa.push([`Laporan Penjualan ${companyName || 'PT Wisata Halal Indonesia'}`]);
  aoa.push([`Masa ${masaLabel(masa)} — berdasarkan ${basis === 'transaction' ? 'tanggal transaksi booking' : 'tanggal keberangkatan'}. Nominal Harga Paket, Update dan Diskon sebelum PPN (skema exclude, PPN 1,1% = 11% x 10% DPP Nilai Lain).`]);
  const h1 = new Array(lastCol + 1).fill('');
  h1[C.harga] = 'Harga';
  for (let k = 0; k < nUpd; k++) h1[cUpdName(k)] = `Update ${k + 1}`;
  const h2 = new Array(lastCol + 1).fill('');
  h2[C.trip] = 'Trip'; h2[C.tgl] = 'Tanggal Keberangkatan'; h2[C.nama] = 'Nama'; h2[C.nik] = 'NIK';
  h2[C.harga] = 'Harga Paket';
  for (let k = 0; k < nUpd; k++) { h2[cUpdName(k)] = 'Keterangan'; h2[cUpdAmt(k)] = 'Nominal'; }
  h2[cDiskon] = 'Diskon'; h2[cDpp] = 'DPP'; h2[cPpn] = 'PPN 1,1%'; h2[cTotal] = 'Total Tagihan';
  h2[cKode] = 'Kode Booking';
  aoa.push(h1, h2);
  const firstDataRow = aoa.length + 1; // 1-based Excel row

  rows.forEach((r) => {
    const line = new Array(lastCol + 1).fill('');
    line[C.trip] = r.trip; line[C.tgl] = r.tanggalTrip; line[C.nama] = r.nama; line[C.nik] = r.nik;
    line[C.harga] = r.hargaPaket;
    for (let k = 0; k < nUpd; k++) {
      line[cUpdName(k)] = r.updateNames[k] ?? '';
      line[cUpdAmt(k)] = r.updates[k] ?? '';
    }
    line[cDiskon] = r.diskon || '';
    line[cPpn] = r.ppn;
    line[cKode] = r.bookingCode;
    aoa.push(line);
  });
  const lastDataRow = aoa.length;
  const totalRow = lastDataRow + 1;
  const tline = new Array(lastCol + 1).fill('');
  tline[C.trip] = `TOTAL (${rows.length} pax)`;
  aoa.push(tline);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const numFmt = '#,##0;(#,##0);-';
  const setF = (c, r, f) => { ws[`${col(c)}${r}`] = { t: 'n', f, z: numFmt }; };
  const setFmt = (c, r) => { const cell = ws[`${col(c)}${r}`]; if (cell && cell.t === 'n') cell.z = numFmt; };
  for (let r = firstDataRow; r <= lastDataRow; r++) {
    // DPP = Harga Paket + semua Nominal Update - Diskon ; Total = DPP + PPN
    setF(cDpp, r, `SUM(${col(C.harga)}${r}:${col(cDiskon - 1)}${r})-${col(cDiskon)}${r}`);
    setF(cTotal, r, `${col(cDpp)}${r}+${col(cPpn)}${r}`);
    for (let c = C.harga; c <= cPpn; c++) if (!isNameCol(c)) setFmt(c, r);
    const nikCell = ws[`${col(C.nik)}${r}`];
    if (nikCell) { nikCell.t = 's'; nikCell.v = String(nikCell.v || ''); }
  }
  if (rows.length) {
    for (let c = C.harga; c <= cTotal; c++) if (!isNameCol(c)) setF(c, totalRow, `SUM(${col(c)}${firstDataRow}:${col(c)}${lastDataRow})`);
  }
  ws['!ref'] = XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: lastCol, r: totalRow - 1 } });
  ws['!merges'] = Array.from({ length: nUpd }, (_, k) => ({ s: { r: 2, c: cUpdName(k) }, e: { r: 2, c: cUpdAmt(k) } }));
  ws['!cols'] = [
    { wch: 34 }, { wch: 38 }, { wch: 28 }, { wch: 19 }, { wch: 14 },
    ...Array.from({ length: nUpd }, () => [{ wch: 24 }, { wch: 12 }]).flat(),
    { wch: 12 }, { wch: 15 }, { wch: 12 }, { wch: 16 }, { wch: 16 },
  ];
  ws['!autofilter'] = { ref: `A4:${col(lastCol)}${lastDataRow}` };
  return ws;
}
