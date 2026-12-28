import { useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useFileDrop } from "../dropFiles";
import { BuildNavContext } from "../buildNav";
import { api } from "../api";
import { ROLES, STAGE_BY_ID, UPLOAD_SLOTS, UPLOAD_ANY_OF, isAwaiting, wetlabCanReview, stageRoles } from "../workflow";
import AttachmentList from "./AttachmentList";
import FileRow from "./FileRow";
import FilePreview from "./FilePreview";
import { PrimaryExcelStep, RawStep } from "./ConsolidatedBuilder";
import { Alert, Icon, Spinner, formatBytes } from "./ui";
import { openReportMail } from "./ReportMail";
import AutoPdfPanel from "./AutoPdfPanel";

/** Picks the right action for whatever step a run is sitting on. `inlinePreview`
 * lets the file(s) up for review be previewed right here — used from the compact
 * "Action Required" list so reviewing doesn't require opening the full run page.
 * `compact` is for the run page's own top action bar, where a full-size preview
 * already sits right below — so the form skips repeating the file and trims down
 * to just what's needed to act. */
function RunActionFormInner({ run, user, onDone, inlinePreview = false, compact = false, initialMode, initialFile, onOpenFile }) {
  const stage = STAGE_BY_ID[run.current_stage];

  if (run.status === "completed") {
    return (
      <div className="space-y-2">
        <Alert kind="success">
          This run is fully approved. The final status has been delivered to the Primary Team.
        </Alert>
      </div>
    );
  }

  // Wet Lab's review is optional and non-blocking — the run is never "awaiting" them,
  // so it's offered here, separately from the isAwaiting gate below.
  if (user.role === "wetlab" && wetlabCanReview(run)) {
    return (
      <WetlabReviewForm run={run} stage={stage} user={user} onDone={onDone} inlinePreview={inlinePreview} hideFiles={compact} compact={compact} onOpenFile={onOpenFile} />
    );
  }

  if (!isAwaiting(run, user.role)) {
    const ownerLabel =
      stageRoles(run.current_stage).map((r) => ROLES[r]?.label).filter(Boolean).join(" or ") || "another team";
    return (
      <div className="space-y-2">
        <Alert kind="info">
          <span className="font-semibold">{stage.title}</span> is with{" "}
          <span className="font-semibold">{ownerLabel}</span>.
          You'll be notified when it reaches your team.
        </Alert>
      </div>
    );
  }

  if (stage.review) {
    return <ReviewForm run={run} stage={stage} user={user} onDone={onDone} inlinePreview={inlinePreview} hideFiles={compact} compact={compact} onOpenFile={onOpenFile} />;
  }

  // Primary Team can build the consolidated Excel in the website instead of uploading a
  // finished one. Both routes end in the same upload step; the existing form is unchanged.
  // A finished consolidated Excel goes through the same stage-by-stage workflow as a built one:
  // it is imported into the builder's stages, analysed there, and submitted from Review & submit.
  // ("Upload consolidated xlsx" from the raw-file step lands here too, without moving the run.)
  const uploadingConsolidated = stage.id === "excel_uploaded" || (stage.id === "drive_checked" && initialMode === "upload");
  if (user.role === "primary_team" && uploadingConsolidated) {
    return <PrimaryExcelStep run={run} initialMode={initialMode} uploadForm={<ImportConsolidatedForm run={run} initialFile={initialFile} />} />;
  }
  // Step 8-9: Primary Team (or its Lead) either generates the PDF from the FastQC folders or uploads one.
  if (["primary_team", "primary_head"].includes(user.role) && stage.id === "pdf_uploaded") {
    return <PdfStep run={run} stage={stage} onDone={onDone} />;
  }
  if (user.role === "primary_team" && stage.id === "drive_checked") {
    return <RawStep run={run} onDone={onDone} uploadForm={<UploadForm run={run} stage={stage} onDone={onDone} />} />;
  }
  return <UploadForm run={run} stage={stage} onDone={onDone} />;
}

const PDF_MODES = [
  { id: "generate", icon: "refresh", title: "Generate PDF", hint: "From the FastQC folders + approved Excel" },
  { id: "upload", icon: "upload", title: "Upload PDF", hint: "A PDF you made yourself" },
];

