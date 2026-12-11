'use client';

import React from 'react';
import { ChevronDown, ChevronUp, ChevronsUpDown, Edit, MessageCircle, Trash2, AlertCircle, CheckCircle2, MinusCircle } from 'lucide-react';
import { ageFromBirthDate, formatDateID, formatPhoneDisplay, genderLabel, initialsOf, passportStatus, waLink } from '@/lib/jamaahUtils';

const CHIP = {
  expired: { dark: 'bg-rose-500/15 text-rose-300 ring-rose-500/30', light: 'bg-rose-50 text-rose-700 ring-rose-200', label: 'Expired', Icon: AlertCircle },
  soon: { dark: 'bg-amber-500/15 text-amber-300 ring-amber-500/30', light: 'bg-amber-50 text-amber-800 ring-amber-200', label: '< 6 bulan', Icon: AlertCircle },
  ok: { dark: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30', light: 'bg-emerald-50 text-emerald-700 ring-emerald-200', label: 'Aktif', Icon: CheckCircle2 },
  noexpiry: { dark: 'bg-slate-500/15 text-slate-300 ring-slate-500/30', light: 'bg-slate-100 text-slate-600 ring-slate-200', label: 'Tanpa expired', Icon: MinusCircle },
  none: { dark: 'bg-slate-500/10 text-slate-400 ring-slate-500/20', light: 'bg-slate-100 text-slate-500 ring-slate-200', label: 'Belum ada', Icon: MinusCircle },
};

function PassportChip({ status, isDark }) {
  const c = CHIP[status] || CHIP.none;
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ring-1 ring-inset ${isDark ? c.dark : c.light}`}>
      <c.Icon className="h-3 w-3" />{c.label}
    </span>
  );
}

function SortHead({ label, field, sortField, sortDir, onSort, className = '' }) {
  const active = sortField === field;
  const Icon = !active ? ChevronsUpDown : sortDir === 'asc' ? ChevronUp : ChevronDown;
  return (
    <th scope="col" aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'} className={`px-4 py-3 font-semibold ${className}`}>
      <button type="button" onClick={() => onSort(field)} className={`inline-flex items-center gap-1 whitespace-nowrap rounded transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${active ? 'text-brand-500' : 'hover:text-brand-500'}`}>
        {label}<Icon className={`h-3.5 w-3.5 ${active ? '' : 'opacity-40'}`} />
      </button>
    </th>
  );
}

function Phone({ phone, isDark }) {
  const shown = formatPhoneDisplay(phone);
  const link = waLink(phone);
  if (!shown) return <span className={`text-[0.8125rem] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>Belum ada</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="font-mono text-[0.8125rem]">{shown}</span>
      {link && (
        <a
          href={link} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
          aria-label={`Chat WhatsApp ${shown}`} title="Buka WhatsApp"
          className={`rounded-md p-1 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${isDark ? 'text-emerald-400 hover:bg-emerald-500/15' : 'text-emerald-600 hover:bg-emerald-50'}`}
        ><MessageCircle className="h-4 w-4" /></a>
      )}
    </span>
  );
}

function Actions({ item, isDark, canDelete, onEdit, onDelete, hideEdit = false }) {
  const btn = `rounded-lg p-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'}`;
  return (
    <div className="flex items-center justify-end gap-0.5" onClick={(e) => e.stopPropagation()}>
      {!hideEdit && <button type="button" onClick={() => onEdit(item)} className={`${btn} ${isDark ? 'text-slate-300' : 'text-slate-600'}`} title="Edit data jamaah" aria-label={`Edit ${item.fullName || 'jamaah'}`}><Edit className="h-4 w-4" /></button>}
      {canDelete && <button type="button" onClick={() => onDelete(item)} className={`${btn} text-rose-500`} title="Hapus jamaah" aria-label={`Hapus ${item.fullName || 'jamaah'}`}><Trash2 className="h-4 w-4" /></button>}
    </div>
  );
}

