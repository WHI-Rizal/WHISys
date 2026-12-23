'use client';
// =====================================================================
// RUANG OBROLAN WHISys — panel melayang di pojok kanan bawah (23 Des 2026)
// - Chat semua staf + emoji + reaksi cepat
// - Kabar otomatis dari sistem (closing baru, pelunasan) — lihat lib/chat.js
// - Penanda siapa yang sedang online
// - Lencana jumlah pesan belum dibaca (juga di judul tab browser)
// =====================================================================
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  collection, query, orderBy, limit, onSnapshot, addDoc, updateDoc, doc, setDoc, getDocs,
  serverTimestamp, arrayUnion, arrayRemove, FieldPath, startAfter, where, Timestamp,
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { MessageCircle, X, Send, Smile, Trash2, Loader2 } from 'lucide-react';
import { CHAT_PAGE, CHAT_MAX_LEN, PRESENCE_EVERY_MS, ONLINE_WITHIN_MS, QUICK_REACTIONS } from '../lib/chat';

const EMOJIS = [
  '😀', '😁', '😂', '🤣', '😊', '😍', '🥰', '😎', '🤩', '😇', '🙂', '😉', '😅', '😆', '🤗', '🤔',
  '😴', '😢', '😭', '😤', '😡', '😱', '🥳', '🤲', '🙏', '👍', '👎', '👏', '🙌', '💪', '🤝', '👌',
  '✌️', '👋', '❤️', '💚', '💙', '💛', '🔥', '✨', '⭐', '🎉', '🎊', '🏆', '💯', '✅', '❌', '⚠️',
  '✈️', '🕋', '🕌', '🧳', '🗺️', '🏨', '🍜', '☕', '💰', '📋', '📌', '📞', '⏰', '📅', '🚀', '🌙',
];