/** Step 8-9 for the Primary Team or its Lead: one choice, then one form. */
function PdfStep({ run, stage, onDone }) {
  const hasPrevious = (run.history || []).some(
    (h) => h.stage_id === "pdf_uploaded" && (h.attachments || []).some((a) => /\.pdf$/i.test(a.filename)),
  );
  const [choice, setChoice] = useState(hasPrevious ? null : "new"); // null = still deciding
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [mode, setMode] = useState("generate");

  const [note, setNote] = useState("");
  const previousName = [...(run.history || [])].reverse()
    .filter((h) => h.stage_id === "pdf_uploaded")
    .flatMap((h) => [...(h.attachments || [])].reverse())
    .find((a) => /\.pdf$/i.test(a.filename))?.filename;

  async function reuse() {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.autoPdfReuse(run.run_number, note));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  if (choice === null || choice === "previous") {
    const confirming = choice === "previous";
    return (
      <div className="space-y-3">
        <p className="text-sm text-slate-600">
          This run already has a PDF from an earlier round. Use it again, or work on a new one?
        </p>
        <div className="grid grid-cols-2 gap-2">
          {[["previous", "Use the previous PDF", "Send the existing PDF for approval as it is"],
            ["new", "Work on a new PDF", "Generate or upload a fresh one"]].map(([id, title, hint]) => (
            <button key={id} type="button" disabled={busy} onClick={() => setChoice(id)}
              className={`rounded-xl border-2 px-3 py-2 text-left disabled:opacity-50 ${choice === id ? "border-brand-600 bg-brand-50" : "border-slate-200 bg-white hover:border-brand-300"}`}>
              <span className="block text-sm font-semibold text-slate-700">{title}</span>
              <span className="block text-xs text-slate-500">{hint}</span>
            </button>
          ))}
        </div>
        {confirming && (
          <div className="space-y-2">
            {previousName && <p className="text-xs text-slate-600">PDF: <span className="font-mono">{previousName}</span></p>}
            <input className="field py-1.5 text-sm" placeholder="Note for the reviewer (optional)"
                   value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="btn-primary px-5" disabled={busy} onClick={reuse}>
              {busy ? <Spinner /> : <Icon name="upload" size={15} />} {busy ? "Submitting…" : "Submit for approval"}
            </button>
          </div>
        )}
        {error && <Alert kind="error">{error}</Alert>}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label="How to provide the Consolidated PDF" className="grid grid-cols-2 gap-2">
        {PDF_MODES.map((m) => {
          const on = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => setMode(m.id)}
              className={`flex items-center gap-2.5 rounded-xl border-2 px-3 py-2 text-left transition-colors
                ${on ? "border-brand-600 bg-brand-50 shadow-sm" : "border-slate-200 bg-white hover:border-brand-300"}`}
            >
              <span className={`w-8 h-8 shrink-0 rounded-lg grid place-items-center ${on ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-500"}`}>
                <Icon name={m.icon} size={15} />
              </span>
              <span className="min-w-0">
                <span className={`block text-sm font-semibold ${on ? "text-brand-900" : "text-slate-700"}`}>{m.title}</span>
                <span className="block text-xs text-slate-500 leading-snug line-clamp-2">{m.hint}</span>
              </span>
            </button>
          );
        })}
      </div>
      {mode === "generate" ? <AutoPdfPanel run={run} onDone={onDone} /> : <UploadForm run={run} stage={stage} onDone={onDone} />}
    </div>
  );
}

/** Server messages that are terse or code-like, reworded so they say what to do next. */
function friendlyError(message) {
  if (/not the RAW Excel/i.test(message || "")) {
    return {
      slot: "excel",
      message: "This doesn't look like the RAW Excel.",
      hint: "Pick the Wet Lab's RAW (Standard-AL) Excel for this run from the common drive.",
    };
  }
  return { slot: null, message, hint: null };
}

/** The run's short id ("RUN-135C" -> "135C"), used to spot a file picked for a different run. */
function runToken(runNumber) {
  return String(runNumber || "").toUpperCase().replace(/^RUN[-_\s]*/, "");
}

/** When the filename names a sibling run (same number, different letter) instead of this one,
 * return that run's id — e.g. "SD_FCP-135A-….xlsx" picked for RUN-135C gives "135A". */
