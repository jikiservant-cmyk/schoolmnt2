'use client';

import { useState, useTransition } from 'react';
import { Clock, Save, CheckCircle2, AlertCircle, Timer } from 'lucide-react';
import { updateLateCutoffAction } from './actions';
import { useRouter } from 'next/navigation';

async function updateCooldownAction(fd: FormData) {
  const { updateCooldownAction } = await import('./actions');
  return (updateCooldownAction as any)(fd);
}

export default function SettingsForm({ initialLateCutoff, initialCooldown, initialOncePerDay, schoolName }: { initialLateCutoff: string; initialCooldown: number; initialOncePerDay: boolean; schoolName: string }) {
  const router = useRouter();
  const [lateCutoff, setLateCutoff] = useState(initialLateCutoff);
  const [cooldown, setCooldown] = useState(String(initialCooldown));
  const [oncePerDay, setOncePerDay] = useState(initialOncePerDay);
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

  return (
    <div className="space-y-6">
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
          Double-Tap Protection
        </div>
        <p className="text-xs text-meridian-text-3 font-mono leading-relaxed">
          Accidental double/triple touches on the biometric reader used to create 2–3 logs. Cooldown ignores repeats within <strong className="text-meridian-text-1">N seconds</strong>; “once per day” allows one check-in + one check-out per person per day max.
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
        <div className="text-[11px] font-mono text-meridian-text-3">Current: cooldown <strong className="text-meridian-text-1">{initialCooldown}s</strong> • once/day <strong className="text-meridian-text-1">{initialOncePerDay ? 'ON' : 'OFF'}</strong>. Applies to biometric + kiosk. Manual class register already has per-day guard.</div>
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
