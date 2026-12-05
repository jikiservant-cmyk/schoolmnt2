'use client';

import { useState, useTransition } from 'react';
import { ArrowRight, Users, Check, AlertTriangle, Loader2, X } from 'lucide-react';
import { getPromotionPreviewAction, promoteStudentsAction } from './actions';

interface ClassInfo {
  id: string;
  name: string;
  termName: string;
  studentCount: number;
}

export default function PromoteClassModal({ classes, preselectedId }: { classes: ClassInfo[]; preselectedId?: string }) {
  const [open, setOpen] = useState(false);
  const [fromId, setFromId] = useState(preselectedId || classes[0]?.id || '');
  const [toId, setToId] = useState('');
  const [students, setStudents] = useState<{ id: string; full_name: string }[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectAll, setSelectAll] = useState(true);
  const [msg, setMsg] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  const [loadingStudents, setLoadingStudents] = useState(false);

  const fromClass = classes.find((c) => c.id === fromId);
  const toClass = classes.find((c) => c.id === toId);

  async function loadStudents(classId: string) {
    setLoadingStudents(true);
    setStudents([]);
    setSelectedIds(new Set());
    const res = await getPromotionPreviewAction(classId);
    if ((res as any)?.success) {
      const list = (res as any).students as { id: string; full_name: string }[];
      setStudents(list);
      setSelectedIds(new Set(list.map((s) => s.id)));
      setSelectAll(true);
    }
    setLoadingStudents(false);
  }

  function openModal(sourceId?: string) {
    const fid = sourceId || preselectedId || classes[0]?.id || '';
    setFromId(fid);
    setToId('');
    setMsg(null);
    setOpen(true);
    if (fid) loadStudents(fid);
  }

  function handleFromChange(id: string) {
    setFromId(id);
    setToId('');
    loadStudents(id);
  }

  function toggleSelectAll(checked: boolean) {
    setSelectAll(checked);
    if (checked) setSelectedIds(new Set(students.map((s) => s.id)));
    else setSelectedIds(new Set());
  }

  function toggleOne(id: string) {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
    setSelectAll(next.size === students.length);
  }

  function handlePromote() {
    if (!fromId || !toId) {
      setMsg({ type: 'error', text: 'Select source and destination classes.' });
      return;
    }
    if (fromId === toId) {
      setMsg({ type: 'error', text: 'Source and destination must be different.' });
      return;
    }
    if (selectedIds.size === 0) {
      setMsg({ type: 'error', text: 'Select at least one student to promote.' });
      return;
    }
    setMsg(null);
    startTransition(async () => {
      const res = await promoteStudentsAction(fromId, toId, Array.from(selectedIds));
      if ((res as any)?.error) setMsg({ type: 'error', text: (res as any).error });
      else {
        setMsg({ type: 'success', text: `Promoted ${res.moved} student(s) from ${(res as any).from} → ${(res as any).to}. History preserved.` });
        setTimeout(() => setOpen(false), 1600);
      }
    });
  }

  return (
    <>
      {preselectedId ? (
        <button onClick={() => openModal(preselectedId)} className="text-xs font-medium text-[#007aff] hover:text-[#0062cc] bg-[#edf5ff] px-2.5 py-1 rounded-[8px] transition">
          Promote
        </button>
      ) : (
        <button onClick={() => openModal()} className="h-8 px-3 bg-[#171719] hover:bg-black text-white rounded-[9px] text-xs font-medium flex items-center gap-1.5 transition">
          <ArrowRight className="w-3.5 h-3.5" /> Promote Students
        </button>
      )}

      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-[16px] border border-[#e7e7ea] w-full max-w-[520px] shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#f1f1f4] flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-[#171719] flex items-center gap-2"><Users className="w-4 h-4 text-[#007aff]" /> Promote Students</h3>
                <p className="text-[11px] text-[#85858a] mt-0.5">Move to next class — attendance history & old class preserved</p>
              </div>
              <button onClick={() => setOpen(false)} className="p-1.5 hover:bg-[#f5f5f7] rounded-md"><X className="w-4 h-4 text-[#929297]" /></button>
            </div>

            <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-semibold text-[#171719]">From</label>
                  <select value={fromId} onChange={(e) => handleFromChange(e.target.value)} className="mt-1 w-full h-9 px-2.5 bg-[#fafafa] border border-[#e1e1e5] rounded-[9px] text-xs">
                    {classes.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} — {c.termName} ({c.studentCount})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] font-semibold text-[#171719]">To</label>
                  <select value={toId} onChange={(e) => setToId(e.target.value)} className="mt-1 w-full h-9 px-2.5 bg-white border border-[#e1e1e5] rounded-[9px] text-xs">
                    <option value="">Select destination</option>
                    {classes.filter((c) => c.id !== fromId).map((c) => (
                      <option key={c.id} value={c.id}>{c.name} — {c.termName} ({c.studentCount})</option>
                    ))}
                  </select>
                </div>
              </div>

              {fromClass && toClass && (
                <div className="bg-[#f7f7f9] border border-[#e7e7ea] rounded-[10px] p-3 flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#171719]">{fromClass.name} ({students.length})</span>
                  <ArrowRight className="w-3.5 h-3.5 text-[#929297]" />
                  <span className="font-semibold text-[#007aff]">{toClass.name}</span>
                </div>
              )}

              <div className="bg-[#fffbe6] border border-[#fde68a] rounded-[9px] p-2.5 flex gap-2 text-[11px] leading-relaxed text-[#92400e]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>Preserves everything: old attendance stays under old class via <code className="font-mono bg-white px-1 rounded">class_id_at_time</code>, only current roster moves. History saved to <code className="font-mono">class_promotion_history</code>.</span>
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-semibold text-[#171719]">Students ({loadingStudents ? '...' : `${selectedIds.size}/${students.length} selected`})</label>
                  <label className="flex items-center gap-1.5 text-xs text-[#5e5e63]"><input type="checkbox" checked={selectAll} onChange={(e) => toggleSelectAll(e.target.checked)} /> Select all</label>
                </div>
                <div className="mt-1.5 max-h-[180px] overflow-y-auto border border-[#e7e7ea] rounded-[10px] divide-y divide-[#f1f1f4]">
                  {loadingStudents ? (
                    <div className="p-4 flex items-center justify-center gap-2 text-xs text-[#929297]"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading...</div>
                  ) : students.length === 0 ? (
                    <div className="p-3 text-xs text-[#929297] text-center">No active students in this class</div>
                  ) : (
                    students.map((s) => (
                      <label key={s.id} className="flex items-center gap-2 px-3 py-2 hover:bg-[#fafafa] text-xs">
                        <input type="checkbox" checked={selectedIds.has(s.id)} onChange={() => toggleOne(s.id)} />
                        <span className="font-medium text-[#171719]">{s.full_name}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>

              {msg && (
                <div className={`p-2.5 rounded-[9px] text-xs flex items-center gap-1.5 ${msg.type === 'error' ? 'bg-[#fff0ef] text-[#eb453c] border border-[#fbd1cf]' : 'bg-[#edf9f0] text-[#2da94f] border border-[#d2f4d9]'}`}>
                  {msg.type === 'error' ? <AlertTriangle className="w-3.5 h-3.5" /> : <Check className="w-3.5 h-3.5" />}
                  <span>{msg.text}</span>
                </div>
              )}
            </div>

            <div className="px-5 py-3 bg-[#fafafa] border-t border-[#f1f1f4] flex items-center justify-end gap-2">
              <button onClick={() => setOpen(false)} disabled={isPending} className="h-9 px-3.5 border border-[#e1e1e5] rounded-[9px] text-xs font-medium">Cancel</button>
              <button onClick={handlePromote} disabled={isPending || !fromId || !toId || selectedIds.size === 0} className="h-9 px-4 bg-[#007aff] hover:bg-[#0062cc] disabled:opacity-50 text-white rounded-[9px] text-xs font-medium flex items-center gap-1.5">
                {isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                Promote {selectedIds.size > 0 ? `${selectedIds.size}` : ''} →
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
