/**
 * Utility functions for verifying attendance SMS dispatch windows.
 * All time restrictions are evaluated in East Africa Time (EAT, UTC+3 / Africa / Kampala).
 * Defaults: Morning Check-in 05:00-09:00, Evening Check-out 16:00-22:00,
 * but each school can override via schools.settings + school_settings row.
 */

export interface AttendanceSmsWindowResult {
  allowed: boolean;
  reason?: string;
  eatTimeStr: string;
}

// helpers without importing lib/school-settings at top to avoid circular during build
function normalizeTimeLocal(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(v)) return null;
  const [h, m] = v.split(':').map(n => parseInt(n, 10));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function timeToMins(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function minsToLabel(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}
function parseSmsWindowsLocal(settings: any, row?: any) {
  const DEFAULT = { checkInStart: '05:00', checkInEnd: '09:00', checkOutStart: '16:00', checkOutEnd: '22:00' };
  const pick = (jsonKey: string, rowKey: string, fallback: string) => {
    const fromJson = settings?.[jsonKey] ?? null;
    if (fromJson) {
      const n = normalizeTimeLocal(fromJson);
      if (n) return n;
    }
    if (row?.[rowKey]) {
      const n = normalizeTimeLocal(row[rowKey]);
      if (n) return n;
    }
    return fallback;
  };
  const cis = pick('sms_check_in_start', 'check_in_sms_start', DEFAULT.checkInStart);
  const cie = pick('sms_check_in_end', 'check_in_sms_end', DEFAULT.checkInEnd);
  const cos = pick('sms_check_out_start', 'check_out_sms_start', DEFAULT.checkOutStart);
  const coe = pick('sms_check_out_end', 'check_out_sms_end', DEFAULT.checkOutEnd);
  return {
    checkInStart: cis, checkInEnd: cie, checkOutStart: cos, checkOutEnd: coe,
    checkInStartMins: timeToMins(cis), checkInEndMins: timeToMins(cie),
    checkOutStartMins: timeToMins(cos), checkOutEndMins: timeToMins(coe),
  };
}
function parseRestrictLocal(settings: any, row?: any): boolean {
  const fromJson = settings?.restrict_sms_windows ?? settings?.restrictSmsWindows ?? null;
  if (fromJson != null) {
    if (typeof fromJson === 'boolean') return fromJson;
    if (typeof fromJson === 'string') return fromJson.toLowerCase() !== 'false' && fromJson !== '0';
    return !!fromJson;
  }
  if (row?.restrict_sms_windows != null) return !!row.restrict_sms_windows;
  return true;
}

export function isWithinAttendanceSmsWindow(
  attendanceType: 'check_in' | 'check_out',
  date: Date = new Date(),
  timeZone: string = 'Africa/Kampala',
  schoolSettings?: any,
  schoolSettingsRow?: any
): AttendanceSmsWindowResult {
  try {
    // Extract hour & minute formatted specifically in the school/EAT timezone
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });

    const parts = formatter.formatToParts(date);
    const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    const totalMinutes = hour * 60 + minute;

    const displayTime = date.toLocaleTimeString('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    // Per-school windows if provided, else defaults (05:00-09:00 / 16:00-22:00)
    let minMins: number | undefined;
    let maxMins: number | undefined;
    if (schoolSettings || schoolSettingsRow) {
      try {
        const restrict = parseRestrictLocal(schoolSettings, schoolSettingsRow);
        if (!restrict) return { allowed: true, eatTimeStr: displayTime };
        const w = parseSmsWindowsLocal(schoolSettings, schoolSettingsRow);
        if (attendanceType === 'check_in') { minMins = w.checkInStartMins; maxMins = w.checkInEndMins; }
        else if (attendanceType === 'check_out') { minMins = w.checkOutStartMins; maxMins = w.checkOutEndMins; }
      } catch {}
    }
    // Fallback defaults
    if (minMins == null || maxMins == null) {
      if (attendanceType === 'check_in') { minMins = 5 * 60; maxMins = 9 * 60; }
      else if (attendanceType === 'check_out') { minMins = 16 * 60; maxMins = 22 * 60; }
      else return { allowed: false, reason: `Unknown attendance type: ${attendanceType}`, eatTimeStr: displayTime };
    }

    const windowLabel = attendanceType === 'check_in'
      ? `Morning check-in SMS is only sent between ${minsToLabel(minMins)} and ${minsToLabel(maxMins)} EAT.`
      : `Evening check-out SMS is only sent between ${minsToLabel(minMins)} and ${minsToLabel(maxMins)} EAT.`;

    if (totalMinutes >= minMins && totalMinutes <= maxMins) {
      return { allowed: true, eatTimeStr: displayTime };
    }
    return {
      allowed: false,
      reason: `${windowLabel} Current time is ${displayTime} EAT.`,
      eatTimeStr: displayTime,
    };
  } catch (error: any) {
    console.error('Error calculating EAT attendance window:', error);
    return {
      allowed: true,
      eatTimeStr: date.toISOString(),
    };
  }
}

