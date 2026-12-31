import { cloneElement, useEffect, useMemo, useRef, useState } from "react";
import ReSeqTag from "./ReSeqTag"
import { FreezePinButton, useFrozenColumns } from "./ConsolidatedBuilder";
import { createPortal } from "react-dom";
import { api, downloadTatCustom } from "../api";
import ExportDialog from "./ExportDialog";
import { Alert, Icon, Spinner } from "./ui";
import { useFileDrop } from "../dropFiles";

const ACCEPT = ".tsv,.csv,.txt,.xlsx";
const TAT_COLUMNS = [
  { key: "run_no", label: "Run_No" }, { key: "sample_name", label: "Sample_Name" }, { key: "anderson_id", label: "Anderson ID" },
  { key: "gen_id", label: "Gen_ID" }, { key: "test", label: "Test" }, { key: "client", label: "Client" },
  { key: "received", label: "Raw Data Received" }, { key: "tat", label: "TAT" }, { key: "remarks", label: "Remarks" },
  { key: "couple_id", label: "Couple-ID" }, { key: "trio", label: "Trio" },
];

/** Post-processing → TAT sheet: pick a run, upload the Genome analyst project's TAT helper file
 *  (it mixes samples of many runs; only this run's are kept), check the sheet, download it. */
export default function PostTat({ refreshKey }) {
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

  if (run) return <TatRun runNumber={run} onBack={() => setRun(null)} />;

  return (
    <section className="card overflow-hidden">
      <header className="p-4 sm:p-5 flex flex-wrap items-center gap-3 border-b border-slate-200">
        <p className="flex-1 min-w-[10rem] text-sm text-slate-600">
          TAT sheet per run: upload the TAT helper file; only that run's samples are kept from it.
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
                <span className="w-9 h-9 shrink-0 grid place-items-center rounded-lg bg-brand-50 text-brand-700"><Icon name="clock" size={17} /></span>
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

/** Searchable Gen_ID picker. The list is a fixed-position portal so the table's scrolling never clips it. */
export function GenPicker({ value, options, onChange, label, placeholder, edited, legacy }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [pos, setPos] = useState(null);
  const btn = useRef(null);
  const box = useRef(null);
  const close = () => { setOpen(false); setQ(""); };
  const toggle = () => {
    if (open) return close();
    const b = btn.current.getBoundingClientRect();
    const up = window.innerHeight - b.bottom < 280 && b.top > 280;
    setPos({ left: Math.min(b.left, window.innerWidth - 232), width: Math.max(b.width, 220), ...(up ? { bottom: window.innerHeight - b.top + 2 } : { top: b.bottom + 2 }) });
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!box.current?.contains(e.target) && !btn.current?.contains(e.target)) close(); };
    const key = (e) => e.key === "Escape" && close();
    const scroll = (e) => { if (!box.current?.contains(e.target)) close(); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", key);
    window.addEventListener("scroll", scroll, true); window.addEventListener("resize", close);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", key); window.removeEventListener("scroll", scroll, true); window.removeEventListener("resize", close); };
  }, [open]);
  const t = q.trim().toLowerCase();
  const list = options.filter((o) => !t || o.gen.toLowerCase().includes(t) || String(o.name || "").toLowerCase().includes(t)).slice(0, 80);
  const pick = (v) => { onChange(v); close(); };
  return (
    <>
      <button ref={btn} type="button" onClick={toggle} aria-label={label} aria-haspopup="listbox" aria-expanded={open}
        className={`flex w-full min-w-[10rem] items-center gap-1 px-2.5 py-1.5 text-left text-xs ring-1 ring-inset hover:bg-white focus:bg-white focus:outline-none focus:ring-2 focus:ring-brand-500 ${edited ? "ring-amber-300 bg-amber-50" : "ring-slate-200"}`}>
        {value ? <span className={`flex-1 truncate ${legacy ? "italic text-slate-500" : "font-medium text-slate-800"}`} title={legacy ? "Typed earlier; not a Gen_ID on this sheet. Pick a Gen_ID to replace it." : value}>{value}</span>
          : <span className="flex-1 text-slate-300">{placeholder}</span>}
        <Icon name="chevronDown" size={12} className="shrink-0 text-slate-400" />
      </button>
      {open && pos && createPortal(
        <div ref={box} style={{ position: "fixed", zIndex: 1000, ...pos }}
          className="rounded-lg border border-slate-200 bg-white shadow-xl shadow-slate-900/15">
          <div className="border-b border-slate-100 p-1.5">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search Gen_ID / name…"
              className="w-full rounded-md border border-slate-300 px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
          <ul role="listbox" className="max-h-56 overflow-auto py-1 text-xs">
            {value && <li><button type="button" onClick={() => pick("")} className="w-full px-3 py-1.5 text-left font-semibold text-rose-600 hover:bg-rose-50">Clear selection</button></li>}
            {list.map((o) => (
              <li key={o.gen}>
                <button type="button" role="option" aria-selected={o.gen === value} onClick={() => pick(o.gen)}
                  className={`flex w-full flex-col px-3 py-1 text-left hover:bg-brand-50 ${o.gen === value ? "bg-brand-50 font-semibold" : ""}`}>
                  <span className="text-slate-800">{o.gen}</span>
                  {o.name && <span className="truncate text-[10px] text-slate-400">{o.name}</span>}
                </button>
              </li>
            ))}
            {list.length === 0 && <li className="px-3 py-2 text-slate-400">No matching Gen_ID</li>}
          </ul>
        </div>, document.body)}
    </>
  );
}

