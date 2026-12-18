import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./ui";

/** "Customize export": choose the columns and the samples, then download. The caller supplies
 *  - columns [{key,label}], rows (every row), rowKey(r), pickText(r) -> [id, name] (for "Pick samples")
 *  - scopes [[key, label, rows]] (ready-made sample sets; the first is the default) and storageKey
 *  - idKeys: what "IDs only" selects, defaultKeys: columns ticked at first. */
export default function ExportDialog({ columns, rows, scopes, rowKey, pickText, idKeys, defaultKeys, storageKey, onExport, onClose }) {
  const LS = storageKey;
  const keys = columns.map((c) => c.key);
  const [cols, setCols] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(LS) || "null");
      if (Array.isArray(v) && v.some((k) => keys.includes(k))) return v.filter((k) => keys.includes(k));
    } catch { /* private mode / bad value */ }
    return defaultKeys || keys;
  });
  const [scope, setScope] = useState(scopes[0][0]);
  const [picked, setPicked] = useState(() => new Set());
  const [q, setQ] = useState("");
  const [format, setFormat] = useState("xlsx");

  useEffect(() => {
    const key = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const SCOPES = [...scopes, ["pick", "Pick samples…", rows.filter((r) => picked.has(rowKey(r)))]];
  const chosen = SCOPES.find(([k]) => k === scope)[2];
  const ordered = columns.filter((c) => cols.includes(c.key)).map((c) => c.key);
  const toggleCol = (k) => setCols((x) => (x.includes(k) ? x.filter((y) => y !== k) : [...x, k]));

  const t = q.trim().toLowerCase();
  const pickList = useMemo(
    () => rows.filter((r) => !t || pickText(r).some((v) => String(v ?? "").toLowerCase().includes(t))),
    [rows, t, pickText]
  );
  const setMany = (list, on) => setPicked((s) => { const n = new Set(s); list.forEach((r) => (on ? n.add(rowKey(r)) : n.delete(rowKey(r)))); return n; });

  const go = () => {
    try { localStorage.setItem(LS, JSON.stringify(ordered)); } catch { /* ignore */ }
    onExport({ keys: ordered, rows: chosen, format, scope });
    onClose();
  };
  const ok = ordered.length > 0 && chosen.length > 0;
  const link = "text-[0.6875rem] font-bold text-brand-700 hover:text-brand-900";

  return createPortal(
    <div className="fixed inset-0 z-[1100] grid place-items-center bg-slate-900/50 p-3" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Customize export" className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center gap-2 border-b border-slate-200 px-5 py-3.5">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-50 text-brand-700"><Icon name="download" size={17} /></span>
          <div className="mr-auto">
            <h3 className="text-base font-extrabold text-slate-800 leading-tight">Customize export</h3>
            <p className="text-xs text-slate-500">Choose the columns and the samples to download.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><Icon name="x" size={16} /></button>
        </header>

        <div className="grid min-h-0 flex-1 gap-5 overflow-auto p-5 sm:grid-cols-2">
          <section className="min-w-0">
            <div className="mb-2 flex items-center gap-3">
              <h4 className="mr-auto text-xs font-extrabold uppercase tracking-wider text-slate-600">1 · Columns <span className="font-semibold normal-case text-slate-400">({ordered.length}/{columns.length})</span></h4>
              <button className={link} onClick={() => setCols(keys)}>All</button>
              <button className={link} onClick={() => setCols(idKeys)}>IDs only</button>
              <button className={link} onClick={() => setCols([])}>None</button>
            </div>
            <ul className="space-y-0.5 rounded-xl border border-slate-200 p-1.5">
              {columns.map((c) => (
                <li key={c.key}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50">
                    <input type="checkbox" checked={cols.includes(c.key)} onChange={() => toggleCol(c.key)} className="h-4 w-4 accent-brand-600" />
                    <span className="text-slate-700">{c.label}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>

          <section className="min-w-0">
            <h4 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-slate-600">2 · Samples</h4>
            <ul className="space-y-0.5 rounded-xl border border-slate-200 p-1.5">
              {SCOPES.map(([k, label, list]) => (
                <li key={k}>
                  <label className={`flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50 ${scope === k ? "bg-brand-50" : ""}`}>
                    <input type="radio" name="scope" checked={scope === k} onChange={() => setScope(k)} className="h-4 w-4 accent-brand-600" />
                    <span className="mr-auto text-slate-700">{label}</span>
                    <span className="text-xs tabular-nums text-slate-400">{list.length}</span>
                  </label>
                </li>
              ))}
            </ul>

            {scope === "pick" && (
              <div className="mt-2 rounded-xl border border-slate-200">
                <div className="flex items-center gap-2 border-b border-slate-100 p-1.5">
                  <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search ID / name / Gen_ID…"
                    className="min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
                  <button className={link} onClick={() => setMany(pickList, true)}>Select shown</button>
                  <button className={link} onClick={() => setMany(rows, false)}>Clear</button>
                </div>
                <ul className="max-h-52 overflow-auto py-1">
                  {pickList.map((r) => (
                    <li key={rowKey(r)}>
                      <label className="flex cursor-pointer items-center gap-2 px-3 py-1 text-xs hover:bg-slate-50">
                        <input type="checkbox" checked={picked.has(rowKey(r))} onChange={(e) => setMany([r], e.target.checked)} className="h-3.5 w-3.5 accent-brand-600" />
                        <span className="font-mono text-slate-700">{pickText(r)[0]}</span>
                        <span className="truncate text-slate-400">{pickText(r)[1]}</span>
                      </label>
                    </li>
                  ))}
                  {pickList.length === 0 && <li className="px-3 py-3 text-xs text-slate-400">No samples match.</li>}
                </ul>
              </div>
            )}

            <h4 className="mb-2 mt-4 text-xs font-extrabold uppercase tracking-wider text-slate-600">3 · Format</h4>
            <div className="inline-flex rounded-xl border border-slate-200 p-0.5 text-xs font-bold">
              {[["xlsx", "Excel (.xlsx)"], ["csv", "CSV"]].map(([k, l]) => (
                <button key={k} onClick={() => setFormat(k)} className={`rounded-[0.625rem] px-3 py-1.5 ${format === k ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}>{l}</button>
              ))}
            </div>
          </section>
        </div>

        <footer className="flex flex-wrap items-center gap-3 border-t border-slate-200 bg-slate-50/70 px-5 py-3 rounded-b-2xl">
          <span className="mr-auto text-sm text-slate-600">
            <b className="tabular-nums text-slate-800">{chosen.length}</b> sample{chosen.length === 1 ? "" : "s"} × <b className="tabular-nums text-slate-800">{ordered.length}</b> column{ordered.length === 1 ? "" : "s"}
          </span>
          <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={onClose}>Cancel</button>
          <button className="btn-primary !py-1.5 !px-4 text-xs" disabled={!ok} onClick={go}>
            <Icon name="download" size={14} /> Download
          </button>
        </footer>
      </div>
    </div>,
    document.body
  );
}
