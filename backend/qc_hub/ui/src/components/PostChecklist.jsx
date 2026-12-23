import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { Alert, Icon, Spinner } from "./ui";
import { ChecklistOnly } from "./ConsolidatedBuilder";
import ChecklistTracker from "./ChecklistTracker";

/** Status of the Checklist stage for a run, from the consolidated runs list. */
function checklistState(item) {
  if (!item.standard_al) return { label: "Waiting for RAW Excel", tone: "bg-slate-100 text-slate-600", dot: "bg-slate-400" };
  if (item.submitted) return { label: "Submitted", tone: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" };
  if (item.all_complete) return { label: "Ready to check", tone: "bg-brand-50 text-brand-700", dot: "bg-brand-500" };
  return { label: `${item.done_count || 0} of ${item.total_count || 6} stages done`, tone: "bg-amber-50 text-amber-700", dot: "bg-amber-500" };
}

/** Post-processing → Checklist: pick a run, see only its Checklist stage (step 8 of Build QC info). */
export default function PostChecklist({ refreshKey }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");
  const [run, setRun] = useState(null);
  const [mode, setMode] = useState("checklist"); // checklist | tracker (the Checklist tracker has its own run list)
  const [actionsSlot, setActionsSlot] = useState(null); // run header's right side: the Checklist's Edit / Download buttons
  // Unsaved Checklist edits: ask before going back to the run list.
  const dirty = useRef(false);
  const onDirty = useCallback((d) => { dirty.current = d; }, []);
  const back = () => {
    if (dirty.current && !window.confirm("You have unsaved Checklist changes. Leave and discard them?")) return;
    dirty.current = false;
    setRun(null);
  };

  useEffect(() => {
    api.consolidatedRuns().then((r) => { setItems(r); setError(null); }).catch((e) => setError(e.message));
  }, [refreshKey, run]);

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (items || []).filter((i) => !t || String(i.run_number).toLowerCase().includes(t));
  }, [items, q]);

  if (run) {
    return (
      <section className="card overflow-hidden" data-compact-hero>
        <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-3">
          <button className="btn-ghost py-1.5 px-3 text-xs" onClick={back}>
            <Icon name="arrowLeft" size={14} /> All runs
          </button>
          <div className="min-w-0 mr-auto">
            <h2 className="text-lg font-bold text-slate-900 leading-tight">Checklist <span className="font-mono text-brand-700">· {run}</span></h2>
            <p className="text-xs text-slate-500">Checklist sheet of the generated workbook, built from the QC stages.</p>
          </div>
          <div ref={setActionsSlot} className="flex flex-wrap items-center gap-2" />
        </header>
        <div className="p-4 sm:p-6"><ChecklistOnly runNumber={run} onDirty={onDirty} actionsSlot={actionsSlot} /></div>
      </section>
    );
  }

  const modes = (
    <div role="tablist" aria-label="Checklist options" className="inline-flex gap-1 rounded-xl bg-slate-100 p-1 ring-1 ring-slate-200">
      {[["checklist", "Checklist", "table"], ["tracker", "Checklist tracker", "listChecks"]].map(([id, label, icon]) => (
        <button key={id} type="button" role="tab" aria-selected={mode === id} onClick={() => setMode(id)}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-semibold transition-colors ${mode === id ? "bg-white text-brand-800 shadow-sm ring-1 ring-slate-200" : "text-slate-600 hover:text-brand-800"}`}>
          <Icon name={icon} size={15} className={mode === id ? "text-brand-600" : "text-slate-400"} />{label}
        </button>
      ))}
    </div>
  );

  if (mode === "tracker") {
    return <div className="space-y-4">{modes}<ChecklistTracker refreshKey={refreshKey} /></div>;
  }

  return (
    <div className="space-y-4">
    {modes}
    <section className="card overflow-hidden">
      <header className="p-4 sm:p-5 flex flex-wrap items-center gap-3 border-b border-slate-200">
        <div className="flex-1 min-w-[10rem]">
          <p className="text-sm text-slate-600">
            {items ? <><span className="font-bold text-slate-900 tabular-nums">{items.length}</span> run{items.length === 1 ? "" : "s"} · </> : null}
            Checklist stage of each run's Build QC info
          </p>
        </div>
        <div className="relative w-full sm:w-60">
          <Icon name="search" size={15} className="absolute left-3 top-3 text-slate-400" />
          <input className="field pl-9" placeholder="Search run number…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </header>
      {error && <div className="p-5"><Alert kind="error">{error}</Alert></div>}
      {!items && !error && <div className="py-10 flex justify-center"><Spinner /></div>}
      {items && matches.length === 0 && (
        <p className="px-5 py-10 text-center text-sm text-slate-500">{items.length ? "No runs match that." : "No runs yet."}</p>
      )}
      {matches.length > 0 && (
        <ul className="divide-y divide-slate-200 max-h-[70vh] overflow-auto">
          {matches.map((item) => {
            const s = checklistState(item);
            return (
              <li key={item.run_number}>
                <button onClick={() => setRun(item.run_number)}
                  className="w-full text-left px-4 sm:px-5 py-3.5 min-h-[48px] hover:bg-brand-50/50 focus:bg-brand-50/50 focus:outline-none transition-colors flex items-center gap-3">
                  <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-brand-50 text-brand-700"><Icon name="table" size={17} /></span>
                  <span className="font-mono font-bold text-sm flex-1 truncate">{item.run_number}</span>
                  <span className="text-xs text-slate-500 hidden sm:block">{item.standard_al ? `${item.standard_al.sample_count} samples` : ""}</span>
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${s.tone}`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${s.dot}`} />{s.label}
                  </span>
                  <Icon name="chevronRight" size={15} className="text-slate-300 shrink-0" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
    </div>
  );
}
