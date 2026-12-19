import { useState } from "react";
import { api } from "../../api";
import { Alert, Icon, Spinner } from "../ui";
import SheetViewer, { readSheets } from "./SheetViewer";
import { fileActions } from "./persist";
import { WorkflowCard, Dropzone, FileItem } from "./shared";

const STEPS = [
  { id: "upload", label: "Upload files" },
  { id: "checksum", label: "Compute MD5" },
  { id: "compare", label: "Compare" },
  { id: "result", label: "Result" },
];

let seq = 0;

// Cached per sheets array so the viewer gets a stable object between renders.
const reordered = new WeakMap();
function notesLast(sheets) {
  if (!reordered.has(sheets)) {
    const out = sheets.map((sh) => {
      const head = sh.rows.find((r) => r.some((c) => String(c).trim())) || [];
      const j = head.findIndex((c) => /^notes?$/i.test(String(c).trim()));
      const width = Math.max(0, ...sh.rows.map((r) => r.length));
      if (j < 0 || j === width - 1) return sh;
      return { ...sh, rows: sh.rows.map((r) => {
        const row = [...Array(width)].map((_, k) => r[k] ?? "");
        return [...row.slice(0, j), ...row.slice(j + 1), row[j]];
      }) };
    });
    // Same array back when nothing moved: the viewer tells "unsaved" by identity.
    reordered.set(sheets, out.every((sh, i) => sh === sheets[i]) ? sheets : out);
  }
  return reordered.get(sheets);
}

// The verification report's columns per step (header names, case/punctuation ignored).
// Identifying columns and notes show in both steps; unknown columns too, so nothing is hidden.
const colKey = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const SHARED = ["file", "sample", "andersonid", "read"];
const OWN = {
  index: ["indexstatus", "indexsheet", "indexfastq", "pctreadswithindex"],
  md5: ["md5status", "md5expected", "md5actual", "size"],
};
const NOTES = ["notes", "note"];
const KNOWN = new Set([...SHARED, ...OWN.index, ...OWN.md5, ...NOTES]);

const pickColumns = (mode) => (head, width) => {
  const keys = Array.from({ length: width }, (_, c) => colKey(head[c]));
  const all = keys.map((_, c) => c);
  if (!keys.some((k) => KNOWN.has(k))) return all; // not a verification report: show it whole
  const at = (names) => names.map((n) => keys.indexOf(n)).filter((c) => c >= 0);
  const unknown = all.filter((c) => !KNOWN.has(keys[c]));
  return [...at(SHARED), ...at(OWN[mode]), ...unknown, ...at(NOTES)];
};

// md5_status / index_status: OK green, any other value (FAIL, MISMATCH, ...) red, blank uncoloured.
const statusTone = (header, value) => {
  if (!["md5status", "indexstatus"].includes(colKey(header))) return "";
  const v = String(value ?? "").trim();
  if (!v) return "";
  return /^ok$/i.test(v) ? "bg-emerald-50 text-emerald-700 font-semibold" : "bg-rose-50 text-rose-700 font-semibold";
};