export default function JamaahTable({ items, loading, isDark, sortField, sortDir, onSort, onOpen, onDelete, canDelete, empty }) {
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const divide = isDark ? 'divide-slate-800/70' : 'divide-slate-200';
  const codeCls = isDark ? 'text-brand-300' : 'text-brand-700';

  const skeleton = (
    <div className="animate-pulse space-y-px" aria-busy="true" aria-label="Memuat data jamaah">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-4">
          <div className={`h-3 w-20 rounded ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
          <div className={`h-9 w-9 rounded-full ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
          <div className="flex-1 space-y-2"><div className={`h-3 w-1/3 rounded ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} /><div className={`h-2.5 w-1/4 rounded ${isDark ? 'bg-slate-800/70' : 'bg-slate-100'}`} /></div>
          <div className={`hidden h-3 w-28 rounded md:block ${isDark ? 'bg-slate-800' : 'bg-slate-200'}`} />
        </div>
      ))}
    </div>
  );

  if (loading) return skeleton;
  if (items.length === 0) return empty;

  const renderName = (item) => (
    <div className="flex min-w-0 items-center gap-3">
      <div aria-hidden="true" className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold ${isDark ? 'bg-brand-500/15 text-brand-300' : 'bg-brand-50 text-brand-700'}`}>{initialsOf(item.fullName)}</div>
      <div className="min-w-0">
        <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(item); }} className={`line-clamp-2 break-words text-left text-sm font-semibold transition-colors hover:text-brand-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 rounded ${isDark ? 'text-white' : 'text-slate-900'}`}>
          {String(item.fullName || '').trim() || 'Tanpa nama'}
        </button>
        <p className={`mt-0.5 text-[0.6875rem] ${muted}`}>
          {genderLabel(item.gender)}{ageFromBirthDate(item.birthDate) !== null ? ` · ${ageFromBirthDate(item.birthDate)}\u00a0th` : ''}
          {item.nik ? <span className="whitespace-nowrap font-mono"> · {item.nik}</span> : null}
        </p>
      </div>
    </div>
  );

  const renderPassport = (item) => {
    const st = passportStatus(item);
    return (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {item.passportNumber ? <span className="font-mono text-[0.8125rem] font-medium">{item.passportNumber}</span> : null}
          <PassportChip status={st} isDark={isDark} />
        </div>
        {item.passportExpiry ? <p className={`text-[0.6875rem] ${st === 'expired' ? 'font-semibold text-rose-500' : st === 'soon' ? 'font-semibold text-amber-500' : muted}`}>Exp {formatDateID(item.passportExpiry)}</p> : null}
      </div>
    );
  };

  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-left text-sm">
          <thead className={`text-[0.6875rem] uppercase tracking-wider ${isDark ? 'bg-slate-800/50 text-slate-400' : 'bg-slate-50 text-slate-500'}`}>
            <tr>
              <SortHead label="Kode" field="customerCode" sortField={sortField} sortDir={sortDir} onSort={onSort} />
              <SortHead label="Jamaah" field="fullName" sortField={sortField} sortDir={sortDir} onSort={onSort} />
              <th scope="col" className="px-4 py-3 font-semibold">WhatsApp</th>
              <SortHead label="Paspor" field="passportExpiry" sortField={sortField} sortDir={sortDir} onSort={onSort} />
              <th scope="col" className="px-4 py-3 text-right font-semibold"><span className="sr-only">Aksi</span></th>
            </tr>
          </thead>
          <tbody className={`divide-y ${divide}`}>
            {items.map((item) => (
              <tr key={item.id} onClick={() => onOpen(item)} className={`group cursor-pointer transition-colors ${isDark ? 'hover:bg-slate-800/40' : 'hover:bg-brand-50/50'}`}>
                <td className={`whitespace-nowrap px-4 py-3.5 align-middle font-mono text-xs font-semibold ${item.customerCode ? codeCls : muted}`}>{item.customerCode || '—'}</td>
                <td className="max-w-[22rem] px-4 py-3.5 align-middle">{renderName(item)}</td>
                <td className="px-4 py-3.5 align-middle"><Phone phone={item.phone} isDark={isDark} /></td>
                <td className="px-4 py-3.5 align-middle">{renderPassport(item)}</td>
                <td className="w-px px-3 py-3 align-middle"><Actions item={item} isDark={isDark} canDelete={canDelete} onEdit={onOpen} onDelete={onDelete} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className={`divide-y md:hidden ${divide}`}>
        {items.map((item) => (
          <li key={item.id} onClick={() => onOpen(item)} className={`cursor-pointer space-y-2.5 px-4 py-3.5 ${isDark ? 'active:bg-slate-800/50' : 'active:bg-slate-50'}`}>
            <div className="flex items-start justify-between gap-2">
              {renderName(item)}
              <span className={`shrink-0 pt-1 font-mono text-[0.6875rem] font-semibold ${item.customerCode ? codeCls : muted}`}>{item.customerCode || '—'}</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pl-12">
              <Phone phone={item.phone} isDark={isDark} />
              {renderPassport(item)}
            </div>
            {canDelete && <div className="pl-12"><Actions item={item} isDark={isDark} canDelete={canDelete} onEdit={onOpen} onDelete={onDelete} hideEdit /></div>}
          </li>
        ))}
      </ul>
    </>
  );
}