function otherRunInFilename(runNumber, filename) {
  const token = runToken(runNumber);
  const m = token.match(/^(\d+)/);
  if (!m || !filename) return null;
  const name = filename.toUpperCase();
  const delimited = (t) => new RegExp(`(^|[^A-Z0-9])${t}([^A-Z0-9]|$)`);
  if (delimited(token).test(name)) return null;
  const sibling = name.match(new RegExp(`(?:^|[^A-Z0-9])(${m[1]}[A-Z]*)(?=[^A-Z0-9]|$)`));
  return sibling && sibling[1] !== token ? sibling[1] : null;
}

const CONSOLIDATED_SLOT = { key: "excel", label: "Consolidated Excel", accept: ".xlsx,.xlsm" };

/** Upload a finished consolidated Excel: every sheet is read into its builder stage (Sample Info,
 * Fastp, HS metrics, VCF QC, Checklist) and analysed there, then the builder opens on this run so it
 * goes through the same stages and the same Review & submit as a workbook built in the website. */
function ImportConsolidatedForm({ run, initialFile }) {
  const goBuild = useContext(BuildNavContext);
  const [file, setFile] = useState(initialFile || null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const mismatch = file ? otherRunInFilename(run.run_number, file.name) : null;

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.consolidated.importWorkbook(run.run_number, file);
      // The builder shows what was read into each stage and what still needs fixing.
      sessionStorage.setItem(`import-result:${run.run_number}`, JSON.stringify({
        filename: file.name, matched: res.matched, stages: res.stages, notes: res.notes,
      }));
      goBuild(run.run_number);
    } catch (err) {
      setError({ message: err.message, details: err.details || [] });
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <FilePicker id={`${run.run_number}-import`} slot={CONSOLIDATED_SLOT} file={file} invalid={!!error || !!mismatch}
        onPick={(f) => { setFile(f); setError(null); }} />
      {mismatch && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <Icon name="alertTriangle" size={14} className="mt-px shrink-0 text-amber-600" />
          <span>This file looks like it's for <b>Run {mismatch}</b>, not <b>{run.run_number}</b>. Check you picked the right one.</span>
        </div>
      )}
      {error && (
        <Alert kind="error">
          <p className="font-semibold">{error.message}</p>
          {error.details.length > 0 && (
            <ul className="mt-1 list-disc pl-5 space-y-0.5 max-h-32 overflow-auto text-xs">
              {error.details.slice(0, 20).map((d, i) => <li key={i}>{d}</li>)}
            </ul>
          )}
        </Alert>
      )}
      <p className="text-xs text-slate-500 flex items-start gap-1.5">
        <Icon name="info" size={13} className="mt-px shrink-0 text-brand-600" />
        Each sheet is loaded into its stage and checked like a built Excel. Review the stages, then submit from Review &amp; submit.
      </p>
      <button type="submit" className={`${mismatch ? "btn-danger" : "btn-primary"} w-full justify-center`} disabled={busy || !file}>
        {busy ? <Spinner /> : <Icon name="upload" size={15} />}
        {busy ? "Reading the workbook…" : "Upload & open the stages"}
      </button>
    </form>
  );
}

