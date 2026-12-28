import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as XLSX from "xlsx";
import { Icon } from "../ui";
import { keepExport } from "../../api";

/** Parse a csv/tsv/xlsx/xls File into [{ name, rows: string[][] }]. */
export async function readSheets(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  const wb = /^(tsv|txt|md5)$/.test(ext)
    ? XLSX.read(await file.text(), { type: "string", FS: "\t", raw: true })
    : XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
  return wb.SheetNames.map((name) => {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", raw: false, blankrows: true });
    return { name, rows: rows.map((r) => r.map((c) => (c == null ? "" : String(c)))) };
  });
}

/** Turn sheets back into a file: delimited text for tsv/csv/txt/md5, otherwise an .xlsx workbook. */
export function sheetsToFile(name, sheets) {
  const ext = name.split(".").pop().toLowerCase();
  const first = XLSX.utils.aoa_to_sheet(sheets[0]?.rows || []);
  if (/^(tsv|txt|md5)$/.test(ext)) return { name, blob: new Blob([XLSX.utils.sheet_to_csv(first, { FS: "	" })], { type: "text/tab-separated-values" }) };
  if (ext === "csv") return { name, blob: new Blob([XLSX.utils.sheet_to_csv(first)], { type: "text/csv" }) };
  const wb = XLSX.utils.book_new();
  sheets.forEach((sh, i) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sh.rows), (sh.name || `Sheet${i + 1}`).slice(0, 31)));
  const buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });
  return { name: name.replace(/\.xls$/i, "") + (/\.xlsx$/i.test(name) ? "" : ".xlsx"), blob: new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }) };
}

// Toolbar buttons: plain white, thin border, no icons; colour only for the one primary (Save) and the destructive one.
// Each variant sets its own background: two bg-* classes on one element fight (the later one in the CSS wins).
const btn = "inline-flex items-center justify-center gap-1.5 h-8 rounded-lg border px-3 text-[1.0156rem] font-semibold leading-none whitespace-nowrap shadow-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 disabled:opacity-60 disabled:cursor-not-allowed";
const plain = `${btn} bg-white border-slate-300 text-slate-700 hover:bg-slate-50 hover:border-slate-400`;
const primary = `${btn} bg-brand-600 border-brand-600 text-white hover:bg-brand-700 hover:border-brand-700`;
const selected = `${btn} bg-brand-50 border-brand-300 text-brand-700 hover:bg-brand-100`;
const colName = (i) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

/** One "Filter" button that opens a small menu of options ({ id, label, count }); closes on pick,
 *  outside click or Esc. The button shows the active option when it is not the first ("All"). */
/** "⋯" button with rarely used actions (e.g. Remove file), so they are not one stray click away.
 *  items: [{ label, icon, danger, onClick }] or a group title [{ heading }]; `small` matches the builder's h-7 stage buttons.
 *  With `label` the button is a text button ("Download ▾") instead of the "⋯". */
