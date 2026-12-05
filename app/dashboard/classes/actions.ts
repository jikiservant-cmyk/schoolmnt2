'use server';

import { createClient } from '@/utils/supabase/server';
import { requireSchoolAdmin } from '@/lib/auth-guard';
import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/utils/supabase/admin';
import { getOwnedPerson, isUuid } from '@/lib/tenant';

export async function addClassAction(formData: FormData) {
  const supabase = await createClient();
  const name = formData.get('name') as string;
  const teacherId = formData.get('teacherId') as string || null;

  if (!name) {
    return { error: 'Class name is required.' };
  }

  const trimmedName = name.trim();
  const firstChar = trimmedName.charAt(0);
  if (firstChar === 'p' || firstChar === 's') {
    return { error: 'Class names starting with P or S must have their first letter capitalized (e.g., P3 or S4).' };
  }

  try {
    const { supabase, schoolId } = await requireSchoolAdmin();

    if (trimmedName.length < 1 || trimmedName.length > 60) {
      return { error: 'Class name must be between 1 and 60 characters.' };
    }

    // MULTI-TENANT: the class teacher must be an active teacher in this school.
    if (teacherId) {
      const teacher = await getOwnedPerson(createAdminClient(), schoolId, teacherId, ['teacher']);
      if (!teacher) {
        return { error: 'Selected teacher was not found in your school.' };
      }
    }


    // Find the current active academic year for this school
    let { data: activeYear } = await supabase
      .from('academic_years')
      .select('id')
      .eq('school_id', schoolId)
      .eq('is_current', true)
      .maybeSingle();

    let yearId = activeYear?.id;

    if (!yearId) {
      // Seamlessly bootstrap a current term if none exists
      const { data: newYear, error: yearErr } = await supabase
        .from('academic_years')
        .insert({
          school_id: schoolId,
          name: 'Academic Year 2026',
          is_current: true
        })
        .select('id')
        .single();

      if (yearErr) {
        return { error: `Failed to initialize academic year: ${yearErr.message}` };
      }
      yearId = newYear.id;
    }

    // Insert class record
    const { error: insertErr } = await supabase
      .from('classes')
      .insert({
        school_id: schoolId,
        academic_year_id: yearId,
        name: name.trim(),
        teacher_id: teacherId || null
      });

    if (insertErr) {
      if (insertErr.code === '23505') {
        return { error: `A class named "${name}" already exists in the current academic term.` };
      }
      return { error: insertErr.message };
    }

    revalidatePath('/dashboard/classes');
    return { success: true };
  } catch (err: any) {
    return { error: err?.message || 'An unexpected error occurred.' };
  }
}

export async function getPromotionPreviewAction(fromClassId: string) {
  try {
    const { schoolId } = await requireSchoolAdmin();
    if (!isUuid(fromClassId)) return { error: 'Invalid class.' };
    const admin = createAdminClient();
    const cls = await admin.from('classes').select('id, name, school_id, academic_year_id').eq('id', fromClassId).eq('school_id', schoolId).maybeSingle();
    if (!cls.data) return { error: 'Class not found in your school.' };
    const { data: students } = await admin.from('people').select('id, full_name, class_id, device_user_id, phone').eq('school_id', schoolId).eq('class_id', fromClassId).eq('role', 'student').eq('is_active', true).order('full_name');
    return { success: true, students: students || [] };
  } catch (err: any) {
    return { error: err?.message || 'Failed to load students.' };
  }
}

export async function promoteStudentsAction(fromClassId: string, toClassId: string, studentIds?: string[]) {
  try {
    const { schoolId, user } = await requireSchoolAdmin();
    if (!isUuid(fromClassId) || !isUuid(toClassId)) return { error: 'Invalid class selection.' };
    if (fromClassId === toClassId) return { error: 'Source and destination must be different.' };
    const admin = createAdminClient();

    // Both classes must belong to same school (tenant guard)
    const [{ data: fromCls }, { data: toCls }] = await Promise.all([
      admin.from('classes').select('id, name, school_id, academic_year_id').eq('id', fromClassId).eq('school_id', schoolId).maybeSingle(),
      admin.from('classes').select('id, name, school_id, academic_year_id').eq('id', toClassId).eq('school_id', schoolId).maybeSingle(),
    ]);
    if (!fromCls) return { error: 'Source class not found in your school.' };
    if (!toCls) return { error: 'Destination class not found in your school.' };

    // Resolve students to promote
    let idsToMove: string[] = [];
    if (studentIds && studentIds.length > 0) {
      if (studentIds.length > 500 || !studentIds.every(isUuid)) return { error: 'Invalid student list.' };
      const uniq = Array.from(new Set(studentIds));
      const { data: owned } = await admin.from('people').select('id, class_id').eq('school_id', schoolId).eq('class_id', fromClassId).eq('role', 'student').in('id', uniq);
      if (!owned || owned.length !== uniq.length) return { error: 'One or more students are not in the source class.' };
      idsToMove = uniq;
    } else {
      const { data: all } = await admin.from('people').select('id').eq('school_id', schoolId).eq('class_id', fromClassId).eq('role', 'student').eq('is_active', true);
      idsToMove = (all || []).map((r: any) => r.id);
      if (idsToMove.length === 0) return { error: 'No active students in source class to promote.' };
    }

    // Preserve history BEFORE mutating class_id
    const historyRows = idsToMove.map((sid) => ({
      school_id: schoolId,
      student_id: sid,
      from_class_id: fromCls.id,
      to_class_id: toCls.id,
      from_class_name: fromCls.name,
      to_class_name: toCls.name,
      from_academic_year_id: fromCls.academic_year_id,
      to_academic_year_id: toCls.academic_year_id,
      promoted_by: user?.id || null,
      note: `Promoted from ${fromCls.name} to ${toCls.name}`,
    }));

    const { error: histErr } = await admin.from('class_promotion_history').insert(historyRows);
    if (histErr) {
      // If history table missing (migration not yet run), continue but warn — data preservation is best-effort
      console.warn('promotion history insert failed (non-blocking):', histErr.message);
    }

    // Move students — attendance_logs.class_id_at_time stays untouched, so history preserved
    const { error: updErr, count } = await admin.from('people').update({ class_id: toCls.id }).eq('school_id', schoolId).eq('class_id', fromClassId).in('id', idsToMove).select('id');
    // Fallback count via idsToMove length if Supabase doesn't return count
    if (updErr) return { error: updErr.message || 'Failed to promote students.' };

    revalidatePath('/dashboard/classes');
    revalidatePath('/dashboard/people');
    revalidatePath('/dashboard');
    return { success: true, moved: idsToMove.length, from: fromCls.name, to: toCls.name };
  } catch (err: any) {
    return { error: err?.message || 'Promotion failed.' };
  }
}
