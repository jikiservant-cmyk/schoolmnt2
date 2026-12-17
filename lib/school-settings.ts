/**
 * Per-school settings stored in school.schools.settings (jsonb).
 * School admins can change these; devices fallback to them when no per-device override exists.
 *
 * late_cutoff: "HH:MM" 24h in the school's timezone (default "08:00").
 * Example: a school that starts at 08:30 sets late_cutoff="08:30" → arrivals after 08:30 are 'late'.
 */

export const DEFAULT_LATE_CUTOFF = '08:00' as const;
export const DEFAULT_LATE_CUTOFF_HOUR = 8;
export const DEFAULT_LATE_CUTOFF_MINUTE = 0;

const TIME_RE = /^([0-1]?\d|2[0-3]):([0-5]\d)$/;

export interface LateCutoff {
  hour: number;
  minute: number;
  label: string; // "HH:MM"
}

export function normalizeLateCutoff(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!TIME_RE.test(v)) return null;
  const [h, m] = v.split(':').map(n => parseInt(n, 10));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseLateCutoff(settings: any): LateCutoff {
  if (!settings || typeof settings !== 'object') {
    return { hour: DEFAULT_LATE_CUTOFF_HOUR, minute: DEFAULT_LATE_CUTOFF_MINUTE, label: DEFAULT_LATE_CUTOFF };
  }
  // Support both snake_case and camelCase keys for migration friendliness
  const raw =
    settings.late_cutoff ??
    settings.lateCutoff ??
    settings.late_cutoff_time ??
    settings.attendance_late_cutoff ??
    null;
  const normalized = normalizeLateCutoff(raw);
  if (!normalized) {
    return { hour: DEFAULT_LATE_CUTOFF_HOUR, minute: DEFAULT_LATE_CUTOFF_MINUTE, label: DEFAULT_LATE_CUTOFF };
  }
  const [h, m] = normalized.split(':').map(n => parseInt(n, 10));
  return { hour: h, minute: m, label: normalized };
}

export function lateCutoffToMinutes(c: LateCutoff): number {
  return c.hour * 60 + c.minute;
}

/**
 * Cooldown between two punches of the same person (seconds).
 * Prevents accidental double/triple taps from creating multiple logs.
 * Stored as schools.settings.attendance_cooldown_seconds (default 120s = 2 min).
 * Also used for kiosk/manual: once per day per type is the ultimate guard.
 */
export const DEFAULT_ATTENDANCE_COOLDOWN_SECONDS = 120;

export function parseAttendanceCooldown(settings: any): number {
  if (!settings || typeof settings !== 'object') return DEFAULT_ATTENDANCE_COOLDOWN_SECONDS;
  const raw = settings.attendance_cooldown_seconds ?? settings.attendanceCooldownSeconds ?? settings.cooldown_seconds ?? null;
  if (raw == null || raw === '') return DEFAULT_ATTENDANCE_COOLDOWN_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_ATTENDANCE_COOLDOWN_SECONDS;
  // Clamp 0..3600 (0 = disable cooldown, max 1 hour)
  return Math.trunc(Math.max(0, Math.min(3600, n)));
}

/**
 * Whether to enforce one check_in + one check_out per person per EAT day.
 * Default true — double taps same day same type are ignored.
 * Stored as schools.settings.attendance_once_per_day (default true).
 */
export function parseAttendanceOncePerDay(settings: any): boolean {
  if (!settings || typeof settings !== 'object') return true;
  const raw = settings.attendance_once_per_day ?? settings.attendanceOncePerDay ?? null;
  if (raw == null) return true;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw.toLowerCase() !== 'false' && raw !== '0';
  return !!raw;
}

export const DEFAULT_AFTERNOON_SWITCHOVER = '13:00' as const;

export function normalizeSwitchover(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(v)) return null;
  const [h, m] = v.split(':').map(n => parseInt(n, 10));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseAfternoonSwitchover(settings: any, schoolSettingsRow?: any): string {
  // Live DB stores it in school.school_settings.afternoon_switchover_time, but our
  // app has been using schools.settings jsonb. Support both.
  const fromJson = settings?.afternoon_switchover_time ?? settings?.afternoonSwitchoverTime ?? settings?.switchover_time ?? null;
  if (fromJson) {
    const n = normalizeSwitchover(fromJson);
    if (n) return n;
  }
  if (schoolSettingsRow) {
    const n = normalizeSwitchover(schoolSettingsRow.afternoon_switchover_time);
    if (n) return n;
  }
  return DEFAULT_AFTERNOON_SWITCHOVER;
}

// ---- SMS window (EAT) ----
// Default: check_in 05:00-09:00, check_out 16:00-22:00
export const DEFAULT_SMS_WINDOWS = {
  checkInStart: '05:00' as const,
  checkInEnd: '09:00' as const,
  checkOutStart: '16:00' as const,
  checkOutEnd: '22:00' as const,
};

