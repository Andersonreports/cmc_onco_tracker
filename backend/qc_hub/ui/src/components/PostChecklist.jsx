import { useCallback, useRef, useState } from "react";
import { Icon } from "./ui";
import { ChecklistOnly } from "./ConsolidatedBuilder";
import ChecklistDashboard, { NO_FILTERS } from "./ChecklistDashboard";
import { TrackerRun } from "./ChecklistTracker";
import { AssignButton } from "./ChecklistDialogs";

/** Post-processing → Checklist: every run and sample with its tracker details → a run's Checklist sheet (its samples
 *  with PASS / FAIL) → one sample's checklist form, or the run's fill-in table (Excel upload for missing columns). */
export default function PostChecklist({ refreshKey }) {
  const [run, setRun] = useState(null);
  const [step, setStep] = useState("sheet"); // sheet | form | fill
  const [sample, setSample] = useState(null);
  const [filters, setFilters] = useState(NO_FILTERS); // kept while a run is open
  const [stamp, setStamp] = useState(0); // bumped on the way back, so the cards show what was just saved
  const [actionsSlot, setActionsSlot] = useState(null); // run header's right side: the Checklist's Edit / Download buttons

  // Unsaved Checklist edits: ask before leaving the sheet.
  const dirty = useRef(false);
  const onDirty = useCallback((d) => { dirty.current = d; }, []);
  const leaveSheet = () => {
    if (dirty.current && !window.confirm("You have unsaved Checklist changes. Leave and discard them?")) return false;
    dirty.current = false;
    return true;
  };
  const toRuns = () => { if (leaveSheet()) { setRun(null); setStamp((n) => n + 1); } };
  const go = (next, sid = null) => { if (leaveSheet()) { setSample(sid); setStep(next); } };

  if (!run) {
    return <ChecklistDashboard refreshKey={`${refreshKey}:${stamp}`} filters={filters} setFilters={setFilters} onOpen={(r, sid = null) => { setRun(r); setSample(sid); setStep(sid ? "form" : "sheet"); }} />;
  }

  if (step !== "sheet") {
    return <TrackerRun key={`${run}:${step}:${sample}`} runNumber={run} tab0={step === "form" ? "automation" : "tracker"} sample0={sample} backLabel={`Checklist · ${run}`}
      onBack={() => setStep("sheet")} />;
  }

  return (
    <section className="card overflow-hidden" data-compact-hero>
      <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-3">
        <button className="btn-ghost py-1.5 px-3 text-xs" onClick={toRuns}>
          <Icon name="arrowLeft" size={14} /> All runs
        </button>
        <div className="min-w-0 mr-auto">
          <h2 className="text-lg font-bold text-slate-900 leading-tight">Checklist <span className="font-mono text-brand-700">· {run}</span></h2>
          <p className="text-xs text-slate-500">Click a sample to open its checklist form.</p>
        </div>
        <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => go("fill")} title="Upload an Excel for the missing columns, or type the names and dates, for every sample">
          <Icon name="listChecks" size={14} /> Fill missing details
        </button>
        <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => go("form")} title="The auto-filled checklist form of each sample: preview it and download it as PDF">
          <Icon name="file" size={14} /> Checklist forms
        </button>
        <AssignButton runNumber={run} />
        <div ref={setActionsSlot} className="flex flex-wrap items-center gap-2" />
      </header>
      <div className="p-4 sm:p-6"><ChecklistOnly runNumber={run} onDirty={onDirty} actionsSlot={actionsSlot} onOpenSample={(sid) => go("form", sid)} /></div>
    </section>
  );
}
