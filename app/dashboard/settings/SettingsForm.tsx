'use client';

import { useState, useTransition } from 'react';
import { Clock, Save, CheckCircle2, AlertCircle } from 'lucide-react';
import { updateLateCutoffAction } from './actions';
import { useRouter } from 'next/navigation';

export default function SettingsForm({ initialLateCutoff, schoolName }: { initialLateCutoff: string; schoolName: string }) {
  const router = useRouter();
  const [lateCutoff, setLateCutoff] = useState(initialLateCutoff);
  const [msg, setMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleSubmit = (e: React.FormEvent) => {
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

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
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
          <input
            id="lateCutoff"
            type="time"
            value={lateCutoff}
            onChange={(e) => setLateCutoff(e.target.value)}
            className="px-3 py-2 bg-white border border-meridian-border rounded-lg text-sm font-mono text-meridian-text-1 focus:outline-none focus:ring-1 focus:ring-meridian-gold"
          />
        </div>
        <button
          type="submit"
          disabled={isPending}
          className="inline-flex items-center gap-2 px-4 py-2 bg-meridian-gold hover:bg-meridian-gold-dim text-white rounded-lg text-xs font-mono font-semibold transition disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" />
          {isPending ? 'Saving…' : 'Save cutoff'}
        </button>
      </div>

      {msg && (
        <div className={`flex items-center gap-2 p-3 rounded-lg border text-xs font-mono ${msg.isError ? 'bg-rose-50 border-rose-200 text-rose-800' : 'bg-emerald-50 border-emerald-200 text-emerald-800'}`}>
          {msg.isError ? <AlertCircle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
          <span>{msg.text}</span>
        </div>
      )}

      <div className="text-[11px] font-mono text-meridian-text-3 border-t border-meridian-border/50 pt-3">
        Current: <strong className="text-meridian-text-1">{initialLateCutoff}</strong> EAT • Devices without their own cutoff fall back to this. Change takes effect on next clock-in.
      </div>
    </form>
  );
}
