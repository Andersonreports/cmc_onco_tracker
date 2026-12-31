import { useCallback, useEffect, useRef, useState } from "react";
import ReSeqTag from "./ReSeqTag"
import { api } from "../api";
import { Alert, Icon, Spinner } from "./ui";

const NO_FOLDERS = { before: null, after: null };
const folderKey = (run) => `qchub.autoPdfFolders.${run.run_number}`;

function loadFolders(run) {
  try {
    const v = JSON.parse(localStorage.getItem(folderKey(run)));
    // Only uploaded folders count; older saves may hold share paths.
    if (v) return { before: v.before === UPLOADED ? UPLOADED : null, after: v.after === UPLOADED ? UPLOADED : null };
  } catch { /* nothing saved */ }
  return NO_FOLDERS;
}

/** Step 8-9: builds the Consolidated PDF from the Before/After FastQC folders the Primary Team
 * uploads from their computer and the approved Excel, and submits it. Nothing is read until both are uploaded.
 * Samples without FastQC output are left out; quality pages go to randomly picked samples. */
export default function AutoPdfPanel({ run, onDone }) {
  const [folders, setFolders] = useState(() => loadFolders(run));
  const [uploading, setUploading] = useState(null); // "before" | "after" while its folder uploads
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(false);
  const ready = folders.before === UPLOADED && folders.after === UPLOADED;
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // "preview" | "submit"
  const [note, setNote] = useState("");
  const [showLeftOut, setShowLeftOut] = useState(false);
  // Set once this exact set of pages (same seed) has been opened in a preview.
  const [previewedSeed, setPreviewedSeed] = useState(null);

  const analyse = useCallback(async () => {
    if (!ready) { setInfo(null); return; }
    setLoading(true);
    setError(null);
    try {
      setInfo(await api.autoPdfAnalyse(run.run_number, undefined, folders));
    } catch (e) {
      setInfo(null);
      setError(e.message);
      // The server no longer has the upload (e.g. after a restart or submit): ask for it again.
      const gone = /Upload the (Before|After) fastp folder/i.exec(e.message || "");
      if (gone) {
        const next = { ...folders, [gone[1].toLowerCase()]: null };
        setFolders(next);
        try { localStorage.setItem(folderKey(run), JSON.stringify(next)); } catch { /* private mode */ }
      }
    } finally {
      setLoading(false);
    }
  }, [run, folders, ready]);

  const [percent, setPercent] = useState(0);

  async function uploadFolder(side, files) {
    const zips = files.filter((f) => FASTQC_ZIP.test(f.name));
    if (!zips.length) {
      setError(`That folder has no FastQC files (*_R1_fastqc.zip / *_R2_fastqc.zip). Choose the ${side === "before" ? "Before" : "After"} fastp folder.`);
      return;
    }
    setUploading(side);
    setPercent(0);
    setError(null);
    try {
      await api.autoPdfUploadFolder(run.run_number, side, zips, (p) => setPercent(Math.round(p * 100)));
      chooseFolder(side, UPLOADED);
    } catch (e) {
      setError(e.message);
    } finally {
      setUploading(null);
    }
  }

  function chooseFolder(side, path) {
    const next = { ...folders, [side]: path };
    setFolders(next);
    try { localStorage.setItem(folderKey(run), JSON.stringify(next)); } catch { /* private mode */ }
  }

  useEffect(() => { analyse(); }, [analyse]);

  async function preview() {
    const win = window.open("", "_blank");
    setBusy("preview");
    setError(null);
    try {
      const blob = await api.autoPdfPreview(run.run_number, info.seed, folders);
      const url = URL.createObjectURL(blob);
      if (win) win.location.href = url;
      else window.location.href = url;
      setPreviewedSeed(info.seed);
    } catch (e) {
      win?.close();
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  async function submit() {
    setBusy("submit");
    setError(null);
    try {
      const result = await api.autoPdfSubmit(run.run_number, info.seed, note, folders);
      // The server deletes uploaded copies on submit; don't reopen with a stale "@upload".
      try { localStorage.removeItem(folderKey(run)); } catch { /* private mode */ }
      onDone(result);
    } catch (e) {
      setError(e.message);
      setBusy(null);
    }
  }

  return (
    <section className="rounded-2xl border border-brand-200 bg-gradient-to-br from-brand-50/80 via-white to-white p-4 shadow-sm space-y-4">
      <header className="flex items-start gap-3">
        <span className="w-10 h-10 shrink-0 rounded-xl bg-brand-600 text-white grid place-items-center shadow-sm">
          <Icon name="file" size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-slate-800">Generate PDF automatically</h3>
          <p className="text-xs text-slate-500 flex items-center gap-1">
            Built from the FastQC results and the approved Excel.
            <span
              className="inline-flex text-slate-400 hover:text-brand-700 cursor-help"
              title="FastQC from the Before/After folders you upload below; tables from the approved Excel"
            >
              <Icon name="info" size={13} />
            </span>
          </p>
        </div>
        <button type="button" className="btn-ghost py-1 px-2 text-xs shrink-0" onClick={analyse} disabled={!ready || loading || busy}>
          <Icon name="refresh" size={13} /> Re-scan
        </button>
      </header>

      {/* Where the FastQC output comes from: per side, a folder uploaded from this computer. */}
      {/* Sized by the panel's own width (it sits in a narrow side panel too), not the viewport. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] gap-2">
        {[["before", "Before fastp"], ["after", "After fastp"]].map(([side, label]) => (
          <FolderSlot
            key={side}
            label={label}
            uploaded={folders[side] === UPLOADED}
            samples={info?.[`${side}_samples`] || 0}
            uploading={uploading === side}
            percent={percent}
            disabled={loading || busy !== null || uploading !== null}
            onUpload={(files) => uploadFolder(side, files)}
          />
        ))}
      </div>

      {!ready && !uploading && (
        <p className="text-xs text-slate-500">
          Upload both the Before fastp and After fastp folders to see which samples go in the PDF.
        </p>
      )}

      {error && <Alert kind="error">{error}</Alert>}

      {loading && (
        <div className="flex items-center gap-2 text-sm text-slate-500 py-3">
          <Spinner /> Reading the FastQC folders and checking them against the Excel…
        </div>
      )}

      {!loading && info && (
        <>
          {/* What goes in: three compact chips; "left out" opens its list. */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-600 text-white px-3 py-1 text-xs font-semibold shadow-sm">
              <Icon name="file" size={13} /> {info.included.length} in the PDF
            </span>
            {info.left_out.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowLeftOut((v) => !v)}
                aria-expanded={showLeftOut}
                title="Samples without FastQC files aren't in the PDF"
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 px-3 py-1 text-xs font-semibold hover:bg-amber-100 transition"
              >
                {info.left_out.length} left out (no FastQC files)
                <Icon name="chevronDown" size={13} className={`transition-transform ${showLeftOut ? "rotate-180" : ""}`} />
              </button>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 px-3 py-1 text-xs font-semibold">
                <Icon name="check" size={13} /> Every sample included
              </span>
            )}
            {info.warnings.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 border border-rose-200 text-rose-800 px-3 py-1 text-xs font-semibold">
                <Icon name="alertTriangle" size={13} /> {info.warnings.length} {info.warnings.length === 1 ? "warning" : "warnings"}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white border border-slate-200 text-slate-600 px-3 py-1 text-xs font-semibold">
                <Icon name="check" size={13} className="text-emerald-600" /> No warnings
              </span>
            )}
          </div>

          {showLeftOut && info.left_out.length > 0 && (
            <ul className="rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2 space-y-0.5 text-xs text-amber-900 fade-up">
              {info.left_out.map((s) => (
                <li key={s.sample_id}><span className="font-mono font-semibold">{s.sample_id}</span> · {s.gen_id || "—"}<ReSeqTag gen={s.gen_id} /> · {s.reason}</li>
              ))}
            </ul>
          )}

          {info.warnings.length > 0 && (
            <ul className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 space-y-1 text-xs text-rose-900">
              {info.warnings.map((w, i) => <li key={i}>• {w}</li>)}
            </ul>
          )}

          <div className="text-xs text-slate-600">
            <span className="font-semibold text-slate-700">Title:</span> {info.title}
          </div>

          <div>
            <div className="text-xs font-semibold text-slate-700 mb-0.5">Before / after quality pages</div>
            <p className="text-xs text-slate-500 mb-1.5">
              A few samples are picked at random to show their quality charts. Shuffle if you'd like different ones.
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              {info.quality_samples.map((s) => (
                <span key={s} className="px-2 py-0.5 rounded-full bg-white border border-slate-200 text-xs font-mono text-slate-700">{s}</span>
              ))}
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold text-brand-700 hover:bg-brand-50 border border-transparent hover:border-brand-200 transition"
                onClick={analyse}
                disabled={busy}
              >
                <Icon name="refresh" size={12} /> Shuffle samples
              </button>
            </div>
          </div>

          <input className="field py-1.5 text-sm" placeholder="Note for the reviewer (optional)"
                 value={note} onChange={(e) => setNote(e.target.value)} />

          {/* Step 1: preview. Step 2: submit. Submit isn't locked, just nudged. */}
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
            <button
              type="button"
              className={`btn-ghost mt-3 ${previewedSeed === info.seed ? "!text-emerald-700 !border-emerald-200 !bg-emerald-50" : ""}`}
              onClick={preview}
              disabled={busy !== null}
            >
              {busy === "preview" ? <Spinner /> : <Icon name={previewedSeed === info.seed ? "check" : "search"} size={15} />}
              {previewedSeed === info.seed ? "Previewed" : "1. Preview PDF"}
            </button>
            <span className="mt-3 text-xs text-slate-400 hidden sm:inline">
              {previewedSeed === info.seed ? "Looks right? Send it on." : "Check the pages first, then submit."}
            </span>
            <button type="button" className="btn-primary mt-3 ml-auto px-5" onClick={submit} disabled={busy !== null}>
              {busy === "submit" ? <Spinner /> : <Icon name="upload" size={15} />}
              {busy === "submit" ? "Generating & submitting…" : "2. Submit for approval"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const UPLOADED = "@upload";
const FASTQC_ZIP = /_R[12]_fastqc\.zip$/i;

/** One side's source: a folder uploaded from this computer. */
function FolderSlot({ label, uploaded, samples, uploading, percent, disabled, onUpload }) {
  const inputRef = useRef(null);
  return (
    <div className={`rounded-xl border px-3 py-2.5 transition ${uploaded ? "border-brand-200 bg-white" : "border-dashed border-slate-300 bg-white/70"}`}>
      <div className="flex items-center gap-2.5">
        <span className={`w-8 h-8 shrink-0 rounded-lg grid place-items-center ${uploaded ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-500"}`}>
          {uploading ? <Spinner /> : <Icon name={uploaded ? "check" : "upload"} size={16} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500 truncate">{label}</span>
          <span className={`block text-sm font-medium truncate ${uploaded ? "text-slate-800" : "text-slate-400"}`}>
            {uploading ? `Uploading… ${percent}%` : uploaded ? "Uploaded from your computer" : "Not uploaded yet"}
          </span>
        </span>
        {uploaded && samples > 0 && !uploading && (
          <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5 shrink-0">
            {samples} samples
          </span>
        )}
      </div>
      <button type="button" disabled={disabled} onClick={() => inputRef.current?.click()}
              className="mt-2 w-full inline-flex items-center justify-center gap-1 rounded-lg bg-brand-600 text-white text-xs font-semibold py-1.5 hover:bg-brand-700 transition disabled:opacity-50 whitespace-nowrap">
        <Icon name="upload" size={13} /> {uploaded ? "Upload a different folder" : "Upload folder"}
      </button>
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        webkitdirectory=""
        directory=""
        multiple
        onChange={(e) => {
          const files = [...e.target.files];
          e.target.value = "";
          if (files.length) onUpload(files);
        }}
      />
    </div>
  );
}