export function MoreMenu({ items, small = false, label = "", icon = "download" }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => !box.current?.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div ref={box} className="relative">
      {label ? (
        <button type="button" className="btn-ghost !py-1 !px-3 text-xs" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name={icon} size={14} /> {label} <Icon name="chevronDown" size={12} />
        </button>
      ) : (
        <button type="button" className={small ? plain.replace("px-3", "w-7").replace("h-8", "h-7") : plain.replace("px-3", "w-8")} aria-haspopup="menu" aria-expanded={open}
          aria-label="More actions" title="More actions" onClick={() => setOpen((v) => !v)}>
          <Icon name="moreH" size={18} />
        </button>
      )}
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-max min-w-[11rem] max-w-xs rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {items.map((it) => it.heading ? (
            <p key={it.heading} className="px-3 pt-2 pb-1 text-[0.7rem] font-bold uppercase tracking-wide text-slate-400 first:pt-1">{it.heading}</p>
          ) : (
            <button key={it.label} type="button" role="menuitem" onClick={() => { setOpen(false); it.onClick(); }}
              className={`flex w-full items-start gap-2 px-3 py-1.5 text-left text-[0.8125rem] font-medium ${it.danger ? "text-rose-600 hover:bg-rose-50" : "text-slate-700 hover:bg-slate-50"}`}>
              {it.icon && <Icon name={it.icon} size={14} className="mt-0.5 shrink-0" />}
              <span>{it.label}{it.hint && <span className="block text-[0.75rem] font-normal text-slate-400">{it.hint}</span>}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function FilterMenu({ options, value, onChange }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => !box.current?.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const cur = options.find((o) => o.id === value) || options[0];
  const active = cur.id !== options[0].id;
  const tone = (id) => (id === "fail" ? "text-rose-700" : "text-slate-700");
  return (
    <div ref={box} className="relative">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className={active ? selected : plain}>
        <Icon name="filter" size={13} /> {active ? `${cur.label} ${cur.count}` : "Filter"} <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-44 rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {options.map((o) => (
            <button key={o.id} type="button" role="menuitemradio" aria-checked={o.id === cur.id}
              onClick={() => { onChange(o.id); setOpen(false); }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[1.0156rem] hover:bg-slate-50 ${o.id === cur.id ? "font-semibold" : ""} ${tone(o.id)}`}>
              <span className="w-3.5 shrink-0 text-brand-600">{o.id === cur.id && <Icon name="check" size={13} />}</span>
              <span className="flex-1">{o.label}</span>
              <span className="text-xs text-slate-500 tabular-nums">{o.count}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Spreadsheet-style viewer for an uploaded file with edit, full screen and clear-data actions.
 * `sheets` is the file's current (possibly edited) data; `onChange(sheets)` persists edits.
 * `columns(headerRow, width)` optionally picks which column indexes to show (edits still go to the full rows).
 * `cellTone(header, value)` optionally returns extra classes for a data cell (e.g. status colours).
 * `onDownload(sheets)` replaces the built-in (unstyled) download.
 * `cellRender(header, value)` optionally returns what to show in a data cell while viewing (e.g. a status pill).
 * `freezable` adds a pin to each column header that freezes just that column while scrolling sideways;
 *  several columns can be frozen at once (viewing only).
 * `cellOptions(header)` optionally returns the allowed values of a column, edited with a dropdown. */
export default function SheetViewer({ runNumber, name, sheets: saved, persisted, saveState, savedAt, onSave, onRemove, removeMessage, columns, cellTone, cellRender, onDownload, cellOptions, rowFilter, freezable }) {
  const [draft, setDraft] = useState(saved);
  const sheets = draft;
  const edited = draft !== saved;
  const saving = saveState === "saving";
  const dirty = edited || !persisted;
  const [tab, setTab] = useState(0);
  const [editing, setEditing] = useState(false);
  const [full, setFull] = useState(false);
  const fsEl = useRef(null);
  const sheet = sheets[Math.min(tab, sheets.length - 1)];
  const rows = sheet?.rows || [];
  const width = Math.max(1, ...rows.map((r) => r.length));
  const cols = columns ? columns(rows[0] || [], width) : Array.from({ length: width }, (_, c) => c);
  // Optional row filter (e.g. All / Failing / Pass): only hides rows on screen; edits and saves use every
  // row. Off while editing, so a row being changed (or just added) never disappears.
  const [filter, setFilter] = useState("all");
  const filters = rowFilter && !editing ? rowFilter(rows) : null;
  const picked = filters && filter !== "all" ? filters.options.find((o) => o.id === filter) : null;
  // Search (viewing only): keeps the rows where any shown cell contains the text, e.g. a sample or Anderson ID.
  const [query, setQuery] = useState("");
  const q = editing ? "" : query.trim().toLowerCase();
  const head = filters ? filters.header : 0;
  const hit = (r) => !q || r <= head || cols.some((c) => String(rows[r]?.[c] ?? "").toLowerCase().includes(q));
  const visible = (r) => (!picked || r <= filters.header || picked.rows.has(r)) && hit(r);
  // Frozen columns: each pin freezes just its own column; several can be frozen at once. On screen
  // (only) the frozen columns move to the front, in file order, and stay put while the rest scroll
  // sideways behind them. Offsets come from the header cells' measured widths, re-measured after
  // every render (filters / search change widths). Columns are keyed by their sheet index `c`.
  const [frozenSet, setFrozenSet] = useState(() => new Set());
  const pinOn = freezable && !editing && cols.some((c) => frozenSet.has(c));
  const shownCols = pinOn ? [...cols.filter((c) => frozenSet.has(c)), ...cols.filter((c) => !frozenSet.has(c))] : cols;
  const thRefs = useRef([]);
  const [lefts, setLefts] = useState({});
  useLayoutEffect(() => {
    if (!pinOn) return;
    const next = {};
    let x = 0;
    shownCols.filter((c) => frozenSet.has(c)).forEach((c) => { next[c] = x; x += thRefs.current[c]?.offsetWidth || 0; });
    if (JSON.stringify(next) !== JSON.stringify(lefts)) setLefts(next);
  });
  const toggleFreeze = (k) => setFrozenSet((cur) => { const n = new Set(cur); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const frozen = (k) => pinOn && frozenSet.has(k);
  const frozenStyle = (k) => (frozen(k) ? { left: lefts[k] ?? 0 } : undefined);
  const edge = (k) => (frozen(k) ? "shadow-[inset_-2px_0_0_#94a3b8]" : "");
  const shownRows = rows.filter((_, r) => r > head && visible(r)).length;

  // Full screen = the page's real fullscreen mode (hides browser chrome), with a fixed
  // overlay rendered at <body> as the fallback. Esc exits either way.
  useEffect(() => {
    if (!full) return;
    fsEl.current?.requestFullscreen?.().catch(() => {});
    const onFs = () => !document.fullscreenElement && setFull(false);
    const onKey = (e) => e.key === "Escape" && setFull(false);
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("keydown", onKey);
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    };
  }, [full]);

  const update = (fn) => setDraft(sheets.map((s, i) => (i === tab ? { ...s, rows: fn(s.rows) } : s)));
  const setCell = (r, c, v) =>
    update((rs) => rs.map((row, i) => (i === r ? Object.assign([...Array(width)].map((_, k) => row[k] ?? ""), { [c]: v }) : row)));
  const delRow = (r) => update((rs) => rs.filter((_, i) => i !== r));
  const delCol = (c) => update((rs) => rs.map((row) => row.filter((_, i) => i !== c)));
  const addRow = () => update((rs) => [...rs, Array(width).fill("")]);
  const [err, setErr] = useState("");
  // Save also ends edit mode (one button: "Save" with changes, "Done" without); a failed save stays in it.
  const save = async () => {
    setErr("");
    try {
      await onSave(draft);
      setEditing(false);
    } catch (e) {
      setErr(e.message || "Could not save.");
    }
  };
  const cancel = () => { setDraft(saved); setEditing(false); };
  const download = () => {
    if (onDownload) return onDownload(sheets).catch((e) => setErr(e.message || "Could not download."));
    const wb = XLSX.utils.book_new();
    sheets.forEach((s) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), s.name.slice(0, 31)));
    const fileName = name.replace(/\.(csv|tsv|xls)$/i, "") + (/\.xlsx$/i.test(name) ? "" : ".xlsx");
    XLSX.writeFile(wb, fileName);
    keepExport(new Blob([XLSX.write(wb, { bookType: "xlsx", type: "array" })]), fileName, runNumber);
  };

  if (!sheet) return <p className="text-xs text-slate-500">No sheet data to show.</p>;

  const view = (
    <div ref={fsEl} className={full ? "fixed inset-0 z-[1000] bg-white flex flex-col p-4 gap-3" : "rounded-xl border border-slate-200 bg-white flex flex-col"}>
      <div className={`flex flex-wrap items-center gap-2 ${full ? "" : "px-3 py-2 border-b border-slate-100 bg-slate-50/70 rounded-t-xl"}`}>
        {filters ? (
          // One summary line: "47 samples · ✓ 47 OK · ✗ 0 failing"; the two counts filter the table.
          <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="text-slate-800"><b className="tabular-nums">{filters.options[0].count}</b> samples</span>
            <span className="text-slate-300">·</span>
            {[["pass", "OK", "✓", "text-emerald-700", "bg-emerald-50 ring-emerald-300"], ["fail", "failing", "✗", "text-rose-700", "bg-rose-50 ring-rose-300"]].map(([id, word, mark, text, on], i) => {
              const o = filters.options.find((x) => x.id === id);
              const active = picked?.id === id;
              return (
                <span key={id} className="inline-flex items-center gap-2">
                  {i > 0 && <span className="text-slate-300">·</span>}
                  <button type="button" onClick={() => setFilter(active ? "all" : id)} aria-pressed={active}
                    title={active ? "Show all samples" : `Show only ${word === "OK" ? "OK" : "failing"} samples`}
                    className={`rounded-full px-2 py-0.5 font-semibold tabular-nums transition-colors ${text} ${active ? `ring-1 ring-inset ${on}` : "hover:bg-slate-100"} ${o.count === 0 && !active ? "opacity-60" : ""}`}>
                    {mark} {o.count} {word}
                  </button>
                </span>
              );
            })}
            <span className="truncate text-xs text-slate-400" title={name}>{name}</span>
          </div>
        ) : (
          <span className="text-sm font-semibold text-slate-800 truncate mr-auto">
            {name} <span className="font-normal text-slate-500">· {Math.max(0, rows.length - 1)} rows × {cols.length} cols</span>
          </span>
        )}
        {!editing && rows.length > 1 && (
          <label className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center text-slate-400"><Icon name="search" size={14} /></span>
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / Anderson ID"
              aria-label="Search the report"
              className="h-8 w-56 rounded-lg border border-slate-300 bg-white pl-8 pr-2 text-[0.8125rem] text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
          </label>
        )}
        {filters && <FilterMenu options={filters.options} value={picked?.id || "all"} onChange={setFilter} />}
        {err && <span className="text-xs font-semibold text-rose-600">{err}</span>}
        {editing ? (
          <>
            <button type="button" className={plain} onClick={addRow}>Add row</button>
            {edited && <button type="button" className={plain} onClick={cancel} disabled={saving}>Cancel</button>}
            {dirty ? (
              <button type="button" className={primary} onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</button>
            ) : (
              <button type="button" className={plain} onClick={() => setEditing(false)}>Done</button>
            )}
          </>
        ) : (
          <>
            {/* a just-uploaded file that is not stored yet */}
            {dirty && <button type="button" className={primary} onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</button>}
            <button type="button" className={plain} onClick={() => setEditing(true)}>Edit</button>
          </>
        )}
        <button type="button" className={plain} onClick={download}>Download</button>
        <button type="button" className={plain.replace("px-3", "w-8")} onClick={() => setFull((v) => !v)}
          aria-label={full ? "Exit full screen" : "Full screen"} title={full ? "Exit full screen (Esc)" : "Full screen"}>
          <Icon name={full ? "x" : "expand"} size={15} />
        </button>
        {onRemove && !editing && (
          <MoreMenu items={[{ label: "Remove file", icon: "trash", danger: true,
            onClick: () => window.confirm(removeMessage || `Remove file "${name}"${persisted ? " from the saved files" : ""}?`) && onRemove().catch((e) => setErr(e.message)) }]} />
        )}
      </div>

      <div className={`overflow-auto ${full ? "flex-1 rounded-xl border border-slate-200" : "max-h-[65vh]"}`}>
        <table className="border-collapse text-xs">
          <thead className="sticky top-0 z-10">
            {/* Viewing: just the sheet's own column names as the header. Editing adds the
                spreadsheet scaffolding (A/B/C letters, row numbers) with the delete buttons. */}
            {!editing && rows.length > 0 && (
              <tr>
                {shownCols.map((c) => (
                  <th key={c} ref={(el) => { thRefs.current[c] = el; }} style={frozenStyle(c)}
                    className={`group/th bg-slate-100 border border-slate-200 px-2 py-1.5 text-left font-semibold text-slate-700 whitespace-nowrap ${frozen(c) ? `sticky z-20 ${edge(c)}` : ""}`}>
                    <span className="inline-flex items-center gap-1.5">
                      {rows[0]?.[c] ?? ""}
                      {freezable && (
                        <button type="button" onClick={() => toggleFreeze(c)} aria-pressed={frozen(c)}
                          title={frozen(c) ? "Unfreeze this column" : "Freeze this column"}
                          className={`grid h-5 w-5 place-items-center rounded transition ${frozen(c) ? "bg-brand-100 text-brand-700" : "text-slate-400 opacity-50 group-hover/th:opacity-100 focus:opacity-100 hover:bg-slate-200 hover:text-brand-700"}`}>
                          <Icon name="pushpin" size={12} />
                        </button>
                      )}
                    </span>
                  </th>
                ))}
              </tr>
            )}
            {editing && <tr>
              <th className="w-10 bg-slate-100 border border-slate-200" />
              {cols.map((c, k) => (
                <th key={c} className="bg-slate-100 border border-slate-200 px-2 py-1 font-semibold text-slate-500 min-w-[7rem]">
                  <span className="inline-flex items-center gap-1">
                    {colName(k)}
                    {editing && !columns && (
                      <button className="text-slate-400 hover:text-rose-600" title="Delete column" onClick={() => delCol(c)}>
                        <Icon name="x" size={11} />
                      </button>
                    )}
                  </span>
                </th>
              ))}
            </tr>}
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="px-3 py-6 text-slate-500" colSpan={cols.length + (editing ? 1 : 0)}>This sheet has no data.</td>
              </tr>
            )}
            {rows.map((row, r) => !visible(r) || (!editing && r === 0) ? null : (
              <tr key={r} className={r === 0 ? "bg-brand-50/60 font-semibold" : "group hover:bg-slate-50/70"}>
                {editing && (
                  <td className="bg-slate-100 border border-slate-200 text-center text-slate-500 px-1">
                    <button className="text-slate-400 hover:text-rose-600" title="Delete row" onClick={() => delRow(r)}>
                      <Icon name="x" size={11} />
                    </button>
                  </td>
                )}
                {shownCols.map((c) => {
                  const opts = editing && r > 0 && cellOptions?.(rows[0]?.[c]);
                  const cur = row[c] ?? "";
                  return (
                  <td key={c} style={frozenStyle(c)} className={`border border-slate-200 p-0 whitespace-nowrap ${frozen(c) ? `sticky z-[5] bg-white group-hover:bg-slate-50 ${edge(c)}` : ""}`}>
                    {opts ? (
                      <select className={`w-full min-w-[7rem] px-1.5 py-1 outline-none focus:ring-1 focus:ring-brand-400 ${cellTone?.(rows[0]?.[c], cur) || "bg-transparent"}`}
                        value={cur} onChange={(e) => setCell(r, c, e.target.value)}>
                        {["", ...opts, ...(cur && !opts.includes(cur) ? [cur] : [])].map((o) => <option key={o} value={o}>{o || "—"}</option>)}
                      </select>
                    ) : editing ? (
                      <input className="w-full min-w-[7rem] px-2 py-1 bg-transparent outline-none focus:bg-amber-50 focus:ring-1 focus:ring-brand-400" value={row[c] ?? ""} onChange={(e) => setCell(r, c, e.target.value)} />
                    ) : (() => {
                      const shown = r > 0 && cellRender?.(rows[0]?.[c], row[c]);
                      return shown
                        ? <span className="block px-2 py-1">{shown}</span>
                        : <span className={`block px-2 py-1 ${(r > 0 && cellTone?.(rows[0]?.[c], row[c])) || ""}`}>{row[c] ?? ""}</span>;
                    })()}
                  </td>
                  );
                })}
              </tr>
            ))}
            {rows.length > 1 && shownRows === 0 && (picked || q) && (
              <tr>
                <td className="px-3 py-6 text-center text-slate-500" colSpan={cols.length + (editing ? 1 : 0)}>
                  {q ? <>Nothing matches “{query.trim()}”{picked ? ` among ${picked.label.toLowerCase()} samples` : ""}. <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => setQuery("")}>Clear search</button></>
                    : `No ${picked.label.toLowerCase()} samples.`}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {sheets.length > 1 && (
        <div className={`flex gap-1 overflow-x-auto ${full ? "" : "px-3 py-2 border-t border-slate-100"}`}>
          {sheets.map((s, i) => (
            <button key={s.name} onClick={() => setTab(i)} className={`rounded-md px-3 py-1 text-xs font-semibold whitespace-nowrap ${i === tab ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>
              {s.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
  return full ? createPortal(view, document.body) : view;
}