export interface SmsWindows {
  checkInStart: string;   // HH:MM
  checkInEnd: string;
  checkOutStart: string;
  checkOutEnd: string;
  checkInStartMins: number;
  checkInEndMins: number;
  checkOutStartMins: number;
  checkOutEndMins: number;
}

function timeToMins(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

export function parseSmsWindows(settings: any, schoolSettingsRow?: any): SmsWindows {
  // settings jsonb keys: sms_check_in_start etc, fallback to school_settings columns
  const pick = (jsonKey: string, rowKey: string, fallback: string) => {
    const fromJson = settings?.[jsonKey] ?? settings?.[jsonKey.replace(/_/g, '')] ?? null;
    if (fromJson) {
      const n = normalizeSwitchover(fromJson); // same HH:MM validator
      if (n) return n;
    }
    if (schoolSettingsRow?.[rowKey]) {
      const n = normalizeSwitchover(schoolSettingsRow[rowKey]);
      if (n) return n;
    }
    return fallback;
  };
  const cis = pick('sms_check_in_start', 'check_in_sms_start', DEFAULT_SMS_WINDOWS.checkInStart);
  const cie = pick('sms_check_in_end', 'check_in_sms_end', DEFAULT_SMS_WINDOWS.checkInEnd);
  const cos = pick('sms_check_out_start', 'check_out_sms_start', DEFAULT_SMS_WINDOWS.checkOutStart);
  const coe = pick('sms_check_out_end', 'check_out_sms_end', DEFAULT_SMS_WINDOWS.checkOutEnd);
  return {
    checkInStart: cis, checkInEnd: cie, checkOutStart: cos, checkOutEnd: coe,
    checkInStartMins: timeToMins(cis), checkInEndMins: timeToMins(cie),
    checkOutStartMins: timeToMins(cos), checkOutEndMins: timeToMins(coe),
  };
}

export function parseRestrictSmsWindows(settings: any, schoolSettingsRow?: any): boolean {
  const fromJson = settings?.restrict_sms_windows ?? settings?.restrictSmsWindows ?? null;
  if (fromJson != null) {
    if (typeof fromJson === 'boolean') return fromJson;
    if (typeof fromJson === 'string') return fromJson.toLowerCase() !== 'false' && fromJson !== '0';
    return !!fromJson;
  }
  if (schoolSettingsRow?.restrict_sms_windows != null) return !!schoolSettingsRow.restrict_sms_windows;
  return true; // default: restrict to window
}

// ---- SMS enabled (app-only mode) ----
// Per-school kill switch: true = App + SMS, false = App only (no queue, no charge)
// Stored as schools.settings.sms_enabled (bool) default true, fallback to school_settings.sms_enabled
export const DEFAULT_SMS_ENABLED = true as const;
export function parseSmsEnabled(settings: any, schoolSettingsRow?: any): boolean {
  const raw = settings?.sms_enabled ?? settings?.smsEnabled ?? settings?.enable_sms ?? null;
  if (raw != null) {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') return raw.toLowerCase() === 'true' || raw === '1' || raw.toLowerCase() === 'on';
    return !!raw;
  }
  if (schoolSettingsRow?.sms_enabled != null) return !!schoolSettingsRow.sms_enabled;
  if (schoolSettingsRow?.enable_sms != null) return !!schoolSettingsRow.enable_sms;
  return DEFAULT_SMS_ENABLED;
}

// ---- Hostel mode ----
// A "school" can be a day school or a hostel. Hostels reuse the same tables:
// school = hostel, class = block/room, student = resident, teacher = warden.
// Stored as schools.settings.is_hostel (bool) + schools.extra_settings.is_hostel fallback.
export const DEFAULT_IS_HOSTEL = false as const;
export function parseIsHostel(settings: any, extraSettings?: any): boolean {
  const raw = settings?.is_hostel ?? settings?.isHostel ?? extraSettings?.is_hostel ?? extraSettings?.isHostel ?? null;
  if (raw == null) return DEFAULT_IS_HOSTEL;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw.toLowerCase() === 'true' || raw === '1' || raw.toLowerCase() === 'hostel';
  return !!raw;
}
export function hostelLabels(isHostel: boolean) {
  if (!isHostel) return {
    school: 'School', schools: 'Schools', clazz: 'Class', clazzes: 'Classes', clazzLower: 'class', student: 'Student', students: 'Students', teacher: 'Teacher', teachers: 'Teachers', person: 'Pupil',
    schoolLower: 'school', clazzPluralLower: 'classes'
  };
  return {
    school: 'Hostel', schools: 'Hostels', clazz: 'Block / Room', clazzes: 'Blocks / Rooms', clazzLower: 'room', student: 'Resident', students: 'Residents', teacher: 'Warden', teachers: 'Wardens', person: 'Resident',
    schoolLower: 'hostel', clazzPluralLower: 'rooms'
  };
}
