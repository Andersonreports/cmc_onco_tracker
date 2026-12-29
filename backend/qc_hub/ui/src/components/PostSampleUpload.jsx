import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { Alert, Icon, Spinner } from "./ui";
import SamplePreview from "./SamplePreview";
import SampleStatusBoard, { RunSampleStatus } from "./SampleStatusBoard";

/** Post-processing → Sample upload: pick a run, see the same live "Sample information" table as
 *  the run's Preview → Samples tab (one source: the run's uploaded sheet), so the two stay connected. */
export default function PostSampleUpload({ refreshKey, role }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");
  const [run, setRun] = useState(null);

  useEffect(() => {
    api.consolidatedRuns().then((r) => { setItems(r); setError(null); }).catch((e) => setError(e.message));
  }, [refreshKey]);

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (items || []).filter((i) => !t || String(i.run_number).toLowerCase().includes(t));
  }, [items, q]);

  if (run) {
    return (
      <section className="card overflow-hidden">
        <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center gap-3">
          <button className="btn-ghost py-1.5 px-3 text-xs" onClick={() => setRun(null)}><Icon name="arrowLeft" size={14} /> All runs</button>
          <h2 className="text-lg font-bold text-slate-900 leading-tight">Sample upload <span className="font-mono text-brand-700">· {run}</span></h2>
        </header>
        <div className="relative h-[calc(100vh-17rem)] min-h-[24rem]">
          <div className="absolute inset-0"><SamplePreview runNumber={run} role={role} toolbar={<RunSampleStatus runNumber={run} />} /></div>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-4">
    <SampleStatusBoard refreshKey={refreshKey} />
    <section className="card overflow-hidden">
      <header className="p-4 sm:p-5 flex flex-wrap items-center gap-3 border-b border-slate-200">
        <p className="flex-1 min-w-[10rem] text-sm text-slate-600">Sample details per run: the same table as the run's Preview → Samples.</p>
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
          {matches.map((item) => (
            <li key={item.run_number}>
              <button onClick={() => setRun(item.run_number)}
                className="w-full text-left px-4 sm:px-5 py-3.5 min-h-[48px] hover:bg-brand-50/50 focus:bg-brand-50/50 focus:outline-none transition-colors flex items-center gap-3">
                <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-brand-50 text-brand-700"><Icon name="clipboard" size={17} /></span>
                <span className="font-mono font-bold text-sm flex-1 truncate">{item.run_number}</span>
                {item.standard_al && <span className="text-xs text-slate-500 hidden sm:block">{item.standard_al.sample_count} samples</span>}
                <Icon name="chevronRight" size={15} className="text-slate-300 shrink-0" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
    </div>
  );
}
