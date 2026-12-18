import { useEffect, useMemo, useState } from "react";
import { STAGE_BY_ID } from "../../workflow";
import { Icon, timeAgo } from "../ui";
import { api } from "../../api";
import RunSummary from "./RunSummary";

/** Pre-processing is its own stage: the sequencer's run summary for each run. (Index verification and
 * MD5sum are separate steps; they stay in Build QC info.) */
const WF = "run-summary";

const PAGE_SIZE = 25;

/** Whether a run summary has been uploaded for the run, from what is saved on the server. */
function CompletionStatus({ counts }) {
  const ok = (counts?.[WF] || 0) > 0;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${ok ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${ok ? "bg-emerald-500" : "bg-amber-500"}`} />
      {ok ? "Run summary uploaded" : "Pending"}
    </span>
  );
}

/** Inline form for a pre-processing-only run (made before Wet Lab starts the run in the workflow). */
function NewRunForm({ onCreated, onCancel }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    const run = name.trim();
    if (!run) return;
    setBusy(true); setErr("");
    try { await api.ppCreateRun(run); onCreated(run); }
    catch (ex) { setErr(ex.message || "Could not create the run"); }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="px-4 sm:px-5 py-4 border-b border-slate-200 bg-gradient-to-r from-brand-50/70 to-white">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[12rem] max-w-sm">
          <input autoFocus className="field font-mono" placeholder="Run number, e.g. Run141A" maxLength={64}
            value={name} onChange={(e) => { setName(e.target.value); setErr(""); }}
            onKeyDown={(e) => e.key === "Escape" && onCancel()} />
        </div>
        <button type="submit" className="btn-primary py-2 px-4 text-sm" disabled={busy || !name.trim()}>
          <Icon name="check" size={14} /> {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="btn-ghost py-2 px-3 text-sm" onClick={onCancel}>Cancel</button>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        For pre-processing only. It doesn't start a workflow run, notify anyone or appear on the Dashboard.
      </p>
      {err && <p className="mt-1.5 text-xs font-semibold text-rose-600">{err}</p>}
    </form>
  );
}

/** Run list in the same card/row style as the Dashboard: search, then click a run to open it. */
function RunList({ runs, status, onOpen, onCreated }) {
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  useEffect(() => setLimit(PAGE_SIZE), [q]);
  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return runs.filter((r) => !t || String(r.run_number).toLowerCase().includes(t));
  }, [runs, q]);

  return (
    <section className="card overflow-hidden flex flex-col">
      <header className="p-4 sm:p-5 flex flex-wrap items-center gap-3 border-b border-slate-200">
        <div className="flex-1 min-w-[10rem]">
          <h2 className="text-base font-bold">Select a run</h2>
          <p className="text-xs text-slate-500">Upload each run's sequencer run summary to check its AND-TP / CAG-TP libraries.</p>
        </div>
        <div className="relative w-full sm:w-60">
          <Icon name="search" size={15} className="absolute left-3 top-3 text-slate-400" />
          <input className="field pl-9" placeholder="Search run number…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {!adding && (
          <button className="btn-primary py-2.5 px-4 text-sm whitespace-nowrap" onClick={() => setAdding(true)}>
            <Icon name="plus" size={15} /> New run
          </button>
        )}
      </header>
      {adding && <NewRunForm onCancel={() => setAdding(false)} onCreated={(run) => { setAdding(false); onCreated(run); }} />}
      {runs.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-slate-500">No runs yet — use New run to add one for pre-processing.</p>
      ) : matches.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-slate-500">No runs match that.</p>
      ) : (
        <>
          <ul className="divide-y divide-slate-200 max-h-[70vh] overflow-auto">
            {matches.slice(0, limit).map((r) => {
              return (
                <li key={r.id ?? r.run_number}>
                  <button onClick={() => onOpen(r.run_number)} className="w-full text-left px-4 sm:px-5 py-3.5 min-h-[48px] hover:bg-brand-50/50 focus:bg-brand-50/50 focus:outline-none transition-colors flex items-center gap-3">
                    <span className="font-mono font-bold text-sm w-24 shrink-0 truncate">{r.run_number}</span>
                    <span className="text-sm text-slate-600 truncate flex-1">
                      {r.standalone ? "" : STAGE_BY_ID[r.current_stage]?.label || ""}
                    </span>
                    <CompletionStatus counts={status[r.run_number]} />
                    <span className="text-xs text-slate-400 hidden sm:block w-20 text-right">{timeAgo(r.updated_at)}</span>
                    <Icon name="chevronRight" size={15} className="text-slate-300 shrink-0" />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="px-4 sm:px-5 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center gap-3 text-xs text-slate-500">
            <span>Showing {Math.min(limit, matches.length)} of {matches.length}</span>
            {matches.length > limit && (
              <button className="font-semibold text-brand-700 hover:text-brand-900" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
                Show {Math.min(PAGE_SIZE, matches.length - limit)} more
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** Pick a run, then upload / review its run summary. */
export default function Preprocessing({ runs = [], role }) {
  const [runNumber, setRunNumber] = useState("");
  const [status, setStatus] = useState({});
  const [standalone, setStandalone] = useState([]);
  const refreshStatus = () => api.ppStatus().then(setStatus).catch(() => {});
  const refreshStandalone = () => api.ppRuns().then(setStandalone).catch(() => {});
  useEffect(() => { refreshStatus(); refreshStandalone(); }, [runNumber]);

  // Workflow runs plus pre-processing-only runs, newest first. A standalone run whose number Wet Lab later
  // starts in the workflow simply becomes that workflow run (its files are kept by run number).
  const allRuns = useMemo(() => {
    const taken = new Set(runs.map((r) => String(r.run_number).toLowerCase()));
    const extra = standalone.filter((r) => !taken.has(r.run_number.toLowerCase())).map((r) => ({ ...r, standalone: true }));
    return [...extra, ...runs].sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }, [runs, standalone]);
  const isStandalone = allRuns.some((r) => r.standalone && r.run_number === runNumber);

  const removeRun = async () => {
    if (!window.confirm(`Remove standalone run ${runNumber} and its uploaded run summary?`)) return;
    try { await api.ppDeleteRun(runNumber); setRunNumber(""); }
    catch (ex) { window.alert(ex.message || "Could not remove the run"); }
  };

  return (
    <div className="space-y-5">
      {!runNumber ? (
        <>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Pre-processing</h1>
            <p className="text-sm text-slate-500">The sequencer's run summary for each run, checked before the primary workflow.</p>
          </div>
          <RunList runs={allRuns} status={status} onOpen={setRunNumber} onCreated={(run) => { refreshStandalone(); setRunNumber(run); }} />
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn-ghost py-1.5 px-3 text-xs" onClick={() => setRunNumber("")}>
              <Icon name="arrowLeft" size={14} /> All runs
            </button>
            <h1 className="text-2xl font-bold text-slate-900">
              Pre-processing · <span className="font-mono">{runNumber}</span>
            </h1>
            <CompletionStatus counts={status[runNumber]} />
            {isStandalone && (
              <button className="ml-auto btn-ghost py-1.5 px-3 text-xs text-rose-600 hover:text-rose-700" onClick={removeRun}>
                <Icon name="trash" size={14} /> Remove run
              </button>
            )}
          </div>
          <RunSummary key={runNumber} runNumber={runNumber} role={role} onChanged={refreshStatus} />
        </>
      )}
    </div>
  );
}
