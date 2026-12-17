'use server';

import { createClient } from '@/utils/supabase/server';
import { createAdminClient } from '@/utils/supabase/admin';
import { requireSchoolAdmin } from '@/lib/auth-guard';
import { revalidatePath } from 'next/cache';
import { normalizeLateCutoff, DEFAULT_LATE_CUTOFF, parseAttendanceCooldown, DEFAULT_ATTENDANCE_COOLDOWN_SECONDS, parseAttendanceOncePerDay, normalizeSwitchover, DEFAULT_AFTERNOON_SWITCHOVER, parseSmsWindows, parseRestrictSmsWindows, parseSmsEnabled } from '@/lib/school-settings';

export async function getSchoolSettingsAction() {
  try {
    const { schoolId } = await requireSchoolAdmin();
    const admin = createAdminClient();
    const { data, error } = await admin.from('schools').select('id, name, settings').eq('id', schoolId).maybeSingle();
    if (error || !data) return { error: error?.message || 'School not found' };
    const s = (data as any).settings;
    const lateCutoff = normalizeLateCutoff(s?.late_cutoff ?? s?.lateCutoff) || DEFAULT_LATE_CUTOFF;
    const cooldown = parseAttendanceCooldown(s);
    const oncePerDay = parseAttendanceOncePerDay(s);
    // also fetch school_settings row for switchover/sms if exists
    let ssRow: any = null;
    try { const { data: r } = await admin.from('school_settings').select('afternoon_switchover_time, check_in_sms_start, check_in_sms_end, check_out_sms_start, check_out_sms_end, restrict_sms_windows, sms_enabled').eq('school_id', schoolId).maybeSingle(); ssRow = r; } catch {}
    const switchover = normalizeSwitchover(s?.afternoon_switchover_time ?? s?.afternoonSwitchoverTime) || (ssRow?.afternoon_switchover_time ? normalizeSwitchover(ssRow.afternoon_switchover_time) || DEFAULT_AFTERNOON_SWITCHOVER : DEFAULT_AFTERNOON_SWITCHOVER);
    const smsWindows = parseSmsWindows(s, ssRow);
    const restrictSms = parseRestrictSmsWindows(s, ssRow);
    const smsEnabled = parseSmsEnabled(s, ssRow);
    return { school: data, lateCutoff, cooldown, oncePerDay, switchover, smsWindows, restrictSms, smsEnabled, ssRow };
  } catch (e: any) {
    return { error: e?.message || 'Failed to load settings' };
  }
}

export async function updateLateCutoffAction(formData: FormData) {
  const raw = (formData.get('lateCutoff') as string)?.trim() || '';
  const normalized = normalizeLateCutoff(raw);
  if (!normalized) {
    return { error: 'Invalid time. Use HH:MM (00:00 to 23:59). Example: 07:30' };
  }

  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();

    // Preserve existing settings jsonb, only set late_cutoff
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, late_cutoff: normalized };

    // Use service_role to bypass RLS read-only on schools (see 04_rls_tenant_isolation.sql)
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };

    revalidatePath('/dashboard/settings');
    revalidatePath('/dashboard/devices');
    return { success: true, lateCutoff: normalized };
  } catch (e: any) {
    return { error: e?.message || 'Failed to save' };
  }
}

export async function updateCooldownAction(formData: FormData) {
  const rawCooldown = (formData.get('cooldown') as string)?.trim() || '';
  const rawOnce = (formData.get('oncePerDay') as string)?.trim() || '';
  let cooldown = Number(rawCooldown);
  if (!Number.isFinite(cooldown)) return { error: 'Invalid cooldown seconds' };
  cooldown = Math.trunc(Math.max(0, Math.min(3600, cooldown)));
  const oncePerDay = rawOnce === 'true' || rawOnce === '1' || rawOnce === 'on';
  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, attendance_cooldown_seconds: cooldown, attendance_once_per_day: oncePerDay };
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };
    revalidatePath('/dashboard/settings');
    return { success: true, message: `Saved! Cooldown ${cooldown}s, once/day ${oncePerDay ? 'ON' : 'OFF'}.` };
  } catch (e: any) {
    return { error: e?.message || 'Failed to save' };
  }
}

