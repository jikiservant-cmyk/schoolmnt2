import { AttendanceEvent, DeviceRecord } from './types';
import { createAdminClient } from '@/utils/supabase/admin';
import { isWithinAttendanceSmsWindow } from '@/lib/attendance-window';
import { queueNotifications, attendanceSmsKey } from '@/lib/notifications/queue';
import { isMissingColumnError } from '@/lib/tenant';

export interface ProcessEventsResult {
  totalReceived: number;
  matchedCount: number;
  unrecognizedCount: number;
  insertedAttendanceLogs: number;
  insertedDeviceLogs: number;
  queuedSmsCount: number;
  skippedDuplicates: number;
}

/**
 * High-performance normalized attendance event processor for all device vendors.
 * Handles person lookup, deduplication, late-cutoff calculation, batch inserts, and SMS queues.
 */
const MAX_EVENTS_PER_BATCH = 2000;
const DEFAULT_ATTENDANCE_DUPLICATE_WINDOW_SECONDS = 120;

function attendanceDuplicateWindowMs(schoolSettings?: any): number {
  // Per-school setting wins, else env, else default 120s
  if (schoolSettings && typeof schoolSettings === 'object') {
    const { parseAttendanceCooldown } = require('@/lib/school-settings');
    try {
      const sc = parseAttendanceCooldown(schoolSettings);
      return sc * 1000;
    } catch {}
  }
  const configured = process.env.ATTENDANCE_DUPLICATE_WINDOW_SECONDS;
  const parsed = configured == null || configured.trim() === ''
    ? DEFAULT_ATTENDANCE_DUPLICATE_WINDOW_SECONDS
    : Number(configured);
  if (!Number.isFinite(parsed)) return DEFAULT_ATTENDANCE_DUPLICATE_WINDOW_SECONDS * 1000;
  return Math.trunc(Math.max(0, Math.min(3600, parsed))) * 1000;
}

