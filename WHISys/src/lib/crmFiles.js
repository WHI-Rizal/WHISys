// Berkas dari CRM: (1) BUKTI SETORAN -> disimpan kecil di Firestore (koleksi crm_files), dibuka staf lewat
// /api/staff/crm-files/<id>; (2) DOKUMEN JAMAAH (paspor/KTP/dst) -> dikirim ke Google Drive lewat Apps Script
// yang SAMA dengan Portal & dashboard staf, lalu dicatat di booking persis seperti upload dari Portal.
// Server saja (Admin SDK). CRM tidak pernah memegang kunci Firebase/Drive.
import crypto from 'crypto';
import { APPS_SCRIPT_URL, DOC_KEYS, DOC_LABELS, ALLOWED_UPLOAD_TYPES, formatFolderDate } from './documentUpload';
import { CrmError } from './crmConst';
import { isActiveBooking, dateOnly } from './jarvisData';

export const FILE_COLLECTION = 'crm_files';
export const PROOF_MAX_BYTES = 700 * 1024;   // bukti setoran (dikecilkan CRM dulu); muat di dokumen Firestore (<1 MB)
export const DOC_MAX_BYTES = 3 * 1024 * 1024; // dokumen jamaah (CRM mengecilkan foto; PDF apa adanya)
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// Cek isi berkas benar-benar sesuai jenis yang diklaim (bukan sekadar nama/mime dari pengirim).
export const sniffMime = (buf) => {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)/.test(buf.slice(8, 12).toString('latin1'))) return 'image/heic';
  return '';
};

const decodeFile = (input, maxBytes) => {
  const b64 = String(input?.base64Data || '');
  if (!b64) throw new CrmError('INVALID_FILE', 'Berkas kosong.');
  if (b64.length > Math.ceil(maxBytes * 1.4) + 16) throw new CrmError('FILE_TOO_BIG', `Berkas terlalu besar (maksimal ${Math.round(maxBytes / 1024)} KB).`, 413);
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > maxBytes) throw new CrmError('FILE_TOO_BIG', `Berkas terlalu besar (maksimal ${Math.round(maxBytes / 1024)} KB).`, 413);
  const real = sniffMime(buf);
  if (!real || !ALLOWED_UPLOAD_TYPES.includes(real)) throw new CrmError('INVALID_FILE_TYPE', 'Berkas harus foto (JPG/PNG/WEBP/HEIC) atau PDF.', 415);
  return { buf, mime: real };
};

// ---- bukti setoran ----
export const saveProof = async (db, input, { userName }) => {
  const { buf, mime } = decodeFile(input, PROOF_MAX_BYTES);
  const id = `pf_${crypto.randomBytes(12).toString('hex')}`;
  const fileName = clean(input?.fileName, 100) || `bukti.${mime === 'application/pdf' ? 'pdf' : 'jpg'}`;
  await db.collection(FILE_COLLECTION).doc(id).set({
    purpose: 'payment_proof', fileName, mimeType: mime, size: buf.length, dataB64: buf.toString('base64'),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'), uploadedByName: clean(userName, 80), createdAt: new Date().toISOString(),
  });
  return { fileId: id, fileName, mimeType: mime, size: buf.length };
};
export const readProof = async (db, id) => {
  const snap = await db.collection(FILE_COLLECTION).doc(String(id || '').slice(0, 80)).get();
  if (!snap.exists || snap.data()?.purpose !== 'payment_proof') throw new CrmError('NOT_FOUND', 'Berkas tidak ditemukan.', 404);
  const d = snap.data();
  return { buf: Buffer.from(d.dataB64, 'base64'), mimeType: d.mimeType, fileName: d.fileName };
};

// ---- dokumen jamaah ke Drive ----
// URL Apps Script boleh dialihkan HANYA di lingkungan uji (bukan production) supaya uji tidak mengirim ke Drive asli.
// Di luar production, Drive ASLI diblokir kecuali CRM_ALLOW_REAL_UPLOAD=1 (supaya uji tidak mengotori Drive perusahaan).
const scriptUrl = () => {
  if (process.env.NODE_ENV === 'production') return APPS_SCRIPT_URL;
  if (process.env.CRM_UPLOAD_URL_TEST) return process.env.CRM_UPLOAD_URL_TEST;
  if (process.env.CRM_ALLOW_REAL_UPLOAD === '1') return APPS_SCRIPT_URL;
  throw new CrmError('UPLOAD_BLOCKED', 'Upload ke Drive asli diblokir di lingkungan non-production (set CRM_UPLOAD_URL_TEST untuk uji).', 503);
};

export const uploadBookingDocument = async (db, input, { userName }) => {
  const bookingId = clean(input?.bookingId, 80);
  const docKey = String(input?.docKey || '');
  if (!bookingId) throw new CrmError('INVALID_BOOKING', 'bookingId wajib diisi.');
  if (!DOC_KEYS.includes(docKey)) throw new CrmError('INVALID_DOC', `Jenis dokumen tidak dikenal. Pilihan: ${DOC_KEYS.join(', ')}.`);
  const ref = db.collection('bookings').doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) throw new CrmError('NOT_FOUND', 'Booking tidak ditemukan.', 404);
  const b = snap.data();
  if (!isActiveBooking(b)) throw new CrmError('BOOKING_CLOSED', 'Booking ini sudah dibatalkan/dipindah, dokumen tidak bisa ditambahkan.', 409);
  if (b.documents?.[docKey] && !input?.replace) throw new CrmError('ALREADY_HAS_DOC', `${DOC_LABELS[docKey]} sudah ada di booking ini.`, 409, { docKey });
  const { buf, mime } = decodeFile(input, DOC_MAX_BYTES);
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' }[mime];
  const base = clean(input?.fileName, 80).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\w.\- ]+/g, '_') || docKey;
  const fileName = `${base}.${ext}`;

  const target = scriptUrl();
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
  let result;
  try {
    const res = await fetch(target, {
      method: 'POST', signal: ctl.signal,
      body: JSON.stringify({
        bookingId, bookingCode: b.bookingCode || '', packageName: b.packageName || '', departureDateLabel: formatFolderDate(dateOnly(b.departureDate)),
        docKey, fileName, mimeType: mime, base64Data: buf.toString('base64'),
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    result = await res.json();
  } catch (e) {
    throw new CrmError('UPLOAD_FAILED', e?.name === 'AbortError' ? 'Penyimpanan dokumen terlalu lama merespons. Coba lagi.' : 'Dokumen gagal disimpan ke penyimpanan WHISys. Coba lagi sebentar lagi.', 502);
  } finally { clearTimeout(timer); }
  if (!result?.success || !result?.url || !/^https:\/\//.test(String(result.url))) {
    throw new CrmError('UPLOAD_FAILED', 'Penyimpanan dokumen menolak berkas. Coba lagi atau unggah lewat WHISys.', 502);
  }
  const uploadedAt = new Date().toISOString();
  await ref.update({
    [`documents.${docKey}`]: true,
    [`documentFiles.${docKey}`]: { url: String(result.url), fileName, uploadedAt, uploadedBy: `crm:${clean(userName, 60)}` },
    updatedAt: uploadedAt,
  });
  const after = { ...b.documents, [docKey]: true };
  return { ok: true, docKey, label: DOC_LABELS[docKey], docStatus: Object.fromEntries(DOC_KEYS.map(k => [k, !!after[k]])) };
};