/** Gen_ID choices for one row's Couple-ID / Trio (the server re-checks): never the row itself; Couple-ID
 *  skips samples that are someone's child; Trio skips the partner and samples that already have a
 *  partner or child. `val(row, field)` gives the current (possibly unsaved) value. */
export function familyOptions(rows, r, f, val = (x, k) => x[k] || "") {
  return rows.filter((o) => o.gen_id && String(o.gen_id) !== String(r.gen_id)).filter((o) => {
    if (f === "couple_id") return !o.child_of?.length;
    return String(o.gen_id) !== val(r, "couple_id") && !val(o, "couple_id") && !val(o, "trio")
      && !(o.child_of?.length && !o.child_of.includes(String(r.gen_id)));
  }).map((o) => ({ gen: String(o.gen_id), name: o.sample_name }));
}

// The order on screen only: the Excel download keeps its own (TAT_COLUMNS).
const SHEET_HEADS = ["Run_No", "Sample_Name", "Anderson ID", "Gen_ID", "Test", "TAT", "Client", "Raw Data Received", "Remarks", "Couple-ID", "Trio"].map((id) => ({ id }));

function TatRun({ runNumber, onBack }) {
  const { shownCols, thRefs, isFrozen, toggleFreeze, frozenStyle, frozenEdge } = useFrozenColumns(SHEET_HEADS);
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // upload | save | download | remove
  const [edits, setEdits] = useState({}); // { sample_id: { remarks?, couple_id?, trio?, received? } }
  const [runNo, setRunNo] = useState(null);
  const [show, setShow] = useState("all"); // all | missing | conflict
  const [query, setQuery] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const input = useRef(null);

  useEffect(() => {
    let live = true;
    api.consolidated.tat(runNumber).then((v) => live && setView(v)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [runNumber]);

  const upload = async (files) => {
    const f = [...(files || [])][0];
    if (!f) return;
    setBusy("upload"); setError(null);
    try { setView(await api.consolidated.uploadTat(runNumber, f)); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const removeFile = async () => {
    if (!window.confirm(`Remove "${view.file.name}"? The TATs from it are cleared; Run_No, Remarks and Couple-ID are kept.`)) return;
    setBusy("remove"); setError(null);
    try { setView(await api.consolidated.removeTat(runNumber)); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const { over, dropProps, rejected } = useFileDrop({ accept: ACCEPT, multiple: false, disabled: !!busy, onFiles: upload });

  const nChanged = Object.keys(edits).length + (runNo !== null && runNo !== view?.run_no ? 1 : 0);
  const save = async () => {
    setBusy("save"); setError(null);
    try {
      const rows = Object.entries(edits).map(([sample_id, v]) => ({ sample_id, ...v }));
      setView(await api.consolidated.saveTat(runNumber, { rows, ...(runNo !== null ? { run_no: runNo } : {}) }));
      setEdits({}); setRunNo(null);
    } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const openDownload = () => {
    if (nChanged && !window.confirm("Some changes are not saved yet; the download has the saved sheet. Continue?")) return;
    setCustomOpen(true);
  };
  const customDownload = async ({ keys, rows: chosen, format }) => {
    setBusy("download"); setError(null);
    try { await downloadTatCustom(runNumber, { columns: keys, sample_ids: chosen.map((r) => r.sample_id), format }); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const back = () => {
    if (nChanged && !window.confirm("You have unsaved TAT sheet changes. Leave and discard them?")) return;
    onBack();
  };

  const rows = view?.rows || [];
  const missing = rows.filter((r) => !r.in_file || !r.tat);
  const conflicts = rows.filter((r) => r.conflict?.length);
  const t = query.trim().toLowerCase();
  const visible = rows.filter((r) => (show === "missing" ? !r.in_file || !r.tat : show === "conflict" ? r.conflict?.length : true)
    && (!t || [r.anderson_id, r.sample_name, r.gen_id].some((x) => String(x || "").toLowerCase().includes(t))));
  const val = (r, f) => edits[r.sample_id]?.[f] ?? r[f] ?? "";
  const setVal = (r, f, v) => setEdits((x) => {
    const n = { ...x, [r.sample_id]: { ...x[r.sample_id], [f]: v } };
    if (Object.entries(n[r.sample_id]).every(([k, vv]) => vv === (r[k] ?? ""))) delete n[r.sample_id];
    return n;
  });
  const optionsFor = (r, f) => familyOptions(rows, r, f, val);
  const shownRunNo = runNo ?? view?.run_no ?? "";
  const stats = view?.file?.stats;

  return (
    <section className="card overflow-hidden" data-compact-hero>
      <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-3">
        <button className="btn-ghost py-1.5 px-3 text-xs" onClick={back}><Icon name="arrowLeft" size={14} /> All runs</button>
        <div className="min-w-0 mr-auto">
          <h2 className="text-lg font-bold text-slate-900 leading-tight">TAT sheet <span className="font-mono text-brand-700">· {runNumber}</span></h2>
          <p className="text-xs text-slate-500">{view && !view.passed_only ? "The run's samples" : "Samples that passed Build QC"}, with the Anderson TAT from the helper file.</p>
        </div>
        {view && (
          <>
            <button className="btn-ghost !py-1 !px-3 text-xs" disabled={!!busy} onClick={() => input.current?.click()}>
              {busy === "upload" ? <Spinner /> : <Icon name="upload" size={14} />} {view.file ? "Upload new file" : "Upload TAT file"}
            </button>
            <button className="btn-primary !py-1 !px-3 text-xs" disabled={!!busy || !rows.length} onClick={openDownload}
              title="Download the sheet: choose the columns and samples">
              {busy === "download" ? <Spinner /> : <Icon name="download" size={14} />} Download
            </button>
          </>
        )}
        <input ref={input} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
      </header>

      <div className="p-4 sm:p-6 space-y-3">
        {customOpen && (
          <ExportDialog columns={TAT_COLUMNS} rows={rows} rowKey={(r) => r.sample_id} storageKey="tatExportCols"
            pickText={(r) => [r.anderson_id, r.sample_name, r.gen_id]} idKeys={["sample_name", "anderson_id", "gen_id"]}
            scopes={[
              ...(query.trim() || show !== "all" ? [["view", "Current view (filters applied)", visible]] : []),
              ["all", "All samples", rows],
              ...(view?.file ? [["withtat", "With a TAT", rows.filter((r) => r.in_file && r.tat)], ["notat", "Without a TAT", missing]] : []),
              ["family", "In a family (couple / trio)", rows.filter((r) => r.couple_id || r.trio || r.child_of?.length)],
            ]}
            onExport={customDownload} onClose={() => setCustomOpen(false)} />
        )}
        {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
        {!view && !error && <div className="py-10 flex justify-center"><Spinner /></div>}

        {view && !view.file && (
          <div {...dropProps}
            className={`flex items-center gap-2 rounded-lg border-2 border-dashed px-3 py-2 text-xs text-slate-500 transition ${over ? "border-brand-600 bg-brand-50" : "border-slate-300 bg-white"}`}>
            {busy === "upload" ? <><Spinner /> Reading the file…</> : (
              <>
                <span className="text-brand-700"><Icon name="upload" size={14} /></span>
                <span><b className="text-slate-700">No TAT file yet.</b> Drop the TAT_HELPER export (TSV, CSV or Excel, with ANDERSON ID and ANDERSON TAT) here, or use Upload TAT file above.</span>
                {rejected && <span className="text-rose-600" role="alert">{rejected}</span>}
              </>
            )}
          </div>
        )}

        {view?.file && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800"><Icon name="file" size={13} /> {view.file.name}</span>
            <span className="inline-flex items-center gap-1.5 text-sm font-bold">
              <span className="text-emerald-700 tabular-nums">{rows.length - missing.length} matched</span>
              <span className="text-slate-300">·</span>
              {missing.length ? (
                <button type="button" aria-pressed={show === "missing"} onClick={() => setShow(show === "missing" ? "all" : "missing")}
                  title={show === "missing" ? "Show all samples" : "Show only the samples without a TAT"}
                  className={`rounded-full border px-2.5 py-0.5 tabular-nums ${show === "missing" ? "bg-amber-500 border-amber-500 text-white" : "border-amber-300 bg-amber-50 text-amber-800 hover:brightness-95"}`}>
                  {missing.length} missing
                </button>
              ) : <span className="text-slate-400">0 missing</span>}
            </span>
            {stats && (
              <>
                <span title="Rows of samples from other runs in the file: left out"><b className="tabular-nums">{stats.other_runs}</b> samples of other runs left out</span>
              </>
            )}
            <span className="ml-auto text-slate-400">{view.file.by} · {view.file.at?.replace("T", " ")}</span>
            <button type="button" disabled={!!busy} onClick={removeFile} title="Remove the uploaded file"
              className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-white px-2 py-0.5 font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50">
              {busy === "remove" ? <Spinner /> : <Icon name="trash" size={12} />} Remove
            </button>
          </div>
        )}

        {view && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-600">
                Run_No
                <input value={shownRunNo} maxLength={100} onChange={(e) => setRunNo(e.target.value)}
                  className="w-56 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-normal text-slate-800 outline-none focus:ring-2 focus:ring-brand-500" />
              </label>
              {[
                ["all", `${rows.length} samples`, "bg-slate-700 border-slate-700 text-white", "border-slate-300 text-slate-700"],
                ...(conflicts.length ? [["conflict", `${conflicts.length} with two TATs`, "bg-violet-600 border-violet-600 text-white", "border-violet-200 text-violet-800 bg-violet-50/60"]] : []),
              ].map(([k, label, on, idle]) => (
                <button key={k} type="button" aria-pressed={show === k} onClick={() => setShow(show === k ? "all" : k)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-semibold transition ${show === k ? on : `${idle} hover:brightness-95`}`}>{label}</button>
              ))}
              <label className="ml-auto relative w-full sm:w-64">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"><Icon name="search" size={14} /></span>
                <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search ID / name / Gen_ID"
                  className="w-full rounded-lg border border-slate-300 bg-white pl-8 pr-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
              </label>
            </div>

            {rows.length === 0 ? (
              <p className="rounded-lg border border-slate-200 px-3 py-8 text-center text-sm text-slate-500">
                {view.passed_only ? "No samples of this run have passed Build QC yet, so the TAT sheet is empty." : "This run has no samples."}
              </p>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-auto bg-white shadow-sm max-h-[calc(100vh-22rem)] min-h-[14rem]">
                <table className="text-xs w-full">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-slate-600">
                    <tr>{shownCols.map(({ id }) => (
                      <th key={id} ref={(el) => { thRefs.current[id] = el; }} style={frozenStyle(id)}
                        className={`group/th px-2.5 py-2 text-left font-semibold whitespace-nowrap border-b border-slate-200 bg-slate-50 ${isFrozen(id) ? `sticky z-20 ${frozenEdge(id)}` : ""}`}>
                        <span className="inline-flex items-center gap-1.5">{id}<FreezePinButton on={isFrozen(id)} onClick={() => toggleFreeze(id)} /></span>
                      </th>
                    ))}</tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visible.map((r) => {
                      const noTat = view.file && (!r.in_file || !r.tat);
                      const cells = {
                        "Run_No": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap text-slate-500">{shownRunNo}</td>
                        ),
                        "Sample_Name": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap">{r.sample_name}</td>
                        ),
                        "Anderson ID": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap font-mono">{r.anderson_id}</td>
                        ),
                        "Gen_ID": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap">{r.gen_id}<ReSeqTag gen={r.gen_id} /></td>
                        ),
                        "Test": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap max-w-[16rem] truncate" title={r.test || ""}>{r.test}</td>
                        ),
                        "Client": (
                          <td className="px-2.5 py-1.5 whitespace-nowrap max-w-[18rem] truncate" title={r.client || ""}>{r.client}</td>
                        ),
                        "Raw Data Received": (
                          <td className="p-0" title={r.received_file ? `Helper file: ${r.received_file}` : "No RAW DATA RECEIVED date in the helper file; type one (DD-MM-YYYY)"}>
                            <input value={val(r, "received")} onChange={(e) => setVal(r, "received", e.target.value)} maxLength={20}
                              placeholder="DD-MM-YYYY" aria-label={`Raw Data Received of ${r.anderson_id}`}
                              className={`w-full min-w-[10rem] bg-transparent px-2.5 py-1.5 text-xs tabular-nums outline-none ring-1 ring-inset placeholder:text-slate-300 focus:bg-white focus:ring-2 focus:ring-brand-500 ${edits[r.sample_id]?.received !== undefined ? "ring-amber-300 bg-amber-50" : "ring-slate-200"}`} />
                          </td>
                        ),
                        "TAT": (
                          <td className={`px-2.5 py-1.5 whitespace-nowrap font-semibold tabular-nums ${noTat ? "bg-amber-50 text-amber-800" : r.conflict?.length ? "bg-violet-50 text-violet-800" : "text-slate-800"}`}
                            title={!view.file ? "Upload the TAT helper file" : !r.in_file ? "Not in the uploaded file" : !r.tat ? `No TAT in the file${r.tat_raw ? ` ("${r.tat_raw}")` : ""}`
                              : r.conflict?.length ? `The file lists this sample more than once; other TAT: ${r.conflict.join(", ")}. The last one is used.`
                                : r.category || ""}>
                            {r.tat || (view.file ? (r.in_file ? "no TAT" : "not in file") : "—")}
                            {r.conflict?.length > 0 && <Icon name="alertTriangle" size={11} className="inline ml-1 -mt-0.5" />}
                          </td>
                        ),
                        "Remarks": (
                          <td className="p-0">
                            <input value={val(r, "remarks")} onChange={(e) => setVal(r, "remarks", e.target.value)} maxLength={500}
                              aria-label={`Remarks of ${r.anderson_id}`}
                              className={`w-full min-w-[12rem] bg-transparent px-2.5 py-1.5 text-xs outline-none ring-1 ring-inset placeholder:text-slate-300 focus:bg-white focus:ring-2 focus:ring-brand-500 ${edits[r.sample_id]?.remarks !== undefined ? "ring-amber-300 bg-amber-50" : "ring-slate-200"}`} />
                          </td>
                        ),
                        "Couple-ID": (
                          <td className="p-0" title={r.gen_id ? "Gen_ID of this sample's partner (the other parent)" : "This sample has no Gen_ID"}>
                            {r.child_of?.length ? <span className="block px-2.5 py-1.5 text-slate-300">—</span> : (
                              <GenPicker value={val(r, "couple_id")} options={optionsFor(r, "couple_id")} placeholder="Select partner…"
                                label={`Couple-ID of ${r.anderson_id}`} edited={edits[r.sample_id]?.couple_id !== undefined}
                                legacy={r.couple_legacy && edits[r.sample_id]?.couple_id === undefined}
                                onChange={(v) => setVal(r, "couple_id", v)} />
                            )}
                          </td>
                        ),
                        "Trio": (
                          <td className="p-0" title="Gen_ID of the child (proband) of this couple">
                            {r.child_of?.length ? (
                              <span className="inline-flex items-center gap-1 whitespace-nowrap px-2.5 py-1.5 font-semibold text-violet-700">
                                <Icon name="users" size={12} /> Child of {r.child_of.join(" + ")}
                              </span>
                            ) : (
                              <GenPicker value={val(r, "trio")} options={optionsFor(r, "trio")} placeholder="Select child…"
                                label={`Trio of ${r.anderson_id}`} edited={edits[r.sample_id]?.trio !== undefined}
                                onChange={(v) => setVal(r, "trio", v)} />
                            )}
                          </td>
                        ),
                      };
                      return (
                        <tr key={r.sample_id} className="group hover:bg-sky-50/60">
                          {shownCols.map(({ id }) => {
                            const td = cells[id], tinted = /(^| )bg-/.test(td.props.className);
                            return cloneElement(td, { key: id, style: frozenStyle(id),
                              className: isFrozen(id) ? `${td.props.className} sticky z-[5] ${tinted ? "" : "bg-white group-hover:bg-sky-50"} ${frozenEdge(id)}` : td.props.className });
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {visible.length === 0 && <p className="px-3 py-6 text-center text-xs text-slate-500">No samples match.</p>}
              </div>
            )}

            {view.failed?.length > 0 && (
              <p className="text-xs text-slate-500">
                <Icon name="circleX" size={12} className="inline -mt-0.5 text-rose-500" /> {view.failed.length} sample{view.failed.length === 1 ? "" : "s"} did not pass Build QC and {view.failed.length === 1 ? "is" : "are"} not on this sheet
                (see Post-processing → Checklist → Failed samples).
              </p>
            )}

            {nChanged > 0 && (
              <div className="sticky bottom-3 z-20 flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white/95 backdrop-blur px-4 py-2.5 shadow-lg shadow-slate-900/10">
                <span className="inline-flex items-center gap-2 text-sm font-semibold text-amber-700">
                  <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" /> {nChanged} change{nChanged > 1 ? "s" : ""} not saved yet
                </span>
                <div className="ml-auto flex gap-2">
                  <button className="btn-ghost !py-1.5 !px-3 text-xs" disabled={!!busy} onClick={() => { setEdits({}); setRunNo(null); }}>Discard</button>
                  <button className="btn-primary !py-1.5 !px-4 text-xs" disabled={!!busy} onClick={save}>
                    {busy === "save" ? <Spinner /> : <Icon name="check" size={14} />} Save changes
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
