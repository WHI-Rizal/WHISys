'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

// Panel geser dari kanan (drawer) yang bisa dipakai ulang di modul manapun.
//  - onClose dipanggil saat ESC / klik latar / tombol X. Induk yang memutuskan boleh tutup atau tidak
//    (mis. menanyakan "buang perubahan?"), jadi komponen ini tidak menutup dirinya sendiri.
//  - Tetap ter-mount selama animasi keluar; scroll halaman dikunci; fokus dijebak di dalam panel dan
//    dikembalikan ke tombol pemicu saat ditutup; animasi dimatikan bila pengguna memilih "kurangi gerakan".
const WIDTHS = { md: 'sm:max-w-[30rem]', lg: 'sm:max-w-[36rem]', xl: 'sm:max-w-[44rem]', full: 'sm:max-w-[min(90rem,94vw)]' };
// Tumpukan drawer yang sedang terbuka: bila ada drawer di atas drawer (mis. Riwayat Pembayaran dibuka dari Aksi Booking),
// hanya yang paling atas yang menjawab ESC dan Tab. Tanpa ini ESC menutup semuanya sekaligus.
const openStack = [];
const FOCUSABLE = 'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

export default function Drawer({ open, onClose, title, subtitle, icon = null, children, footer = null, isDark = true, width = 'lg', closeLabel = 'Tutup panel' }) {
  const [mounted, setMounted] = useState(false);
  const [shown, setShown] = useState(false);
  const panelRef = useRef(null);
  const lastFocus = useRef(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();
  onCloseRef.current = onClose;

  // Mount -> frame berikutnya baru "shown" supaya transisi masuk berjalan; sebaliknya saat ditutup.
  useEffect(() => {
    if (open) {
      lastFocus.current = typeof document !== 'undefined' ? document.activeElement : null;
      setMounted(true);
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    const t = setTimeout(() => {
      setMounted(false);
      const el = lastFocus.current;
      if (el && typeof el.focus === 'function' && document.contains(el)) el.focus();
    }, 220);
    return () => clearTimeout(t);
  }, [open]);

  // Kunci scroll halaman (dengan kompensasi lebar scrollbar agar layout tidak melompat).
  useEffect(() => {
    if (!mounted) return undefined;
    const body = document.body;
    const prevOverflow = body.style.overflow;
    const prevPad = body.style.paddingRight;
    const gap = window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = 'hidden';
    if (gap > 0) body.style.paddingRight = `${gap}px`;
    return () => { body.style.overflow = prevOverflow; body.style.paddingRight = prevPad; };
  }, [mounted]);

  // ESC menutup + Tab dijebak di dalam panel.
  useEffect(() => {
    if (!open) return undefined;
    const token = {};
    openStack.push(token);
    const onKey = (e) => {
      if (openStack[openStack.length - 1] !== token) return;
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current?.(); return; }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const items = [...panelRef.current.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const i = openStack.indexOf(token);
      if (i >= 0) openStack.splice(i, 1);
    };
  }, [open]);

  // Fokus ke isian pertama begitu panel tampil.
  useEffect(() => {
    if (!shown || !panelRef.current) return;
    // Fokus ke elemen bertanda data-autofocus; kalau tidak ada (mis. mode edit di HP, supaya keyboard tidak
    // langsung menutupi form), fokus ke panel itu sendiri agar Tab/ESC tetap bekerja di dalam dialog.
    const target = panelRef.current.querySelector('[data-autofocus]') || panelRef.current;
    const t = setTimeout(() => target?.focus({ preventScroll: true }), 60);
    return () => clearTimeout(t);
  }, [shown]);

  if (!mounted || typeof document === 'undefined') return null;

  const panelBg = isDark ? 'bg-slate-900 text-slate-200 border-slate-800' : 'bg-white text-slate-800 border-slate-200';
  const line = isDark ? 'border-slate-800' : 'border-slate-200';

  return createPortal(
    <div className="fixed inset-0 z-[60]" role="presentation">
      <div
        className={`absolute inset-0 bg-slate-950/60 backdrop-blur-[2px] transition-opacity duration-200 motion-reduce:transition-none ${shown ? 'opacity-100' : 'opacity-0'}`}
        onMouseDown={(e) => { if (e.target === e.currentTarget) onCloseRef.current?.(); }}
        aria-hidden="true"
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`absolute right-0 outline-none top-0 h-[100dvh] w-full ${WIDTHS[width] || WIDTHS.lg} flex flex-col border-l shadow-2xl shadow-black/40 transition-transform duration-200 ease-out motion-reduce:transition-none ${panelBg} ${shown ? 'translate-x-0' : 'translate-x-full'}`}
      >
        <header className={`flex items-start gap-3 px-5 py-4 border-b ${line}`}>
          {icon && <div className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${isDark ? 'bg-brand-500/15 text-brand-300' : 'bg-brand-50 text-brand-600'}`}>{icon}</div>}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className={`truncate text-base font-semibold leading-6 ${isDark ? 'text-white' : 'text-slate-900'}`}>{title}</h2>
            {subtitle && <p className={`mt-0.5 text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={() => onCloseRef.current?.()}
            aria-label={closeLabel}
            className={`-mr-1 rounded-lg p-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${isDark ? 'text-slate-400 hover:bg-slate-800 hover:text-white' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'}`}
          >
            <X className="h-5 w-5" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
        {footer && <footer className={`border-t px-5 py-3 ${line} ${isDark ? 'bg-slate-900' : 'bg-white'}`}>{footer}</footer>}
      </aside>
    </div>,
    document.body
  );
}
