import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { useFileDrop } from "../../dropFiles";
import { Alert, Icon, Spinner, formatBytes, timeAgo } from "../ui";
import ReasonCell from "../ReasonCell";
import { MoreMenu } from "./SheetViewer";
import { CHIP, ThresholdDialog } from "../ConsolidatedBuilder";

/** Pre-processing stage: the sequencer's run summary (demultiplex report) for one run. Upload it as
 * .csv, .txt or Excel; the server reads it and returns the run totals and the AND-TP / CAG-TP libraries, each
 * with a status from the Pre-processing thresholds (configured like the Fastp ones). Laid out like the
 * Primary QC (Fastp) table: grouped columns, search, filter, sort, full screen and download. */

const WF = "run-summary";
const THRESHOLDS = "preprocessing";
// Who may change the thresholds (same roles as the Fastp thresholds).
const CONFIG_ROLES = ["primary_team", "primary_head", "bioinfo_head"];
const ROW_TINT = { green: "", yellow: "bg-yellow-50/70", red: "bg-red-50/70", grey: "bg-slate-50" };
const STICKY_TINT = { green: "bg-white", yellow: "bg-yellow-50", red: "bg-red-50", grey: "bg-slate-50" };
const HL = {
  yellow: "border-amber-500 bg-amber-200 text-amber-950 font-bold ring-2 ring-amber-300",
  red: "border-red-500 bg-red-200 text-red-900 font-bold ring-2 ring-red-300",
  grey: "border-slate-500 bg-slate-200 font-bold ring-2 ring-slate-300",
};
const ACCEPT = ".csv,.txt,.tsv,.xlsx,.xlsm";
const TH = "px-2 py-2 font-semibold text-left whitespace-nowrap";
const TD = "px-2 py-1.5 align-middle";

const fmtM = (n) => (n == null ? "—" : `${(n / 1e6).toFixed(2)} M`);
const fmt = (n, d = 2) => (n == null ? "—" : Number(n).toFixed(d));

// Value columns, grouped like Before / After fastp.
const GROUPS = [
  { label: "Output", cols: [
    { key: "output_reads", head: "Reads", render: fmtM },
    { key: "yield_gb", head: "Yield (Gb)", render: (v) => fmt(v) },
  ] },
  { label: "Q30 (%)", cols: [
    { key: "q30", head: "Overall", render: (v) => fmt(v) },
    { key: "read1_q30", head: "Read1", render: (v) => fmt(v) },
    { key: "read2_q30", head: "Read2", render: (v) => fmt(v) },
  ] },
  { label: "Q40 (%)", cols: [
    { key: "q40", head: "Overall", render: (v) => fmt(v) },
    { key: "read1_q40", head: "Read1", render: (v) => fmt(v) },
    { key: "read2_q40", head: "Read2", render: (v) => fmt(v) },
  ] },
  { label: "GC (%)", cols: [
    { key: "gc", head: "Overall", render: (v) => fmt(v) },
    { key: "read1_gc", head: "Read1", render: (v) => fmt(v) },
    { key: "read2_gc", head: "Read2", render: (v) => fmt(v) },
  ] },
  { label: "N (%)", cols: [
    { key: "n", head: "Overall", render: (v) => fmt(v) },
    { key: "read1_n", head: "Read1", render: (v) => fmt(v) },
    { key: "read2_n", head: "Read2", render: (v) => fmt(v) },
  ] },
  { label: "Demultiplex", cols: [{ key: "demultiplex", head: "%", render: (v) => fmt(v) }] },
];
const VALUE_COLS = GROUPS.flatMap((g) => g.cols);

const TOTAL_TILES = [
  ["Output Reads", (t) => (t["Output Reads"] ? `${(Number(t["Output Reads"]) / 1e6).toFixed(1)} M` : "—")],
  ["Yield (Gb)", (t) => t["Yield(Gb)"] ?? "—"],
  ["Q30 (%)", (t) => t["Q30(%)"] ?? "—"],
  ["Q40 (%)", (t) => t["Q40(%)"] ?? "—"],
  ["GC (%)", (t) => t["GC(%)"] ?? "—"],
  ["N (%)", (t) => t["N(%)"] ?? "—"],
  ["Demultiplex (%)", (t) => t["Demultiplex(%)"] ?? "—"],
];