export function UploadForm({ run, stage, onDone, initialFile }) {
  const slots = UPLOAD_SLOTS[stage.id] || [];
  const [files, setFiles] = useState(() => (initialFile && slots[0] ? { [slots[0].key]: initialFile } : {}));
  const [note, setNote] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const isReupload =
    run.awaiting_reupload &&
    (stage.id === "excel_uploaded" || stage.id === "pdf_uploaded");

  const anyOf = UPLOAD_ANY_OF.has(stage.id);
  const missing = anyOf
    ? (slots.some((s) => files[s.key]) ? [] : slots)
    : slots.filter((s) => !files[s.key]);
  const picked = slots.filter((s) => files[s.key]).length;
  const mismatches = Object.fromEntries(
    slots.map((s) => [s.key, files[s.key] ? otherRunInFilename(run.run_number, files[s.key].name) : null]),
  );
  const anyMismatch = Object.values(mismatches).some(Boolean);
  const noteLabel = isReupload ? "Additional comment" : "Note for the next team";

  // A new file means the last upload's error no longer applies.
  function pick(key, file) {
    setFiles((f) => ({ ...f, [key]: file }));
    setError(null);
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const updated = await api.advanceRun(run.run_number, {
        note,
        files: slots.map((s) => files[s.key]).filter(Boolean),
        expectedStage: run.current_stage,
      });
      setFiles({});
      setNote("");
      onDone(updated);
    } catch (err) {
      setError({ ...friendlyError(err.message), details: err.details || [] });
    } finally {
      setBusy(false);
    }
  }

  const docName = stage.id === "excel_uploaded" ? "Excel" : "PDF";
  const fileWord = `${picked} file${picked === 1 ? "" : "s"}`;
  const label = busy
    ? `Uploading ${fileWord}…`
    : isReupload
      ? `Re-upload ${docName}`
      : anyMismatch
        ? `Upload anyway`
        : anyOf && picked > 0
          ? `Upload ${fileWord}`
          : stage.action || "Submit";

  const errorBox = (e) => (
    <Alert kind="error">
      <p className="font-semibold">{e.message}</p>
      {e.hint && <p className="mt-0.5 text-xs text-rose-800">{e.hint}</p>}
      {e.details.length > 0 && (
        <ul className="mt-1 list-disc pl-5 space-y-0.5 max-h-32 overflow-auto text-xs">
          {e.details.slice(0, 20).map((d, i) => <li key={i}>{d}</li>)}
        </ul>
      )}
    </Alert>
  );
  const slotHasError = error?.slot && slots.some((s) => s.key === error.slot);

  return (
    <form onSubmit={submit} className="space-y-3.5">
      {error && !slotHasError && errorBox(error)}
      {isReupload && (
        <Alert kind="warn">
          Upload the corrected file to replace the current {docName}.
          The original and re-upload timestamps will remain in the history.
        </Alert>
      )}

      <div className="space-y-2">
        {anyOf && slots.length > 1 && (
          <p className="text-xs font-medium text-slate-500 flex items-center gap-1.5">
            <Icon name="info" size={13} className="text-brand-600" />
            Attach either file. One is enough, both is fine.
          </p>
        )}
        {slots.map((slot) => (
          <div key={slot.key} className="space-y-1.5">
            <FilePicker
              id={`${run.run_number}-${slot.key}`}
              slot={slot}
              file={files[slot.key]}
              optional={anyOf && slots.length > 1}
              invalid={error?.slot === slot.key || !!mismatches[slot.key]}
              onPick={(file) => pick(slot.key, file)}
            />
            {error?.slot === slot.key && errorBox(error)}
            {mismatches[slot.key] && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <Icon name="alertTriangle" size={14} className="mt-px shrink-0 text-amber-600" />
                <span>
                  This file looks like it's for <b>Run {mismatches[slot.key]}</b>, not <b>{run.run_number}</b>.
                  Check you picked the right one.
                </span>
              </div>
            )}
          </div>
        ))}
      </div>

      {stage.id !== "excel_uploaded" && (
        showNote || note ? (
          <div className="fade-up">
            <div className="flex items-center justify-between">
              <label className="label" htmlFor={`note-${run.run_number}`}>{noteLabel} (optional)</label>
              {!note && (
                <button type="button" className="text-xs text-slate-400 hover:text-slate-600" onClick={() => setShowNote(false)}>
                  Hide
                </button>
              )}
            </div>
            <textarea
              id={`note-${run.run_number}`}
              className="field text-sm"
              rows={2}
              autoFocus
              placeholder="Anything the next team should know…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        ) : (
          <button type="button" className="text-xs font-semibold text-brand-700 hover:text-brand-900 inline-flex items-center gap-1" onClick={() => setShowNote(true)}>
            <Icon name="plus" size={13} strokeWidth={2.4} /> Add a note
          </button>
        )
      )}

      <div className="sticky bottom-0 z-10 -mx-1 px-1 pt-2 pb-1 bg-white/95 backdrop-blur-sm space-y-1.5">
        <button
          type="submit"
          className={`${anyMismatch ? "btn-danger" : "btn-primary"} w-full justify-center`}
          disabled={busy || missing.length > 0}
        >
          {busy ? <Spinner /> : <Icon name="upload" size={15} />}
          {label}
        </button>
        {missing.length > 0 && (
          <p className="text-xs text-slate-500 text-center">
            Attach {missing.map((m) => m.label.toLowerCase()).join(anyOf ? " or " : " and ")} to continue.
          </p>
        )}
      </div>
    </form>
  );
}

