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
