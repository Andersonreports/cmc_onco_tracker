import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { Alert, Icon, Spinner } from "./ui";
import { SmallCard } from "./TotalWorkDone";

const STATUSES = [
  { id: "uploaded", label: "Uploaded", tone: "green", art: "pass" },
  { id: "pending", label: "Pending", tone: "amber", art: "repeat" },
];

const CARDS = [{ id: "total", label: "Total samples", tone: "blue", art: "dna" }, ...STATUSES];

export function useSampleStatus(refreshKey) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(null);

  useEffect(() => {
    api.sampleStatus().then((r) => { setRows(r); setError(null); }).catch((e) => setError(e.message));
  }, [refreshKey]);

  async function save(row, status, reason) {
    const key = `${row.run_number}/${row.sample_id}`;
    setSaving(key);
    try {
      const mark = await api.setSampleStatus({ run_number: row.run_number, sample_id: row.sample_id, status, reason });
      setRows((all) => all.map((r) => (`${r.run_number}/${r.sample_id}` === key ? { ...r, ...mark } : r)));
      setError(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(null);
    }
  }

  return { rows, error, saving, save };
}

function StatusTable({ rows, saving, save, showRun }) {
  return (
    <table className="w-full text-sm">
      <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
        <tr>
          {[...(showRun ? ["Run"] : []), "Sample", "Anderson ID", "Status", "Reason"].map((h) => <th key={h} className="px-4 py-2 font-semibold">{h}</th>)}
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-200">
        {rows.map((r) => {
          const key = `${r.run_number}/${r.sample_id}`;
          return (
            <tr key={key}>
              {showRun && <td className="px-4 py-2 font-mono font-bold whitespace-nowrap">{r.run_number}</td>}
              <td className="px-4 py-2">{r.sample_name || r.sample_id}</td>
              <td className="px-4 py-2 font-mono text-xs">{r.anderson_id}</td>
              <td className="px-4 py-2">
                <select className="field py-1.5 w-32" value={r.status} disabled={r.locked || saving === key}
                  title={r.locked ? "Marked on Sample Info: restore it there" : r.by ? `Set by ${r.by}` : ""}
                  aria-label={`Status of ${r.sample_id}`}
                  onChange={(e) => save(r, e.target.value, e.target.value === "uploaded" ? "" : r.reason)}>
                  {STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </select>
              </td>
              <td className="px-4 py-2 min-w-[14rem]">
                <input key={r.reason} className="field py-1.5" placeholder="Add a reason…" defaultValue={r.reason} maxLength={300}
                  aria-label={`Reason for ${r.sample_id}`}
                  onBlur={(e) => e.target.value.trim() !== r.reason && save(r, r.status, e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && e.target.blur()} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** A "Status" button for one run's toolbar: opens its samples to set Uploaded / Pending. */
export function RunSampleStatus({ runNumber, status }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-600 shadow-sm hover:bg-slate-50">
        <Icon name="clipboard" size={13} /> Status
      </button>
      {open && <RunStatusDialog runNumber={runNumber} status={status} onClose={() => setOpen(false)} />}
    </>
  );
}

function RunStatusDialog({ runNumber, status, onClose }) {
  const { rows, error, saving, save } = status; // the page's copy, so its table follows the dialog
  const [only, setOnly] = useState(null);
  const [q, setQ] = useState("");
  const term = q.trim().toLowerCase();
  const mine = (rows || []).filter((r) => r.run_number === runNumber);
  const shown = mine.filter((r) => (!only || r.status === only)
    && (!term || [r.sample_id, r.sample_name, r.anderson_id].some((v) => v.toLowerCase().includes(term))));

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/50" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Sample status"
        className="flex h-[85vh] w-full max-w-4xl flex-col rounded-2xl bg-white shadow-2xl overflow-hidden">
        <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 p-4">
          <h3 className="flex-1 text-base font-bold text-slate-900">Sample status <span className="font-mono text-brand-700">· {runNumber}</span></h3>
          <input type="search" autoFocus className="field w-full sm:w-64" placeholder="Search sample…" aria-label="Search samples"
            value={q} onChange={(e) => setQ(e.target.value)} />
          <button type="button" className="btn-ghost text-xs" onClick={onClose}>Close</button>
          <div className="flex w-full flex-wrap gap-2">
            {[{ id: null, label: "All" }, ...STATUSES].map((s) => (
              <button key={s.label} type="button" aria-pressed={only === s.id} onClick={() => setOnly(s.id)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${only === s.id ? "border-brand-700 bg-brand-700 text-white" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"}`}>
                {s.label} {mine.filter((r) => !s.id || r.status === s.id).length}
              </button>
            ))}
          </div>
        </header>
        {error && <div className="p-4"><Alert kind="error">{error}</Alert></div>}
        <div className="flex-1 overflow-auto">
          {!rows && !error && <div className="py-8 flex justify-center"><Spinner /></div>}
          {rows && shown.length === 0 && <p className="px-5 py-8 text-center text-sm text-slate-500">No samples here.</p>}
          {shown.length > 0 && <StatusTable rows={shown} saving={saving} save={save} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** `status` = useSampleStatus(), held by the page so its run list counts the same rows. */
export default function SampleStatusBoard({ status }) {
  const { rows, error, saving, save } = status;
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState("");

  const term = q.trim().toLowerCase();
  const inCard = (id) => (rows || []).filter((r) => id === "total" || r.status === id);
  const shown = inCard(open).filter((r) => (!term || [r.run_number, r.sample_id, r.sample_name, r.anderson_id].some((v) => v.toLowerCase().includes(term))));

  return (
    <div className="space-y-3">
      {error && <Alert kind="error">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {CARDS.map((s) => (
          <SmallCard key={s.id} label={s.label} icon={s.art} tone={s.tone}
            value={inCard(s.id).length}
            note={open === s.id ? "Showing below. Click to close." : "Click to view and update"}
            onOpen={() => { setOpen(open === s.id ? null : s.id); setQ(""); }} />
        ))}
      </div>
      {open && (
        <section className="card overflow-hidden">
          <header className="p-3 sm:p-4 flex flex-wrap items-center gap-3 border-b border-slate-200">
            <h2 className="flex-1 min-w-[10rem] font-bold text-slate-900">
              {open === "total" ? "All samples" : `${CARDS.find((s) => s.id === open).label} samples`}
            </h2>
            <div className="relative w-full sm:w-72">
              <Icon name="search" size={15} className="absolute left-3 top-3 text-slate-400" />
              <input className="field pl-9" placeholder="Search run or sample…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          </header>
          {!rows && <div className="py-8 flex justify-center"><Spinner /></div>}
          {rows && shown.length === 0 && <p className="px-5 py-8 text-center text-sm text-slate-500">No samples here.</p>}
          {shown.length > 0 && (
            <div className="max-h-[55vh] overflow-auto">
              <StatusTable rows={shown} saving={saving} save={save} showRun />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
