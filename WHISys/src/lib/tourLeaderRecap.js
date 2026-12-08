// =====================================================================
// Rekap Tour Leader (8 Des 2026)
//
// Tour Leader nggak punya koleksi sendiri: disimpan per paket di
// packages.tourLeaders = [{ jamaahId, name, roomLabel, note }] dan diatur
// dari tab Manifest (BookingsModule). File ini ngumpulin data itu jadi dua
// sudut pandang:
//  - per PAKET (tab Tour Leader di modul Paket): paket mana yang TL-nya
//    siapa, mana yang belum punya TL.
//  - per ORANG (tab Tour Leader di modul Jamaah): siapa pernah/akan jadi TL,
//    berapa kali, keberangkatan berikutnya, riwayatnya.
// Plus dua peringatan: jadwal BENTROK (satu orang jadi TL di dua paket yang
// tanggalnya tumpang tindih) & status PASPOR terhadap tanggal keberangkatan.
// Sengaja murni (tanpa Firebase) biar gampang dites.
// =====================================================================

const DAY_MS = 24 * 60 * 60 * 1000;

// 'YYYY-MM-DD...' -> Date (UTC tengah malam) atau null.
const toDay = (v) => {
  if (!v) return null;
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : d;
};

// "9 Hari" / "9" / 9 -> 9. Default 1 hari kalau kosong/aneh.
export const parseDurationDays = (v) => {
  const n = parseInt(String(v ?? '').replace(/[^0-9]/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
};

// Rentang tanggal perjalanan paket: [berangkat, berangkat + durasi - 1].
export const packageTripRange = (pkg) => {
  const start = toDay(pkg?.departureDate);
  if (!start) return null;
  const end = new Date(start.getTime() + (parseDurationDays(pkg?.durationDays) - 1) * DAY_MS);
  return { start, end };
};

const rangesOverlap = (a, b) => !!(a && b) && a.start <= b.end && b.start <= a.end;

const todayDay = (now = new Date()) => toDay(now.toISOString());

// Status paspor seorang TL terhadap satu tanggal keberangkatan:
//  'missing'  = belum ada no. paspor / tgl expired
//  'expired'  = sudah expired saat berangkat
//  'lt6m'     = sisa masa berlaku < 6 bulan saat berangkat
//  'ok'
export const passportStatusForDeparture = (jamaah, departureDate) => {
  if (!jamaah || !String(jamaah.passportNumber || '').trim() || !jamaah.passportExpiry) return 'missing';
  const exp = toDay(jamaah.passportExpiry);
  const dep = toDay(departureDate) || todayDay();
  if (!exp) return 'missing';
  if (exp < dep) return 'expired';
  const limit = new Date(dep.getTime());
  limit.setUTCMonth(limit.getUTCMonth() + 6);
  return exp < limit ? 'lt6m' : 'ok';
};

export const PASSPORT_STATUS_LABEL = {
  missing: 'Data paspor belum lengkap',
  expired: 'Paspor expired saat berangkat',
  lt6m: 'Paspor < 6 bulan saat berangkat',
  ok: 'Paspor OK',
};

// Semua penugasan TL, satu baris per (orang, paket).
export const buildAssignments = (packages) => {
  const rows = [];
  (packages || []).forEach(pkg => {
    (Array.isArray(pkg?.tourLeaders) ? pkg.tourLeaders : []).forEach(t => {
      if (!t?.jamaahId) return;
      rows.push({
        jamaahId: t.jamaahId,
        name: t.name || '',
        packageId: pkg.id,
        packageCode: pkg.code || '',
        packageName: pkg.name || '',
        departureDate: pkg.departureDate || '',
        durationDays: parseDurationDays(pkg.durationDays),
        range: packageTripRange(pkg),
        isActive: pkg.isActive !== false,
      });
    });
  });
  return rows;
};

// Map jamaahId -> Set packageId yang jadwalnya bentrok dengan paket lain
// orang yang sama.
export const findConflicts = (assignments) => {
  const byPerson = new Map();
  assignments.forEach(a => {
    if (!byPerson.has(a.jamaahId)) byPerson.set(a.jamaahId, []);
    byPerson.get(a.jamaahId).push(a);
  });
  const conflicts = new Map(); // `${jamaahId}|${packageId}` -> [paket lain yang bentrok]
  byPerson.forEach(list => {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[i].packageId === list[j].packageId) continue;
        if (rangesOverlap(list[i].range, list[j].range)) {
          const ki = `${list[i].jamaahId}|${list[i].packageId}`;
          const kj = `${list[j].jamaahId}|${list[j].packageId}`;
          conflicts.set(ki, [...(conflicts.get(ki) || []), list[j]]);
          conflicts.set(kj, [...(conflicts.get(kj) || []), list[i]]);
        }
      }
    }
  });
  return conflicts;
};