// Viewing: status cells as pills (✓ OK green, ✗ <value> red); other cells stay plain text.
const statusPill = (header, value) => {
  if (!["md5status", "indexstatus"].includes(colKey(header))) return null;
  const v = String(value ?? "").trim();
  if (!v) return null;
  const ok = /^ok$/i.test(v);
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.7rem] font-semibold leading-none ring-1 ring-inset ${
      ok ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}`}>
      {ok ? "✓" : "✗"} {ok ? "OK" : v.charAt(0).toUpperCase() + v.slice(1).toLowerCase()}
    </span>
  );
};

// Rows of the report whose status (index_status in Index Verification, md5_status in MD5sum, both
// without a mode) is anything but OK, blank included: the samples to check and ask again for.
const STATUS_COLS = { index: ["indexstatus"], md5: ["md5status"] };
const LABEL_COLS = ["sample", "andersonid", "file", "read"];
function findIssues(sheets, mode) {
  const want = STATUS_COLS[mode] || ["indexstatus", "md5status"];
  const out = [];
  let found = false; // no status column anywhere: not a verification report, show no list
  for (const sh of sheets || []) {
    const h = sh.rows.findIndex((r) => r.some((c) => String(c ?? "").trim()));
    if (h < 0) continue;
    const keys = sh.rows[h].map(colKey);
    const statusAt = want.map((k) => [k, keys.indexOf(k)]).filter(([, c]) => c >= 0);
    if (!statusAt.length) continue;
    found = true;
    const labelAt = LABEL_COLS.map((k) => keys.indexOf(k)).filter((c) => c >= 0);
    const notesAt = keys.findIndex((k) => NOTES.includes(k));
    const cell = (r, k) => (keys.indexOf(k) >= 0 ? String(r[keys.indexOf(k)] ?? "").trim() : "");
    sh.rows.forEach((r, ri) => {
      if (ri <= h || !r.some((c) => String(c ?? "").trim())) return; // header / empty line
      const bad = statusAt
        .map(([k, c]) => [k === "md5status" ? "MD5" : "Index", String(r[c] ?? "").trim()])
        .filter(([, v]) => !/^ok$/i.test(v));
      if (!bad.length) return;
      out.push({
        at: [sheets.indexOf(sh), ri], // where the row is, to delete it from the report
        ids: { sample: cell(r, "sample"), andersonid: cell(r, "andersonid"), file: cell(r, "file") },
        label: labelAt.map((c) => String(r[c] ?? "").trim()).filter(Boolean).join(" · ") || "(unnamed row)",
        statuses: bad.map(([what, v]) => ({ what, value: v || "No status" })),
        note: notesAt >= 0 ? String(r[notesAt] ?? "").trim() : "",
        sheet: sheets.length > 1 ? sh.name : "",
      });
    });
  }
  return found ? out : null;
}

// Which of the run's samples (RAW Excel) a report row belongs to: by Anderson ID, then the sample
// column (Sample ID-GS / name / Anderson ID), then the longest Sample ID-GS found in the file name.
const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
function matchSample(ids, samples) {
  const a = norm(ids.andersonid), s = norm(ids.sample), f = norm(ids.file);
  if (a) { const m = samples.find((x) => norm(x.anderson_id) === a); if (m) return m; }
  if (s) {
    const m = samples.find((x) => [x.sample_id, x.sample_name, x.anderson_id].some((v) => norm(v) === s));
    if (m) return m;
  }
  if (f) {
    const hits = samples.filter((x) => norm(x.sample_id).length >= 3 && f.includes(norm(x.sample_id)));
    if (hits.length) return hits.sort((p, q) => norm(q.sample_id).length - norm(p.sample_id).length)[0];
  }
  return null;
}

function RemovedList({ builder }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  if (!builder.removed?.length) return null;
  const restore = async (s) => {
    if (!window.confirm(`Put ${s.sample_id} back into the run?\n\nFinished stages are re-opened so they are checked again with this sample.`)) return;
    setBusy(s.sample_id); setError(null);
    try { await builder.restore([s.sample_id]); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const restoreAll = async () => {
    const ids = builder.removed.map((s) => s.sample_id);
    if (!window.confirm(`Put all ${ids.length} removed samples back into the run?\n\n${ids.join("\n")}\n\nFinished stages are re-opened so they are checked again with these samples.`)) return;
    setBusy("*"); setError(null);
    try { await builder.restore(ids); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <h3 className="text-sm font-semibold text-slate-700">Removed from this run ({builder.removed.length})</h3>
        {builder.removed.length > 1 && (
          <button type="button" className="btn-ghost text-xs py-1" disabled={!!busy || !builder.editable} onClick={restoreAll}>
            {busy === "*" ? <Spinner /> : <Icon name="repeat" size={13} />} Restore all
          </button>
        )}
      </div>
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
      <ul className="divide-y divide-slate-200 text-sm">
        {builder.removed.map((s) => (
          <li key={s.sample_id} className="flex flex-wrap items-center gap-2 py-1.5">
            <span className="font-medium text-slate-700 line-through decoration-slate-400">{s.sample_id}</span>
            <span className="text-xs text-slate-500">{[s.sample_name, s.anderson_id].filter(Boolean).join(" · ")}</span>
            <span className="text-xs text-slate-500">{s.reason}{s.by ? ` — ${s.by}` : ""}</span>
            <button type="button" className="btn-ghost ml-auto text-xs py-1" disabled={!!busy || !builder.editable} onClick={() => restore(s)}>
              {busy === s.sample_id ? <Spinner /> : <Icon name="repeat" size={13} />} Restore
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function IssueList({ issues, runNumber, mode, file, builder, actions, quietOk }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  if (!issues) return null;
  const what = mode === "md5" ? "MD5" : mode === "index" ? "index" : "verification";
  const Step = mode === "md5" ? "MD5sum" : "Index Verification";
  if (!issues.length) {
    if (quietOk) return null; // the report's summary line already says "✓ 47 OK · ✗ 0 failing"
    return (
      <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
        <Icon name="circleCheck" size={16} /> Every sample's {what} status is OK.
      </div>
    );
  }

  // One entry per sample of the run (its R1 / R2 rows together); rows that match no sample stay alone.
  const groups = [];
  const bySample = new Map();
  for (const x of issues) {
    const m = builder ? matchSample(x.ids, builder.samples) : null;
    if (!m) { groups.push({ sample: null, rows: [x] }); continue; }
    if (!bySample.has(m.sample_id)) { bySample.set(m.sample_id, { sample: m, rows: [] }); groups.push(bySample.get(m.sample_id)); }
    bySample.get(m.sample_id).rows.push(x);
  }
  const removable = groups.filter((g) => g.sample);
  const canEdit = builder?.editable && !busy;

  const copy = () => {
    const lines = issues.map((x) => `${x.label} — ${x.statuses.map((s) => `${s.what}: ${s.value}`).join(", ")}${x.note ? ` (${x.note})` : ""}`);
    navigator.clipboard?.writeText(`Run ${runNumber}: ${issues.length} sample(s) failed ${what} verification:\n${lines.join("\n")}`);
  };

  // The failed rows only, every column, under the report's own header row.
  const download = () => run(async () => {
    const sheets = file.sheets.map((sh, si) => {
      const h = sh.rows.findIndex((r) => r.some((c) => String(c ?? "").trim()));
      const keep = new Set(issues.filter((x) => x.at[0] === si).map((x) => x.at[1]));
      return { ...sh, rows: [sh.rows[h], ...sh.rows.filter((_, ri) => keep.has(ri))] };
    }).filter((sh) => sh.rows.length > 1);
    await downloadColoured(`${runNumber}_${what}_failed_samples`, sheets, runNumber);
  });

  // Deletes report rows (every row of a removed sample, or one unmatched row) and saves the report.
  const dropRows = (gone) => {
    const sheets = file.sheets.map((sh, si) => ({ ...sh, rows: sh.rows.filter((r, ri) => !gone(r, si, ri)) }));
    return actions.save(file, sheets);
  };

  const remove = (list) => {
    const names = list.map((g) => `${g.sample.sample_id}${g.sample.anderson_id ? ` (${g.sample.anderson_id})` : ""}`).join("\n");
    if (!window.confirm(`Remove ${list.length === 1 ? "this sample" : `these ${list.length} samples`} from run ${runNumber}?\n\n${names}\n\n` +
      "They will not appear in Sample Info, Fastp, Gender, HS metrics, VCF QC or the consolidated Excel, and their rows " +
      "are deleted from the verification report. You can restore them later (the report rows are not brought back).")) return;
    return run(async () => {
      const status = list.length === 1 ? ` (${list[0].rows.flatMap((x) => x.statuses.map((t) => t.value)).join(", ")})` : "";
      await builder.remove(list.map((g) => g.sample.sample_id), `Failed ${Step}${status}`);
      const ids = new Set(list.map((g) => g.sample.sample_id));
      // every row of the report that belongs to a removed sample, whatever its status
      const keysOf = (si) => {
        const sh = file.sheets[si];
        const h = sh.rows.findIndex((r) => r.some((c) => String(c ?? "").trim()));
        return [h, sh.rows[h].map(colKey)];
      };
      const cache = {};
      await dropRows((r, si, ri) => {
        const [h, keys] = (cache[si] ??= keysOf(si));
        if (ri <= h) return false;
        const cell = (k) => (keys.indexOf(k) >= 0 ? String(r[keys.indexOf(k)] ?? "").trim() : "");
        const m = matchSample({ sample: cell("sample"), andersonid: cell("andersonid"), file: cell("file") }, builder.samples);
        return !!m && ids.has(m.sample_id);
      });
    });
  };

  const deleteRow = (x) => {
    if (!window.confirm(`Delete this row from the verification report?\n\n${x.label}`)) return;
    return run(() => dropRows((_, si, ri) => si === x.at[0] && ri === x.at[1]));
  };

  async function run(fn) {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(e.message || "Something went wrong."); } finally { setBusy(false); }
  }

  return (
    <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-rose-800">
          <Icon name="alertTriangle" size={16} /> {issues.length} file{issues.length > 1 ? "s" : ""} need{issues.length > 1 ? "" : "s"} checking
          {busy && <Spinner />}
        </h3>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={copy} className="btn-ghost text-xs py-1" title="Copy the list to paste into an email or chat">
            <Icon name="clipboard" size={14} /> Copy list
          </button>
          <button type="button" onClick={download} disabled={busy} className="btn-ghost text-xs py-1" title="Download only the failed rows as an Excel file">
            <Icon name="download" size={14} /> Download Excel
          </button>
          {builder && removable.length > 0 && (
            <button type="button" onClick={() => remove(removable)} disabled={!canEdit} className="btn-danger text-xs py-1">
              <Icon name="x" size={13} /> Remove all
            </button>
          )}
        </div>
      </div>
      {error && <div className="mb-2"><Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert></div>}
      {builder && !builder.editable && <p className="mb-1 text-xs text-slate-500">The consolidated Excel is submitted; reopen it to remove samples.</p>}
      <ul className="divide-y divide-rose-100 text-sm">
        {groups.flatMap((g) => g.rows.map((x) => ({ g, x }))).map(({ g, x }, i) => (
          <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
            <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-slate-800 break-all">{x.label}</span>
              {x.sheet && <span className="text-xs text-slate-400">({x.sheet})</span>}
              {x.statuses.map((s) => (
                <span key={s.what} className="rounded-full bg-rose-100 px-2 py-px text-xs font-semibold text-rose-700">{s.what}: {s.value}</span>
              ))}
              {x.note && <span className="text-xs text-slate-500">{x.note}</span>}
              {builder && !g.sample && <span className="text-xs text-amber-700">Not found among this run's samples</span>}
            </div>
            {builder && g.sample && (
              <button type="button" className="btn-danger text-xs py-1 shrink-0" disabled={!canEdit} onClick={() => remove([g])}
                title={`Take ${g.sample.sample_id} out of this run${g.rows.length > 1 ? ` (all ${g.rows.length} of its files)` : ""}`}>
                <Icon name="x" size={13} /> Remove
              </button>
            )}
            {builder && !g.sample && (
              <button type="button" className="btn-ghost text-xs py-1 shrink-0" disabled={!canEdit} onClick={() => deleteRow(x)}>
                Delete row
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** All / Failing / Pass filter of the report table, counted per sample (its R1 / R2 rows together):
 *  a sample fails when any of its rows has a non-OK status in this step. Returns null when the sheet
 *  has no status column (not a verification report), so no filter is shown. */
const ID_COLS = ["sample", "andersonid", "file"];
const statusFilter = (mode) => (rows) => {
  const h = rows.findIndex((r) => r.some((c) => String(c ?? "").trim()));
  if (h < 0) return null;
  const keys = rows[h].map(colKey);
  const st = (STATUS_COLS[mode] || ["indexstatus", "md5status"]).map((k) => keys.indexOf(k)).filter((c) => c >= 0);
  if (!st.length) return null;
  const idCol = ID_COLS.map((k) => keys.indexOf(k)).find((c) => c >= 0);
  const groups = new Map();
  rows.forEach((r, ri) => {
    if (ri <= h || !r.some((c) => String(c ?? "").trim())) return;
    const id = idCol >= 0 ? norm(r[idCol]) : "";
    const key = id || `#${ri}`;
    if (!groups.has(key)) groups.set(key, { rows: [], bad: false });
    const g = groups.get(key);
    g.rows.push(ri);
    if (st.some((c) => !/^ok$/i.test(String(r[c] ?? "").trim()))) g.bad = true;
  });
  const all = [...groups.values()];
  const opt = (id, label, gs) => ({ id, label, count: gs.length, rows: new Set(gs.flatMap((g) => g.rows)) });
  return {
    header: h,
    options: [opt("all", "All", all), opt("fail", "Failing", all.filter((g) => g.bad)), opt("pass", "Pass", all.filter((g) => !g.bad))],
  };
};