const SUPER = ['admin', 'super admin', 'superadmin', 'super_admin'];
const toMillis = (m) => (m?.createdAt?.toMillis ? m.createdAt.toMillis() : (m?.clientAt ? Date.parse(m.clientAt) : Date.now()));
const initials = (n) => String(n || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const hue = (s) => { let h = 0; for (const c of String(s || '')) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const timeStr = (ms) => new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
const dayStr = (ms) => {
  const d = new Date(ms); const fmt = (x) => x.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' });
  const today = new Date(); const yest = new Date(Date.now() - 86400000);
  if (fmt(d) === fmt(today)) return 'Hari ini';
  if (fmt(d) === fmt(yest)) return 'Kemarin';
  return d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Jakarta' });
};
const LAST_READ_KEY = (uid) => `whisys_chat_lastread_${uid}`;

export default function ChatPanel({ profile, theme = 'dark' }) {
  const isDark = theme !== 'light' && theme !== 'terang';
  const uid = auth.currentUser?.uid || '';
  const myName = profile?.fullName || auth.currentUser?.email || 'Staf WHI';
  const myRole = profile?.role || '';
  const isSuper = SUPER.includes(String(myRole).toLowerCase());

  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);   // terbaru di akhir
  const [older, setOlder] = useState([]);         // hasil "muat pesan lebih lama"
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const [reactFor, setReactFor] = useState(null);
  const [presence, setPresence] = useState([]);
  const [lastRead, setLastRead] = useState(0);
  const [error, setError] = useState('');
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const atBottomRef = useRef(true);

  // --- baca penanda "terakhir dibaca" ---
  useEffect(() => {
    if (!uid) return;
    try { setLastRead(Number(localStorage.getItem(LAST_READ_KEY(uid))) || 0); } catch { /* abaikan */ }
  }, [uid]);

  // --- listener pesan terbaru (dipakai juga buat lencana belum dibaca) ---
  useEffect(() => {
    if (!uid) return undefined;
    const q = query(collection(db, 'chat_messages'), orderBy('createdAt', 'desc'), limit(CHAT_PAGE));
    const unsub = onSnapshot(q, (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      rows.reverse();
      setMessages(rows);
      setHasMore(snap.size >= CHAT_PAGE);
      setError('');
    }, (err) => {
      console.error('Ruang obrolan gagal dimuat:', err);
      setError(err?.code === 'permission-denied'
        ? 'Ruang obrolan belum aktif (aturan keamanan Firestore belum di-publish).'
        : 'Ruang obrolan gagal dimuat. Coba muat ulang halaman.');
    });
    return () => unsub();
  }, [uid]);

  // --- penanda online: tulis tiap 5 menit selama tab terlihat ---
  useEffect(() => {
    if (!uid) return undefined;
    const beat = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      setDoc(doc(db, 'chat_presence', uid), { name: myName, role: myRole, lastSeen: serverTimestamp() }).catch(() => {});
    };
    beat();
    const t = setInterval(beat, PRESENCE_EVERY_MS);
    const onVis = () => { if (document.visibilityState === 'visible') beat(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [uid, myName, myRole]);

  // --- daftar online: listener LANGSUNG (bukan getDocs) selama panel terbuka ---
  // Dulu pakai getDocs, padahal getDocs koleksi utuh ikut di-cache per tab oleh
  // fsShim (90 dtk × mode hemat/ketat sampai 15 menit) — akibatnya staf yang
  // baru online nggak kelihatan. onSnapshot tidak di-cache. Filter lastSeen
  // supaya yang dibaca cuma staf yang aktif ~11 menit terakhir; listener
  // dipasang ulang tiap 5 menit biar batas waktunya ikut maju.
  const [presenceTick, setPresenceTick] = useState(0);
  useEffect(() => {
    if (!open || !uid) return undefined;
    const t = setInterval(() => setPresenceTick((x) => x + 1), PRESENCE_EVERY_MS);
    return () => clearInterval(t);
  }, [open, uid]);
  useEffect(() => {
    if (!open || !uid) return undefined;
    const since = Timestamp.fromMillis(Date.now() - ONLINE_WITHIN_MS);
    const unsub = onSnapshot(query(collection(db, 'chat_presence'), where('lastSeen', '>=', since)),
      (s) => setPresence(s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))),
      () => {});
    return () => unsub();
  }, [open, uid, presenceTick]);

  // jam lokal untuk menghitung ulang "online" walau tidak ada data baru
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => { if (!open) return undefined; const t = setInterval(() => setNowTick(Date.now()), 60000); return () => clearInterval(t); }, [open]);

  const all = useMemo(() => {
    const seen = new Set(); const out = [];
    for (const m of [...older, ...messages]) { if (!seen.has(m.id)) { seen.add(m.id); out.push(m); } }
    return out.sort((a, b) => toMillis(a) - toMillis(b));
  }, [older, messages]);

  const unread = useMemo(() => messages.filter((m) => m.uid !== uid && !m.deleted && toMillis(m) > lastRead).length, [messages, uid, lastRead]);
  const online = useMemo(() => {
    const now = nowTick;
    return presence.filter((p) => p.lastSeen?.toMillis && now - p.lastSeen.toMillis() < ONLINE_WITHIN_MS)
      .sort((a, b) => (a.id === uid ? -1 : b.id === uid ? 1 : String(a.name).localeCompare(String(b.name))));
  }, [presence, uid, nowTick]);
  const nameOf = (id) => (id === uid ? 'Anda' : presence.find((p) => p.id === id)?.name || 'Staf');

  // --- tandai sudah dibaca saat panel terbuka ---
  useEffect(() => {
    if (!open || !uid || !messages.length) return;
    const latest = Math.max(...messages.map(toMillis));
    if (latest > lastRead) {
      setLastRead(latest);
      try { localStorage.setItem(LAST_READ_KEY(uid), String(latest)); } catch { /* abaikan */ }
    }
  }, [open, messages, uid, lastRead]);

  // --- jumlah belum dibaca di judul tab browser ---
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const base = document.title.replace(/^\(\d+\)\s*/, '');
    document.title = unread > 0 ? `(${unread}) ${base}` : base;
  }, [unread]);

  // --- auto-scroll ke bawah kalau memang sedang di bawah ---
  useEffect(() => {
    const el = listRef.current;
    if (el && open && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, open]);
  useEffect(() => { if (open) setTimeout(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; inputRef.current?.focus(); }, 30); }, [open]);

  const onScroll = () => {
    const el = listRef.current; if (!el) return;
    atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  const loadOlder = async () => {
    const oldest = all[0]; if (!oldest?.createdAt || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const s = await getDocs(query(collection(db, 'chat_messages'), orderBy('createdAt', 'desc'), startAfter(oldest.createdAt), limit(CHAT_PAGE)));
      const rows = s.docs.map((d) => ({ id: d.id, ...d.data() }));
      setOlder((prev) => [...rows, ...prev]);
      setHasMore(s.size >= CHAT_PAGE);
    } catch (err) {
      console.error(err);
    } finally {
      setLoadingOlder(false);
    }
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending || !uid) return;
    if (t.length > CHAT_MAX_LEN) { setError(`Pesan maksimal ${CHAT_MAX_LEN} karakter.`); return; }
    setSending(true);
    try {
      await addDoc(collection(db, 'chat_messages'), {
        type: 'user', text: t, uid, name: myName, role: myRole,
        createdAt: serverTimestamp(), clientAt: new Date().toISOString(), reactions: {}, deleted: false,
      });
      setText(''); setShowEmoji(false); atBottomRef.current = true;
    } catch (err) {
      setError(err?.code === 'permission-denied' ? 'Pesan ditolak — aturan keamanan Firestore belum di-publish.' : 'Gagal mengirim: ' + err.message);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const toggleReaction = async (m, emoji) => {
    setReactFor(null);
    const mine = (m.reactions?.[emoji] || []).includes(uid);
    try {
      await updateDoc(doc(db, 'chat_messages', m.id), new FieldPath('reactions', emoji), mine ? arrayRemove(uid) : arrayUnion(uid));
    } catch (err) {
      setError('Gagal memberi reaksi: ' + err.message);
    }
  };

  const removeMessage = async (m) => {
    if (!confirm('Hapus pesan ini?')) return;
    try {
      await updateDoc(doc(db, 'chat_messages', m.id), { deleted: true, text: '', deletedBy: uid });
    } catch (err) {
      setError('Gagal menghapus: ' + err.message);
    }
  };

  const insertEmoji = (e) => {
    const el = inputRef.current;
    if (el && typeof el.selectionStart === 'number') {
      const s = el.selectionStart; const en = el.selectionEnd;
      const next = text.slice(0, s) + e + text.slice(en);
      setText(next);
      setTimeout(() => { el.focus(); el.selectionStart = el.selectionEnd = s + e.length; }, 0);
    } else setText(text + e);
  };

  if (!uid) return null;

  const C = isDark
    ? { panel: 'bg-slate-900 border-slate-700 text-slate-100', head: 'bg-slate-800/80 border-slate-700', sub: 'text-slate-400', bubble: 'bg-slate-800 text-slate-100', mine: 'bg-brand-600 text-white', sys: 'bg-amber-500/10 border-amber-500/30 text-amber-200', input: 'bg-slate-800 border-slate-700 text-slate-100', chip: 'bg-slate-800 border-slate-700', pop: 'bg-slate-800 border-slate-700' }
    : { panel: 'bg-white border-slate-200 text-slate-800', head: 'bg-slate-50 border-slate-200', sub: 'text-slate-500', bubble: 'bg-slate-100 text-slate-800', mine: 'bg-brand-600 text-white', sys: 'bg-amber-50 border-amber-200 text-amber-900', input: 'bg-slate-50 border-slate-200 text-slate-800', chip: 'bg-white border-slate-200', pop: 'bg-white border-slate-200' };

  let lastDay = '';
  return (
    <>
      {!open && (
        <button
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-40 w-14 h-14 rounded-full bg-brand-600 hover:bg-brand-500 text-white shadow-xl flex items-center justify-center transition-transform hover:scale-105"
          title="Ruang Obrolan WHISys"
          aria-label="Buka Ruang Obrolan"
        >
          <MessageCircle className="w-6 h-6" />
          {unread > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[22px] h-[22px] px-1 rounded-full bg-rose-500 text-white text-[11px] font-bold flex items-center justify-center border-2 border-white">
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </button>
      )}

      {open && (
        <div className={`fixed z-40 inset-0 sm:inset-auto sm:bottom-5 sm:right-5 sm:w-[380px] sm:h-[560px] sm:max-h-[calc(100vh-40px)] sm:rounded-2xl border shadow-2xl flex flex-col overflow-hidden ${C.panel}`}>
          {/* Header */}
          <div className={`px-4 py-3 border-b ${C.head}`}>
            <div className="flex items-center justify-between">
              <div>
                <p className="font-bold text-sm flex items-center gap-2"><MessageCircle className="w-4 h-4 text-brand-500" /> Ruang Obrolan WHISys</p>
                <p className={`text-[11px] ${C.sub}`}>{online.length > 0 ? `${online.length} orang online` : 'Ngobrol bareng semua tim WHI'}</p>
              </div>
              <button onClick={() => { setOpen(false); setShowEmoji(false); setReactFor(null); }} className={`p-1.5 rounded-lg hover:bg-black/10 ${C.sub}`} aria-label="Tutup"><X className="w-5 h-5" /></button>
            </div>
            {online.length > 0 && (
              <div className="flex gap-1.5 mt-2 overflow-x-auto pb-0.5">
                {online.map((p) => (
                  <span key={p.id} title={p.id === uid ? `${p.name} (Anda)` : p.name} className={`shrink-0 inline-flex items-center gap-1 pl-0.5 pr-2 py-0.5 rounded-full border text-[11px] ${C.chip}`}>
                    <span className="relative w-5 h-5 rounded-full text-[9px] font-bold text-white flex items-center justify-center" style={{ background: `hsl(${hue(p.id)} 55% 45%)` }}>
                      {initials(p.name)}
                      <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-emerald-400 border border-white" />
                    </span>
                    {String(p.name || '').split(' ')[0]}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Pesan */}
          <div ref={listRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-3 py-3 space-y-1.5" onClick={() => setReactFor(null)}>
            {hasMore && (
              <div className="text-center mb-2">
                <button onClick={(e) => { e.stopPropagation(); loadOlder(); }} disabled={loadingOlder} className={`text-[11px] px-3 py-1 rounded-full border ${C.chip} ${C.sub}`}>
                  {loadingOlder ? 'Memuat...' : 'Muat pesan lebih lama'}
                </button>
              </div>
            )}
            {all.length === 0 && !error && (
              <div className={`text-center text-xs mt-16 ${C.sub}`}>
                <p className="text-3xl mb-2">👋</p>
                Belum ada obrolan. Sapa tim WHI duluan!
              </div>
            )}
            {all.map((m, i) => {
              const ms = toMillis(m); const day = dayStr(ms);
              const showDay = day !== lastDay; lastDay = day;
              const mine = m.uid === uid && m.type !== 'system';
              const prev = all[i - 1];
              const grouped = prev && prev.uid === m.uid && prev.type === m.type && m.type !== 'system' && ms - toMillis(prev) < 5 * 60000 && !showDay;
              const reactions = Object.entries(m.reactions || {}).filter(([, ids]) => Array.isArray(ids) && ids.length);
              return (
                <React.Fragment key={m.id}>
                  {showDay && <div className={`text-center text-[10px] font-semibold my-2 ${C.sub}`}>{day}</div>}
                  {m.type === 'system' ? (
                    <div className="flex flex-col items-center my-1.5 group">
                      <div className={`relative max-w-[92%] text-center text-xs px-3 py-2 rounded-xl border ${C.sys}`} onClick={(e) => { e.stopPropagation(); setReactFor(reactFor === m.id ? null : m.id); }}>
                        {m.text}
                        <span className={`block text-[10px] mt-0.5 opacity-70`}>{timeStr(ms)}</span>
                        {reactFor === m.id && <ReactionPicker C={C} onPick={(e) => toggleReaction(m, e)} />}
                      </div>
                      <Reactions list={reactions} uid={uid} nameOf={nameOf} C={C} onToggle={(e) => toggleReaction(m, e)} center />
                    </div>
                  ) : (
                    <div className={`flex ${mine ? 'justify-end' : 'justify-start'} gap-2 ${grouped ? '' : 'mt-2'}`}>
                      {!mine && (
                        <div className="w-7 shrink-0">
                          {!grouped && (
                            <span className="w-7 h-7 rounded-full text-[10px] font-bold text-white flex items-center justify-center" style={{ background: `hsl(${hue(m.uid)} 55% 45%)` }}>{initials(m.name)}</span>
                          )}
                        </div>
                      )}
                      <div className={`max-w-[78%] flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                        {!mine && !grouped && <span className={`text-[10px] font-semibold mb-0.5 ml-1 ${C.sub}`}>{m.name}{m.role ? ` · ${m.role}` : ''}</span>}
                        <div className="relative group">
                          <div
                            className={`px-3 py-1.5 rounded-2xl text-sm whitespace-pre-wrap break-words cursor-pointer ${m.deleted ? `italic opacity-60 ${C.bubble}` : (mine ? C.mine : C.bubble)} ${mine ? 'rounded-br-md' : 'rounded-bl-md'}`}
                            onClick={(e) => { e.stopPropagation(); if (!m.deleted) setReactFor(reactFor === m.id ? null : m.id); }}
                            title={timeStr(ms)}
                          >
                            {m.deleted ? 'Pesan ini sudah dihapus' : m.text}
                            <span className={`block text-[9px] mt-0.5 text-right ${mine ? 'text-white/70' : C.sub}`}>{timeStr(ms)}</span>
                          </div>
                          {!m.deleted && (mine || isSuper) && (
                            <button onClick={(e) => { e.stopPropagation(); removeMessage(m); }} title="Hapus pesan"
                              className={`absolute top-1 ${mine ? '-left-7' : '-right-7'} p-1 rounded-md opacity-0 group-hover:opacity-100 ${C.sub} hover:text-rose-500`}>
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {reactFor === m.id && <ReactionPicker C={C} onPick={(e) => toggleReaction(m, e)} alignRight={mine} />}
                        </div>
                        <Reactions list={reactions} uid={uid} nameOf={nameOf} C={C} onToggle={(e) => toggleReaction(m, e)} />
                      </div>
                    </div>
                  )}
                </React.Fragment>
              );
            })}
          </div>

          {error && <div className="px-3 py-1.5 text-[11px] bg-rose-500/10 text-rose-500 border-t border-rose-500/20">{error}</div>}

          {/* Pemilih emoji */}
          {showEmoji && (
            <div className={`border-t px-2 py-2 grid grid-cols-8 gap-0.5 max-h-40 overflow-y-auto ${C.head}`}>
              {EMOJIS.map((e) => (
                <button key={e} onClick={() => insertEmoji(e)} className="text-xl leading-none p-1 rounded-lg hover:bg-black/10">{e}</button>
              ))}
            </div>
          )}

          {/* Input */}
          <div className={`border-t p-2 flex items-end gap-1.5 ${C.head}`}>
            <button onClick={() => setShowEmoji(!showEmoji)} className={`p-2 rounded-lg hover:bg-black/10 ${showEmoji ? 'text-brand-500' : C.sub}`} title="Emoji" aria-label="Emoji"><Smile className="w-5 h-5" /></button>
            <textarea
              ref={inputRef}
              rows={1}
              value={text}
              maxLength={CHAT_MAX_LEN}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
              placeholder="Tulis pesan... (Enter kirim, Shift+Enter baris baru)"
              className={`flex-1 resize-none rounded-xl border px-3 py-2 text-sm max-h-28 focus:outline-none focus:ring-2 focus:ring-brand-500/40 ${C.input}`}
            />
            <button onClick={send} disabled={!text.trim() || sending} className="p-2.5 rounded-xl bg-brand-600 hover:bg-brand-500 text-white disabled:opacity-40" aria-label="Kirim">
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function ReactionPicker({ C, onPick, alignRight }) {
  return (
    <div className={`absolute z-10 -top-10 ${alignRight ? 'right-0' : 'left-0'} flex gap-0.5 px-1.5 py-1 rounded-full border shadow-lg ${C.pop}`} onClick={(e) => e.stopPropagation()}>
      {QUICK_REACTIONS.map((e) => (
        <button key={e} onClick={() => onPick(e)} className="text-lg leading-none px-0.5 hover:scale-125 transition-transform">{e}</button>
      ))}
    </div>
  );
}

function Reactions({ list, uid, nameOf, C, onToggle, center }) {
  if (!list.length) return null;
  return (
    <div className={`flex flex-wrap gap-1 mt-0.5 ${center ? 'justify-center' : ''}`}>
      {list.map(([e, ids]) => {
        const mine = ids.includes(uid);
        return (
          <button key={e} onClick={() => onToggle(e)} title={ids.map(nameOf).join(', ')}
            className={`text-[11px] px-1.5 py-0.5 rounded-full border ${mine ? 'border-brand-500 bg-brand-500/15' : C.chip}`}>
            {e} {ids.length}
          </button>
        );
      })}
    </div>
  );
}
