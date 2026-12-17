'use client';

import { useState, useTransition } from 'react';
import { Clock, Save, CheckCircle2, AlertCircle, Timer, ArrowLeftRight, MessageSquare, Home, BellOff, Bell } from 'lucide-react';
import { updateLateCutoffAction } from './actions';
import { useRouter } from 'next/navigation';

async function updateCooldownAction(fd: FormData) {
  const { updateCooldownAction } = await import('./actions');
  return (updateCooldownAction as any)(fd);
}

export default function SettingsForm({
  initialLateCutoff,
  initialCooldown,
  initialOncePerDay,
  initialSwitchover,
  initialSmsWindows,
  initialRestrictSms,
  initialIsHostel,
  initialSmsEnabled,
  schoolName,
}: {
  initialLateCutoff: string;
  initialCooldown: number;
  initialOncePerDay: boolean;
  initialSwitchover: string;
  initialSmsWindows: { checkInStart: string; checkInEnd: string; checkOutStart: string; checkOutEnd: string };
  initialRestrictSms: boolean;
  initialIsHostel: boolean;
  initialSmsEnabled: boolean;
  schoolName: string;
}) {
  const router = useRouter();
  const [lateCutoff, setLateCutoff] = useState(initialLateCutoff);
  const [cooldown, setCooldown] = useState(String(initialCooldown));
  const [oncePerDay, setOncePerDay] = useState(initialOncePerDay);
  const [switchover, setSwitchover] = useState(initialSwitchover);
  const [smsInStart, setSmsInStart] = useState(initialSmsWindows.checkInStart);
  const [smsInEnd, setSmsInEnd] = useState(initialSmsWindows.checkInEnd);
  const [smsOutStart, setSmsOutStart] = useState(initialSmsWindows.checkOutStart);
  const [smsOutEnd, setSmsOutEnd] = useState(initialSmsWindows.checkOutEnd);
  const [restrictSms, setRestrictSms] = useState(initialRestrictSms);
  const [isHostel, setIsHostel] = useState(initialIsHostel);
  const [smsEnabled, setSmsEnabled] = useState(initialSmsEnabled);
  const [msg, setMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleLateCutoff = (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const fd = new FormData();
    fd.set('lateCutoff', lateCutoff);
    startTransition(async () => {
      const res = await updateLateCutoffAction(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else {
        setMsg({ text: `Saved! Late cutoff is now ${ (res as any).lateCutoff } for ${schoolName}.` });
        router.refresh();
      }
    });
  };

  const handleCooldown = (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const fd = new FormData();
    fd.set('cooldown', cooldown);
    fd.set('oncePerDay', oncePerDay ? 'true' : 'false');
    startTransition(async () => {
      const mod = await import('./actions');
      const fn = (mod as any).updateCooldownAction;
      if (!fn) { setMsg({ text: 'Save not wired — refresh', isError: true }); return; }
      const res = await fn(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else {
        setMsg({ text: (res as any).message || 'Saved!' });
        router.refresh();
      }
    });
  };

  const handleSwitchover = (e: React.FormEvent) => {
    e.preventDefault(); setMsg(null);
    const fd = new FormData(); fd.set('switchover', switchover);
    startTransition(async () => {
      const mod = await import('./actions'); const fn = (mod as any).updateSwitchoverAction;
      const res = await fn(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else { setMsg({ text: (res as any).message }); router.refresh(); }
    });
  };

  const handleHostelMode = (e: React.FormEvent) => {
    e.preventDefault(); setMsg(null);
    const fd = new FormData(); fd.set('isHostel', isHostel ? 'true' : 'false');
    startTransition(async () => {
      const mod = await import('./actions'); const fn = (mod as any).updateHostelModeAction;
      const res = await fn(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else { setMsg({ text: (res as any).message }); router.refresh(); }
    });
  };

  const handleSmsEnabled = (e: React.FormEvent) => {
    e.preventDefault(); setMsg(null);
    const fd = new FormData(); fd.set('smsEnabled', smsEnabled ? 'true' : 'false');
    startTransition(async () => {
      const mod = await import('./actions'); const fn = (mod as any).updateSmsEnabledAction;
      const res = await fn(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else { setMsg({ text: (res as any).message }); router.refresh(); }
    });
  };

  const handleSmsWindows = (e: React.FormEvent) => {
    e.preventDefault(); setMsg(null);
    const fd = new FormData();
    fd.set('smsCheckInStart', smsInStart); fd.set('smsCheckInEnd', smsInEnd);
    fd.set('smsCheckOutStart', smsOutStart); fd.set('smsCheckOutEnd', smsOutEnd);
    fd.set('restrictSmsWindows', restrictSms ? 'true' : 'false');
    startTransition(async () => {
      const mod = await import('./actions'); const fn = (mod as any).updateSmsWindowsAction;
      const res = await fn(fd);
      if ((res as any)?.error) setMsg({ text: (res as any).error, isError: true });
      else { setMsg({ text: (res as any).message }); router.refresh(); }
    });
  };

  return (
    <div className="space-y-6">
      <form onSubmit={handleHostelMode} className="space-y-3 p-4 bg-white border border-meridian-border rounded-xl">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-meridian-text-2">
          <Home className="w-3.5 h-3.5 text-meridian-gold" />
          Hostel Mode
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          Schools use <strong className="text-meridian-text-1">Classes / Students / Teachers</strong>. Hostels use <strong className="text-meridian-text-1">Blocks / Rooms / Residents / Wardens</strong>. Same DB, just re-labeled — no data loss, toggle anytime.
        </p>
        <label className="flex items-center gap-2 text-xs font-mono text-meridian-text-2 bg-meridian-panel border border-meridian-border px-3 py-2 rounded-lg cursor-pointer w-fit">
          <input type="checkbox" checked={isHostel} onChange={(e) => setIsHostel(e.target.checked)} className="w-4 h-4" />
          This is a Hostel (not a day school)
        </label>
        <div className="flex items-center gap-3">
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />{isPending ? 'Saving…' : 'Save mode'}
          </button>
          <span className="text-[11px] font-mono text-meridian-text-3">Current: <strong className="text-meridian-text-1">{initialIsHostel ? 'Hostel' : 'School'}</strong> • Gate windows e.g. 06:00-09:00 gate-out, 18:00-23:00 gate-in for hostels.</span>
        </div>
      </form>

      <form onSubmit={handleSmsEnabled} className="space-y-3 p-4 bg-amber-50/60 border border-amber-200 rounded-xl">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-amber-800">
          {smsEnabled ? <Bell className="w-3.5 h-3.5 text-amber-600" /> : <BellOff className="w-3.5 h-3.5 text-amber-600" />}
          SMS Messages — App Only or App + SMS?
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          <strong className="text-meridian-text-1">ON</strong> = attendance logs + SMS to parents (costs per SMS). <strong className="text-meridian-text-1">OFF</strong> = logs only in app, no queue, no charge. Hostels often want OFF for gate, schools ON.
        </p>
        <label className="flex items-center gap-2 text-xs font-mono text-meridian-text-2 bg-white border border-meridian-border px-3 py-2 rounded-lg cursor-pointer w-fit">
          <input type="checkbox" checked={smsEnabled} onChange={(e) => setSmsEnabled(e.target.checked)} className="w-4 h-4" />
          Send SMS to parents
        </label>
        <div className="flex items-center gap-3">
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />{isPending ? 'Saving…' : smsEnabled ? 'Keep SMS ON' : 'Turn SMS OFF'}
          </button>
          <span className="text-[11px] font-mono text-meridian-text-3">Current: <strong className={smsEnabled ? 'text-emerald-700' : 'text-amber-700'}>{initialSmsEnabled ? 'App + SMS' : 'App only'}</strong> • No code change, just this toggle.</span>
        </div>
      </form>

      <form onSubmit={handleLateCutoff} className="space-y-4">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-meridian-text-2">
          <Clock className="w-3.5 h-3.5 text-meridian-gold" />
          Late Arrival Cutoff
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          School-wide default. Each device can still override it. Pupils who clock <strong className="text-meridian-text-1">after this time</strong> are marked <span className="text-amber-600 font-semibold">Late</span>, before it <span className="text-emerald-600 font-semibold">Present</span>.
        </p>
        <div className="flex items-end gap-3">
          <div className="space-y-1.5">
            <label htmlFor="lateCutoff" className="text-xs font-mono text-meridian-text-2">Cutoff time (EAT)</label>
            <input id="lateCutoff" type="time" value={lateCutoff} onChange={(e) => setLateCutoff(e.target.value)} className="px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono text-meridian-text-1 focus:outline-none focus:ring-1 focus:ring-meridian-gold" />
          </div>
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />
            {isPending ? 'Saving…' : 'Save cutoff'}
          </button>
        </div>
        <div className="text-[11px] font-mono text-meridian-text-3 border-t border-meridian-border/50 pt-3">
          Current: <strong className="text-meridian-text-1">{initialLateCutoff}</strong> EAT • Devices without their own cutoff fall back to this.
        </div>
      </form>

      <form onSubmit={handleCooldown} className="space-y-3 pt-6 border-t border-meridian-border/60">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-meridian-text-2">
          <Timer className="w-3.5 h-3.5 text-meridian-gold" />
          Double-Tap Protection — what happens when someone thumbs twice/thrice?
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          Accidental double/triple touches on the biometric reader used to create 2–3 logs. <strong className="text-meridian-text-1">Cooldown {`(${cooldown}s)`} </strong> ignores repeats within N seconds; <strong className="text-meridian-text-1">“once per day”</strong> allows max one check-in + one check-out per person per day. Kiosk + manual register have same guards.
        </p>
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Cooldown (seconds)</label>
            <select value={cooldown} onChange={(e) => setCooldown(e.target.value)} className="px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono text-meridian-text-1">
              <option value="0">0 — off</option>
              <option value="60">60s (1 min)</option>
              <option value="120">120s (2 min) — recommended</option>
              <option value="300">300s (5 min)</option>
              <option value="600">600s (10 min)</option>
            </select>
          </div>
          <label className="flex items-center gap-2 text-xs font-mono text-meridian-text-2 bg-white border border-meridian-border px-3 py-2 rounded-lg cursor-pointer">
            <input type="checkbox" checked={oncePerDay} onChange={(e) => setOncePerDay(e.target.checked)} className="w-4 h-4" />
            One per day per type
          </label>
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />
            {isPending ? 'Saving…' : 'Save guard'}
          </button>
        </div>
        <div className="text-[11px] font-mono text-meridian-text-3">Current: cooldown <strong className="text-meridian-text-1">{initialCooldown}s</strong> • once/day <strong className="text-meridian-text-1">{initialOncePerDay ? 'ON' : 'OFF'}</strong>. Thumb at 08:00:00 → 08:00:30 in same window → blocked. Manual register also dedupes same-day same type.</div>
      </form>

      <form onSubmit={handleSwitchover} className="space-y-3 pt-6 border-t border-meridian-border/60">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-meridian-text-2">
          <ArrowLeftRight className="w-3.5 h-3.5 text-meridian-gold" />
          Morning → Evening Switchover
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          Before this time thumb = <strong className="text-meridian-text-1">check-in</strong>, after = <strong className="text-meridian-text-1">check-out</strong>. Flexible per school (boarding schools use 12:00, day schools 13:30). DB trigger <code>school.set_attendance_daily_slot</code> uses same value. Timezone fixed Africa/Kampala.
        </p>
        <div className="flex items-end gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Switchover (EAT)</label>
            <input type="time" value={switchover} onChange={(e) => setSwitchover(e.target.value)} className="px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono text-meridian-text-1" />
          </div>
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />{isPending ? 'Saving…' : 'Save switchover'}
          </button>
        </div>
        <div className="text-[11px] font-mono text-meridian-text-3">Current: <strong className="text-meridian-text-1">{initialSwitchover}</strong> EAT • e.g. 13:00 means 12:59 check-in, 13:00 check-out.</div>
      </form>

      <form onSubmit={handleSmsWindows} className="space-y-3 pt-6 border-t border-meridian-border/60">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-meridian-text-2">
          <MessageSquare className="w-3.5 h-3.5 text-meridian-gold" />
          Parent SMS Windows
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          Only send arrival/departure SMS inside these windows (saves cost, avoids night noise). Was hard-coded 05:00-09:00 / 16:00-22:00 — now per-school. Turn off “restrict” to always send.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Check-in start</label>
            <input type="time" value={smsInStart} onChange={(e) => setSmsInStart(e.target.value)} className="w-full px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono" />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Check-in end</label>
            <input type="time" value={smsInEnd} onChange={(e) => setSmsInEnd(e.target.value)} className="w-full px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono" />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Check-out start</label>
            <input type="time" value={smsOutStart} onChange={(e) => setSmsOutStart(e.target.value)} className="w-full px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono" />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-mono text-meridian-text-2">Check-out end</label>
            <input type="time" value={smsOutEnd} onChange={(e) => setSmsOutEnd(e.target.value)} className="w-full px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono" />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-mono text-meridian-text-2 bg-white border border-meridian-border px-3 py-2 rounded-lg cursor-pointer">
            <input type="checkbox" checked={restrictSms} onChange={(e) => setRestrictSms(e.target.checked)} className="w-4 h-4" />
            Restrict to window (off = always send)
          </label>
          <button type="submit" disabled={isPending} className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50">
            <Save className="w-3.5 h-3.5" />{isPending ? 'Saving…' : 'Save SMS windows'}
          </button>
        </div>
        <div className="text-[11px] font-mono text-meridian-text-3">Current: in <strong className="text-meridian-text-1">{initialSmsWindows.checkInStart}–{initialSmsWindows.checkInEnd}</strong> • out <strong className="text-meridian-text-1">{initialSmsWindows.checkOutStart}–{initialSmsWindows.checkOutEnd}</strong> • {initialRestrictSms ? 'restricted (outside window = log but no SMS)' : 'always send (ignore window)'}.</div>
      </form>

      {msg && (
        <div className={`flex items-center gap-2 p-3 rounded-lg border text-xs font-mono ${msg.isError ? 'bg-rose-50 border-rose-200 text-rose-800' : 'bg-emerald-50 border-emerald-200 text-emerald-800'}`}>
          {msg.isError ? <AlertCircle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
          <span>{msg.text}</span>
        </div>
      )}
    </div>
  );
}
