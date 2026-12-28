// =====================================================================
// Invoice booking/grup untuk CRM (baca-saja). Isi & tampilannya DISALIN dari
// pembuat invoice di dashboard staf (BookingsModule.jsx: tombol "Cetak Invoice"
// di header grup booking) supaya hasilnya sama persis. Bedanya hanya:
//   - jalan di server (data dibaca lewat Admin SDK), zona waktu dikunci Asia/Jakarta;
//   - semua teks dari database di-escape (CRM menampilkannya di iframe tanpa script);
//   - TIDAK memuat NIK/paspor/alamat (invoice grup memang hanya memuat nama, tagihan, setoran).
// tests-crm/t_invoice.mjs membandingkan keluaran modul ini dengan kode di BookingsModule.jsx,
// jadi kalau tampilan invoice di dashboard diubah, tes itu gagal sebagai pengingat untuk menyamakan.
// =====================================================================
import { calculatePPN, deriveGroupDppList, isBookingPpnExempt } from './ppn';
import { CrmError } from './crmConst';
import { normalizePhone, findJamaahIdsByPhone } from './crmData';

const TZ = 'Asia/Jakarta';
const DATE_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
const TODAY_FMT = new Intl.DateTimeFormat('id-ID', { timeZone: TZ });
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Semua pembangun HTML ada di dalam pabrik ini supaya `companyInfo` dan "hari ini" bisa disuntikkan.
export const createInvoiceBuilder = ({ companyInfo = null, now = new Date() } = {}) => {
  const NOW_ISO = now.toISOString();
  const TODAY = TODAY_FMT.format(now);
  const formatDateDDMMYYYY = (dateString) => {
    if (!dateString || dateString === '-') return '-';
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return esc(dateString);
    const p = Object.fromEntries(DATE_FMT.formatToParts(date).map(x => [x.type, x.value]));
    return `${p.day}/${p.month}/${p.year}`;
  };

  const shiftDateByDays = (dateInput, days) => {
    if (!dateInput) return null;
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    // Asia/Jakarta tidak mengenal DST: geser hari = geser 24 jam (sama dengan setDate di browser staf).
    return new Date(d.getTime() + days * 86400000).toISOString().slice(0, 10);
  };

  const getDueDatePelunasan = (booking) => (booking?.pelunasanPaid ? null : shiftDateByDays(booking?.departureDate, -40));

  // Due Date DP 2 = H+30 setelah DP pertama. DP pertama dianggap sama
  // dengan tanggal booking ini pertama kali dicatat (createdAt booking selalu
  // diisi dari tanggal setoran DP awal, lihat komentar di alur handleSubmit).
  // Hilang kalau sudah ada setoran tahap DP 2 / Pelunasan (booking.dp2Paid).
  const getDueDateDP2 = (booking) => (booking?.dp2Paid ? null : shiftDateByDays(booking?.createdAt, 30));

  const isOverdue = (dueDateStr) => {
    if (!dueDateStr) return false;
    return dueDateStr < NOW_ISO.slice(0, 10);
  };

  const buildTransactionRow = (docs, isFallbackMerge) => {
    const totalAmount = docs.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
    const first = docs[0];
    const isMerged = docs.length > 1;
    let notes = first.notes || '';
    if (isMerged) {
      notes = `${notes} (Dibagi ke ${docs.length} peserta)`;
      if (isFallbackMerge) notes += ' (digabung otomatis, estimasi)';
    }
    return {
      key: isMerged ? `merged_${docs.map(d => d.id).join('_')}` : first.id,
      docs,
      isMerged,
      amount: totalAmount,
      paymentMethod: first.paymentMethod,
      accountName: first.accountName || '',
      notes,
      createdAt: first.createdAt
    };
  };

  // Gabungkan seluruh payments_income yang keambil (lintas semua peserta dalam 1
  // grup) jadi baris TRANSAKSI seperti yang aslinya dialami staff yang nyetor —
  // bukan per-pax hasil split. Dokumen yang share `groupTransactionId` yang sama
  // digabung sebagai 1 transaksi (akurat — field ini ditulis pas app benar-benar
  // nge-split 1 setoran jadi beberapa dokumen). Buat data lama sebelum field ini
  // ada (`groupTransactionId` kosong), dicoba fallback heuristik: dokumen yang
  // metode & catatannya sama PERSIS dan createdAt-nya jatuh di menit yang sama
  // dianggap 1 transaksi juga — tapi ini cuma tebakan (nggak ada bukti pasti),
  // makanya ditandai jelas "(digabung otomatis, estimasi)" di catatannya.
  const buildMergedGroupTransactions = (paymentsFlat) => {
    const withGtx = paymentsFlat.filter(p => p.groupTransactionId);
    const withoutGtx = paymentsFlat.filter(p => !p.groupTransactionId);

    const rows = [];

    // 1. Gabungan AKURAT — sama groupTransactionId
    const gtxMap = {};
    withGtx.forEach(p => {
      if (!gtxMap[p.groupTransactionId]) gtxMap[p.groupTransactionId] = [];
      gtxMap[p.groupTransactionId].push(p);
    });
    Object.values(gtxMap).forEach(docs => rows.push(buildTransactionRow(docs, false)));

    // 2. Fallback heuristik buat data lama tanpa groupTransactionId — sama
    // metode+catatan persis & createdAt di menit yang sama (slice 0,16 dari ISO
    // string) dianggap 1 transaksi. Kalau cuma ketemu 1 dokumen yang cocok
    // (nggak ada pasangannya), tetap ditampilkan berdiri sendiri sebagai
    // transaksi tunggal biasa — nggak dipaksa gabung.
    const fallbackMap = {};
    withoutGtx.forEach(p => {
      const key = `${p.paymentMethod || ''}||${p.notes || ''}||${(p.createdAt || '').slice(0, 16)}`;
      if (!fallbackMap[key]) fallbackMap[key] = [];
      fallbackMap[key].push(p);
    });
    Object.values(fallbackMap).forEach(docs => {
      if (docs.length >= 2) {
        rows.push(buildTransactionRow(docs, true));
      } else {
        docs.forEach(p => rows.push(buildTransactionRow([p], false)));
      }
    });

    return rows.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  };

  const mergeExtraLists = (items, key) => {
    const map = {};
    const order = [];
    (items || []).forEach(b => {
      (b[key] || []).forEach(entry => {
        if (!map[entry.id]) {
          map[entry.id] = { id: entry.id, name: entry.name || '', notes: entry.notes || '', amount: 0 };
          order.push(entry.id);
        }
        map[entry.id].amount += Number(entry.amount) || 0;
      });
    });
    return order.map(id => map[id]);
  };

  const getCompanyInvoiceVars = () => {
    // Daftar Rekening Pembayaran — sekarang bisa lebih dari satu (mis. BSI
    // & Mandiri sekaligus), diambil dari array `bankAccounts` yang diatur
    // di menu Pengaturan > Identitas PT. Kalau array itu belum ada (data
    // lama / belum sempat disimpan ulang), fallback ke field tunggal
    // `bankName`/`bankAccount` yang lama, biar invoice tetap tampil normal.
    const bankAccountsList = (Array.isArray(companyInfo?.bankAccounts) && companyInfo.bankAccounts.length > 0)
      ? companyInfo.bankAccounts
      : [{
          bankName: companyInfo?.bankName || 'Bank Syariah Indonesia (BSI)',
          bankAccount: companyInfo?.bankAccount || '788-9900-112 a.n. PT. Wisata Halal Internasional'
        }];

    // HTML siap-pakai buat ditaruh langsung di kotak "Informasi Pembayaran"
    // invoice — dibikin RINGKAS, 1 baris per rekening (Nama Bank — No.
    // Rekening & A.N), biar nggak makan tempat walau rekeningnya lebih dari
    // satu.
    const bankAccountsHtml = bankAccountsList.map(acc => `
              <div class="bank-row"><strong>${esc(acc.bankName)}</strong><br>No. Rek: <strong>${esc(acc.bankAccount)}</strong></div>`
    ).join('');

    return {
      compName: esc(companyInfo?.name || 'PT. WISATA HALAL INTERNASIONAL'),
      compAddress: esc(companyInfo?.address || 'Ruko Graha Cirendeu No.1C Jl. Cirendeu Raya, Tangerang Selatan, Banten, Indonesia, 15445'),
      // compPpiu sengaja DIHAPUS dari cetakan invoice — sistem ini baru
      // dipakai buat paket Wisata Halal (leisure), belum buat Umrah/Haji,
      // jadi nomor izin PPIU (yang emang khusus penyelenggara Umrah/Haji)
      // nggak relevan ditampilkan di invoice.
      compPhone: esc(companyInfo?.phone || '+62 812-0000-0000'),
      compEmail: esc(companyInfo?.email || 'admin@wisatahalalindonesia.id'),
      bankAccountsList,
      bankAccountsHtml
    };
  };

  // Baris "Jatuh Tempo" di invoice — cuma dimunculkan selama booking belum
  // lunas. Tanggal yang udah lewat ditandai merah biar kelihatan.
  const buildDueDatesHtml = (booking) => {
    if (booking.paymentStatus === 'Full Payment') return '';
    const dueDP2 = getDueDateDP2(booking);
    const duePelunasan = getDueDatePelunasan(booking);
    const rows = [];
    if (dueDP2) {
      rows.push(`<p>Jatuh Tempo DP 2: <strong style="${isOverdue(dueDP2) ? 'color:#e11d48;' : ''}">${formatDateDDMMYYYY(dueDP2)}${isOverdue(dueDP2) ? ' (lewat)' : ''}</strong></p>`);
    }
    if (duePelunasan) {
      rows.push(`<p>Jatuh Tempo Pelunasan: <strong style="${isOverdue(duePelunasan) ? 'color:#e11d48;' : ''}">${formatDateDDMMYYYY(duePelunasan)}${isOverdue(duePelunasan) ? ' (lewat)' : ''}</strong></p>`);
    }
    return rows.join('');
  };


  const wrapInvoiceDocument = (title, bodyHtml) => `
      <!DOCTYPE html>
      <html>
        <head>
          <title>${esc(title)}</title>
          <style>
            body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #1e293b; margin: 0; padding: 40px; background-color: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            .invoice-box { position: relative; max-width: 800px; margin: auto; border: 1px solid #e2e8f0; padding: 35px; border-radius: 12px; overflow: hidden; }
            .paid-stamp { position: absolute; top: -6px; left: 50%; width: 110px; text-align: center; border: 3px solid #059669; border-radius: 8px; box-shadow: inset 0 0 0 3px rgba(5,150,105,0.35); padding: 6px 2px; transform: translateX(-50%) rotate(-13deg); opacity: 0.85; pointer-events: none; }
            .paid-stamp .stamp-title { font-size: 15px; font-weight: 900; color: #059669; letter-spacing: 1.5px; font-family: 'Courier New', Courier, monospace; line-height: 1.15; }
            .paid-stamp .stamp-sub { font-size: 6px; font-weight: 700; color: #059669; letter-spacing: 1px; margin-top: 2px; font-family: 'Courier New', Courier, monospace; }
            .validity-note { font-size: 9px; color: #94a3b8; font-style: italic; margin-top: 6px; }
            .kop-header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px double #059669; padding-bottom: 20px; margin-bottom: 25px; }
            .company-logo-title { font-size: 22px; font-weight: 800; color: #065f46; letter-spacing: -0.5px; margin: 0; }
            .company-sub { font-size: 11px; color: #047857; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin: 2px 0 8px 0; }
            .company-address { font-size: 11px; color: #475569; line-height: 1.5; margin: 0; }
            .invoice-type { font-size: 20px; font-weight: 800; text-transform: uppercase; text-align: right; }
            .badge { display: inline-block; padding: 4px 12px; border-radius: 20px; font-size: 11px; font-weight: bold; margin-top: 5px; }
            .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 25px; }
            .meta-card { background: #f8fafc; padding: 15px; border-radius: 8px; border: 1px solid #f1f5f9; }
            .meta-card h4 { margin: 0 0 8px 0; font-size: 11px; text-transform: uppercase; color: #059669; letter-spacing: 0.5px; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; }
            .meta-card p { margin: 3px 0; font-size: 12px; color: #334155; }
            table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
            th { background-color: #f1f5f9; text-align: left; padding: 10px 12px; font-size: 11px; text-transform: uppercase; color: #475569; border-bottom: 2px solid #cbd5e1; }
            td { padding: 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; }
            .summary-table { width: 100%; margin: 0; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
            .summary-table td { padding: 8px 12px; }
            .summary-header-row { background-color: #f1f5f9; font-weight: bold; }
            .summary-table .total-row { font-size: 14px; font-weight: bold; color: #0f172a; background-color: #f8fafc; border-top: 2px solid #cbd5e1; }
            .summary-footer-grid { display: grid; grid-template-columns: 260px 1fr; gap: 16px; align-items: end; margin-bottom: 20px; }
            .summary-footer-left { display: flex; flex-direction: column; gap: 10px; }
            .bank-info { background-color: #f0fdf4; border: 1px dashed #a7f3d0; padding: 10px 12px; border-radius: 8px; font-size: 10.5px; color: #065f46; line-height: 1.5; box-sizing: border-box; }
            .bank-info h5 { margin: 0 0 4px 0; font-size: 11px; color: #047857; text-transform: uppercase; letter-spacing: 0.5px; }
            .bank-info .bank-row { margin-top: 3px; padding-top: 3px; border-top: 1px dashed #bbf7d0; }
            .bank-info .bank-row:first-of-type { margin-top: 4px; padding-top: 0; border-top: none; }
            .final-footer-grid { display: grid; grid-template-columns: 1fr 260px; gap: 16px; align-items: center; margin-top: 6px; border-top: 1px solid #e2e8f0; padding-top: 14px; }
            .signature-box { text-align: center; font-size: 10.5px; color: #64748b; }
            .signature-space { height: 44px; position: relative; }
            .footer-note { text-align: left; font-size: 10px; color: #94a3b8; }
            @media print { body { padding: 0; } .invoice-box { border: none; padding: 0; } }
          </style>
        </head>
        <body>
          ${bodyHtml}
        </body>
      </html>
    `;

  const buildGroupInvoiceBoxHtml = (items, allPayments) => {
    const first = items[0];
    const groupCode = first.groupBookingCode || first.bookingCode;
    // Flag DP 2/Pelunasan di invoice cuma dihitung dari peserta aktif (bukan yang batal/reschedule).
    const activeInvItems = items.filter(b => (b.status || 'active') === 'active');
    const totalAmount = items.reduce((acc, b) => acc + (Number(b.totalAmount) || 0), 0);
    const totalPaid = allPayments.length > 0
      ? allPayments.reduce((acc, p) => acc + (Number(p.amount) || 0), 0)
      : items.reduce((acc, b) => acc + (Number(b.totalPaid) || 0), 0);
    const sisaTagihan = totalAmount - totalPaid;
    const isLunas = sisaTagihan <= 0;
    // Biaya Tambahan & Potongan Harga (daftar bebas) digabung balik dari
    // porsi tiap pax (mergeExtraLists) — hasilnya daftar flat aslinya yang
    // diinput staff.
    const chargesList = mergeExtraLists(items, 'extraCharges');
    const discountsList = mergeExtraLists(items, 'extraDiscounts');
    const chargesTotal = chargesList.reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
    const discountsTotal = discountsList.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
    // PPN Besaran Tertentu Biro Perjalanan Wisata (PMK 71/2022): skema
    // EXCLUDE — DPP (harga paket seluruh peserta + biaya tambahan, SEBELUM
    // pajak) dihitung dulu, PPN 1,1% dihitung DARI DPP itu, baru
    // DITAMBAHKAN ke atasnya jadi totalAmount (= nilai akhir yang
    // ditagihkan). ppnDpp = DPP utuh, didapat balik dari totalAmount karena
    // dokumen booking cuma nyimpen nilai akhirnya.
    // 17 Des 2026: DPP & PPN diurai PER PAX pakai deriveGroupDppList (lib/ppn)
    // — kebalikan persis dari splitGroupPPN. Dulu DPP tiap pax dihitung
    // mundur sendiri-sendiri (total / 1,011) sehingga bisa meleset Rp1
    // (harga per pax tampil 23.899.999). DPP & PPN grup = jumlah per pax.
    // Umroh Reguler / Haji: booking membawa flag ppnExempt (lib/ppn)
    const invoicePpnExempt = isBookingPpnExempt(items[0], null);
    const { dppList: groupDppList, ppnList: groupPpnList } = deriveGroupDppList(
      items.map(b => Number(b.totalAmount) || 0),
      items.map(b => (b.extraCharges || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0)
        - (b.extraDiscounts || []).reduce((acc, d) => acc + (Number(d.amount) || 0), 0)),
      invoicePpnExempt
    );
    const ppnDpp = groupDppList.reduce((acc, d) => acc + d, 0);
    const ppnAmount = groupPpnList.reduce((acc, d) => acc + d, 0);
    // Harga Paket PER PAX (bukan cuma dibagi rata dari agregat) — dihitung
    // per booking individual di grup ini, biar tetap akurat kalau ada pax
    // dengan tipe kamar/harga beda dalam 1 grup yang sama. Tiap harga per
    // pax di sini tetap DPP MURNI (dihitung dari calculatePPN atas
    // totalAmount pax itu sendiri, dikurangi biaya tambahan & ditambah balik
    // potongan harga porsi dia) — bebas PPN, sesuai skema exclude, biar PPN
    // nggak keikut nempel di baris "Harga Paket" (invoice keliatan seperti
    // skema include lagi kalau nempel).
    const perPaxPriceList = items.map((b, idx) => {
      const itemCharges = (b.extraCharges || []).reduce((acc, c) => acc + (Number(c.amount) || 0), 0);
      const itemDiscounts = (b.extraDiscounts || []).reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
      const itemDpp = groupDppList[idx];
      return itemDpp - itemCharges + itemDiscounts;
    });
    // Total Harga Paket seluruh peserta = jumlah harga per-pax di atas —
    // ini yang ditampilkan sebagai "Harga Paket" di invoice, hasilnya sama
    // aja kalau semua pax harganya seragam (harga per pax x jumlah pax).
    const basePackagePrice = perPaxPriceList.reduce((acc, p) => acc + p, 0);
    // Kelompokkan pax berdasarkan harga paketnya masing-masing — biasanya
    // seragam (1 tipe kamar/harga buat 1 grup), tapi bisa beda kalau
    // grupnya campuran beberapa tipe kamar/harga sekaligus.
    const priceGroupsMap = {};
    const priceGroupOrder = [];
    perPaxPriceList.forEach(price => {
      const key = String(price);
      if (!priceGroupsMap[key]) { priceGroupsMap[key] = { price, count: 0 }; priceGroupOrder.push(key); }
      priceGroupsMap[key].count += 1;
    });
    const priceGroupList = priceGroupOrder.map(k => priceGroupsMap[k]);
    // Kalau seragam (1 harga aja buat semua pax): tampil simpel "Harga Paket
    // (per Pax)" + "Total Harga Paket (N Pax x Rp ...)". Kalau campuran
    // beberapa harga: tampil rincian per kelompok harga, baru totalnya.
    const packagePriceRowsHtml = priceGroupList.length <= 1
      ? `
          <tr class="summary-header-row">
            <td>Harga Paket (per Pax):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${(priceGroupList[0]?.price || 0).toLocaleString('id-ID')}</td>
          </tr>
          <tr>
            <td>Total Harga Paket (${items.length} Pax x Rp ${(priceGroupList[0]?.price || 0).toLocaleString('id-ID')}):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${basePackagePrice.toLocaleString('id-ID')}</td>
          </tr>`
      : `
          <tr class="summary-header-row">
            <td colspan="2" style="font-weight: bold;">Rincian Harga Paket per Pax:</td>
          </tr>
          ${priceGroupList.map(g => `
          <tr>
            <td>${g.count} Pax x Rp ${g.price.toLocaleString('id-ID')}:</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${(g.price * g.count).toLocaleString('id-ID')}</td>
          </tr>`).join('')}
          <tr>
            <td style="font-weight: bold;">Total Harga Paket (Seluruh Peserta):</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${basePackagePrice.toLocaleString('id-ID')}</td>
          </tr>`;
    const chargeRowsHtml = chargesList.map(c => `
          <tr>
            <td>${esc(c.name || 'Biaya Tambahan')}${c.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${esc(c.notes)})</span>` : ''}:</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${Number(c.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const discountRowsHtml = discountsList.map(d => `
          <tr>
            <td>${esc(d.name || 'Diskon')}${d.notes ? ` <span style="font-weight: 400; font-style: italic; color: #64748b;">(${esc(d.notes)})</span>` : ''}:</td>
            <td style="text-align: right; color: #d97706; white-space: nowrap;">- Rp ${Number(d.amount || 0).toLocaleString('id-ID')}</td>
          </tr>`).join('');
    const { compName, compAddress, compPhone, compEmail, bankAccountsHtml } = getCompanyInvoiceVars();

    const pesertaRowsHtml = items.map((b, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${esc(b.jamaahName || '-')}</td>
        <td style="text-align: right; white-space: nowrap;">Rp ${Number(b.totalAmount || 0).toLocaleString('id-ID')}</td>
      </tr>
    `).join('');

    // Gabungan semua setoran dari SELURUH pax dlm grup ini jadi baris
    // TRANSAKSI (pakai logika gabung yang sama dengan modal Riwayat
    // Pembayaran) — jadi 1x setoran DP yang otomatis kesplit ke N peserta
    // tetap muncul sebagai 1 baris nominal gabungan, bukan N baris per pax.
    const mergedTransactions = buildMergedGroupTransactions(allPayments);
    const paymentRowsHtml = mergedTransactions.length > 0
      ? mergedTransactions.map((tx, idx) => `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #475569;">
            <td style="padding: 6px 12px; border-bottom: 1px solid #f1f5f9;">
              • Setoran #${idx + 1} (${formatDateDDMMYYYY(tx.createdAt)}) - <span style="font-style: italic;">${esc(tx.paymentMethod || 'Transfer')}${tx.accountName ? ' - ' + esc(tx.accountName) : ''} (${esc(tx.notes || 'Setoran')})</span>
            </td>
            <td style="text-align: right; padding: 6px 12px; font-weight: 600; color: #059669; border-bottom: 1px solid #f1f5f9; white-space: nowrap;">
              + Rp ${Number(tx.amount || 0).toLocaleString('id-ID')}
            </td>
          </tr>
        `).join('')
      : `
          <tr style="background-color: #f8fafc; font-size: 11px; color: #94a3b8;">
            <td style="padding: 6px 12px;" colspan="2">• Belum ada catatan setoran masuk</td>
          </tr>
        `;

    return `
      <div class="invoice-box">
        <div class="kop-header">
          <div>
            <h1 class="company-logo-title">${compName}</h1>
            <p class="company-sub">Penyelenggara Perjalanan Wisata Halal</p>
            <p class="company-address">
              ${compAddress}<br>
              Telp/WA: ${compPhone} | Email: ${compEmail}
            </p>
          </div>
          <div>
            <div class="invoice-type" style="color: ${isLunas ? '#059669' : '#d97706'};">${isLunas ? 'INVOICE' : 'PROFORMA INVOICE'}</div>
            <div class="badge" style="background-color: ${isLunas ? '#d1fae5' : '#fef3c7'}; color: ${isLunas ? '#065f46' : '#92400e'};">${isLunas ? 'LUNAS / PAID' : 'BELUM LUNAS / UNPAID'}</div>
          </div>
        </div>

        <div class="meta-grid">
          <div class="meta-card">
            <h4>Ditagihkan Kepada (Pemesan):</h4>
            <p>Nama Pemesan: <strong>${esc(first.ordererName || '-')}</strong></p>
            <p>Jumlah Peserta: <strong>${items.length} Pax</strong></p>
          </div>
          <div class="meta-card">
            <h4>Rincian Pemesanan:</h4>
            <p>Kode Booking (Rombongan): <strong style="color: #059669; font-family: monospace;">${esc(groupCode)}</strong></p>
            <p>Tanggal Terbit: <strong>${TODAY}</strong></p>
            <p>Status Setoran: <strong>${isLunas ? 'Lunas' : 'DP Paid / Cicilan'}</strong></p>
            ${buildDueDatesHtml({
              departureDate: first.departureDate,
              createdAt: items.reduce((earliest, b) => (!earliest || new Date(b.createdAt) < new Date(earliest)) ? b.createdAt : earliest, null),
              paymentStatus: isLunas ? 'Full Payment' : 'DP Paid',
              dp2Paid: (activeInvItems.length ? activeInvItems : items).some(b => b.dp2Paid),
              pelunasanPaid: (activeInvItems.length ? activeInvItems : items).every(b => b.pelunasanPaid)
            })}
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Program Paket Travel</th>
              <th>Tgl Keberangkatan</th>
              <th>Jumlah Pax</th>
              <th style="text-align: right;">Total Harga Pemesanan</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>${esc(first.packageName || '-')}</strong></td>
              <td>${formatDateDDMMYYYY(first.departureDate)}</td>
              <td>${items.length} Pax</td>
              <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
            </tr>
          </tbody>
        </table>

        <table>
          <thead>
            <tr>
              <th>No</th>
              <th>Nama Peserta</th>
              <th style="text-align: right;">Tagihan Peserta</th>
            </tr>
          </thead>
          <tbody>
            ${pesertaRowsHtml}
          </tbody>
        </table>

        <div class="summary-footer-grid">
          <div class="summary-footer-left">
            <div class="bank-info">
              <h5>Informasi Pembayaran / Transfer:</h5>
              <div class="bank-details">
                ${bankAccountsHtml}
              </div>
            </div>
          </div>

          <table class="summary-table">
          ${packagePriceRowsHtml}
          ${chargeRowsHtml}
          ${discountRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1; font-size: 10px; color: #94a3b8;">
            <td>Subtotal (DPP):</td>
            <td style="text-align: right; white-space: nowrap;">Rp ${ppnDpp.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="font-size: 10px; color: #94a3b8;">
            <td>${invoicePpnExempt ? 'PPN:' : 'PPN (1,1%):'}</td>
            <td style="text-align: right; white-space: nowrap;">${invoicePpnExempt ? 'Tidak dikenakan PPN' : `+ Rp ${ppnAmount.toLocaleString('id-ID')}`}</td>
          </tr>
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">${invoicePpnExempt ? 'Total Tagihan:' : 'Total Tagihan (sudah + PPN):'}</td>
            <td style="text-align: right; font-weight: bold; white-space: nowrap;">Rp ${totalAmount.toLocaleString('id-ID')}</td>
          </tr>
          <tr style="background-color: #f1f5f9; border-top: 1px solid #e2e8f0;">
            <td colspan="2" style="font-weight: bold; font-size: 11px; color: #047857; text-transform: uppercase;">
              Rincian Setoran Pembayaran Diterima (Seluruh Peserta):
            </td>
          </tr>
          ${paymentRowsHtml}
          <tr style="border-top: 1px dashed #cbd5e1;">
            <td style="font-weight: bold;">Total Terbayar:</td>
            <td style="text-align: right; font-weight: bold; color: #059669; white-space: nowrap;">
              Rp ${totalPaid.toLocaleString('id-ID')}
            </td>
          </tr>
          <tr class="total-row">
            <td>Sisa Tagihan / Saldo:</td>
            <td style="text-align: right; color: ${sisaTagihan > 0 ? '#d97706' : '#059669'}; white-space: nowrap;">
              Rp ${sisaTagihan.toLocaleString('id-ID')}
            </td>
          </tr>
          </table>
        </div>

        <div class="final-footer-grid">
          <div class="footer-note">
            <p>Terima kasih atas kepercayaan Anda. Dokumen ini sah dan diterbitkan secara otomatis oleh sistem ERP WHISys — tanpa memerlukan tanda tangan basah maupun stempel perusahaan.</p>
          </div>

          <div class="signature-box">
            <p>Jakarta, ${TODAY}<br>Finance & Billing Dept.</p>
            <div class="signature-space">
              ${isLunas ? `
              <div class="paid-stamp">
                <div class="stamp-title">LUNAS</div>
                <div class="stamp-sub">PAID IN FULL</div>
              </div>` : ''}
            </div>
            <p><strong>( ${compName} )</strong></p>
            <p class="validity-note">Sah tanpa tanda tangan &amp; stempel basah</p>
          </div>
        </div>
      </div>
    `;
  };


  return { buildGroupInvoiceBoxHtml, wrapInvoiceDocument };
};

const isActive = (b) => (b.status || 'active') === 'active';

// Sama dengan handlePrintGroupInvoices: hanya peserta AKTIF (kalau semua batal, pakai semuanya).
export const buildCrmInvoice = ({ items, payments, companyInfo, now }) => {
  const activeOnly = items.filter(isActive);
  const used = activeOnly.length > 0 ? activeOnly : items;
  const { buildGroupInvoiceBoxHtml, wrapInvoiceDocument } = createInvoiceBuilder({ companyInfo, now });
  const first = used[0];
  const title = `Invoice - ${first.groupBookingCode || first.bookingCode}`;
  const html = wrapInvoiceDocument(title, buildGroupInvoiceBoxHtml(used, payments));
  const totalAmount = used.reduce((a, b) => a + (Number(b.totalAmount) || 0), 0);
  const totalPaid = payments.length > 0 ? payments.reduce((a, p) => a + (Number(p.amount) || 0), 0) : used.reduce((a, b) => a + (Number(b.totalPaid) || 0), 0);
  return { title, html, groupCode: first.groupBookingCode || first.bookingCode, pax: used.length, totalAmount, totalPaid, outstanding: totalAmount - totalPaid, isLunas: totalAmount - totalPaid <= 0 };
};

// Muat data dari Firestore lalu bangun invoice. Booking HARUS milik nomor ini (peserta atau pemesan).
export const loadCrmInvoice = async (db, { bookingId, phone, now = new Date() }) => {
  const norm = normalizePhone(phone);
  if (!norm) throw new CrmError('INVALID_PHONE', 'Nomor pelanggan tidak valid.', 400);
  const id = String(bookingId || '').trim();
  if (!id || id.length > 80 || id.includes('/')) throw new CrmError('INVALID_BOOKING', 'Pilih booking yang invoicenya mau dilihat.', 400);
  const bs = await db.collection('bookings').doc(id).get();
  if (!bs.exists) throw new CrmError('NOT_FOUND', 'Booking tidak ditemukan.', 404);
  const b0 = bs.data();
  const ids = await findJamaahIdsByPhone(db, norm);
  if (!ids.length || !(ids.includes(b0.jamaahId) || ids.includes(b0.ordererId))) throw new CrmError('FORBIDDEN', 'Booking ini tidak terkait dengan nomor pelanggan tersebut.', 403);

  let items = [{ id: bs.id, ...b0 }];
  if (b0.groupBookingCode) {
    const gs = await db.collection('bookings').where('groupBookingCode', '==', b0.groupBookingCode).get();
    items = gs.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)); // urutan sama dengan daftar booking di dashboard (id dokumen)
  const used = items.filter(isActive).length ? items.filter(isActive) : items;
  const perBooking = await Promise.all(used.map(async (b) => {
    const s = await db.collection('payments_income').where('bookingId', '==', b.id).get();
    return s.docs.map(d => d.data());
  }));
  let companyInfo = null;
  try { const cs = await db.collection('settings').doc('company_profile').get(); if (cs.exists) companyInfo = cs.data().company || null; } catch { /* pakai bawaan seperti dashboard */ }
  return buildCrmInvoice({ items, payments: perBooking.flat(), companyInfo, now });
};