export async function processAttendanceEvents(
  events: AttendanceEvent[],
  device: DeviceRecord
): Promise<ProcessEventsResult> {
  const result: ProcessEventsResult = {
    totalReceived: events.length,
    matchedCount: 0,
    unrecognizedCount: 0,
    insertedAttendanceLogs: 0,
    insertedDeviceLogs: 0,
    queuedSmsCount: 0,
    skippedDuplicates: 0
  };

  if (!events || events.length === 0) {
    return result;
  }

  // SECURITY: never trust device-supplied values blindly.
  //  - cap batch size (memory / DB load)
  //  - bound the external id length
  //  - drop timestamps from the future (> 10 min clock skew) or older than
  //    60 days. Previously only the ZKTeco parser checked this, so webhook
  //    devices could write attendance dated 2099 or 1999.
  const nowMs = Date.now();
  const MAX_FUTURE_MS = 10 * 60 * 1000;
  const MAX_PAST_MS = 60 * 24 * 60 * 60 * 1000;
  const sane = events.slice(0, MAX_EVENTS_PER_BATCH).filter((ev) => {
    const id = typeof ev.person_external_id === 'string' ? ev.person_external_id.trim() : '';
    if (!id || id.length > 64) return false;
    const t = ev.timestamp instanceof Date ? ev.timestamp.getTime() : NaN;
    if (!Number.isFinite(t)) return false;
    return t <= nowMs + MAX_FUTURE_MS && t >= nowMs - MAX_PAST_MS;
  });
  if (sane.length !== events.length) {
    console.warn(`[Device Processor] Dropped ${events.length - sane.length} invalid/out-of-range event(s) from ${device.serial_number}`);
  }
  events = sane;
  if (events.length === 0) return result;

  const supabase = createAdminClient();

  // 1. Fetch all people in this school that have a device_user_id
  const { data: peopleData, error: peopleErr } = await supabase
    .from('people')
    .select('id, full_name, role, class_id, is_active, device_user_id, classes:class_id(id, name)')
    .eq('school_id', device.school_id)
    .not('device_user_id', 'is', null);

  if (peopleErr) {
    console.error(`[Device Processor] Failed to load people for school ${device.school_id}:`, peopleErr);
    return result;
  }

  const people = peopleData || [];
  const personMap = new Map<string, any>();
  for (const p of people) {
    const pUid = (p.device_user_id || '').trim().toLowerCase();
    if (!pUid) continue;
    const pNum = pUid.replace(/^0+/, '');
    const pPadded = pUid.padStart(4, '0');

    if (!personMap.has(pUid)) personMap.set(pUid, p);
    if (!personMap.has(pNum)) personMap.set(pNum, p);
    if (!personMap.has(pPadded)) personMap.set(pPadded, p);
  }

  // Also resolve from school.person_credentials (multi-vendor credentials)
  try {
    const { data: credsData } = await supabase
      .from('person_credentials')
      .select('identifier_value, person:person_id(id, school_id, full_name, role, class_id, is_active, device_user_id, classes:class_id(id, name))')
      .eq('school_id', device.school_id)
      .eq('is_active', true);

    if (credsData) {
      for (const c of credsData) {
        if (!c.identifier_value || !c.person) continue;
        const pObj: any = Array.isArray(c.person) ? c.person[0] : c.person;
        if (!pObj) continue;
        // MULTI-TENANT: a credential row tagged with this school must never
        // resolve to a person who belongs to another school.
        if (pObj.school_id !== device.school_id) {
          console.warn(`[Device Processor] Ignoring cross-tenant credential "${c.identifier_value}" on device ${device.serial_number}`);
          continue;
        }

        const cVal = c.identifier_value.trim().toLowerCase();
        const cNum = cVal.replace(/^0+/, '');
        const cPadded = cVal.padStart(4, '0');

        if (!personMap.has(cVal)) personMap.set(cVal, pObj);
        if (!personMap.has(cNum)) personMap.set(cNum, pObj);
        if (!personMap.has(cPadded)) personMap.set(cPadded, pObj);
      }
    }
  } catch (credErr) {
    // Non-blocking fallback if person_credentials query fails
  }

  // 2. Filter and match events
  const matchedList: {
    event: AttendanceEvent;
    person: any;
    isoString: string;
    logDate: Date;
  }[] = [];

  for (const ev of events) {
    const cleanPin = ev.person_external_id.trim().toLowerCase();
    const person = personMap.get(cleanPin) || 
                   personMap.get(cleanPin.replace(/^0+/, '')) || 
                   personMap.get(cleanPin.padStart(4, '0'));

    if (person && person.is_active === false) {
      // Deactivated (left / expelled / suspended) people must not be recorded or trigger SMS.
      result.unrecognizedCount++;
      continue;
    }

    if (!person) {
      console.warn(`[Device Processor] Unrecognized external ID "${cleanPin}" on device ${device.serial_number}`);
      result.unrecognizedCount++;
      continue;
    }

    result.matchedCount++;
    const logDate = ev.timestamp instanceof Date && !isNaN(ev.timestamp.getTime()) ? ev.timestamp : new Date();
    const isoString = logDate.toISOString();

    matchedList.push({
      event: ev,
      person,
      isoString,
      logDate
    });
  }

  if (matchedList.length === 0) {
    return result;
  }

  // 3. Deduplicate: cooldown window (e.g. 120s) + once-per-day per type.
  //    - Cooldown catches accidental double/triple taps: same person + same direction within N seconds → ignore 2nd/3rd.
  //    - Once-per-day catches taps hours apart same day: one check_in + one check_out per EAT day max.
  //    Processing oldest first preserves the first thumb in a batch, and adding every kept punch to
  //    knownPunches also catches repeats inside that same upload.
  matchedList.sort((a, b) => a.logDate.getTime() - b.logDate.getTime());

  // Fetch school settings early so cooldown + late cutoff + once-per-day all use school rule
  let schoolSettings: any = null;
  try {
    const { data: sRow } = await supabase.from('schools').select('settings').eq('id', device.school_id).maybeSingle();
    schoolSettings = (sRow as any)?.settings || null;
  } catch {}

  const duplicateWindowMs = attendanceDuplicateWindowMs(schoolSettings);
  const earliestMs = matchedList[0].logDate.getTime();
  const latestMs = matchedList[matchedList.length - 1].logDate.getTime();
  const earliestIso = new Date(earliestMs - duplicateWindowMs).toISOString();
  const latestIso = new Date(latestMs + duplicateWindowMs).toISOString();
  const personIds = Array.from(new Set(matchedList.map(m => m.person.id)));

  let existingLogs: any[] = [];
  let existingLogsError: unknown = null;
  try {
    const { data, error } = await supabase
      .from('attendance_logs')
      .select('person_id, attendance_type, occurred_at')
      .eq('school_id', device.school_id)
      .in('person_id', personIds)
      .gte('occurred_at', earliestIso)
      .lte('occurred_at', latestIso);

    if (error) existingLogsError = error;
    else existingLogs = data || [];
  } catch (error) {
    existingLogsError = error;
  }

  if (existingLogsError) {
    const message = existingLogsError instanceof Error
      ? existingLogsError.message
      : (existingLogsError as { message?: string } | null)?.message || String(existingLogsError);
    console.warn(`[Device Processor] Duplicate attendance lookup failed for ${device.serial_number}; continuing: ${message}`);
  }
  const knownPunches: { person_id: string; attendance_type: string; occurred_at: string }[] =
    existingLogsError ? [] : existingLogs.map((log: any) => ({
      person_id: log.person_id,
      attendance_type: log.attendance_type,
      occurred_at: log.occurred_at
    }));

  // Once-per-day guard: one check_in + one check_out per person per EAT day (school setting, default on)
  let oncePerDay = true;
  try {
    const { parseAttendanceOncePerDay } = await import('@/lib/school-settings');
    oncePerDay = parseAttendanceOncePerDay(schoolSettings);
  } catch {}
  let dayExistingLogs: any[] = [];
  if (oncePerDay && matchedList.length > 0) {
    try {
      const { getEatTodayRange } = await import('@/lib/attendance-window');
      // Build union range covering all EAT days in this batch (usually 1 day, rarely 2 if batch crosses midnight)
      const eatDates = Array.from(new Set(matchedList.map(m => {
        const { dateStr } = getEatTodayRange(m.logDate, device.config?.timeZone || 'Africa/Kampala');
        return dateStr;
      })));
      let minIso: string | null = null, maxIso: string | null = null;
      for (const d of eatDates) {
        const { startIso, endIso } = getEatTodayRange(new Date(d + 'T12:00:00+03:00'), device.config?.timeZone || 'Africa/Kampala');
        if (!minIso || startIso < minIso) minIso = startIso;
        if (!maxIso || endIso > maxIso) maxIso = endIso;
      }
      if (minIso && maxIso) {
        const { data } = await supabase
          .from('attendance_logs')
          .select('person_id, attendance_type, occurred_at')
          .eq('school_id', device.school_id)
          .in('person_id', personIds)
          .gte('occurred_at', minIso)
          .lte('occurred_at', maxIso);
        dayExistingLogs = data || [];
      }
    } catch {}
  }
  const dayKeyFmt = (d: Date) => {
    try {
      const { getEatTodayRange } = require('@/lib/attendance-window');
      return getEatTodayRange(d, device.config?.timeZone || 'Africa/Kampala').dateStr;
    } catch { return d.toISOString().slice(0,10); }
  };
  const knownDayKeys = new Set<string>();
  for (const l of dayExistingLogs) {
    try { knownDayKeys.add(`${l.person_id}|${l.attendance_type}|${dayKeyFmt(new Date(l.occurred_at))}`); } catch {}
  }

  // 4. Resolve late cutoff + switchover from school (live DB uses school_settings.afternoon_switchover_time 13:00 to decide in/out)
  const timeZone = device.config?.timeZone || 'Africa/Kampala';
  let lateCutoffHour = device.config?.lateCutoffHour;
  let lateCutoffMinute = device.config?.lateCutoffMinute;
  if (!Number.isFinite(lateCutoffHour) || !Number.isFinite(lateCutoffMinute)) {
    try {
      const { parseLateCutoff } = await import('@/lib/school-settings');
      const parsed = parseLateCutoff(schoolSettings);
      lateCutoffHour = parsed.hour;
      lateCutoffMinute = parsed.minute;
    } catch {
      lateCutoffHour = 8 as number;
      lateCutoffMinute = 0 as number;
    }
  }
  // Afternoon switchover: before 13:00 = check_in, after = check_out (matches DB trigger school.set_attendance_daily_slot)
  let switchover = '13:00';
  let switchoverMinutes = 13 * 60;
  let schoolSettingsRow: any = null;
  try {
    const { parseAfternoonSwitchover } = await import('@/lib/school-settings');
    try {
      const { data } = await supabase.from('school_settings').select('afternoon_switchover_time, check_in_sms_start, check_in_sms_end, check_out_sms_start, check_out_sms_end, restrict_sms_windows').eq('school_id', device.school_id).maybeSingle();
      schoolSettingsRow = data;
    } catch {}
    switchover = parseAfternoonSwitchover(schoolSettings, schoolSettingsRow);
    const [sh, sm] = switchover.split(':').map(Number);
    switchoverMinutes = sh * 60 + sm;
  } catch {}
  // Narrow for strict TS: both are now numbers
  const cutoffHour: number = lateCutoffHour as number;
  const cutoffMinute: number = lateCutoffMinute as number;

  const localTimeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });

  const deviceLogsToInsert: any[] = [];
  const attendanceLogsToInsert: any[] = [];
  const validStudentRecords: any[] = [];
  const nowIso = new Date().toISOString();

  for (const item of matchedList) {
    // Resolve what DB will store: attendance_type is time-based, not device's raw status (trigger school.set_attendance_daily_slot)
    // This must match DB: before switchover (default 13:00) = check_in, after = check_out
    let expectedType: 'check_in' | 'check_out' = 'check_in';
    try {
      const parts = localTimeFormatter.formatToParts(item.logDate);
      const h = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
      const m = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
      const mins = h * 60 + m;
      expectedType = mins >= switchoverMinutes ? 'check_out' : 'check_in';
    } catch { expectedType = item.event.event_type; }

    // Two guards: (a) cooldown window (same type within N seconds) + (b) once per day per type
    const incomingMs = new Date(item.isoString).getTime();
    // (b) once per day: one check_in + one check_out per EAT day max (matches DB unique index attendance_logs_one_in_one_out_per_day)
    if (oncePerDay) {
      const dayKey = `${item.person.id}|${expectedType}|${dayKeyFmt(item.logDate)}`;
      if (knownDayKeys.has(dayKey)) {
        result.skippedDuplicates++;
        continue;
      }
    }
    // (a) cooldown: same person within N seconds (default 120s; school can set 0..3600)
    // Use expectedType for dedup so triple-tap that firmware flips check_in→check_out is still suppressed
    const duplicate = knownPunches.some((known) => {
      if (known.person_id !== item.person.id) return false;
      const isSameType = known.attendance_type === expectedType;
      const knownMs = new Date(known.occurred_at).getTime();
      if (!Number.isFinite(knownMs) || !Number.isFinite(incomingMs)) return false;
      const distanceMs = Math.abs(knownMs - incomingMs);
      if (distanceMs === 0) return true;
      if (duplicateWindowMs === 0) return false;
      if (isSameType) return distanceMs < 1000 || distanceMs <= duplicateWindowMs;
      // Cross-type within 60s = likely same accidental multi-touch
      return distanceMs <= Math.min(duplicateWindowMs, 60 * 1000);
    });
    if (duplicate) {
      result.skippedDuplicates++;
      continue;
    }
    knownPunches.push({
      person_id: item.person.id,
      attendance_type: expectedType,
      occurred_at: item.isoString
    });
    if (oncePerDay) knownDayKeys.add(`${item.person.id}|${expectedType}|${dayKeyFmt(item.logDate)}`);

    const deviceLogId = crypto.randomUUID();

    // Device Log (raw hardware audit trail)
    deviceLogsToInsert.push({
      id: deviceLogId,
      school_id: device.school_id,
      device_id: device.id,
      raw_serial_number: device.serial_number,
      device_user_id: item.event.person_external_id,
      event_timestamp: item.isoString,
      payload: {
        vendor_protocol: device.device_type,
        pin: item.event.person_external_id,
        role: item.person.role,
        full_name: item.person.full_name,
        verify_type: item.event.verify_type || 'biometric',
        raw_event: item.event.raw_payload || null
      },
      processed: true,
      processed_at: nowIso
    });

    // Determine status (present vs. late) — only check_in can be late
    const attendanceType = expectedType;
    let isLate = false;
    if (attendanceType === 'check_in') {
      try {
        const parts = localTimeFormatter.formatToParts(item.logDate);
        const localH = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
        const localM = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
        isLate = (localH > cutoffHour) || (localH === cutoffHour && localM > cutoffMinute);
      } catch {
        isLate = false;
      }
    }
    const status = attendanceType === 'check_in' ? (isLate ? 'late' : 'present') : 'present';

    // Attendance Log (business record)
    attendanceLogsToInsert.push({
      school_id: device.school_id,
      person_id: item.person.id,
      source: 'device',
      device_id: device.id,
      device_log_id: deviceLogId,
      status: status,
      attendance_type: attendanceType,
      occurred_at: item.isoString,
      marked_by: null,
      class_id_at_time: item.person.class_id || null,
      class_name_at_time: item.person.classes?.name || (item.person.role === 'teacher' ? 'Faculty Member' : null)
    });

    // Check parent SMS notifications for students — flexible window per school (was hardcoded 05:00-09:00 / 16:00-22:00)
    // If sms_enabled=false (app-only mode), never queue
    if (item.person.role === 'student') {
      try {
        const { parseSmsEnabled } = await import('@/lib/school-settings');
        if (!parseSmsEnabled(schoolSettings, schoolSettingsRow)) continue;
      } catch {}
      const windowCheck = isWithinAttendanceSmsWindow(attendanceType, item.logDate, timeZone, schoolSettings, schoolSettingsRow);
      if (windowCheck.allowed) {
        validStudentRecords.push({
          ...item,
          attendanceType,
          status,
          timeFormatted: windowCheck.eatTimeStr
        });
      }
    }
  }

  // 5. Batch Inserts
  if (deviceLogsToInsert.length > 0) {
    let { error: dlErr } = await supabase.from('device_logs').insert(deviceLogsToInsert);
    if (dlErr && isMissingColumnError(dlErr, 'school_id')) {
      // Older databases without device_logs.school_id: write without it.
      ({ error: dlErr } = await supabase
        .from('device_logs')
        .insert(deviceLogsToInsert.map(({ school_id: _omit, ...row }) => row)));
    }
    if (dlErr) {
      // Audit trail only: don't block the attendance record, but don't hide the failure either.
      console.error(`[Device Processor] device_logs insert failed for ${device.serial_number}:`, dlErr.message);
      for (const a of attendanceLogsToInsert) a.device_log_id = null;
    } else {
      result.insertedDeviceLogs = deviceLogsToInsert.length;
    }
  }

  if (attendanceLogsToInsert.length > 0) {
    // RELIABILITY: these errors used to be ignored and the device was told
    // "OK", so it deleted punches that were never saved. Now a failure throws
    // and the route answers 503, so the terminal keeps the punches and retries.
    // Unique-constraint conflicts (an already-stored punch) are skipped row by row.
    const { error: attErr } = await supabase.from('attendance_logs').insert(attendanceLogsToInsert);
    if (attErr) {
      if (attErr.code !== '23505') {
        throw new Error(`attendance_logs insert failed: ${attErr.message}`);
      }
      let stored = 0;
      for (const row of attendanceLogsToInsert) {
        const { error: rowErr } = await supabase.from('attendance_logs').insert(row);
        if (!rowErr) stored++;
        else if (rowErr.code === '23505') result.skippedDuplicates++;
        else throw new Error(`attendance_logs insert failed: ${rowErr.message}`);
      }
      result.insertedAttendanceLogs = stored;
    } else {
      result.insertedAttendanceLogs = attendanceLogsToInsert.length;
    }
  }
  const skippedDuplicatesNote = result.skippedDuplicates
    ? `; skipped ${result.skippedDuplicates} duplicate(s)`
    : '';
  console.log(`[Device Processor] Saved ${result.insertedAttendanceLogs} attendance records from device ${device.serial_number} (${device.device_type})${skippedDuplicatesNote}`);

  // 6. Queue SMS Notifications for Parents
  // COST / ABUSE: one SMS per child per direction per local day. A child
  // who taps the reader 5 times (or a replayed upload) used to trigger 5
  // paid SMS. Attendance rows are still stored for every punch.
  if (validStudentRecords.length > 0) {
    const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const ids = Array.from(new Set(validStudentRecords.map(r => r.person.id)));
    const minMs = Math.min(...validStudentRecords.map(r => r.logDate.getTime()));
    const { data: sameDayLogs, error: sdErr } = await supabase
      .from('attendance_logs')
      .select('person_id, attendance_type, occurred_at')
      .eq('school_id', device.school_id)
      .in('person_id', ids)
      .gte('occurred_at', new Date(minMs - 36 * 3600 * 1000).toISOString());
    if (sdErr) {
      console.warn('[Device Processor] SMS de-duplication lookup failed; skipping SMS for safety:', sdErr.message);
      validStudentRecords.length = 0;
    } else {
      const kept: any[] = [];
      const seen = new Set<string>();
      for (const r of validStudentRecords.sort((a, b) => a.logDate.getTime() - b.logDate.getTime())) {
        const k = `${r.person.id}|${r.attendanceType}|${dayKey.format(r.logDate)}`;
        if (seen.has(k)) continue;
        const earlier = (sameDayLogs || []).some((l: any) =>
          l.person_id === r.person.id &&
          l.attendance_type === r.attendanceType &&
          new Date(l.occurred_at).getTime() < r.logDate.getTime() &&
          dayKey.format(new Date(l.occurred_at)) === dayKey.format(r.logDate));
        seen.add(k);
        if (!earlier) kept.push(r);
      }
      validStudentRecords.length = 0;
      validStudentRecords.push(...kept);
    }
  }

  if (validStudentRecords.length > 0) {
    const sIds = Array.from(new Set(validStudentRecords.map(r => r.person.id)));
    const { data: parentsData } = await supabase
      .from('student_parents')
      .select('student_id, parent_id, parents(phone, school_id)')
      .in('student_id', sIds)
      .eq('is_primary_contact', true);

    const parentMap = new Map();
    if (parentsData) {
      for (const row of parentsData) {
        const parentRow: any = Array.isArray(row.parents) ? row.parents[0] : row.parents;
        // MULTI-TENANT: only notify guardians registered in the same school.
        if (!parentRow || parentRow.school_id !== device.school_id) continue;
        parentMap.set(row.student_id, {
          parent_id: row.parent_id,
          phone: Array.isArray(row.parents) ? (row.parents[0] as any)?.phone : (row.parents as any)?.phone
        });
      }
    }

    const notificationsToInsert: any[] = [];
    for (const record of validStudentRecords) {
      const pInfo = parentMap.get(record.person.id);
      if (pInfo && pInfo.phone) {
        const actionText = record.attendanceType === 'check_in' ? 'arrived safely at school' : 'clocked out from school';
        const timeFormatted = record.timeFormatted || record.logDate.toLocaleTimeString([], { timeZone, hour: '2-digit', minute: '2-digit' });

        notificationsToInsert.push({
          dedupe_key: attendanceSmsKey(record.person.id, record.attendanceType, record.logDate, timeZone),
          school_id: device.school_id,
          recipient_type: 'parent',
          recipient_id: pInfo.parent_id,
          recipient_phone_snapshot: pInfo.phone,
          channel: 'sms',
          notification_type: 'attendance',
          status: 'pending',
          message: `${record.person.full_name} has ${actionText} at ${timeFormatted}.`
        });
      }
    }

    if (notificationsToInsert.length > 0) {
      // Never fail the upload over SMS (the punches are already saved).
      try {
        const { queued, duplicates } = await queueNotifications(supabase, notificationsToInsert);
        result.queuedSmsCount = queued;
        console.log(`[Device Processor] Queued ${queued} parent SMS notifications from device ${device.serial_number}${duplicates ? ` (${duplicates} already queued today)` : ''}`);
      } catch (e) {
        console.error(`[Device Processor] SMS queue failed for ${device.serial_number}:`, e);
      }
    }
  }

  return result;
}
