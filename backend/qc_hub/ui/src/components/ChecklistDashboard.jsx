import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, downloadChecklistExport, downloadChecklistPdf, downloadChecklistZip, downloadTrackerDashboard } from "../api";
import { Alert, Icon, Spinner } from "./ui";
import { BigCard, Block, SmallCard } from "./TotalWorkDone";
import { AssignDialog, CardDialog, Modal, SearchDialog, TeamDialog } from "./ChecklistDialogs";

export const STATES = [
  { id: "not_started", label: "Not started", tone: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  { id: "in_progress", label: "In progress", tone: "bg-amber-50 text-amber-700", dot: "bg-amber-500" },
  { id: "complete", label: "Complete", tone: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
];
export const STATE = Object.fromEntries(STATES.map((s) => [s.id, s]));

export function StatePill({ id }) {
  const s = STATE[id];
  return <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${s.tone}`}><span className={`w-1.5 h-1.5 rounded-full ${s.dot}`} />{s.label}</span>;
}

export const NO_FILTERS = { q: "", chip: "all" };
// The filter chips above the list: (id, label, which runs it keeps, which samples it keeps).
const CHIPS = [
  ["all", "All", () => true, () => true],
  ...STATES.map((st) => [st.id, st.label, (r) => r.state === st.id, (s) => s.state === st.id]),
  ["fails", "Has fails", (r) => r.qc_fail > 0, (s) => s.qc === "FAIL"],
  // Sample view only (no run test):
  ["unassigned", "Not given", null, (s) => !s.extra.collected_by],
  ["unreceived", "Not received", null, (s) => !s.extra.received],
  ["undownloaded", "Not downloaded", null, (s) => !s.downloaded],
];

const day = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-") : "";
};

const PILL = "rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap";
const CHECKBOX = "h-4 w-4 rounded border-slate-300 accent-brand-700 cursor-pointer";
const keyOf = (s) => `${s.run_number}:${s.sample_id}`;
const names = (s, t) => [s.anderson_id, s.gen_id, s.sample_name].some((x) => String(x || "").toLowerCase().includes(t));

/** Post-processing → Checklist, on one page: a Run view / Sample view switch, that view's totals, one search, and the list.
 *  A run opens its Checklist sheet, a sample its hand-over details; ticked runs download together (ZIP of PDFs). */
export default function ChecklistDashboard({ refreshKey, filters, setFilters, onOpen }) {
  const [data, setData] = useState(null);
  const [meta, setMeta] = useState({}); // run_number -> { submitted, date } from the runs list
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [pickedSamples, setPickedSamples] = useState(() => new Set()); // Sample view's ticks
  const [view, setView] = useState("run"); // run | sample
  const [oneRun, setOneRun] = useState(""); // Sample view's run dropdown; "" = all runs
  const [card, setCard] = useState(null); // the count whose samples are listed
  const [runCard, setRunCard] = useState(null); // the count whose runs are listed
  const [openKey, setOpenKey] = useState(null); // the sample whose details are open
  const [assign, setAssign] = useState(null); // which samples start ticked in the Assign dialog
  const [teamOpen, setTeamOpen] = useState(false);

  const load = useCallback(() => api.checklistTracker.dashboard().then((d) => { setData(d); setError(null); }).catch((e) => setError(e.message)), []);
  useEffect(() => {
    load();
    api.consolidatedRuns().then((rs) => setMeta(Object.fromEntries(rs.map((r) => [r.run_number, { submitted: r.submitted, date: day(r.updated_at || r.created_at) }])))).catch(() => {});
  }, [load, refreshKey]);

  const term = filters.q.trim().toLowerCase();
  // {run_number: the samples the search names}; from 3 letters on, so "1" does not match every ID.
  const found = useMemo(() => {
    const out = {};
    if (term.length >= 3) (data?.samples || []).forEach((s) => { if (names(s, term)) (out[s.run_number] ||= []).push(s); });
    return out;
  }, [data, term]);

  if (error && !data) return <Alert kind="error">{error}</Alert>;
  if (!data) return <div className="py-10 flex justify-center"><Spinner /></div>;

  const all = data.samples;
  const chips = CHIPS.filter((c) => view !== "run" || c[2]);
  const chip = chips.find(([id]) => id === filters.chip) || chips[0];
  const searchedRuns = data.runs.filter((r) => !term || found[r.run_number] || [r.run_number, r.run_no].some((x) => String(x || "").toLowerCase().includes(term)));
  const searchedSamples = all.filter((s) => !oneRun || s.run_number === oneRun).filter((s) => !term || names(s, term) || s.run_number.toLowerCase().includes(term));
  const runs = chip[2] ? searchedRuns.filter(chip[2]) : searchedRuns;
  const samples = searchedSamples.filter(chip[3]);
  const byRun = view === "run";
  const shownSamples = byRun ? all.filter((s) => runs.some((r) => r.run_number === s.run_number)) : samples;
  const active = !!filters.q || chip[0] !== "all" || (view === "sample" && !!oneRun);
  const shownPicked = runs.filter((r) => picked.has(r.run_number));
  const allPicked = runs.length > 0 && shownPicked.length === runs.length;
  const tickedSamples = samples.filter((s) => pickedSamples.has(keyOf(s)));
  const allSamplesPicked = samples.length > 0 && tickedSamples.length === samples.length;
  const toggleSample = (key) => setPickedSamples((p) => { const n = new Set(p); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const toggleAllSamples = () => setPickedSamples(allSamplesPicked ? new Set() : new Set(samples.map(keyOf)));
  const ticked = byRun ? shownPicked.length : tickedSamples.length;
  const tickedText = `${ticked} ticked ${byRun ? "run" : "sample"}${ticked === 1 ? "" : "s"}`;
  const toggle = (rn) => setPicked((p) => { const n = new Set(p); if (n.has(rn)) n.delete(rn); else n.add(rn); return n; });
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(runs.map((r) => r.run_number)));
  const opened = openKey && all.find((s) => keyOf(s) === openKey);

  const run = async (key, fn) => {
    setBusy(key); setError(null);
    try { await fn(); await load(); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const exportShown = () => {
    if (!active && !ticked) return downloadChecklistExport(null);
    const selection = {};
    if (byRun) (ticked ? shownPicked : runs).forEach((r) => { selection[r.run_number] = null; });
    else (ticked ? tickedSamples : samples).forEach((s) => { (selection[s.run_number] ||= []).push(s.sample_id); });
    return downloadChecklistExport(selection);
  };
  const list = (label, rows) => { const keys = new Set(rows.map(keyOf)); setCard({ label, match: (s) => keys.has(keyOf(s)) }); };
  const stat = (label, keep) => () => list(label, all.filter(keep));
  const count = (keep) => all.filter(keep).length;
  const total = all.length;
  const given = count((s) => s.extra.collected_by), received = count((s) => s.extra.received);
  const downloaded = count((s) => s.downloaded);
  const submitted = data.runs.filter((r) => meta[r.run_number]?.submitted).length;
  const runCount = (id) => data.runs.filter(CHIPS.find((c) => c[0] === id)[2]).length;
  const runStat = (label, keep) => () => setRunCard({ label, keep });
  const chipKeep = (id) => CHIPS.find((c) => c[0] === id)[2];
  const listedRuns = runCard ? data.runs.filter(runCard.keep) : [];
  const onSaved = (s, extra) => {
    setData((d) => ({ ...d, samples: d.samples.map((x) => (keyOf(x) === keyOf(s) ? { ...x, extra } : x)) }));
    load();
  };

  return (
    <div className="space-y-5">
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}

      <div role="tablist" aria-label="View" className="inline-flex rounded-xl bg-slate-100 p-1 ring-1 ring-inset ring-slate-200">
        {[["run", "Run view", "file"], ["sample", "Sample view", "listChecks"]].map(([id, label, icon]) => (
          <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => setView(id)}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition ${view === id ? "bg-white text-brand-700 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}>
            <Icon name={icon} size={15} /> {label}
          </button>
        ))}
      </div>

      <Block title="Checklist tracker">
        {byRun ? (
          <>
            <div className="stat-grid-lg">
              <BigCard label="Total runs" onOpen={runStat("Total runs", () => true)} art="runs" tone="blue" value={data.runs.length} caption={data.runs.length === 1 ? "run" : "runs"} />
              <BigCard label="Total checklists" onOpen={stat("Total checklists", () => true)} art="samples" tone="violet" value={total} caption={total === 1 ? "sample" : "samples"} />
              <SmallCard label="Submitted" noun="runs" onOpen={runStat("Submitted runs", (r) => meta[r.run_number]?.submitted)} icon="pass" tone="teal" value={submitted} note={`${data.runs.length - submitted} not submitted yet`} />
              <SmallCard label="Samples failed QC" onOpen={stat("Samples failed QC", (s) => s.qc === "FAIL")} icon="fail" tone="red" value={count((s) => s.qc === "FAIL")} note={`${count((s) => s.qc === "PASS")} passed`} />
            </div>
            <div className="stat-grid-sm">
              <SmallCard label="Not started" noun="runs" onOpen={runStat("Not started", chipKeep("not_started"))} icon="layers" tone="slate" value={runCount("not_started")} note="No step filled in" />
              <SmallCard label="In progress" noun="runs" onOpen={runStat("In progress", chipKeep("in_progress"))} icon="users" tone="teal" value={runCount("in_progress")} note="Partly filled in" />
              <SmallCard label="Complete" noun="runs" onOpen={runStat("Complete", chipKeep("complete"))} icon="pass" tone="green" value={runCount("complete")} note="Every step filled in" />
              <SmallCard label="Has fails" noun="runs" onOpen={runStat("Has fails", chipKeep("fails"))} icon="fail" tone="red" value={runCount("fails")} note="Runs with a failed sample" />
            </div>
          </>
        ) : (
          <>
            <div className="stat-grid-lg">
              <BigCard label="Total checklists" onOpen={stat("Total checklists", () => true)} art="samples" tone="violet" value={total} caption={total === 1 ? "sample" : "samples"} />
              <SmallCard label="Downloaded" onOpen={stat("Downloaded", (s) => s.downloaded)} icon="layers" tone="blue" value={downloaded} note={`${total - downloaded} not downloaded yet`} />
              <SmallCard label="Checklist Given To" onOpen={stat("Checklist Given To", (s) => s.extra.collected_by)} icon="users" tone="teal" value={given} note={`${total - given} not given yet`} />
            </div>
            <div className="stat-grid-sm">
              <SmallCard label="Checklists received" onOpen={stat("Checklists received", (s) => s.extra.received)} icon="pass" tone="green" value={received} note={`of ${total} checklists`} />
              <SmallCard label="Checklist not received" onOpen={stat("Checklist not received", (s) => !s.extra.received)} icon="fail" tone="red" value={total - received} note="Open to see the list" />
            </div>
          </>
        )}
      </Block>

      <Block title="Checklists">
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative flex-1 min-w-[16rem] max-w-md">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"><Icon name="search" size={14} /></span>
            <input type="search" value={filters.q} onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} placeholder="Search run, Anderson ID, Gen ID or name…" aria-label="Search by run, Anderson ID, Gen ID or patient name"
              className="w-full rounded-lg border border-slate-300 bg-white pl-8 pr-3 py-1.5 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
          </label>
          {view === "sample" && (
            <select value={oneRun} onChange={(e) => setOneRun(e.target.value)} aria-label="Show one run"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 outline-none focus:ring-2 focus:ring-brand-500">
              <option value="">Run: All</option>
              {data.runs.map((r) => <option key={r.run_number} value={r.run_number}>{r.run_number}</option>)}
            </select>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs" onClick={() => setTeamOpen(true)} title="The names in the dropdowns"><Icon name="users" size={14} /> Team members</button>
            <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs whitespace-nowrap" disabled={!data.runs.length} onClick={() => {
              const runs = new Set(byRun ? shownPicked.map((r) => r.run_number) : []), keys = new Set(byRun ? [] : tickedSamples.map(keyOf));
              setAssign(() => (s) => runs.has(s.run_number) || keys.has(keyOf(s)));
            }}><Icon name="check" size={14} /> Assign checklists{ticked ? ` (${ticked})` : ""}</button>
            <ExportMenu busy={busy} count={ticked} items={[
              { key: "all", icon: "table", label: "Checklists (Excel)", hint: ticked ? `Every field, for the ${tickedText}` : "Every field of the checklists shown below", disabled: !shownSamples.length, onClick: () => run("all", exportShown) },
              { key: "tracker", icon: "download", label: "Tracker (Excel)", hint: "Run view and sample view of all runs, as one Excel", disabled: !total, onClick: () => run("tracker", downloadTrackerDashboard) },
              ...(byRun ? [{ key: "zip", icon: "file", label: shownPicked.length ? `Checklist PDFs of ${shownPicked.length} selected run${shownPicked.length === 1 ? "" : "s"} (ZIP)` : "Checklist PDFs of selected runs (ZIP)",
                hint: shownPicked.length ? "One PDF per ticked run, in one ZIP" : "Tick runs in the list to enable", disabled: !shownPicked.length,
                onClick: () => run("zip", () => downloadChecklistZip(shownPicked.map((r) => r.run_number))) }] : []),
            ]} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter">
          {chips.map(([id, label, keepRun, keepSample]) => {
            const on = chip[0] === id;
            return (
              <button key={id} type="button" aria-pressed={on} onClick={() => setFilters((f) => ({ ...f, chip: id }))}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition ${on ? "border-brand-700 bg-brand-700 text-white" : "border-slate-300 bg-white text-slate-600 hover:border-brand-400"}`}>
                {byRun || id !== "fails" ? label : "Failed"} <span className={`tabular-nums ${on ? "text-white/80" : "text-slate-400"}`}>{byRun ? searchedRuns.filter(keepRun).length : searchedSamples.filter(keepSample).length}</span>
              </button>
            );
          })}
        </div>

        {byRun && shownPicked.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-2 text-xs">
            <b className="text-brand-800">{shownPicked.length} run{shownPicked.length === 1 ? "" : "s"} selected</b>
            <button type="button" className="btn-primary !py-1 !px-3 text-xs whitespace-nowrap" disabled={!!busy}
              onClick={() => run("zip", () => downloadChecklistZip(shownPicked.map((r) => r.run_number)))}>
              {busy === "zip" ? <Spinner /> : <Icon name="download" size={14} />} Download PDFs (ZIP)
            </button>
            <button type="button" className="font-semibold text-slate-600 hover:underline" onClick={() => setPicked(new Set())}>Clear selection</button>
          </div>
        )}

        {(byRun ? runs : samples).length === 0 ? (
          <p className="card px-5 py-10 text-center text-sm text-slate-500">
            {total ? <>Nothing matches. <button className="text-brand-700 font-semibold hover:underline" onClick={() => { setFilters(NO_FILTERS); setOneRun(""); }}>Show all</button></> : "No runs have a RAW Excel yet."}
          </p>
        ) : (
          <div className="card overflow-auto max-h-[70vh]">
            {byRun
              ? <RunTable runs={runs} meta={meta} found={found} busy={busy} picked={picked} allPicked={allPicked} onToggle={toggle} onToggleAll={toggleAll}
                  onOpen={onOpen}
                  onPdf={(rn) => run(`p:${rn}`, () => downloadChecklistPdf(rn, null))}
                  onExcel={(rn) => run(`x:${rn}`, () => downloadChecklistExport({ [rn]: null }))} />
              : <SampleTable samples={samples} picked={pickedSamples} allPicked={allSamplesPicked} onToggle={toggleSample} onToggleAll={toggleAllSamples} onDetails={(s) => setOpenKey(keyOf(s))} onForm={(s) => onOpen(s.run_number, s.sample_id)} />}
          </div>
        )}
      </Block>


      {runCard && (
        <Modal wide expandable title={runCard.label} onClose={() => setRunCard(null)}
          subtitle={`${listedRuns.length} run${listedRuns.length === 1 ? "" : "s"}${listedRuns.length ? " · open one to see its checklists" : ""}`}>
          {listedRuns.length === 0
            ? <p className="p-10 text-center text-sm text-slate-500">No run here yet.</p>
            : <RunTable runs={listedRuns} meta={meta} found={{}} busy={busy} onOpen={onOpen}
                onPdf={(rn) => run(`p:${rn}`, () => downloadChecklistPdf(rn, null))}
                onExcel={(rn) => run(`x:${rn}`, () => downloadChecklistExport({ [rn]: null }))} />}
        </Modal>
      )}
      {card && <CardDialog card={card} samples={all} labels={data.extra_labels} onOpen={(s) => setOpenKey(keyOf(s))} onClose={() => { if (!opened) setCard(null); }} />}
      {opened && <SearchDialog searched={[opened.anderson_id || opened.sample_id]} matches={[opened]} labels={data.extra_labels} team={data.team} onSaved={onSaved} onClose={() => setOpenKey(null)} />}
      {assign && <AssignDialog initial={assign} samples={all} labels={data.extra_labels} team={data.team} onSaved={load} onClose={() => setAssign(null)} />}
      {teamOpen && <TeamDialog team={data.team} onClose={() => setTeamOpen(false)} onSaved={(team) => setData((d) => ({ ...d, team }))} />}
    </div>
  );
}