export async function updateSwitchoverAction(formData: FormData) {
  const raw = (formData.get('switchover') as string)?.trim() || '';
  const normalized = normalizeSwitchover(raw);
  if (!normalized) return { error: 'Invalid time. Use HH:MM (00:00-23:59), e.g. 13:00' };
  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, afternoon_switchover_time: normalized };
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };
    // also upsert school_settings if exists (best effort)
    try {
      const { data: existing } = await admin.from('school_settings').select('school_id').eq('school_id', schoolId).maybeSingle();
      if (existing) await admin.from('school_settings').update({ afternoon_switchover_time: normalized }).eq('school_id', schoolId);
      else await admin.from('school_settings').insert({ school_id: schoolId, afternoon_switchover_time: normalized });
    } catch {}
    revalidatePath('/dashboard/settings');
    return { success: true, message: `Saved! Switchover ${normalized} — before = check-in, after = check-out.` };
  } catch (e: any) { return { error: e?.message || 'Failed to save' }; }
}

export async function updateHostelModeAction(formData: FormData) {
  const raw = (formData.get('isHostel') as string)?.trim() || '';
  const isHostel = raw === 'true' || raw === '1' || raw === 'on';
  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, is_hostel: isHostel };
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };
    revalidatePath('/dashboard/settings');
    revalidatePath('/dashboard');
    return { success: true, message: isHostel ? 'Switched to Hostel mode — rooms/residents/wardens.' : 'Switched to School mode — classes/students/teachers.' };
  } catch (e: any) { return { error: e?.message || 'Failed to save' }; }
}

export async function updateSmsWindowsAction(formData: FormData) {
  const get = (k: string) => (formData.get(k) as string)?.trim() || '';
  const cis = normalizeSwitchover(get('smsCheckInStart'));
  const cie = normalizeSwitchover(get('smsCheckInEnd'));
  const cos = normalizeSwitchover(get('smsCheckOutStart'));
  const coe = normalizeSwitchover(get('smsCheckOutEnd'));
  const restrictRaw = get('restrictSmsWindows');
  if (!cis || !cie || !cos || !coe) return { error: 'All 4 SMS window times must be valid HH:MM.' };
  const toMins = (t: string) => { const [h,m]=t.split(':').map(Number); return h*60+m; };
  if (toMins(cis) >= toMins(cie)) return { error: 'Check-in start must be before end.' };
  if (toMins(cos) >= toMins(coe)) return { error: 'Check-out start must be before end.' };
  const restrict = restrictRaw === 'true' || restrictRaw === '1' || restrictRaw === 'on';
  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, sms_check_in_start: cis, sms_check_in_end: cie, sms_check_out_start: cos, sms_check_out_end: coe, restrict_sms_windows: restrict };
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };
    try {
      const { data: existing } = await admin.from('school_settings').select('school_id').eq('school_id', schoolId).maybeSingle();
      const row: any = { check_in_sms_start: cis, check_in_sms_end: cie, check_out_sms_start: cos, check_out_sms_end: coe, restrict_sms_windows: restrict };
      if (existing) await admin.from('school_settings').update(row).eq('school_id', schoolId);
      else await admin.from('school_settings').insert({ school_id: schoolId, ...row });
    } catch {}
    revalidatePath('/dashboard/settings');
    return { success: true, message: `Saved! SMS windows: in ${cis}-${cie}, out ${cos}-${coe} ${restrict ? '(restricted)' : '(always send)'}.` };
  } catch (e: any) { return { error: e?.message || 'Failed to save' }; }
}

export async function updateSmsEnabledAction(formData: FormData) {
  const raw = (formData.get('smsEnabled') as string)?.trim() || '';
  const enabled = raw === 'true' || raw === '1' || raw === 'on';
  try {
    const { schoolId } = await requireSchoolAdmin();
    const supabase = await createClient();
    const { data: current } = await supabase.from('schools').select('settings').eq('id', schoolId).maybeSingle();
    const prev = (current as any)?.settings || {};
    const nextSettings = { ...prev, sms_enabled: enabled };
    const admin = createAdminClient();
    const { error } = await admin.from('schools').update({ settings: nextSettings }).eq('id', schoolId);
    if (error) return { error: error.message };
    try {
      const { data: existing } = await admin.from('school_settings').select('school_id').eq('school_id', schoolId).maybeSingle();
      if (existing) await admin.from('school_settings').update({ sms_enabled: enabled }).eq('school_id', schoolId);
      else await admin.from('school_settings').insert({ school_id: schoolId, sms_enabled: enabled });
    } catch {}
    revalidatePath('/dashboard/settings');
    return { success: true, message: enabled ? 'SMS ON — parents will get arrival/departure messages.' : 'SMS OFF — app only, no messages sent (no charge).' };
  } catch (e: any) { return { error: e?.message || 'Failed to save' }; }
}
