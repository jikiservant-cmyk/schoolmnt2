import { createClient } from '@/utils/supabase/server';
import { parseLateCutoff, parseAttendanceCooldown, parseAttendanceOncePerDay } from '@/lib/school-settings';
import SettingsForm from './SettingsForm';
import Link from 'next/link';
import { ArrowLeft, Settings } from 'lucide-react';

export default async function SettingsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: schoolId } = await supabase.rpc('auth_school_id');
  if (!schoolId) return <div>School context not found.</div>;

  const { data: school } = await supabase.from('schools').select('id, name, settings').eq('id', schoolId).maybeSingle();
  const cutoff = parseLateCutoff((school as any)?.settings);
  const cooldown = parseAttendanceCooldown((school as any)?.settings);
  const oncePerDay = parseAttendanceOncePerDay((school as any)?.settings);

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex justify-between items-center pb-3 border-b border-meridian-border">
        <div>
          <h1 className="font-serif text-2xl font-medium text-meridian-text-1 flex items-center gap-2">
            <Settings className="w-6 h-6 text-meridian-gold" />
            School Settings
          </h1>
          <p className="text-xs font-mono uppercase tracking-widest text-meridian-text-3 mt-1">{school?.name || 'Your school'}</p>
        </div>
        <Link href="/dashboard" className="inline-flex items-center gap-1.5 text-xs font-mono uppercase text-meridian-text-2 hover:text-meridian-gold">
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Overview
        </Link>
      </div>

      <div className="bg-meridian-panel border border-meridian-border rounded-2xl p-6">
        <h2 className="font-medium text-meridian-text-1">Attendance</h2>
        <p className="text-xs font-mono text-meridian-text-3 mt-1 mb-4">Every school sets its own rules — late cutoff + double-tap guard.</p>
        <SettingsForm initialLateCutoff={cutoff.label} initialCooldown={cooldown} initialOncePerDay={oncePerDay} schoolName={school?.name || 'your school'} />
      </div>

      <div className="text-[11px] font-mono text-meridian-text-3">
        Tip: You can still set a different cutoff per device in <Link href="/dashboard/devices" className="text-meridian-gold underline">Devices → Register Terminal</Link>. That per-device value wins; this is just the school default.
      </div>
    </div>
  );
}
