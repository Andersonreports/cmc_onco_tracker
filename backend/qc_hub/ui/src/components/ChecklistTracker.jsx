import { useEffect, useMemo, useRef, useState } from "react";
import { api, downloadChecklistPdf } from "../api";
import { useFileDrop } from "../dropFiles";
import { Alert, Icon, Spinner } from "./ui";

const ACCEPT = ".xlsx,.csv,.tsv,.txt";
const STATES = [
  { id: "not_started", label: "Not started", tone: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  { id: "in_progress", label: "In progress", tone: "bg-amber-50 text-amber-700", dot: "bg-amber-500" },
  { id: "complete", label: "Complete", tone: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
];
const STATE = Object.fromEntries(STATES.map((s) => [s.id, s]));
// The four values the QC data does not carry; typed or uploaded. (key, label, placeholder)
const DATE_FIELDS = [
  ["receive_date", "Sample Receive Date", "DD-MM-YYYY"],
  ["raw_received", "Raw Data Receive Date", "DD-MM-YYYY"],
  ["tat", "TAT", "DD-MM-YYYY"],
  ["repeat", "Repeat Expansion", ""],
  ["project_gender", "Project file gender", ""], // printed on the form's tertiary analysis block; picked, not typed
];
const UPLOAD_FIELDS = DATE_FIELDS.filter((f) => f[0] !== "project_gender");
const INPUT = "w-full min-w-[7rem] rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-brand-500";

const isPass = (s) => String(s || "").toUpperCase().startsWith("PASS");

function StatePill({ id }) {
  const s = STATE[id];
  return <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${s.tone}`}><span className={`w-1.5 h-1.5 rounded-full ${s.dot}`} />{s.label}</span>;
}

/** Post-processing → Checklist → Checklist tracker: pick a run, then track who did each step of the checklist for
 *  every sample, or print the checklist form filled in from the run's QC data (Checklist automation). */
export default function ChecklistTracker({ refreshKey }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");
  const [run, setRun] = useState(null);

  useEffect(() => {
    api.consolidatedRuns().then((r) => { setItems(r); setError(null); }).catch((e) => setError(e.message));
  }, [refreshKey, run]);

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (items || []).filter((i) => i.standard_al && (!t || String(i.run_number).toLowerCase().includes(t)));
  }, [items, q]);

  if (run) return <TrackerRun runNumber={run} onBack={() => setRun(null)} />;

  return (
    <section className="card overflow-hidden">
      <header className="p-4 sm:p-5 flex flex-wrap items-center gap-3 border-b border-slate-200">
        <p className="flex-1 min-w-[10rem] text-sm text-slate-600">
          {items ? <><span className="font-bold text-slate-900 tabular-nums">{matches.length}</span> run{matches.length === 1 ? "" : "s"} · </> : null}
          Track each sample through the checklist, or print the filled-in checklist form
        </p>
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
                <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-brand-50 text-brand-700"><Icon name="listChecks" size={17} /></span>
                <span className="font-mono font-bold text-sm flex-1 truncate">{item.run_number}</span>
                <span className="text-xs text-slate-500 hidden sm:block">{item.standard_al.sample_count} samples</span>
                <Icon name="chevronRight" size={15} className="text-slate-300 shrink-0" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TrackerRun({ runNumber, onBack }) {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // save | upload
  const [tab, setTab] = useState("tracker"); // tracker | automation
  const [edits, setEdits] = useState({}); // { sample_id: { field: value } }
  const [uploaded, setUploaded] = useState(null); // result of the last Excel upload

  useEffect(() => {
    let live = true;
    api.checklistTracker.get(runNumber).then((v) => live && setView(v)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [runNumber]);

  const dirty = Object.keys(edits).length > 0;
  const save = async () => {
    setBusy("save"); setError(null);
    try {
      const rows = Object.entries(edits).map(([sample_id, fields]) => ({ sample_id, fields }));
      setView(await api.checklistTracker.save(runNumber, { rows }));
      setEdits({});
      return true;
    } catch (e) { setError(e.message); return false; } finally { setBusy(null); }
  };
  const upload = async (files) => {
    const f = [...(files || [])][0];
    if (!f) return;
    if (dirty && !window.confirm("Some changes are not saved yet. The upload keeps them on screen, but they are not part of the upload. Continue?")) return;
    setBusy("upload"); setError(null); setUploaded(null);
    try {
      const out = await api.checklistTracker.upload(runNumber, f);
      setView(out.view); setUploaded({ ...out.upload, name: f.name });
    } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const back = () => {
    if (dirty && !window.confirm("You have unsaved tracker changes. Leave and discard them?")) return;
    onBack();
  };
  const val = (r, k) => edits[r.sample_id]?.[k] ?? r.values[k] ?? "";
  const setVal = (r, k, v) => setEdits((x) => {
    const n = { ...x, [r.sample_id]: { ...x[r.sample_id], [k]: v } };
    if (Object.entries(n[r.sample_id]).every(([kk, vv]) => vv === (r.values[kk] ?? ""))) delete n[r.sample_id];
    return n;
  });

  const tabBtn = (id, label, icon) => (
    <button type="button" onClick={() => setTab(id)} role="tab" aria-selected={tab === id}
      className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-semibold transition-colors ${tab === id ? "bg-brand-700 text-white shadow-sm" : "text-slate-600 hover:bg-white hover:text-brand-800"}`}>
      <Icon name={icon} size={15} className={tab === id ? "text-white" : "text-slate-400"} />{label}
    </button>
  );

  return (
    <section className="card overflow-hidden" data-compact-hero>
      <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-3">
        <button className="btn-ghost py-1.5 px-3 text-xs" onClick={back}><Icon name="arrowLeft" size={14} /> All runs</button>
        <div className="min-w-0 mr-auto">
          <h2 className="text-lg font-bold text-slate-900 leading-tight">Checklist tracker <span className="font-mono text-brand-700">· {runNumber}</span></h2>
          <p className="text-xs text-slate-500">{view ? `${view.rows.length} samples` : "Loading…"}{view?.run_no ? ` · ${view.run_no}` : ""}</p>
        </div>
        <div role="tablist" aria-label="Checklist tracker sections" className="flex gap-1 rounded-xl bg-slate-100 p-1 ring-1 ring-slate-200">
          {tabBtn("tracker", "Tracker", "listChecks")}
          {tabBtn("automation", "Checklist automation", "file")}
        </div>
        {dirty && (
          <button className="btn-primary !py-1 !px-3 text-xs" disabled={!!busy} onClick={save}>
            {busy === "save" ? <Spinner /> : <Icon name="check" size={14} />} Save {Object.keys(edits).length} changed
          </button>
        )}
      </header>
      <div className="p-4 sm:p-6 space-y-3">
        {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
        {!view && !error && <div className="py-10 flex justify-center"><Spinner /></div>}
        {view && view.rows.length === 0 && <Alert kind="info">No samples are on this run's TAT sheet yet{view.failed?.length ? ` (${view.failed.length} did not pass Build QC)` : ""}.</Alert>}
        {view && view.rows.length > 0 && tab === "tracker" && (
          <TrackerTable view={view} val={val} setVal={setVal} edits={edits} setEdits={setEdits} busy={busy} upload={upload} uploaded={uploaded} dismissUpload={() => setUploaded(null)} />
        )}
        {view && view.rows.length > 0 && tab === "automation" && (
          <Automation runNumber={runNumber} view={view} dirty={dirty} save={save} saving={busy === "save"} setView={setView} setError={setError} />
        )}
      </div>
    </section>
  );
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function TrackerTable({ view, val, setVal, edits, setEdits, busy, upload, uploaded, dismissUpload }) {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(() => new Set());
  const [bulk, setBulk] = useState({ key: view.people[0].key, name: "" });
  const input = useRef(null);
  const { over, dropProps, rejected } = useFileDrop({ accept: ACCEPT, multiple: false, disabled: !!busy, onFiles: upload });

  const t = query.trim().toLowerCase();
  const visible = view.rows.filter((r) => (filter === "all" || r.state === filter)
    && (!t || [r.anderson_id, r.sample_name, r.gen_id].some((x) => String(x || "").toLowerCase().includes(t))));
  const allPicked = visible.length > 0 && visible.every((r) => picked.has(r.sample_id));
  const toggle = (id) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const applyBulk = () => {
    const name = bulk.name.trim();
    if (!name) return;
    view.rows.filter((r) => picked.has(r.sample_id)).forEach((r) => setVal(r, bulk.key, name));
  };
  const groups = view.groups.map((g) => ({ name: g, cols: view.people.filter((p) => p.group === g) }));

  // The sheet as CSV: a ready-made input for the Excel upload (and handy to share).
  const downloadCsv = () => {
    const head = ["Anderson ID", "Sample Name", ...UPLOAD_FIELDS.map((f) => f[1])];
    const lines = [head, ...view.rows.map((r) => [r.anderson_id, r.sample_name, ...UPLOAD_FIELDS.map(([k]) => r.values[k])])];
    const url = URL.createObjectURL(new Blob(["\ufeff" + lines.map((l) => l.map(csvCell).join(",")).join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url; a.download = `${view.run_number} - checklist dates.csv`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {STATES.map((s) => {
          const n = view.counts[s.id];
          const on = filter === s.id;
          return (
            <button key={s.id} type="button" onClick={() => setFilter(on ? "all" : s.id)} aria-pressed={on}
              className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold ring-1 transition-colors ${on ? "ring-brand-500 bg-brand-50 text-brand-800" : "ring-slate-200 bg-white text-slate-600 hover:bg-slate-50"}`}>
              <span className={`w-2 h-2 rounded-full ${s.dot}`} />{s.label}<span className="tabular-nums font-bold">{n}</span>
            </button>
          );
        })}
        <div className="relative ml-auto w-full sm:w-56">
          <Icon name="search" size={14} className="absolute left-3 top-2.5 text-slate-400" />
          <input className="field pl-9 !py-1.5 text-xs" placeholder="Search ID or name…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>

      {/* Excel / CSV with the four dates-and-results columns */}
      <div {...dropProps} className={`rounded-xl border border-dashed px-4 py-3 flex flex-wrap items-center gap-3 transition-colors ${over ? "border-brand-500 bg-brand-50" : "border-slate-300 bg-slate-50/60"}`}>
        <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-white text-brand-700 ring-1 ring-slate-200"><Icon name="upload" size={17} /></span>
        <div className="flex-1 min-w-[14rem]">
          <p className="text-sm font-semibold text-slate-800">Upload an Excel with the dates and results</p>
          <p className="text-xs text-slate-500">Columns: Anderson ID (or Gen_ID), {UPLOAD_FIELDS.map((f) => f[1]).join(", ")}. Blank cells change nothing.</p>
        </div>
        <button className="btn-ghost !py-1 !px-3 text-xs" onClick={downloadCsv} title="A sheet with every sample and the current values, to fill in and upload"><Icon name="download" size={14} /> Sheet to fill in</button>
        <button className="btn-primary !py-1 !px-3 text-xs" disabled={!!busy} onClick={() => input.current?.click()}>
          {busy === "upload" ? <Spinner /> : <Icon name="upload" size={14} />} Upload Excel
        </button>
        <input ref={input} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
      </div>
      {rejected && <Alert kind="error">{rejected}</Alert>}
      {uploaded && (
        <Alert kind={uploaded.stats.matched ? "success" : "warn"} onDismiss={dismissUpload}>
          <span className="font-semibold">{uploaded.name}:</span> {uploaded.stats.matched} of {uploaded.stats.lines} row{uploaded.stats.lines === 1 ? "" : "s"} matched a sample
          {Object.entries(uploaded.stats.set).length > 0 && <> ({Object.entries(uploaded.stats.set).map(([k, n]) => `${k}: ${n}`).join(", ")})</>}.
          {uploaded.unmatched.length > 0 && <> Not found in this run: {uploaded.unmatched.slice(0, 8).join(", ")}{uploaded.unmatched.length > 8 ? ` and ${uploaded.unmatched.length - 8} more` : ""}.</>}
          {uploaded.problems.length > 0 && <ul className="mt-1 list-disc pl-5">{uploaded.problems.slice(0, 6).map((p) => <li key={p}>{p}</li>)}</ul>}
        </Alert>
      )}

      {picked.size > 0 && (
        <div className="rounded-xl bg-brand-50 ring-1 ring-brand-200 px-4 py-2.5 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-bold text-brand-800">{picked.size} selected</span>
          <select className="rounded-md border border-slate-300 bg-white px-2 py-1" value={bulk.key} onChange={(e) => setBulk((b) => ({ ...b, key: e.target.value }))} aria-label="Step">
            {view.people.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
          <input className="rounded-md border border-slate-300 bg-white px-2 py-1 w-44" placeholder="Name" value={bulk.name} onChange={(e) => setBulk((b) => ({ ...b, name: e.target.value }))}
            onKeyDown={(e) => e.key === "Enter" && applyBulk()} />
          <button className="btn-primary !py-1 !px-3 text-xs" disabled={!bulk.name.trim()} onClick={applyBulk}>Set for selected</button>
          <button className="btn-ghost !py-1 !px-3 text-xs ml-auto" onClick={() => setPicked(new Set())}>Clear selection</button>
        </div>
      )}

      <div className="overflow-auto max-h-[65vh] rounded-xl ring-1 ring-slate-200">
        <table className="min-w-full text-xs border-separate border-spacing-0">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="text-[0.7rem] uppercase tracking-wide text-slate-500">
              <th rowSpan={2} className="px-2 py-2 border-b border-slate-200 w-8">
                <input type="checkbox" aria-label="Select all shown" checked={allPicked}
                  onChange={() => setPicked((s) => { const n = new Set(s); visible.forEach((r) => allPicked ? n.delete(r.sample_id) : n.add(r.sample_id)); return n; })} />
              </th>
              <th rowSpan={2} className="px-3 py-2 text-left border-b border-slate-200 sticky left-0 bg-slate-50">Sample</th>
              <th rowSpan={2} className="px-3 py-2 text-left border-b border-slate-200">QC</th>
              <th colSpan={DATE_FIELDS.length} className="px-3 py-1.5 text-center border-b border-l border-slate-200 text-brand-700">Details</th>
              {groups.map((g) => <th key={g.name} colSpan={g.cols.length} className="px-3 py-1.5 text-center border-b border-l border-slate-200">{g.name}</th>)}
              <th rowSpan={2} className="px-3 py-2 text-left border-b border-l border-slate-200">Progress</th>
            </tr>
            <tr className="text-[0.7rem] font-semibold text-slate-600">
              {DATE_FIELDS.map(([k, label], i) => <th key={k} className={`px-3 py-1.5 text-left border-b border-slate-200 whitespace-nowrap ${i === 0 ? "border-l" : ""}`}>{label}</th>)}
              {groups.flatMap((g) => g.cols.map((p, i) => <th key={p.key} className={`px-3 py-1.5 text-left border-b border-slate-200 whitespace-nowrap ${i === 0 ? "border-l" : ""}`}>{p.label}</th>))}
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const changed = (k) => k in (edits[r.sample_id] || {});
              const state = r.state;
              return (
                <tr key={r.sample_id} className="hover:bg-brand-50/30">
                  <td className="px-2 py-1.5 border-b border-slate-100 text-center"><input type="checkbox" aria-label={`Select ${r.anderson_id}`} checked={picked.has(r.sample_id)} onChange={() => toggle(r.sample_id)} /></td>
                  <td className="px-3 py-1.5 border-b border-slate-100 sticky left-0 bg-white">
                    <div className="font-mono font-bold text-slate-800">{r.anderson_id}</div>
                    <div className="text-[0.7rem] text-slate-500 max-w-[11rem] truncate" title={r.sample_name}>{r.sample_name}</div>
                  </td>
                  <td className="px-3 py-1.5 border-b border-slate-100">
                    <span className={`rounded-full px-2 py-0.5 font-bold ${isPass(r.status) ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`} title={r.status || ""}>{isPass(r.status) ? "PASS" : r.status ? "FAIL" : "—"}</span>
                  </td>
                  {DATE_FIELDS.map(([k, label, ph], i) => {
                    const fromSheet = !changed(k) && r.auto[k] && val(r, k) === r.auto[k];
                    if (k === "project_gender") {
                      return (
                        <td key={k} className="px-2 py-1.5 border-b border-slate-100">
                          <select className={`${INPUT} ${changed(k) ? "!border-amber-300 !bg-amber-50" : ""}`} aria-label={`${label} of ${r.anderson_id}`} value={val(r, k)} onChange={(e) => setVal(r, k, e.target.value)}>
                            <option value="">—</option><option>Male</option><option>Female</option>
                          </select>
                        </td>
                      );
                    }
                    return (
                      <td key={k} className={`px-2 py-1.5 border-b border-slate-100 ${i === 0 ? "border-l" : ""}`}>
                        <input className={`${INPUT} ${changed(k) ? "!border-amber-300 !bg-amber-50" : ""} ${fromSheet ? "italic text-slate-500" : ""}`} aria-label={`${label} of ${r.anderson_id}`}
                          placeholder={ph.length > 12 ? "" : ph} value={val(r, k)} onChange={(e) => setVal(r, k, e.target.value)}
                          title={fromSheet ? "From the TAT sheet / Sample Info; type to override" : undefined} />
                      </td>
                    );
                  })}
                  {view.people.map((p, i) => {
                    const first = i === 0 || view.people[i - 1].group !== p.group;
                    return (
                      <td key={p.key} className={`px-2 py-1.5 border-b border-slate-100 ${first ? "border-l" : ""}`}>
                        <input className={`${INPUT} ${changed(p.key) ? "!border-amber-300 !bg-amber-50" : ""}`} aria-label={`${p.label} of ${r.anderson_id}`}
                          placeholder="Name" value={val(r, p.key)} onChange={(e) => setVal(r, p.key, e.target.value)}
                          title={r.stamps[p.key] ? `Filled in on ${r.stamps[p.key]}` : undefined} />
                        {r.stamps[p.key] && !changed(p.key) && <div className="mt-0.5 text-[0.65rem] text-slate-400 tabular-nums">{r.stamps[p.key]}</div>}
                      </td>
                    );
                  })}
                  <td className="px-3 py-1.5 border-b border-l border-slate-100 whitespace-nowrap">
                    <div className="flex items-center gap-2">
                      <StatePill id={state} />
                      <span className="tabular-nums text-slate-500">{r.done}/{r.total}</span>
                    </div>
                  </td>
                </tr>
              );
            })}
            {visible.length === 0 && <tr><td colSpan={99} className="px-4 py-8 text-center text-slate-500">No samples match.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

const SECTIONS = ["Sample Info", "Sample QC", "Reporting"];
const TRACKER_KEYS = new Set(["receive_date", "raw_received", "tat", "repeat", "project_gender"]); // saved as tracker fields
const STATUS_KEYS = new Set(["md5_raw", "md5_vcf"]); // PASS / FAIL boxes on the form
const GENDER_KEYS = new Set(["gender_trf", "gender_igv", "project_gender"]); // Male / Female boxes on the form

function Automation({ runNumber, view, dirty, save, saving, setView, setError }) {
  const [data, setData] = useState(null);
  const [picked, setPicked] = useState(() => new Set(view.rows.map((r) => r.sample_id)));
  const [current, setCurrent] = useState(view.rows[0]?.sample_id);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(null); // pdf | one | defaults | edits
  const [defaults, setDefaults] = useState(view.defaults);
  const [listOpen, setListOpen] = useState(true); // sample panel shown / hidden
  const [draft, setDraft] = useState({}); // edits not saved yet: { sample_id: { key: value } }

  const load = () => api.checklistTracker.forms(runNumber).then(setData).catch((e) => setError(e.message));
  useEffect(() => { load(); }, [runNumber, view]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = query.trim().toLowerCase();
  const shown = view.rows.filter((r) => !t || [r.anderson_id, r.sample_name, r.gen_id].some((x) => String(x || "").toLowerCase().includes(t)));
  const allPicked = shown.length > 0 && shown.every((r) => picked.has(r.sample_id));
  const toggle = (id) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const form = data?.forms?.[current];
  const chosen = view.rows.filter((r) => picked.has(r.sample_id)).map((r) => r.sample_id);
  const isTracker = (key) => TRACKER_KEYS.has(key) || view.people.some((p) => p.key === key);
  const draftCount = Object.values(draft).reduce((n, v) => n + Object.keys(v).length, 0);

  const setField = (sid, key, v) => setDraft((d) => {
    const mine = { ...d[sid], [key]: v };
    if (v === (data.forms[sid][key] ?? "")) delete mine[key];
    const n = { ...d, [sid]: mine };
    if (!Object.keys(mine).length) delete n[sid];
    return n;
  });
  // Saves typed edits (tracker fields and the form's own fields go to different places on the server).
  const saveEdits = async (changes = draft) => {
    const rows = Object.entries(changes).map(([sample_id, kv]) => {
      const fields = {}, formOnly = {};
      Object.entries(kv).forEach(([k, v]) => { (isTracker(k) ? fields : formOnly)[k] = v; });
      return { sample_id, fields, form: formOnly };
    });
    if (!rows.length) return true;
    setBusy("edits"); setError(null);
    try { setView(await api.checklistTracker.save(runNumber, { rows })); setDraft({}); return true; }
    catch (e) { setError(e.message); return false; } finally { setBusy(null); }
  };
  const reset = (sid, key) => saveEdits({ [sid]: { [key]: "" } }); // back to the generated value

  const pdf = async (ids, key) => {
    if (draftCount && !(await saveEdits())) return; // the PDF has what is on screen
    setBusy(key); setError(null);
    try { await downloadChecklistPdf(runNumber, ids); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const defaultsChanged = defaults.assembly !== view.defaults.assembly || defaults.bed !== view.defaults.bed;
  const saveDefaults = async () => {
    setBusy("defaults"); setError(null);
    try { setView(await api.checklistTracker.save(runNumber, { defaults })); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  useEffect(() => { setDefaults(view.defaults); }, [view.defaults]);

  // One editable line of the form. A plain function (not a component) so typing never loses focus.
  const line = (sid, key, label, empty) => {
    const v = draft[sid]?.[key] ?? data.forms[sid][key] ?? "";
    const changed = key in (draft[sid] || {});
    const edited = !changed && !!data.edited?.[sid]?.[key];
    const cls = `${INPUT} !min-w-0 ${changed ? "!border-amber-300 !bg-amber-50" : edited ? "!border-brand-300 !bg-brand-50/50" : ""} ${v ? "font-semibold" : "placeholder:!text-amber-500"}`;
    return (
      <div key={key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 px-4 py-1 items-center">
        <label htmlFor={`f-${key}`} className="text-slate-600">{label}</label>
        <div className="flex items-center gap-1.5 min-w-0">
          {GENDER_KEYS.has(key) ? (
            <select id={`f-${key}`} className={cls} value={v} onChange={(e) => setField(sid, key, e.target.value)}>
              <option value="">{empty}</option><option>Male</option><option>Female</option>
            </select>
          ) : key === "family" ? (
            <select id={`f-${key}`} className={cls} value={v} onChange={(e) => setField(sid, key, e.target.value)}>
              <option value="">{empty}</option><option>Single</option><option>Couple</option><option>Trio</option>
            </select>
          ) : STATUS_KEYS.has(key) ? (
            <select id={`f-${key}`} className={cls} value={v} onChange={(e) => setField(sid, key, e.target.value)}>
              <option value="">{empty}</option><option>PASS</option><option>FAIL</option>
            </select>
          ) : (
            <input id={`f-${key}`} className={cls} value={v} placeholder={empty} onChange={(e) => setField(sid, key, e.target.value)} />
          )}
          {edited && !isTracker(key) && (
            <button type="button" onClick={() => reset(sid, key)} disabled={!!busy} title="Edited by hand; back to the value from the QC data"
              className="shrink-0 rounded-md p-1 text-brand-700 hover:bg-brand-50"><Icon name="refresh" size={13} /></button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-brand-50/60 ring-1 ring-brand-100 px-4 py-3 text-xs text-slate-600 leading-relaxed">
        <p className="font-semibold text-slate-800 text-sm">Checklist automation</p>
        Fills the checklist form from this run's QC data (Sample Info, Fastp, HS metrics, VCF QC, TAT sheet) and the names saved in the tracker, then prints it as a PDF in the
        checklist template's layout. Every value below can be edited for the sample (the PDF uses what you see); the ↻ button on an edited value gives the one from the QC data back.
        Anything left empty prints blank for hand entry, as do the tertiary analysis and data mining ticks and the variants page.
      </div>
      {dirty && (
        <Alert kind="warn">
          The Tracker tab has unsaved changes; the form uses what is saved.{" "}
          <button className="font-semibold underline" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save them now"}</button>
        </Alert>
      )}

      <div className={`grid gap-4 ${listOpen ? "lg:grid-cols-[18rem_1fr]" : ""}`}>
        {listOpen && <div className="rounded-xl ring-1 ring-slate-200 overflow-hidden flex flex-col max-h-[65vh]">
          <div className="p-2 border-b border-slate-200 bg-slate-50 space-y-2">
            <div className="flex items-center gap-2">
              <input className="field !py-1.5 text-xs flex-1" placeholder="Search ID or name…" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button type="button" className="btn-ghost !p-1.5 shrink-0" title="Hide sample panel" aria-label="Hide sample panel" onClick={() => setListOpen(false)}>
                <Icon name="chevronsLeft" size={16} />
              </button>
            </div>
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-600 px-1">
              <input type="checkbox" checked={allPicked} onChange={() => setPicked((s) => { const n = new Set(s); shown.forEach((r) => allPicked ? n.delete(r.sample_id) : n.add(r.sample_id)); return n; })} />
              Select all <span className="ml-auto tabular-nums text-slate-400">{chosen.length} of {view.rows.length}</span>
            </label>
          </div>
          <ul className="overflow-auto divide-y divide-slate-100">
            {shown.map((r) => (
              <li key={r.sample_id} className={`flex items-center gap-2 px-3 py-2 text-xs cursor-pointer ${r.sample_id === current ? "bg-brand-50" : "hover:bg-slate-50"}`} onClick={() => setCurrent(r.sample_id)}>
                <input type="checkbox" aria-label={`Include ${r.anderson_id}`} checked={picked.has(r.sample_id)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(r.sample_id)} />
                <div className="min-w-0 flex-1">
                  <div className="font-mono font-bold text-slate-800">{r.anderson_id}</div>
                  <div className="truncate text-slate-500">{r.sample_name}</div>
                </div>
                {(draft[r.sample_id] || data?.edited?.[r.sample_id]) && <span className="text-[0.65rem] font-bold text-amber-600" title="Has values edited by hand">edited</span>}
                <span className={`w-2 h-2 rounded-full shrink-0 ${STATE[r.state].dot}`} title={STATE[r.state].label} />
              </li>
            ))}
          </ul>
        </div>}

        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {!listOpen && (
              <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs" title="Show sample panel" onClick={() => setListOpen(true)}>
                <Icon name="chevronsRight" size={14} /> Samples ({chosen.length} of {view.rows.length})
              </button>
            )}
            <button className="btn-primary !py-1.5 !px-3 text-xs" disabled={!!busy || !chosen.length} onClick={() => pdf(chosen, "pdf")}>
              {busy === "pdf" ? <Spinner /> : <Icon name="download" size={14} />} Download PDF ({chosen.length} sample{chosen.length === 1 ? "" : "s"})
            </button>
            {form && (
              <button className="btn-ghost !py-1.5 !px-3 text-xs" disabled={!!busy} onClick={() => pdf([current], "one")}>
                {busy === "one" ? <Spinner /> : <Icon name="file" size={14} />} Only {form.anderson_id}
              </button>
            )}
            {draftCount > 0 && (
              <>
                <button className="btn-primary !py-1.5 !px-3 text-xs !bg-amber-600 hover:!bg-amber-700" disabled={!!busy} onClick={() => saveEdits()}>
                  {busy === "edits" ? <Spinner /> : <Icon name="check" size={14} />} Save {draftCount} edit{draftCount === 1 ? "" : "s"}
                </button>
                <button className="btn-ghost !py-1.5 !px-3 text-xs" disabled={!!busy} onClick={() => setDraft({})}>Discard</button>
              </>
            )}
            <span className="text-xs text-slate-500">Two pages per sample: the filled form, then the blank variants page.</span>
          </div>

          <div className="rounded-xl ring-1 ring-slate-200 p-3 flex flex-wrap items-end gap-3 text-xs">
            <p className="w-full font-semibold text-slate-700">Printed on every sample's form</p>
            <label className="flex flex-col gap-1">Reference assembly
              <input className={`${INPUT} w-32`} value={defaults.assembly} onChange={(e) => setDefaults((d) => ({ ...d, assembly: e.target.value }))} />
            </label>
            <label className="flex flex-col gap-1">Name of the bed file
              <input className={`${INPUT} w-56`} value={defaults.bed} onChange={(e) => setDefaults((d) => ({ ...d, bed: e.target.value }))} />
            </label>
            <button className="btn-ghost !py-1 !px-3 text-xs" disabled={!defaultsChanged || !!busy} onClick={saveDefaults}>{busy === "defaults" ? <Spinner /> : null} Save</button>
          </div>

          {!data && <div className="py-8 flex justify-center"><Spinner /></div>}
          {form && (
            <div className="rounded-xl ring-1 ring-slate-200 overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs grid sm:grid-cols-2 gap-x-6 gap-y-0.5">
                <span><b>Anderson Id:</b> {form.anderson_id}</span><span><b>Client:</b> {form.client || "—"}</span>
                <span><b>Patient Name:</b> {form.patient}</span><span><b>Test:</b> {form.test || "—"}</span>
                <span><b>Run:</b> {form.run_no}</span><span><b>TAT:</b> {draft[current]?.tat ?? form.tat ?? "—"}</span>
              </div>
              <div className="text-xs">
                {SECTIONS.map((sec) => (
                  <div key={sec}>
                    <p className="px-4 py-1.5 bg-brand-50/60 text-[0.7rem] font-bold uppercase tracking-wide text-brand-800 border-b border-slate-200">{sec}</p>
                    <div className="divide-y divide-slate-100">
                      {data.fields.filter((f) => f.section === sec).map((f) => line(current, f.key, f.label, "fill by hand"))}
                    </div>
                  </div>
                ))}
                <p className="px-4 py-1.5 bg-brand-50/60 text-[0.7rem] font-bold uppercase tracking-wide text-brand-800 border-y border-slate-200">Names and gender (also in the Tracker)</p>
                <div className="divide-y divide-slate-100">
                  {view.people.map((p) => line(current, p.key, p.label, "not set"))}
                  {line(current, "project_gender", "Project file - sample Gender", "not set")}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