/**
 * Determines the status for a morning check-in based on the time in EAT.
 * Rules:
 * - Arriving at or before lateCutoff (default 08:00) -> 'present'
 * - Arriving after lateCutoff -> 'late'
 *
 * lateCutoff: "HH:MM" or {hour, minute}. When omitted, defaults to 08:00 for backward compat.
 */
export function getAttendanceStatusForCheckIn(
  date: Date = new Date(),
  timeZone: string = 'Africa/Kampala',
  lateCutoff?: string | { hour: number; minute: number } | null
): 'present' | 'late' {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });

    const parts = formatter.formatToParts(date);
    const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    const totalMinutes = hour * 60 + minute;

    let cutoffMinutes = 8 * 60; // default 08:00
    if (lateCutoff) {
      if (typeof lateCutoff === 'string') {
        const m = /^([0-1]?\d|2[0-3]):([0-5]\d)$/.exec(lateCutoff.trim());
        if (m) cutoffMinutes = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
      } else if (typeof lateCutoff === 'object') {
        const h = (lateCutoff as any).hour;
        const mi = (lateCutoff as any).minute;
        if (Number.isFinite(h) && Number.isFinite(mi)) cutoffMinutes = h * 60 + mi;
      }
    }

    if (totalMinutes > cutoffMinutes) {
      return 'late';
    }
    return 'present';
  } catch {
    return 'present';
  }
}

/**
 * Returns the current suggested attendance window mode based on EAT time:
 * - Before switchover -> 'check_in' (Morning)
 * - At/after switchover -> 'check_out' (Evening)
 * Default switchover 13:00, but school can override (e.g. 12:00 boarding).
 */
export function getCurrentAttendanceWindowMode(
  date: Date = new Date(),
  timeZone: string = 'Africa/Kampala',
  switchover?: string | null
): 'check_in' | 'check_out' {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      hour12: false,
    });
    const hour = parseInt(formatter.format(date), 10);
    let switchoverHour = 13;
    if (switchover) {
      const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(switchover.trim());
      if (m) switchoverHour = parseInt(m[1], 10);
      // if switchover has minutes we compare minutes too below
      const minsStr = m ? parseInt(m[2], 10) : 0;
      // need full mins comparison — re-read minutes
      const minute = parseInt(new Intl.DateTimeFormat('en-US', { timeZone, minute: 'numeric', hour12: false }).format(date), 10);
      const totalMins = hour * 60 + minute;
      const switchMins = switchoverHour * 60 + minsStr;
      return totalMins >= switchMins ? 'check_out' : 'check_in';
    }
    if (hour >= switchoverHour) {
      return 'check_out';
    }
    return 'check_in';
  } catch {
    return 'check_in';
  }
}

/**
 * Returns ISO strings for the start and end of today in East Africa Time (UTC+3)
 */
export function getEatTodayRange(
  date: Date = new Date(),
  timeZone: string = 'Africa/Kampala'
): { startIso: string; endIso: string; dateStr: string } {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    // Format is YYYY-MM-DD in EAT
    const dateStr = formatter.format(date);
    // EAT is UTC+3. Start of day in EAT (00:00:00+03:00) is 21:00:00 UTC previous day.
    const startIso = new Date(`${dateStr}T00:00:00+03:00`).toISOString();
    const endIso = new Date(`${dateStr}T23:59:59.999+03:00`).toISOString();
    return { startIso, endIso, dateStr };
  } catch {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
    return {
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      dateStr: date.toISOString().slice(0, 10),
    };
  }
}