export function FilePicker({ id, slot, file, onPick, optional = false, invalid = false }) {
  const { over, dropProps, rejected } = useFileDrop({ accept: slot.accept, onFiles: (f) => onPick(f[0] || null) });
  const tone = over
    ? "border-dashed border-brand-500 bg-brand-50 ring-2 ring-brand-200"
    : invalid
      ? "border-solid border-rose-300 bg-rose-50/50"
      : file
        ? "border-solid border-emerald-300 bg-emerald-50/60"
        : "border-dashed border-slate-300 bg-white hover:border-brand-400 hover:bg-brand-50/40";
  const iconTone = invalid && !over
    ? "bg-rose-100 text-rose-600"
    : file && !over
      ? "bg-emerald-100 text-emerald-700"
      : "bg-brand-50 text-brand-700";
  return (
    <div className="min-w-0 relative" {...dropProps}>
      <input
        id={id}
        type="file"
        accept={slot.accept}
        onChange={(e) => { onPick(e.target.files?.[0] || null); e.target.value = ""; }}
        className="sr-only peer"
      />
      <label
        htmlFor={id}
        title={file ? `${file.name} (click or drop to replace)` : undefined}
        className={`flex items-center gap-3 rounded-xl border-2 pl-2.5 ${file ? "pr-10" : "pr-3"} py-2 cursor-pointer transition-colors
                    peer-focus-visible:ring-2 peer-focus-visible:ring-brand-500 ${tone}`}
      >
        <span className={`w-8 h-8 shrink-0 rounded-lg grid place-items-center ${iconTone}`}>
          <Icon name={over ? "upload" : invalid ? "alertTriangle" : file ? "check" : "upload"} size={15} strokeWidth={2.2} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-[0.68rem] font-bold uppercase tracking-wider text-slate-500">
            {slot.label}
            {optional && !file && <span className="font-medium normal-case tracking-normal text-slate-400">· optional</span>}
          </span>
          {over ? (
            <span className="block text-sm font-semibold text-brand-700">Drop to select</span>
          ) : file ? (
            <span className="flex items-baseline gap-1.5 min-w-0">
              <span className="text-sm font-semibold text-slate-800 truncate">{file.name}</span>
              <span className="text-xs text-slate-400 shrink-0">{formatBytes(file.size)}</span>
            </span>
          ) : (
            <span className="block text-sm text-slate-600">
              <span className="font-semibold text-brand-700">Choose file</span>
              <span className="text-slate-400"> or drag here</span>
            </span>
          )}
        </span>
      </label>
      {file && (
        <button
          type="button"
          aria-label={`Remove ${file.name}`}
          title="Remove file"
          className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-lg grid place-items-center text-slate-400 hover:text-rose-600 hover:bg-rose-50"
          onClick={() => onPick(null)}
        >
          <Icon name="x" size={14} strokeWidth={2.4} />
        </button>
      )}
      {rejected && <p className="text-xs text-rose-600 mt-1" role="alert">{rejected}</p>}
    </div>
  );
}

