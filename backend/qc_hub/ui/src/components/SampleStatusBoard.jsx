import { useEffect, useState } from "react";
import { api } from "../api";
import { Alert, Icon, Spinner } from "./ui";
import { SmallCard } from "./TotalWorkDone";

const STATUSES = [
  { id: "uploaded", label: "Uploaded", tone: "green", art: "pass" },
  { id: "pending", label: "Pending", tone: "amber", art: "repeat" },
  { id: "hold", label: "Hold", tone: "red", art: "fail" },
];

export default function SampleStatusBoard({ refreshKey }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState("");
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

  const term = q.trim().toLowerCase();
  const shown = (rows || []).filter((r) => r.status === open
    && (!term || [r.run_number, r.sample_id, r.sample_name, r.anderson_id].some((v) => v.toLowerCase().includes(term))));

  return (
    <div className="space-y-3">
      {error && <Alert kind="error">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-3">
        {STATUSES.map((s) => (
          <SmallCard key={s.id} label={s.label} icon={s.art} tone={s.tone}
            value={(rows || []).filter((r) => r.status === s.id).length}
            note={open === s.id ? "Showing below. Click to close." : "Click to view and update"}
            onOpen={() => { setOpen(open === s.id ? null : s.id); setQ(""); }} />
        ))}
      </div>
      {open && (
        <section className="card overflow-hidden">
          <header className="p-3 sm:p-4 flex flex-wrap items-center gap-3 border-b border-slate-200">
            <h2 className="flex-1 min-w-[10rem] font-bold text-slate-900">
              {STATUSES.find((s) => s.id === open).label} samples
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
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    {["Run", "Sample", "Anderson ID", "Status", "Reason"].map((h) => <th key={h} className="px-4 py-2 font-semibold">{h}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {shown.map((r) => {
                    const key = `${r.run_number}/${r.sample_id}`;
                    return (
                      <tr key={key}>
                        <td className="px-4 py-2 font-mono font-bold whitespace-nowrap">{r.run_number}</td>
                        <td className="px-4 py-2">{r.sample_name || r.sample_id}</td>
                        <td className="px-4 py-2 font-mono text-xs">{r.anderson_id}</td>
                        <td className="px-4 py-2">
                          <select className="field py-1.5 w-32" value={r.status} disabled={r.locked || saving === key}
                            title={r.locked ? "Marked Pending on Sample Info: restore it there" : r.by ? `Set by ${r.by}` : ""}
                            aria-label={`Status of ${r.sample_id}`}
                            onChange={(e) => save(r, e.target.value, r.reason)}>
                            {STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                          </select>
                        </td>
                        <td className="px-4 py-2 min-w-[14rem]">
                          {r.status === "uploaded" ? <span className="text-slate-400">-</span>
                            : r.locked ? <span>{r.reason || "-"}</span>
                              : <input className="field py-1.5" placeholder="Add a reason…" defaultValue={r.reason}
                                  aria-label={`Reason for ${r.sample_id}`}
                                  onBlur={(e) => e.target.value.trim() !== r.reason && save(r, r.status, e.target.value)}
                                  onKeyDown={(e) => e.key === "Enter" && e.target.blur()} />}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
