import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { STAGE_BY_ID } from "../workflow";
import { Alert, Icon, Spinner } from "./ui";
import { ConsolidatedBuilder, StandardALPanel } from "./ConsolidatedBuilder";

const STAGE_LABELS = [["sample_info", "Sample Info"], ["fastp", "Fastp"], ["checklist", "Gender Info"], ["hs_metrics", "BAM QC - HS"], ["vcf_qc", "VCF QC"], ["review", "Review"]];

/** One run as a full-width row: identity | seven-step progress | action. */
function RunRow({ item, onOpen, onChanged }) {
  const al = item.standard_al;
  const started = item.done_count > 0 || (item.stages && Object.values(item.stages).some((v) => v !== "pending"));
  const allDone = !!item.all_complete;
  const total = item.total_count || 6;

  return (
    <article className="px-5 sm:px-8 py-4 border-b border-brand-200/60 last:border-b-0 hover:bg-brand-100/50 transition-colors">
      <div className="grid gap-4 items-center xl:grid-cols-[minmax(9rem,12rem)_minmax(0,1fr)_auto]">
        <div className="flex items-center gap-4 min-w-0">
          <span className={`w-12 h-12 shrink-0 rounded-full grid place-items-center ${al ? "bg-brand-50 text-brand-700" : "bg-slate-100 text-slate-500"}`}>
            <Icon name="layers" size={20} />
          </span>
          <div className="min-w-0">
            <h3 className="text-lg font-bold font-mono text-slate-900 truncate">{item.run_number}</h3>
            <p className="text-sm text-slate-500">{al ? `${al.sample_count} samples` : "Waiting for the RAW Excel"}</p>
          </div>
        </div>

        {al ? (
          <ol className="grid grid-cols-6 min-w-0">
            {STAGE_LABELS.map(([key, label], i) => {
              const status = item.stages?.[key];
              const done = status === "completed";
              const soon = status === "placeholder";
              return (
                <li key={key} className="relative flex flex-col items-center min-w-0 px-0.5" title={`${i + 1}. ${label}${soon ? " (coming soon)" : done ? " — done" : ""}`}>
                  {/* connector to the next step, running between the circle centres */}
                  {i < STAGE_LABELS.length - 1 && (
                    <span aria-hidden="true" className={`absolute top-[13px] left-[calc(50%+16px)] right-[calc(-50%+16px)] h-0.5 rounded-full ${done ? "bg-emerald-300" : "bg-slate-200"}`} />
                  )}
                  <span className={`relative w-7 h-7 rounded-full text-xs font-bold grid place-items-center ${done ? "bg-emerald-600 text-white" : soon ? "bg-slate-50 border-2 border-dashed border-slate-300 text-slate-400" : status === "in_progress" ? "bg-white border-2 border-brand-500 text-brand-600" : "bg-white border-2 border-slate-300 text-slate-400"}`}>
                    {done ? "✓" : i + 1}
                  </span>
                  <span className={`mt-1 max-w-full truncate text-center text-xs leading-tight ${done ? "font-semibold text-emerald-700" : soon ? "text-slate-400" : "text-slate-600"}`}>{label}</span>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="min-w-0"><StandardALPanel runNumber={item.run_number} role="primary_team" onChanged={onChanged} /></div>
        )}

        {al && (
          <div className="flex items-center gap-3 justify-end">
            <span className="text-xs font-semibold text-slate-500 whitespace-nowrap">{item.done_count} of {total} done</span>
            <button className="btn-primary whitespace-nowrap" onClick={() => onOpen(item.run_number)}>
              <Icon name={allDone ? "upload" : "layers"} size={15} />
              {allDone ? "Review & submit" : started ? "Continue building" : "Start building"}
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

/** Primary Team's "Build Excel" tab: the runs still waiting for a consolidated Excel, each
 * with one button. Arriving from a run's "Build consolidated Excel" button opens that run's
 * builder straight away. */
export default function BuildExcel(props) {
  const wrapRef = useRef(null);
  const [isFs, setIsFs] = useState(false);

  useEffect(() => {
    const onChange = () => setIsFs(document.fullscreenElement === wrapRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFs = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else wrapRef.current?.requestFullscreen?.().catch(() => {});
  };

  // dark=true renders it inside the builder's dark title bar.
  const toolbar = (dark) => (
    <div className={`flex items-center justify-end gap-3 ${dark ? "" : "mb-3"}`}>
      {isFs && <span className={`text-xs hidden md:inline ${"text-slate-400"}`}>Press Esc to exit</span>}
      <button type="button" className="btn-ghost py-1.5 px-3 text-xs" onClick={toggleFs} title={isFs ? "Exit full screen (Esc)" : "Full screen"}>
        <Icon name="expand" size={14} /> {isFs ? "Exit full screen" : "Full screen"}
      </button>
    </div>
  );

  return (
    <div ref={wrapRef} className={isFs ? "bg-white overflow-auto h-screen" : ""}>
      <BuildExcelInner {...props} fs={isFs} toolbar={toolbar} />
    </div>
  );
}

function BuildExcelInner({ refreshKey, autoOpenRun, onAutoOpened, onSubmitted, fs, toolbar }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [openRun, setOpenRun] = useState(autoOpenRun || null);
  const consumed = useRef(false);

  useEffect(() => {
    if (autoOpenRun && !consumed.current) {
      consumed.current = true;
      onAutoOpened?.();
    }
  }, [autoOpenRun, onAutoOpened]);

  const load = useCallback(() => {
    api.consolidatedRuns().then((r) => { setItems(r); setError(null); }).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load, refreshKey]);

  // Picking a run swaps the list for the builder on this same page.
  if (openRun) {
    return (
      <div className={`w-full ${fs ? "h-full" : ""}`}>
        <ConsolidatedBuilder
          runNumber={openRun}
          fs={fs}
          onClose={() => { setOpenRun(null); load(); }}
          onSubmitted={(updated) => { setOpenRun(null); load(); onSubmitted?.(updated); }}
        />
      </div>
    );
  }

  return (
    <div className={`w-full${fs ? "p-4 sm:p-8" : ""}`}>
      <div className="card border border-brand-200 overflow-hidden">
        <header className="px-5 sm:px-8 py-5 bg-gradient-to-r from-brand-50 to-white border-b border-brand-200 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-bold text-brand-900 text-xl">Build consolidated Excel</h2>
            <p className="text-sm text-brand-800/70 mt-1">Pick a run to build its consolidated Excel step by step.</p>
          </div>
          {toolbar(true)}
        </header>

        {error && <div className="p-5"><Alert kind="error">{error}</Alert></div>}
        {!items && !error && <div className="py-10 flex justify-center"><Spinner /></div>}
        {items && items.length === 0 && (
          <div className="p-10 text-center text-sm text-slate-500">No runs are waiting for a consolidated Excel right now.</div>
        )}

        {items?.some((i) => !i.submitted) && (
          <section>
            <h3 className="px-5 sm:px-8 py-2.5 text-xs font-bold uppercase tracking-wider text-brand-700 bg-brand-100/50 border-b border-brand-200/60">
              Ready to build · {items.filter((i) => !i.submitted).length}
            </h3>
            {items.filter((i) => !i.submitted).map((item) => (
              <RunRow key={item.run_number} item={item} onOpen={setOpenRun} onChanged={load} />
            ))}
          </section>
        )}

        {items?.some((i) => i.submitted) && (
          <section className="border-t border-slate-200">
            <h3 className="px-5 sm:px-8 py-2.5 text-xs font-bold uppercase tracking-wider text-emerald-700 bg-emerald-100/50 border-b border-emerald-200/60">
              Already submitted · {items.filter((i) => i.submitted).length}
            </h3>
            {items.filter((i) => i.submitted).map((item) => (
              <article key={item.run_number} className="px-5 sm:px-8 py-3 border-b border-slate-100 last:border-b-0 flex flex-wrap items-center gap-3 hover:bg-emerald-50/50">
                <span className="font-mono font-bold text-base text-slate-900">{item.run_number}</span>
                <span className="chip bg-amber-100 text-amber-800" title="Current workflow stage">
                  Next: {STAGE_BY_ID[item.current_stage]?.title || item.current_stage}
                </span>
                <button className="btn-ghost py-1.5 px-3.5 text-sm ml-auto" onClick={() => setOpenRun(item.run_number)}>
                  <Icon name="notepadPen" size={14} /> Open to edit
                </button>
              </article>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