/** How many report rows have a non-OK status in this step ("index" | "md5"); the builder blocks
 *  moving past the step while it is above 0. */
export function countFailures(files, mode) {
  return (files || []).reduce((n, f) => n + ((f.sheets && findIssues(f.sheets, mode)) || []).length, 0);
}

const STATUS_OPTIONS = ["OK", "FAIL", "MISMATCH"];
const statusOptions = (header) => (["md5status", "indexstatus"].includes(colKey(header)) ? STATUS_OPTIONS : null);

// The server builds the .xlsx so the status colours are kept in the downloaded file.
async function downloadColoured(name, sheets, runNumber) {
  const fileName = name.replace(/\.(csv|tsv|txt|md5|xls|xlsx)$/i, "") + ".xlsx";
  const url = URL.createObjectURL(await api.ppXlsx(sheets, { name: fileName, run: runNumber }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const MODES = {
  index: { title: "Index Verification", icon: "search",
    subtitle: (run) => `Upload the verification report for run ${run} once — the MD5sum step shows the same file. Index columns are shown here.` },
  md5: { title: "MD5sum", icon: "shield",
    subtitle: (run) => `Checksum columns of the verification report for run ${run} (uploaded in Index Verification).` },
};

/** Index Verification and MD5sum: two views of one uploaded verification report (`mode` "index" | "md5";
 *  no mode = the whole file). Structure only: verification logic is not implemented yet.
 *  `builder` (consolidated-Excel builder only): {samples, removed, editable, remove(ids, reason), restore(ids)}
 *  lets Index Verification and MD5sum take failed samples out of the run. The builder itself stops the
 *  run going past a step whose report still has failed rows (see countFailures). */
export default function Md5Verification({ runNumber, files, setFiles, mode, builder }) {
  const m = MODES[mode];
  const canUpload = mode !== "md5";
  const columns = m ? pickColumns(mode) : undefined;
  const actions = fileActions(runNumber, "md5-verification", setFiles);
  const SHEET_EXT = /\.(tsv|csv|txt|md5|xlsx|xls)$/i;

  // Samples taken out of the run because of this report (Index Verification / MD5sum failures).
  // Deleting the report puts them back: the reason they were removed no longer exists.
  const failedOut = (builder?.removed || []).filter((s) => /^Failed (Index Verification|MD5sum)\b/.test(s.reason || ""));
  const removeReport = async (f) => {
    await actions.remove(f);
    if (builder?.editable && failedOut.length) await builder.restore(failedOut.map((s) => s.sample_id));
  };
  const removeMessage = (f) =>
    `Remove file "${f.name}"${f.persisted ? " from the saved files" : ""}?` +
    (builder?.editable && failedOut.length
      ? `\n\nThe ${failedOut.length} sample${failedOut.length > 1 ? "s" : ""} removed from the run for failing ` +
        `Index Verification / MD5sum (${failedOut.map((s) => s.sample_id).join(", ")}) will be put back, ` +
        "and finished stages are re-opened so they are checked again with them."
      : "");
  const add = async (picked) => {
    const items = picked.map((f) => ({ id: ++seq, name: f.name, size: f.size, status: "pending", message: "Waiting for verification" }));
    setFiles((cur) => [...cur, ...items]);
    for (const [i, f] of picked.entries()) {
      if (!SHEET_EXT.test(f.name) || f.size > 20 * 1024 * 1024) continue;
      const sheets = await readSheets(f).catch(() => undefined);
      if (sheets) setFiles((cur) => cur.map((x) => (x.id === items[i].id ? { ...x, sheets } : x)));
    }
  };

  return (
    <WorkflowCard
      icon={m ? m.icon : "shield"}
      tone="violet"
      title={m ? m.title : "Index Verification – MD5sum"}
      subtitle={m ? m.subtitle(runNumber) : `Verify file integrity with MD5 checksums for run ${runNumber}.`}
      status={files.length ? "ready" : "soon"}
      steps={STEPS}
      current={files.length ? 1 : 0}
      hideSteps={files.length > 0}
      bare={!!builder && files.length > 0}
    >
      {files.length === 0 && canUpload && <Dropzone multiple hint="Any file, or an md5 checksum list · .tsv/.csv/.txt/.xlsx open as a spreadsheet" onFiles={add} />}
      {files.length === 0 && !canUpload && (
        <div className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          No verification report yet. Upload it in the <b>Index Verification</b> step — it shows here automatically.
        </div>
      )}
      {builder && <RemovedList builder={builder} />}
      {files.length > 0 && (
        <ul className="space-y-3">
          {files.map((f) => (
            <li key={f.id} className="space-y-2">
              {f.sheets && <IssueList issues={findIssues(f.sheets, mode)} runNumber={runNumber} mode={mode} file={f} builder={builder} actions={actions} quietOk={!!m} />}
              {f.sheets ? (
                <SheetViewer name={f.name} sheets={notesLast(f.sheets)} persisted={f.persisted} saveState={f.saveState} savedAt={f.savedAt} columns={columns} cellTone={statusTone} cellRender={statusPill} cellOptions={statusOptions} onDownload={(sh) => downloadColoured(f.name, sh, runNumber)} onSave={(sh) => actions.save(f, sh)} onRemove={canUpload ? () => removeReport(f) : undefined} removeMessage={removeMessage(f)} rowFilter={m ? statusFilter(mode) : undefined} freezable={!!m} />
              ) : (
                <ul>
                  <FileItem file={f} onRemove={(id) => setFiles((cur) => cur.filter((x) => x.id !== id))} />
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

    </WorkflowCard>
  );
}