/** One row per run: what it is, how far it is filled in, and its downloads. */
function RunTable({ runs, meta, found, busy, picked, allPicked, onToggle, onToggleAll, onOpen, onPdf, onExcel }) {
  const download = (key, title, name, label, click) => (
    <button type="button" className="btn-ghost !py-1.5 !px-2.5 text-xs whitespace-nowrap" title={title} aria-label={title} disabled={!!busy} onClick={(e) => { e.stopPropagation(); click(); }}>
      {busy === key ? <Spinner /> : <Icon name={name} size={14} />} {label}
    </button>
  );
  const th = "px-2 py-2 font-semibold whitespace-nowrap";
  return (
    <table className="w-full text-sm">
      <thead className="sticky top-0 z-10 bg-slate-50 text-[0.7rem] uppercase tracking-wide text-slate-500">
        <tr>
          <th className="pl-4 py-2.5 w-8 border-b border-slate-200">{picked && <input type="checkbox" className={CHECKBOX} checked={allPicked} onChange={onToggleAll} aria-label="Select all runs shown" />}</th>
          <th className={`${th} text-left border-b border-slate-200`}>Run</th>
          <th className={`${th} text-left border-b border-slate-200 w-28`}>Filled in</th>
          <th className={`${th} text-left border-b border-slate-200 w-32`}>Submitted</th>
          <th className={`${th} pr-4 text-right border-b border-slate-200`}>Actions</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {runs.map((r) => {
          const rn = r.run_number, matches = found[rn];
          const done = r.counts.complete, started = done + r.counts.in_progress;
          return (
            <Fragment key={rn}>
              <tr className="cursor-pointer hover:bg-slate-50" onClick={() => onOpen(rn)}>
                <td className="pl-4 py-2.5">{picked && <input type="checkbox" className={CHECKBOX} checked={picked.has(rn)} onChange={() => onToggle(rn)} onClick={(e) => e.stopPropagation()} aria-label={`Select ${rn}`} />}</td>
                <td className="px-2 py-2.5 whitespace-nowrap">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-teal-700 text-white font-mono font-bold text-xs px-2 py-0.5">{rn}</span>
                    <span className="text-sm font-semibold text-slate-800">{r.run_no || rn}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 tabular-nums">
                    {meta[rn]?.date && <span>{meta[rn].date}</span>}
                    <span className="font-semibold text-emerald-700">{r.qc_pass} pass</span>
                    {r.qc_fail > 0 && <span className="font-semibold text-rose-700">{r.qc_fail} fail</span>}
                  </div>
                </td>
                <td className="px-2 py-2.5 text-xs text-slate-500 tabular-nums whitespace-nowrap" title={`${done} complete · ${r.counts.in_progress} in progress · ${r.counts.not_started} not started`}>
                  <span className={started ? "font-semibold text-slate-700" : ""}>{done}/{r.samples}</span>
                  {started > 0 && (
                    <div className="mt-1 h-1.5 w-24 rounded-full bg-slate-100 overflow-hidden flex">
                      <span className="bg-emerald-500" style={{ width: `${r.samples ? (done / r.samples) * 100 : 0}%` }} />
                      <span className="bg-amber-400" style={{ width: `${r.samples ? ((started - done) / r.samples) * 100 : 0}%` }} />
                    </div>
                  )}
                </td>
                <td className="px-2 py-2.5">
                  {meta[rn]?.submitted
                    ? <span className={`${PILL} inline-flex items-center gap-1 whitespace-nowrap bg-emerald-50 text-emerald-700`}><Icon name="check" size={12} /> Submitted</span>
                    : <span className={`${PILL} whitespace-nowrap bg-amber-50 text-amber-800`}>Not submitted</span>}
                </td>
                <td className="pl-2 pr-4 py-2.5">
                  <div className="flex items-center justify-end gap-1">
                    {download(`p:${rn}`, `Download the checklists of ${rn} (PDF)`, "file", "PDF", () => onPdf(rn))}
                    {download(`x:${rn}`, `Export ${rn} to Excel`, "table", "Excel", () => onExcel(rn))}
                    <button type="button" className="btn-primary !py-1.5 !px-2.5 text-xs whitespace-nowrap" aria-label={`Open ${rn}`} onClick={(e) => { e.stopPropagation(); onOpen(rn); }}>Open <Icon name="chevronRight" size={13} /></button>
                  </div>
                </td>
              </tr>
              {matches && (
                <tr>
                  <td />
                  <td colSpan={4} className="px-2 pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {matches.slice(0, 6).map((s) => (
                        <button key={s.sample_id} type="button" title="Open this sample's checklist" onClick={() => onOpen(rn, s.sample_id)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-brand-200 bg-brand-50/60 px-2.5 py-1 text-xs hover:bg-brand-100">
                          <b className="text-slate-800">{s.anderson_id || s.sample_id}</b>
                          <span className="text-slate-500">{[s.gen_id, s.sample_name].filter(Boolean).join(" · ")}</span>
                          {s.qc && <span className={`font-semibold ${s.qc === "PASS" ? "text-emerald-700" : "text-rose-700"}`}>{s.qc}</span>}
                        </button>
                      ))}
                      {matches.length > 6 && <span className="text-xs text-slate-500">+{matches.length - 6} more in this run</span>}
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** One row per sample; a row opens its hand-over details to view or change. */
function SampleTable({ samples, picked, allPicked, onToggle, onToggleAll, onDetails, onForm }) {
  return (
    <table className="w-full text-sm">
      <thead className="sticky top-0 z-10 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
        <tr><th className="pl-4 py-2.5 w-8"><input type="checkbox" className={CHECKBOX} checked={allPicked} onChange={onToggleAll} aria-label="Select all samples shown" /></th>{["Run", "Anderson ID", "Gen ID", "QC", "Downloaded", "Checklist Given To", "Checklist", ""].map((h) => <th key={h} className="px-3 py-2.5 font-semibold">{h}</th>)}</tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {samples.map((s) => (
          <tr key={keyOf(s)} className="cursor-pointer hover:bg-slate-50" onClick={() => onDetails(s)}>
            <td className="pl-4 py-2" onClick={(e) => e.stopPropagation()}><input type="checkbox" className={CHECKBOX} checked={picked.has(keyOf(s))} onChange={() => onToggle(keyOf(s))} aria-label={`Select ${s.anderson_id || s.sample_id}`} /></td>
            <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">{s.run_number}</td>
            <td className="px-3 py-2">
              <button type="button" className="font-semibold text-brand-700 hover:underline">{s.anderson_id || s.sample_id}</button>
              <div className="text-xs text-slate-400">{s.sample_name}</div>
            </td>
            <td className="px-3 py-2 text-slate-700">{s.gen_id || "—"}</td>
            <td className="px-3 py-2">{s.qc ? <span className={`${PILL} ${s.qc === "PASS" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>{s.qc}</span> : "—"}</td>
            <td className="px-3 py-2 text-xs">{s.downloaded ? `${s.downloaded.on} · ${s.downloaded.by}` : <span className="text-slate-400">Not downloaded</span>}</td>
            <td className="px-3 py-2 text-slate-700">{s.extra.collected_by || "—"}</td>
            <td className="px-3 py-2 whitespace-nowrap">{s.extra.received
              ? <span className={`${PILL} bg-emerald-50 text-emerald-700`}>Received · {s.extra.received}</span>
              : <span className={`${PILL} bg-amber-50 text-amber-700`}>Not received</span>}</td>
            <td className="px-3 py-2 text-right">
              <button type="button" className="btn-ghost !py-1 !px-2 text-xs whitespace-nowrap" title="Open this sample's checklist form" onClick={(e) => { e.stopPropagation(); onForm(s); }}>
                <Icon name="file" size={13} /> Form
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One "Export" button that opens the download choices, each with a line saying what it gives. */
function ExportMenu({ items, busy, count }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (e.type === "keydown" ? e.key === "Escape" : !ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  const working = items.some((i) => busy === i.key);
  return (
    <div ref={ref} className="relative">
      <button type="button" className="btn-primary !py-1.5 !px-3 text-xs whitespace-nowrap" aria-haspopup="menu" aria-expanded={open} disabled={!!busy && !working} onClick={() => setOpen((o) => !o)}>
        {working ? <Spinner /> : <Icon name="download" size={14} />} Export{count ? ` (${count})` : ""} <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-30 mt-1.5 w-80 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl">
          {items.map((i) => (
            <button key={i.key} type="button" role="menuitem" disabled={i.disabled || !!busy}
              onClick={() => { setOpen(false); i.onClick(); }}
              className="flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left hover:bg-slate-50 disabled:opacity-50 disabled:hover:bg-transparent">
              <span className="mt-0.5 text-brand-700"><Icon name={i.icon} size={15} /></span>
              <span>
                <span className="block text-xs font-semibold text-slate-800">{i.label}</span>
                <span className="block text-[0.7rem] text-slate-500">{i.hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