/** "Are you sure?" step shown before an approval is recorded. Cancel leaves the run untouched. */
function ApproveConfirm({ docName, runNumber, busy, note, onConfirm, onCancel }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  // Portaled to <body>: an ancestor with a transform/filter would otherwise make "fixed" relative to it (dialog drifting low).
  return createPortal(
    <div className="fixed inset-0 z-[110] grid place-items-center bg-slate-900/55 backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label={`Confirm ${docName} approval`}>
      <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl overflow-hidden">
        <div className="px-6 pt-6 pb-4 flex items-start gap-3">
          <span className="w-10 h-10 shrink-0 rounded-xl bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200 grid place-items-center"><Icon name="check" size={18} strokeWidth={2.6} /></span>
          <div className="min-w-0">
            <h2 className="text-base font-black tracking-tight text-slate-900">Approve {docName}?</h2>
            <p className="mt-1 text-sm text-slate-600">
              You're about to approve the {docName} for run <b>{runNumber}</b>. The run will move to the next stage{docName === "Excel" ? " and the report email will open for review" : ""}.
            </p>
            {note?.trim() && <p className="mt-2 text-xs text-slate-500 break-words">Note: “{note.trim()}”</p>}
          </div>
        </div>
        <div className="flex justify-end gap-2 px-6 py-4 bg-slate-50 border-t border-slate-100">
          <button type="button" className="btn-ghost py-2 px-4 text-sm" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className="btn-success py-2 px-5 text-sm" onClick={onConfirm} disabled={busy} autoFocus>
            {busy ? <Spinner /> : <Icon name="check" size={15} strokeWidth={2.6} />}
            Yes, approve
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function ReviewForm({ run, stage, user, onDone, hideFiles = false, inlinePreview = false, compact = false, onOpenFile }) {
  const [note, setNote] = useState("");
  // Compact bar: the note box only shows once you ask for it (send back, or add a note).
  const [noteMode, setNoteMode] = useState(null); // null | "reject" | "approve"
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [confirming, setConfirming] = useState(false);
  // The Primary Team Lead flags Excel errors directly in the grid, so a note is
  // optional when they send the Excel back. Every other case (Bioinfo Head, or any
  // head on the PDF) must explain the send-back — mirrors the backend rule.
  const noteRequired = !(user.role === "primary_head" && stage.id === "excel_head_review");

  const latestWithFiles = [...(run.history || [])].reverse().find((h) => h.attachments?.length);

  // Land straight on the file that needs reviewing — no click required — so
  // approving/rejecting from the compact "Action Required" list doesn't force a
  // trip to the full run page just to see what's in it.
  useEffect(() => {
    if (!inlinePreview || !latestWithFiles?.attachments?.length) return;
    const first = latestWithFiles.attachments[0];
    setPreview({
      kind: "remote",
      runNumber: run.run_number,
      attachmentId: first.id,
      filename: first.filename,
      sizeBytes: first.size_bytes,
      stageId: latestWithFiles.stage_id,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlinePreview, latestWithFiles?.id]);

  const confirmDocName = stage.id === "pdf_head_review" ? "PDF" : "Excel";
  const confirmDialog = confirming && (
    <ApproveConfirm
      docName={confirmDocName}
      runNumber={run.run_number}
      busy={busy === "approved"}
      note={note}
      onCancel={() => setConfirming(false)}
      onConfirm={async () => { await act("approved"); setConfirming(false); }}
    />
  );

  async function act(action) {
    if (action === "rejected" && noteRequired && !note.trim()) {
      setError("Please add a note explaining what needs to change.");
      return;
    }
    setBusy(action);
    setError(null);
    try {
      const updated = await api.advanceRun(run.run_number, { note, action, expectedStage: run.current_stage });
      setNote("");
      setNoteMode(null);
      onDone(updated);
      // Approving the consolidated Excel pops up the report email for review (never auto-sent).
      if (action === "approved" && stage.id === "excel_head_review") openReportMail(run.run_number);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  if (compact) {
    // Nothing but what's needed to act: the file it's about, a note (optional
    // unless rejecting), Approve/Reject — no heading, no restated instructions.
    // The actual preview already sits right below on this page.
    const file = latestWithFiles?.attachments?.[0];
    const docName = stage.id === "pdf_head_review" ? "PDF" : "Excel";
    const rejecting = noteMode === "reject";
    return (
      <div className="space-y-3">
        {confirmDialog}
        {error && <Alert kind="error">{error}</Alert>}
        <div className="flex flex-wrap items-center gap-2.5">
          {file && <ReviewFileChip file={file} docName={docName} onOpen={onOpenFile} />}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {!noteMode && (
              <button type="button" className="text-xs font-semibold text-slate-500 hover:text-brand-700 px-2 py-1.5" onClick={() => setNoteMode("approve")}>
                + Add a note
              </button>
            )}
            {!rejecting && (
              <>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-accent-300 bg-white text-accent-700 hover:bg-accent-50 py-2 px-3.5 text-sm font-semibold shrink-0 transition disabled:opacity-50"
                  onClick={() => { setNoteMode("reject"); setError(null); }}
                  disabled={busy !== null}
                >
                  <Icon name="x" size={14} strokeWidth={2.4} />
                  Request changes
                </button>
                <button className="btn-success py-2 px-5 text-sm shrink-0 shadow-sm" onClick={() => setConfirming(true)} disabled={busy !== null}>
                  {busy === "approved" ? <Spinner /> : <Icon name="check" size={15} strokeWidth={2.6} />}
                  Approve {docName}
                </button>
              </>
            )}
          </div>
        </div>

        {noteMode && (
          <div className={`rounded-xl border p-3 fade-up ${rejecting ? "border-accent-200 bg-accent-50/50" : "border-slate-200 bg-slate-50/60"}`}>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5" htmlFor={`cnote-${run.run_number}`}>
              {rejecting
                ? noteRequired
                  ? "What needs to change? (required)"
                  : "What needs to change? (optional — errors flagged in the sheet are sent too)"
                : "Note for the run history (optional)"}
            </label>
            <textarea
              id={`cnote-${run.run_number}`}
              autoFocus
              rows={2}
              className="field text-sm resize-y"
              placeholder={rejecting ? "e.g. Sample 12's coverage is missing on page 4" : "Anything worth recording with your approval"}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <div className="mt-2 flex items-center justify-end gap-2">
              <button type="button" className="btn-ghost py-1.5 px-3 text-sm" onClick={() => { setNoteMode(null); setError(null); }} disabled={busy !== null}>
                Cancel
              </button>
              {rejecting && (
                <button className="btn-danger py-1.5 px-4 text-sm" onClick={() => act("rejected")} disabled={busy !== null}>
                  {busy === "rejected" ? <Spinner /> : <Icon name="x" size={14} strokeWidth={2.4} />}
                  Send back
                </button>
              )}
              {!rejecting && (
                <span className="text-xs text-slate-400">Then click <b>Approve {docName}</b> above.</span>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {confirmDialog}
      {error && <Alert kind="error">{error}</Alert>}

      {latestWithFiles && !hideFiles && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
            For your review
          </div>
          {inlinePreview ? (
            <div className="space-y-2">
              {latestWithFiles.attachments.length > 1 && (
                <div className="space-y-1.5">
                  {latestWithFiles.attachments.map((file) => (
                    <FileRow
                      key={file.id}
                      file={file}
                      runNumber={run.run_number}
                      stageId={latestWithFiles.stage_id}
                      onPreview={setPreview}
                      active={preview?.attachmentId === file.id}
                    />
                  ))}
                </div>
              )}
              <div className="h-[26rem]">
                <FilePreview source={preview} role={user?.role} onClear={null} />
              </div>
            </div>
          ) : (
            <AttachmentList runNumber={run.run_number} attachments={latestWithFiles.attachments} />
          )}
        </div>
      )}

      <div>
        <label className="label" htmlFor={`review-${run.run_number}`}>
          {noteRequired ? "Note (required to send back)" : "Note (optional; errors are flagged in the Excel)"}
        </label>
        <textarea
          id={`review-${run.run_number}`}
          className="field"
          rows={2}
          placeholder={noteRequired ? "Add your review comments…" : "Add any additional context…"}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>

      <div className="flex flex-wrap gap-2.5">
        <button className="btn-success" onClick={() => setConfirming(true)} disabled={busy !== null}>
          {busy === "approved" ? <Spinner /> : <Icon name="check" size={15} strokeWidth={2.4} />}
          Approve
        </button>
        <button className="btn-danger" onClick={() => act("rejected")} disabled={busy !== null}>
          {busy === "rejected" ? <Spinner /> : <Icon name="x" size={15} strokeWidth={2.4} />}
          Request changes
        </button>
      </div>
    </div>
  );
}

/** Wet Lab's optional, non-blocking review of the document currently awaiting head
 * approval. It records a note in the run history but never advances or blocks the run —
 * so there's no Approve/Reject, just "Mark reviewed" and a clear "optional" framing. */
export function WetlabReviewForm({ run, stage, user, onDone, hideFiles = false, inlinePreview = false, compact = false, onOpenFile }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  const docName = run.current_stage === "pdf_head_review" ? "PDF" : "Excel";

  const latestWithFiles = [...(run.history || [])].reverse().find((h) => h.attachments?.length);

  useEffect(() => {
    if (!inlinePreview || !latestWithFiles?.attachments?.length) return;
    const first = latestWithFiles.attachments[0];
    setPreview({
      kind: "remote",
      runNumber: run.run_number,
      attachmentId: first.id,
      filename: first.filename,
      sizeBytes: first.size_bytes,
      stageId: latestWithFiles.stage_id,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlinePreview, latestWithFiles?.id]);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.reviewRun(run.run_number, { note });
      setNote("");
      onDone(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (compact) {
    return (
      <div className="space-y-2">
        {error && <Alert kind="error">{error}</Alert>}
        <div className="flex flex-wrap items-center gap-2.5">
          {latestWithFiles?.attachments?.[0] && (
            <ReviewFileChip file={latestWithFiles.attachments[0]} docName={docName} onOpen={onOpenFile} />
          )}
          <input
            className="field flex-1 min-w-[10rem] py-1.5 text-sm"
            placeholder="Review note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button className="btn-primary py-1.5 px-3 text-sm shrink-0" onClick={submit} disabled={busy}>
            {busy ? <Spinner /> : <Icon name="check" size={14} strokeWidth={2.4} />}
            Mark reviewed
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && <Alert kind="error">{error}</Alert>}

      {latestWithFiles && !hideFiles && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
            For your review
          </div>
          {inlinePreview ? (
            <div className="space-y-2">
              {latestWithFiles.attachments.length > 1 && (
                <div className="space-y-1.5">
                  {latestWithFiles.attachments.map((file) => (
                    <FileRow
                      key={file.id}
                      file={file}
                      runNumber={run.run_number}
                      stageId={latestWithFiles.stage_id}
                      onPreview={setPreview}
                      active={preview?.attachmentId === file.id}
                    />
                  ))}
                </div>
              )}
              <div className="h-[26rem]">
                <FilePreview source={preview} role={user?.role} onClear={null} />
              </div>
            </div>
          ) : (
            <AttachmentList runNumber={run.run_number} attachments={latestWithFiles.attachments} />
          )}
        </div>
      )}

      <div>
        <label className="label" htmlFor={`wlreview-${run.run_number}`}>Review note (optional)</label>
        <textarea
          id={`wlreview-${run.run_number}`}
          className="field"
          rows={2}
          placeholder="Add any observations…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>

      <div className="flex flex-wrap gap-2.5">
        <button className="btn-primary" onClick={submit} disabled={busy}>
          {busy ? <Spinner /> : <Icon name="check" size={15} strokeWidth={2.4} />}
          Mark reviewed
        </button>
      </div>
    </div>
  );
}

/** "Reviewing: <file>" with a button that opens it in the run page's preview. */
function ReviewFileChip({ file, docName, onOpen }) {
  const isPdf = /\.pdf$/i.test(file.filename);
  return (
    <div className="flex items-center gap-2 min-w-0 max-w-full">
      <span className={`w-8 h-8 rounded-lg grid place-items-center shrink-0 ${isPdf ? "bg-rose-50 text-rose-600" : "bg-emerald-50 text-emerald-600"}`}>
        <Icon name="file" size={16} />
      </span>
      <span className="min-w-0">
        <span className="block text-[0.7rem] font-bold uppercase tracking-wider text-slate-400">Reviewing the {docName}</span>
        <span className="block text-sm font-semibold text-slate-700 truncate max-w-[22rem]" title={file.filename}>{file.filename}</span>
      </span>
      {onOpen && (
        <button type="button" onClick={onOpen} className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-brand-50 text-brand-700 hover:bg-brand-100 px-3 py-1.5 text-sm font-semibold transition">
          <Icon name="search" size={14} /> Open {docName}
        </button>
      )}
    </div>
  );
}

/** Heads can (re)open the report email whenever the Excel approval stands (or the run is complete),
 *  e.g. after Cancel, at any later stage — not only when the run is waiting on someone else. */
export default function RunActionForm(props) {
  const { run, user } = props;
  const isHead = user.role === "primary_head" || user.role === "bioinfo_head";
  const canMail = isHead && (run.status === "completed" || run.documents?.excel?.state === "approved");
  return (
    <div className="space-y-2">
      <RunActionFormInner {...props} />
      {canMail && (
        <button type="button" className="btn-ghost py-1.5 px-3 text-sm" onClick={() => openReportMail(run.run_number)}>
          <Icon name="mail" size={14} /> Report email
        </button>
      )}
    </div>
  );
}
