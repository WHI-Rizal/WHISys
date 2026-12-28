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
import { deriveGroupDppList, calculatePPN, isBookingPpnExempt } from './ppn';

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


// ---------- Riwayat pembayaran (uang masuk, sudah termasuk PPN 1,1%) ----------
const PAY_STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];
export const STAGE_LABEL = { 'DP Awal': 'DP 1', 'DP 2': 'DP 2', Pelunasan: 'Pelunasan' };

// Kelompokkan payments_income per bookingId (urut tanggal naik)
export const groupPaymentsByBooking = (payments = []) => {
  const m = new Map();
  for (const p of payments) {
    if (!p?.bookingId) continue;
    if (!m.has(p.bookingId)) m.set(p.bookingId, []);
    m.get(p.bookingId).push(p);
  }
  for (const list of m.values()) list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return m;
};

// Tahap tiap setoran — sama dengan modul Booking: pakai paymentStage kalau
// ada; setoran lama tanpa tahap: ke-1 = DP Awal, ke-2 = DP 2, ke-3+ = Pelunasan.
// Baris "Pindah ke Deposit" (isDepositConversion, nominal minus) = koreksi.
export const summarizePayments = (list = [], ppnExempt = false) => {
  const stages = Object.fromEntries(PAY_STAGES.map((k) => [k, { amount: 0, dates: [] }]));
  let koreksi = 0;
  let idx = 0;
  for (const p of list) {
    const amt = Math.round(Number(p.amount) || 0);
    if (p.isDepositConversion) { koreksi += amt; continue; }
    const st = PAY_STAGES.includes(p.paymentStage) ? p.paymentStage : (idx === 0 ? 'DP Awal' : idx === 1 ? 'DP 2' : 'Pelunasan');
    idx += 1;
    stages[st].amount += amt;
    const d = wibDate(p.createdAt);
    if (d && !stages[st].dates.includes(d)) stages[st].dates.push(d);
  }
  const totalPaid = PAY_STAGES.reduce((a, k) => a + stages[k].amount, 0) + koreksi;
  const { dpp: dppPaid, ppn: ppnPaid } = calculatePPN(totalPaid, ppnExempt);
  return { stages, koreksi, totalPaid, dppPaid, ppnPaid };
};

export const tglPendek = (iso) => { const [y, m, d] = String(iso || '').slice(0, 10).split('-'); return y && m && d ? `${d}/${m}/${y}` : ''; };

/**
 * @param {object} p
 * @param {object[]} p.bookings  semua booking
 * @param {object[]} p.packages  semua paket
 * @param {object}   p.jamaahById  { [jamaahId]: jamaahDoc } (untuk NIK)
 * @param {string}   p.masa  'YYYY-MM'
 * @param {'departure'|'transaction'} p.basis  dasar periode
 * @param {object[]} [p.payments]  payments_income (riwayat DP 1 / DP 2 / Pelunasan)
 * @returns {{ rows, maxUpdates, totals }}
 */
