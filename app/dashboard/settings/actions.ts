'use server';

import { createClient } from '@/utils/supabase/server';
import { createAdminClient } from '@/utils/supabase/admin';
import { requireSchoolAdmin } from '@/lib/auth-guard';
import { revalidatePath } from 'next/cache';
import { normalizeLateCutoff, DEFAULT_LATE_CUTOFF, parseAttendanceCooldown, DEFAULT_ATTENDANCE_COOLDOWN_SECONDS, parseAttendanceOncePerDay } from '@/lib/school-settings';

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
    return { school: data, lateCutoff, cooldown, oncePerDay };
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
