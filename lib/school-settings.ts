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
  const fromJson = settings?.afternoon_switchover_time ?? settings?.afternoonSwitchoverTime ?? null;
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