export function buildSalesReport({ bookings = [], packages = [], jamaahById = {}, masa, basis = 'departure', payments = [] }) {
  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const payBy = groupPaymentsByBooking(payments);
  const active = bookings.filter((b) => (b.status || 'active') === 'active' && !b.isTL);

  // DPP & PPN per pax — grup diurai bersama (sama seperti invoice grup)
  const dppOf = new Map();
  const exemptOf = new Map();
  const groups = new Map();
  for (const b of active) {
    const key = b.groupBookingCode ? `g:${b.groupBookingCode}` : `s:${b.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  for (const items of groups.values()) {
    // Umroh Reguler / Haji: tanpa PPN (lib/ppn)
    const exempt = isBookingPpnExempt(items[0], pkgById.get(items[0].packageId));
    const { dppList, ppnList } = deriveGroupDppList(
      items.map((b) => Number(b.totalAmount) || 0),
      items.map((b) => sumAmt(b.extraCharges) - sumAmt(b.extraDiscounts)),
      exempt,
    );
    items.forEach((b) => exemptOf.set(b.id, exempt));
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
      jenis: pkg?.type || '-',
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
      pay: summarizePayments(payBy.get(b.id) || [], exemptOf.get(b.id) === true),
      ppnExempt: exemptOf.get(b.id) === true,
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
    paid: t.paid + r.pay.totalPaid, ppnPaid: t.ppnPaid + r.pay.ppnPaid,
  }), { hargaPaket: 0, updates: 0, diskon: 0, dpp: 0, ppn: 0, total: 0, paid: 0, ppnPaid: 0 });
  const hasKoreksi = rows.some((r) => r.pay.koreksi);
  return { rows, maxUpdates, totals, hasKoreksi };
}

/**
 * PEMBATALAN — DP HANGUS (23 Des 2026, arahan konsultan):
 * uang jamaah yang batal & TIDAK direfund (hangus) diakui sebagai penjualan,
 * kena PPN 1,1%, dan dilaporkan di MASA SAAT UANG MASUK. Uang masuk sudah
 * termasuk PPN, jadi DPP & PPN diurai mundur (calculatePPN).
 * Bagian yang hangus diambil dari setoran PALING AWAL dulu (FIFO: DP 1
 * dulu, lalu DP 2, dst), lalu dikelompokkan per bulan setoran.
 * Batal yang setorannya dialihkan ke peserta lain di grup (forfeitedAmount 0)
 * dan booking reschedule tidak masuk (uangnya tidak hangus).
 */
export function buildCancelReport({ bookings = [], packages = [], jamaahById = {}, payments = [], masa }) {
  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const payBy = groupPaymentsByBooking(payments);
  const rows = [];
  for (const b of bookings) {
    if (b.status !== 'cancelled' || b.isTL) continue;
    const list = (payBy.get(b.id) || []).filter((p) => !p.isDepositConversion && Number(p.amount) > 0);
    const paid = list.reduce((a, p) => a + Math.round(Number(p.amount) || 0), 0);
    const refund = Math.round(Number(b.refundAmount) || 0);
    const forfeit = b.forfeitedAmount != null ? Math.round(Number(b.forfeitedAmount) || 0) : Math.max(0, paid - refund);
    if (forfeit <= 0 || !list.length) continue;
    // FIFO: bagian hangus diambil dari setoran paling awal
    let left = forfeit;
    let masukBulanIni = 0; let hangusBulanIni = 0; const tgl = [];
    for (const p of list) {
      const amt = Math.round(Number(p.amount) || 0);
      const take = Math.min(left, amt);
      left -= take;
      const d = wibDate(p.createdAt);
      if (d.slice(0, 7) === masa) {
        masukBulanIni += amt; hangusBulanIni += take;
        if (take > 0 && !tgl.includes(d)) tgl.push(d);
      }
    }
    if (hangusBulanIni <= 0) continue;
    const pkg = pkgById.get(b.packageId) || null;
    const dep = String(pkg?.departureDate || b.departureDate || '').slice(0, 10);
    const j = jamaahById[b.jamaahId] || {};
    const cancelExempt = isBookingPpnExempt(b, pkg);
    const { dpp, ppn } = calculatePPN(hangusBulanIni, cancelExempt);
    rows.push({
      id: b.id,
      bookingCode: b.bookingCode || b.groupBookingCode || '',
      trip: b.packageName || pkg?.name || '-',
      jenis: pkg?.type || '-',
      tanggalTrip: pkg ? rentangTrip(pkg) : (dep ? tglPanjang(dep) : '-'),
      nama: String(b.jamaahName || j.fullName || '-').trim(),
      nik: String(j.nik || b.nik || '').replace(/\s/g, ''),
      tglMasuk: tgl,
      uangMasuk: masukBulanIni,
      totalSetor: paid,
      refund,
      tglBatal: wibDate(b.cancelledAt),
      hangus: hangusBulanIni,
      dpp, ppn, ppnExempt: cancelExempt,
      alasan: b.cancelReason || '',
    });
  }
  rows.sort((a, b) => (a.tglMasuk[0] || '').localeCompare(b.tglMasuk[0] || '') || a.nama.localeCompare(b.nama));
  const totals = rows.reduce((t, r) => ({ hangus: t.hangus + r.hangus, dpp: t.dpp + r.dpp, ppn: t.ppn + r.ppn }), { hangus: 0, dpp: 0, ppn: 0 });
  return { rows, totals };
}

/**
 * Bangun worksheet SheetJS sesuai template konsultan. DPP dan Total Tagihan
 * berupa RUMUS Excel (=SUM...) supaya konsultan bisa menelusuri hitungannya.
 * Tiap "Update N" (biaya tambahan opsional) dapat 2 kolom: Keterangan (nama
 * biayanya) dan Nominal. SUM di Excel mengabaikan sel teks, jadi rumus DPP
 * tetap benar walau kolom keterangan ikut di range.
 * Di kanan Total Tagihan: Riwayat Pembayaran DP 1 / DP 2 / Pelunasan (tanggal
 * & nominal uang masuk, SUDAH termasuk PPN 1,1%), Total Dibayar, DPP & PPN
 * atas uang masuk, dan Sisa Tagihan.
 * Di bawahnya: bagian Pembatalan (DP Hangus) untuk masa yang sama.
 */
export function buildSalesReportSheet(XLSX, { rows, maxUpdates, hasKoreksi, cancelRows = [], masa, basis, companyName }) {
  const nUpd = Math.max(1, maxUpdates);
  const col = (i) => XLSX.utils.encode_col(i);
  const C = { trip: 0, jenis: 1, tgl: 2, nama: 3, nik: 4, harga: 5 };
  const updStart = 6;
  const cUpdName = (k) => updStart + 2 * k;
  const cUpdAmt = (k) => updStart + 2 * k + 1;
  const cDiskon = updStart + 2 * nUpd;
  const cDpp = cDiskon + 1;
  const cPpn = cDpp + 1;
  const cTotal = cPpn + 1;
  const cPayStart = cTotal + 1;
  const cStTgl = (k) => cPayStart + 2 * k;
  const cStAmt = (k) => cPayStart + 2 * k + 1;
  let c = cPayStart + 2 * PAY_STAGES.length;
  const cKoreksi = hasKoreksi ? c++ : -1;
  const cPaid = c++;
  const cDppPaid = c++;
  const cPpnPaid = c++;
  const cSisa = c++;
  const cKode = c++;
  const lastCol = cKode;
  const textCols = new Set([...Array.from({ length: nUpd }, (_, k) => cUpdName(k)), ...PAY_STAGES.map((_, k) => cStTgl(k))]);

  const aoa = [];
  aoa.push([`Laporan Penjualan ${companyName || 'PT Wisata Halal Indonesia'}`]);
  aoa.push([`Masa ${masaLabel(masa)} — berdasarkan ${basis === 'transaction' ? 'tanggal transaksi booking' : 'tanggal keberangkatan'}. Harga Paket, Update dan Diskon sebelum PPN (skema exclude, PPN 1,1% = 11% x 10% DPP Nilai Lain). Riwayat pembayaran = uang masuk, sudah termasuk PPN 1,1%.`]);
  const h1 = new Array(lastCol + 1).fill('');
  h1[C.harga] = 'Harga';
  for (let k = 0; k < nUpd; k++) h1[cUpdName(k)] = `Update ${k + 1}`;
  PAY_STAGES.forEach((st, k) => { h1[cStTgl(k)] = STAGE_LABEL[st]; });
  h1[cPaid] = 'Uang Masuk (termasuk PPN)';
  const h2 = new Array(lastCol + 1).fill('');
  h2[C.trip] = 'Trip'; h2[C.jenis] = 'Jenis Paket'; h2[C.tgl] = 'Tanggal Keberangkatan'; h2[C.nama] = 'Nama'; h2[C.nik] = 'NIK';
  h2[C.harga] = 'Harga Paket';
  for (let k = 0; k < nUpd; k++) { h2[cUpdName(k)] = 'Keterangan'; h2[cUpdAmt(k)] = 'Nominal'; }
  h2[cDiskon] = 'Diskon'; h2[cDpp] = 'DPP'; h2[cPpn] = 'PPN 1,1%'; h2[cTotal] = 'Total Tagihan';
  PAY_STAGES.forEach((_, k) => { h2[cStTgl(k)] = 'Tanggal'; h2[cStAmt(k)] = 'Nominal'; });
  if (hasKoreksi) h2[cKoreksi] = 'Koreksi (Pindah ke Deposit)';
  h2[cPaid] = 'Total Dibayar'; h2[cDppPaid] = 'DPP'; h2[cPpnPaid] = 'PPN 1,1%';
  h2[cSisa] = 'Sisa Tagihan'; h2[cKode] = 'Kode Booking';
  aoa.push(h1, h2);
  const firstDataRow = aoa.length + 1;

  rows.forEach((r) => {
    const line = new Array(lastCol + 1).fill('');
    line[C.trip] = r.trip; line[C.jenis] = r.jenis; line[C.tgl] = r.tanggalTrip; line[C.nama] = r.nama; line[C.nik] = r.nik;
    line[C.harga] = r.hargaPaket;
    for (let k = 0; k < nUpd; k++) {
      line[cUpdName(k)] = r.updateNames[k] ?? '';
      line[cUpdAmt(k)] = r.updates[k] ?? '';
    }
    line[cDiskon] = r.diskon || '';
    line[cPpn] = r.ppn;
    const pay = r.pay || summarizePayments([]);
    PAY_STAGES.forEach((st, k) => {
      line[cStTgl(k)] = pay.stages[st].dates.map(tglPendek).join(', ');
      line[cStAmt(k)] = pay.stages[st].amount || '';
    });
    if (hasKoreksi) line[cKoreksi] = pay.koreksi || '';
    line[cKode] = r.bookingCode;
    aoa.push(line);
  });
  const lastDataRow = aoa.length;
  const totalRow = lastDataRow + 1;
  const tline = new Array(lastCol + 1).fill('');
  tline[C.trip] = `TOTAL (${rows.length} pax)`;
  aoa.push(tline);

  // ----- Bagian Pembatalan (DP Hangus) -----
  const K = { trip: 0, jenis: 1, tgl: 2, nama: 3, nik: 4, tglMasuk: 5, masuk: 6, setor: 7, refund: 8, tglBatal: 9, hangus: 10, dpp: 11, ppn: 12, kode: 13, alasan: 14 };
  aoa.push([], []);
  const cancelTitleRow = aoa.length + 1;
  aoa.push([`Pembatalan — DP Hangus (diakui penjualan, kena PPN 1,1%, dilaporkan di masa uang masuk: ${masaLabel(masa)})`]);
  aoa.push(['Trip', 'Jenis Paket', 'Tanggal Keberangkatan', 'Nama', 'NIK', 'Tgl Uang Masuk', 'Uang Masuk (masa ini)', 'Total Setoran', 'Refund', 'Tgl Batal', 'DP Hangus (masa ini)', 'DPP', 'PPN 1,1%', 'Kode Booking', 'Alasan Batal']);
  const cFirst = aoa.length + 1;
  cancelRows.forEach((r) => {
    aoa.push([r.trip, r.jenis, r.tanggalTrip, r.nama, r.nik, r.tglMasuk.map(tglPendek).join(', '), r.uangMasuk, r.totalSetor, r.refund || '',
      tglPendek(r.tglBatal), r.hangus, '', '', r.bookingCode, r.alasan]);
  });
  if (!cancelRows.length) aoa.push(['Tidak ada pembatalan dengan DP hangus di masa ini.']);
  const cLast = aoa.length;
  const cTotalRow = cLast + 1;
  aoa.push([`TOTAL PEMBATALAN (${cancelRows.length} pax)`]);
  aoa.push([]);
  const grandRow = aoa.length + 1;
  aoa.push(['TOTAL DPP & PPN MASA INI (penjualan + DP hangus)']);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const numFmt = '#,##0;(#,##0);-';
  const setF = (cc, r, f) => { ws[`${col(cc)}${r}`] = { t: 'n', f, z: numFmt }; };
  const setFmt = (cc, r) => { const cell = ws[`${col(cc)}${r}`]; if (cell && cell.t === 'n') cell.z = numFmt; };
  const stageAmtRefs = (r) => PAY_STAGES.map((_, k) => `${col(cStAmt(k))}${r}`).concat(hasKoreksi ? [`${col(cKoreksi)}${r}`] : []);
  for (let r = firstDataRow; r <= lastDataRow; r++) {
    setF(cDpp, r, `SUM(${col(C.harga)}${r}:${col(cDiskon - 1)}${r})-${col(cDiskon)}${r}`);
    setF(cTotal, r, `${col(cDpp)}${r}+${col(cPpn)}${r}`);
    setF(cPaid, r, `SUM(${stageAmtRefs(r).join(',')})`);
    setF(cDppPaid, r, rows[r - firstDataRow]?.ppnExempt ? `${col(cPaid)}${r}` : `ROUND(${col(cPaid)}${r}/1.011,0)`);
    setF(cPpnPaid, r, `${col(cPaid)}${r}-${col(cDppPaid)}${r}`);
    setF(cSisa, r, `${col(cTotal)}${r}-${col(cPaid)}${r}`);
    for (let cc = C.harga; cc <= cSisa; cc++) if (!textCols.has(cc)) setFmt(cc, r);
    const nikCell = ws[`${col(C.nik)}${r}`];
    if (nikCell) { nikCell.t = 's'; nikCell.v = String(nikCell.v || ''); }
  }
  if (rows.length) {
    for (let cc = C.harga; cc <= cSisa; cc++) if (!textCols.has(cc)) setF(cc, totalRow, `SUM(${col(cc)}${firstDataRow}:${col(cc)}${lastDataRow})`);
  }
  if (cancelRows.length) {
    for (let r = cFirst; r <= cLast; r++) {
      setF(K.dpp, r, cancelRows[r - cFirst]?.ppnExempt ? `${col(K.hangus)}${r}` : `ROUND(${col(K.hangus)}${r}/1.011,0)`);
      setF(K.ppn, r, `${col(K.hangus)}${r}-${col(K.dpp)}${r}`);
      [K.masuk, K.setor, K.refund].forEach((cc) => setFmt(cc, r));
      setFmt(K.hangus, r);
      const nikCell = ws[`${col(K.nik)}${r}`];
      if (nikCell) { nikCell.t = 's'; nikCell.v = String(nikCell.v || ''); }
    }
    [K.hangus, K.dpp, K.ppn].forEach((cc) => setF(cc, cTotalRow, `SUM(${col(cc)}${cFirst}:${col(cc)}${cLast})`));
  }
  // Rekap gabungan: DPP & PPN penjualan (kolom DPP/PPN tabel utama) + DP hangus
  const mainDpp = rows.length ? `${col(cDpp)}${totalRow}` : '0';
  const mainPpn = rows.length ? `${col(cPpn)}${totalRow}` : '0';
  const canDpp = cancelRows.length ? `${col(K.dpp)}${cTotalRow}` : '0';
  const canPpn = cancelRows.length ? `${col(K.ppn)}${cTotalRow}` : '0';
  setF(K.dpp, grandRow, `${mainDpp}+${canDpp}`);
  setF(K.ppn, grandRow, `${mainPpn}+${canPpn}`);
  ws[`${col(K.hangus)}${grandRow}`] = { t: 's', v: 'DPP / PPN →' };

  ws['!ref'] = XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: Math.max(lastCol, K.alasan), r: grandRow - 1 } });
  ws['!merges'] = [
    ...Array.from({ length: nUpd }, (_, k) => ({ s: { r: 2, c: cUpdName(k) }, e: { r: 2, c: cUpdAmt(k) } })),
    ...PAY_STAGES.map((_, k) => ({ s: { r: 2, c: cStTgl(k) }, e: { r: 2, c: cStAmt(k) } })),
    { s: { r: 2, c: cPaid }, e: { r: 2, c: cPpnPaid } },
  ];
  const widths = new Array(Math.max(lastCol, K.alasan) + 1).fill(14);
  [34, 24, 38, 28, 19, 14].forEach((w, i) => { widths[i] = w; });
  for (let k = 0; k < nUpd; k++) { widths[cUpdName(k)] = 24; widths[cUpdAmt(k)] = 12; }
  PAY_STAGES.forEach((_, k) => { widths[cStTgl(k)] = 12; widths[cStAmt(k)] = 13; });
  widths[cKode] = Math.max(widths[cKode], 16);
  ws['!cols'] = widths.map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: `A4:${col(lastCol)}${lastDataRow}` };
  void cancelTitleRow;
  return ws;
}
