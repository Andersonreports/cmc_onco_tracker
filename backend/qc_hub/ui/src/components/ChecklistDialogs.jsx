import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api, downloadTrackerList } from "../api";
import { Alert, Icon, Spinner } from "./ui";

const FIELDS = ["collected_by", "received", "project_file_status"];
const YES_NO = new Set(["project_file_status"]);

export function Modal({ title, subtitle, onClose, children, wide = false, actions = null, expandable = false, fill = false, extraWide = false, toolbar = null }) {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/45 p-0 ${full ? "" : "sm:p-6"}`} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title}
        className={`bg-white w-full flex flex-col shadow-2xl overflow-hidden ${full ? "h-full" : `${fill ? "h-[92vh] sm:max-w-5xl" : `${extraWide ? "sm:max-w-6xl" : wide ? "sm:max-w-3xl" : "sm:max-w-lg"} max-h-[90vh] sm:max-h-[85vh]`} rounded-t-2xl sm:rounded-2xl`}`}>
        <header className="flex items-start gap-3 px-5 py-4 border-b border-slate-200">
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold text-slate-900">{title}</h2>
            {subtitle && <p className="text-sm text-slate-500">{subtitle}</p>}
          </div>
          {actions}
          {expandable && (
            <button className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" onClick={() => setFull((f) => !f)}
              aria-label={full ? "Exit full screen" : "Full screen"} title={full ? "Exit full screen" : "Full screen"}>
              <Icon name={full ? "shrink" : "expand"} size={18} />
            </button>
          )}
          <button className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
        </header>
        {toolbar}
        <div className={`flex-1 ${fill ? "min-h-0 overflow-hidden" : "overflow-auto"}`}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}

const inputCls = "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-500";

/** Every field of one sample's checklist, as on the form (read-only). */
function AllFields({ detail }) {
  if (!detail) return <div className="mt-4 py-4 flex justify-center"><Spinner /></div>;
  return (
    <div className="mt-4 space-y-4 border-t border-slate-100 pt-4">
      {detail.sections.map((sec) => (
        <section key={sec.name}>
          <h3 className="text-[0.7rem] font-bold uppercase tracking-wide text-slate-500 mb-1.5">{sec.name}</h3>
          <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {sec.fields.map((f) => (
              <div key={f.label} className="min-w-0 rounded-md bg-slate-50 px-2.5 py-1.5">
                <dt className="text-[0.7rem] text-slate-500 leading-tight">{f.label}</dt>
                <dd className={`text-sm leading-snug break-words ${f.value ? "font-medium text-slate-800" : "text-slate-300"}`}>
                  {f.value || "—"}{f.on && <span className="ml-1.5 text-[0.7rem] font-normal text-slate-400">{f.on}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}

/** One matching sample, with the four hand-over details to fill in. */
function MatchCard({ s, labels, team, onSaved, detail, showAll }) {
  const [form, setForm] = useState(s.extra);
  const [other, setOther] = useState({}); // field -> "Other" picked from its list
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const changed = FIELDS.filter((f) => (form[f] || "") !== (s.extra[f] || ""));
  const set = (f, v) => { setForm((x) => ({ ...x, [f]: v })); setSaved(false); };

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const out = await api.checklistTracker.updateSample(s.run_number, s.sample_id, Object.fromEntries(changed.map((f) => [f, form[f] || ""])));
      setForm(out.extra); setSaved(true); onSaved(s, out.extra);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const label = (f) => <span className="block text-xs font-semibold text-slate-600 mb-1">{labels[f]}</span>;
  // A name already on the sample stays selectable even if it has since left the team list.
  const person = (f) => (
    <label key={f} className="block">{label(f)}
      <select value={form[f] || ""} onChange={(e) => set(f, e.target.value)} className={inputCls}>
        <option value="">—</option>
        {form[f] && !team.includes(form[f]) && <option>{form[f]}</option>}
        {team.map((n) => <option key={n}>{n}</option>)}
      </select>
    </label>
  );
  // Yes / No, or "Other" with a box to type in.
  const yesNo = (f) => {
    const value = form[f] || "";
    const typed = other[f] || (value !== "" && value !== "Yes" && value !== "No");
    return (
      <div key={f}>
        <label className="block">{label(f)}
          <select value={typed ? "Other" : value} className={inputCls}
            onChange={(e) => { const v = e.target.value; setOther((o) => ({ ...o, [f]: v === "Other" })); set(f, v === "Other" ? "" : v); }}>
            <option value="">—</option><option>Yes</option><option>No</option><option>Other</option>
          </select>
        </label>
        {typed && <input autoFocus={other[f]} value={value} maxLength={200} placeholder="Type the status" aria-label={`${labels[f]}: other`}
          onChange={(e) => set(f, e.target.value)} className={`${inputCls} mt-2`} />}
      </div>
    );
  };

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <span className="font-semibold tabular-nums tracking-tight text-slate-900">{s.anderson_id}</span>
        <span className="text-sm text-slate-500">· Gen ID <b className="text-slate-700">{s.gen_id || "—"}</b></span>
        <span className="rounded-md bg-teal-700 text-white font-mono font-bold text-xs px-2 py-0.5">{s.run_number}</span>
        {s.qc && <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${s.qc === "PASS" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>{s.qc}</span>}
        <span className="text-xs text-slate-400 truncate">{s.sample_name}</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {person("collected_by")}
        {person("received")}
        {yesNo("project_file_status")}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" className="btn-primary !py-1.5 !px-3 text-xs" disabled={busy || !changed.length} onClick={save}>
          {busy ? <Spinner /> : <Icon name="check" size={14} />} Save
        </button>
        {saved && !changed.length && <span className="text-xs font-semibold text-emerald-700">Saved</span>}
        {error && <span className="text-xs text-rose-700">{error}</span>}
      </div>
      {showAll && <AllFields detail={detail} />}
    </li>
  );
}

/** Assigns the hand-over details to the samples picked by searching; a field left at "no change" is not touched. */
export function AssignDialog({ initial, current = null, samples, labels, team, onSaved, onClose }) {
  const idOf = (s) => `${s.run_number}:${s.sample_id}`;
  const open = samples.find((s) => s.sample_id === current); // the checklist on screen, when opened from one
  const [picked, setPicked] = useState(() => new Set((open ? [open] : samples.filter(initial)).map(idOf)));
  const [q, setQ] = useState("");
  const [form, setForm] = useState({});
  const [other, setOther] = useState(false); // "Other" picked for the project file status
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const listed = samples.filter((s) => picked.has(idOf(s)));
  const term = q.trim().toLowerCase();
  const found = term ? samples.filter((s) => [s.anderson_id, s.gen_id, s.sample_name, s.sample_id, s.run_number].some((v) => String(v || "").toLowerCase().includes(term))) : [];
  const allFound = found.length > 0 && found.every((s) => picked.has(idOf(s)));
  const pick = (rows, on) => setPicked((p) => { const n = new Set(p); rows.forEach((s) => (on ? n.add(idOf(s)) : n.delete(idOf(s)))); return n; });
  const chosen = Object.fromEntries(FIELDS.filter((f) => (form[f] || "").trim()).map((f) => [f, form[f]]));
  const replaced = listed.filter((s) => Object.entries(chosen).some(([f, v]) => s.extra[f] && s.extra[f] !== v)).length;
  const set = (f, v) => setForm((x) => ({ ...x, [f]: v }));

  const save = async () => {
    setBusy(true); setError(null);
    const selection = {};
    listed.forEach((s) => { (selection[s.run_number] ||= []).push(s.sample_id); });
    try { await api.checklistTracker.assignSamples(selection, chosen); await onSaved(); onClose(); }
    catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <Modal wide expandable title="Assign checklists" onClose={onClose}
      subtitle={`${listed.length} sample${listed.length === 1 ? "" : "s"} selected`}>
      <div className="px-5 py-4 space-y-3">
        {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
        {open && (
          <div role="group" aria-label="Which checklists" className="flex flex-wrap gap-2">
            {[[`This checklist (${open.anderson_id || open.sample_id})`, [open]], [`All ticked samples (${samples.filter(initial).length})`, samples.filter(initial)]].map(([text, rows]) => {
              const on = rows.length === picked.size && rows.every((s) => picked.has(idOf(s)));
              return (
                <button key={text} type="button" aria-pressed={on} onClick={() => setPicked(new Set(rows.map(idOf)))}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold ${on ? "border-brand-700 bg-brand-700 text-white" : "border-slate-300 bg-white text-slate-600 hover:border-brand-400"}`}>
                  {text}
                </button>
              );
            })}
          </div>
        )}
        <div>
          <input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} className={inputCls}
            placeholder="Search samples by Anderson ID, Gen ID, name or run…" aria-label="Search samples" />
          {term && (
            <div className="mt-2 rounded-lg border border-slate-300">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
                <span className="text-slate-500">{found.length} found{found.length > 50 ? " · first 50 shown" : ""}</span>
                {found.length > 0 && (
                  <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => pick(found, !allFound)}>
                    {allFound ? "Unselect" : "Select"} all {found.length}
                  </button>
                )}
              </div>
              <div className="max-h-44 overflow-auto divide-y divide-slate-100">
                {found.slice(0, 50).map((s) => (
                  <label key={idOf(s)} className="flex items-center gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-slate-50">
                    <input type="checkbox" className="h-4 w-4 rounded border-slate-300 accent-brand-700" checked={picked.has(idOf(s))} onChange={(e) => pick([s], e.target.checked)} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-slate-800">{s.anderson_id || s.sample_id}</span>
                      <span className="block truncate text-xs text-slate-500">{[s.gen_id, s.sample_name].filter(Boolean).join(" · ")}</span>
                    </span>
                    <span className="font-mono text-xs text-slate-500">{s.run_number}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          {listed.length > 0 && (
            <button type="button" className="mt-1.5 text-xs font-semibold text-slate-600 hover:underline" onClick={() => setPicked(new Set())}>Clear selection</button>
          )}
        </div>
        {listed.length === 1 && (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold tabular-nums tracking-tight text-slate-900">{listed[0].anderson_id || listed[0].sample_id}</span>
              <span className="text-sm text-slate-500">· Gen ID <b className="text-slate-700">{listed[0].gen_id || "—"}</b></span>
              <span className="rounded-md bg-teal-700 text-white font-mono font-bold text-xs px-2 py-0.5">{listed[0].run_number}</span>
              {listed[0].qc && <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${listed[0].qc === "PASS" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>{listed[0].qc}</span>}
              <span className="text-xs text-slate-400 truncate">{listed[0].sample_name}</span>
            </div>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
        {FIELDS.map((f) => (
          <div key={f}>
            <label className="block">
              <span className="block text-xs font-semibold text-slate-600 mb-1">{labels[f]}</span>
              <select className={inputCls} value={YES_NO.has(f) && other ? "Other" : form[f] || ""}
                onChange={(e) => { const v = e.target.value; if (YES_NO.has(f)) setOther(v === "Other"); set(f, v === "Other" ? "" : v); }}>
                <option value="">—</option>
                {YES_NO.has(f) ? <><option>Yes</option><option>No</option><option>Other</option></> : team.map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
            {YES_NO.has(f) && other && (
              <input autoFocus value={form[f] || ""} maxLength={200} placeholder="Type the status" aria-label={`${labels[f]}: other`}
                onChange={(e) => set(f, e.target.value)} className={`${inputCls} mt-2`} />
            )}
          </div>
        ))}
        </div>
        {replaced > 0 && <p className="text-xs font-semibold text-amber-700">{replaced} sample{replaced === 1 ? " already has a different value" : "s already have a different value"}, which will be replaced.</p>}
        <button type="button" className="btn-primary !py-1.5 !px-3 text-xs" disabled={busy || !Object.keys(chosen).length || !listed.length} onClick={save}>
          {busy ? <Spinner /> : <Icon name="check" size={14} />} Save{listed.length > 1 ? ` (${listed.length} samples)` : ""}
        </button>
      </div>
    </Modal>
  );
}

/** "Assign checklists" inside one run, its samples only. It starts on the `current` one, else on `sampleIds` (all when not given). */
export function AssignButton({ runNumber, sampleIds = null, current = null, disabled = false, onSaved }) {
  const [data, setData] = useState(null); // the tracker's samples, labels and team, fetched when opened
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const open = async () => {
    setBusy(true); setError(null);
    try { setData(await api.checklistTracker.dashboard()); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs whitespace-nowrap" disabled={disabled || busy} onClick={open}>
        {busy ? <Spinner /> : <Icon name="users" size={14} />} Assign checklists
      </button>
      {error && <span className="text-xs text-rose-700">{error}</span>}
      {data && <AssignDialog samples={data.samples.filter((s) => s.run_number === runNumber)} labels={data.extra_labels} team={data.team}
        current={current} initial={(s) => !sampleIds || sampleIds.includes(s.sample_id)} onSaved={onSaved || (() => {})} onClose={() => setData(null)} />}
    </>
  );
}

export function SearchDialog({ title = "Sample details", searched, matches, labels, team, onSaved, onClose }) {
  const [showAll, setShowAll] = useState(false);
  const [details, setDetails] = useState({}); // "run:sample" -> { sections }
  const [error, setError] = useState(null);
  const keys = matches.map((s) => `${s.run_number}:${s.sample_id}`).join("|");

  useEffect(() => {
    if (!showAll) return;
    const missing = matches.filter((s) => !details[`${s.run_number}:${s.sample_id}`]);
    const byRun = {};
    missing.forEach((s) => { (byRun[s.run_number] ||= []).push(s.sample_id); });
    Object.entries(byRun).forEach(([run, ids]) => api.checklistTracker.details(run, ids)
      .then((out) => setDetails((d) => ({ ...d, ...Object.fromEntries(Object.entries(out).map(([sid, v]) => [`${run}:${sid}`, v])) })))
      .catch((e) => setError(e.message)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAll, keys]);

  const toggle = (
    <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 cursor-pointer select-none hover:bg-slate-100">
      <input type="checkbox" className="h-4 w-4 rounded border-slate-300 accent-brand-700" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
      View all fields
    </label>
  );
  return (
    <Modal wide expandable title={title} actions={toggle} onClose={onClose}
      subtitle={`${matches.length}${matches.length === 50 ? "+" : ""} sample${matches.length === 1 ? "" : "s"} for “${searched.join(", ")}”`}>
      {error && <div className="px-5 pt-4"><Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert></div>}
      {matches.length === 0
        ? <p className="p-10 text-center text-sm text-slate-500">No sample has this Gen ID or Anderson ID.</p>
        : <ul className="divide-y divide-slate-100">{matches.map((s) => {
          const key = `${s.run_number}:${s.sample_id}`;
          return <MatchCard key={key} s={s} labels={labels} team={team} onSaved={onSaved} showAll={showAll} detail={details[key]} />;
        })}</ul>}
    </Modal>
  );
}

const filterCls = "rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-brand-500";
const NOT_SET = "\u0000"; // the filter choice for an empty value; no typed name can equal it

/** The samples behind a stat card, narrowed by the filters; a row opens that sample to view or change. */
export function CardDialog({ card, samples, labels, onOpen, onClose }) {
  const listed = samples.filter(card.match);
  const [filters, setFilters] = useState({}); // q, run, qc and one per FIELDS; "" / absent = any
  const set = (key, value) => setFilters((f) => ({ ...f, [key]: value }));
  const valuesOf = (get) => [...new Set(listed.map(get).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const picks = [["run", "Run", (s) => s.run_number], ["qc", "QC", (s) => s.qc], ...FIELDS.map((f) => [f, labels[f], (s) => s.extra[f]])];
  const q = (filters.q || "").trim().toLowerCase();
  const rows = listed.filter((s) => (!q || [s.anderson_id, s.gen_id, s.sample_name].some((x) => String(x || "").toLowerCase().includes(q)))
    && picks.every(([key, , get]) => !filters[key] || (filters[key] === NOT_SET ? !get(s) : get(s) === filters[key])));
  const filtered = Object.values(filters).some(Boolean);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const excel = async () => {
    const selection = {};
    rows.forEach((s) => { (selection[s.run_number] ||= []).push(s.sample_id); });
    setBusy(true); setError(null);
    try { await downloadTrackerList(card.label, selection); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const download = (
    <button type="button" className="btn-primary !py-1.5 !px-3 text-xs whitespace-nowrap" disabled={busy || !rows.length} onClick={excel}>
      {busy ? <Spinner /> : <Icon name="download" size={14} />} Download Excel
    </button>
  );
  const toolbar = listed.length > 0 && (
    <div className="flex flex-wrap items-end gap-2 px-5 py-3 border-b border-slate-200 bg-slate-50/70">
      <label className="flex flex-col gap-1 flex-1 min-w-[12rem] text-[0.7rem] font-semibold text-slate-600">Search
        <input type="search" value={filters.q || ""} onChange={(e) => set("q", e.target.value)} placeholder="Anderson ID, Gen ID or name" className={`${filterCls} w-full font-normal`} />
      </label>
      {picks.map(([key, label, get]) => (
        <label key={key} className="flex flex-col gap-1 text-[0.7rem] font-semibold text-slate-600">{label}
          <select value={filters[key] || ""} onChange={(e) => set(key, e.target.value)} className={`${filterCls} w-32 font-normal ${filters[key] ? "!border-brand-500 !bg-brand-50" : ""}`}>
            <option value="">All</option>
            {valuesOf(get).map((v) => <option key={v} value={v}>{v}</option>)}
            {key !== "run" && key !== "qc" && <option value={NOT_SET}>Not set</option>}
          </select>
        </label>
      ))}
      <button type="button" className="btn-ghost !py-1.5 !px-3 text-xs" disabled={!filtered} onClick={() => setFilters({})}>Clear</button>
    </div>
  );
  return (
    <Modal extraWide expandable title={card.label} actions={download} toolbar={toolbar} onClose={onClose}
      subtitle={`${filtered ? `${rows.length} of ${listed.length}` : rows.length} sample${listed.length === 1 ? "" : "s"}${rows.length ? " · click one to see or change its details" : ""}`}>
      {error && <div className="px-5 pt-4"><Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert></div>}
      {rows.length === 0
        ? <p className="p-10 text-center text-sm text-slate-500">{filtered ? "No sample matches these filters." : "No sample here yet."}</p>
        : <table className="w-full text-sm">
          <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>{["Anderson ID", "Gen ID", "Run", ...FIELDS.map((f) => labels[f])].map((h) => <th key={h} className="px-3 py-2.5 font-semibold">{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((s) => (
              <tr key={`${s.run_number}:${s.sample_id}`} className="cursor-pointer hover:bg-slate-50" onClick={() => onOpen(s)}>
                <td className="px-3 py-2">
                  <button type="button" className="font-semibold text-brand-700 hover:underline">{s.anderson_id || s.sample_id}</button>
                  <div className="text-xs text-slate-400">{s.sample_name}</div>
                </td>
                <td className="px-3 py-2 text-slate-700">{s.gen_id || "—"}</td>
                <td className="px-3 py-2 font-mono text-xs">{s.run_number}</td>
                {FIELDS.map((f) => <td key={f} className="px-3 py-2 text-slate-700">{s.extra[f] || "—"}</td>)}
              </tr>
            ))}
          </tbody>
        </table>}
    </Modal>
  );
}

export function TeamDialog({ team, onClose, onSaved }) {
  const [text, setText] = useState(team.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const save = async () => {
    setBusy(true); setError(null);
    try { const out = await api.checklistTracker.saveTeam(text.split("\n")); onSaved(out.names); onClose(); }
    catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <Modal title="Team members" subtitle="The names in the “Checklist Given To” and “Received By” dropdowns. One name per line." onClose={onClose}>
      <div className="p-5 space-y-3">
        {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} className={`${inputCls} font-sans`} placeholder={"Ravi K\nMeena S"} autoFocus />
        <div className="flex justify-end gap-2">
          <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={onClose}>Cancel</button>
          <button className="btn-primary !py-1.5 !px-3 text-xs" disabled={busy} onClick={save}>{busy ? <Spinner /> : <Icon name="check" size={14} />} Save team</button>
        </div>
      </div>
    </Modal>
  );
}