const isUpcoming = (a, today) => !!a.range && a.range.end >= today;

// Sudut pandang per PAKET.
export const buildPackageView = (packages, jamaahById = new Map(), now = new Date()) => {
  const today = todayDay(now);
  const assignments = buildAssignments(packages);
  const conflicts = findConflicts(assignments);
  return (packages || []).map(pkg => {
    const range = packageTripRange(pkg);
    const leaders = assignments.filter(a => a.packageId === pkg.id).map(a => ({
      ...a,
      jamaah: jamaahById.get(a.jamaahId) || null,
      passportStatus: passportStatusForDeparture(jamaahById.get(a.jamaahId), pkg.departureDate),
      conflictsWith: conflicts.get(`${a.jamaahId}|${pkg.id}`) || [],
    }));
    return {
      pkg,
      range,
      upcoming: !!range && range.end >= today,
      leaders,
      hasWarning: leaders.length === 0 || leaders.some(l => l.passportStatus !== 'ok' || l.conflictsWith.length > 0),
    };
  }).sort((a, b) => String(a.pkg.departureDate || '9999').localeCompare(String(b.pkg.departureDate || '9999')));
};

// Sudut pandang per ORANG.
export const buildPersonView = (packages, jamaahById = new Map(), now = new Date()) => {
  const today = todayDay(now);
  const assignments = buildAssignments(packages);
  const conflicts = findConflicts(assignments);
  const byPerson = new Map();
  assignments.forEach(a => {
    if (!byPerson.has(a.jamaahId)) byPerson.set(a.jamaahId, []);
    byPerson.get(a.jamaahId).push({ ...a, conflictsWith: conflicts.get(`${a.jamaahId}|${a.packageId}`) || [] });
  });
  return Array.from(byPerson.entries()).map(([jamaahId, list]) => {
    const sorted = [...list].sort((x, y) => String(x.departureDate || '9999').localeCompare(String(y.departureDate || '9999')));
    const upcoming = sorted.filter(a => isUpcoming(a, today));
    const next = upcoming[0] || null;
    const jamaah = jamaahById.get(jamaahId) || null;
    const passportStatus = passportStatusForDeparture(jamaah, next?.departureDate);
    const hasConflict = sorted.some(a => a.conflictsWith.length > 0 && isUpcoming(a, today));
    return {
      jamaahId,
      name: jamaah?.fullName || sorted[0]?.name || '-',
      jamaah,
      trips: sorted,
      totalTrips: sorted.length,
      upcomingCount: upcoming.length,
      next,
      passportStatus,
      hasConflict,
      hasWarning: hasConflict || (!!next && passportStatus !== 'ok'),
    };
  }).sort((a, b) => {
    // Yang punya keberangkatan berikutnya duluan (paling dekat), sisanya urut nama.
    if (a.next && b.next) return String(a.next.departureDate).localeCompare(String(b.next.departureDate));
    if (a.next) return -1;
    if (b.next) return 1;
    return a.name.localeCompare(b.name, 'id');
  });
};