function SortArrows({ dir }) {
  return (
    <span className="flex flex-col leading-none" aria-hidden="true">
      <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
        className={dir === "asc" ? "opacity-100" : "opacity-30"}><path d="M1 5l4-4 4 4" /></svg>
      <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
        className={dir === "desc" ? "opacity-100" : "opacity-30"}><path d="M1 1l4 4 4-4" /></svg>
    </span>
  );
}

function StatusChip({ status, config }) {
  const tierLabel = (k) => config?.tiers.find((t) => t.key === k)?.label.replace(/ Threshold$/, "") || "Undefined";
  const why = config ? config.parameters.filter((p) => status.details?.[p.key]).map((p) => `${p.label}: ${tierLabel(status.details[p.key])}`).join("\n") : "";
  return <span title={why} className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${CHIP[status.color] || CHIP.grey}`}>{status.label}</span>;
}

/** Small drop-down: filter by status. */
function FilterMenu({ value, onChange, counts, tiers }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => !box.current?.contains(e.target) && setOpen(false);
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const opts = [["all", "All samples", counts.shown],
    ...tiers.map((t) => [t.key, t.label.replace(/ Threshold$/, ""), counts.by_tier?.[t.key] || 0]),
    ...(counts.by_tier?.undefined ? [["undefined", "Undefined", counts.by_tier.undefined]] : [])];
  const current = opts.find((o) => o[0] === value);
  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}
        className={`h-7 inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold shadow-sm ${value !== "all" ? "border-brand-400 bg-brand-50 text-brand-800" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
        <Icon name="filter" size={13} /> Filter{value !== "all" && current ? `: ${current[1]}` : ""} <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-64 rounded-xl border border-slate-200 bg-white p-1 shadow-lg">
          {opts.map(([id, label, n]) => (
            <button key={id} type="button" role="menuitemradio" aria-checked={value === id} onClick={() => { onChange(id); setOpen(false); }}
              className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs ${value === id ? "bg-brand-50 font-semibold text-brand-800" : "text-slate-700 hover:bg-slate-50"}`}>
              <span>{label}</span><span className="tabular-nums text-slate-400">{n}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function UploadBox({ busy, onFile }) {
  const input = useRef(null);
  const { over, dropProps, rejected } = useFileDrop({ accept: ACCEPT, disabled: busy, onFiles: (f) => onFile(f[0]) });
  return (
    <div className="max-w-xl mx-auto">
      <div {...dropProps} role="button" tabIndex={0} onClick={() => !busy && input.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
        className={`rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors cursor-pointer ${over ? "border-brand-500 bg-brand-50" : "border-slate-300 hover:border-brand-400 hover:bg-brand-50/40"}`}>
        <span className="mx-auto mb-2 w-11 h-11 rounded-full bg-brand-50 text-brand-600 grid place-items-center">
          {busy ? <Spinner /> : <Icon name="upload" size={20} />}
        </span>
        <p className="text-sm font-semibold text-slate-800">{busy ? "Reading the file…" : "Upload the sequencer run summary"}</p>
        <p className="text-xs text-slate-500 mt-1">Accepted formats: .csv, .txt, Excel (.xlsx). Example: 2026…_Run135A_07_11.csv</p>
        <input ref={input} type="file" accept={ACCEPT} className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onFile(f); }} />
      </div>
      {rejected && <p className="text-xs text-rose-600 mt-2">{rejected}</p>}
    </div>
  );
}

export default function RunSummary({ runNumber, role, onChanged }) {
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [savedName, setSavedName] = useState(""); // a saved file the server could not read
  const [cfgOpen, setCfgOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [fStatus, setFStatus] = useState("all");
  const [sort, setSort] = useState({ key: null, dir: null });
  const [full, setFull] = useState(false);
  const replaceInput = useRef(null);

  const load = async () => {
    setError("");
    try {
      setReport(await api.ppRunSummary(runNumber));
      setSavedName("");
    } catch (e) {
      setReport(null);
      if (e.status !== 404) {
        setError(e.message);
        const files = await api.ppList(runNumber, WF).catch(() => []);
        setSavedName(files.at(-1)?.name || "");
      }
    }
  };
  useEffect(() => { setLoading(true); load().finally(() => setLoading(false)); }, [runNumber]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!full) return;
    const esc = (e) => e.key === "Escape" && setFull(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [full]);

  const upload = async (file) => {
    setBusy("upload");
    try {
      await api.ppSave(runNumber, WF, file, file.name);
      await load();
      onChanged?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };
  const remove = async () => {
    const name = report?.file?.name || savedName;
    if (!name || !window.confirm(`Remove ${name} from run ${runNumber}?`)) return;
    setBusy("remove");
    try {
      await api.ppDelete(runNumber, WF, name);
      setReport(null); setSavedName(""); setError("");
      onChanged?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  const saveReason = async (sample, text) => {
    try { setReport(await api.ppSaveReason(runNumber, sample, text)); } catch (e) { setError(e.message); }
  };

  const toggleSort = (key) => setSort((s) => (s.key !== key ? { key, dir: "asc" } : s.dir === "asc" ? { key, dir: "desc" } : { key: null, dir: null }));

  const samples = report?.samples || [];
  const view = useMemo(() => {
    const q = query.trim().toLowerCase();
    let rows = samples.map((s, i) => ({ ...s, rowNo: i + 1 }))
      .filter((s) => (fStatus === "all" || s.status.key === fStatus) && (!q || s.sample.toLowerCase().includes(q)));
    if (sort.key) {
      const m = sort.dir === "asc" ? 1 : -1;
      rows = [...rows].sort((a, b) => ((a[sort.key] ?? -Infinity) - (b[sort.key] ?? -Infinity)) * m);
    }
    return rows;
  }, [samples, query, fStatus, sort]);

  const download = async () => {
    setBusy("download");
    try {
      const head = ["S.No", "Sample_ID", ...GROUPS.flatMap((g) => g.cols.map((c) => `${g.label} ${c.head}`)), "QC_Status", "Status detail", "Reason for fail"];
      const rows = view.map((s) => [String(s.rowNo), s.sample, ...VALUE_COLS.map((c) => (s[c.key] == null ? "" : String(s[c.key]))), s.status.pass === true ? "PASS" : s.status.pass === false ? "FAIL" : "UNDEFINED", s.status.label, s.reason_typed || (s.status.pass === true ? "-" : s.reason)]);
      const blob = await api.ppXlsx([{ name: "Run summary", rows: [head, ...rows] }],
        { name: `${runNumber}_preprocessing_run_summary.xlsx`, run: runNumber });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${runNumber}_preprocessing_run_summary.xlsx`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  const downloadReport = async () => {
    setBusy("report");
    try {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await api.ppRunSummaryPdf(runNumber));
      a.download = `Pre-processing_QC_Report_${runNumber}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  if (loading) {
    return (
      <div className="rounded-2xl bg-white border border-slate-200 shadow-sm p-6 space-y-3 animate-pulse" aria-busy="true">
        <div className="h-5 w-48 rounded bg-slate-200" /><div className="h-48 rounded-xl bg-slate-100" />
      </div>
    );
  }

  const canConfigure = CONFIG_ROLES.includes(role);
  const counts = report?.counts || { shown: 0, pass: 0, fail: 0, skipped: 0 };
  const cfg = report?.config;
  // The cells that set a non-Laboratory status (as in the Fastp table): the parameters whose tier is the sample's status.
  const culpritCols = (s) => {
    const st = s.status;
    if (!cfg || st.key === "laboratory") return new Set();
    return new Set(Object.entries(st.details || {}).filter(([, k]) => k === st.key).map(([p]) => report.param_column[p]));
  };
  const pct = counts.shown ? Math.round((counts.pass / counts.shown) * 100) : 0;

  const table = (
    <div className={full ? "fixed inset-0 z-[100] bg-white p-4 flex flex-col gap-2" : "space-y-2"}>
      {full && (
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-sm font-bold text-slate-800">Pre-processing · {runNumber} · {view.length} samples</span>
          <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" onClick={() => setFull(false)} title="Exit full screen (Esc)">
            <Icon name="x" size={13} /> Exit full screen
          </button>
        </div>
      )}
      <div className={`table-scroll border border-slate-200 rounded-lg overflow-auto min-h-[16rem] ${full ? "flex-1" : "max-h-[calc(100vh-22rem)]"}`}>
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th rowSpan={2} className={`${TH} sticky left-0 z-20 bg-slate-50 w-10`}>#</th>
              <th rowSpan={2} className={`${TH} sticky left-10 z-20 bg-slate-50 border-r border-slate-200`}>Sample_ID</th>
              {GROUPS.map((g) => (
                <th key={g.label} colSpan={g.cols.length} className={`${TH} text-center border-l border-slate-200`}>{g.label}</th>
              ))}
              <th rowSpan={2} className={`${TH} border-l border-slate-200`}>Status</th>
              <th rowSpan={2} className={TH}>Reason for fail</th>
            </tr>
            <tr>
              {GROUPS.flatMap((g) => g.cols.map((c, k) => {
                const on = sort.key === c.key;
                return (
                  <th key={c.key} className={`${TH} ${k === 0 ? "border-l border-slate-200" : ""}`} aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                    <button type="button" onClick={() => toggleSort(c.key)} title="Sort (click: low→high, again: high→low, again: file order)"
                      className={`inline-flex items-center gap-1 rounded px-1 -mx-1 uppercase tracking-wide hover:bg-slate-200/70 hover:text-brand-800 ${on ? "text-brand-700" : ""}`}>
                      {c.head}<SortArrows dir={on ? sort.dir : null} />
                    </button>
                  </th>
                );
              }))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {view.length === 0 ? (
              <tr><td colSpan={VALUE_COLS.length + 4} className="px-4 py-10 text-center text-sm text-slate-500">No samples match.</td></tr>
            ) : view.map((s) => {
              const tint = STICKY_TINT[s.status.color] || "bg-white";
              const culprit = culpritCols(s);
              return (
                <tr key={s.sample} className={`group hover:bg-slate-50 ${ROW_TINT[s.status.color] || ""}`}>
                  <td className={`${TD} sticky left-0 z-[5] ${tint} text-slate-400`}>{s.rowNo}</td>
                  <td className={`${TD} sticky left-10 z-[5] ${tint} border-r border-slate-200 font-mono text-xs whitespace-nowrap`}>{s.sample}</td>
                  {GROUPS.flatMap((g) => g.cols.map((c, k) => (
                    <td key={c.key} className={`${TD} ${k === 0 ? "border-l border-slate-100" : ""}`}>
                      <span className={`inline-block rounded-md border px-2 py-0.5 font-mono text-xs tabular-nums whitespace-nowrap ${
                        culprit.has(c.key)
                          ? HL[s.status.color] || HL.grey
                          : "border-slate-200 bg-white text-slate-800"}`}>
                        {c.render(s[c.key])}
                      </span>
                    </td>
                  )))}
                  <td className={`${TD} border-l border-slate-100`}><StatusChip status={s.status} config={cfg} /></td>
                  <td className={`${TD} min-w-[14rem]`}>
                    <ReasonCell auto={s.reason || ""} typed={s.reason_typed} canEdit={CONFIG_ROLES.includes(role)} label={`Reason for fail of ${s.sample}`}
                      onSave={(text) => saveReason(s.sample, text)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <section className="card p-4 sm:p-5 space-y-4">
      {/* Title row, laid out like the Fastp stage: title left, count + tools right. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-lg font-bold text-slate-900 mr-auto">Pre-processing (Run summary)</h2>
        {report && (
          <>
            <span className={`text-xs font-semibold whitespace-nowrap ${counts.pass === counts.shown ? "text-emerald-700" : "text-slate-700"}`}>
              {counts.pass === counts.shown ? "✓ " : ""}{counts.pass} of {counts.shown} samples pass
            </span>
            <span className="h-1.5 w-20 rounded-full bg-slate-200 overflow-hidden" aria-hidden="true">
              <span className="block h-full bg-emerald-500" style={{ width: `${pct}%` }} />
            </span>
            {view.length !== counts.shown && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{view.length}</b> of {counts.shown}</span>}
            <label className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample" aria-label="Search samples"
                className="h-7 w-44 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
            </label>
            <FilterMenu value={fStatus} onChange={setFStatus} counts={counts} tiers={cfg?.tiers || []} />
            <button type="button" className="btn-ghost !h-7 !w-7 !p-0 grid place-items-center" onClick={() => setFull(true)} title="View table full screen" aria-label="Full screen">
              <Icon name="expand" size={14} />
            </button>
            <MoreMenu small items={[
              ...(canConfigure ? [{ label: "Configure thresholds", icon: "notepadPen", onClick: () => setCfgOpen(true) }] : []),
              { label: "Replace file", icon: "upload", onClick: () => replaceInput.current?.click() },
              { label: "Remove file", icon: "trash", danger: true, onClick: remove },
            ]} />
            <button type="button" onClick={download} disabled={busy === "download"}
              className="h-7 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-60">
              {busy === "download" ? <Spinner /> : <Icon name="download" size={13} />} Download
            </button>
            <button type="button" onClick={downloadReport} disabled={busy === "report"}
              className="h-7 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-60">
              {busy === "report" ? <Spinner /> : <Icon name="file" size={13} />} QC Report
            </button>
            <input ref={replaceInput} type="file" accept={ACCEPT} className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
          </>
        )}
      </div>

      {error && <Alert kind="error" onDismiss={() => setError("")}>{error}</Alert>}

      {!report ? (
        <>
          {savedName && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
              Saved file: <span className="font-mono">{savedName}</span>
              <button type="button" className="font-semibold text-rose-700 hover:underline" onClick={remove}>Remove it</button>
              or upload the right file below.
            </div>
          )}
          <UploadBox busy={busy === "upload"} onFile={upload} />
        </>
      ) : (
        <>
          {/* File + run details */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
            <span className="inline-flex items-center gap-1.5"><Icon name="file" size={14} /> <span className="font-mono text-slate-700">{report.file.name}</span></span>
            <span>{formatBytes(report.file.size)} · uploaded {timeAgo(report.file.saved_at)}</span>
            {report.run_info.date && <span>Sequenced {report.run_info.date}</span>}
            {report.totals.Recipe && <span>Recipe {report.totals.Recipe}</span>}
            {busy === "upload" && <span className="inline-flex items-center gap-1"><Spinner /> Replacing…</span>}
          </div>
          {!report.run_matches && (
            <Alert kind="warn">
              This file's flowcell is <span className="font-mono">{report.run_info.flowcell || "unknown"}</span>, which doesn't mention run <b>{runNumber}</b>. Check it's the right file.
            </Alert>
          )}

          {/* Run totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
            {TOTAL_TILES.map(([label, get]) => (
              <div key={label} className="rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2">
                <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
                <div className="text-base font-bold text-slate-900 tabular-nums">{get(report.totals)}</div>
              </div>
            ))}
          </div>

          {/* Thresholds in use */}
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-semibold">Status from the Pre-processing thresholds:</span>
            {(cfg?.parameters || []).filter((p) => p.enabled).map((p) => {
              const t = p.tiers.laboratory;
              return (
                <span key={p.key} className="rounded-full bg-slate-100 px-2.5 py-0.5">
                  {p.label} {t.min != null ? `${t.min_inclusive ? "≥" : ">"} ${t.min}` : ""}{t.max != null ? ` ${t.max_inclusive ? "≤" : "<"} ${t.max}` : ""} {p.unit === "%" ? "%" : p.unit}
                </span>
              );
            })}
            <span className="text-slate-400">(Laboratory)</span>
            {canConfigure && <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => setCfgOpen(true)}>Configure</button>}
            <span className="ml-auto text-slate-400">{report.sample_prefix || "AND-TP / CAG-TP"} libraries only · {counts.skipped} other rows in the file not shown</span>
          </div>
          {cfgOpen && (
            <ThresholdDialog analysis={THRESHOLDS} title="Configure thresholds — Pre-processing"
              note="Status uses the sequencer run summary (Output Reads are read pairs)."
              onClose={() => setCfgOpen(false)}
              onSaved={async () => { setCfgOpen(false); await load(); }} />
          )}

          {full ? createPortal(table, document.body) : table}
        </>
      )}
    </section>
  );
}
