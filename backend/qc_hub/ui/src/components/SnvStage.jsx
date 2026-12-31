import { useState } from "react";
import { api } from "../api";
import { useFileDrop } from "../dropFiles";
import { Alert, Icon, Spinner } from "./ui";

const ACCEPT = ".tsv,.csv,.txt";
const SHOWN = 500;

const unrelated = (p) => /^unrelated/i.test(p.relatedness);
// Third and second are tested first: the third-degree label also reads "First Cousin".
const tone = (r) => (
  /third/i.test(r) ? "bg-sky-100 text-sky-800"
    : /second/i.test(r) ? "bg-orange-100 text-orange-800"
      : /same|twin|first/i.test(r) ? "bg-rose-100 text-rose-800"
        : "bg-slate-100 text-slate-600"
);

/** One side of a pair: the file's ID, and the run's sample it belongs to. */
function Side({ id, sample }) {
  return (
    <td className="px-3 py-2">
      <span className="font-mono text-xs font-semibold text-slate-800">{sample?.gen_id || id}</span>
      {sample
        ? <span className="block text-xs text-slate-500">{[sample.anderson_id, sample.sample_name].filter(Boolean).join(" · ")}</span>
        : <span className="block text-xs text-slate-400">not in this run</span>}
    </td>
  );
}

/** Build QC info → SNV Tracker (optional): the run's relatedness file, pair by pair. */
export default function SnvStage({ state, setState, runNumber, continueRef }) {
  continueRef.current = null; // optional: nothing to save or check before going on
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [all, setAll] = useState(false); // unrelated pairs too
  const [q, setQ] = useState("");
  const locked = !state.editable;
  const snv = state.snv;

  const run = async (fn) => {
    setBusy(true); setError(null);
    try { setState(await fn()); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const upload = (files) => run(() => api.consolidated.uploadSnv(runNumber, files[0]));
  const { over, dropProps, rejected } = useFileDrop({ accept: ACCEPT, disabled: busy || locked, onFiles: upload });

  const pairs = snv?.pairs || [];
  const related = pairs.filter((p) => !unrelated(p));
  const term = q.trim().toLowerCase();
  const found = (all ? pairs : related).filter((p) => !term || [p.a, p.b, p.relatedness, ...[p.sample_a, p.sample_b].flatMap((s) => (s ? [s.gen_id, s.anderson_id, s.sample_name] : []))]
    .some((v) => String(v || "").toLowerCase().includes(term)));
  const scored = pairs.some((p) => p.score);
  const chip = (on) => `rounded-full px-2.5 py-0.5 text-xs font-semibold ${on ? "bg-slate-100 text-slate-800 ring-1 ring-inset ring-slate-400" : "text-slate-600 hover:bg-slate-100"}`;

  return (
    <section className="stage-shell space-y-3">
      <div className="border-b border-slate-200 pb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-bold text-slate-900 leading-tight">6. SNV Tracker</h3>
        {snv && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" aria-pressed={!all} className={chip(!all)} onClick={() => setAll(false)}>Related {related.length}</button>
            <button type="button" aria-pressed={all} className={chip(all)} onClick={() => setAll(true)}>All pairs {pairs.length}</button>
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search sample / ID / Gen" aria-label="Search pairs"
              className="w-56 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
        )}
      </div>
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}

      {!locked && (
        <div className={snv ? "flex flex-wrap items-center gap-2 text-xs text-slate-500" : ""}>
          {snv && <span><b className="text-slate-700">{snv.file}</b> · uploaded by {snv.by}</span>}
          <label {...dropProps} title={rejected || "Sample_ID_1, Sample_ID_2, Relatedness_Score, Relatedness"}
            className={snv
              ? `btn-ghost !py-1 !px-2.5 text-xs cursor-pointer ${busy ? "pointer-events-none opacity-60" : ""}`
              : `block cursor-pointer rounded-xl border-2 border-dashed px-4 py-8 text-center ${over ? "border-brand-500 bg-brand-50" : "border-slate-300 hover:border-brand-400 hover:bg-brand-50/40"}`}>
            {busy ? <Spinner /> : <Icon name="upload" size={snv ? 13 : 20} />}
            {snv ? " Replace file" : (
              <>
                <span className="mt-2 block text-sm font-semibold text-slate-800">Upload the relatedness file</span>
                <span className="block text-xs text-slate-500">.tsv or .csv with Sample_ID_1, Sample_ID_2, Relatedness_Score, Relatedness</span>
              </>
            )}
            <input type="file" accept={ACCEPT} className="hidden" onChange={(e) => { const f = [...e.target.files]; e.target.value = ""; if (f.length) upload(f); }} />
          </label>
          {snv && <button type="button" className="font-semibold text-rose-700 hover:underline" disabled={busy} onClick={() => window.confirm(`Remove ${snv.file}?`) && run(() => api.consolidated.clearSnv(runNumber))}>Remove</button>}
        </div>
      )}
      {locked && !snv && <p className="py-8 text-center text-sm text-slate-500">No relatedness file was uploaded for this run.</p>}

      {snv && pairs.length > 0 && !pairs.some((p) => p.sample_a || p.sample_b) && (
        <Alert kind="warn">No ID in this file matches a Gen ID of this run. Check it's the right run's file, and that Gen IDs are filled in under Sample Info.</Alert>
      )}
      {snv && (
        <div className="overflow-auto max-h-[60vh] rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>{["Sample 1", "Sample 2", ...(scored ? ["Relatedness score"] : []), "Relatedness"].map((h) => <th key={h} className="px-3 py-2 font-semibold">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {found.length === 0 && <tr><td colSpan={4} className="px-3 py-8 text-center text-slate-500">No pairs match.</td></tr>}
              {found.slice(0, SHOWN).map((p) => (
                <tr key={`${p.a}|${p.b}`} className="hover:bg-slate-50">
                  <Side id={p.a} sample={p.sample_a} />
                  <Side id={p.b} sample={p.sample_b} />
                  {scored && <td className="px-3 py-2 tabular-nums">{p.score || "—"}</td>}
                  <td className="px-3 py-2"><span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${tone(p.relatedness)}`}>{p.relatedness}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {found.length > SHOWN && <p className="text-xs text-slate-500">First {SHOWN} of {found.length} pairs shown; search to narrow.</p>}
    </section>
  );
}
