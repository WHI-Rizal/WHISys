// Konstanta bersama untuk integrasi CRM WHI <-> WHISys (server). Daftar ini HARUS sama dengan form
// Registrasi Booking di dashboard (BookingsModule.jsx); tests-crm/t_core.mjs memeriksa kesamaannya.
export const LEAD_SOURCES = ['Ads', 'Alumni', 'Pameran', 'War Group WA', 'Konsorsium', 'Reseller/Mitra', 'Referral / Rekomendasi', 'Website', 'Lead Lama', 'Lainnya'];
export const PAYMENT_STAGES = ['DP Awal', 'DP 2', 'Pelunasan'];
// Metode yang boleh diajukan dari CRM. EDC & Saldo Deposit sengaja tidak ada (hanya Finance yang memilihnya).
export const CRM_PAYMENT_METHODS = ['Transfer Bank', 'Cash / Tunai'];
export const MAX_MONEY = 5_000_000_000; // batas wajar satu nominal (Rp 5 miliar)
export const MAX_EXTRA_ROWS = 10;

export class CrmError extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); this.code = code; this.status = status; this.extra = extra; }
}
